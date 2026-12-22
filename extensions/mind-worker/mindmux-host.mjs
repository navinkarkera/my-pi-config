// mindmux-host.mjs
//
// The thin Pi side of the Go mindmux adapter, which is the only host. It performs
// no routing and no supervision: it speaks the adapter's NDJSON contract (one JSON
// request per line, one JSON reply per line: ready/spawn/retire/list) on the socket
// Go listens on, and serves the private draft socket that mindmux send, submit
// and snapshot connect to.
//
// Everything here is inert unless MINDMUX_ADAPTER_SOCKET and MINDMUX_MANIFEST are
// both set. The ops and their error codes are defined by the Go adapter.

import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, unlinkSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { dirname } from "node:path";

/** A request that never answers must not wedge a spawn or a retirement sweep. */
const DEFAULT_TIMEOUT_MS = 5_000;
/** One append may be large (a quickfix list); it may not be unbounded. */
const MAX_DRAFT_FRAME_BYTES = 256 * 1024;
const MAX_DRAFT_BUFFER_BYTES = 1024 * 1024;
/** A snapshot is the whole active branch: generous, but bounded, and never truncated. */
const MAX_SNAPSHOT_REPLY_BYTES = 32 * 1024 * 1024;

function cleanText(value) {
	return typeof value === "string" && value.trim() && !/[\0\n\r]/.test(value) ? value.trim() : null;
}

function positiveInt(value) {
	const n = typeof value === "number" ? value : Number(value);
	return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/**
 * A file-name-safe namespace label. A label that would escape the state dir is
 * refused rather than silently creating a nested path.
 */
function sanitizeLabel(label) {
	const trimmed = typeof label === "string" ? label.trim() : "";
	if (!trimmed) return null;
	if (/^[A-Za-z0-9._-]{1,96}$/.test(trimmed)) return trimmed;
	const replaced = trimmed.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 96);
	return replaced || null;
}

/**
 * The explicit Go opt-in: an adapter socket and a manifest path, both absolute.
 * Half a pair is not a mode; it is a misconfiguration the caller reports.
 */
export function readMindmuxEnv(env = process.env) {
	const adapterSocket = cleanText(env.MINDMUX_ADAPTER_SOCKET);
	const manifestPath = cleanText(env.MINDMUX_MANIFEST);
	if (!adapterSocket || !manifestPath) return null;
	if (!adapterSocket.startsWith("/") || !manifestPath.startsWith("/")) return null;
	return {
		adapterSocket,
		manifestPath,
		controlFile: cleanText(env.MINDMUX_CONTROL_FILE),
		draftSocket: cleanText(env.MINDMUX_DRAFT_SOCKET),
		generation: positiveInt(env.MINDMUX_GENERATION ?? env.PI_MIND_WORKER_GENERATION) ?? 0,
		sessionId: cleanText(env.MINDMUX_SESSION_ID),
		instance: sanitizeLabel(cleanText(env.PI_MIND_WORKER_INSTANCE) ?? cleanText(env.MINDMUX_SESSION_KEY) ?? ""),
	};
}

/** True when only one half of the pair is set: the caller warns instead of guessing. */
export function mindmuxEnvProblem(env = process.env) {
	const adapter = cleanText(env.MINDMUX_ADAPTER_SOCKET);
	const manifest = cleanText(env.MINDMUX_MANIFEST);
	if (!adapter && !manifest) return null;
	if (adapter && manifest) return null;
	return "MINDMUX_ADAPTER_SOCKET and MINDMUX_MANIFEST must both be set; ignoring a half-set mindmux env";
}

/**
 * The shared namespace label: Mind and every worker must derive the same one, or
 * a worker cannot find its Mind socket. The launcher --instance flag is the legacy
 * carrier; Go passes the same value to both sides. Without any label the legacy
 * plain cwd hash is kept, so no old path moves.
 */
export function instanceLabel(env = process.env) {
	const explicit = sanitizeLabel(cleanText(env.PI_MIND_WORKER_INSTANCE) ?? cleanText(env.MINDMUX_SESSION_KEY) ?? "");
	if (explicit) return explicit;
	const mx = readMindmuxEnv(env);
	// Generation is unique per start, so it isolates sessions sharing a cwd and it
	// fences a force-orphan of an older generation. See the contract note: Go must
	// pass the same label to every worker, otherwise only Mind is namespaced.
	if (mx && mx.generation > 0) return "mx-g" + mx.generation;
	return null;
}

/** One rule for every derived path: label-cwdHash, or the legacy plain cwd hash. */
export function scopedTaskId(cwd, env = process.env) {
	const hash = createHash("sha256").update(cwd).digest("hex").slice(0, 16);
	const label = instanceLabel(env);
	return label ? label + "-" + hash : hash;
}

