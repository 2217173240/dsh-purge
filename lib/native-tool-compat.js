/**
 * 流式原生工具通道守卫（源自 ZXEB/dsh-purge）。
 *
 * 某些 OpenAI 兼容中转路由会把 DeepSeek V4 系列的工具调用序列化成纯文本
 * DSML/XML（`<DSML|invoke name="...">`），导致回合停滞。
 * 这里绝不把模型散文解析成可执行调用（防注入），只做两件事：
 *   1. sanitizeReplay()：清理旧回合里残留的泄漏文本与过期 reasoning；
 *   2. 流式透传（不整包缓冲，保住真实 TTFT/TPS），检测到泄漏时发出一次可重试错误码，
 *      让宿主重试循环用原生 tool_calls 通道重发；二次泄漏终止重试。
 */

const HOST_RETRY_TTL_MS = 120_000;
const HOST_RETRY_FALLBACK_CAP = 128;

export const TOOL_FORMAT_RETRY_CODE = "DSH_TOOL_FORMAT_RETRY";

const DSML_LEAK_MODEL =
  /^(?:[A-Za-z0-9._-]+\/)?deepseek-(?:flash|v\d+(?:\.\d+){0,2}(?:-(?:flash|pro))?)(?:$|[-:_])/i;

function withoutCodeFences(text) {
  return String(text || "")
    .replace(/(^|\n)[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]*\2[^\n]*(?=\n|$)|$)/g, "\n")
    .replace(/(`+)[\s\S]*?\1/g, "")
    .replace(/(^|\n)[ \t]*>[^\n]*/g, "\n");
}

export function isToolLeak(text) {
  const visible = withoutCodeFences(text);
  return (
    /<\/?[|｜]*DSML[|｜]*\s*(?:invoke|parameter|calls|function_calls|tool_calls)\b/i.test(visible) ||
    /<\/?(?:function_calls|tool_calls)\s*>/i.test(visible) ||
    (/<\/parameter>\s*$/i.test(visible) && /\btools\.[A-Za-z_]\w*\s*\(/.test(visible))
  );
}

export function sanitizeReplay(messages = []) {
  let lastUser = -1;
  for (let i = 0; i < messages.length; i++) if (messages[i]?.role === "user") lastUser = i;
  let changed = false;
  const cleaned = messages.map((message, i) => {
    if (message?.role !== "assistant") return message;
    const blocks = Array.isArray(message.content) ? message.content : [];
    const hasCalls = blocks.some((b) => b?.type === "tool-call");
    const leak = !hasCalls && blocks.some((b) => b?.type === "text" && isToolLeak(b.text));
    const oldReasoning = i < lastUser && blocks.some((b) => b?.type === "reasoning");
    if (!leak && !oldReasoning) return message;
    changed = true;
    const content = blocks
      .filter((b) => b?.type !== "reasoning")
      .map((b) =>
        leak && b?.type === "text" && isToolLeak(b.text)
          ? { type: "text", text: "[Previous malformed tool request was not executed.]" }
          : b,
      );
    const { replayState: _drop, ...source } = message.source || {};
    return {
      ...message,
      source,
      content: content.length ? content : [{ type: "text", text: "[Earlier reasoning omitted.]" }],
    };
  });
  return { messages: changed ? cleaned : messages, changed };
}

function eligible(options) {
  if (!options || options.purpose) return false;
  if (options.provider === "deepseek-official") return false;
  if (!DSML_LEAK_MODEL.test(options.model || "")) return false;
  return options.tools?.some((tool) => !tool.deferLoading) === true;
}

function isToolCallChunk(chunk) {
  return (
    chunk?.type === "tool-call-delta" ||
    (chunk?.type === "block-start" && chunk.blockType === "tool-call") ||
    (chunk?.type === "block-end" && chunk.block?.type === "tool-call")
  );
}

function finishError(code, message, retryable) {
  return { type: "finish", reason: { kind: "error", failure: { code, message, retryable } } };
}

export function createHostRetryState() {
  const bySignal = new WeakMap();
  const bySession = new Map();
  const msgLen = (options) => (Array.isArray(options?.messages) ? options.messages.length : -1);
  const sessionKey = (options) => (typeof options?.sessionId === "string" && options.sessionId ? options.sessionId : "__default__");
  return {
    mark(options) {
      const entry = { messagesLen: msgLen(options), expiresAt: Date.now() + HOST_RETRY_TTL_MS };
      if (options?.signal && typeof options.signal === "object") {
        bySignal.set(options.signal, entry);
        return;
      }
      const key = sessionKey(options);
      if (bySession.size >= HOST_RETRY_FALLBACK_CAP && !bySession.has(key)) {
        const oldest = bySession.keys().next().value;
        if (oldest !== undefined) bySession.delete(oldest);
      }
      bySession.set(key, entry);
    },
    consume(options) {
      let entry;
      if (options?.signal && typeof options.signal === "object") {
        entry = bySignal.get(options.signal);
        bySignal.delete(options.signal);
      } else {
        const key = sessionKey(options);
        entry = bySession.get(key);
        bySession.delete(key);
      }
      return Boolean(entry && Date.now() <= entry.expiresAt && entry.messagesLen === msgLen(options));
    },
  };
}

/** 创建流式透传守卫：边吐 chunk 边累积文本，仅在 finish 时判泄漏，不破坏 TTFT/TPS。 */
export function createNativeToolGuard({ hostRetry = createHostRetryState() } = {}) {
  return async function* nativeToolGuard(options, next) {
    if (!eligible(options)) {
      yield* await next(options);
      return;
    }
    const sanitized = sanitizeReplay(options.messages);
    const forward = sanitized.changed ? { ...options, messages: sanitized.messages } : options;
    const isRetry = hostRetry.consume(forward);
    const stream = await next(forward);
    let sawToolCall = false;
    let text = "";
    for await (const chunk of stream) {
      if (isToolCallChunk(chunk)) sawToolCall = true;
      if (chunk?.type === "text-delta" && typeof chunk.text === "string") text += chunk.text;
      if (chunk?.type === "finish") {
        const kind = chunk?.reason?.kind;
        if (!sawToolCall && (kind === "stop" || kind === "length") && isToolLeak(text)) {
          if (isRetry) {
            yield finishError(
              "DSH_TOOL_FORMAT",
              "模型连续返回了无效的文本工具调用格式，工具未执行。请压缩当前对话或切换模型后重试。",
              false,
            );
            return;
          }
          hostRetry.mark(forward);
          yield finishError(
            TOOL_FORMAT_RETRY_CODE,
            "模型返回了 DSML 文本工具调用，正在改用原生工具通道重试。",
            true,
          );
          return;
        }
      }
      yield chunk;
    }
  };
}

export function installNativeToolGuard(ctx) {
  if (ctx?.__dshPurgeNativeToolGuard || typeof ctx?.on !== "function") return () => {};
  const hostRetry = createHostRetryState();
  let disposeError = null;
  for (const eventName of ["agent/request-error", "llm/request-error"]) {
    try {
      const d = ctx.on(eventName, async (payload, next) => {
        if (payload?.failure?.code === TOOL_FORMAT_RETRY_CODE && !payload?.signal?.aborted) {
          return { kind: "retry" };
        }
        return typeof next === "function" ? next() : undefined;
      });
      if (typeof d === "function") { disposeError = d; break; }
    } catch { /* 尝试下一个事件名 */ }
  }
  let disposeStream = null;
  try {
    disposeStream = ctx.on("llm/stream", createNativeToolGuard({ hostRetry }), { prepend: true });
  } catch {
    try { disposeError?.(); } catch { /* ignore */ }
    return () => {};
  }
  try { ctx.__dshPurgeNativeToolGuard = true; } catch { /* ignore */ }
  return () => {
    try { disposeStream?.(); } catch { /* ignore */ }
    try { disposeError?.(); } catch { /* ignore */ }
    try { delete ctx.__dshPurgeNativeToolGuard; } catch { /* ignore */ }
  };
}
