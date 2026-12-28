// mind-guard.test.mjs
//
// The Mind guard is an explicit opt-in process guard for the main Mind
// session: codemode-only direct calls, exact-path file tools and plugin-native
// agent lifecycle tools inside codemode, nothing else. It must stay restricted
// on startup, new, resume, reload and fork, and remain inactive for ordinary
// Pi sessions that do not set PI_MIND_GUARD.

import { test } from "node:test";
import assert from "node:assert/strict";

const GUARD_URL = new URL("../mind-guard.ts", import.meta.url).href;
let importCounter = 0;

const ALL_TOOLS = [
  "read",
  "bash",
  "powershell",
  "edit",
  "write",
  "grep",
  "find",
  "ls",
  "codemode",
  "tool_search",
  "code_explore",
  "delegate",
  "delegate_async",
  "worker",
  "git",
  "ripgrep",
  "questionnaire",
  "web_search",
  "ffgrep",
  "fffind",
  "mcp__vm_browser__browser_tabs",
  "Agent",
  "get_subagent_result",
  "steer_subagent",
  "stop_subagent",
  "list_subagents",
  "SubagentWorkflow",
  "workflow_stop",
];

function savedEnv() {
  return process.env.PI_MIND_GUARD;
}

async function loadGuard(marker) {
  if (arguments.length === 0) marker = "1";
  if (marker === undefined) delete process.env.PI_MIND_GUARD;
  else process.env.PI_MIND_GUARD = marker;
  const mod = await import(GUARD_URL + "?test=" + ++importCounter);
  const handlers = new Map();
  const known = new Set(ALL_TOOLS);
  let active = [...ALL_TOOLS];
  const pi = {
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(handler);
    },
    getActiveTools() {
      return [...active];
    },
    getAllTools() {
      return ALL_TOOLS.map((name) => ({ name }));
    },
    setActiveTools(names) {
      active = names.filter((name) => known.has(name));
    },
  };
  mod.default(pi);
  return {
    mod,
    handlers,
    pi,
    active: () => [...active],
    async emit(eventName, event = {}) {
      const results = [];
      for (const handler of handlers.get(eventName) ?? []) {
        const result = await handler(event, { mode: "print" });
        if (result !== undefined) results.push(result);
      }
      return results;
    },
    async toolDecision(toolName, parentToolCallId) {
      for (const handler of handlers.get("tool_call") ?? []) {
        const result = await handler(
          {
            toolName,
            toolCallId: "call-" + toolName,
            input: {},
            ...(parentToolCallId ? { parentToolCallId } : {}),
          },
          { mode: "print" },
        );
        if (result !== undefined) return result;
      }
      return undefined;
    },
  };
}

test("guard is inactive without the explicit Mind marker and changes nothing", async () => {
  const previous = savedEnv();
  try {
    for (const marker of [undefined, "", "0", "false"]) {
      const guard = await loadGuard(marker);
      const before = guard.active();
      await guard.emit("session_start", { reason: "startup" });
      assert.deepEqual(guard.active(), before, "no active tools change for marker " + String(marker));
      assert.equal(await guard.toolDecision("bash"), undefined, "direct shell stays available outside Mind");
      assert.equal(await guard.toolDecision("grep"), undefined);
      const prompt = await guard.emit("before_agent_start", { systemPrompt: "BASE PROMPT" });
      assert.deepEqual(prompt, [], "no prompt injection outside Mind");
    }
  } finally {
    if (previous === undefined) delete process.env.PI_MIND_GUARD;
    else process.env.PI_MIND_GUARD = previous;
  }
});

