import { copyFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const supersplatRoot = path.resolve(__dirname, "..");
const workspaceRoot = path.resolve(supersplatRoot, "..");
const destDir = path.join(supersplatRoot, "static", "lib", "vpcc");

const artifacts = [
  "gs4-reconstruction-wasm.js",
  "gs4-reconstruction-wasm.wasm",
  "vpcc-sequence-parser-wasm.js",
  "vpcc-sequence-parser-wasm.wasm"
];

const optional = process.argv.includes("--optional");

const defaultTmc2Bin = path.join(workspaceRoot, "tmc2-8bit", "mpeg-pcc-tmc2", "bin");
const srcDir = process.env.TMC2_BIN_DIR
  ? path.resolve(process.env.TMC2_BIN_DIR)
  : defaultTmc2Bin;

function missingArtifacts(dir) {
  return artifacts.filter((name) => !existsSync(path.join(dir, name)));
}

function printArtifactSizes(dir, label) {
  console.log(`[sync:gs4-wasm] ${label}: ${dir}`);
  for (const name of artifacts) {
    const filePath = path.join(dir, name);
    if (!existsSync(filePath)) {
      console.log(`  ${name}: MISSING`);
    } else {
      console.log(`  ${name}: ${statSync(filePath).size} bytes`);
    }
  }
}

mkdirSync(destDir, { recursive: true });

const srcMissing = missingArtifacts(srcDir);
const destMissing = missingArtifacts(destDir);

console.log(`[sync:gs4-wasm] source: ${srcDir}`);
console.log(`[sync:gs4-wasm] dest:   ${destDir}`);
if (process.env.TMC2_BIN_DIR) {
  console.log(`[sync:gs4-wasm] TMC2_BIN_DIR override: ${process.env.TMC2_BIN_DIR}`);
}
console.log("");

if (srcMissing.length === artifacts.length) {
  if (optional && destMissing.length === 0) {
    console.log("[sync:gs4-wasm] TMC2 bin not found; using committed static WASM artifacts.");
    printArtifactSizes(destDir, "static (in use)");
    console.log("\n[sync:gs4-wasm] skipped copy. Browser URLs:");
    for (const name of artifacts) {
      console.log(`  /static/lib/vpcc/${name}`);
    }
    process.exit(0);
  }
  console.error("[sync:gs4-wasm] TMC2 bin not found and static WASM artifacts are incomplete.");
  if (destMissing.length > 0) {
    console.error(`[sync:gs4-wasm] missing in static/lib/vpcc: ${destMissing.join(", ")}`);
  }
  console.error("\n[sync:gs4-wasm] Build TMC2 WASM and run: npm run sync:gs4-wasm");
  console.error("  or set TMC2_BIN_DIR to your mpeg-pcc-tmc2/bin directory.");
  process.exit(1);
}

if (srcMissing.length > 0) {
  console.error(`[sync:gs4-wasm] incomplete TMC2 bin (missing: ${srcMissing.join(", ")})`);
  if (optional && destMissing.length === 0) {
    console.log("[sync:gs4-wasm] TMC2 bin incomplete; using committed static WASM artifacts.");
    printArtifactSizes(destDir, "static (in use)");
    process.exit(0);
  }
  process.exit(1);
}

let copyFailed = false;
for (const name of artifacts) {
  const src = path.join(srcDir, name);
  const dest = path.join(destDir, name);
  try {
    copyFileSync(src, dest);
    const size = statSync(dest).size;
    console.log(`[sync:gs4-wasm] copied ${name} (${size} bytes)`);
  } catch (error) {
    console.error(`[sync:gs4-wasm] failed to copy ${name}: ${error.message}`);
    copyFailed = true;
  }
}

if (copyFailed) {
  console.error("\n[sync:gs4-wasm] copy failed; existing static files were not removed.");
  process.exit(1);
}

console.log("");
printArtifactSizes(destDir, "static (updated)");
console.log("\n[sync:gs4-wasm] done. Browser URLs:");
for (const name of artifacts) {
  console.log(`  /static/lib/vpcc/${name}`);
}
