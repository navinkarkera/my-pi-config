// Unit tests for extensions/mind-idle-notify.ts using a fake Pi API.
// Delivery is mocked; no real notify-send, curl, sound, or network is touched.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { stripTypeScriptTypes } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const EXTENSION_PATH = path.resolve(TEST_DIR, "../../extensions/mind-idle-notify.ts");

const moduleDir = mkdtempSync(path.join(tmpdir(), "mind-idle-notify-module-"));
process.once("exit", () => {
  try {
    rmSync(moduleDir, { recursive: true, force: true });
  } catch {
    // best effort
  }
});
const stripped = stripTypeScriptTypes(readFileSync(EXTENSION_PATH, "utf8"));
const strippedPath = path.join(moduleDir, "mind-idle-notify.mjs");
writeFileSync(strippedPath, stripped, { mode: 0o600 });
const { default: mindIdleNotify } = await import(pathToFileURL(strippedPath).href);

const DUMMY_TOPIC_URL = "https://ntfy.sh/not-a-real-topic";
const SECRET_MARKER = "SECRET_SESSION_CONTENT_9c1d";

async function withApp(options = {}, fn) {
  const home = mkdtempSync(path.join(tmpdir(), "mind-idle-notify-home-"));
  const prevHome = process.env.HOME;
  const prevGuard = process.env.PI_MIND_GUARD;
  process.env.HOME = home;
  if (options.mindGuard === false) delete process.env.PI_MIND_GUARD;
  else process.env.PI_MIND_GUARD = options.mindGuard ?? "1";

  const configPath = path.join(home, ".config", "pi-ntfy-notify.env");
  if (options.writeConfig !== false) {
    mkdirSync(path.dirname(configPath), { recursive: true });
    writeFileSync(
      configPath,
      options.configText ?? `NTFY_TOPIC_URL=${options.topicUrl ?? DUMMY_TOPIC_URL}\n`,
      { mode: 0o600 },
    );
  }

  const state = { idle: true, pendingMessages: false, failCommands: new Set() };
  const calls = [];
  const handlers = new Map();
  const eventHandlers = new Map();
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
    async exec(command, args = [], execOptions) {
      calls.push({ command, args: [...args], options: execOptions });
      if (state.failCommands.has(command)) throw new Error("mock exec failure");
      return { code: 0, stdout: "", stderr: "", killed: false, truncated: false };
    },
  };

  mindIdleNotify(pi);

  const ctx = () => ({
    cwd: "/secret/project/path",
    mode: "tui",
    hasUI: true,
    isIdle: () => state.idle,
    hasPendingMessages: () => state.pendingMessages,
  });

  async function fire(name, event = {}) {
    for (const handler of handlers.get(name) ?? []) {
      await handler(event, ctx());
    }
  }

  function emitEvent(name, event) {
    for (const handler of [...(eventHandlers.get(name) ?? [])]) {
      handler(event);
    }
  }

  await fire("session_start", { reason: "startup" });

  const app = {
    state,
    calls,
    fire,
    emitEvent,
    curlCalls: () => calls.filter((call) => call.command === "curl"),
    soundCalls: () => calls.filter((call) => call.command === "canberra-gtk-play"),
    async completeRun() {
      await fire("agent_end", {
        messages: [{ role: "assistant", content: [{ type: "text", text: SECRET_MARKER }] }],
      });
      await fire("agent_before_settle", { outcome: "completed" });
      await fire("agent_settled", { aborted: false });
    },
  };

  try {
    return await fn(app);
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevGuard === undefined) delete process.env.PI_MIND_GUARD;
    else process.env.PI_MIND_GUARD = prevGuard;
    rmSync(home, { recursive: true, force: true });
  }
}

test("completed Mind settles send generic ntfy body and play completion sound", async () => {
  await withApp({}, async (app) => {
    await app.completeRun();

    assert.equal(app.soundCalls().length, 1);
    assert.deepEqual(app.soundCalls()[0].args, ["--id=complete"]);
    assert.deepEqual(app.soundCalls()[0].options, { timeout: 5000 });

    assert.equal(app.curlCalls().length, 1);
    const args = app.curlCalls()[0].args;
    assert.equal(args[args.indexOf("-X") + 1], "POST");
    assert.equal(args[args.indexOf("-d") + 1], "Mind done — waiting for user");
    assert.equal(args[args.indexOf("-H") + 1], "Title: 🧠 Mind Idle");
    assert.equal(args[args.indexOf("--connect-timeout") + 1], "5");
    assert.equal(args[args.indexOf("--max-time") + 1], "10");
    assert.equal(args.at(-1), DUMMY_TOPIC_URL);

    const sent = [args[args.indexOf("-d") + 1], args[args.indexOf("-H") + 1]].join("\n");
    assert.ok(!sent.includes(SECRET_MARKER), "assistant content must not be sent");
    assert.ok(!sent.includes("/secret/project/path"), "session path must not be sent");
  });
});

