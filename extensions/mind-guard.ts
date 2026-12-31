import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * Explicit opt-in marker set by the Neovim Mind launcher for the main Mind
 * process. Ordinary Pi sessions, worker subagent sessions and unrelated
 * tools do not set it. Subagent profiles also exclude this extension.
 */
export const MIND_GUARD_ENV = "PI_MIND_GUARD";

/** Direct model calls are codemode-only. */
export const MIND_DIRECT_TOOLS = ["codemode"] as const;

/**
 * Tools Mind may call inside a codemode script: exact-path file operations and
 * the required plugin-native agent lifecycle tools. Discovery, search, shell,
 * git and test execution are deliberately absent and are denied by default.
 */
export const MIND_CODEMODE_TOOLS = [
  "read",
  "edit",
  "write",
  "Agent",
  "get_subagent_result",
  "steer_subagent",
  "stop_subagent",
  "list_subagents",
] as const;

/** Active tools for a guarded Mind. codemode.mode "only" keeps declarations hidden. */
export const MIND_ACTIVE_TOOLS = ["codemode", ...MIND_CODEMODE_TOOLS] as const;

export const MIND_PROMPT_MARKER = "[MIND GUARD — Codemode only]";

export const MIND_INSTRUCTIONS = `${MIND_PROMPT_MARKER}
Use only the codemode tool directly. Direct tool calls are blocked.
Inside codemode, Mind may call only read, edit, write, and the required agent lifecycle tools: Agent, get_subagent_result, steer_subagent, stop_subagent, list_subagents. All discovery, search, broad context gathering, commands, git operations, test runs and debug loops go to Workers (flash, strong, reviewer).
Known-path provenance: read focused spans and edit/write only at exact paths already established by the user, prior verified context, or Worker evidence; for a new file, confirm the exact destination first. Never explore or guess paths with read/edit/write. If a path is not already established, delegate context gathering to a Worker before reading or editing.
The tool guard blocks tool kinds only: path provenance and focused-span discipline are behavioral instructions, and the allowlist does not verify or enforce which paths were already established or how wide a read is.
Delegation is plugin-native: start an agent by role and description (subagent_type, description, prompt). Keep each returned agent ID within the parent session that received it; never reuse another parent's ID. Resume related work by exact ID with Agent({ resume, prompt }); start fresh for unrelated work. Handle busy, steering and stopping explicitly with list_subagents, steer_subagent and stop_subagent; use get_subagent_result for finished answers. There is no same-ID reset shim. Do not use old delegate/delegate_async/worker tools.
Reply formatting: keep long replies structured with concise subheadings. Use standard inline Markdown links for verified project files, with targets relative to the Mind working directory and no leading slash; link Markdown sections with heading anchors ([Heading](#heading)) and verified source lines with path#L42 fragments ([file:42](src/file#L42)).
These Mind rules override global Code Explorer and codemode discovery guidance.`;

function guardEnabled(): boolean {
  const raw = (process.env[MIND_GUARD_ENV] ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true";
}

function applyRestrictedTools(pi: ExtensionAPI): void {
  let registered: Set<string> | undefined;
  try {
    const all = typeof pi.getAllTools === "function" ? pi.getAllTools() : [];
    if (Array.isArray(all)) registered = new Set(all.map((tool) => tool.name));
  } catch {
    registered = undefined;
  }
  const names = MIND_ACTIVE_TOOLS.filter((name) => !registered || registered.has(name));
  pi.setActiveTools([...names]);
}

function isNested(event: { parentToolCallId?: string }): boolean {
  return typeof event.parentToolCallId === "string" && event.parentToolCallId.length > 0;
}

export default function mindGuard(pi: ExtensionAPI): void {
  pi.on("session_start", async () => {
    if (!guardEnabled()) return;
    // Rebind on every session_start (startup, reload, new, resume, fork):
    // a forked main session stays restricted.
    applyRestrictedTools(pi);
  });

  pi.on("before_agent_start", async (event) => {
    if (!guardEnabled()) return;
    applyRestrictedTools(pi);
    const base = typeof event.systemPrompt === "string" ? event.systemPrompt : "";
    if (base.includes(MIND_PROMPT_MARKER)) return;
    return { systemPrompt: base ? base + "\n\n" + MIND_INSTRUCTIONS : MIND_INSTRUCTIONS };
  });

  pi.on("agent_start", async () => {
    if (!guardEnabled()) return;
    // Other extensions may re-activate their tools from session_start or
    // before_agent_start handlers; reassert before the model request.
    applyRestrictedTools(pi);
  });

  pi.on("tool_call", async (event) => {
    if (!guardEnabled()) return;
    const name = event.toolName;
    if (!isNested(event)) {
      if ((MIND_DIRECT_TOOLS as readonly string[]).includes(name)) return;
      return {
        block: true,
        reason:
          "Mind calls tools only through codemode. Direct " +
          name +
          " is blocked. Call read/edit/write and the agent lifecycle tools inside a codemode script; delegate discovery, search, commands, git and tests to Workers (flash, strong, reviewer).",
      };
    }
    if ((MIND_CODEMODE_TOOLS as readonly string[]).includes(name)) return;
    return {
      block: true,
      reason:
        "Codemode in Mind may call only read/edit/write and the agent lifecycle tools (" +
        MIND_CODEMODE_TOOLS.join(", ") +
        "). " +
        name +
        " is discovery, shell, git, test or another blocked tool; delegate it to a Worker (flash, strong, reviewer).",
    };
  });
}
