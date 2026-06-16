import { createServer } from "node:http";
import { createReadStream, existsSync, statSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import net from "node:net";
import path from "node:path";

// Default-off uploaded-sequence -> controller/cache/render smoke runner.
//
// Serves dist + sequence.bin + the vpcc-sequence-parser WASM + the GS4
// reconstruction WASM, then drives the browser-side
// ?gs4UploadedSequenceControllerSmoke=1 path through the REAL timeline
// (0/1/2/1). Everything (frameCount / segment bytes / resolved regions) comes
// from the in-browser parser. The server intentionally does NOT expose any
// static .hevc segment routes or the native reference, proving the uploaded
// path does not depend on them.

const workspaceRoot = "D:\\Internship\\VPCC";
const supersplatRoot = path.join(workspaceRoot, "SuperSplat-Integration");
const distDir = path.join(supersplatRoot, "dist");
const artifactDir = path.join(workspaceRoot, "webcodecs_test", "artifacts");
const chromePath = process.env.GS4_SEQ_CTRL_BROWSER_PATH || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";

const EXPECTED_SPLAT_COUNT = 784455;
const EXPECTED_PROPERTY_COUNT = 59;

// Parser ground truth (test8bit3).
const EXPECTED_PARSER = {
  sequenceBytes: 19658222,
  frameCount: 3,
  streamCount: 3,
  segmentCount: 9,
  resolvedRegionCount: 60,
  regionsPerGof: 20,
  sourceLabel: "uploadedSequence-directProps"
};

// --radius N (default 2)
function parseRadius() {
  const idx = process.argv.indexOf("--radius");
  if (idx !== -1 && process.argv[idx + 1] !== undefined) {
    const v = parseInt(process.argv[idx + 1], 10);
    if (Number.isFinite(v)) return v;
  }
  if (process.env.GS4_CACHE_RADIUS) {
    const v = parseInt(process.env.GS4_CACHE_RADIUS, 10);
    if (Number.isFinite(v)) return v;
  }
  return 2;
}
const radius = parseRadius();

// Per-radius test plan. test8bit3 has 3 frames; radius=2 covers all frames (so
// eviction cannot be exercised), radius=1 forces eviction + reload.
const PLANS = {
  2: {
    labelPrefix: "",
    reportName: "supersplat_gs4_uploaded_sequence_controller_headless_chrome.json",
    expectedMisses: 1,
    sequence: [
      { step: 0, frame: 0, expectOutcome: ["miss-load"], expectWindow: [0, 1, 2] },
      { step: 1, frame: 1, expectOutcome: ["hit", "in-flight-reuse"], expectWindow: [0, 1, 2] },
      { step: 2, frame: 2, expectOutcome: ["hit", "in-flight-reuse"], expectWindow: [0, 1, 2] },
      { step: 3, frame: 1, expectOutcome: ["hit"], expectWindow: [0, 1, 2] }
    ]
  },
  1: {
    labelPrefix: "radius1_",
    reportName: "supersplat_gs4_uploaded_sequence_controller_radius1_eviction_headless_chrome.json",
    expectedMisses: 2,
    sequence: [
      { step: 0, frame: 0, expectOutcome: ["miss-load"], expectWindow: [0, 1] },
      { step: 1, frame: 1, expectOutcome: ["hit", "in-flight-reuse"], expectWindow: [0, 1, 2] },
      { step: 2, frame: 2, expectOutcome: ["hit", "in-flight-reuse"], expectWindow: [1, 2], expectEvictedContains: [0], expectState: { 0: "evicted" } },
      { step: 3, frame: 0, expectOutcome: ["miss-load"], expectWindow: [0, 1], reload: true }
    ]
  }
};

const plan = PLANS[radius];
if (!plan) {
  console.error(`Unsupported radius ${radius}; supported: ${Object.keys(PLANS).join(", ")}`);
  process.exit(2);
}

const reportPath = path.join(artifactDir, plan.reportName);
const screenshotFor = (label) => path.join(artifactDir, `supersplat_gs4_uploaded_sequence_controller_${label}.png`);

const inputRoot = path.join(workspaceRoot, "Result", "bartender_semitracked", "test8bit3");
const files = {
  sequence: path.join(inputRoot, "sequence.bin"),
  wasmJs: path.join(workspaceRoot, "tmc2-8bit", "mpeg-pcc-tmc2", "bin", "gs4-reconstruction-wasm.js"),
  wasmWasm: path.join(workspaceRoot, "tmc2-8bit", "mpeg-pcc-tmc2", "bin", "gs4-reconstruction-wasm.wasm"),
  parserWasmJs: path.join(workspaceRoot, "tmc2-8bit", "mpeg-pcc-tmc2", "bin", "vpcc-sequence-parser-wasm.js"),
  parserWasmWasm: path.join(workspaceRoot, "tmc2-8bit", "mpeg-pcc-tmc2", "bin", "vpcc-sequence-parser-wasm.wasm")
};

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

// Routes exposed to the page. NOTE: deliberately no segment/reference routes —
// the uploaded path must work from sequence.bin + parser alone.
function handleApiRequest(req, res, requestUrl) {
  if (req.method === "GET" && requestUrl.pathname === "/api/vpcc/health") {
    sendJson(res, 200, {
      ok: true,
      files: Object.fromEntries(Object.entries(files).map(([key, value]) => [key, existsSync(value)]))
    });
    return true;
  }

  const routes = {
    "/api/vpcc/gs4-live/sequence": files.sequence,
    "/api/vpcc/gs4-wasm-js": files.wasmJs,
    "/api/vpcc/gs4-wasm-wasm": files.wasmWasm,
    "/api/vpcc/vpcc-parser-wasm-js": files.parserWasmJs,
    "/api/vpcc/vpcc-parser-wasm-wasm": files.parserWasmWasm
  };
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

async function evaluateJson(cdp, expression) {
  const result = await cdp.send("Runtime.evaluate", { expression, returnByValue: true });
  return result.result?.value ? JSON.parse(result.result.value) : null;
}

async function driveFrame(cdp, frameIndex, timeoutMs) {
  const expression = `window.__gs4UploadedSequenceControllerSetFrame(${frameIndex}).then((r) => JSON.stringify(r))`;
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

const sameSet = (a, b) => {
  const sa = [...new Set(a)].sort((x, y) => x - y);
  const sb = [...new Set(b)].sort((x, y) => x - y);
  return sa.length === sb.length && sa.every((v, i) => v === sb[i]);
};

function evaluateStep(planStep, report, screenshot) {
  const lastFrame = report?.lastFrame;
  const runtimeChecks = lastFrame?.runtimeChecks ?? {};
  const checks = {
    reportLoaded: !!report,
    sourceLabelUploaded: report?.sourceLabel === EXPECTED_PARSER.sourceLabel,
    currentFrameMatches: report?.currentFrameIndex === planStep.frame,
    currentRenderedFrameMatches: report?.currentRenderedFrame === planStep.frame,
    notLoading: report?.loading === false,
    noError: !report?.error,
    sceneCurrentOnly: report?.sceneCurrentOnly === true,
    renderLoadedFocused: !!lastFrame?.renderLoaded && !!lastFrame?.renderFocused,
    runtimeRcOk: runtimeChecks.rcOk === true,
    runtimeNonFiniteOk: runtimeChecks.nonFiniteOk === true,
    directPropsPreviouslyValidated: lastFrame?.directPropsPreviouslyValidated === true,
    splatCountExact: lastFrame?.splatCount === EXPECTED_SPLAT_COUNT,
    propertyCountExact: lastFrame?.propertyCount === EXPECTED_PROPERTY_COUNT,
    propertySource: lastFrame?.propertySource === "directProps",
    cacheOutcomeExpected: planStep.expectOutcome.includes(lastFrame?.cacheOutcome),
    cacheWindowExpected: sameSet(report?.cacheWindow ?? [], planStep.expectWindow)
  };
  if (planStep.expectEvictedContains) {
    checks.evictedContainsExpected = planStep.expectEvictedContains.every((f) => (report?.evictedFrames ?? []).includes(f));
  }
  if (planStep.expectState) {
    checks.stateExpected = Object.entries(planStep.expectState).every(([f, s]) => report?.cacheState?.[f] === s);
  }
  return {
    step: planStep.step,
    requestedFrame: planStep.frame,
    ok: Object.values(checks).every(Boolean),
    checks,
    sourceLabel: report?.sourceLabel ?? null,
    cacheOutcome: lastFrame?.cacheOutcome ?? null,
    currentRenderedFrame: report?.currentRenderedFrame ?? null,
    cacheWindow: report?.cacheWindow ?? null,
    cacheState: report?.cacheState ?? null,
    cacheHit: report?.cacheHit ?? null,
    cacheMiss: report?.cacheMiss ?? null,
    reusedInFlight: report?.reusedInFlight ?? null,
    prefetchedFrames: report?.prefetchedFrames ?? null,
    evictedFrames: report?.evictedFrames ?? null,
    failedFrames: report?.failedFrames ?? null,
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

function evaluateParserSource(parserInfo) {
  const checks = {
    parserInfoPresent: !!parserInfo,
    noParserError: !parserInfo?.error,
    sequenceBytesExact: parserInfo?.sequenceBytes === EXPECTED_PARSER.sequenceBytes,
    frameCountExact: parserInfo?.frameCount === EXPECTED_PARSER.frameCount,
    streamCountExact: parserInfo?.streamCount === EXPECTED_PARSER.streamCount,
    segmentCountExact: parserInfo?.segmentCount === EXPECTED_PARSER.segmentCount,
    resolvedRegionCountExact: parserInfo?.resolvedRegionCount === EXPECTED_PARSER.resolvedRegionCount,
    regionsPerGofExact: parserInfo?.regionsPerGof === EXPECTED_PARSER.regionsPerGof,
    sourceLabelUploaded: parserInfo?.sourceLabel === EXPECTED_PARSER.sourceLabel,
    usedStaticSegmentUrlsFalse: parserInfo?.usedStaticSegmentUrls === false,
    usedHardcodedRegionsFalse: parserInfo?.usedHardcodedRegions === false
  };
  return { ok: Object.values(checks).every(Boolean), checks, parserInfo: parserInfo ?? null };
}

async function main() {
  if (!existsSync(chromePath)) throw new Error(`Chrome executable not found: ${chromePath}`);
  if (!existsSync(distDir)) throw new Error(`SuperSplat dist directory not found: ${distDir}. Run npm.cmd run build first.`);
  for (const [name, filePath] of Object.entries(files)) {
    if (!existsSync(filePath)) throw new Error(`${name} not found: ${filePath}`);
  }

  await mkdir(artifactDir, { recursive: true });
  let serverError = null;
  const appServer = createAppServer((error) => { serverError = error; });
  const appPort = await listen(appServer, Number(process.env.GS4_SEQ_CTRL_APP_PORT || 0));
  const cdpPort = Number(process.env.GS4_SEQ_CTRL_CDP_PORT || await freePort());
  const profileDir = path.join(workspaceRoot, `.tmp_supersplat_gs4_uploaded_seq_ctrl_chrome_${process.pid}`);
  const appOrigin = `http://127.0.0.1:${appPort}`;
  const apiRoot = `${appOrigin}/api/vpcc`;

  const health = await fetch(`${appOrigin}/api/vpcc/health`).then((r) => r.json());
  if (!health.ok) throw new Error(`Health check failed: ${JSON.stringify(health)}`);

  const pageUrl = `${appOrigin}/?${new URLSearchParams({
    gs4UploadedSequenceControllerSmoke: "1",
    gs4ShMode: "channel-major",
    gs4OutputMode: "directProps",
    gs4CacheRadius: String(radius),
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

    console.log(`[runner] radius=${radius} navigating: ${pageUrl}`);
    await navigate(cdp, pageUrl);
    await waitForFunction(
      cdp,
      "typeof window.__gs4UploadedSequenceControllerSetFrame === 'function'",
      180000,
      "window.__gs4UploadedSequenceControllerSetFrame"
    );

    const parserInfo = await evaluateJson(cdp, "JSON.stringify(window.__gs4UploadedSequenceControllerParserInfo ?? null)");
    const parserSourceVerification = evaluateParserSource(parserInfo);
    if (!parserSourceVerification.ok && !firstFailurePoint) {
      firstFailurePoint = `parser source verification failed: ${JSON.stringify(parserSourceVerification.checks)}`;
    }

    for (const planStep of plan.sequence) {
      console.log(`[runner] radius=${radius} drive frame -> ${planStep.frame} (step ${planStep.step})`);
      const report = await driveFrame(cdp, planStep.frame, 900000);
      const label = `${plan.labelPrefix}step${planStep.step}_frame${planStep.frame}${planStep.reload ? "_reload" : ""}`;
      const shot = await captureScreenshot(cdp, screenshotFor(label));
      const evaluation = evaluateStep(planStep, report, shot);
      steps.push(evaluation);
      if (!evaluation.ok && !firstFailurePoint) {
        firstFailurePoint = `step ${planStep.step} (frame ${planStep.frame}) failed checks: ${JSON.stringify(evaluation.checks)}`;
      }
    }

    if (serverError) throw serverError;

    const finalStatus = await evaluateJson(cdp, "JSON.stringify(window.__gs4UploadedSequenceControllerStatus())");
    const finalCacheState = await evaluateJson(cdp, "JSON.stringify(window.__gs4UploadedSequenceControllerCache())");

    const lastStep = steps.at(-1);
    const noStaleOverwrite = steps.every((s) => s.checks.currentFrameMatches);
    const sceneCurrentOnly = steps.every((s) => s.checks.sceneCurrentOnly);
    const noDuplicateLoads = (lastStep?.cacheMiss ?? -1) === plan.expectedMisses;
    const sourceAlwaysUploaded = steps.every((s) => s.checks.sourceLabelUploaded);

    const finalReport = {
      ok: parserSourceVerification.ok &&
        steps.length === plan.sequence.length &&
        steps.every((s) => s.ok) &&
        noStaleOverwrite &&
        sceneCurrentOnly &&
        noDuplicateLoads &&
        sourceAlwaysUploaded,
      mode: "gs4-uploaded-sequence-controller-runner",
      radius,
      queryFlag: `gs4UploadedSequenceControllerSmoke=1&gs4OutputMode=directProps&gs4ShMode=channel-major&gs4CacheRadius=${radius}`,
      pageUrl,
      firstFailurePoint,
      outputMode: "directProps",
      shMode: "channel-major",
      parserSourceVerification,
      usedStaticSegmentUrls: false,
      usedHardcodedRegions: false,
      expected: {
        splatCount: EXPECTED_SPLAT_COUNT,
        propertyCount: EXPECTED_PROPERTY_COUNT,
        parser: EXPECTED_PARSER,
        frameSequence: plan.sequence.map((s) => s.frame),
        expectedMisses: plan.expectedMisses
      },
      steps,
      noStaleOverwrite,
      sceneCurrentOnly,
      noDuplicateLoads,
      sourceAlwaysUploaded,
      cacheSummary: {
        cacheHit: lastStep?.cacheHit ?? null,
        cacheMiss: lastStep?.cacheMiss ?? null,
        reusedInFlight: lastStep?.reusedInFlight ?? null,
        prefetchedFrames: lastStep?.prefetchedFrames ?? null,
        evictedFrames: lastStep?.evictedFrames ?? null,
        failedFrames: lastStep?.failedFrames ?? null,
        discardedStaleLoads: finalCacheState?.counters?.discardedStaleLoads ?? null,
        finalWindow: finalStatus?.cacheWindow ?? null,
        finalState: finalCacheState?.frameStates ?? null
      },
      memory: steps.map((s) => ({ step: s.step, frame: s.requestedFrame, cacheOutcome: s.cacheOutcome, afterRenderHeap: s.afterRenderHeap })),
      screenshots: steps.map((s) => s.screenshot),
      finalStatus,
      finalCacheState,
      runner: {
        browserExecutable: chromePath,
        pageUrl,
        servedRoutes: ["gs4-live/sequence", "gs4-wasm-js", "gs4-wasm-wasm", "vpcc-parser-wasm-js", "vpcc-parser-wasm-wasm"],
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
    mode: "gs4-uploaded-sequence-controller-runner",
    radius,
    error: error.message || String(error),
    firstFailurePoint: error.message || String(error),
    runner: { browserExecutable: chromePath, artifacts: { reportPath } }
  };
  await mkdir(artifactDir, { recursive: true });
  await writeFile(reportPath, JSON.stringify(failure, null, 2));
  console.error(error);
  process.exitCode = 1;
});
