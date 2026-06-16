import { createServer } from "node:http";
import { createReadStream, existsSync, statSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import net from "node:net";
import path from "node:path";

const workspaceRoot = "D:\\Internship\\VPCC";
const supersplatRoot = path.join(workspaceRoot, "SuperSplat-Integration");
const distDir = path.join(supersplatRoot, "dist");
const artifactDir = path.join(workspaceRoot, "webcodecs_test", "artifacts");
const chromePath = process.env.GS4_SEQ_CTRL_BROWSER_PATH || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";

const reportPath = path.join(artifactDir, "supersplat_gs4_sequence_controller_headless_chrome.json");
const screenshotFor = (label) => path.join(artifactDir, `supersplat_gs4_sequence_controller_${label}.png`);

const inputRoot = path.join(workspaceRoot, "Result", "bartender_semitracked", "test8bit3");
const segmentRoot = path.join(inputRoot, "extracted_validate", "segments");
const files = {
  sequence: path.join(inputRoot, "sequence.bin"),
  reference: path.join(inputRoot, "frame_0000.verify.8bitdecoder.decoded.bin"),
  wasmJs: path.join(workspaceRoot, "tmc2-8bit", "mpeg-pcc-tmc2", "bin", "gs4-reconstruction-wasm.js"),
  wasmWasm: path.join(workspaceRoot, "tmc2-8bit", "mpeg-pcc-tmc2", "bin", "gs4-reconstruction-wasm.wasm")
};
const gofFiles = [0, 1, 2].map((gofIndex) => ({
  gofIndex,
  geometry: path.join(segmentRoot, `geometry_gof_${gofIndex}.hevc`),
  packed0: path.join(segmentRoot, `packed_0_gof_${gofIndex}.hevc`),
  packed1: path.join(segmentRoot, `packed_1_gof_${gofIndex}.hevc`)
}));

// The runner drives the REAL SuperSplat timeline through the controller hook.
const frameSequence = [
  { step: 0, frame: 0 },
  { step: 1, frame: 1 },
  { step: 2, frame: 2 },
  { step: 3, frame: 1 }
];
const EXPECTED_SPLAT_COUNT = 784455;
const EXPECTED_PROPERTY_COUNT = 59;

function contentType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".html") return "text/html; charset=utf-8";
  if (ext === ".js" || ext === ".mjs") return "text/javascript; charset=utf-8";
  if (ext === ".css") return "text/css; charset=utf-8";
  if (ext === ".wasm") return "application/wasm";
  if (ext === ".json") return "application/json; charset=utf-8";
  if (ext === ".png") return "image/png";
  if (ext === ".svg") return "image/svg+xml";
  return "application/octet-stream";
}

function sendJson(res, statusCode, body) {
  res.writeHead(statusCode, {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Cache-Control": "no-store",
    "Content-Type": "application/json; charset=utf-8"
  });
  res.end(JSON.stringify(body));
}

async function streamFile(res, filePath) {
  const stat = statSync(filePath);
  res.writeHead(200, {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Cross-Origin-Resource-Policy": "cross-origin",
    "Cache-Control": "no-store",
    "Content-Type": contentType(filePath),
    "Content-Length": stat.size
  });
  createReadStream(filePath).pipe(res);
}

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

async function listen(server, preferredPort = 0) {
  await new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off("error", onError);
      reject(error);
    };
    server.on("error", onError);
    server.listen(preferredPort, "127.0.0.1", () => {
      server.off("error", onError);
      resolve();
    });
  });
  return server.address().port;
}

