// mindmux-adapter.mind.test.mjs
//
// The real extension as Mind against a fake Go adapter socket. No hc, no tmux, no
// Go binary and no model request: the fake speaks the documented NDJSON ops and
// records every request.
//
// Pinned here: the explicit opt-in, ready ordering (draft first, then Go), the
// insert-only draft ACK, generation-namespaced paths for the same cwd, and the
// on-demand control shape (no prewarmed pool).

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { join } from "node:path";
import { waitUntil, withFixture } from "./support/fixture.mjs";
import { installPiResolver } from "./support/pi-resolver.mjs";

installPiResolver();

const MINDMUX_KEYS = [
	"MINDMUX_ADAPTER_SOCKET",
	"MINDMUX_MANIFEST",
	"MINDMUX_CONTROL_FILE",
	"MINDMUX_DRAFT_SOCKET",
	"MINDMUX_GENERATION",
	"MINDMUX_SESSION_ID",
	"MINDMUX_SESSION_KEY",
	"MINDMUX_EXPECTED_WORKERS",
	"MINDMUX_ON_DEMAND",
];

/** A fake Go adapter. Its behaviors are read per request, so a test can change them. */
async function startFakeGo(fixture, options = {}) {
	const socketPath = join(fixture.root, "mx", "adapter.sock");
	mkdirSync(join(fixture.root, "mx"), { recursive: true });
	const state = {
		requests: [],
		behaviors: {
			list: () => ({ ok: true, workers: [] }),
			spawn: () => ({ ok: true, pane: "%9" }),
			retire: () => ({ ok: true }),
			ready: () => ({ ok: true }),
			...options.behaviors,
		},
		readyDraftListening: null,
	};
	const server = createServer((conn) => {
		let buffer = "";
		conn.setEncoding("utf8");
		conn.on("error", () => {});
		conn.on("data", async (chunk) => {
			buffer += chunk;
			let newline;
			while ((newline = buffer.indexOf("\n")) !== -1) {
				const line = buffer.slice(0, newline).trim();
				buffer = buffer.slice(newline + 1);
				if (!line) continue;
				const request = JSON.parse(line);
				state.requests.push(request);
				if (request.op === "ready") {
					// Proof of ordering: the draft must already accept connections.
					state.readyDraftListening = await canConnect(request.draft_socket);
				}
				const reply = state.behaviors[request.op]?.(request, state) ?? { ok: false, error: "unknown op", code: "bad_op" };
				conn.write(JSON.stringify(await reply) + "\n");
			}
		});
	});
	await new Promise((resolve) => server.listen(socketPath, resolve));
	fixture.servers.push(server);
	return { socketPath, state, close: () => server.close() };
}

function canConnect(socketPath) {
	return new Promise((resolve) => {
		const socket = createConnection(socketPath);
		socket.once("connect", () => {
			socket.destroy();
			resolve(true);
		});
		socket.once("error", () => resolve(false));
	});
}

/** One draft request, as Go's mindmux send/submit/snapshot would send it. */
function draftRequest(socketPath, request) {
	return new Promise((resolve, reject) => {
		const conn = createConnection(socketPath);
		let buffer = "";
		conn.setEncoding("utf8");
		conn.on("error", reject);
		conn.on("connect", () => conn.write(JSON.stringify(request) + "\n"));
		conn.on("data", (chunk) => {
			buffer += chunk;
			if (!buffer.includes("\n")) return;
			conn.destroy();
			resolve(JSON.parse(buffer.split("\n")[0]));
		});
	});
}

function appendDraft(socketPath, text) {
	return draftRequest(socketPath, { op: "append", text });
}

/**
 * A Go-managed Mind in one fixture: env first, then the fake adapter, then the
 * extension. Every MINDMUX_* key is removed afterwards so no later suite inherits it.
 */
