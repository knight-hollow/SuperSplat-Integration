import { copyFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const supersplatRoot = path.resolve(__dirname, "..");
const workspaceRoot = path.resolve(supersplatRoot, "..");
const srcDir = path.join(workspaceRoot, "tmc2-8bit", "mpeg-pcc-tmc2", "bin");
const destDir = path.join(supersplatRoot, "static", "lib", "vpcc");

const artifacts = [
  "gs4-reconstruction-wasm.js",
  "gs4-reconstruction-wasm.wasm",
  "vpcc-sequence-parser-wasm.js",
  "vpcc-sequence-parser-wasm.wasm"
];

mkdirSync(destDir, { recursive: true });

console.log(`[sync:gs4-wasm] source: ${srcDir}`);
console.log(`[sync:gs4-wasm] dest:   ${destDir}`);
console.log("");

let ok = true;
for (const name of artifacts) {
  const src = path.join(srcDir, name);
  const dest = path.join(destDir, name);
  if (!existsSync(src)) {
    console.error(`[sync:gs4-wasm] MISSING source: ${src}`);
    ok = false;
    continue;
  }
  copyFileSync(src, dest);
  const size = statSync(dest).size;
  console.log(`[sync:gs4-wasm] ${name} -> ${dest} (${size} bytes)`);
}

if (!ok) {
  console.error("\n[sync:gs4-wasm] failed: build TMC2 WASM first (tmc2-8bit/mpeg-pcc-tmc2/bin).");
  process.exit(1);
}

console.log("\n[sync:gs4-wasm] done. Browser URLs:");
for (const name of artifacts) {
  console.log(`  /static/lib/vpcc/${name}`);
}
