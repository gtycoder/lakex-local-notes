import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

const root = process.cwd();
const errors = [];

function walk(dir) {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "dist" || entry === "target") continue;
    const full = path.join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) walk(full);
    else if (/\.(ts|tsx|js|jsx)$/.test(entry)) checkFile(full);
  }
}

function checkFile(file) {
  const rel = path.relative(root, file);
  if (rel.startsWith(path.join("src", "lib", "tauri"))) return;
  const text = readFileSync(file, "utf8");
  if (/__TAURI__|@tauri-apps\//.test(text)) {
    errors.push(rel + ": Tauri 调用只允许在 src/lib/tauri");
  }
  if (!rel.startsWith(path.join("src", "mobile")) && /(?:from\s+["'](?:electron|@capacitor\/)|require\(["'](?:electron|@capacitor\/))/.test(text)) {
    errors.push(rel + ": production UI 不得引用 Electron/Capacitor");
  }
}

walk(path.join(root, "src"));

const coreCargo = path.join(root, "crates", "lakex-core", "Cargo.toml");
if (readFileSync(coreCargo, "utf8").match(/^tauri\s*=|tauri-build|tauri-plugin/m)) {
  errors.push("crates/lakex-core/Cargo.toml: core 不得依赖 Tauri");
}

const coreSources = [];
function walkRs(dir) {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) walkRs(full);
    else if (entry.endsWith(".rs")) coreSources.push(full);
  }
}
walkRs(path.join(root, "crates", "lakex-core", "src"));
for (const file of coreSources) {
  const text = readFileSync(file, "utf8");
  if (/\btauri::|use tauri/.test(text)) errors.push(path.relative(root, file) + ": core 不得引用 tauri");
}

if (errors.length) {
  console.error(errors.join("\n"));
  process.exit(1);
}
console.log("tauri boundaries: ok");