async function withMindmux(fixtureOptions, fn) {
	await withFixture(fixtureOptions, async (fixture) => {
		const go = await startFakeGo(fixture);
		const runtimeDir = join(fixture.root, "rt");
		mkdirSync(runtimeDir, { recursive: true });
		const draftSocket = join(runtimeDir, "draft.sock");
		const controlFile = join(runtimeDir, "control.json");
		const manifestPath = join(runtimeDir, "record.json");
		// A record that is NOT the old v3 shape: Go owns it, so the extension must not
		// need it, parse it, or write it.
		const record = { version: 1, key: "k" + fixture.hash, generation: 42, state: "starting", workers: [] };
		writeFileSync(manifestPath, JSON.stringify(record, null, 2));

		Object.assign(process.env, {
			MINDMUX_ADAPTER_SOCKET: go.socketPath,
			MINDMUX_MANIFEST: manifestPath,
			MINDMUX_CONTROL_FILE: controlFile,
			MINDMUX_DRAFT_SOCKET: draftSocket,
			MINDMUX_GENERATION: "42",
			MINDMUX_SESSION_ID: "$3",
			MINDMUX_ON_DEMAND: "1",
			PI_MIND_WORKER_INSTANCE: "mx-g42",
		});
		try {
			return await fn({ fixture, go, draftSocket, controlFile, manifestPath, record });
		} finally {
			for (const key of MINDMUX_KEYS) delete process.env[key];
		}
	});
}

/** The namespaced socket path this run derives: label-cwdhash.sock. */
function mindSocketPath(fixture, label = "mx-g42") {
	const hash = createHash("sha256").update(fixture.cwd).digest("hex").slice(0, 16);
	return join(fixture.stateDir, label + "-" + hash + ".sock");
}

async function startMindmuxMind(fixture) {
	const mind = await fixture.load("mind");
	// The editor the extension appends to: recorded so a test can prove no submit.
	const editor = { text: "", updates: [] };
	mind.ctx.ui.getEditorText = () => editor.text;
	mind.ctx.ui.setEditorText = (text) => {
		editor.text = text;
		editor.updates.push(text);
	};
	await mind.sessionStart();
	const socketPath = mindSocketPath(fixture);
	await waitUntil(() => existsSync(socketPath), { timeout: 5000, label: "namespaced mind socket" });
	return { mind, editor, socketPath };
}

function readControl(path) {
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return null;
	}
}

function connectMindmuxWorker(socketPath, generation = 42) {
	return new Promise((resolve, reject) => {
		const socket = createConnection(socketPath);
		socket.once("error", reject);
		socket.once("connect", () => {
			socket.write(JSON.stringify({
				type: "handshake",
				role: "worker",
				generation,
				workerId: "assign-worker-0",
				tier: "flash",
			}) + "\n");
			resolve(socket);
		});
	});
}

test("ready is registered with Go only after the draft socket listens", { timeout: 20000 }, async () => {
	await withMindmux({}, async ({ fixture, go, draftSocket, controlFile, manifestPath, record }) => {
		const { socketPath } = await startMindmuxMind(fixture);
		await waitUntil(() => go.state.requests.some((request) => request.op === "ready"), {
			timeout: 5000,
			label: "ready op",
		});

		const ready = go.state.requests.find((request) => request.op === "ready");
		assert.equal(ready.draft_socket, draftSocket);
		assert.equal(go.state.readyDraftListening, true, "the draft must accept connections before Go is told ready");

		// The control file still carries the real Mind task readiness, at Go's path,
		// but only after the async Go ready ACK.
		await waitUntil(() => readControl(controlFile)?.status === "ready", { timeout: 5000, label: "control ready" });
		const control = readControl(controlFile);
		assert.equal(control.status, "ready");
		assert.equal(control.generation, 42);
		assert.equal(control.expectedWorkers, 0, "an on-demand pool prewarms nothing");

		// Go's record is not the old shape, and it was never treated as one.
		assert.deepEqual(JSON.parse(readFileSync(manifestPath, "utf8")), record, "Go owns its record; nothing rewrote it");
		assert.equal(existsSync(join(fixture.stateDir, fixture.hash + "-mind-control.json")), false, "no legacy control file");
		assert.equal(existsSync(socketPath), true);
	});
});

