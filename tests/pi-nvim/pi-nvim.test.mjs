// Unit/integration tests for extensions/pi-nvim.ts using the real extension
// module (type-stripped), real Unix sockets, a fake Pi API, and temporary 0700
// runtime directories. The actual embedded Pi runtime is covered separately by
// run-embedded-proof.sh.

import { test } from "node:test";
import assert from "node:assert/strict";
import { stripTypeScriptTypes } from "node:module";
import * as fs from "node:fs";
import * as os from "node:os";
import * as net from "node:net";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const EXTENSION_PATH = path.resolve(TEST_DIR, "../../extensions/pi-nvim.ts");

const moduleDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-nvim-module-"));
process.once("exit", () => {
  try {
    fs.rmSync(moduleDir, { recursive: true, force: true });
  } catch {
    // best effort
  }
});
const stripped = stripTypeScriptTypes(fs.readFileSync(EXTENSION_PATH, "utf8"));
const strippedPath = path.join(moduleDir, "pi-nvim.mjs");
fs.writeFileSync(strippedPath, stripped, { mode: 0o600 });
const { default: makePiNvimExtension } = await import(pathToFileURL(strippedPath).href);

const ENV_KEYS = ["PI_NVIM_SOCKET", "PI_NVIM_TOKEN", "PI_NVIM_PID"];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeout = 3000, interval = 20) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(interval);
  }
  return predicate();
}

function makeState(initial = {}) {
  return {
    sessionId: initial.sessionId ?? "session-1",
    sessionFile: initial.sessionFile === undefined ? "/tmp/pi-nvim-test-session.jsonl" : initial.sessionFile,
    leafId: initial.leafId ?? null,
    branch: initial.branch ?? [],
    model: initial.model ?? { provider: "test", id: "model-a" },
    idle: initial.idle ?? true,
    pending: initial.pending ?? false,
    usage: initial.usage === undefined ? { tokens: 100, contextWindow: 1000, percent: 10 } : initial.usage,
  };
}

function makeCtx(state, overrides = {}) {
  return {
    mode: overrides.mode ?? "tui",
    hasUI: overrides.hasUI ?? true,
    cwd: overrides.cwd ?? "/tmp/project",
    sessionManager: {
      getSessionId: () => state.sessionId,
      getSessionFile: () => state.sessionFile,
      getLeafId: () => state.leafId,
      getBranch: () => state.branch,
    },
    get model() {
      return state.model;
    },
    isIdle: () => state.idle,
    hasPendingMessages: () => state.pending,
    getContextUsage: () => state.usage,
    ui: {
      notify() {},
    },
  };
}

function restoreEnv(saved) {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
}

function createApp(options = {}) {
  const savedEnv = {};
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-nvim-test-"));
  fs.chmodSync(root, 0o700);
  const makeDir = options.makeSocketDir !== false;
  const socketDir = options.socketDir ?? path.join(root, "run");
  if (makeDir && options.createDir !== false) {
    fs.mkdirSync(socketDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(socketDir, options.dirMode ?? 0o700);
  }
  const socketPath = options.socketPath ?? path.join(socketDir, "pi.sock");
  const token = options.token ?? crypto.randomBytes(32).toString("hex");
  if (options.setEnv !== false) {
    process.env.PI_NVIM_SOCKET = options.envSocketPath ?? socketPath;
    process.env.PI_NVIM_TOKEN = options.envToken ?? token;
    process.env.PI_NVIM_PID = options.envPid ?? String(options.parentPid ?? process.ppid);
  } else {
    for (const key of ENV_KEYS) delete process.env[key];
  }

  const state = makeState(options.state);
  const ctx = makeCtx(state, options.ctx);
  const handlers = new Map();
  const eventHandlers = new Map();
  const sent = [];
  const notices = [];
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
        return () => {
          const current = eventHandlers.get(name) ?? [];
          const index = current.indexOf(handler);
          if (index !== -1) current.splice(index, 1);
        };
      },
    },
    sendUserMessage(content, sendOptions) {
      if (options.sendThrows) throw new Error("send failed");
      sent.push({ content, options: sendOptions });
      if (typeof options.onSend === "function") options.onSend(content, sendOptions, state);
      return undefined;
    },
    registerCommand() {},
  };
  ctx.ui.notify = (...args) => {
    notices.push(args);
  };
  const factory = makePiNvimExtension(pi);
  if (factory && typeof factory.then === "function") throw new Error("factory should be synchronous");

  async function fire(name, event = {}, eventCtx = ctx) {
    for (const handler of handlers.get(name) ?? []) {
      await handler(event, eventCtx);
    }
  }

  function emitEvent(name, event) {
    for (const handler of [...(eventHandlers.get(name) ?? [])]) {
      handler(event);
    }
  }

  async function start({ waitForSocket = true, waitMs = 150 } = {}) {
    await fire("session_start", { reason: "startup" }, ctx);
    if (waitForSocket) {
      const ok = await waitFor(() => fs.existsSync(socketPath), 2000);
      if (!ok) throw new Error("extension socket did not appear: " + socketPath);
    } else if (waitMs > 0) {
      await sleep(waitMs);
    }
  }

  async function shutdown() {
    await fire("session_shutdown", { reason: "quit" }, ctx);
  }

  function cleanup() {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // best effort
    }
    restoreEnv(savedEnv);
  }

  async function dispose() {
    try {
      await shutdown();
    } catch {
      // best effort
    }
    cleanup();
  }

  return {
    root,
    socketDir,
    socketPath,
    token,
    state,
    ctx,
    handlers,
    sent,
    notices,
    pi,
    fire,
    emitEvent,
    start,
    shutdown,
    dispose,
    cleanup,
  };
}

