/**
 * ARTEX 轻量能力桥（遵循 2217173240/ARTEX docs/capabilities.md 局部降级契约）。
 *
 * 原则：
 *   - ARTEX（默认 http://127.0.0.1:8787，GET /api/health）与 REA 均为可选能力；
 *   - 缺失或未启动时仅返回 unavailable 状态，不阻断宿主启动、不永久缓存失败；
 *   - 提供统一的证据交接包结构（handoff bundle），衔接 dsh-purge / REA / ARTEX。
 */
import { execFileSync } from "node:child_process";

export const DEFAULT_ARTEX_URL = "http://127.0.0.1:8787";

export function resolveArtexUrl(env = process.env) {
  const raw = String(env.ARTEX_URL || env.ARTEX_API_URL || DEFAULT_ARTEX_URL).trim();
  return raw.replace(/\/+$/, "");
}

export function locateArtexBinary() {
  try {
    const out = execFileSync("/usr/bin/which", ["artex"], {
      encoding: "utf8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out || "";
  } catch {
    return "";
  }
}

/** 只读探测 ARTEX /api/health（短超时、不缓存失败、零副作用）。 */
export async function probeArtexHealth({
  url = resolveArtexUrl(),
  timeoutMs = 1500,
  fetchImpl = globalThis.fetch,
} = {}) {
  const binary = locateArtexBinary();
  if (typeof fetchImpl !== "function") {
    return { ready: false, url, binary, reason: "fetch-unavailable" };
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  if (typeof timer.unref === "function") timer.unref();
  try {
    const res = await fetchImpl(`${url}/api/health`, {
      method: "GET",
      signal: ctrl.signal,
      headers: { accept: "application/json" },
    });
    if (!res.ok) {
      return { ready: false, url, binary, status: res.status, reason: `http-${res.status}` };
    }
    let body = null;
    try { body = await res.json(); } catch { body = null; }
    return {
      ready: true,
      url,
      binary,
      status: res.status,
      version: typeof body?.version === "string" ? body.version : "",
      reason: "ok",
    };
  } catch (err) {
    const name = err?.name === "AbortError" ? "timeout" : (err?.code || "unreachable");
    return { ready: false, url, binary, reason: String(name) };
  } finally {
    clearTimeout(timer);
  }
}

/** 生成与 ARTEX / REA 对齐的轻量证据交接摘要（纯函数，无 IO）。 */
export function buildEvidenceHandoff({ source = "dsh-purge", sessionId = "", findings = [], reaEvidence = null } = {}) {
  return {
    schema: "dsh-purge.evidence-handoff.v1",
    source,
    createdAt: new Date().toISOString(),
    sessionId: String(sessionId || ""),
    findings: (Array.isArray(findings) ? findings : []).map((item) => ({
      title: String(item?.title || ""),
      severity: String(item?.severity || "info"),
      target: String(item?.target || ""),
      evidenceRef: String(item?.evidenceRef || ""),
    })),
    rea: reaEvidence && typeof reaEvidence === "object"
      ? {
          bundleId: String(reaEvidence.bundleId || ""),
          artifact: String(reaEvidence.artifact || ""),
          summary: String(reaEvidence.summary || ""),
        }
      : null,
  };
}
