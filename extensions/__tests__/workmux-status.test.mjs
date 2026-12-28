// Unit tests for extensions/workmux-status.ts using a fake Pi API.
// Verifies Workmux status stays working while the Mind turn or any top-level
// subagent runs, across concurrent agents, failures/stops, resumes and idle.

import { test } from "node:test";
import assert from "node:assert/strict";
import { stripTypeScriptTypes } from "node:module";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const EXTENSION_PATH = path.resolve(TEST_DIR, "../../extensions/workmux-status.ts");

const moduleDir = fs.mkdtempSync(path.join(os.tmpdir(), "workmux-status-module-"));
process.once("exit", () => {
  try {
    fs.rmSync(moduleDir, { recursive: true, force: true });
  } catch {
    // best effort
  }
});
const stripped = stripTypeScriptTypes(fs.readFileSync(EXTENSION_PATH, "utf8"));
const strippedPath = path.join(moduleDir, "workmux-status.mjs");
fs.writeFileSync(strippedPath, stripped, { mode: 0o600 });
const { default: makeWorkmuxStatusExtension } = await import(pathToFileURL(strippedPath).href);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeout = 2000, interval = 10) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(interval);
  }
  return predicate();
}

function makeCtx(state) {
  return {
    isIdle: () => state.idle,
    sessionManager: {
      getBranch: () => state.branch,
    },
  };
}

async function createApp(options = {}) {
  const state = {
    idle: options.idle ?? true,
    branch: options.branch ?? [],
  };
  const ctx = makeCtx(state);
  const handlers = new Map();
  const eventHandlers = new Map();
  const calls = [];

  const pi = {
    on(name, handler) {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
      return () => {};
    },
    events: {
      on(name, handler) {
        const list = eventHandlers.get(name) ?? [];
        list.push(handler);
        eventHandlers.set(name, list);
        return () => {};
      },
    },
    async exec(command, args) {
      calls.push([command, ...args]);
      return { code: 0, stdout: "", stderr: "", killed: false, truncated: false };
    },
  };

  makeWorkmuxStatusExtension(pi);

  async function fire(name, event = {}) {
    for (const handler of handlers.get(name) ?? []) {
      await handler(event, ctx);
    }
  }

  function emitEvent(name, event) {
    for (const handler of [...(eventHandlers.get(name) ?? [])]) {
      handler(event);
    }
  }

  await fire("session_start", { reason: "startup" });

  return {
    state,
    calls,
    fire,
    emitEvent,
    statusCalls() {
      return calls.filter((c) => c[0] === "workmux" && c[1] === "set-window-status").map((c) => c[2]);
    },
    async dispose() {
      await fire("session_shutdown", { reason: "quit" });
    },
  };
}