async function withApp(options, fn) {
  const app = createApp(options);
  try {
    await app.start(options.startOptions ?? { waitForSocket: options.waitForSocket !== false });
    return await fn(app);
  } finally {
    await app.dispose();
  }
}

function connectClient(socketPath) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let pending = Buffer.alloc(0);
    let closed = false;
    const messages = [];
    const waiters = [];
    const closeWaiters = [];

    function handleMessage(msg) {
      messages.push(msg);
      for (const waiter of [...waiters]) {
        if (waiter.predicate(msg)) {
          waiters.splice(waiters.indexOf(waiter), 1);
          clearTimeout(waiter.timer);
          waiter.resolve(msg);
        }
      }
    }

    function handleClose() {
      if (closed) return;
      closed = true;
      for (const waiter of waiters.splice(0)) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error("connection closed"));
      }
      for (const resolveClose of closeWaiters.splice(0)) resolveClose();
    }

    socket.on("data", (chunk) => {
      pending = Buffer.concat([pending, Buffer.from(chunk)]);
      let idx;
      while ((idx = pending.indexOf(0x0a)) !== -1) {
        const line = pending.subarray(0, idx);
        pending = pending.subarray(idx + 1);
        if (line.length === 0) continue;
        let msg;
        try {
          msg = JSON.parse(line.toString("utf8"));
        } catch {
          continue;
        }
        handleMessage(msg);
      }
    });
    socket.on("error", () => {});
    socket.on("close", handleClose);

    const client = {
      socket,
      messages,
      send(obj) {
        if (!socket.destroyed) socket.write(JSON.stringify(obj) + "\n");
      },
      sendRaw(buffer) {
        if (!socket.destroyed) socket.write(buffer);
      },
      waitFor(predicate, timeout = 3000) {
        const existing = messages.find(predicate);
        if (existing) return Promise.resolve(existing);
        if (closed) return Promise.reject(new Error("connection closed"));
        return new Promise((resolveMsg, rejectMsg) => {
          const waiter = { predicate, resolve: resolveMsg, reject: rejectMsg, timer: null };
          waiter.timer = setTimeout(() => {
            const idx = waiters.indexOf(waiter);
            if (idx !== -1) waiters.splice(idx, 1);
            rejectMsg(new Error("timed out waiting for message"));
          }, timeout);
          waiters.push(waiter);
        });
      },
      waitForSnapshot(predicate = () => true, options = {}) {
        const minSeq = options.minSeq ?? 0;
        const timeout = options.timeout ?? 3000;
        return client.waitFor(
          (m) => m.type === "snapshot" && m.seq > minSeq && predicate(m),
          timeout,
        );
      },
      waitForType(type, predicate = () => true, timeout = 3000) {
        return client.waitFor((m) => m.type === type && predicate(m), timeout);
      },
      waitClosed(timeout = 3000) {
        if (closed) return Promise.resolve();
        return new Promise((resolveClose, rejectClose) => {
          const timer = setTimeout(() => {
            const idx = closeWaiters.indexOf(done);
            if (idx !== -1) closeWaiters.splice(idx, 1);
            rejectClose(new Error("timed out waiting for close"));
          }, timeout);
          const done = () => {
            clearTimeout(timer);
            resolveClose();
          };
          closeWaiters.push(done);
        });
      },
      close() {
        socket.destroy();
      },
    };

    socket.once("connect", () => resolve(client));
    socket.once("error", (err) => {
      if (!closed) reject(err);
    });
  });
}

async function hello(client, token) {
  client.send({ type: "hello", token });
  return await client.waitForType("snapshot");
}

async function connectClientRetry(socketPath, timeout = 2000) {
  const deadline = Date.now() + timeout;
  let lastError;
  while (Date.now() < deadline) {
    try {
      return await connectClient(socketPath);
    } catch (err) {
      lastError = err;
      await sleep(25);
    }
  }
  throw lastError;
}