test("active Mind exposes codemode only directly and only its exact file and agent lifecycle tools via codemode", async () => {
  const guard = await loadGuard("1");
  await guard.emit("session_start", { reason: "startup" });
  assert.deepEqual(guard.active(), [
    "codemode",
    "read",
    "edit",
    "write",
    "Agent",
    "get_subagent_result",
    "steer_subagent",
    "stop_subagent",
    "list_subagents",
  ]);
  for (const blocked of ["bash", "powershell", "grep", "find", "ls", "code_explore", "git", "ripgrep", "tool_search", "questionnaire", "web_search", "ffgrep", "fffind", "mcp__vm_browser__browser_tabs", "SubagentWorkflow", "workflow_stop", "delegate", "delegate_async", "worker"]) {
    assert.equal(guard.active().includes(blocked), false, blocked + " is not active in Mind");
  }

  assert.equal(await guard.toolDecision("codemode"), undefined, "direct codemode is allowed");
  for (const direct of ["read", "edit", "write", "bash", "Agent", "grep", "find", "ls", "code_explore", "git", "ripgrep", "tool_search", "mcp__vm_browser__browser_tabs", "SubagentWorkflow"]) {
    const decision = await guard.toolDecision(direct);
    assert.equal(decision?.block, true, "direct " + direct + " is blocked");
    assert.match(decision.reason, /codemode/i);
  }

  for (const nested of ["read", "edit", "write", "Agent", "get_subagent_result", "steer_subagent", "stop_subagent", "list_subagents"]) {
    assert.equal(
      await guard.toolDecision(nested, "codemode-call"),
      undefined,
      "nested " + nested + " is allowed inside codemode",
    );
  }
  for (const blocked of ["bash", "powershell", "grep", "find", "ls", "code_explore", "git", "ripgrep", "tool_search", "questionnaire", "web_search", "ffgrep", "fffind", "mcp__vm_browser__browser_tabs", "SubagentWorkflow", "workflow_stop", "codemode", "delegate", "delegate_async", "worker", "unknown_tool"]) {
    const decision = await guard.toolDecision(blocked, "codemode-call");
    assert.equal(decision?.block, true, "nested " + blocked + " is blocked");
    assert.match(decision.reason, /Worker|blocked/i);
  }
});

test("Mind instructions keep known-path provenance behavioral and use plugin-native delegation calls", async () => {
  const guard = await loadGuard("1");
  const results = await guard.emit("before_agent_start", { systemPrompt: "BASE PROMPT" });
  assert.equal(results.length, 1);
  const prompt = results[0].systemPrompt;
  assert.match(prompt, /^BASE PROMPT/);
  assert.match(prompt, /\[MIND GUARD — Codemode only\]/);
  assert.match(prompt, /Use only the codemode tool directly\. Direct tool calls are blocked\./);
  assert.match(prompt, /Inside codemode, Mind may call only read, edit, write, and the required agent lifecycle tools: Agent, get_subagent_result, steer_subagent, stop_subagent, list_subagents\./);
  assert.match(prompt, /All discovery, search, broad context gathering, commands, git operations, test runs and debug loops go to Workers/);
  assert.match(prompt, /exact paths already established by the user, prior verified context, or Worker evidence/);
  assert.match(prompt, /for a new file, confirm the exact destination first/);
  assert.match(prompt, /allowlist does not verify or enforce which paths were already established or how wide a read is/);
  assert.match(prompt, /Delegation is plugin-native: start an agent by role and description/);
  assert.match(prompt, /Keep each returned agent ID within the parent session that received it; never reuse another parent's ID\./);
  assert.match(prompt, /Resume related work by exact ID with Agent\(\{ resume, prompt \}\)/);
  assert.match(prompt, /start fresh for unrelated work/);
  assert.match(prompt, /list_subagents, steer_subagent and stop_subagent/);
  assert.match(prompt, /no same-ID reset shim/i);
  assert.match(prompt, /override global Code Explorer and codemode discovery guidance/);

  // The marker is not duplicated if the handler runs again with its own output.
  const again = await guard.emit("before_agent_start", { systemPrompt: prompt });
  assert.deepEqual(again, [], "marked prompt is not duplicated");
});

test("fork, new, resume and reload main sessions all stay restricted", async () => {
  for (const reason of ["startup", "reload", "new", "resume", "fork"]) {
    const guard = await loadGuard("1");
    await guard.emit("session_start", { reason });
    assert.deepEqual(
      guard.active(),
      ["codemode", "read", "edit", "write", "Agent", "get_subagent_result", "steer_subagent", "stop_subagent", "list_subagents"],
      "active tools restricted on session_start reason " + reason,
    );
    assert.equal((await guard.toolDecision("bash"))?.block, true, "direct shell blocked after " + reason);
    assert.equal((await guard.toolDecision("bash", "codemode-call"))?.block, true, "nested shell blocked after " + reason);
    const prompt = await guard.emit("before_agent_start", { systemPrompt: "FORKED PROMPT" });
    assert.match(prompt[0].systemPrompt, /\[MIND GUARD — Codemode only\]/, "prompt guard present after " + reason);
  }
});
