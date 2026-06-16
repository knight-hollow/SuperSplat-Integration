import { createServer } from "node:http";
import { createReadStream, existsSync, statSync, readFileSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import net from "node:net";
import path from "node:path";

// Default-off uploaded-sequence PARSER smoke runner.
// Serves dist + sequence.bin + the vpcc-sequence-parser WASM, drives the
// browser-side parser via ?gs4UploadedSequenceSmoke=1, and validates the
// extracted metadata (frameCount / streams / segments / resolved regions).
// No WebCodecs decode, no reconstruction, no render.

const workspaceRoot = "D:\\Internship\\VPCC";
const supersplatRoot = path.join(workspaceRoot, "SuperSplat-Integration");
const distDir = path.join(supersplatRoot, "dist");
const artifactDir = path.join(workspaceRoot, "webcodecs_test", "artifacts");
const chromePath = process.env.GS4_SEQ_CTRL_BROWSER_PATH || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";

const reportPath = path.join(artifactDir, "supersplat_gs4_uploaded_sequence_parser_headless_chrome.json");

const inputRoot = path.join(workspaceRoot, "Result", "bartender_semitracked", "test8bit3");
const segmentRoot = path.join(inputRoot, "extracted_validate", "segments");
const nativeMetadataPath = path.join(inputRoot, "extracted_validate", "metadata.json");

const files = {
  sequence: path.join(inputRoot, "sequence.bin"),
  parserWasmJs: path.join(workspaceRoot, "tmc2-8bit", "mpeg-pcc-tmc2", "bin", "vpcc-sequence-parser-wasm.js"),
  parserWasmWasm: path.join(workspaceRoot, "tmc2-8bit", "mpeg-pcc-tmc2", "bin", "vpcc-sequence-parser-wasm.wasm")
};

// Expected ground truth (test8bit3).
const EXPECTED = {
  sequenceBytes: 19658222,
  frameCount: 3,
  segmentCount: 9,
  resolvedRegionCount: 60,
  regionsPerGof: 20,
  mapsPerGof: 21,
  streamDims: {
    geometry: { width: 1024, height: 2496 },
    packed_0: { width: 4096, height: 2496 },
    packed_1: { width: 4096, height: 9984 }
  },
  packed1Gof0Bytes: 1734760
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

function streamFile(res, filePath) {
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
    const onError = (error) => { server.off("error", onError); reject(error); };
    server.on("error", onError);
    server.listen(preferredPort, "127.0.0.1", () => { server.off("error", onError); resolve(); });
  });
  return server.address().port;
}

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
      if (req.method !== "GET" && req.method !== "HEAD") { res.writeHead(405); res.end(); return; }
      let rel = decodeURIComponent(requestUrl.pathname);
      if (rel === "/") rel = "/index.html";
      const filePath = path.resolve(distDir, rel.slice(1));
      const indexPath = path.join(distDir, "index.html");
      if (!filePath.toLowerCase().startsWith(distDir.toLowerCase() + path.sep) ||
          !existsSync(filePath) || !statSync(filePath).isFile()) {
        streamFile(res, indexPath);
        return;
      }
      streamFile(res, filePath);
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

function buildLaunchArgs(profileDir, cdpPort) {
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
    "about:blank"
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
      } catch (error) { lastError = error; }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw lastError || new Error("Chrome DevTools page list unavailable");
  })(), 15000, "Chrome DevTools page list");
  const pageTarget = targets.find((target) => target.type === "page");
  if (!pageTarget?.webSocketDebuggerUrl) throw new Error(`Could not find page DevTools target: ${JSON.stringify(targets)}`);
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

