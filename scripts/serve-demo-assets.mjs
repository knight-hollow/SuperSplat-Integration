// Development-only static server for the large GS4 / V-PCC demo bitstreams.
//
// The demo application never knows about local Windows paths: it only fetches
// `<assetBase>/<filename>`. During development point the app at this server with
// `?gs4DemoAssetBase=http://127.0.0.1:5174/`; in production the same filenames
// are served from GitHub Release assets (or any other host).
//
// Usage:
//   node scripts/serve-demo-assets.mjs [--dir <path>] [--port <port>]
//   GS4_DEMO_ASSET_DIR=D:\path\to\Result26.1 node scripts/serve-demo-assets.mjs
//
// Files are indexed recursively and served by basename, which matches the flat
// layout of GitHub Release assets.

import { createReadStream, existsSync, readdirSync, statSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const supersplatRoot = path.resolve(__dirname, "..");

const readArg = (name) => {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
};

const readArgs = (name) => {
  const values = [];
  process.argv.forEach((value, index) => {
    if (value === `--${name}` && process.argv[index + 1]) {
      values.push(process.argv[index + 1]);
    }
  });
  return values;
};

const assetDirs = [
  ...readArgs("dir"),
  ...(process.env.GS4_DEMO_ASSET_DIR ? [process.env.GS4_DEMO_ASSET_DIR] : [])
].map(dir => path.resolve(dir));

if (assetDirs.length === 0) {
  assetDirs.push(path.resolve(path.join(supersplatRoot, "..", "Result26.1")));
}

const assetDir = assetDirs[0];
const port = Number(readArg("port") || process.env.GS4_DEMO_ASSET_PORT || 5174);
const host = process.env.GS4_DEMO_ASSET_HOST || "127.0.0.1";

for (const dir of assetDirs) {
  if (!existsSync(dir)) {
    console.error(`demo asset directory not found: ${dir}`);
    console.error("pass --dir <path> or set GS4_DEMO_ASSET_DIR");
    process.exit(1);
  }
}

const indexAssets = (roots) => {
  const files = new Map();
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && !files.has(entry.name)) {
        files.set(entry.name, full);
      }
    }
  };
  roots.forEach(walk);
  return files;
};

const assets = indexAssets(assetDirs);

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,HEAD,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type,Range",
  "Access-Control-Expose-Headers": "Content-Length,Content-Range,Accept-Ranges"
};

const server = createServer((req, res) => {
  if (req.method === "OPTIONS") {
    res.writeHead(204, corsHeaders);
    res.end();
    return;
  }

  const requestUrl = new URL(req.url || "/", `http://${host}:${port}`);

  if (requestUrl.pathname === "/" || requestUrl.pathname === "/index.json") {
    res.writeHead(200, { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ assetDirs, files: [...assets.keys()].sort() }, null, 2));
    return;
  }

  const name = path.basename(decodeURIComponent(requestUrl.pathname));
  const filePath = assets.get(name);

  if (!filePath || !existsSync(filePath)) {
    res.writeHead(404, { ...corsHeaders, "Content-Type": "text/plain; charset=utf-8" });
    res.end(`not found: ${name}`);
    return;
  }

  const size = statSync(filePath).size;
  const headers = {
    ...corsHeaders,
    "Accept-Ranges": "bytes",
    "Cache-Control": "no-store",
    "Content-Type": "application/octet-stream"
  };

  const rangeHeader = req.headers.range;
  const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader || "");

  if (match) {
    const start = match[1] ? Number(match[1]) : 0;
    const end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
    if (start > end || start >= size) {
      res.writeHead(416, { ...headers, "Content-Range": `bytes */${size}` });
      res.end();
      return;
    }
    res.writeHead(206, {
      ...headers,
      "Content-Range": `bytes ${start}-${end}/${size}`,
      "Content-Length": end - start + 1
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    const stream = createReadStream(filePath, { start, end });
    stream.on("error", () => res.destroy());
    res.on("close", () => stream.destroy());
    stream.pipe(res);
    return;
  }

  res.writeHead(200, { ...headers, "Content-Length": size });
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  const stream = createReadStream(filePath);
  stream.on("error", () => res.destroy());
  res.on("close", () => stream.destroy());
  stream.pipe(res);
});

server.listen(port, host, () => {
  const origin = `http://${host}:${port}`;
  console.log(`GS4 demo asset server: ${origin}`);
  console.log(`serving ${assets.size} files from ${assetDirs.join(", ")}`);
  console.log(`open SuperSplat with: ?gs4DemoAssetBase=${origin}/`);
});
