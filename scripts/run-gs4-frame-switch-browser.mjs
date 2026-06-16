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
const chromePath = process.env.GS4_FRAME_SWITCH_BROWSER_PATH || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";

const reportPath = path.join(artifactDir, "supersplat_gs4_frame_switch_headless_chrome.json");
const screenshotForStep = {
  frame0: path.join(artifactDir, "supersplat_gs4_frame_switch_frame0.png"),
  frame1: path.join(artifactDir, "supersplat_gs4_frame_switch_frame1.png"),
  frame2: path.join(artifactDir, "supersplat_gs4_frame_switch_frame2.png"),
  prevFrame1: path.join(artifactDir, "supersplat_gs4_frame_switch_prev_frame1.png")
};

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

async function handleApiRequest(req, res, requestUrl, onReport, onError) {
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
  if (req.method === "POST" && requestUrl.pathname === "/api/vpcc/gs4-frame-switch-report") {
    const body = await readRequestBody(req);
    const report = JSON.parse(body.toString("utf8"));
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ ok: true }));
    onReport(report);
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
    else await streamFile(res, filePath);
    return true;
  }
  return false;
}

function createAppServer(onReport, onError) {
  return createServer(async (req, res) => {
    try {
      if (req.method === "OPTIONS") return sendJson(res, 204, {});
      const requestUrl = new URL(req.url || "/", "http://127.0.0.1");
      if (requestUrl.pathname.startsWith("/api/vpcc/")) {
        const handled = await handleApiRequest(req, res, requestUrl, onReport, onError);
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
  const pageTarget = targets.find((target) => target.type === "page" && target.url?.includes("gs4FrameSwitch=1")) ||
    targets.find((target) => target.type === "page");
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

async function waitForPageHook(cdp) {
  for (let i = 0; i < 300; i++) {
    const result = await cdp.send("Runtime.evaluate", {
      expression: "typeof window.__gs4FrameSwitchLoadFrame === 'function'",
      returnByValue: true
    });
    if (result.result?.value === true) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("Timed out waiting for frame switch page hook");
}

async function clickButton(cdp, buttonId) {
  await cdp.send("Runtime.evaluate", {
    expression: `document.querySelector('[data-gs4-frame-switch-button="${buttonId}"]').click()`,
    returnByValue: true
  });
}

async function buttonsDisabled(cdp) {
  const result = await cdp.send("Runtime.evaluate", {
    expression: "Array.from(document.querySelectorAll('[data-gs4-frame-switch-button]')).every((button) => button.disabled)",
    returnByValue: true
  });
  return result.result?.value === true;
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
  const reports = [];
  const waiters = [];
  let reportError = null;
  const onReport = (report) => {
    reports.push(report);
    const waiter = waiters.shift();
    if (waiter) waiter(report);
  };
  const onError = (error) => {
    reportError = error;
  };
  const appServer = createAppServer(onReport, onError);
  const appPort = await listen(appServer, Number(process.env.GS4_FRAME_SWITCH_APP_PORT || 0));
  const cdpPort = Number(process.env.GS4_FRAME_SWITCH_CDP_PORT || await freePort());
  const profileDir = path.join(workspaceRoot, `.tmp_supersplat_gs4_frame_switch_chrome_${process.pid}`);
  const appOrigin = `http://127.0.0.1:${appPort}`;
  const health = {
    app: {
      url: `${appOrigin}/health`,
      response: await fetch(`${appOrigin}/health`).then((r) => ({ ok: r.ok, status: r.status }))
    },
    appApi: {
      url: `${appOrigin}/api/vpcc/health`,
      response: await fetch(`${appOrigin}/api/vpcc/health`).then((r) => r.json())
    }
  };
  if (!health.app.response.ok || !health.appApi.response.ok) {
    throw new Error(`Health check failed: ${JSON.stringify(health)}`);
  }

  const query = new URLSearchParams({
    gs4FrameSwitch: "1",
    gs4ShMode: "channel-major",
    gs4ApiRoot: `${appOrigin}/api/vpcc`,
    gs4FrameSwitchReportUrl: `${appOrigin}/api/vpcc/gs4-frame-switch-report`
  });
  const pageUrl = `${appOrigin}/?${query}`;
  const launchArgs = buildLaunchArgs(profileDir, cdpPort, pageUrl);
  let chrome;
  let chromeStderr = "";
  let cdp;
  const screenshots = [];
  const steps = [
    { name: "frame0", button: "frame-0", expectedFrame: 0, screenshot: screenshotForStep.frame0 },
    { name: "next-frame1", button: "next", expectedFrame: 1, screenshot: screenshotForStep.frame1 },
    { name: "next-frame2", button: "next", expectedFrame: 2, screenshot: screenshotForStep.frame2 },
    { name: "previous-frame1", button: "previous", expectedFrame: 1, screenshot: screenshotForStep.prevFrame1 }
  ];

  try {
    chrome = spawn(chromePath, launchArgs, { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
    chrome.stderr?.on("data", (chunk) => {
      const text = chunk.toString("utf8");
      chromeStderr += text;
      console.error(`[chrome] ${text.trim()}`);
    });
    chrome.on("error", (error) => {
      reportError = error;
    });

    cdp = await connectPageCdp(cdpPort);
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await waitForPageHook(cdp);

    const stepResults = [];
    for (const step of steps) {
      const reportPromise = new Promise((resolve) => waiters.push(resolve));
      await clickButton(cdp, step.button);
      const disabledDuringLoad = await buttonsDisabled(cdp);
      const report = await withTimeout(reportPromise, 900000, `${step.name} frame switch report`);
      if (!report.ok || !report.frame?.summary?.exact || report.currentFrameIndex !== step.expectedFrame) {
        throw new Error(`${step.name} failed: ${JSON.stringify(report.error || report.summary || report)}`);
      }
      const screenshot = await captureScreenshot(cdp, step.screenshot);
      screenshots.push({ step: step.name, frameIndex: step.expectedFrame, ...screenshot });
      stepResults.push({
        ...step,
        disabledDuringLoad,
        report,
        screenshot
      });
    }

    if (reportError) throw reportError;
    const finalReport = {
      ok: true,
      mode: "webcodecs-to-wasm-frame-switch-runner",
      firstFailurePoint: null,
      browser: reports.at(-1)?.browser || null,
      steps: stepResults,
      reports,
      screenshots,
      runner: {
        browserExecutable: chromePath,
        launchFlags: launchArgs,
        pageUrl,
        health,
        inputPaths: {
          ...files,
          gofs: gofFiles
        },
        artifacts: {
          reportPath,
          screenshots: screenshotForStep
        },
        chromeStderrTail: chromeStderr.split(/\r?\n/).slice(-40).join("\n").trim()
      }
    };
    await writeFile(reportPath, JSON.stringify(finalReport, null, 2));
    console.log(JSON.stringify(finalReport, null, 2));
    process.exitCode = stepResults.every((step) =>
      step.report.ok &&
      step.report.frame?.summary?.exact &&
      step.report.summary?.mismatchCount === 0 &&
      step.disabledDuringLoad &&
      !step.report.concurrentLoadPrevented
    ) && screenshots.every((shot) => shot.captured) ? 0 : 1;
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
    error: error.message || String(error),
    firstFailurePoint: error.message || String(error),
    runner: {
      browserExecutable: chromePath,
      artifacts: {
        reportPath,
        screenshots: screenshotForStep
      }
    }
  };
  await mkdir(artifactDir, { recursive: true });
  await writeFile(reportPath, JSON.stringify(failure, null, 2));
  console.error(error);
  process.exitCode = 1;
});