async function openHello(socketPath, token, timeout = 3000) {
  const deadline = Date.now() + timeout;
  let lastError;
  while (Date.now() < deadline) {
    let client;
    try {
      client = await connectClientRetry(socketPath, Math.max(200, deadline - Date.now()));
      client.send({ type: "hello", token });
      const snapshot = await client.waitForType("snapshot", () => true, 700);
      return { client, snapshot };
    } catch (err) {
      lastError = err;
      try {
        if (client) client.close();
      } catch {
        // ignore
      }
      await sleep(30);
    }
  }
  throw lastError || new Error("openHello failed");
}

function socketIdentity(socketPath) {
  return fs.lstatSync(socketPath);
}

function assertSnapshotShape(snapshot, sessionId) {
  assert.equal(snapshot.type, "snapshot");
  assert.equal(typeof snapshot.generation, "string");
  assert.ok(snapshot.generation.length > 0);
  assert.equal(snapshot.sessionId, sessionId);
  assert.equal(typeof snapshot.position, "string");
  assert.equal(typeof snapshot.seq, "number");
  assert.ok(Array.isArray(snapshot.entries));
  assert.equal(typeof snapshot.model, "string");
  assert.equal(typeof snapshot.working, "boolean");
  assert.equal(typeof snapshot.runningSubagents, "number");
  assert.equal(typeof snapshot.queued, "number");
  assert.equal(typeof snapshot.needsInput, "boolean");
}

test("activation requires explicit env, TUI context, owning parent, and private 0700 directory", async () => {
  const cases = [
    { label: "missing env", options: { setEnv: false } },
    { label: "non-TUI print mode", options: { ctx: { mode: "print", hasUI: false } } },
    { label: "json mode", options: { ctx: { mode: "json", hasUI: false } } },
    { label: "in-process subagent hasUI false", options: { ctx: { hasUI: false } } },
    { label: "RPC mode", options: { ctx: { mode: "rpc", hasUI: true } } },
    { label: "in-memory session (no session file)", options: { state: { sessionFile: null } } },
    { label: "wrong owning pid", options: { parentPid: 1 } },
    { label: "malformed token", options: { envToken: "abc" } },
    { label: "socket dir mode 0755", options: { dirMode: 0o755 } },
    { label: "socket dir missing", options: { createDir: false } },
  ];
  for (const item of cases) {
    const options = item.options;
    const app = createApp(options);
    try {
      await app.start({ waitForSocket: false, waitMs: 80 });
      assert.equal(fs.existsSync(app.socketPath), false, item.label + " must not create a socket");
    } finally {
      await app.dispose();
    }
  }
});

test("headless modes create no listener and shutdown is inert", async () => {
  for (const mode of ["json", "rpc", "print"]) {
    const app = createApp({ ctx: { mode, hasUI: false } });
    try {
      await app.start({ waitForSocket: false, waitMs: 50 });
      assert.equal(fs.existsSync(app.socketPath), false, mode + " must not create a socket");
      await app.fire("session_shutdown", { reason: "quit" }, app.ctx);
      assert.equal(fs.existsSync(app.socketPath), false, mode + " shutdown must not touch a socket");
      assert.deepEqual(app.notices, [], mode + " must not notify");
    } finally {
      await app.dispose();
    }
  }
});

test("hello authenticates, snapshot is bounded and only user/assistant text, sync advances seq, wrong auth and second client cannot submit", async () => {
  const branch = [
    { id: "s1", type: "message", message: { role: "system", content: "system prompt" } },
    { id: "u1", type: "message", message: { role: "user", content: "hello world" } },
    {
      id: "a1",
      type: "message",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "hidden reasoning" },
          { type: "text", text: "Hi there" },
          { type: "toolCall", id: "call-1", name: "bash", arguments: {} },
        ],
      },
    },
    { id: "t1", type: "message", message: { role: "toolResult", toolCallId: "call-1", content: [{ type: "text", text: "tool output" }] } },
    { id: "u2", type: "message", message: { role: "user", content: [{ type: "text", text: "multi" }, { type: "image", data: "x" }] } },
    { id: "a2", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "call-2", name: "read", arguments: {} }] } },
    { id: "c1", type: "custom_message", customType: "other", content: "injected", display: false },
  ];
  await withApp({ state: { branch, leafId: "a1", sessionId: "session-main", model: { provider: "test", id: "model-a" } } }, async (app) => {
    assert.equal(fs.statSync(app.socketPath).mode & 0o777, 0o600);
    assert.equal(fs.statSync(app.socketDir).mode & 0o777, 0o700);

    // Unauthenticated sync is refused.
    const unauth = await connectClient(app.socketPath);
    unauth.send({ type: "sync" });
    await unauth.waitClosed();

    // Wrong token is refused without a snapshot.
    const bad = await connectClient(app.socketPath);
    bad.send({ type: "hello", token: "0".repeat(64) });
    await bad.waitClosed();
    assert.deepEqual(bad.messages, []);

    const client = await connectClient(app.socketPath);
    const first = await hello(client, app.token);
    assertSnapshotShape(first, "session-main");
    assert.equal(first.seq, 1);
    assert.equal(first.position, "a1");
    assert.equal(first.model, "test/model-a");
    assert.equal(first.working, false);
    assert.equal(first.runningSubagents, 0);
    assert.equal(first.queued, 0);
    assert.equal(first.needsInput, false);
    assert.equal(first.contextPercent, 10);
    assert.equal("branchChanged" in first, false);
    assert.deepEqual(first.entries, [
      { id: "u1", role: "user", text: "hello world" },
      { id: "a1", role: "assistant", text: "Hi there" },
      { id: "u2", role: "user", text: "multi" },
    ]);

    // Second client is rejected while the owner connection is active.
    const second = await connectClient(app.socketPath);
    second.send({ type: "submit", requestId: "second", generation: first.generation, sessionId: first.sessionId, text: "no" });
    await second.waitClosed();
    assert.deepEqual(app.sent, []);
    assert.deepEqual(second.messages, []);

    client.send({ type: "sync" });
    const secondSnapshot = await client.waitForSnapshot(() => true, { minSeq: first.seq });
    assert.equal(secondSnapshot.seq, 2);
    assert.equal(secondSnapshot.generation, first.generation);

    client.close();
    await sleep(40);
    const reopened = await openHello(app.socketPath, app.token);
    const third = reopened.client;
    const reconnected = reopened.snapshot;
    assert.equal(reconnected.seq, 3);
    assert.equal(reconnected.generation, first.generation);
    third.close();
  });
});

