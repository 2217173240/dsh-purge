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
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { findWithTiers } from "../lib/anchor-match.js";
import { anchorTextFor } from "../lib/anchor.js";
import { buildEvidenceHandoff, probeArtexHealth } from "../lib/artex/index.js";
import { capabilityProtocolText } from "../lib/capability-protocol.js";
import { acquireMaintenanceLock } from "../lib/maintenance-lock.js";
import { createNativeToolGuard, isToolLeak, sanitizeReplay, TOOL_FORMAT_RETRY_CODE } from "../lib/native-tool-compat.js";
import { isPowerOn, readPowerFile, resetPowerCache, writePowerFile } from "../lib/power.js";
import { presetDecision, readLayerFlags, scopeMode, shouldInjectForContext } from "../lib/preset-scope.mjs";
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

  // 4. power.js 开关与写穿缓存
  const pwrTmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-purge-pwr-"));
  try {
    resetPowerCache();
    assert.equal(isPowerOn(pwrTmp), true);
    writePowerFile(pwrTmp, false);
    assert.equal(isPowerOn(pwrTmp), false);
    assert.equal(readPowerFile(pwrTmp).enabled, false);
    writePowerFile(pwrTmp, true);
    assert.equal(isPowerOn(pwrTmp), true);
  } finally {
    fs.rmSync(pwrTmp, { recursive: true, force: true });
  }

  // 5. preset-scope.mjs 细粒度与 fail-closed 检查
  assert.equal(scopeMode({ presetMode: "bogus" }), "invalid");
  assert.equal(presetDecision({ presetMode: "bogus" }, "standard").allowed, false);
  assert.equal(presetDecision({ presetMode: "allowlist", includePresets: ["rea"] }, "rea").allowed, true);
  assert.equal(presetDecision({ presetMode: "allowlist", includePresets: ["rea"] }, "standard").allowed, false);
  assert.equal(presetDecision({ presetMode: "exclude", excludePresets: ["minimal"] }, "Minimal").allowed, false);
  assert.equal(shouldInjectForContext({ enabled: true, excludeSessions: ["s1"] }, { sessionId: "s1" }).allowed, false);
  assert.deepEqual(readLayerFlags({ layers: { protocol: false } }), { main: true, protocol: false, anchor: true });

  // 6. native-tool-compat.js 流式 DSML 检测与单次重试
  assert.equal(isToolLeak("```xml\n<DSML|invoke name=\"x\"></DSML|invoke>\n```"), false);
  assert.equal(isToolLeak("<DSML|invoke name=\"bash\"></DSML|invoke>"), true);
  const cleaned = sanitizeReplay([
    { role: "assistant", content: [{ type: "reasoning", text: "old" }, { type: "text", text: "<DSML|invoke name=\"x\"></DSML|invoke>" }], source: { replayState: "bad" } },
    { role: "user", content: [{ type: "text", text: "next" }] },
  ]);
  assert.equal(cleaned.changed, true);
  assert.equal(cleaned.messages[0].source.replayState, undefined);

  // 7. maintenance-lock.js 互斥锁与释放
  const lockTmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-purge-lock-"));
  try {
    const release = acquireMaintenanceLock(lockTmp);
    assert.throws(() => acquireMaintenanceLock(lockTmp), (err) => err?.code === "MAINTENANCE_BUSY");
    release();
    const release2 = acquireMaintenanceLock(lockTmp);
    release2();
  } finally {
    fs.rmSync(lockTmp, { recursive: true, force: true });
  }

  // 8. ARTEX 证据交接包结构
  const handoff = buildEvidenceHandoff({
    sessionId: "sess-1",
    findings: [{ title: "Auth issue", severity: "high", target: "http://example.local", evidenceRef: "ev-1" }],
    reaEvidence: { bundleId: "b-1", artifact: "app.bin", summary: "ok" },
  });
  assert.equal(handoff.schema, "dsh-purge.evidence-handoff.v1");
  assert.equal(handoff.findings.length, 1);
  assert.equal(handoff.rea.bundleId, "b-1");

  // 9. 插件自身关键 JS 语法检查
  checkSyntax([
    path.join(REPO, "lib", "core.js"),
    path.join(REPO, "lib", "anchor-match.js"),
    path.join(REPO, "lib", "anchor.js"),
    path.join(REPO, "lib", "capability-protocol.js"),
    path.join(REPO, "lib", "index.js"),
    path.join(REPO, "lib", "reapply.js"),
    path.join(REPO, "lib", "power.js"),
    path.join(REPO, "lib", "preset-scope.mjs"),
    path.join(REPO, "lib", "native-tool-compat.js"),
    path.join(REPO, "lib", "maintenance-lock.js"),
    path.join(REPO, "lib", "artex", "index.js"),
    path.join(REPO, "bin", "dsh-purge.js"),
  ]);
  console.log("[PASS] unit checks");
}

async function verifyAsyncModules() {
  // 流式 DSML 守卫：首轮发重试码，次轮终止；不缓冲正常 chunk。
  const guard = createNativeToolGuard();
  const baseOpts = { provider: "custom", model: "deepseek-v4.1-flash", tools: [{ name: "bash" }], messages: [], signal: new AbortController().signal };
  const makeStream = () => async function* () {
    yield { type: "text-delta", text: "<DSML|invoke name=\"bash\"></DSML|invoke>" };
    yield { type: "finish", reason: { kind: "stop" } };
  };
  const first = [];
  for await (const c of guard(baseOpts, () => makeStream()())) first.push(c);
  assert.equal(first[0].type, "text-delta", "chunks must stream immediately");
  assert.equal(first.at(-1).reason?.failure?.code, TOOL_FORMAT_RETRY_CODE);
  const second = [];
  for await (const c of guard(baseOpts, () => makeStream()())) second.push(c);
  assert.equal(second.at(-1).reason?.failure?.code, "DSH_TOOL_FORMAT");

  // ARTEX 探测：本地回环健康服务 + 不可达优雅降级。
  const srv = http.createServer((req, res) => {
    if (req.url === "/api/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ version: "0.5.0" }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  try {
    const port = srv.address().port;
    const ok = await probeArtexHealth({ url: `http://127.0.0.1:${port}`, timeoutMs: 1000 });
    assert.equal(ok.ready, true);
    assert.equal(ok.version, "0.5.0");
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
  const down = await probeArtexHealth({ url: "http://127.0.0.1:1", timeoutMs: 500 });
  assert.equal(down.ready, false);

  // revertAll 冲突检测：外部修改且无 purge 标记时必须跳过不盲覆盖。
  const revTmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-purge-revconflict-"));
  try {
    const ai = path.join(revTmp, "node_modules", "@deepseek-ai");
    const fp = path.join(ai, "dsh-system-prompt", "lib", "index.js");
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    fs.writeFileSync(fp + ".dshpurge.bak", "original host file\n");
    fs.writeFileSync(fp, "externally upgraded clean file\n");
    const r = await revertAll(ai, { checkConflicts: true });
    assert.ok(r.conflicts.includes(fp), "expected conflict skip");
    assert.equal(fs.readFileSync(fp, "utf8"), "externally upgraded clean file\n");
  } finally {
    fs.rmSync(revTmp, { recursive: true, force: true });
  }
  console.log("[PASS] async module checks");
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
await verifyAsyncModules();
if (rc5Src) await verifyHost("rc5", rc5Src, { expectRc5: true });
if (rc3Src) await verifyHost("rc3", rc3Src, { expectRc5: false, preferBak: true });
