// Headless Chrome regression runner for the public GS4 / V-PCC demo.
//
// It exercises the production demo path end to end:
//   production build (optionally under a GitHub Pages style base path)
//   -> demo selector (window.__gs4Demo.load, same function the buttons call)
//   -> importFileFromUrl -> `import` event -> file-handler
//   -> parser WASM -> WebCodecs -> reconstruction WASM -> GSplatData -> renderer
//   -> timeline frame switching through the existing controller hooks
//
// The bitstreams are served from a separate origin (like GitHub Release assets
// are served from a different host than GitHub Pages), so CORS and cross-origin
// fetch behaviour are covered too.
//
// Usage:
//   node scripts/run-gs4-demo-browser.mjs
//   GS4_DEMO_VARIANTS=daphne-dynamic-03:r01 node scripts/run-gs4-demo-browser.mjs
//   GS4_DEMO_SKIP_BUILD=1 node scripts/run-gs4-demo-browser.mjs

import { spawn, execSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const supersplatRoot = path.resolve(__dirname, "..");
const workspaceRoot = path.resolve(process.env.VPCC_WORKSPACE_ROOT || path.join(supersplatRoot, ".."));

const distDir = path.join(supersplatRoot, "dist");
const assetDir = path.resolve(process.env.GS4_DEMO_ASSET_DIR || path.join(workspaceRoot, "Result26.1"));
const artifactDir = path.join(workspaceRoot, "webcodecs_test", "artifacts", "gs4-demo");
const reportPath = path.join(artifactDir, "supersplat_gs4_demo_headless_chrome.json");
const chromePath = process.env.GS4_SEQ_CTRL_BROWSER_PATH || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";

const basePath = process.env.GS4_DEMO_BASE_PATH || "/SuperSplat-Integration/";
const skipBuild = process.env.GS4_DEMO_SKIP_BUILD === "1";
// Point the runner at an already deployed site (GitHub Pages) instead of a local
// build: no build, no local servers, no `?gs4DemoAssetBase=` override, so the
// default production asset base is exercised exactly as a visitor sees it.
const deployedSiteUrl = process.env.GS4_DEMO_SITE_URL || null;
const loadTimeoutMs = Number(process.env.GS4_DEMO_LOAD_TIMEOUT_MS || 1800000);
const frameTimeoutMs = Number(process.env.GS4_DEMO_FRAME_TIMEOUT_MS || 900000);

const DEFAULT_VARIANTS = [
  "anthonin-etape-affichage:r01",
  "anthonin-etape-affichage:r02",
  "anthonin-introduction2:r01",
  "anthonin-introduction2:r02",
  "daphne-dynamic-03:r01",
  "daphne-dynamic-03:r02"
];

// optional lifecycle/memory check: demo -> PLY -> demo -> PLY
const plyFile = process.env.GS4_DEMO_PLY_FILE ? path.resolve(process.env.GS4_DEMO_PLY_FILE) : null;

const variants = (process.env.GS4_DEMO_VARIANTS || DEFAULT_VARIANTS.join(","))
  .split(",")
  .map((entry) => entry.trim())
  .filter(Boolean)
  .map((entry) => {
    const [sequenceId, rate] = entry.split(":");
    return { sequenceId, rate };
  });

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

function withTimeout(promise, timeoutMs, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label} after ${timeoutMs} ms`)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function waitForHttp(url, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return true;
      lastError = new Error(`${url} returned ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`Timed out waiting for ${label}: ${lastError?.message || "unknown"}`);
}