test("snapshots stay bounded under 1 MiB and keep newest entries", async () => {
  const branch = [];
  for (let i = 0; i < 30; i++) {
    branch.push({
      id: "m" + i,
      type: "message",
      message: { role: i % 2 === 0 ? "user" : "assistant", content: "x".repeat(70 * 1024) + "-" + i },
    });
  }
  await withApp({ state: { branch, leafId: "m29", sessionId: "session-large" } }, async (app) => {
    const client = await connectClient(app.socketPath);
    const snapshot = await hello(client, app.token);
    const serialized = JSON.stringify(snapshot);
    assert.ok(Buffer.byteLength(serialized, "utf8") <= 1024 * 1024, "snapshot frame exceeds 1 MiB");
    assert.ok(snapshot.entries.length > 0 && snapshot.entries.length < branch.length);
    assert.equal(snapshot.entries[snapshot.entries.length - 1].id, "m29");
    for (const entry of snapshot.entries) {
      assert.ok(entry.role === "user" || entry.role === "assistant");
      assert.equal(typeof entry.text, "string");
    }
    client.close();
  });
});

test("framing handles partial UTF-8 and combined frames; invalid, oversize, and truncated lines are rejected", async () => {
  await withApp({ state: { sessionId: "session-framing" } }, async (app) => {
    const client = await connectClient(app.socketPath);
    const helloText = JSON.stringify({ type: "hello", token: app.token }) + "\n";
    client.sendRaw(Buffer.from(helloText.slice(0, 25)));
    await sleep(20);
    client.sendRaw(Buffer.from(helloText.slice(25)));
    const first = await client.waitForType("snapshot");

    const text = "héllo 🚀 world";
    const submitFrame = JSON.stringify({
      type: "submit",
      requestId: "req-utf8",
      generation: first.generation,
      sessionId: first.sessionId,
      text,
    });
    const combined = Buffer.from(
      JSON.stringify({ type: "sync" }) + "\n" + submitFrame + "\n",
      "utf8",
    );
    const emojiBytes = Buffer.from("🚀", "utf8");
    const emojiPos = combined.indexOf(emojiBytes);
    assert.ok(emojiPos > 0);
    client.sendRaw(combined.subarray(0, emojiPos + 2));
    await sleep(20);
    client.sendRaw(combined.subarray(emojiPos + 2));
    const forwarded = await client.waitForType("forwarded");
    assert.equal(forwarded.requestId, "req-utf8");
    assert.equal(app.sent.length, 1);
    assert.equal(app.sent[0].content, text);
    assert.deepEqual(app.sent[0].options, { deliverAs: "followUp" });

    client.close();
    await sleep(30);

    // Invalid JSON closes only that connection.
    const inv = await openHello(app.socketPath, app.token);
    const invalid = inv.client;
    assert.ok(inv.snapshot.generation);
    invalid.sendRaw(Buffer.from("{not json}\n"));
    await invalid.waitClosed();

    // Invalid UTF-8 closes only that connection.
    const bad = await openHello(app.socketPath, app.token);
    const badUtf8 = bad.client;
    badUtf8.sendRaw(Buffer.from([0xff, 0xfe, 0x0a]));
    await badUtf8.waitClosed();

    // Oversize frame closes only that connection and never reaches sendUserMessage.
    const over = await openHello(app.socketPath, app.token);
    const oversize = over.client;
    const before = app.sent.length;
    const huge = Buffer.alloc(1024 * 1024 + 16, 0x61);
    oversize.sendRaw(huge);
    await oversize.waitClosed(4000);
    assert.equal(app.sent.length, before);

    const healthyOpened = await openHello(app.socketPath, app.token);
    const healthy = healthyOpened.client;
    assert.ok(healthyOpened.snapshot.generation);
    healthy.close();
  });
});

