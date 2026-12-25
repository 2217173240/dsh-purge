#!/usr/bin/env node
/**
 * extract-release-notes.mjs —— 从 release-notes.md 提取当前版本的专属发布说明。
 *
 * 用法:
 *   node scripts/extract-release-notes.mjs [version] [--out <file>]
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function extractReleaseNotes(notesPath, version) {
  const text = fs.readFileSync(notesPath, "utf8").replace(/\r\n/g, "\n");
  const lines = text.split("\n");
  const want = `# ${version}`;
  const first = (lines[0] || "").trim();
  if (first !== want) {
    throw new Error(`release-notes.md 第一行必须是 "${want}"，当前为 "${first}"`);
  }
  const out = [lines[0]];
  for (let i = 1; i < lines.length; i += 1) {
    if (/^# \d+\.\d+\.\d+/.test(lines[i])) break;
    out.push(lines[i]);
  }
  const section = out.join("\n").trim();
  if (section.length <= want.length) {
    throw new Error(`release-notes.md 中 "${want}" 节正文为空`);
  }
  return `${section}\n`;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const outIdx = args.indexOf("--out");
  const outFile = outIdx >= 0 ? args[outIdx + 1] : "";
  const versionArg = args.find((a, idx) => !a.startsWith("--") && (outIdx < 0 || idx !== outIdx + 1));
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO, "package.json"), "utf8"));
  const version = versionArg || pkg.version;
  const body = extractReleaseNotes(path.join(REPO, "release-notes.md"), version);
  if (outFile) {
    fs.writeFileSync(outFile, body, "utf8");
  } else {
    process.stdout.write(body);
  }
}