function handleApiRequest(req, res, requestUrl) {
  if (req.method === "GET" && requestUrl.pathname === "/api/vpcc/health") {
    sendJson(res, 200, {
      ok: true,
      files: {
        ...Object.fromEntries(Object.entries(files).map(([key, value]) => [key, existsSync(value)])),
        gofs: gofFiles.map((gof) => ({
          gofIndex: gof.gofIndex,
          geometry: existsSync(gof.geometry),
          packed0: existsSync(gof.packed0),
          packed1: existsSync(gof.packed1)
        }))
      }
    });
    return true;
  }

  const routes = {
    "/api/vpcc/gs4-live/sequence": files.sequence,
    "/api/vpcc/gs4-live/reference": files.reference,
    "/api/vpcc/gs4-wasm-js": files.wasmJs,
    "/api/vpcc/gs4-wasm-wasm": files.wasmWasm
  };
  for (const gof of gofFiles) {
    routes[`/api/vpcc/gs4-live/geometry-gof-${gof.gofIndex}`] = gof.geometry;
    routes[`/api/vpcc/gs4-live/packed-0-gof-${gof.gofIndex}`] = gof.packed0;
    routes[`/api/vpcc/gs4-live/packed-1-gof-${gof.gofIndex}`] = gof.packed1;
  }
  const filePath = routes[requestUrl.pathname];
  if (req.method === "GET" && filePath) {
    if (!existsSync(filePath)) sendJson(res, 404, { error: `Missing asset: ${filePath}` });
    else streamFile(res, filePath);
    return true;
  }
  return false;
}

function createAppServer(onError) {
  return createServer(async (req, res) => {
    try {
      if (req.method === "OPTIONS") return sendJson(res, 204, {});
      const requestUrl = new URL(req.url || "/", "http://127.0.0.1");
      if (requestUrl.pathname.startsWith("/api/vpcc/")) {
        const handled = handleApiRequest(req, res, requestUrl);
        if (!handled) sendJson(res, 404, { error: "not found" });
        return;
      }
      if (req.method === "GET" && req.url === "/health") {
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
        res.end("ok");
        return;
      }
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.writeHead(405);
        res.end();
        return;
      }
      let rel = decodeURIComponent(requestUrl.pathname);
      if (rel === "/") rel = "/index.html";
      const filePath = path.resolve(distDir, rel.slice(1));
      const indexPath = path.join(distDir, "index.html");
      if (!filePath.toLowerCase().startsWith(distDir.toLowerCase() + path.sep) ||
          !existsSync(filePath) ||
          !statSync(filePath).isFile()) {
        await streamFile(res, indexPath);
        return;
      }
      await streamFile(res, filePath);
    } catch (error) {
      onError(error);
      sendJson(res, 500, { error: String(error?.stack || error?.message || error) });
    }
  });
}

