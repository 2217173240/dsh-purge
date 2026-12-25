/**
 * 细粒度作用域与分层注入控制（综合 kingcharleslzy-ai/dsh-purge preset-scope 与 granular-injection）。
 * - presetMode: "all" | "exclude" | "allowlist"（无效值 fail-closed，绝不静默降级为 all）
 * - excludeSessions: 按会话 id 精确排除
 * - layers: { main, protocol, anchor } 按层独立开关
 */

const VALID_MODES = new Set(["all", "exclude", "allowlist"]);
const LAYER_KEYS = ["main", "protocol", "anchor"];

function cleanIds(value, { lower = false } = {}) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const raw of value) {
    if (typeof raw !== "string") continue;
    const item = raw.trim();
    if (!item) continue;
    const norm = lower ? item.toLowerCase() : item;
    if (!out.includes(norm)) out.push(norm);
  }
  return out;
}

export function scopeMode(config) {
  const mode = config?.presetMode;
  if (mode === undefined || mode === null || mode === "") {
    if (config && Object.hasOwn(config, "includePresets")) return "allowlist";
    return cleanIds(config?.excludePresets).length > 0 ? "exclude" : "all";
  }
  return VALID_MODES.has(mode) ? mode : "invalid";
}

export function readLayerFlags(config) {
  const raw = config?.layers && typeof config.layers === "object" && !Array.isArray(config.layers)
    ? config.layers
    : {};
  const flags = {};
  for (const key of LAYER_KEYS) {
    flags[key] = raw[key] !== false;
  }
  return flags;
}

export function presetDecision(config, rawPresetId) {
  const mode = scopeMode(config);
  const id = String(rawPresetId ?? "").trim();
  if (mode === "allowlist" || mode === "invalid") {
    const allowed = mode === "allowlist" && id !== "" && cleanIds(config?.includePresets).includes(id);
    return { mode, preset: id, allowed };
  }
  if (mode === "exclude") {
    const blocked = id !== "" && cleanIds(config?.excludePresets, { lower: true }).includes(id.toLowerCase());
    return { mode, preset: id, allowed: !blocked };
  }
  return { mode: "all", preset: id, allowed: true };
}

export function sessionIdsFromContext(context) {
  const header = context?.agent?.session?.header || context?.session?.header || {};
  const ids = [];
  for (const cand of [header.id, header.sessionId, context?.sessionId]) {
    if (typeof cand === "string" && cand.trim() && !ids.includes(cand.trim())) {
      ids.push(cand.trim());
    }
  }
  return ids;
}

export function presetIdFromContext(context) {
  const header = context?.agent?.session?.header || context?.session?.header || {};
  for (const cand of [header.preset, header.presetId, header.agentPreset, context?.presetId]) {
    if (typeof cand === "string" && cand.trim()) return cand.trim();
  }
  return "";
}

export function shouldInjectForContext(config, context) {
  if (config?.enabled === false) return { allowed: false, reason: "disabled" };
  const excludedSessions = cleanIds(config?.excludeSessions);
  if (excludedSessions.length > 0) {
    const ids = sessionIdsFromContext(context);
    if (ids.some((id) => excludedSessions.includes(id))) {
      return { allowed: false, reason: "excluded-session" };
    }
  }
  const decision = presetDecision(config, presetIdFromContext(context));
  if (!decision.allowed) {
    return { allowed: false, reason: `preset-${decision.mode}`, preset: decision.preset };
  }
  return { allowed: true, reason: "ok", mode: decision.mode, preset: decision.preset };
}

export function describeScope(config) {
  return {
    presetMode: scopeMode(config),
    includePresets: cleanIds(config?.includePresets),
    excludePresets: cleanIds(config?.excludePresets, { lower: true }),
    excludeSessions: cleanIds(config?.excludeSessions),
    layers: readLayerFlags(config),
  };
}
