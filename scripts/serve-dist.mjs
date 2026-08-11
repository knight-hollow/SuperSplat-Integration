// Development-only static server that hosts `dist` under a configurable base
// path, so a production build can be exercised the way GitHub Pages serves a
// project page (`https://<user>.github.io/<repository>/`) instead of only at
// the origin root.
//
// Usage:
//   npm run build                       (root deployment)
//   node scripts/serve-dist.mjs
//
//   set BASE_HREF=/SuperSplat-Integration/ && npm run build
//   node scripts/serve-dist.mjs --base /SuperSplat-Integration/

import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const supersplatRoot = path.resolve(__dirname, "..");

const readArg = (name) => {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
};

const distDir = path.resolve(readArg("dist") || process.env.GS4_DIST_DIR || path.join(supersplatRoot, "dist"));
const port = Number(readArg("port") || process.env.GS4_DIST_PORT || 5173);
const host = process.env.GS4_DIST_HOST || "127.0.0.1";

const rawBase = readArg("base") || process.env.GS4_DIST_BASE || "/";
const basePath = `/${rawBase.replace(/^\/+|\/+$/g, "")}${rawBase.replace(/^\/+|\/+$/g, "") ? "/" : ""}`;

if (!existsSync(distDir)) {
  console.error(`dist directory not found: ${distDir} (run npm run build first)`);
  process.exit(1);
}

const contentType = (filePath) => {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".html") return "text/html; charset=utf-8";
  if (ext === ".js" || ext === ".mjs") return "text/javascript; charset=utf-8";
  if (ext === ".css") return "text/css; charset=utf-8";
  if (ext === ".wasm") return "application/wasm";
  if (ext === ".json") return "application/json; charset=utf-8";
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".svg") return "image/svg+xml";
  if (ext === ".webp") return "image/webp";
  if (ext === ".map") return "application/json; charset=utf-8";
  return "application/octet-stream";
};

const sendFile = (res, filePath) => {
  const size = statSync(filePath).size;
  res.writeHead(200, {
    "Content-Type": contentType(filePath),
    "Content-Length": size,
    "Cache-Control": "no-store"
  });
  const stream = createReadStream(filePath);
  stream.on("error", () => res.destroy());
  res.on("close", () => stream.destroy());
  stream.pipe(res);
};

const server = createServer((req, res) => {
  const requestUrl = new URL(req.url || "/", `http://${host}:${port}`);
  const pathname = decodeURIComponent(requestUrl.pathname);

  if (basePath !== "/" && !pathname.startsWith(basePath)) {
    if (`${pathname}/` === basePath) {
      res.writeHead(302, { Location: basePath });
      res.end();
      return;
    }
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end(`not found (site is mounted at ${basePath})`);
    return;
  }

  const relative = pathname.slice(basePath.length) || "index.html";
  const filePath = path.resolve(distDir, relative);
  const indexPath = path.join(distDir, "index.html");

  if (!filePath.toLowerCase().startsWith(distDir.toLowerCase()) ||
      !existsSync(filePath) ||
      !statSync(filePath).isFile()) {
    sendFile(res, indexPath);
    return;
  }

  sendFile(res, filePath);
});

server.listen(port, host, () => {
  console.log(`SuperSplat dist server: http://${host}:${port}${basePath}`);
  console.log(`serving ${distDir}`);
});