test("submit rejects invalid, empty, stale, duplicate and send failures; forwards valid handoff", async () => {
  await withApp({ state: { sessionId: "session-submit" } }, async (app) => {
    const client = await connectClient(app.socketPath);
    const snap = await hello(client, app.token);
    const base = { type: "submit", requestId: "req-1", generation: snap.generation, sessionId: snap.sessionId, text: "draft" };

    client.send({ type: "submit", requestId: "req-missing", generation: snap.generation, sessionId: snap.sessionId });
    let rejected = await client.waitForType("rejected", (m) => m.requestId === "req-missing");
    assert.equal(rejected.reason, "invalid_message");

    client.send({ ...base, requestId: "req-empty", text: "" });
    rejected = await client.waitForType("rejected", (m) => m.requestId === "req-empty");
    assert.equal(rejected.reason, "empty_text");
    client.send({ ...base, requestId: "req-space", text: "  \n\t " });
    rejected = await client.waitForType("rejected", (m) => m.requestId === "req-space");
    assert.equal(rejected.reason, "empty_text");

    client.send({ ...base, requestId: "req-gen", generation: "stale-gen" });
    rejected = await client.waitForType("rejected", (m) => m.requestId === "req-gen");
    assert.equal(rejected.reason, "stale_generation");
    client.send({ ...base, requestId: "req-session", sessionId: "other-session" });
    rejected = await client.waitForType("rejected", (m) => m.requestId === "req-session");
    assert.equal(rejected.reason, "stale_session");

    assert.deepEqual(app.sent, []);
    client.send(base);
    let forwarded = await client.waitForType("forwarded");
    assert.deepEqual(forwarded, {
      type: "forwarded",
      requestId: "req-1",
      generation: snap.generation,
      sessionId: snap.sessionId,
    });
    assert.equal(app.sent.length, 1);
    assert.equal(app.sent[0].content, "draft");
    assert.deepEqual(app.sent[0].options, { deliverAs: "followUp" });

    client.send({ ...base });
    rejected = await client.waitForType("rejected", (m) => m.requestId === "req-1");
    assert.equal(rejected.reason, "duplicate_request_id");
    assert.equal(app.sent.length, 1);

    client.send({ ...base, requestId: "req-2", text: "second" });
    forwarded = await client.waitForType("forwarded", (m) => m.requestId === "req-2");
    assert.equal(forwarded.requestId, "req-2");
    assert.equal(app.sent.length, 2);
    client.close();
  });

  const failing = createApp({ sendThrows: true, state: { sessionId: "session-fail" } });
  try {
    await failing.start();
    const client = await connectClient(failing.socketPath);
    const snap = await hello(client, failing.token);
    client.send({
      type: "submit",
      requestId: "req-fail",
      generation: snap.generation,
      sessionId: snap.sessionId,
      text: "draft",
    });
    const rejected = await client.waitForType("rejected", (m) => m.requestId === "req-fail");
    assert.equal(rejected.reason, "send_failed");
    assert.equal(client.messages.some((m) => m.type === "forwarded"), false);
    client.close();
  } finally {
    await failing.dispose();
  }
});

test("dialog lifecycle sets needsInput and rejects submissions without forwarding until it closes", async () => {
  await withApp({ state: { sessionId: "session-dialog" } }, async (app) => {
    const client = await connectClient(app.socketPath);
    const snap = await hello(client, app.token);
    assert.equal(snap.needsInput, false);

    await app.fire("ui_prompt_start", { kind: "confirm", title: "Proof dialog" });
    const open = await client.waitForSnapshot((m) => m.needsInput === true, { minSeq: snap.seq });
    assert.equal(open.needsInput, true);

    client.send({
      type: "submit",
      requestId: "req-dialog",
      generation: open.generation,
      sessionId: open.sessionId,
      text: "must not enter dialog",
    });
    const rejected = await client.waitForType("rejected", (m) => m.requestId === "req-dialog");
    assert.equal(rejected.reason, "needs_input");
    assert.deepEqual(app.sent, []);

    await app.fire("ui_prompt_end");
    const closed = await client.waitForSnapshot((m) => m.needsInput === false, { minSeq: open.seq });
    assert.equal(closed.needsInput, false);

    client.send({
      type: "submit",
      requestId: "req-dialog",
      generation: closed.generation,
      sessionId: closed.sessionId,
      text: "after close",
    });
    const forwarded = await client.waitForType("forwarded", (m) => m.requestId === "req-dialog");
    assert.equal(forwarded.requestId, "req-dialog");
    assert.equal(app.sent.length, 1);
    assert.equal(app.sent[0].content, "after close");
    client.close();
  });
});

