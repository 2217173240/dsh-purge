/**
 * 能力选用协议：先读 skill / MCP 目录，再按当前任务选用。
 * 不改官方 skill 注册、不改 MCP 挂载、不 deny 任何工具。
 * 官方 DSH 已写工具用法，这里不另挂 Host tools 纪律。
 */

// [dsh-purge] 不带 `dsh-purge` 前缀:宿主 renderPrompt 内部有一步
// filter(s => s.name.startsWith("dsh-purge")) 把这类段按插入序挪到最前。
// 旧名 "dsh-purge:capabilities" 命中前缀,结果 cap 跑到 inject 前头(dump line 1),
// 反而制造出"cap 在前,inject 在后"的渲染反转。换名绕开这一步过滤。
export const CAPABILITY_SECTION = "dshpg-capabilities";

const OFFICIAL_PROTOCOL = `## Capability selection by task

1. **Read first**: Inspect \`<available_skills>\` and the session's MCP / host tools before acting.
2. **Match the task**: Pick the skill(s) and MCP/CLI tool(s) that fit this user task.
3. **Call what matches**:
   - Matching **Skill** → load it with the host \`skill\` tool and follow its guidance.
   - Matching **MCP / CLI** → call that tool with its schema and context; handle errors per tool semantics.
4. **Fallback**: If nothing in the catalog fits, use shell or ad-hoc steps and note what was missing.
5. **Subagents**: Include the relevant catalog rule in a delegated brief when a child needs skills or MCP tools.
6. Host skills and MCP remain available; this section does not disable them.`;

/**
 * 主智能体和子智能体同一份。红队调度正文仍在预设 ops 里，这里不按身份拆协议。
 * @param {{ redteam?: boolean, redteamChild?: boolean, enabled?: boolean }} [opts]
 * @returns {string}
 */
export function capabilityProtocolText(opts = {}) {
  if (opts.enabled === false) return "";
  return OFFICIAL_PROTOCOL;
}