/** Go error code, mapped once into the vocabulary the retirement driver reads. */
export function kindForCode(code) {
	switch (code) {
		case "not_owned":
		case "not_found":
		case "pane_not_owned":
		case "pane_missing":
			return "not_owned";
		case "stale_generation":
		case "generation_mismatch":
		case "stale":
		case "replaced":
			return "core_mismatch";
		case "cap_reached":
			// A full pool is not a broken adapter: the Mind may wait or raise the limit.
			return "capacity";
		default:
			return "unavailable";
	}
}

export class MindmuxError extends Error {
	constructor(message, options = {}) {
		super(message);
		this.name = "MindmuxError";
		this.code = options.code ?? "unavailable";
		this.kind = kindForCode(this.code);
		/** The request may have reached Go: a spawn must be reconciled, not retried. */
		if (options.spawnUnconfirmed) this.spawnPending = true;
	}
}

/** One request per line, one reply per line, one connection per request. */
function mindmuxRequest(socketPath, request, timeoutMs) {
	return new Promise((resolve, reject) => {
		const socket = createConnection(socketPath);
		let settled = false;
		let buffer = "";
		let wrote = false;
		const timer = setTimeout(() => {
			finish(reject, new MindmuxError("adapter request timed out after " + timeoutMs + "ms", {
				code: "unavailable",
				spawnUnconfirmed: request.op === "spawn" && wrote,
			}));
		}, timeoutMs);
		timer.unref?.();
		const finish = (fn, value) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			try { socket.destroy(); } catch { /* ignore */ }
			fn(value);
		};

		socket.setEncoding("utf8");
		socket.on("error", (err) => {
			finish(reject, new MindmuxError("adapter socket error: " + err.message, {
				code: "unavailable",
				spawnUnconfirmed: request.op === "spawn" && wrote,
			}));
		});
		socket.on("close", () => {
			finish(reject, new MindmuxError("adapter closed before replying", {
				code: "unavailable",
				spawnUnconfirmed: request.op === "spawn" && wrote,
			}));
		});
		socket.on("data", (chunk) => {
			buffer += chunk;
			const newline = buffer.indexOf("\n");
			if (newline === -1) {
				if (buffer.length > MAX_DRAFT_BUFFER_BYTES) {
					finish(reject, new MindmuxError("adapter reply is unbounded", { code: "unavailable" }));
				}
				return;
			}
			const line = buffer.slice(0, newline).trim();
			let reply;
			try {
				reply = JSON.parse(line);
			} catch {
				finish(reject, new MindmuxError("adapter reply is not JSON", { code: "unavailable" }));
				return;
			}
			if (!reply || typeof reply !== "object" || Array.isArray(reply)) {
				finish(reject, new MindmuxError("adapter reply is not an object", { code: "unavailable" }));
				return;
			}
			if (reply.ok !== true) {
				const code = typeof reply.code === "string" && reply.code ? reply.code : "unavailable";
				finish(reject, new MindmuxError(
					typeof reply.error === "string" && reply.error ? reply.error : "adapter refused " + request.op,
					{ code },
				));
				return;
			}
			finish(resolve, reply);
		});
		socket.on("connect", () => {
			wrote = true;
			socket.write(JSON.stringify(request) + "\n");
		});
	});
}

/**
 * The adapter client. One client captures one adapter env/socket snapshot, so a
 * reload or an env swap can never redirect it: create a fresh client for a new
 * runtime.
 */
export function createMindmuxClient(env = process.env, options = {}) {
	const mx = readMindmuxEnv(env);
	if (!mx) throw new MindmuxError("mindmux adapter env is not set", { code: "unavailable" });
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const call = (request) => mindmuxRequest(mx.adapterSocket, request, timeoutMs);
	return {
		env: mx,
		generation: mx.generation,
		/** Registers readiness with Go. Only call this once the draft socket listens. */
		ready: (draftSocket) => call({ op: "ready", draft_socket: draftSocket }),
		spawn: (spec) => call({
			op: "spawn",
			worker_id: spec.workerId,
			tier: spec.tier,
			model: spec.model,
			thinking: spec.thinking,
			session_dir: spec.sessionDir,
		}),
		retire: (pane) => call({ op: "retire", pane }),
		list: () => call({ op: "list" }),
	};
}

/**
 * Append, never replace: the existing draft and the new text are separated by one
 * blank line, and the exact multiline text is preserved. No submit, no focus, no
 * cursor arithmetic, no terminal escape.
 */