test("requestId attribution requires a unique new committed user entry and branch changes rotate generation", async () => {
  await withApp({ state: { sessionId: "session-attrib" } }, async (app) => {
    const client = await connectClient(app.socketPath);
    const first = await hello(client, app.token);
    const base = { generation: first.generation, sessionId: first.sessionId };

    client.send({ type: "submit", requestId: "req-alpha", ...base, text: "alpha" });
    await client.waitForType("forwarded", (m) => m.requestId === "req-alpha");

    app.state.branch.push({
      id: "u1",
      parentId: null,
      type: "message",
      message: { role: "user", content: "alpha" },
    });
    app.state.leafId = "u1";
    await app.fire("message_end", { message: { role: "user" } });
    const afterUser = await client.waitForSnapshot(
      (m) => m.entries.some((e) => e.id === "u1"),
      { minSeq: first.seq },
    );
    assert.equal(afterUser.generation, first.generation);
    assert.equal("branchChanged" in afterUser, false);
    assert.equal(afterUser.entries.find((e) => e.id === "u1").requestId, "req-alpha");
    assert.equal(afterUser.position, "u1");

    app.state.branch.push({
      id: "a1",
      parentId: "u1",
      type: "message",
      message: { role: "assistant", content: [{ type: "text", text: "answer" }] },
    });
    app.state.leafId = "a1";
    await app.fire("message_end", { message: { role: "assistant" } });
    const afterAssistant = await client.waitForSnapshot(
      (m) => m.entries.some((e) => e.id === "a1"),
      { minSeq: afterUser.seq },
    );
    assert.equal(afterAssistant.entries.find((e) => e.id === "u1").requestId, "req-alpha");
    assert.equal(afterAssistant.entries.find((e) => e.id === "a1").text, "answer");

    // Two identical pending texts cannot be uniquely attributed.
    client.send({ type: "submit", requestId: "req-same-1", generation: afterAssistant.generation, sessionId: first.sessionId, text: "same" });
    client.send({ type: "submit", requestId: "req-same-2", generation: afterAssistant.generation, sessionId: first.sessionId, text: "same" });
    await client.waitForType("forwarded", (m) => m.requestId === "req-same-1");
    await client.waitForType("forwarded", (m) => m.requestId === "req-same-2");
    app.state.branch.push({ id: "u2", parentId: "a1", type: "message", message: { role: "user", content: "same" } });
    app.state.leafId = "u2";
    await app.fire("message_end", { message: { role: "user" } });
    const afterSame = await client.waitForSnapshot(
      (m) => m.entries.some((e) => e.id === "u2"),
      { minSeq: afterAssistant.seq },
    );
    assert.equal(afterSame.entries.find((e) => e.id === "u2").requestId, undefined);

    // A competing native input with the same text prevents attribution.
    client.send({ type: "submit", requestId: "req-native", generation: afterSame.generation, sessionId: first.sessionId, text: "native" });
    await client.waitForType("forwarded", (m) => m.requestId === "req-native");
    await app.fire("input", { text: "native", source: "interactive" });
    app.state.branch.push({ id: "u3", parentId: "u2", type: "message", message: { role: "user", content: "native" } });
    app.state.leafId = "u3";
    await app.fire("message_end", { message: { role: "user" } });
    const afterNative = await client.waitForSnapshot(
      (m) => m.entries.some((e) => e.id === "u3"),
      { minSeq: afterSame.seq },
    );
    assert.equal(afterNative.entries.find((e) => e.id === "u3").requestId, undefined);

    // A recent native input before submit also preserves uncertainty.
    await app.fire("input", { text: "before", source: "interactive" });
    client.send({ type: "submit", requestId: "req-before", generation: afterNative.generation, sessionId: first.sessionId, text: "before" });
    await client.waitForType("forwarded", (m) => m.requestId === "req-before");
    app.state.branch.push({ id: "u4", parentId: "u3", type: "message", message: { role: "user", content: "before" } });
    app.state.leafId = "u4";
    await app.fire("message_end", { message: { role: "user" } });
    const afterBefore = await client.waitForSnapshot(
      (m) => m.entries.some((e) => e.id === "u4"),
      { minSeq: afterNative.seq },
    );
    assert.equal(afterBefore.entries.find((e) => e.id === "u4").requestId, undefined);

    // Non-append branch navigation rotates generation and marks branchChanged once.
    app.state.branch = [app.state.branch[0]];
    app.state.leafId = "u1";
    await app.fire("session_tree", { newLeafId: "u1" });
    const branchSnap = await client.waitForSnapshot(
      (m) => m.generation !== afterBefore.generation,
      { minSeq: afterBefore.seq },
    );
    assert.equal(branchSnap.branchChanged, true);
    assert.notEqual(branchSnap.generation, afterBefore.generation);
    assert.deepEqual(branchSnap.entries.map((e) => e.id), ["u1"]);
    assert.equal(branchSnap.entries[0].requestId, undefined);

    client.send({ type: "sync" });
    const nextSnap = await client.waitForSnapshot(() => true, { minSeq: branchSnap.seq });
    assert.equal("branchChanged" in nextSnap, false);
    assert.equal(nextSnap.generation, branchSnap.generation);

    client.send({ type: "submit", requestId: "req-old-gen", generation: afterBefore.generation, sessionId: first.sessionId, text: "old" });
    const stale = await client.waitForType("rejected", (m) => m.requestId === "req-old-gen");
    assert.equal(stale.reason, "stale_generation");

    client.send({ type: "submit", requestId: "req-new-gen", generation: branchSnap.generation, sessionId: first.sessionId, text: "new" });
    const accepted = await client.waitForType("forwarded", (m) => m.requestId === "req-new-gen");
    assert.equal(accepted.requestId, "req-new-gen");
    client.close();
  });
});

