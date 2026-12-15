// mindmux-host.test.mjs
//
// The Go adapter seam on its own: the namespace rule that keeps two sessions in
// one cwd apart, the NDJSON client (one request, one reply, bounded), and the
// insert-only draft socket. Nothing here touches tmux, hc, a Go binary or a model.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	appendEditorDraft,
	conversationEntries,
	createMindmuxClient,
	instanceLabel,
	kindForCode,
	MindmuxError,
	mindmuxEnvProblem,
	readMindmuxEnv,
	scopedTaskId,
	startDraftSocket,
} from "../mindmux-host.mjs";

const GO_ENV = (overrides = {}) => ({
	MINDMUX_ADAPTER_SOCKET: "/run/mindmux/k/adapter.sock",
	MINDMUX_MANIFEST: "/state/mindmux/sessions/k.json",
	MINDMUX_CONTROL_FILE: "/run/mindmux/k/control.json",
	MINDMUX_DRAFT_SOCKET: "/run/mindmux/k/draft.sock",
	MINDMUX_GENERATION: "42",
	MINDMUX_SESSION_ID: "$3",
	...overrides,
});

function tempDir(prefix) {
	return mkdtempSync(join(tmpdir(), prefix));
}

/** One connection, one line out, one reply line back. */
function sendLine(socketPath, payload) {
	return new Promise((resolve, reject) => {
		const conn = createConnection(socketPath);
		let buffer = "";
		conn.setEncoding("utf8");
		conn.on("error", reject);
		conn.on("connect", () => conn.write(payload + "\n"));
		conn.on("data", (chunk) => {
			buffer += chunk;
			const newline = buffer.indexOf("\n");
			if (newline === -1) return;
			conn.destroy();
			resolve(JSON.parse(buffer.slice(0, newline)));
		});
	});
}

test("the adapter mode is only the explicit pair, and half a pair is reported", () => {
	assert.equal(readMindmuxEnv({}), null);
	assert.equal(readMindmuxEnv({ MINDMUX_ADAPTER_SOCKET: "/a.sock" }), null);
	assert.equal(readMindmuxEnv({ MINDMUX_ADAPTER_SOCKET: "/a.sock", MINDMUX_MANIFEST: "relative.json" }), null);
	assert.match(mindmuxEnvProblem({ MINDMUX_ADAPTER_SOCKET: "/a.sock" }), /must both be set/);
	assert.equal(mindmuxEnvProblem({}), null);
	assert.equal(mindmuxEnvProblem(GO_ENV()), null);
	const env = readMindmuxEnv(GO_ENV());
	assert.equal(env.generation, 42);
	assert.equal(env.sessionId, "$3");
	assert.equal(env.draftSocket, "/run/mindmux/k/draft.sock");
});

test("two sessions in one cwd derive different task ids; the legacy path is unchanged", () => {
	const cwd = "/home/navin/project";
	// No opt-in and no label: the legacy cwd hash, byte for byte.
	assert.equal(scopedTaskId(cwd, {}), scopedTaskId(cwd, { OTHER: "x" }));
	assert.match(scopedTaskId(cwd, {}), /^[0-9a-f]{16}$/);
	const genA = scopedTaskId(cwd, GO_ENV({ MINDMUX_GENERATION: "1" }));
	const genB = scopedTaskId(cwd, GO_ENV({ MINDMUX_GENERATION: "2" }));
	assert.notEqual(genA, genB, "same cwd, different session/generation must not share a path");
	assert.match(genA, /^mx-g1-[0-9a-f]{16}$/);
	// An explicit shared label wins, and an unsanitary label cannot escape the state dir.
	assert.equal(instanceLabel({ PI_MIND_WORKER_INSTANCE: "s1-g7" }), "s1-g7");
	assert.equal(instanceLabel({ PI_MIND_WORKER_INSTANCE: "../../etc" }), ".._.._etc");
	assert.match(scopedTaskId(cwd, { MINDMUX_SESSION_KEY: "s9-g3" }), /^s9-g3-[0-9a-f]{16}$/);
});

test("declared Go codes map to the retirement vocabulary, unknown stays unavailable", () => {
	assert.equal(kindForCode("not_owned"), "not_owned");
	assert.equal(kindForCode("not_found"), "not_owned");
	assert.equal(kindForCode("stale_generation"), "core_mismatch");
	assert.equal(kindForCode("generation_mismatch"), "core_mismatch");
	assert.equal(kindForCode("cap_reached"), "capacity");
	assert.equal(kindForCode("whatever"), "unavailable");
	const err = new MindmuxError("x", { code: "not_found" });
	assert.equal(err.kind, "not_owned");
	assert.equal(err.spawnPending, undefined);
	assert.equal(new MindmuxError("x", { code: "boom", spawnUnconfirmed: true }).spawnPending, true);
});

