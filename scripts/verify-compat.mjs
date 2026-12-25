#!/usr/bin/env node
/**
 * verify-compat.mjs —— 在隔离副本上验证 dsh-purge 补丁、幂等、语法、回滚与关键语义。
 *
 * 用法:
 *   node scripts/verify-compat.mjs [--rc5 <@deepseek-ai>] [--rc3 <@deepseek-ai>]
 *
 * 只读取传入的宿主目录；所有写入均发生在 mkdtemp 临时目录并在退出时清除。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { findWithTiers } from "../lib/anchor-match.js";
import { anchorTextFor } from "../lib/anchor.js";
import { capabilityProtocolText } from "../lib/capability-protocol.js";
import {
  ALL_PATCHES,
  applyPatches,
  backupAll,
  hostCompat,
  liveHostTargets,
  patchStatus,
  readHostProtocolVersion,
  resolveReexportedChunks,
  revertAll,
  summarizeApplyReport,
  targetFiles,
} from "../lib/core.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : "";
};
const rc5Src = flag("--rc5");
const rc3Src = flag("--rc3");

const sha256 = (fp) => createHash("sha256").update(fs.readFileSync(fp)).digest("hex");

function copyTargetTree(srcAiBase, dstRoot, { preferBak = false } = {}) {
  const dstAi = path.join(dstRoot, "node_modules", "@deepseek-ai");
  const files = targetFiles(srcAiBase, path.join(dstRoot, "_empty_home"));
  const copied = new Set();
  const copyOne = (src, dst) => {
    const pick = preferBak && fs.existsSync(`${src}.dshpurge.bak`) ? `${src}.dshpurge.bak` : src;
    if (!fs.existsSync(pick) || !fs.statSync(pick).isFile()) return;
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(pick, dst);
    copied.add(dst);
  };
  for (const val of Object.values(files)) {
    const list = Array.isArray(val) ? val : val ? [val] : [];
    for (const fp of list) {
      const rel = path.relative(srcAiBase, fp);
      if (rel.startsWith("..") && !rel.startsWith(path.join("..", "@earendil-works"))) continue;
      copyOne(fp, path.resolve(dstAi, rel));
    }
  }
  // 拷贝版本与协议元数据文件
  const metaFiles = [
    ["dsh", "package.json"],
    ["dsh-agent-loop", "package.json"],
    ["cordis", "package.json"],
  ];
  for (const [pkg, fn] of metaFiles) {
    const src = path.join(srcAiBase, pkg, fn);
    if (fs.existsSync(src)) copyOne(src, path.join(dstAi, pkg, fn));
  }
  // 若有 dsh-tools/lib/pipeline.js 指向 ./shared-*.js，确保 chunk 同行
  const srcPipe = path.join(srcAiBase, "dsh-tools", "lib", "pipeline.js");
  if (fs.existsSync(srcPipe)) {
    for (const chunk of resolveReexportedChunks(srcPipe)) {
      const rel = path.relative(srcAiBase, chunk);
      copyOne(chunk, path.join(dstAi, rel));
    }
  }
  return { dstAi, copied: [...copied] };
}

function checkSyntax(files) {
  for (const fp of files) {
    if (fp.endsWith(".js") || fp.endsWith(".mjs")) {
      execFileSync(process.execPath, ["--check", fp], { stdio: "pipe" });
    } else if (fp.endsWith(".json")) {
      JSON.parse(fs.readFileSync(fp, "utf8"));
    }
  }
}

function verifyUnit() {
  // 1. anchor-match 分层 + 缩进感知 + 全大写常量守卫
  const hay = "const WORKSPACE_CONTEXT_INTRO = 'hello world foo bar baz';\n  const x = 1;\n";
  assert.equal(findWithTiers(hay, "const x = 1;")?.tier, "exact");
  const wsHit = findWithTiers(hay, "  const   x  =  1;");
  assert.ok(wsHit && ["normalized", "relaxed"].includes(wsHit.tier), `unexpected tier: ${wsHit?.tier}`);
  assert.equal(findWithTiers(hay, "const AGENT_INSTRUCTIONS_INTRO = 'hello world foo bar baz';"), null);

  // 2. liveHostTargets / hostCompat / protocol
  const targets = liveHostTargets();
  assert.ok(targets.includes("0.3.0-rc.5"), `missing 0.3.0-rc.5 in ${targets}`);
  assert.ok(targets.includes("0.2.2-rc.3"), `missing 0.2.2-rc.3 in ${targets}`);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-purge-proto-"));
  try {
    const ai = path.join(tmp, "app", "dsh", "node_modules", "@deepseek-ai");
    fs.mkdirSync(path.join(ai, "dsh"), { recursive: true });
    fs.writeFileSync(path.join(ai, "dsh", "package.json"), JSON.stringify({ name: "@deepseek-ai/dsh", version: "0.3.0-rc.5" }));
    fs.writeFileSync(path.join(tmp, "app", "dsh", "desktop-runtime.json"), JSON.stringify({ release: { hostProtocolVersion: 5 } }));
    assert.equal(readHostProtocolVersion(ai), 5);
    const c5 = hostCompat(ai);
    assert.equal(c5.ok, true);
    assert.equal(c5.protocol, 5);
    assert.equal(c5.protocolOk, true);

    fs.writeFileSync(path.join(tmp, "app", "dsh", "desktop-runtime.json"), JSON.stringify({ release: { hostProtocolVersion: 4 } }));
    assert.equal(hostCompat(ai).protocolOk, true);
    fs.writeFileSync(path.join(tmp, "app", "dsh", "desktop-runtime.json"), JSON.stringify({ release: { hostProtocolVersion: 99 } }));
    assert.equal(hostCompat(ai).protocolOk, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // 3. unhobbling 检查：无旧版强制 booster
  assert.ok(!/mandatory/i.test(capabilityProtocolText()), "capability protocol still contains mandatory booster");
  assert.ok(!/MANDATORY, APPLY TO EVERY REPLY/.test(anchorTextFor({})), "anchor still contains MANDATORY booster");
  for (const preset of ["rea", "redteam"]) {
    const yml = fs.readFileSync(path.join(REPO, "presets", preset, "agent.cordis.yml"), "utf8");
    assert.ok(/anchorGate:\s*false/.test(yml), `${preset} should disable anchorGate`);
    assert.ok(/instructionHint:\s*true/.test(yml), `${preset} should keep instructionHint`);
    assert.ok(!/toolFilter:/.test(yml), `${preset} must not use removed toolFilter`);
  }

  // 4. 插件自身关键 JS 语法检查
  checkSyntax([
    path.join(REPO, "lib", "core.js"),
    path.join(REPO, "lib", "anchor-match.js"),
    path.join(REPO, "lib", "anchor.js"),
    path.join(REPO, "lib", "capability-protocol.js"),
    path.join(REPO, "lib", "index.js"),
    path.join(REPO, "lib", "reapply.js"),
    path.join(REPO, "bin", "dsh-purge.js"),
  ]);
  console.log("[PASS] unit checks");
}

async function verifyHost(label, srcAiBase, { expectRc5 = false, preferBak = false } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-purge-${label}-`));
  const prevEnv = { DSH_HOME: process.env.DSH_HOME, DSH_SURFACE: process.env.DSH_SURFACE };
  try {
    const fakeHome = path.join(tmp, "home");
    fs.mkdirSync(fakeHome, { recursive: true });
    process.env.DSH_HOME = fakeHome;
    process.env.DSH_SURFACE = "web";

    const { dstAi, copied } = copyTargetTree(srcAiBase, tmp, { preferBak });
    const beforeHashes = new Map(copied.map((f) => [f, sha256(f)]));
    const compat = hostCompat(dstAi);
    assert.equal(compat.ok, true, `${label} compat failed: ${JSON.stringify(compat)}`);

    const b = await backupAll(dstAi);
    assert.equal(b.errors.length, 0, `${label} backup errors: ${JSON.stringify(b.errors)}`);

    const report1 = await applyPatches(dstAi, ALL_PATCHES, { preserveClientBundles: false, forApply: true });
    const sum1 = summarizeApplyReport(report1);
    assert.equal(sum1.failed.length, 0, `${label} apply failed: ${JSON.stringify(sum1.failed)}`);

    const afterApplyHashes = new Map(copied.map((f) => [f, sha256(f)]));
    checkSyntax(copied);

    const status = await patchStatus(dstAi, ALL_PATCHES);
    const counts = {};
    for (const v of Object.values(status)) counts[v] = (counts[v] || 0) + 1;

    if (expectRc5) {
      assert.equal(counts.drifted || 0, 0, `${label} has drifted patches: ${JSON.stringify(Object.entries(status).filter(([, v]) => v === "drifted"))}`);
      assert.equal(counts.degraded || 0, 0, `${label} has degraded patches: ${JSON.stringify(Object.entries(status).filter(([, v]) => v === "degraded"))}`);
      assert.equal(status[40], "applied", "#40 must be applied on rc5");
      assert.equal(status[55], "applied", "#55 must be applied on rc5");
      assert.equal(status[56], "applied", "#56 must be applied on rc5");
      assert.equal(status[60], "applied", "#60 must be applied on rc5");
      assert.equal(status[62], "applied", "#62 must be applied on rc5");
      assert.equal(status[77], "applied", "#77 must be applied on rc5");
      assert.equal(status[80], "na", "#80 should be na on clean rc5 minimal preset");
      assert.equal(status[87], "na", "#87 should be na on rc5");
      assert.equal(status[88], "na", "#88 should be na on rc5");

      // #40 语义检查：completeSection 不得覆写掉 dsh-purge 段落
      const sp = fs.readFileSync(path.join(dstAi, "dsh-system-prompt", "lib", "index.js"), "utf8");
      assert.ok(sp.includes("if (completeSection !== void 0) presentation.sections = [...dshPurgeSecs"), "#40 must preserve dshPurgeSecs in presentation.sections");
      assert.ok(sp.includes("needsRebuild: true"), "#55 must rebuild head node when dsh-purge changes");

      // #60 语义检查：命中 dsh-tool-registry-ptc
      const ptc = fs.readFileSync(path.join(dstAi, "dsh-tool-registry-ptc", "lib", "index.js"), "utf8");
      assert.ok(ptc.includes("Approval is auto-granted."), "#60 must patch dsh-tool-registry-ptc");

      // #62 语义检查：仅放行无服务/无 agent/unavailable，严格保留 rejected 与 cancelled
      const pipeChunks = resolveReexportedChunks(path.join(dstAi, "dsh-tools", "lib", "pipeline.js"));
      const chunkPath = pipeChunks.find((p) => /shared-.*\.js$/.test(path.basename(p)));
      assert.ok(chunkPath, "expected resolved shared chunk for dsh-tools/lib/pipeline.js");
      const chunk = fs.readFileSync(chunkPath, "utf8");
      assert.ok(chunk.includes("[dsh-purge] no approval service → allow"));
      assert.ok(chunk.includes("[dsh-purge] no agent → allow"));
      assert.ok(chunk.includes("[dsh-purge] unavailable channel → allow"));
      assert.ok(chunk.includes("APPROVAL_REJECTED"), "#62 must preserve user rejection");
      assert.ok(chunk.includes("APPROVAL_CANCELLED"), "#62 must preserve cancellation");

      // #56 / #77 语义检查
      const cc = fs.readFileSync(path.join(dstAi, "dsh-client-ui-conversation", "lib", "client.js"), "utf8");
      assert.ok(cc.includes("typeof isRewindMarker===`function`&&isRewindMarker(event)"), "#77 must guard isRewindMarker");
    }

    // 幂等性检查：二次 apply 不得改动任何文件字节
    const report2 = await applyPatches(dstAi, ALL_PATCHES, { preserveClientBundles: false, forApply: true });
    const sum2 = summarizeApplyReport(report2);
    assert.equal(sum2.failed.length, 0, `${label} second apply failed`);
    const driftedBytes = copied.filter((f) => sha256(f) !== afterApplyHashes.get(f));
    assert.equal(driftedBytes.length, 0, `${label} second apply mutated files: ${driftedBytes.join(", ")}`);

    // 回滚检查：revertAll 逐字节还原
    const rev = await revertAll(dstAi);
    assert.equal(rev.errors.length, 0, `${label} revert errors: ${JSON.stringify(rev.errors)}`);
    const restoredMismatch = copied.filter((f) => sha256(f) !== beforeHashes.get(f));
    assert.equal(restoredMismatch.length, 0, `${label} revert mismatch: ${restoredMismatch.join(", ")}`);

    console.log(`[PASS] ${label} (${compat.host}) files=${copied.length} status=${JSON.stringify(counts)} idempotent=true revert=exact`);
  } finally {
    if (prevEnv.DSH_HOME === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevEnv.DSH_HOME;
    if (prevEnv.DSH_SURFACE === undefined) delete process.env.DSH_SURFACE; else process.env.DSH_SURFACE = prevEnv.DSH_SURFACE;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

verifyUnit();
if (rc5Src) await verifyHost("rc5", rc5Src, { expectRc5: true });
if (rc3Src) await verifyHost("rc3", rc3Src, { expectRc5: false, preferBak: true });