test("private socket lifecycle: live endpoint is never unlinked, shutdown cleans up, reload rebinds one fresh generation", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-nvim-live-"));
  fs.chmodSync(root, 0o700);
  const socketPath = path.join(root, "pi.sock");
  const token = crypto.randomBytes(32).toString("hex");
  const liveServer = net.createServer((socket) => {
    socket.on("data", () => {});
  });
  await new Promise((resolve, reject) => {
    liveServer.once("error", reject);
    liveServer.listen(socketPath, resolve);
  });
  fs.chmodSync(socketPath, 0o600);
  const originalIdentity = socketIdentity(socketPath);

  // Extension startup must not unlink a live endpoint at the configured path.
  const savedEnv = {};
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  const busy = createApp({
    socketPath,
    token,
    setEnv: true,
  });
  // createApp made its own root/dir; override env to the live path explicitly.
  process.env.PI_NVIM_SOCKET = socketPath;
  try {
    await busy.start({ waitForSocket: false, waitMs: 100 });
    const still = socketIdentity(socketPath);
    assert.equal(still.dev, originalIdentity.dev);
    assert.equal(still.ino, originalIdentity.ino);
    const probe = await connectClient(socketPath);
    await new Promise((resolve) => {
      probe.socket.once("data", resolve);
      probe.sendRaw(Buffer.from("x"));
      setTimeout(resolve, 100);
    });
    probe.close();
  } finally {
    await busy.dispose();
    restoreEnv(savedEnv);
    await new Promise((resolve) => liveServer.close(resolve));
    try {
      if (fs.existsSync(socketPath)) fs.unlinkSync(socketPath);
    } catch {
      // ignore
    }
    fs.rmSync(root, { recursive: true, force: true });
  }

  await withApp({ state: { sessionId: "session-reload" } }, async (app) => {
    const client = await connectClient(app.socketPath);
    const first = await hello(client, app.token);
    assert.ok(socketIdentity(app.socketPath).isSocket());

    await app.shutdown();
    assert.equal(fs.existsSync(app.socketPath), false, "shutdown must remove its socket");
    await client.waitClosed();
    await assert.rejects(connectClient(app.socketPath));

    // Rebind on the same handler instance (reload equivalent); one fresh listener.
    await app.fire("session_start", { reason: "reload" }, app.ctx);
    assert.ok(await waitFor(() => fs.existsSync(app.socketPath), 2000));
    const secondIdentity = socketIdentity(app.socketPath);
    assert.ok(secondIdentity.isSocket());
    const reopened = await openHello(app.socketPath, app.token);
    const client2 = reopened.client;
    const second = reopened.snapshot;
    assert.notEqual(second.generation, first.generation);
    assert.equal(second.seq, 1);
    assert.equal(second.sessionId, first.sessionId);
    client2.close();
  });
});