async function connectPageCdp(cdpPort) {
  const targets = await withTimeout((async () => {
    let lastError;
    for (let i = 0; i < 150; i++) {
      try {
        const response = await fetch(`http://127.0.0.1:${cdpPort}/json`);
        if (response.ok) return response.json();
        lastError = new Error(`DevTools /json returned ${response.status}`);
      } catch (error) {
        lastError = error;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw lastError || new Error("Chrome DevTools page list unavailable");
  })(), 20000, "Chrome DevTools page list");

  const pageTarget = targets.find((target) => target.type === "page");
  if (!pageTarget?.webSocketDebuggerUrl) {
    throw new Error(`Could not find page DevTools target: ${JSON.stringify(targets)}`);
  }

  const socket = new WebSocket(pageTarget.webSocketDebuggerUrl);
  let nextId = 1;
  const pending = new Map();
  const events = [];

  socket.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message || JSON.stringify(message.error)));
      else resolve(message.result);
    } else if (message.method) {
      events.push(message);
    }
  });

  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", reject, { once: true });
  });

  const send = (method, params = {}) => {
    const id = nextId++;
    const promise = new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
    socket.send(JSON.stringify({ id, method, params }));
    return promise;
  };

  return { socket, send, events };
}

async function evaluate(cdp, expression, timeoutMs, label) {
  const result = await cdp.send("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
    timeout: timeoutMs
  });
  if (result.exceptionDetails) {
    throw new Error(`${label} threw: ${result.exceptionDetails.text || JSON.stringify(result.exceptionDetails)}`);
  }
  return result.result?.value;
}

async function evaluateJson(cdp, expression, timeoutMs, label) {
  const value = await evaluate(cdp, expression, timeoutMs, label);
  return value ? JSON.parse(value) : null;
}