function withTimeout(promise, timeoutMs, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label} after ${timeoutMs} ms`)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function buildLaunchArgs(profileDir, cdpPort, pageUrl) {
  return [
    "--headless=new",
    "--no-sandbox",
    "--js-flags=--expose-gc",
    `--user-data-dir=${profileDir}`,
    "--no-first-run",
    "--disable-extensions",
    "--disable-features=DialMediaRouteProvider",
    `--remote-debugging-port=${cdpPort}`,
    "--new-window",
    pageUrl
  ];
}

async function connectPageCdp(cdpPort) {
  const targets = await withTimeout((async () => {
    let lastError;
    for (let i = 0; i < 100; i++) {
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
  })(), 15000, "Chrome DevTools page list");
  const pageTarget = targets.find((target) => target.type === "page");
  if (!pageTarget?.webSocketDebuggerUrl) {
    throw new Error(`Could not find page DevTools target: ${JSON.stringify(targets)}`);
  }
  const socket = new WebSocket(pageTarget.webSocketDebuggerUrl);
  let nextId = 1;
  const pending = new Map();

  socket.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message || JSON.stringify(message.error)));
      else resolve(message.result);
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
  return { socket, send };
}

async function navigate(cdp, url) {
  await cdp.send("Page.navigate", { url });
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

async function driveFrame(cdp, frameIndex, timeoutMs) {
  const expression = `window.__gs4SequenceControllerSetFrame(${frameIndex}).then((r) => JSON.stringify(r))`;
  const result = await cdp.send("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
    timeout: timeoutMs
  });
  if (result.exceptionDetails) {
    throw new Error(`driveFrame(${frameIndex}) threw: ${result.exceptionDetails.text || JSON.stringify(result.exceptionDetails)}`);
  }
  const value = result.result?.value;
  if (!value) throw new Error(`driveFrame(${frameIndex}) returned empty report`);
  return JSON.parse(value);
}

async function captureScreenshot(cdp, outputPath) {
  const screenshot = await cdp.send("Page.captureScreenshot", {
    format: "png",
    fromSurface: true,
    captureBeyondViewport: false
  });
  await writeFile(outputPath, Buffer.from(screenshot.data, "base64"));
  return { captured: true, path: outputPath, bytes: statSync(outputPath).size };
}

function evaluateFrameStep({ step, frame }, report, screenshot) {
  const lastFrame = report?.lastFrame;
  const runtimeChecks = lastFrame?.runtimeChecks ?? {};
  const checks = {
    reportLoaded: !!report,
    currentFrameMatches: report?.currentFrameIndex === frame,
    notLoading: report?.loading === false,
    noError: !report?.error,
    renderLoadedFocused: !!lastFrame?.renderLoaded && !!lastFrame?.renderFocused,
    // directProps: no runtime native byte compare; rely on runtimeChecks +
    // directPropsPreviouslyValidated instead of claiming byteCompare exact.
    runtimeRcOk: runtimeChecks.rcOk === true,
    runtimeNonFiniteOk: runtimeChecks.nonFiniteOk === true,
    directPropsPreviouslyValidated: lastFrame?.directPropsPreviouslyValidated === true,
    splatCountExact: lastFrame?.splatCount === EXPECTED_SPLAT_COUNT,
    propertyCountExact: lastFrame?.propertyCount === EXPECTED_PROPERTY_COUNT,
    propertySource: lastFrame?.propertySource === "directProps"
  };
  return {
    step,
    requestedFrame: frame,
    ok: Object.values(checks).every(Boolean),
    checks,
    currentFrameIndex: report?.currentFrameIndex ?? null,
    gofIndex: lastFrame?.gofIndex ?? null,
    splatCount: lastFrame?.splatCount ?? null,
    propertyCount: lastFrame?.propertyCount ?? null,
    byteCompare: lastFrame?.byteCompare ?? null,
    nativeByteCompareExecuted: lastFrame?.nativeByteCompareExecuted ?? null,
    runtimeChecks,
    totalTimingMs: lastFrame?.totalTimingMs ?? null,
    afterRenderHeap: lastFrame?.afterRenderHeap ?? null,
    loadToken: report?.loadToken ?? null,
    staleResultsDiscarded: report?.staleResultsDiscarded ?? null,
    concurrentRequestsCoalesced: report?.concurrentRequestsCoalesced ?? null,
    screenshot
  };
}

async function main() {
  if (!existsSync(chromePath)) throw new Error(`Chrome executable not found: ${chromePath}`);
  if (!existsSync(distDir)) throw new Error(`SuperSplat dist directory not found: ${distDir}. Run npm.cmd run build first.`);
  for (const [name, filePath] of Object.entries(files)) {
    if (!existsSync(filePath)) throw new Error(`${name} not found: ${filePath}`);
  }
  for (const gof of gofFiles) {
    for (const key of ["geometry", "packed0", "packed1"]) {
      if (!existsSync(gof[key])) throw new Error(`GOF${gof.gofIndex} ${key} not found: ${gof[key]}`);
    }
  }

  await mkdir(artifactDir, { recursive: true });
  let serverError = null;
  const appServer = createAppServer((error) => { serverError = error; });
  const appPort = await listen(appServer, Number(process.env.GS4_SEQ_CTRL_APP_PORT || 0));
  const cdpPort = Number(process.env.GS4_SEQ_CTRL_CDP_PORT || await freePort());
  const profileDir = path.join(workspaceRoot, `.tmp_supersplat_gs4_sequence_controller_chrome_${process.pid}`);
  const appOrigin = `http://127.0.0.1:${appPort}`;
  const apiRoot = `${appOrigin}/api/vpcc`;

  const health = await fetch(`${appOrigin}/api/vpcc/health`).then((r) => r.json());
  if (!health.ok) throw new Error(`Health check failed: ${JSON.stringify(health)}`);

  const pageUrl = `${appOrigin}/?${new URLSearchParams({
    gs4SequenceController: "1",
    gs4ShMode: "channel-major",
    gs4OutputMode: "directProps",
    gs4ApiRoot: apiRoot
  })}`;

  let chrome;
  let chromeStderr = "";
  let cdp;
  const steps = [];
  let firstFailurePoint = null;

  try {
    chrome = spawn(chromePath, buildLaunchArgs(profileDir, cdpPort, `${appOrigin}/`), { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
    chrome.stderr?.on("data", (chunk) => { chromeStderr += chunk.toString("utf8"); });
    chrome.on("error", (error) => { serverError = error; });

    cdp = await connectPageCdp(cdpPort);
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");

    console.log(`[runner] navigating to sequence controller: ${pageUrl}`);
    await navigate(cdp, pageUrl);

    // Wait until the controller is active and its programmatic driver is installed.
    await waitForFunction(
      cdp,
      "typeof window.__gs4SequenceControllerSetFrame === 'function'",
      120000,
      "window.__gs4SequenceControllerSetFrame"
    );

    for (const target of frameSequence) {
      console.log(`[runner] drive timeline frame -> ${target.frame} (step ${target.step})`);
      const report = await driveFrame(cdp, target.frame, 900000);
      const shot = await captureScreenshot(cdp, screenshotFor(`step${target.step}_frame${target.frame}`));
      const evaluation = evaluateFrameStep(target, report, shot);
      steps.push(evaluation);
      if (!evaluation.ok && !firstFailurePoint) {
        firstFailurePoint = `step ${target.step} (frame ${target.frame}) failed checks: ${JSON.stringify(evaluation.checks)}`;
      }
    }

    if (serverError) throw serverError;

    const finalStatusRaw = await cdp.send("Runtime.evaluate", {
      expression: "JSON.stringify(window.__gs4SequenceControllerStatus())",
      returnByValue: true
    });
    const finalStatus = finalStatusRaw.result?.value ? JSON.parse(finalStatusRaw.result.value) : null;

    const noStaleOverwrite = steps.every((s) => s.currentFrameIndex === s.requestedFrame);
    const finalReport = {
      ok: steps.length === frameSequence.length && steps.every((s) => s.ok) && noStaleOverwrite,
      mode: "gs4-sequence-controller-runner",
      queryFlag: "gs4SequenceController=1",
      pageUrl,
      firstFailurePoint,
      outputMode: "directProps",
      shMode: "channel-major",
      expected: { splatCount: EXPECTED_SPLAT_COUNT, propertyCount: EXPECTED_PROPERTY_COUNT, frameSequence: frameSequence.map((f) => f.frame) },
      steps,
      noStaleOverwrite,
      staleResultsDiscarded: finalStatus?.staleResultsDiscarded ?? null,
      concurrentRequestsCoalesced: finalStatus?.concurrentRequestsCoalesced ?? null,
      finalStatus,
      memory: steps.map((s) => ({ step: s.step, frame: s.requestedFrame, afterRenderHeap: s.afterRenderHeap })),
      screenshots: steps.map((s) => s.screenshot),
      runner: {
        browserExecutable: chromePath,
        pageUrl,
        artifacts: { reportPath },
        chromeStderrTail: chromeStderr.split(/\r?\n/).slice(-40).join("\n").trim()
      }
    };
    await writeFile(reportPath, JSON.stringify(finalReport, null, 2));
    console.log(JSON.stringify(finalReport, null, 2));
    process.exitCode = finalReport.ok ? 0 : 1;
  } finally {
    cdp?.socket?.close();
    chrome?.kill();
    appServer.close();
    await rm(profileDir, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch(async (error) => {
  const failure = {
    ok: false,
    mode: "gs4-sequence-controller-runner",
    error: error.message || String(error),
    firstFailurePoint: error.message || String(error),
    runner: { browserExecutable: chromePath, artifacts: { reportPath } }
  };
  await mkdir(artifactDir, { recursive: true });
  await writeFile(reportPath, JSON.stringify(failure, null, 2));
  console.error(error);
  process.exitCode = 1;
});