test("snapshot stays working while any subagent runs and counts concurrent/failed/resumed top-level agents", async () => {
  await withApp({ state: { sessionId: "session-subagents" } }, async (app) => {
    const client = await connectClient(app.socketPath);
    let snap = await hello(client, app.token);
    assert.equal(snap.working, false);
    assert.equal(snap.runningSubagents, 0);

    // Background creation alone is not a running agent; failed/malformed ids do not count.
    app.emitEvent("subagents:created", { id: "a", isBackground: true });
    app.emitEvent("subagents:failed", { id: "never-started", status: "stopped" });
    app.emitEvent("subagents:started", {});
    app.emitEvent("subagents:started", null);
    client.send({ type: "sync" });
    snap = await client.waitForSnapshot(() => true, { minSeq: snap.seq });
    assert.equal(snap.working, false);
    assert.equal(snap.runningSubagents, 0);

    // A background agent keeps the snapshot working after the parent turn settles.
    app.state.idle = false;
    await app.fire("agent_start");
    app.emitEvent("subagents:started", { id: "a", type: "flash" });
    snap = await client.waitForSnapshot((m) => m.working === true && m.runningSubagents === 1, { minSeq: snap.seq });
    app.state.idle = true;
    await app.fire("agent_settled");
    snap = await client.waitForSnapshot((m) => m.working === true && m.runningSubagents === 1, { minSeq: snap.seq });
    app.emitEvent("subagents:completed", { id: "a", status: "completed" });
    snap = await client.waitForSnapshot((m) => m.working === false && m.runningSubagents === 0, { minSeq: snap.seq });

    // Concurrent agents: only the last completion clears working.
    app.emitEvent("subagents:started", { id: "a", type: "flash" });
    app.emitEvent("subagents:started", { id: "b", type: "strong" });
    snap = await client.waitForSnapshot((m) => m.runningSubagents === 2 && m.working === true, { minSeq: snap.seq });
    app.emitEvent("subagents:completed", { id: "a", status: "completed" });
    snap = await client.waitForSnapshot((m) => m.runningSubagents === 1 && m.working === true, { minSeq: snap.seq });
    app.emitEvent("subagents:failed", { id: "b", status: "stopped" });
    snap = await client.waitForSnapshot((m) => m.runningSubagents === 0 && m.working === false, { minSeq: snap.seq });

    // Duplicate completion is idempotent; resuming the same id counts again.
    app.emitEvent("subagents:completed", { id: "b", status: "completed" });
    app.emitEvent("subagents:started", { id: "b", type: "strong" });
    snap = await client.waitForSnapshot((m) => m.runningSubagents === 1 && m.working === true, { minSeq: snap.seq });
    app.emitEvent("subagents:failed", { id: "b", status: "error" });
    snap = await client.waitForSnapshot((m) => m.runningSubagents === 0 && m.working === false, { minSeq: snap.seq });

    // Parent-only activity preserves the pre-existing working semantics.
    app.state.idle = false;
    await app.fire("agent_start");
    snap = await client.waitForSnapshot((m) => m.working === true && m.runningSubagents === 0, { minSeq: snap.seq });
    app.state.idle = true;
    await app.fire("agent_settled");
    snap = await client.waitForSnapshot((m) => m.working === false && m.runningSubagents === 0, { minSeq: snap.seq });

    // Shutdown/reload clears any tracked ids with the binding.
    app.emitEvent("subagents:started", { id: "a", type: "flash" });
    snap = await client.waitForSnapshot((m) => m.runningSubagents === 1, { minSeq: snap.seq });
    client.close();
    await app.shutdown();
    await app.start();
    const client2 = await connectClient(app.socketPath);
    const reopened = await hello(client2, app.token);
    assert.equal(reopened.working, false);
    assert.equal(reopened.runningSubagents, 0);
    client2.close();
  });
});

test("in-process child session events cannot disturb the parent binding", async () => {
  await withApp({ state: { sessionId: "parent-session", branch: [], leafId: null } }, async (app) => {
    const client = await connectClient(app.socketPath);
    const initial = await hello(client, app.token);
    const childState = makeState({ sessionId: "child-session", sessionFile: null });
    const childCtx = makeCtx(childState, { hasUI: false, mode: "tui" });

    // A child session_start must not tear down the parent binding.
    await app.fire("session_start", { reason: "startup" }, childCtx);
    await app.fire("message_end", { message: { role: "user" } }, childCtx);
    await app.fire("ui_prompt_start", { kind: "confirm" }, childCtx);
    await app.fire("input", { text: "child", source: "interactive" }, childCtx);
    await app.fire("model_select", { model: { provider: "child", id: "m" } }, childCtx);
    await app.fire("session_tree", {}, childCtx);
    await app.fire("session_shutdown", { reason: "quit" }, childCtx);

    // A child context with matching UI but different session identity is still ignored.
    const otherCtx = makeCtx(makeState({ sessionId: "other-session", sessionFile: "/tmp/other.jsonl" }), { hasUI: true, mode: "tui" });
    await app.fire("ui_prompt_start", { kind: "confirm" }, otherCtx);
    await app.fire("model_select", { model: { provider: "other", id: "m" } }, otherCtx);

    client.send({ type: "sync" });
    const after = await client.waitForSnapshot(() => true, { minSeq: initial.seq });
    assert.equal(after.generation, initial.generation);
    assert.equal(after.sessionId, initial.sessionId);
    assert.equal(after.needsInput, false);
    assert.equal(after.model, "test/model-a");
    assert.deepEqual(after.entries, []);
    assert.equal(after.seq, initial.seq + 1);

    // Parent still accepts authenticated submissions.
    client.send({
      type: "submit",
      requestId: "req-parent",
      generation: after.generation,
      sessionId: after.sessionId,
      text: "parent",
    });
    const forwarded = await client.waitForType("forwarded", (m) => m.requestId === "req-parent");
    assert.equal(forwarded.requestId, "req-parent");
    assert.equal(app.sent.length, 1);
    client.close();
  });
});