test("the client speaks ready/spawn/retire/list on the adapter socket", async () => {
	const dir = tempDir("mindmux-client-");
	const socketPath = join(dir, "adapter.sock");
	const seen = [];
	const server = createServer((conn) => {
		let buffer = "";
		conn.setEncoding("utf8");
		conn.on("data", (chunk) => {
			buffer += chunk;
			const newline = buffer.indexOf("\n");
			if (newline === -1) return;
			const request = JSON.parse(buffer.slice(0, newline));
			seen.push(request);
			const reply = request.op === "list"
				? { ok: true, workers: [{ pane: "%7", worker_id: "burst-flash-1" }] }
				: request.op === "spawn" ? { ok: true, pane: "%7" } : { ok: true };
			conn.write(JSON.stringify(reply) + "\n");
		});
	});
	await new Promise((resolve) => server.listen(socketPath, resolve));
	try {
		const client = createMindmuxClient({
			MINDMUX_ADAPTER_SOCKET: socketPath,
			MINDMUX_MANIFEST: join(dir, "s.json"),
			MINDMUX_GENERATION: "5",
		});
		assert.deepEqual(await client.ready("/run/k/draft.sock"), { ok: true });
		assert.deepEqual(
			await client.spawn({ workerId: "burst-flash-1", tier: "flash", model: "vendor/model", thinking: "max", sessionDir: "/tmp/sd" }),
			{ ok: true, pane: "%7" },
		);
		assert.deepEqual(await client.list(), { ok: true, workers: [{ pane: "%7", worker_id: "burst-flash-1" }] });
		assert.deepEqual(await client.retire("%7"), { ok: true });
		assert.deepEqual(seen, [
			{ op: "ready", draft_socket: "/run/k/draft.sock" },
			{ op: "spawn", worker_id: "burst-flash-1", tier: "flash", model: "vendor/model", thinking: "max", session_dir: "/tmp/sd" },
			{ op: "list" },
			{ op: "retire", pane: "%7" },
		]);
	} finally {
		server.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a Go error reply is an error with its code, never a success", async () => {
	const dir = tempDir("mindmux-err-");
	const socketPath = join(dir, "adapter.sock");
	const server = createServer((conn) => {
		conn.on("data", () => conn.write(JSON.stringify({ ok: false, error: "pane belongs to another pool", code: "not_owned" }) + "\n"));
	});
	await new Promise((resolve) => server.listen(socketPath, resolve));
	try {
		const client = createMindmuxClient({ MINDMUX_ADAPTER_SOCKET: socketPath, MINDMUX_MANIFEST: join(dir, "s.json") });
		await assert.rejects(client.retire("%7"), (err) => {
			assert.equal(err.code, "not_owned");
			assert.equal(err.kind, "not_owned");
			assert.match(err.message, /another pool/);
			return true;
		});
	} finally {
		server.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("an unreachable adapter is unavailable; a spawn whose reply is lost is unconfirmed", async () => {
	// No socket at all: nothing was written, so nothing can have been created.
	const gone = createMindmuxClient(
		{ MINDMUX_ADAPTER_SOCKET: "/nonexistent/dir/adapter.sock", MINDMUX_MANIFEST: "/nonexistent/dir/s.json" },
		{ timeoutMs: 500 },
	);
	await assert.rejects(gone.list(), (err) => {
		assert.equal(err.kind, "unavailable");
		assert.equal(err.spawnPending, undefined);
		return true;
	});

	// A socket that dies after the request was written: the worker may exist.
	const dir = tempDir("mindmux-died-");
	const socketPath = join(dir, "adapter.sock");
	const server = createServer((conn) => {
		conn.on("data", () => conn.destroy());
	});
	await new Promise((resolve) => server.listen(socketPath, resolve));
	try {
		const dying = createMindmuxClient(
			{ MINDMUX_ADAPTER_SOCKET: socketPath, MINDMUX_MANIFEST: join(dir, "s.json") },
			{ timeoutMs: 500 },
		);
		await assert.rejects(
			dying.spawn({ workerId: "w", tier: "flash", model: "m", thinking: "max", sessionDir: "/tmp" }),
			(err) => {
				assert.equal(err.spawnPending, true);
				assert.equal(err.kind, "unavailable");
				return true;
			},
		);
	} finally {
		server.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("the draft socket appends with a blank line, acks after the update and never submits", async () => {
	const dir = tempDir("mindmux-draft-");
	const socketPath = join(dir, "runtime", "draft.sock");
	let editor = "";
	const updates = [];
	const ui = {
		getEditorText: () => editor,
		setEditorText: (text) => { editor = text; updates.push(text); },
	};
	const draft = await startDraftSocket({ socketPath, append: (text) => appendEditorDraft(ui, text) });
	try {
		// Private by construction: the socket is 0600 and its directory is created 0700.
		assert.equal(statSync(socketPath).mode & 0o777, 0o600);
		assert.equal(statSync(join(dir, "runtime")).mode & 0o777, 0o700);

		assert.deepEqual(
			await sendLine(socketPath, JSON.stringify({ op: "append", text: "src/a.ts:1-3\nexact\nlines" })),
			{ ok: true },
		);
		assert.equal(editor, "src/a.ts:1-3\nexact\nlines", "the first append fills an empty draft");
		assert.deepEqual(await sendLine(socketPath, JSON.stringify({ op: "append", text: "second" })), { ok: true });
		assert.equal(editor, "src/a.ts:1-3\nexact\nlines\n\nsecond", "a later append is separated by one blank line");
		assert.equal(updates.length, 2);

		assert.deepEqual(await sendLine(socketPath, "not json at all"), { ok: false, error: "malformed JSON frame" });
		// Submit and snapshot are explicit capabilities, never a fallback from append.
		assert.deepEqual(await sendLine(socketPath, JSON.stringify({ op: "submit", text: "x" })), {
			ok: false,
			error: "submit is not available",
		});
		assert.deepEqual(await sendLine(socketPath, JSON.stringify({ op: "snapshot" })), {
			ok: false,
			error: "snapshot is not available",
		});
		assert.deepEqual(await sendLine(socketPath, JSON.stringify({ op: "steer", text: "x" })), {
			ok: false,
			error: "unsupported op: steer",
		});
		assert.deepEqual(await sendLine(socketPath, JSON.stringify({ op: "append", text: "" })), {
			ok: false,
			error: "append needs non-empty text",
		});
		// Text is verbatim, so a payload that happens to carry an escape is not rewritten.
		assert.deepEqual(await sendLine(socketPath, JSON.stringify({ op: "append", text: "\u001b[31mred" })), { ok: true });
	} finally {
		draft.close();
		assert.equal(existsSync(socketPath), false, "close removes its own socket");
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a submit is acknowledged with a handoff status and never writes the draft", async () => {
	const dir = tempDir("mindmux-submit-");
	const socketPath = join(dir, "draft.sock");
	let editor = "";
	const ui = {
		getEditorText: () => editor,
		setEditorText: (text) => { editor = text; },
	};
	const submitted = [];
	const draft = await startDraftSocket({
		socketPath,
		append: (text) => appendEditorDraft(ui, text),
		submit: (text) => {
			submitted.push(text);
			return text === "legacy" ? "accepted" : "submitted";
		},
	});
	try {
		assert.deepEqual(
			await sendLine(socketPath, JSON.stringify({ op: "submit", text: "\nline one\n\nline two\n" })),
			{ ok: true, status: "submitted" },
			"multiline text is submitted verbatim",
		);
		assert.deepEqual(await sendLine(socketPath, JSON.stringify({ op: "submit", text: "second" })), {
			ok: true,
			status: "submitted",
		});
		assert.deepEqual(submitted, ["\nline one\n\nline two\n", "second"], "one call per submit, no retry");
		assert.equal(editor, "", "a submit is not an append");
		assert.deepEqual(await sendLine(socketPath, JSON.stringify({ op: "submit", text: "" })), {
			ok: false,
			error: "submit needs non-empty text",
		});
		// Anything but the handoff status is a protocol error, never a guessed ACK.
		assert.deepEqual(await sendLine(socketPath, JSON.stringify({ op: "submit", text: "legacy" })), {
			ok: false,
			error: "submit returned an invalid disposition",
		});
		assert.deepEqual(submitted, ["\nline one\n\nline two\n", "second", "legacy"], "the callback ran once");
	} finally {
		draft.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a submit is acked only after the submit callback returns; a refusal is never retried", async () => {
	const dir = tempDir("mindmux-submit-gate-");
	const socketPath = join(dir, "draft.sock");
	let release;
	let markStarted;
	const started = new Promise((resolve) => { markStarted = resolve; });
	let attempts = 0;
	const draft = await startDraftSocket({
		socketPath,
		append: () => {},
		submit: async () => {
			attempts += 1;
			markStarted();
			await new Promise((resolve) => { release = resolve; });
			throw new Error("Pi refused the submit");
		},
	});
	try {
		const pending = sendLine(socketPath, JSON.stringify({ op: "submit", text: "hello" }));
		await started;
		const early = await Promise.race([
			pending.then(() => "acked"),
			new Promise((resolve) => setTimeout(() => resolve("pending"), 20)),
		]);
		assert.equal(early, "pending", "the ACK must not precede the submit callback");
		release();
		assert.deepEqual(await pending, { ok: false, error: "Pi refused the submit" });
		assert.equal(attempts, 1, "no automatic retry");
	} finally {
		draft.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a snapshot returns the session id and only completed conversation text", async () => {
	const dir = tempDir("mindmux-snapshot-");
	const socketPath = join(dir, "draft.sock");
	const branch = [
		{ type: "message", id: "u1", timestamp: "2026-01-01T00:00:00.000Z", message: { role: "user", content: "First prompt\n\nwith a blank line" } },
		{ type: "message", id: "a1", message: { role: "assistant", content: [
			{ type: "thinking", thinking: "internal reasoning" },
			{ type: "text", text: "Answer one." },
			{ type: "toolCall", name: "read", arguments: {} },
		] } },
		{ type: "custom", id: "c1", customType: "mind-worker-role", data: { role: "mind" } },
		{ type: "message", id: "t1", message: { role: "toolResult", content: [{ type: "text", text: "raw tool output" }] } },
		{ type: "custom_message", id: "cm1", customType: "mind-worker-result", content: "raw worker result", display: true },
		{ type: "message", id: "u2", message: { role: "user", content: [
			{ type: "text", text: "Second" },
			{ type: "image", data: "xx", mimeType: "image/png" },
		] } },
		{ type: "message", id: "a2", message: { role: "assistant", content: [
			{ type: "text", text: "Part A" },
			{ type: "text", text: "Part B" },
		] } },
		{ type: "message", id: "a3", message: { role: "assistant", content: [{ type: "toolCall", name: "bash", arguments: {} }] } },
		{ type: "compaction", id: "cp1", summary: "generated summary", firstKeptEntryId: "u2" },
	];
	const draft = await startDraftSocket({
		socketPath,
		append: () => {},
		snapshot: () => ({ sessionId: "sess-1", entries: conversationEntries(branch) }),
	});
	try {
		assert.deepEqual(await sendLine(socketPath, JSON.stringify({ op: "snapshot" })), {
			ok: true,
			session_id: "sess-1",
			entries: [
				{ id: "u1", role: "user", text: "First prompt\n\nwith a blank line", timestamp: "2026-01-01T00:00:00.000Z" },
				{ id: "a1", role: "assistant", text: "Answer one." },
				{ id: "u2", role: "user", text: "Second" },
				{ id: "a2", role: "assistant", text: "Part A\nPart B" },
			],
		}, "thinking, tools, worker traffic, summaries and empty assistants are not conversation");
		assert.throws(() => conversationEntries(null), /session branch/);
	} finally {
		draft.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a snapshot carries optional context usage exactly, including nulls and over 100 percent", async () => {
	const dir = tempDir("mindmux-snapshot-context-");
	const socketPath = join(dir, "draft.sock");
	let current = () => ({ sessionId: "s", entries: [] });
	const draft = await startDraftSocket({ socketPath, append: () => {}, snapshot: () => current() });
	try {
		assert.deepEqual(await sendLine(socketPath, JSON.stringify({ op: "snapshot" })), {
			ok: true,
			session_id: "s",
			entries: [],
		}, "absent context usage is omitted from the wire reply");

		current = () => ({
			sessionId: "s",
			entries: [],
			contextUsage: { tokens: 60000, contextWindow: 200000, percent: 30 },
		});
		assert.deepEqual(await sendLine(socketPath, JSON.stringify({ op: "snapshot" })), {
			ok: true,
			session_id: "s",
			entries: [],
			context_usage: { tokens: 60000, context_window: 200000, percent: 30 },
		});

		current = () => ({
			sessionId: "s",
			entries: [],
			contextUsage: { tokens: null, contextWindow: 200000, percent: null },
		});
		assert.deepEqual(await sendLine(socketPath, JSON.stringify({ op: "snapshot" })), {
			ok: true,
			session_id: "s",
			entries: [],
			context_usage: { tokens: null, context_window: 200000, percent: null },
		}, "unknown tokens and percent are emitted as JSON null, not dropped");

		current = () => ({
			sessionId: "s",
			entries: [],
			contextUsage: { tokens: 210000, contextWindow: 200000, percent: 105 },
		});
		assert.deepEqual(await sendLine(socketPath, JSON.stringify({ op: "snapshot" })), {
			ok: true,
			session_id: "s",
			entries: [],
			context_usage: { tokens: 210000, context_window: 200000, percent: 105 },
		}, "percent is not clamped when Pi reports over 100");
	} finally {
		draft.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a malformed snapshot is refused instead of reaching Go", async () => {
	const dir = tempDir("mindmux-snapshot-bad-");
	const socketPath = join(dir, "draft.sock");
	let current = () => ({ sessionId: "", entries: [] });
	const draft = await startDraftSocket({ socketPath, append: () => {}, snapshot: () => current() });
	try {
		assert.deepEqual(await sendLine(socketPath, JSON.stringify({ op: "snapshot" })), {
			ok: false,
			error: "snapshot needs a session id",
		});
		current = () => ({ sessionId: "s", entries: [{ id: "x", role: "system", text: "y" }] });
		assert.deepEqual(await sendLine(socketPath, JSON.stringify({ op: "snapshot" })), {
			ok: false,
			error: "snapshot entry role must be user or assistant",
		});
		current = () => ({ sessionId: "s", entries: [], contextUsage: null });
		assert.deepEqual(await sendLine(socketPath, JSON.stringify({ op: "snapshot" })), {
			ok: false,
			error: "snapshot contextUsage must be an object",
		});
		current = () => ({ sessionId: "s", entries: [], contextUsage: { tokens: "1", contextWindow: 200000, percent: 10 } });
		assert.deepEqual(await sendLine(socketPath, JSON.stringify({ op: "snapshot" })), {
			ok: false,
			error: "snapshot contextUsage tokens must be a number or null",
		});
		current = () => ({ sessionId: "s", entries: [], contextUsage: { tokens: 1, contextWindow: 0, percent: 10 } });
		assert.deepEqual(await sendLine(socketPath, JSON.stringify({ op: "snapshot" })), {
			ok: false,
			error: "snapshot contextUsage contextWindow must be a positive number",
		});
		current = () => ({ sessionId: "s", entries: [], contextUsage: { tokens: 1, contextWindow: 200000, percent: NaN } });
		assert.deepEqual(await sendLine(socketPath, JSON.stringify({ op: "snapshot" })), {
			ok: false,
			error: "snapshot contextUsage percent must be a number or null",
		});
		current = () => { throw new Error("mind is not the active snapshot owner"); };
		assert.deepEqual(await sendLine(socketPath, JSON.stringify({ op: "snapshot" })), {
			ok: false,
			error: "mind is not the active snapshot owner",
		});
	} finally {
		draft.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a snapshot larger than a request frame is returned whole, not truncated", async () => {
	const dir = tempDir("mindmux-snapshot-large-");
	const socketPath = join(dir, "draft.sock");
	const text = "x".repeat(400 * 1024);
	const draft = await startDraftSocket({
		socketPath,
		append: () => {},
		snapshot: () => ({ sessionId: "s", entries: [{ id: "a1", role: "assistant", text }] }),
	});
	try {
		const reply = await sendLine(socketPath, JSON.stringify({ op: "snapshot" }));
		assert.equal(reply.ok, true);
		assert.equal(reply.session_id, "s");
		assert.equal(reply.entries.length, 1);
		assert.equal(reply.entries[0].text.length, text.length, "a full transcript is not capped by the request frame limit");
	} finally {
		draft.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("an existing draft and the new text are kept byte-for-byte, never trimmed", () => {
	const cases = [
		["", "first", "first"],
		["   ", "first", "   \n\nfirst"],
		["\n\n", "first", "\n\n\n\nfirst"],
		["keep  \t", "first", "keep  \t\n\nfirst"],
		["keep\n\n", "first", "keep\n\n\n\nfirst"],
		["keep\r\n", "first", "keep\r\n\n\nfirst"],
		["draft one\nline two", "second\n\nblock\n", "draft one\nline two\n\nsecond\n\nblock\n"],
	];
	for (const [before, text, expected] of cases) {
		let editor = before;
		const writes = [];
		const ui = {
			getEditorText: () => editor,
			setEditorText: (next) => { editor = next; writes.push(next); },
		};
		assert.equal(appendEditorDraft(ui, text), expected, JSON.stringify({ before, text }));
		assert.equal(editor, expected, "the editor holds the append result verbatim");
		assert.equal(writes.length, 1, "one write, no submit");
	}
});

test("a second append preserves the first payload exactly", () => {
	const first = "src/a.ts:1-3\nexact lines  \n";
	const second = "  second\n\tblock\r\n";
	let editor = "";
	const ui = {
		getEditorText: () => editor,
		setEditorText: (next) => { editor = next; },
	};
	appendEditorDraft(ui, first);
	assert.equal(editor, first, "the first payload is exact");
	appendEditorDraft(ui, second);
	assert.equal(editor, first + "\n\n" + second, "the first payload is untouched, the second is exact");
});

test("a missing editor getter is an error, never a replaced draft", () => {
	const writes = [];
	const setEditorText = (next) => writes.push(next);
	assert.throws(() => appendEditorDraft({ setEditorText }, "x"), /getEditorText/);
	assert.throws(() => appendEditorDraft({ getEditorText: "nope", setEditorText }, "x"), /getEditorText/);
	assert.throws(() => appendEditorDraft({ getEditorText: () => 7, setEditorText }, "x"), /string draft/);
	assert.deepEqual(writes, [], "nothing was written over an unknown draft");
});

test("a failing append is answered as an error, so the sender keeps the selection", async () => {
	const dir = tempDir("mindmux-draft-fail-");
	const socketPath = join(dir, "draft.sock");
	let attempts = 0;
	const draft = await startDraftSocket({
		socketPath,
		append: () => {
			attempts += 1;
			throw new Error("editor is not accepting text");
		},
	});
	try {
		assert.deepEqual(await sendLine(socketPath, JSON.stringify({ op: "append", text: "x" })), {
			ok: false,
			error: "editor is not accepting text",
		});
		assert.equal(attempts, 1, "no automatic retry");
	} finally {
		draft.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("an unbounded frame is refused instead of buffered forever", async () => {
	const dir = tempDir("mindmux-draft-big-");
	const socketPath = join(dir, "draft.sock");
	let appended = 0;
	const draft = await startDraftSocket({ socketPath, append: () => { appended += 1; } });
	try {
		const oversized = JSON.stringify({ op: "append", text: "a".repeat(300 * 1024) });
		const reply = await sendLine(socketPath, oversized);
		assert.deepEqual(reply, { ok: false, error: "frame is too large" });
		assert.equal(appended, 0, "an oversized append never reaches the editor");
	} finally {
		draft.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("two appends on one connection are applied in order", async () => {
	const dir = tempDir("mindmux-draft-order-");
	const socketPath = join(dir, "draft.sock");
	let editor = "";
	const draft = await startDraftSocket({
		socketPath,
		append: async (text) => {
			await new Promise((resolve) => setTimeout(resolve, 10));
			editor = editor ? editor + "\n\n" + text : text;
		},
	});
	try {
		const replies = await new Promise((resolve, reject) => {
			const conn = createConnection(socketPath);
			let buffer = "";
			const seen = [];
			conn.setEncoding("utf8");
			conn.on("error", reject);
			conn.on("connect", () => {
				conn.write(JSON.stringify({ op: "append", text: "one" }) + "\n");
				conn.write(JSON.stringify({ op: "append", text: "two" }) + "\n");
			});
			conn.on("data", (chunk) => {
				buffer += chunk;
				let newline;
				while ((newline = buffer.indexOf("\n")) !== -1) {
					seen.push(JSON.parse(buffer.slice(0, newline)));
					buffer = buffer.slice(newline + 1);
				}
				if (seen.length === 2) {
					conn.destroy();
					resolve(seen);
				}
			});
		});
		assert.deepEqual(replies, [{ ok: true }, { ok: true }]);
		assert.equal(editor, "one\n\ntwo");
	} finally {
		draft.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a stale file at the draft path does not stop the listener", async () => {
	const dir = tempDir("mindmux-draft-stale-");
	const socketPath = join(dir, "draft.sock");
	writeFileSync(socketPath, "");
	const draft = await startDraftSocket({ socketPath, append: () => {} });
	try {
		assert.deepEqual(await sendLine(socketPath, JSON.stringify({ op: "append", text: "ok" })), { ok: true });
	} finally {
		draft.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
