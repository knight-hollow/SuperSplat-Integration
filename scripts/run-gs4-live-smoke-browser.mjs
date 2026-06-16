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
const chromePath = process.env.GS4_LIVE_SMOKE_BROWSER_PATH || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";

const gofArgIndex = process.argv.findIndex((arg) => arg === "--gof" || arg === "-g");
const gofIndex = Number(
  gofArgIndex >= 0
    ? process.argv[gofArgIndex + 1]
    : process.env.GS4_LIVE_SMOKE_GOF ?? 0
);
if (!Number.isInteger(gofIndex) || gofIndex < 0 || gofIndex > 2) {
  throw new Error(`Invalid GOF index '${gofIndex}'. Expected 0, 1, or 2.`);
}

const reportPath = path.join(artifactDir, `supersplat_gs4_live_gof${gofIndex}_headless_chrome.json`);
const screenshotPath = path.join(artifactDir, `supersplat_gs4_live_gof${gofIndex}_headless_chrome.png`);

const inputRoot = path.join(workspaceRoot, "Result", "bartender_semitracked", "test8bit3");
const segmentRoot = path.join(inputRoot, "extracted_validate", "segments");
const files = {
  sequence: path.join(inputRoot, "sequence.bin"),
  reference: path.join(inputRoot, "frame_0000.verify.8bitdecoder.decoded.bin"),
  geometry: path.join(segmentRoot, `geometry_gof_${gofIndex}.hevc`),
  packed0: path.join(segmentRoot, `packed_0_gof_${gofIndex}.hevc`),
  packed1: path.join(segmentRoot, `packed_1_gof_${gofIndex}.hevc`),
  wasmJs: path.join(workspaceRoot, "tmc2-8bit", "mpeg-pcc-tmc2", "bin", "gs4-reconstruction-wasm.js"),
  wasmWasm: path.join(workspaceRoot, "tmc2-8bit", "mpeg-pcc-tmc2", "bin", "gs4-reconstruction-wasm.wasm")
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

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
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

function createAppServer() {
  return createServer(async (req, res) => {
    try {
      if (req.method === "OPTIONS") return sendJson(res, 204, {});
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
      const requestUrl = new URL(req.url || "/", "http://127.0.0.1");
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
      sendJson(res, 500, { error: String(error?.stack || error?.message || error) });
    }
  });
}

function createApiServer(resolveReport, rejectReport) {
  return createServer(async (req, res) => {
    try {
      if (req.method === "OPTIONS") return sendJson(res, 204, {});
      const requestUrl = new URL(req.url || "/", "http://127.0.0.1");
      if (req.method === "GET" && requestUrl.pathname === "/api/vpcc/health") {
        return sendJson(res, 200, {
          ok: true,
          files: Object.fromEntries(Object.entries(files).map(([key, value]) => [key, existsSync(value)]))
        });
      }
      if (req.method === "POST" && requestUrl.pathname === "/api/vpcc/gs4-live-report") {
        const body = await readRequestBody(req);
        const report = JSON.parse(body.toString("utf8"));
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        res.end(JSON.stringify({ ok: true }));
        resolveReport(report);
        return;
      }
      const routes = {
        "/api/vpcc/gs4-live/sequence": files.sequence,
        "/api/vpcc/gs4-live/reference": files.reference,
        [`/api/vpcc/gs4-live/geometry-gof-${gofIndex}`]: files.geometry,
        [`/api/vpcc/gs4-live/packed-0-gof-${gofIndex}`]: files.packed0,
        [`/api/vpcc/gs4-live/packed-1-gof-${gofIndex}`]: files.packed1,
        "/api/vpcc/gs4-wasm-js": files.wasmJs,
        "/api/vpcc/gs4-wasm-wasm": files.wasmWasm
      };
      const filePath = routes[requestUrl.pathname];
      if (req.method === "GET" && filePath) {
        if (!existsSync(filePath)) return sendJson(res, 404, { error: `Missing asset: ${filePath}` });
        await streamFile(res, filePath);
        return;
      }
      sendJson(res, 404, { error: "not found" });
    } catch (error) {
      rejectReport(error);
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
  const targets = await withTimeout(
    fetch(`http://127.0.0.1:${cdpPort}/json`).then((r) => r.json()),
    10000,
    "Chrome DevTools page list"
  );
  const pageTarget = targets.find((target) => target.type === "page" && target.url?.includes("gs4LiveSmoke=1")) ||
    targets.find((target) => target.type === "page");
  if (!pageTarget?.webSocketDebuggerUrl) {
    throw new Error(`Could not find page DevTools target: ${JSON.stringify(targets)}`);
  }
  const wsUrl = pageTarget.webSocketDebuggerUrl;
  if (typeof WebSocket !== "function") {
    throw new Error("Node WebSocket global is unavailable; cannot capture screenshot");
  }
  const socket = new WebSocket(wsUrl);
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

async function captureScreenshot(cdpPort, outputPath) {
  const cdp = await connectPageCdp(cdpPort);
  try {
    await cdp.send("Page.enable");
    const screenshot = await cdp.send("Page.captureScreenshot", {
      format: "png",
      fromSurface: true,
      captureBeyondViewport: false
    });
    await writeFile(outputPath, Buffer.from(screenshot.data, "base64"));
    return { captured: true, path: outputPath, bytes: statSync(outputPath).size };
  } finally {
    cdp.socket.close();
  }
}

async function main() {
  if (!existsSync(chromePath)) throw new Error(`Chrome executable not found: ${chromePath}`);
  if (!existsSync(distDir)) throw new Error(`SuperSplat dist directory not found: ${distDir}. Run npm.cmd run build first.`);
  for (const [name, filePath] of Object.entries(files)) {
    if (!existsSync(filePath)) throw new Error(`${name} not found: ${filePath}`);
  }

  await mkdir(artifactDir, { recursive: true });
  const appServer = createAppServer();
  let resolveReport;
  let rejectReport;
  const reportPromise = new Promise((resolve, reject) => {
    resolveReport = resolve;
    rejectReport = reject;
  });
  const apiServer = createApiServer(resolveReport, rejectReport);
  const appPort = await listen(appServer, Number(process.env.GS4_LIVE_SMOKE_APP_PORT || 0));
  const apiPort = await listen(apiServer, Number(process.env.GS4_LIVE_SMOKE_API_PORT || 0));
  const cdpPort = Number(process.env.GS4_LIVE_SMOKE_CDP_PORT || await freePort());
  const profileDir = path.join(workspaceRoot, `.tmp_supersplat_gs4_live_smoke_gof${gofIndex}_chrome_${process.pid}`);

  const appOrigin = `http://127.0.0.1:${appPort}`;
  const apiOrigin = `http://127.0.0.1:${apiPort}`;
  const health = {
    app: {
      url: `${appOrigin}/health`,
      response: await fetch(`${appOrigin}/health`).then((r) => ({ ok: r.ok, status: r.status }))
    },
    api: {
      url: `${apiOrigin}/api/vpcc/health`,
      response: await fetch(`${apiOrigin}/api/vpcc/health`).then((r) => r.json())
    }
  };

  if (!health.app.response.ok || !health.api.response.ok) {
    throw new Error(`Health check failed: ${JSON.stringify(health)}`);
  }

  const query = new URLSearchParams({
    gs4LiveSmoke: "1",
    gof: String(gofIndex),
    gs4ShMode: "channel-major",
    gs4ReportUrl: `${apiOrigin}/api/vpcc/gs4-live-report`,
    sequenceUrl: `${apiOrigin}/api/vpcc/gs4-live/sequence`,
    referenceUrl: `${apiOrigin}/api/vpcc/gs4-live/reference`,
    geometryUrl: `${apiOrigin}/api/vpcc/gs4-live/geometry-gof-${gofIndex}`,
    packed0Url: `${apiOrigin}/api/vpcc/gs4-live/packed-0-gof-${gofIndex}`,
    packed1Url: `${apiOrigin}/api/vpcc/gs4-live/packed-1-gof-${gofIndex}`,
    wasmJsUrl: `${apiOrigin}/api/vpcc/gs4-wasm-js`,
    wasmWasmUrl: `${apiOrigin}/api/vpcc/gs4-wasm-wasm`
  });
  const pageUrl = `${appOrigin}/?${query}`;
  const launchArgs = buildLaunchArgs(profileDir, cdpPort, pageUrl);
  let chrome;
  try {
    chrome = spawn(chromePath, launchArgs, { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
    let chromeStderr = "";
    chrome.stderr?.on("data", (chunk) => {
      const text = chunk.toString("utf8");
      chromeStderr += text;
      console.error(`[chrome] ${text.trim()}`);
    });
    chrome.on("error", rejectReport);

    const pageReport = await withTimeout(reportPromise, 900000, `GOF${gofIndex} live smoke report`);
    const screenshot = await captureScreenshot(cdpPort, screenshotPath).catch((error) => ({
      captured: false,
      path: screenshotPath,
      error: error.message || String(error)
    }));
    const finalReport = {
      ...pageReport,
      runner: {
        browserExecutable: chromePath,
        launchFlags: launchArgs,
        pageUrl,
        health,
        inputPaths: files,
        artifacts: {
          reportPath,
          screenshotPath
        },
        gofIndex,
        chromeStderrTail: chromeStderr.split(/\r?\n/).slice(-40).join("\n").trim()
      },
      screenshot
    };
    await writeFile(reportPath, JSON.stringify(finalReport, null, 2));
    console.log(JSON.stringify(finalReport, null, 2));
    process.exitCode = finalReport.ok && finalReport.summary?.exact && screenshot.captured ? 0 : 1;
  } finally {
    chrome?.kill();
    appServer.close();
    apiServer.close();
    await rm(profileDir, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch(async (error) => {
  const failure = {
    ok: false,
    error: error.message || String(error),
    runner: {
      browserExecutable: chromePath,
      artifacts: {
        reportPath,
        screenshotPath
      }
    }
  };
  await mkdir(artifactDir, { recursive: true });
  await writeFile(reportPath, JSON.stringify(failure, null, 2));
  console.error(error);
  process.exitCode = 1;
});
