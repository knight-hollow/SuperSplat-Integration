import { createServer } from "node:http";
import { createReadStream, existsSync, statSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { spawn, execSync } from "node:child_process";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

// File-handler uploaded-sequence smoke runner (default-on file-handler; no query flag).
//
// Serves dist (including same-origin static WASM under /static/lib/vpcc/) +
// sequence.bin for the import hook only. Does NOT expose WASM via /api/vpcc
// routes and does NOT pass wasmJsUrl/parserWasmJsUrl query overrides — validates
// the static-default WASM path used by manual `gs4:dev:fresh` testing.

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const defaultSupersplatRoot = path.resolve(__dirname, "..");

const supersplatRoot = process.env.SUPERSPLAT_ROOT
  ? path.resolve(process.env.SUPERSPLAT_ROOT)
  : defaultSupersplatRoot;
const repoRootDetectedFrom = process.env.SUPERSPLAT_ROOT ? "SUPERSPLAT_ROOT" : "import.meta.url";

const distDir = path.join(supersplatRoot, "dist");
const staticVpccDir = path.join(distDir, "static", "lib", "vpcc");

const SEQUENCE_REL = path.join("Result", "bartender_semitracked", "test8bit3", "sequence.bin");

function resolveWorkspaceRoot() {
  if (process.env.VPCC_WORKSPACE_ROOT) {
    return path.resolve(process.env.VPCC_WORKSPACE_ROOT);
  }
  let dir = supersplatRoot;
  for (let i = 0; i < 8; i++) {
    if (existsSync(path.join(dir, SEQUENCE_REL))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.resolve(supersplatRoot, "..");
}

const workspaceRoot = resolveWorkspaceRoot();
const artifactDir = path.join(workspaceRoot, "webcodecs_test", "artifacts");
const chromePath = process.env.GS4_SEQ_CTRL_BROWSER_PATH || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";

const inputRoot = path.join(workspaceRoot, "Result", "bartender_semitracked", "test8bit3");
const sequenceFile = process.env.GS4_SEQUENCE_FILE
  ? path.resolve(process.env.GS4_SEQUENCE_FILE)
  : path.join(inputRoot, "sequence.bin");

const radius = 2;
const reportPath = path.join(artifactDir, "supersplat_gs4_file_handler_uploaded_sequence_headless_chrome.json");
const screenshotFor = (label) => path.join(artifactDir, `supersplat_gs4_file_handler_uploaded_sequence_${label}.png`);

const expectedMisses = 1;

const STATIC_WASM_ARTIFACTS = [
  "gs4-reconstruction-wasm.js",
  "gs4-reconstruction-wasm.wasm",
  "vpcc-sequence-parser-wasm.js",
  "vpcc-sequence-parser-wasm.wasm"
];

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

// NOTE: deliberately no segment/reference/WASM API routes — WASM comes from dist static.
function handleApiRequest(req, res, requestUrl) {
  if (req.method === "GET" && requestUrl.pathname === "/api/vpcc/health") {
    sendJson(res, 200, {
      ok: true,
      sequence: existsSync(sequenceFile),
      staticWasm: Object.fromEntries(
        STATIC_WASM_ARTIFACTS.map((name) => [name, existsSync(path.join(staticVpccDir, name))])
      )
    });
    return true;
  }
  if (req.method === "GET" && requestUrl.pathname === "/api/vpcc/gs4-live/sequence") {
    if (!existsSync(sequenceFile)) sendJson(res, 404, { error: `Missing asset: ${sequenceFile}` });
    else streamFile(res, sequenceFile);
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

async function evaluateAwait(cdp, expression, timeoutMs, label) {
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

async function driveFrame(cdp, frameIndex, timeoutMs) {
  const expression = `window.__gs4FileHandlerUploadedSequenceSetFrame(${frameIndex}).then((r) => JSON.stringify(r))`;
  const value = await evaluateAwait(cdp, expression, timeoutMs, `driveFrame(${frameIndex})`);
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

const expectedCacheWindow = (frame, frameCount) => {
  const frames = [];
  for (let f = frame - radius; f <= frame + radius; f++) {
    if (f >= 0 && f < frameCount) frames.push(f);
  }
  return frames;
};

const makeFramePlan = (frameCount) => {
  if (frameCount >= 3) {
    return [
      { step: 0, frame: 0, expectOutcome: ["miss-load"], expectWindow: expectedCacheWindow(0, frameCount) },
      { step: 1, frame: 1, expectOutcome: ["hit", "in-flight-reuse"], expectWindow: expectedCacheWindow(1, frameCount) },
      { step: 2, frame: 2, expectOutcome: ["hit", "in-flight-reuse"], expectWindow: expectedCacheWindow(2, frameCount) },
      { step: 3, frame: 1, expectOutcome: ["hit"], expectWindow: expectedCacheWindow(1, frameCount) }
    ];
  }
  return [
    { step: 0, frame: 0, expectOutcome: ["miss-load", "hit"], expectWindow: [0] }
  ];
};

function summarizeTiming(info, report) {
  const lastFrame = report?.lastFrame;
  const timings = lastFrame?.timings ?? {};
  const decodeGeometryMs = timings.webcodecsDecodeGeometryMs ?? null;
  const decodePacked0Ms = timings.webcodecsDecodePacked0Ms ?? null;
  const decodePacked1Ms = timings.webcodecsDecodePacked1Ms ?? null;
  const decodeParts = [decodeGeometryMs, decodePacked0Ms, decodePacked1Ms].filter((v) => typeof v === "number");
  const reconstructionParts = [
    timings.wasmMetadataLoadMs,
    timings.wasmReconstructionMs,
    timings.directPropertyExportMs,
    timings.directPropertyReadMs
  ].filter((v) => typeof v === "number");
  const sum = (items) => items.length ? Number(items.reduce((a, b) => a + b, 0).toFixed(3)) : null;
  return {
    preDecodeMs: sum([info?.parseTimingMs, timings.fetchSegmentsMs].filter((v) => typeof v === "number")),
    decodeMs: sum(decodeParts),
    decodeGeometryMs,
    decodePacked0Ms,
    decodePacked1Ms,
    reconstructionMs: sum(reconstructionParts),
    reconstructionWasmMs: timings.wasmReconstructionMs ?? null,
    directPropsReadMs: timings.directPropertyReadMs ?? null,
    renderMs: lastFrame?.renderMs ?? null,
    totalMs: typeof info?.parseTimingMs === "number" && typeof lastFrame?.totalTimingMs === "number"
      ? Number((info.parseTimingMs + lastFrame.totalTimingMs).toFixed(3))
      : lastFrame?.totalTimingMs ?? null,
    raw: timings
  };
}

function evaluateStep(planStep, report, screenshot) {
  const lastFrame = report?.lastFrame;
  const runtimeChecks = lastFrame?.runtimeChecks ?? {};
  const checks = {
    reportLoaded: !!report,
    sourceLabelUploaded: report?.sourceLabel === "fileHandlerUploadedSequence-directProps",
    currentFrameMatches: report?.currentFrameIndex === planStep.frame,
    currentRenderedFrameMatches: report?.currentRenderedFrame === planStep.frame,
    notLoading: report?.loading === false,
    noError: !report?.error,
    sceneCurrentOnly: report?.sceneCurrentOnly === true,
    renderLoadedFocused: !!lastFrame?.renderLoaded && !!lastFrame?.renderFocused,
    runtimeRcOk: runtimeChecks.rcOk === true,
    runtimeNonFiniteOk: runtimeChecks.nonFiniteOk === true,
    directPropsPreviouslyValidated: lastFrame?.directPropsPreviouslyValidated === true,
    splatCountPositive: lastFrame?.splatCount > 0,
    propertyCountPositive: lastFrame?.propertyCount > 0,
    propertySource: lastFrame?.propertySource === "directProps",
    cacheOutcomeExpected: planStep.expectOutcome.includes(lastFrame?.cacheOutcome),
    cacheWindowExpected: sameSet(report?.cacheWindow ?? [], planStep.expectWindow)
  };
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

function evaluateFileHandler(info, fileHandlerUsed) {
  const wasm = info?.resolvedWasmUrls ?? {};
  const staticPath = (url) => typeof url === "string" && url.includes("/static/lib/vpcc/");
  const streamNames = new Set((info?.streams ?? []).map((stream) => stream.name));
  const checks = {
    fileHandlerUsed: fileHandlerUsed === true,
    infoPresent: !!info,
    handled: info?.handled === true,
    parserOk: info?.parserOk === true,
    detectedAsGs4Sequence: info?.detectedAsGs4Sequence === true,
    noError: !info?.error,
    sequenceBytesExact: info?.sequenceBytes === (existsSync(sequenceFile) ? statSync(sequenceFile).size : 0),
    frameCountPositive: info?.frameCount > 0,
    streamCountExact: info?.streamCount === 3,
    segmentCountExact: info?.segmentCount === info?.frameCount * info?.streamCount,
    resolvedRegionCountPositive: info?.resolvedRegionCount > 0,
    regionsPerGofPositive: info?.regionsPerGof > 0,
    requiredStreamsPresent: streamNames.has("geometry") && streamNames.has("packed_0") && streamNames.has("packed_1"),
    sourceLabel: info?.sourceLabel === "fileHandlerUploadedSequence-directProps",
    usedStaticSegmentUrlsFalse: info?.usedStaticSegmentUrls === false,
    usedHardcodedRegionsFalse: info?.usedHardcodedRegions === false,
    wasmFromStaticPath: staticPath(wasm.wasmJsUrl) && staticPath(wasm.wasmWasmUrl) &&
      staticPath(wasm.parserWasmJsUrl) && staticPath(wasm.parserWasmWasmUrl)
  };
  return { ok: Object.values(checks).every(Boolean), checks, info: info ?? null, resolvedWasmUrls: wasm };
}

async function main() {
  if (!existsSync(chromePath)) throw new Error(`Chrome executable not found: ${chromePath}`);

  console.log("[runner] build (committed static WASM in static/lib/vpcc -> dist)...");
  const staticSourceDir = path.join(supersplatRoot, "static", "lib", "vpcc");
  for (const name of STATIC_WASM_ARTIFACTS) {
    const p = path.join(staticSourceDir, name);
    if (!existsSync(p)) {
      throw new Error(
        `static WASM missing: ${p}. Fresh clone needs committed artifacts in static/lib/vpcc, ` +
        `or run npm run sync:gs4-wasm after building TMC2 WASM.`
      );
    }
  }
  execSync("npm.cmd run build", { cwd: supersplatRoot, stdio: "inherit" });

  if (!existsSync(distDir)) throw new Error(`SuperSplat dist directory not found: ${distDir}`);
  if (!existsSync(sequenceFile)) throw new Error(`sequence not found: ${sequenceFile}`);
  for (const name of STATIC_WASM_ARTIFACTS) {
    const p = path.join(staticVpccDir, name);
    if (!existsSync(p)) throw new Error(`static WASM missing in dist: ${p}. Run npm run build`);
  }

  await mkdir(artifactDir, { recursive: true });
  let serverError = null;
  const appServer = createAppServer((error) => { serverError = error; });
  const appPort = await listen(appServer, Number(process.env.GS4_SEQ_CTRL_APP_PORT || 0));
  const cdpPort = Number(process.env.GS4_SEQ_CTRL_CDP_PORT || await freePort());
  const profileDir = path.join(workspaceRoot, `.tmp_supersplat_gs4_filehandler_chrome_${process.pid}`);
  const appOrigin = `http://127.0.0.1:${appPort}`;
  const apiRoot = `${appOrigin}/api/vpcc`;

  const health = await fetch(`${appOrigin}/api/vpcc/health`).then((r) => r.json());
  if (!health.ok) throw new Error(`Health check failed: ${JSON.stringify(health)}`);

  // Default-on file-handler: no query flag required. Optional explicit enable still works.
  const query = new URLSearchParams(process.env.GS4_FILE_HANDLER_QUERY || "");
  if (process.env.GS4_DEBUG_FLAGS === "1" || process.env.GS4_DEBUG_FLAGS === "true") {
    query.set("gs4DebugStats", "1");
    query.set("gs4ValidateProps", "1");
    query.set("gs4TimingDetail", "1");
  }
  const queryString = query.toString();
  const pageUrl = process.env.GS4_FILE_HANDLER_PAGE_URL ||
    (queryString ? `${appOrigin}/?${queryString}` : `${appOrigin}/`);
  const sequenceUrl = `${apiRoot}/gs4-live/sequence`;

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

    console.log(`[runner] navigating: ${pageUrl}`);
    await navigate(cdp, pageUrl);

    // 1. Wait for the file-handler test hook (registered unless disabled via query flag).
    await waitForFunction(
      cdp,
      "typeof window.__gs4FileHandlerImportFile === 'function'",
      120000,
      "window.__gs4FileHandlerImportFile"
    );

    // 2. Upload sequence.bin THROUGH the real file-handler import pipeline.
    console.log("[runner] importing sequence.bin via file-handler pipeline");
    await evaluateAwait(
      cdp,
      `window.__gs4FileHandlerImportFile(${JSON.stringify(sequenceUrl)}, "sequence.bin").then((r) => r === true)`,
      300000,
      "file-handler import"
    );

    // 3. Wait for the controller hooks + frame 0 to finish rendering.
    await waitForFunction(
      cdp,
      "typeof window.__gs4FileHandlerUploadedSequenceSetFrame === 'function'",
      120000,
      "window.__gs4FileHandlerUploadedSequenceSetFrame"
    );
    await waitForFunction(
      cdp,
      "(() => { const s = window.__gs4FileHandlerUploadedSequenceStatus && window.__gs4FileHandlerUploadedSequenceStatus(); return !!s && s.loading === false && s.currentRenderedFrame === 0; })()",
      900000,
      "file-handler frame 0 render"
    );

    const fileHandlerUsed = (await evaluateJson(cdp, "JSON.stringify(window.__gs4FileHandlerUsed === true)")) === true;
    const fileHandlerInfo = await evaluateJson(cdp, "JSON.stringify(window.__gs4FileHandlerUploadedSequenceInfo ?? null)");
    const fileHandlerVerification = evaluateFileHandler(fileHandlerInfo, fileHandlerUsed);
    if (!fileHandlerVerification.ok && !firstFailurePoint) {
      firstFailurePoint = `file-handler verification failed: ${JSON.stringify(fileHandlerVerification.checks)}`;
    }

    // 4. Drive the real timeline 0/1/2/1. Step 0 reads the already-rendered frame 0.
    const framePlan = makeFramePlan(fileHandlerInfo?.frameCount ?? 0);
    for (const planStep of framePlan) {
      console.log(`[runner] drive frame -> ${planStep.frame} (step ${planStep.step})`);
      const report = await driveFrame(cdp, planStep.frame, 900000);
      const label = `step${planStep.step}_frame${planStep.frame}`;
      const shot = await captureScreenshot(cdp, screenshotFor(label));
      const evaluation = evaluateStep(planStep, report, shot);
      steps.push(evaluation);
      if (!evaluation.ok && !firstFailurePoint) {
        firstFailurePoint = `step ${planStep.step} (frame ${planStep.frame}) failed checks: ${JSON.stringify(evaluation.checks)}`;
      }
    }

    if (serverError) throw serverError;

    const finalStatus = await evaluateJson(cdp, "JSON.stringify(window.__gs4FileHandlerUploadedSequenceStatus())");
    const finalCacheState = await evaluateJson(cdp, "JSON.stringify(window.__gs4FileHandlerUploadedSequenceCache())");

    const lastStep = steps.at(-1);
    const noStaleOverwrite = steps.every((s) => s.checks.currentFrameMatches);
    const sceneCurrentOnly = steps.every((s) => s.checks.sceneCurrentOnly);
    const noDuplicateLoads = (lastStep?.cacheMiss ?? -1) === expectedMisses;
    const sourceAlwaysUploaded = steps.every((s) => s.checks.sourceLabelUploaded);
    const timing = summarizeTiming(fileHandlerInfo, finalStatus);

    const staticWasmInDist = STATIC_WASM_ARTIFACTS.map((name) => ({
      name,
      path: path.join(staticVpccDir, name),
      bytes: statSync(path.join(staticVpccDir, name)).size
    }));

    const finalReport = {
      ok: fileHandlerVerification.ok &&
        steps.length === framePlan.length &&
        steps.every((s) => s.ok) &&
        noStaleOverwrite &&
        sceneCurrentOnly &&
        noDuplicateLoads &&
        sourceAlwaysUploaded,
      mode: "gs4-file-handler-uploaded-sequence-runner",
      radius,
      featureFlag: "default-on (opt-out: gs4DisableUploadedSequenceFileHandler=1)",
      queryFlag: pageUrl.includes("?") ? pageUrl.split("?")[1] : "none",
      wasmUrlOverrides: "none (same-origin /static/lib/vpcc defaults)",
      pageUrl,
      importedVia: "file-handler import pipeline (window.__gs4FileHandlerImportFile -> events 'import' -> importFiles)",
      firstFailurePoint,
      outputMode: "directProps",
      shMode: fileHandlerInfo?.shMode ?? "unknown",
      fileHandlerUsed,
      fileHandlerVerification,
      supersplatRoot,
      repoRootDetectedFrom,
      distRoot: distDir,
      workspaceRoot,
      staticWasmInDist,
      wasmFromStaticPath: fileHandlerVerification.checks?.wasmFromStaticPath === true,
      usedStaticSegmentUrls: fileHandlerVerification.info?.usedStaticSegmentUrls ?? null,
      usedHardcodedRegions: fileHandlerVerification.info?.usedHardcodedRegions ?? null,
      expected: {
        parser: {
          sequenceBytes: existsSync(sequenceFile) ? statSync(sequenceFile).size : 0,
          requiredStreams: ["geometry", "packed_0", "packed_1"]
        },
        frameSequence: framePlan.map((s) => s.frame),
        expectedMisses
      },
      timing,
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
        supersplatRoot,
        repoRootDetectedFrom,
        distRoot: distDir,
        workspaceRoot,
        servedRoutes: ["gs4-live/sequence (import hook only)", "static/lib/vpcc/* (from dist)"],
        staticWasmInDist,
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
    mode: "gs4-file-handler-uploaded-sequence-runner",
    error: error.message || String(error),
    firstFailurePoint: error.message || String(error),
    supersplatRoot,
    repoRootDetectedFrom,
    distRoot: distDir,
    workspaceRoot,
    runner: {
      browserExecutable: chromePath,
      supersplatRoot,
      repoRootDetectedFrom,
      distRoot: distDir,
      workspaceRoot,
      artifacts: { reportPath }
    }
  };
  await mkdir(artifactDir, { recursive: true });
  await writeFile(reportPath, JSON.stringify(failure, null, 2));
  console.error(error);
  process.exitCode = 1;
});