async function waitForValue(cdp, expression, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    const result = await cdp.send("Runtime.evaluate", { expression, returnByValue: true });
    if (result.exceptionDetails) lastError = result.exceptionDetails.text;
    else if (result.result?.value === true) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs} ms${lastError ? ` (last: ${lastError})` : ""}`);
}

function loadNativeSegmentSizes() {
  // Authoritative native VpccExtractVideoStreams segment sizes (per GOF).
  const meta = JSON.parse(readFileSync(nativeMetadataPath, "utf8"));
  const sizes = {};
  for (const stream of meta.streams || []) {
    for (const seg of stream.segments || []) {
      sizes[`${stream.name}:${seg.gofIndex}`] = seg.writtenByteLength;
    }
  }
  return sizes;
}

function fileSha256(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function evaluate(report) {
  const streamByName = Object.fromEntries((report?.streams || []).map((s) => [s.name, s]));
  const seg = (frame, stream) => (report?.perFrameSegments?.[frame] || {})[stream];
  const checks = {
    smokeReported: !!report,
    smokeOk: report?.ok === true,
    noError: !report?.error,
    sequenceBytes: report?.sequenceBytes === EXPECTED.sequenceBytes,
    frameCount: report?.frameCount === EXPECTED.frameCount,
    streamCount: report?.streamCount === 3,
    hasGeometry: !!streamByName.geometry,
    hasPacked0: !!streamByName.packed_0,
    hasPacked1: !!streamByName.packed_1,
    geometryDims: streamByName.geometry?.width === EXPECTED.streamDims.geometry.width && streamByName.geometry?.height === EXPECTED.streamDims.geometry.height,
    packed0Dims: streamByName.packed_0?.width === EXPECTED.streamDims.packed_0.width && streamByName.packed_0?.height === EXPECTED.streamDims.packed_0.height,
    packed1Dims: streamByName.packed_1?.width === EXPECTED.streamDims.packed_1.width && streamByName.packed_1?.height === EXPECTED.streamDims.packed_1.height,
    segmentCount: report?.segmentCount === EXPECTED.segmentCount,
    perFrameSegmentsPresent: [0, 1, 2].every((f) => seg(f, "geometry") > 0 && seg(f, "packed_0") > 0 && seg(f, "packed_1") > 0),
    packed1Gof0Size: seg(0, "packed_1") === EXPECTED.packed1Gof0Bytes,
    resolvedRegionCount: report?.resolvedRegionCount === EXPECTED.resolvedRegionCount,
    regionsPerGof: report?.regionsPerGof === EXPECTED.regionsPerGof,
    mapsPerGof: report?.mapsPerGof === EXPECTED.mapsPerGof,
    packed0Roles: ["opacity", "scale", "rotation"].every((r) => (report?.packed0Roles || []).includes(r)),
    packed1Roles: (report?.packed1Roles || []).some((r) => /spherical/i.test(r))
  };
  return checks;
}

function compareSegments(report, nativeSizes) {
  const results = [];
  for (const segment of report?.segments || []) {
    const key = `${segment.stream}:${segment.frameIndex}`;
    const nativeSize = nativeSizes[key];
    const segmentFile = path.join(segmentRoot, `${segment.stream}_gof_${segment.frameIndex}.hevc`);
    const fileExists = existsSync(segmentFile);
    const entry = {
      segment: key,
      stream: segment.stream,
      frameIndex: segment.frameIndex,
      parserBytes: segment.byteLength,
      parserSha256: segment.sha256,
      nativeMetadataBytes: nativeSize ?? null,
      sizeMatchesNativeMetadata: nativeSize !== undefined ? segment.byteLength === nativeSize : null,
      nativeFileExists: fileExists,
      nativeFileBytes: fileExists ? statSync(segmentFile).size : null,
      nativeFileSha256: fileExists ? fileSha256(segmentFile) : null,
      shaMatchesNativeFile: fileExists ? segment.sha256 === fileSha256(segmentFile) : null,
      firstMismatchOffset: null
    };
    results.push(entry);
  }
  return results;
}

async function main() {
  if (!existsSync(chromePath)) throw new Error(`Chrome executable not found: ${chromePath}`);
  if (!existsSync(distDir)) throw new Error(`SuperSplat dist directory not found: ${distDir}. Run npm.cmd run build first.`);
  for (const [name, filePath] of Object.entries(files)) {
    if (!existsSync(filePath)) throw new Error(`${name} not found: ${filePath}`);
  }
  if (!existsSync(nativeMetadataPath)) throw new Error(`Native metadata not found: ${nativeMetadataPath}`);

  await mkdir(artifactDir, { recursive: true });
  const nativeSizes = loadNativeSegmentSizes();

  let serverError = null;
  const appServer = createAppServer((error) => { serverError = error; });
  const appPort = await listen(appServer, Number(process.env.GS4_SEQ_CTRL_APP_PORT || 0));
  const cdpPort = Number(process.env.GS4_SEQ_CTRL_CDP_PORT || await freePort());
  const profileDir = path.join(workspaceRoot, `.tmp_supersplat_gs4_parser_chrome_${process.pid}`);
  const appOrigin = `http://127.0.0.1:${appPort}`;
  const apiRoot = `${appOrigin}/api/vpcc`;

  const health = await fetch(`${appOrigin}/api/vpcc/health`).then((r) => r.json());
  if (!health.ok) throw new Error(`Health check failed: ${JSON.stringify(health)}`);

  const pageUrl = `${appOrigin}/?${new URLSearchParams({
    gs4UploadedSequenceSmoke: "1",
    gs4ShMode: "channel-major",
    gs4ApiRoot: apiRoot
  })}`;

  let chrome;
  let chromeStderr = "";
  let cdp;
  let firstFailurePoint = null;

  try {
    chrome = spawn(chromePath, buildLaunchArgs(profileDir, cdpPort), { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
    chrome.stderr?.on("data", (chunk) => { chromeStderr += chunk.toString("utf8"); });
    chrome.on("error", (error) => { serverError = error; });

    cdp = await connectPageCdp(cdpPort);
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");

    console.log(`[runner] navigating: ${pageUrl}`);
    await cdp.send("Page.navigate", { url: pageUrl });

    await waitForValue(cdp, "typeof window.__gs4RunUploadedSequenceParserSmoke === 'function'", 120000, "parser smoke registration");
    await waitForValue(cdp, "!!window.__gs4UploadedSequenceSmoke", 120000, "parser smoke report");

    const reportRaw = await cdp.send("Runtime.evaluate", {
      expression: "JSON.stringify(window.__gs4UploadedSequenceSmoke)",
      returnByValue: true
    });
    const report = reportRaw.result?.value ? JSON.parse(reportRaw.result.value) : null;
    if (serverError) throw serverError;

    const checks = evaluate(report);
    const segmentCompare = compareSegments(report, nativeSizes);
    const allSizesMatchNative = segmentCompare.every((s) => s.sizeMatchesNativeMetadata === true);
    const anyNativeFiles = segmentCompare.some((s) => s.nativeFileExists);
    const allShaMatchNativeFiles = anyNativeFiles ? segmentCompare.every((s) => s.shaMatchesNativeFile !== false) : null;

    const ok = Object.values(checks).every(Boolean) && allSizesMatchNative && (allShaMatchNativeFiles !== false);
    if (!ok) {
      const failedChecks = Object.entries(checks).filter(([, v]) => !v).map(([k]) => k);
      firstFailurePoint = failedChecks.length ? `failed checks: ${failedChecks.join(", ")}` :
        (!allSizesMatchNative ? "segment sizes did not match native metadata" : "sha mismatch vs native files");
    }

    const finalReport = {
      ok,
      mode: "gs4-uploaded-sequence-parser-runner",
      queryFlag: "gs4UploadedSequenceSmoke=1",
      pageUrl,
      firstFailurePoint,
      expected: EXPECTED,
      checks,
      smokeReport: report,
      segmentCompare,
      segmentSizeCompare: {
        allSizesMatchNativeMetadata: allSizesMatchNative,
        nativeFilesPresent: anyNativeFiles,
        allSha256MatchNativeFiles: allShaMatchNativeFiles,
        note: anyNativeFiles
          ? "Per-segment SHA256 compared against on-disk native .hevc segment files."
          : "Native .hevc segment files were not present; sizes were compared against native metadata.json and per-segment SHA256 is self-reported."
      },
      runner: {
        browserExecutable: chromePath,
        pageUrl,
        artifacts: { reportPath },
        nativeMetadataPath,
        parserWasm: { js: files.parserWasmJs, wasm: files.parserWasmWasm },
        chromeStderrTail: chromeStderr.split(/\r?\n/).slice(-40).join("\n").trim()
      }
    };
    await writeFile(reportPath, JSON.stringify(finalReport, null, 2));
    console.log(JSON.stringify({ ...finalReport, smokeReport: { ...report, regions: `[${report?.regions?.length ?? 0} regions omitted]` } }, null, 2));
    process.exitCode = ok ? 0 : 1;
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
    mode: "gs4-uploaded-sequence-parser-runner",
    error: error.message || String(error),
    firstFailurePoint: error.message || String(error),
    runner: { browserExecutable: chromePath, artifacts: { reportPath } }
  };
  await mkdir(artifactDir, { recursive: true });
  await writeFile(reportPath, JSON.stringify(failure, null, 2));
  console.error(error);
  process.exitCode = 1;
});