test("workmux stays working across parent settle and concurrent subagents, then returns to done when idle", async () => {
  const app = await createApp({ idle: true });
  try {
    assert.deepEqual(app.calls, [["workmux", "register-agent"]]);
    assert.deepEqual(app.statusCalls(), []);

    // Creation and failure of a never-started agent do not mark active work.
    app.emitEvent("subagents:created", { id: "a", isBackground: true });
    app.emitEvent("subagents:failed", { id: "never-started", status: "stopped" });
    app.emitEvent("subagents:started", {});
    app.emitEvent("subagents:started", null);
    await sleep(20);
    assert.deepEqual(app.statusCalls(), []);

    // A background subagent starts while the Mind is idle.
    app.emitEvent("subagents:started", { id: "a", type: "flash" });
    assert.ok(await waitFor(() => app.statusCalls().at(-1) === "working"));
    assert.deepEqual(app.statusCalls(), ["working"]);

    // Parent turn starts and settles while the subagent is still running.
    app.state.idle = false;
    await app.fire("agent_start");
    assert.equal(app.statusCalls().at(-1), "working");
    app.state.idle = true;
    await app.fire("agent_settled");
    assert.ok(!app.statusCalls().includes("done"), "parent settle must not clear a running subagent");

    // Completion marks done once the Mind is idle and no subagent remains.
    app.emitEvent("subagents:completed", { id: "a", status: "completed" });
    assert.ok(await waitFor(() => app.statusCalls().at(-1) === "done"));
    const doneCount = app.statusCalls().filter((s) => s === "done").length;
    assert.equal(doneCount, 1);

    // Duplicate completion is a no-op.
    app.emitEvent("subagents:completed", { id: "a", status: "completed" });
    await sleep(30);
    assert.equal(app.statusCalls().filter((s) => s === "done").length, doneCount);

    // Concurrent agents: one completion keeps working; failure of the last clears.
    app.emitEvent("subagents:started", { id: "a", type: "flash" });
    app.emitEvent("subagents:started", { id: "b", type: "strong" });
    assert.ok(await waitFor(() => app.statusCalls().at(-1) === "working"));
    app.emitEvent("subagents:completed", { id: "a", status: "completed" });
    await sleep(30);
    assert.equal(app.statusCalls().at(-1), "working");
    assert.equal(app.statusCalls().filter((s) => s === "done").length, doneCount);
    app.emitEvent("subagents:failed", { id: "b", status: "stopped" });
    assert.ok(await waitFor(() => app.statusCalls().filter((s) => s === "done").length === doneCount + 1));

    // Resuming the same id reports working again and its completion returns to done.
    app.emitEvent("subagents:started", { id: "b", type: "strong" });
    assert.ok(await waitFor(() => app.statusCalls().at(-1) === "working"));
    app.emitEvent("subagents:failed", { id: "b", status: "error" });
    assert.ok(await waitFor(() => app.statusCalls().filter((s) => s === "done").length === doneCount + 2));
  } finally {
    await app.dispose();
  }
});

test("parent activity remains working when a subagent finishes, and idle parent still reports done", async () => {
  const app = await createApp({ idle: true });
  try {
    app.emitEvent("subagents:started", { id: "a", type: "flash" });
    assert.ok(await waitFor(() => app.statusCalls().at(-1) === "working"));

    app.state.idle = false;
    await app.fire("agent_start");
    app.emitEvent("subagents:completed", { id: "a", status: "completed" });
    await sleep(30);
    assert.equal(app.statusCalls().at(-1), "working");
    assert.ok(!app.statusCalls().includes("done"));

    app.state.idle = true;
    await app.fire("agent_settled");
    assert.equal(app.statusCalls().at(-1), "done");

    // Without subagents, a normal parent run still reports working then done.
    app.state.idle = false;
    await app.fire("agent_start");
    assert.equal(app.statusCalls().at(-1), "working");
    app.state.idle = true;
    await app.fire("agent_settled");
    assert.equal(app.statusCalls().at(-1), "done");
  } finally {
    await app.dispose();
  }
});

test("aborted parent settle preserves existing no-done behavior", async () => {
  const branch = [
    {
      type: "message",
      message: { role: "assistant", stopReason: "aborted" },
    },
  ];
  const app = await createApp({ idle: false, branch });
  try {
    await app.fire("agent_start");
    assert.equal(app.statusCalls().at(-1), "working");
    app.state.idle = true;
    await app.fire("agent_settled");
    assert.ok(!app.statusCalls().includes("done"));
    assert.equal(app.statusCalls().at(-1), "working");
  } finally {
    await app.dispose();
  }
});

test("session restart clears tracked subagents so stale completions cannot affect the next session", async () => {
  const app = await createApp({ idle: true });
  try {
    app.emitEvent("subagents:started", { id: "a", type: "flash" });
    assert.ok(await waitFor(() => app.statusCalls().at(-1) === "working"));
    await app.fire("session_shutdown", { reason: "reload" });
    await app.fire("session_start", { reason: "reload" });
    const before = app.statusCalls().length;

    app.emitEvent("subagents:completed", { id: "a", status: "completed" });
    await sleep(30);
    assert.equal(app.statusCalls().length, before, "stale completion after reset must be ignored");

    app.emitEvent("subagents:started", { id: "a", type: "flash" });
    assert.ok(await waitFor(() => app.statusCalls().at(-1) === "working"));
    app.emitEvent("subagents:completed", { id: "a", status: "completed" });
    assert.ok(await waitFor(() => app.statusCalls().at(-1) === "done"));
  } finally {
    await app.dispose();
  }
});