export function appendEditorDraft(ui, text) {
	if (typeof text !== "string" || !text) throw new Error("draft append needs non-empty text");
	// No "" fallback: writing over a draft we could not read would destroy the user's prompt.
	if (typeof ui?.getEditorText !== "function") throw new Error("draft append needs ui.getEditorText");
	const current = ui.getEditorText();
	if (typeof current !== "string") throw new Error("draft append needs a string draft");
	// Byte-for-byte: an existing draft is never trimmed, and the new text is never reshaped.
	const next = current ? current + "\n\n" + text : text;
	ui.setEditorText(next);
	return next;
}

/** Completed message text only: user text, then visible assistant text blocks. */
function messageText(message) {
	const content = message?.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	// Thinking, tool calls and tool results are not conversation; only text blocks are.
	return content
		.filter((block) => block && block.type === "text" && typeof block.text === "string")
		.map((block) => block.text)
		.join("\n");
}

/**
 * The ordered transcript of one session branch: user text and assistant text
 * blocks, each with its stable Pi entry id. Custom entries, custom messages
 * (worker results and internal traffic), system messages, tool calls/results,
 * thinking, compaction and branch summaries are not conversation. Entries are
 * completed session entries, so nothing here is a streaming delta.
 */
export function conversationEntries(branch) {
	if (!Array.isArray(branch)) throw new Error("conversation needs the session branch");
	const entries = [];
	for (const entry of branch) {
		if (!entry || entry.type !== "message") continue;
		const role = entry.message?.role;
		if (role !== "user" && role !== "assistant") continue;
		const text = messageText(entry.message);
		if (!text) continue;
		const projected = { id: entry.id, role, text };
		if (typeof entry.timestamp === "string") projected.timestamp = entry.timestamp;
		entries.push(projected);
	}
	return entries;
}

function writeReply(conn, line) {
	try {
		conn.write(line + "\n");
	} catch { /* the sender went away: nothing to acknowledge */ }
}

function reply(conn, payload) {
	let line;
	try {
		line = JSON.stringify(payload);
	} catch {
		line = JSON.stringify({ ok: false, error: "reply is not serializable" });
	}
	writeReply(conn, line);
}

function draftError(conn, message) {
	reply(conn, { ok: false, error: message });
}

function errorText(err) {
	return err instanceof Error ? err.message : String(err);
}

/** A malformed projection is refused here, so Go never receives a broken transcript. */
function snapshotProblem(value) {
	if (!value || typeof value !== "object" || Array.isArray(value)) return "snapshot must be an object";
	if (typeof value.sessionId !== "string" || !value.sessionId) return "snapshot needs a session id";
	if (!Array.isArray(value.entries)) return "snapshot entries must be an array";
	if (value.working !== undefined && typeof value.working !== "boolean") {
		return "snapshot working must be a boolean";
	}
	if (value.contextUsage !== undefined) {
		const usage = value.contextUsage;
		if (!usage || typeof usage !== "object" || Array.isArray(usage)) {
			return "snapshot contextUsage must be an object";
		}
		if (usage.tokens !== null && !Number.isFinite(usage.tokens)) {
			return "snapshot contextUsage tokens must be a number or null";
		}
		if (!Number.isFinite(usage.contextWindow) || usage.contextWindow <= 0) {
			return "snapshot contextUsage contextWindow must be a positive number";
		}
		if (usage.percent !== null && !Number.isFinite(usage.percent)) {
			return "snapshot contextUsage percent must be a number or null";
		}
	}
	for (const entry of value.entries) {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) return "snapshot entry must be an object";
		if (typeof entry.id !== "string" || !entry.id) return "snapshot entry needs an id";
		if (entry.role !== "user" && entry.role !== "assistant") return "snapshot entry role must be user or assistant";
		if (typeof entry.text !== "string" || !entry.text) return "snapshot entry needs text";
		if (entry.timestamp !== undefined && typeof entry.timestamp !== "string") {
			return "snapshot entry timestamp must be a string";
		}
	}
	return null;
}

/**
 * The private draft socket. Go's mindmux sends one JSON request per line:
 *   {"op":"append","text":"..."}  -> {"ok":true} only after the editor holds it
 *   {"op":"submit","text":"..."}  -> {"ok":true,"status":"submitted"}
 *   {"op":"snapshot"}             -> {"ok":true,"session_id":"...","entries":[...],"working":true,"context_usage":{"tokens":...,"context_window":...,"percent":...}}
 * append is unchanged (no submit, no focus). submit hands the text to Pi's own
 * user-message path and ACKs only that handoff: Pi validates and reports later in
 * its TUI, so "submitted" is not an acceptance. A client must keep its draft or a
 * pending marker until it has its own confirmation. Nothing is retried here.
 */