test("control ready waits for the Go ready ACK", { timeout: 20000 }, async () => {
	await withMindmux({}, async ({ fixture, go, controlFile }) => {
		let release;
		go.state.behaviors.ready = () => new Promise((resolve) => {
			release = () => resolve({ ok: true });
		});
		const { mind } = await startMindmuxMind(fixture);
		await waitUntil(() => go.state.requests.some((request) => request.op === "ready"), {
			timeout: 5000,
			label: "ready op",
		});

		// The draft exists, but the ACK is held: Go must not see control ready yet.
		assert.notEqual(readControl(controlFile)?.status, "ready", "ready was published before the Go ACK");
		release();
		await waitUntil(() => readControl(controlFile)?.status === "ready", { timeout: 5000, label: "ready after ACK" });
		await mind.sessionShutdown("quit");
	});
});

test("a failed ready ACK never publishes ready and cannot be overwritten by a worker", { timeout: 20000 }, async () => {
	await withMindmux({}, async ({ fixture, go, controlFile }) => {
		go.state.behaviors.ready = () => ({ ok: false, error: "adapter refused ready", code: "state" });
		const { mind, socketPath } = await startMindmuxMind(fixture);
		await waitUntil(() => readControl(controlFile)?.status === "error", { timeout: 5000, label: "startup error" });
		assert.notEqual(readControl(controlFile)?.status, "ready");

		const worker = await connectMindmuxWorker(socketPath);
		try {
			await new Promise((resolve) => setTimeout(resolve, 250));
			const control = readControl(controlFile);
			assert.equal(control.status, "error", "worker-connected overwrote the startup error");
			assert.match(control.message, /adapter refused ready/);
		} finally {
			worker.destroy();
		}
		await mind.sessionShutdown("quit");
	});
});

test("a failed draft never publishes ready", { timeout: 20000 }, async () => {
	await withMindmux({}, async ({ fixture, draftSocket, controlFile }) => {
		// A directory at the draft path makes bind fail deterministically.
		mkdirSync(draftSocket, { recursive: true });
		const { mind } = await startMindmuxMind(fixture);
		await waitUntil(() => readControl(controlFile)?.status === "error", { timeout: 5000, label: "draft startup error" });
		assert.notEqual(readControl(controlFile)?.status, "ready");
		await mind.sessionShutdown("quit");
	});
});

test("a draft append updates the editor and acks, with no submit and no escape, even while busy", { timeout: 20000 }, async () => {
	await withMindmux({ configOverrides: { dashboardEnabled: false } }, async ({ fixture, go, draftSocket }) => {
		// Busy: pending messages and no idle session. An append is still a draft write.
		fixture.pendingMessages = true;
		fixture.idle = false;
		const { mind, editor } = await startMindmuxMind(fixture);
		await waitUntil(() => go.state.requests.some((request) => request.op === "ready"), { timeout: 5000, label: "ready op" });
		const messagesBefore = mind.messages.length;

		assert.deepEqual(await appendDraft(draftSocket, "src/a.ts:1-4\nline one\nline two\nline three"), { ok: true });
		assert.deepEqual(await appendDraft(draftSocket, "second block"), { ok: true });

		assert.equal(
			editor.text,
			"src/a.ts:1-4\nline one\nline two\nline three\n\nsecond block",
			"appends are blank-line separated and multiline text is exact",
		);
		assert.equal(editor.updates.length, 2, "the ACK is written after the editor update");
		assert.deepEqual(mind.userMessages, [], "a draft append must never submit a user message");
		// Activation sends one non-triggering context message; an append adds none.
		assert.equal(mind.messages.length, messagesBefore, "a draft append must never send a custom message");

		// A malformed frame is refused and changes nothing.
		assert.deepEqual(await appendDraft(draftSocket, ""), { ok: false, error: "append needs non-empty text" });
		assert.equal(editor.updates.length, 2);
	});
});
test("submit reports only a handoff without the composer; snapshot reads the live branch", { timeout: 20000 }, async () => {
	await withMindmux({}, async ({ fixture, go, draftSocket }) => {
		const { mind, editor } = await startMindmuxMind(fixture);
		await waitUntil(() => go.state.requests.some((request) => request.op === "ready"), { timeout: 5000, label: "ready op" });
		fixture.sessionId = "sess-live";
		fixture.branch = [
			{ type: "message", id: "u1", timestamp: "2026-02-02T00:00:00.000Z", message: { role: "user", content: "from the TUI" } },
			{ type: "custom_message", id: "cm1", customType: "mind-worker-result", content: "<worker_result/>", display: true },
			{ type: "message", id: "a1", message: { role: "assistant", content: [{ type: "text", text: "visible answer" }] } },
		];

		// The status is the same handoff in both Pi states: idle starts, streaming queues.
		// Neither is confirmed here, and the CLI never claims one.
		fixture.idle = true;
		assert.deepEqual(await draftRequest(draftSocket, { op: "submit", text: "first prompt\n\nsecond paragraph" }), {
			ok: true,
			status: "submitted",
		});
		fixture.idle = false;
		assert.deepEqual(await draftRequest(draftSocket, { op: "submit", text: "while busy" }), {
			ok: true,
			status: "submitted",
		});
		fixture.idle = true;
		assert.deepEqual(mind.userMessages, [
			{ content: "first prompt\n\nsecond paragraph", options: { deliverAs: "followUp" } },
			{ content: "while busy", options: { deliverAs: "followUp" } },
		], "submit is Pi's own user-message path with follow-up semantics in both states");
		assert.equal(editor.text, "", "submit never appends to the draft");

		// A rejection is an error, never an append fallback and never a retry.
		const sendUserMessage = mind.pi.sendUserMessage;
		const calls = [];
		mind.pi.sendUserMessage = (...args) => {
			calls.push(args);
			throw new Error("no model is configured");
		};
		try {
			assert.deepEqual(await draftRequest(draftSocket, { op: "submit", text: "refused" }), {
				ok: false,
				error: "no model is configured",
			});
			assert.equal(calls.length, 1, "one attempt, no retry");
			assert.equal(editor.text, "", "a refused submit does not fall back to the draft");
		} finally {
			mind.pi.sendUserMessage = sendUserMessage;
		}

		assert.deepEqual(await draftRequest(draftSocket, { op: "snapshot" }), {
			ok: true,
			session_id: "sess-live",
			entries: [
				{ id: "u1", role: "user", text: "from the TUI", timestamp: "2026-02-02T00:00:00.000Z" },
				{ id: "a1", role: "assistant", text: "visible answer" },
			],
			working: false,
		}, "snapshot keeps stable Pi entry ids and drops worker traffic");
	});
});