test("ordinary Pi sessions do not notify", async () => {
  await withApp({ mindGuard: false }, async (app) => {
    await app.completeRun();
    assert.deepEqual(app.calls, []);
  });
});

test("aborted, errored, pending and non-idle settlements do not notify", async () => {
  await withApp({}, async (app) => {
    await app.fire("agent_end", {});
    await app.fire("agent_settled", { aborted: true });
    assert.equal(app.calls.length, 0);

    await app.fire("agent_end", {});
    await app.fire("agent_before_settle", { outcome: "error" });
    await app.fire("agent_settled", { aborted: false });
    assert.equal(app.calls.length, 0);

    app.state.pendingMessages = true;
    await app.completeRun();
    assert.equal(app.calls.length, 0);
    app.state.pendingMessages = false;

    app.state.idle = false;
    await app.completeRun();
    assert.equal(app.calls.length, 0);
    app.state.idle = true;

    await app.completeRun();
    assert.equal(app.curlCalls().length, 1);
    assert.equal(app.soundCalls().length, 1);
  });
});

test("background subagents postpone notification until the Mind settles idle after them", async () => {
  await withApp({}, async (app) => {
    app.emitEvent("subagents:started", { id: "bg-1" });
    await app.completeRun();
    assert.equal(app.calls.length, 0);

    app.emitEvent("subagents:completed", {});
    app.emitEvent("subagents:failed", { id: "other" });
    await app.completeRun();
    assert.equal(app.calls.length, 0);

    app.emitEvent("subagents:completed", { id: "bg-1" });
    assert.equal(app.calls.length, 0);

    await app.completeRun();
    assert.equal(app.curlCalls().length, 1);
    assert.equal(app.soundCalls().length, 1);

    app.emitEvent("subagents:completed", { id: "bg-1" });
    await app.fire("agent_settled", { aborted: false });
    assert.equal(app.curlCalls().length, 1);
  });
});

test("missing or invalid topic config skips ntfy but still attempts sound", async () => {
  await withApp({ writeConfig: false }, async (app) => {
    await app.completeRun();
    assert.equal(app.soundCalls().length, 1);
    assert.equal(app.curlCalls().length, 0);
  });

  await withApp({ configText: "NTFY_TOPIC_URL=https://example.invalid/topic\n" }, async (app) => {
    await app.completeRun();
    assert.equal(app.soundCalls().length, 1);
    assert.equal(app.curlCalls().length, 0);
  });
});

test("delivery failures are swallowed without interrupting Pi", async () => {
  await withApp({}, async (app) => {
    app.state.failCommands.add("canberra-gtk-play");
    app.state.failCommands.add("curl");
    await app.completeRun();
    assert.equal(app.soundCalls().length, 1);
    assert.equal(app.curlCalls().length, 1);
  });
});

test("duplicate settles and runs within the cooldown send once", async () => {
  const originalNow = Date.now;
  let now = 1_000_000;
  Date.now = () => now;
  try {
    await withApp({}, async (app) => {
      await app.completeRun();
      assert.equal(app.curlCalls().length, 1);

      await app.fire("agent_settled", { aborted: false });
      assert.equal(app.curlCalls().length, 1);

      await app.completeRun();
      assert.equal(app.curlCalls().length, 1);

      now += 10_000;
      await app.completeRun();
      assert.equal(app.curlCalls().length, 2);
    });
  } finally {
    Date.now = originalNow;
  }
});

test("reload clears unsettled capture and stale subagent tracking", async () => {
  await withApp({}, async (app) => {
    app.emitEvent("subagents:started", { id: "bg-1" });
    await app.fire("agent_end", {});
    await app.fire("session_shutdown", { reason: "reload" });
    await app.fire("session_start", { reason: "reload" });
    await app.fire("agent_settled", { aborted: false });
    assert.equal(app.calls.length, 0);

    app.emitEvent("subagents:completed", { id: "bg-1" });
    await app.completeRun();
    assert.equal(app.curlCalls().length, 1);
  });
});