export async function startDraftSocket({ socketPath, append, submit, snapshot, onError, mode = 0o600 }) {
	if (typeof socketPath !== "string" || !socketPath.startsWith("/")) {
		throw new Error("draft socket path must be absolute");
	}
	if (typeof append !== "function") throw new Error("draft socket needs an append function");
	mkdirSync(dirname(socketPath), { recursive: true, mode: 0o700 });
	try { unlinkSync(socketPath); } catch { /* no stale socket */ }

	// One append at a time: two editor writes must not interleave their read-modify-write.
	const appends = { tail: Promise.resolve() };
	// Submit callbacks run in arrival order. Pi decides idle/streaming inside an async
	// prompt, so issuing two concurrently can race two starts instead of queueing.
	const submits = { tail: Promise.resolve() };

	const handleAppend = async (conn, msg) => {
		if (typeof msg.text !== "string" || !msg.text) {
			draftError(conn, "append needs non-empty text");
			return;
		}
		const run = appends.tail.then(async () => {
			try {
				await append(msg.text);
				// The ACK means the draft holds the text. Nothing is sent or submitted.
				reply(conn, { ok: true });
			} catch (err) {
				draftError(conn, errorText(err));
			}
		});
		appends.tail = run.catch(() => {});
		await run;
	};

	const handleSubmit = async (conn, msg) => {
		if (typeof submit !== "function") {
			draftError(conn, "submit is not available");
			return;
		}
		if (typeof msg.text !== "string" || !msg.text) {
			draftError(conn, "submit needs non-empty text");
			return;
		}
		const run = submits.tail.then(async () => {
			try {
				const status = await submit(msg.text);
				if (status !== "submitted") {
					draftError(conn, "submit returned an invalid disposition");
					return;
				}
				// The ACK means the request reached the submit path; acceptance is later and elsewhere.
				reply(conn, { ok: true, status });
			} catch (err) {
				draftError(conn, errorText(err));
			}
		});
		submits.tail = run.catch(() => {});
		await run;
	};

	const handleSnapshot = async (conn) => {
		if (typeof snapshot !== "function") {
			draftError(conn, "snapshot is not available");
			return;
		}
		let value;
		try {
			value = await snapshot();
		} catch (err) {
			draftError(conn, errorText(err));
			return;
		}
		const problem = snapshotProblem(value);
		if (problem) {
			draftError(conn, problem);
			return;
		}
		let line;
		try {
			const reply = { ok: true, session_id: value.sessionId, entries: value.entries };
			if (typeof value.working === "boolean") reply.working = value.working;
			if (value.contextUsage !== undefined) {
				reply.context_usage = {
					tokens: value.contextUsage.tokens,
					context_window: value.contextUsage.contextWindow,
					percent: value.contextUsage.percent,
				};
			}
			line = JSON.stringify(reply);
		} catch {
			draftError(conn, "snapshot is not serializable");
			return;
		}
		// A reply that does not fit is refused whole: a truncated transcript would be a lie.
		if (Buffer.byteLength(line) > MAX_SNAPSHOT_REPLY_BYTES) {
			draftError(conn, "snapshot exceeds " + MAX_SNAPSHOT_REPLY_BYTES + " bytes");
			return;
		}
		writeReply(conn, line);
	};

	const handleLine = async (conn, line) => {
		let msg;
		try {
			msg = JSON.parse(line);
		} catch {
			draftError(conn, "malformed JSON frame");
			return;
		}
		if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
			draftError(conn, "frame must be an object");
			return;
		}
		switch (msg.op) {
			case "append":
				await handleAppend(conn, msg);
				return;
			case "submit":
				await handleSubmit(conn, msg);
				return;
			case "snapshot":
				await handleSnapshot(conn);
				return;
			default:
				draftError(conn, "unsupported op: " + String(msg.op));
		}
	};

	const server = createServer((conn) => {
		let buffer = "";
		conn.setEncoding("utf8");
		conn.on("error", () => { /* sender aborted: no retry, no state */ });
		conn.on("data", (chunk) => {
			buffer += chunk;
			if (buffer.length > MAX_DRAFT_BUFFER_BYTES) {
				draftError(conn, "frame is unbounded");
				conn.destroy();
				return;
			}
			let newline;
			while ((newline = buffer.indexOf("\n")) !== -1) {
				const line = buffer.slice(0, newline).trim();
				buffer = buffer.slice(newline + 1);
				if (!line) continue;
				if (line.length > MAX_DRAFT_FRAME_BYTES) {
					draftError(conn, "frame is too large");
					continue;
				}
				void handleLine(conn, line);
			}
		});
	});

	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.once("listening", resolve);
		server.listen(socketPath);
	});
	try { chmodSync(socketPath, mode); } catch { /* best effort: the runtime dir carries the mode */ }
	if (typeof onError === "function") server.on("error", onError);

	let closed = false;
	return {
		path: socketPath,
		close() {
			if (closed) return;
			closed = true;
			try { server.close(); } catch { /* ignore */ }
			try { unlinkSync(socketPath); } catch { /* ignore */ }
		},
	};
}