test("snapshot reads live context usage from Pi and omits it when unavailable", { timeout: 20000 }, async () => {
	await withMindmux({}, async ({ fixture, go, draftSocket }) => {
		const { mind } = await startMindmuxMind(fixture);
		await waitUntil(() => go.state.requests.some((request) => request.op === "ready"), { timeout: 5000, label: "ready op" });

		assert.deepEqual(await draftRequest(draftSocket, { op: "snapshot" }), {
			ok: true,
			session_id: fixture.sessionId,
			entries: [],
			working: false,
		}, "an undefined SDK result omits context_usage");

		fixture.contextUsage = { tokens: null, contextWindow: 200000, percent: null };
		assert.deepEqual(await draftRequest(draftSocket, { op: "snapshot" }), {
			ok: true,
			session_id: fixture.sessionId,
			entries: [],
			working: false,
			context_usage: { tokens: null, context_window: 200000, percent: null },
		}, "post-compaction nulls are preserved on the wire");

		fixture.contextUsage = { tokens: 210000, contextWindow: 200000, percent: 105 };
		assert.deepEqual(await draftRequest(draftSocket, { op: "snapshot" }), {
			ok: true,
			session_id: fixture.sessionId,
			entries: [],
			working: false,
			context_usage: { tokens: 210000, context_window: 200000, percent: 105 },
		}, "the extension forwards Pi's values without clamping");
		await mind.sessionShutdown("quit");
	});
});

test("a same-cwd run is namespaced by session+generation, so a stale pool cannot share its socket", { timeout: 20000 }, async () => {
	await withMindmux({}, async ({ fixture }) => {
		const { socketPath } = await startMindmuxMind(fixture);
		assert.equal(socketPath, mindSocketPath(fixture, "mx-g42"));
		// The pre-change cwd path is not listening: an old session or force-orphan with
		// the plain cwd hash reaches nothing.
		assert.equal(await canConnect(join(fixture.stateDir, fixture.hash + ".sock")), false);
		// A different generation derives a different path.
		assert.notEqual(mindSocketPath(fixture, "mx-g41"), socketPath);
	});
});