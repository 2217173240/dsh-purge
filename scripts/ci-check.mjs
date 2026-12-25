#!/usr/bin/env node
/**
 * ci-check.mjs —— 本地 / CI / Release 共享的唯一校验入口（单真源门禁）。
 *
 * 用法:
 *   node scripts/ci-check.mjs [--rc5 <@deepseek-ai>] [--skip-release-notes]
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { extractReleaseNotes } from "./extract-release-notes.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const skipReleaseNotes = args.includes("--skip-release-notes");
const rc5Idx = args.indexOf("--rc5");
const rc5Path = rc5Idx >= 0 ? args[rc5Idx + 1] : "";

function walkFiles(dir, exts) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  const visit = (cur) => {
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      if (ent.name === "node_modules" || ent.name === ".git") continue;
      const fp = path.join(cur, ent.name);
      if (ent.isDirectory()) visit(fp);
      else if (ent.isFile() && exts.some((ext) => ent.name.endsWith(ext))) out.push(fp);
    }
  };
  visit(dir);
  return out.sort();
}

// 1. 全量 JS / MJS / Shell 语法校验
const jsFiles = [
  ...walkFiles(path.join(REPO, "lib"), [".js", ".mjs"]),
  ...walkFiles(path.join(REPO, "bin"), [".js", ".mjs"]),
  ...walkFiles(path.join(REPO, "scripts"), [".js", ".mjs"]),
  path.join(REPO, "client.js"),
].filter((fp) => fs.existsSync(fp));

for (const fp of jsFiles) {
  execFileSync(process.execPath, ["--check", fp], { stdio: "pipe" });
}

const shFiles = walkFiles(path.join(REPO, "scripts"), [".sh"]);
for (const fp of shFiles) {
  const firstLine = fs.readFileSync(fp, "utf8").split("\n", 1)[0] || "";
  const shell = /bash/.test(firstLine) ? "bash" : "sh";
  execFileSync(shell, ["-n", fp], { stdio: "pipe" });
}
console.log(`[PASS] syntax (${jsFiles.length} js/mjs, ${shFiles.length} sh)`);

// 2. package.json 与全部导出子路径独立进程导入校验
const pkg = JSON.parse(fs.readFileSync(path.join(REPO, "package.json"), "utf8"));
const exportTargets = new Set();
if (typeof pkg.main === "string") exportTargets.add(pkg.main);
const HOST_ONLY_EXPORTS = new Set(["./client", "./redteam/tools"]);
for (const [sub, val] of Object.entries(pkg.exports || {})) {
  const rel = typeof val === "string" ? val : val?.default;
  if (typeof rel !== "string" || (!rel.endsWith(".js") && !rel.endsWith(".mjs"))) continue;
  const abs = path.resolve(REPO, rel);
  assert.ok(fs.existsSync(abs), `missing export target: ${rel}`);
  if (HOST_ONLY_EXPORTS.has(sub)) continue;
  exportTargets.add(rel);
}
for (const rel of exportTargets) {
  const abs = path.resolve(REPO, rel);
  assert.ok(fs.existsSync(abs), `missing export target: ${rel}`);
  execFileSync(
    process.execPath,
    ["--input-type=module", "-e", `await import(${JSON.stringify(pathToFileURL(abs).href)})`],
    { stdio: "pipe", cwd: REPO },
  );
}
console.log(`[PASS] exports (${exportTargets.size} entrypoints imported)`);

// 3. 预设组合（fail-closed 解析）与 REA 资产隔离落盘冒烟
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-purge-ci-"));
try {
  const { readPresetDefinition } = await import(pathToFileURL(path.join(REPO, "lib", "redteam", "preset-composition.js")).href);
  for (const id of ["redteam", "rea"]) {
    const def = readPresetDefinition(id, path.join(REPO, "presets", id));
    assert.ok(def && def.id === id && Array.isArray(def.plugins) && def.plugins.length > 0, `invalid preset ${id}`);
  }
  const prevHome = process.env.DSH_HOME;
  process.env.DSH_HOME = tmpHome;
  try {
    const { installReaAssets } = await import(pathToFileURL(path.join(REPO, "lib", "rea", "index.js")).href);
    const res = installReaAssets(() => {});
    assert.ok(res.preset >= 1 && res.skills >= 1, `rea assets incomplete: ${JSON.stringify(res)}`);
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
  }
} finally {
  fs.rmSync(tmpHome, { recursive: true, force: true });
}
console.log("[PASS] presets & rea assets dry-run");

// 4. 完整兼容与模块回归（verify-compat.mjs）
const verifyArgs = [path.join(REPO, "scripts", "verify-compat.mjs")];
if (rc5Path) verifyArgs.push("--rc5", rc5Path);
execFileSync(process.execPath, verifyArgs, { stdio: "inherit", cwd: REPO });

// 5. release-notes.md 与 package.json 版本对齐校验（防止 Release workflow 漂移失败）
if (!skipReleaseNotes) {
  const notes = extractReleaseNotes(path.join(REPO, "release-notes.md"), pkg.version);
  assert.ok(notes.length >= 20, `release notes for ${pkg.version} too short`);
  console.log(`[PASS] release-notes aligned (# ${pkg.version}, ${notes.length} chars)`);
}