async function waitForFunction(cdp, expression, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await cdp.send("Runtime.evaluate", { expression, returnByValue: true });
    if (result.result?.value === true) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs} ms`);
}

async function captureScreenshot(cdp, outputPath) {
  const screenshot = await cdp.send("Page.captureScreenshot", {
    format: "png",
    fromSurface: true,
    captureBeyondViewport: false
  });
  await writeFile(outputPath, Buffer.from(screenshot.data, "base64"));
  return { path: outputPath, bytes: statSync(outputPath).size };
}

const explicitFrames = process.env.GS4_DEMO_FRAMES
  ? process.env.GS4_DEMO_FRAMES.split(",").map((value) => Number(value.trim())).filter(Number.isFinite)
  : null;

const framePlan = (frameCount) => {
  if (explicitFrames) return explicitFrames.filter((frame) => frame >= 0 && frame < frameCount);
  if (!frameCount || frameCount < 1) return [];
  if (frameCount === 1) return [0];
  const middle = Math.floor(frameCount / 2);
  return [...new Set([0, middle, frameCount - 1])];
};

async function main() {
  if (!existsSync(chromePath)) throw new Error(`Chrome executable not found: ${chromePath}`);
  if (!deployedSiteUrl && !existsSync(assetDir)) throw new Error(`demo asset directory not found: ${assetDir}`);

  if (!skipBuild && !deployedSiteUrl) {
    console.log(`[runner] building with BASE_HREF=${basePath}`);
    execSync("npm.cmd run build", {
      cwd: supersplatRoot,
      stdio: "inherit",
      env: { ...process.env, BASE_HREF: basePath }
    });
  }
  if (!deployedSiteUrl && !existsSync(distDir)) throw new Error(`dist not found: ${distDir}`);

  await mkdir(artifactDir, { recursive: true });

  const cdpPort = await freePort();
  const profileDir = path.join(workspaceRoot, `.tmp_supersplat_gs4_demo_chrome_${process.pid}`);

  let distServer = null;
  let assetServer = null;
  let siteOrigin;
  let assetOrigin;
  let pageUrl;
  let sitePath;

  if (deployedSiteUrl) {
    const parsed = new URL(deployedSiteUrl);
    siteOrigin = parsed.origin;
    sitePath = parsed.pathname;
    assetOrigin = "(release assets)";
    pageUrl = deployedSiteUrl;
  } else {
    const distPort = await freePort();
    const assetPort = await freePort();

    distServer = spawn(process.execPath, [
      path.join(supersplatRoot, "scripts", "serve-dist.mjs"),
      "--base", basePath,
      "--port", String(distPort)
    ], { stdio: "inherit", windowsHide: true });

    const assetServerArgs = [
      path.join(supersplatRoot, "scripts", "serve-demo-assets.mjs"),
      "--dir", assetDir,
      "--port", String(assetPort)
    ];
    if (plyFile) {
      assetServerArgs.push("--dir", path.dirname(plyFile));
    }
    assetServer = spawn(process.execPath, assetServerArgs, { stdio: "inherit", windowsHide: true });

    siteOrigin = `http://127.0.0.1:${distPort}`;
    sitePath = basePath;
    assetOrigin = `http://127.0.0.1:${assetPort}`;
    pageUrl = `${siteOrigin}${basePath}?gs4DemoAssetBase=${encodeURIComponent(`${assetOrigin}/`)}`;
  }

  let chrome;
  let chromeStderr = "";
  let cdp;
  const results = [];

  try {
    await waitForHttp(`${siteOrigin}${sitePath}`, 60000, deployedSiteUrl ? "deployed site" : "dist server");
    if (!deployedSiteUrl) {
      await waitForHttp(`${assetOrigin}/index.json`, 20000, "asset server");
    }

    chrome = spawn(chromePath, [
      "--headless=new",
      "--no-sandbox",
      "--js-flags=--expose-gc",
      `--user-data-dir=${profileDir}`,
      "--no-first-run",
      "--disable-extensions",
      "--disable-features=DialMediaRouteProvider",
      `--remote-debugging-port=${cdpPort}`,
      "--window-size=1280,800",
      "--new-window",
      `${siteOrigin}${sitePath}`
    ], { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
    chrome.stderr?.on("data", (chunk) => {
      chromeStderr += chunk.toString("utf8");
    });

    cdp = await connectPageCdp(cdpPort);
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Network.enable");

    console.log(`[runner] navigating: ${pageUrl}`);
    await cdp.send("Page.navigate", { url: pageUrl });

    await waitForFunction(cdp, "typeof window.__gs4Demo?.load === 'function'", 180000, "window.__gs4Demo");

    const overlayVisible = await evaluate(
      cdp,
      "!!document.querySelector('#gs4-demo-overlay') && !document.querySelector('#gs4-demo-overlay').classList.contains('pcui-hidden')",
      10000,
      "overlay visibility"
    );
    const selectorScreenshot = await captureScreenshot(cdp, path.join(artifactDir, "demo_selector.png"));

    for (const { sequenceId, rate } of variants) {
      const label = `${sequenceId}_${rate}`;
      console.log(`[runner] loading ${sequenceId} ${rate}`);
      const started = Date.now();

      const loaded = await evaluate(
        cdp,
        `window.__gs4Demo.load(${JSON.stringify(sequenceId)}, ${JSON.stringify(rate)})`,
        loadTimeoutMs,
        `demo load ${label}`
      );

      const status = await evaluateJson(cdp, "JSON.stringify(window.__gs4Demo.status())", 30000, "demo status");
      const info = await evaluateJson(
        cdp,
        "JSON.stringify(window.__gs4FileHandlerUploadedSequenceInfo ?? null)",
        30000,
        "file-handler info"
      );

      const frames = [];
      if (loaded && info?.frameCount) {
        for (const frameIndex of framePlan(info.frameCount)) {
          console.log(`[runner]   frame ${frameIndex}`);
          const report = await evaluateJson(
            cdp,
            `window.__gs4FileHandlerUploadedSequenceSetFrame(${frameIndex}).then((r) => JSON.stringify(r))`,
            frameTimeoutMs,
            `setFrame ${frameIndex}`
          );
          // frame the current splat so the screenshot is a usable visual check
          await evaluate(cdp, "window.scene?.events?.fire('camera.focus'), true", 15000, "camera focus");
          await new Promise((resolve) => setTimeout(resolve, 750));
          const shot = await captureScreenshot(cdp, path.join(artifactDir, `${label}_frame${frameIndex}.png`));
          frames.push({
            frame: frameIndex,
            renderedFrame: report?.currentRenderedFrame ?? null,
            splatCount: report?.lastFrame?.splatCount ?? null,
            propertyCount: report?.lastFrame?.propertyCount ?? null,
            propertySource: report?.lastFrame?.propertySource ?? null,
            cacheOutcome: report?.lastFrame?.cacheOutcome ?? null,
            runtimeChecks: report?.lastFrame?.runtimeChecks ?? null,
            renderLoaded: report?.lastFrame?.renderLoaded ?? null,
            error: report?.error ?? null,
            ok: report?.currentRenderedFrame === frameIndex && !report?.error,
            screenshot: shot
          });
        }
      }

      const heap = await evaluate(
        cdp,
        "(performance.memory ? performance.memory.usedJSHeapSize : null)",
        15000,
        "heap"
      );

      results.push({
        sequenceId,
        rate,
        ok: loaded === true && frames.length > 0 && frames.every((frame) => frame.ok),
        elapsedMs: Date.now() - started,
        demoStatus: status,
        fetch: {
          ok: (status?.receivedBytes ?? 0) > 0,
          receivedBytes: status?.receivedBytes ?? 0,
          totalBytes: status?.totalBytes ?? null
        },
        parser: {
          ok: info?.parserOk === true && info?.detectedAsGs4Sequence === true,
          filename: info?.filename ?? null,
          sequenceBytes: info?.sequenceBytes ?? null,
          frameCount: info?.frameCount ?? null,
          streams: info?.streams ?? null,
          resolvedRegionCount: info?.resolvedRegionCount ?? null,
          parseTimingMs: info?.parseTimingMs ?? null,
          error: info?.error ?? null
        },
        wasmUrls: info?.resolvedWasmUrls ?? null,
        frames,
        heapAfterMs: heap,
        error: status?.error ?? null
      });
    }

    // lifecycle / memory check: does an ordinary PLY import still work between
    // demo sequences, and does repeated switching accumulate memory?
    const lifecycle = [];
    if (plyFile && existsSync(plyFile)) {
      const plyName = path.basename(plyFile);
      const plyUrl = `${assetOrigin}/${encodeURIComponent(plyName)}`;

      const snapshot = async (label) => {
        await evaluate(cdp, "(window.gc ? window.gc() : null), true", 30000, "gc");
        const value = await evaluateJson(cdp, `JSON.stringify({
          label: ${JSON.stringify(label)},
          heap: performance.memory ? performance.memory.usedJSHeapSize : null,
          splats: (window.scene?.elements ?? []).filter((e) => e.type === 'splat').length,
          gs4Active: window.__gs4FileHandlerUploadedSequenceInfo?.active === true,
          gs4Filename: window.__gs4FileHandlerUploadedSequenceInfo?.filename ?? null,
          gs4SetFrameHook: typeof window.__gs4FileHandlerUploadedSequenceSetFrame === 'function'
        })`, 30000, `snapshot ${label}`);
        lifecycle.push(value);
        return value;
      };

      const first = variants[0];
      const second = variants[variants.length - 1];

      await snapshot("after-demo-variants");

      console.log("[runner] lifecycle: importing PLY");
      await evaluate(
        cdp,
        `window.__gs4FileHandlerImportFile(${JSON.stringify(plyUrl)}, ${JSON.stringify(plyName)})`,
        600000,
        "PLY import"
      );
      await snapshot("after-ply-import");

      console.log(`[runner] lifecycle: reloading ${first.sequenceId} ${first.rate}`);
      await evaluate(
        cdp,
        `window.__gs4Demo.load(${JSON.stringify(first.sequenceId)}, ${JSON.stringify(first.rate)})`,
        loadTimeoutMs,
        "lifecycle demo reload"
      );
      await snapshot("after-demo-reload");

      console.log(`[runner] lifecycle: switching to ${second.sequenceId} ${second.rate}`);
      await evaluate(
        cdp,
        `window.__gs4Demo.load(${JSON.stringify(second.sequenceId)}, ${JSON.stringify(second.rate)})`,
        loadTimeoutMs,
        "lifecycle demo switch"
      );
      await snapshot("after-demo-switch");

      console.log("[runner] lifecycle: importing PLY again");
      await evaluate(
        cdp,
        `window.__gs4FileHandlerImportFile(${JSON.stringify(plyUrl)}, ${JSON.stringify(plyName)})`,
        600000,
        "PLY import 2"
      );
      await snapshot("after-second-ply-import");
      await captureScreenshot(cdp, path.join(artifactDir, "lifecycle_final.png"));
    }

    const requestUrls = new Map();
    for (const event of cdp.events) {
      if (event.method === "Network.requestWillBeSent") {
        requestUrls.set(event.params.requestId, event.params.request?.url);
      }
    }
    const receivedBytes = new Map();
    const finishedRequests = new Set();
    for (const event of cdp.events) {
      if (event.method === "Network.dataReceived") {
        const previous = receivedBytes.get(event.params.requestId) ?? 0;
        receivedBytes.set(event.params.requestId, previous + (event.params.dataLength ?? 0));
      } else if (event.method === "Network.loadingFinished") {
        finishedRequests.add(event.params.requestId);
      }
    }
    const networkFailures = cdp.events
      .filter((event) => event.method === "Network.loadingFailed")
      .map((event) => ({
        ...event.params,
        url: requestUrls.get(event.params.requestId) ?? null,
        bytesReceived: receivedBytes.get(event.params.requestId) ?? 0,
        alsoReportedFinished: finishedRequests.has(event.params.requestId)
      }));
    const httpErrors = cdp.events
      .filter((event) => event.method === "Network.responseReceived" && event.params?.response?.status >= 400)
      .map((event) => ({ url: event.params.response.url, status: event.params.response.status }));

    const finalReport = {
      ok: results.length === variants.length && results.every((entry) => entry.ok) && httpErrors.length === 0,
      mode: deployedSiteUrl ? "gs4-demo-deployed-site-runner" : "gs4-demo-browser-runner",
      pageUrl,
      basePath: sitePath,
      siteOrigin,
      assetOrigin,
      assetDir: deployedSiteUrl ? null : assetDir,
      distDir: deployedSiteUrl ? null : distDir,
      overlayVisibleOnStartup: overlayVisible === true,
      selectorScreenshot,
      results,
      lifecycle,
      httpErrors,
      networkFailures,
      chromeStderrTail: chromeStderr.split(/\r?\n/).slice(-40).join("\n").trim()
    };

    await writeFile(reportPath, JSON.stringify(finalReport, null, 2));
    console.log(JSON.stringify({
      ok: finalReport.ok,
      reportPath,
      httpErrors,
      lifecycle,
      results: results.map((entry) => ({
        variant: `${entry.sequenceId}:${entry.rate}`,
        ok: entry.ok,
        frameCount: entry.parser.frameCount,
        streams: entry.parser.streams?.map((s) => `${s.name} ${s.width}x${s.height}`),
        frames: entry.frames.map((f) => ({ frame: f.frame, splats: f.splatCount, ok: f.ok })),
        heap: entry.heapAfterMs,
        elapsedMs: entry.elapsedMs,
        error: entry.error
      }))
    }, null, 2));
    process.exitCode = finalReport.ok ? 0 : 1;
  } finally {
    cdp?.socket?.close();
    chrome?.kill();
    distServer?.kill();
    assetServer?.kill();
    await rm(profileDir, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch(async (error) => {
  await mkdir(artifactDir, { recursive: true }).catch(() => {});
  await writeFile(reportPath, JSON.stringify({
    ok: false,
    mode: "gs4-demo-browser-runner",
    error: error.message || String(error)
  }, null, 2)).catch(() => {});
  console.error(error);
  process.exitCode = 1;
});
