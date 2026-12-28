import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import * as net from "node:net";
import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { TextDecoder } from "node:util";

/**
 * Private editor transport for one explicitly launched native Pi TUI.
 *
 * Activation requires:
 *   - PI_NVIM_SOCKET in an existing private 0700 directory owned by this user
 *   - PI_NVIM_TOKEN: 64 hex characters
 *   - PI_NVIM_PID: the owning Neovim process (must equal process.ppid)
 *   - ctx.mode === "tui", ctx.hasUI === true, and a persisted session identity
 *
 * Protocol: newline-delimited JSON over the Unix socket.
 *   client -> Pi: { type: "hello", token } | { type: "sync" } |
 *                 { type: "submit", requestId, generation, sessionId, text }
 *   Pi -> client: { type: "snapshot", ... } | { type: "forwarded", ... } |
 *                 { type: "rejected", ... }
 * Frames are limited to 1 MiB. The listener and all sockets belong to the
 * current session binding and are closed on session_shutdown or process exit.
 */

const MAX_FRAME_BYTES = 1024 * 1024;
const MAX_SNAPSHOT_ENTRY_BUDGET = MAX_FRAME_BYTES - 64 * 1024;
const MAX_OUTBOUND_BUFFER_BYTES = 2 * MAX_FRAME_BYTES;
const MAX_SNAPSHOT_ENTRIES = 500;
const MAX_ENTRY_TEXT_BYTES = 192 * 1024;
const MAX_ID_LENGTH = 512;
const MAX_PENDING_REQUESTS = 64;
const MAX_SEEN_REQUEST_IDS = 4096;
const MAX_EXTENSION_DISPATCHES = 64;
const AUTH_TIMEOUT_MS = 5000;
const MAX_PREAUTH_CONNECTIONS = 4;
const SOCKET_PROBE_TIMEOUT_MS = 300;

type Timer = ReturnType<typeof setTimeout>;

interface LaunchConfig {
  socketPath: string;
  token: string;
  parentPid: number;
}

interface SnapshotEntry {
  id: string;
  role: "user" | "assistant";
  text: string;
  requestId?: string;
}

interface SnapshotCore {
  generation: string;
  sessionId: string;
  position: string;
  entries: SnapshotEntry[];
  model: string;
  working: boolean;
  runningSubagents: number;
  queued: number;
  needsInput: boolean;
  contextPercent?: number;
}

interface PendingRequest {
  requestId: string;
  generation: string;
  textHash: string;
  baselineLeafId: string;
  resolved: boolean;
  ambiguous: boolean;
  competingNative: boolean;
}

interface ExtensionDispatch {
  requestId: string;
  textHash: string;
  at: number;
}

interface ConnectionState {
  socket: net.Socket;
  buffer: Buffer;
  authenticated: boolean;
  authTimer: Timer | null;
}

interface RuntimeState {
  pi: ExtensionAPI;
  binding: Binding | null;
  exitHook: (() => void) | null;
}

interface Binding {
  active: boolean;
  launch: LaunchConfig;
  ctx: ExtensionContext;
  sessionId: string;
  generation: string;
  seq: number;
  model: string;
  runningSubagentIds: Set<string>;
  needsInput: boolean;
  lastBranchIds: string[] | null;
  pendingBranchChanged: boolean;
  server: net.Server | null;
  socketIdentity: { dev: number; ino: number } | null;
  connections: Set<net.Socket>;
  connectionStates: Map<net.Socket, ConnectionState>;
  client: net.Socket | null;
  pendingRequests: Map<string, PendingRequest>;
  entryRequestIds: Map<string, string>;
  seenRequestIds: Map<string, true>;
  extensionDispatches: ExtensionDispatch[];
  recentNonExtensionInputs: Array<{ textHash: string; at: number }>;
  snapshotScheduled: boolean;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

function newGeneration(): string {
  return crypto.randomBytes(16).toString("hex");
}

function hashText(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function tokensMatch(expected: string, provided: string): boolean {
  const a = crypto.createHash("sha256").update(expected, "utf8").digest();
  const b = crypto.createHash("sha256").update(provided, "utf8").digest();
  return crypto.timingSafeEqual(a, b);
}

function parseLaunchEnv(env: NodeJS.ProcessEnv = process.env): LaunchConfig | null {
  const socketPath = (env.PI_NVIM_SOCKET || "").trim();
  const token = (env.PI_NVIM_TOKEN || "").trim();
  const pidText = (env.PI_NVIM_PID || "").trim();
  if (!socketPath || !path.isAbsolute(socketPath) || socketPath.includes("\0")) return null;
  if (path.basename(socketPath) === "" || path.dirname(socketPath) === socketPath) return null;
  if (!/^[0-9a-fA-F]{64}$/.test(token)) return null;
  if (!/^[1-9][0-9]*$/.test(pidText)) return null;
  const parentPid = Number(pidText);
  if (!Number.isSafeInteger(parentPid) || parentPid <= 1) return null;
  if (process.ppid !== parentPid) return null;
  return { socketPath, token, parentPid };
}

function validatePrivateDirectory(socketPath: string): boolean {
  const dir = path.dirname(socketPath);
  try {
    const st = fs.lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) return false;
    if ((st.mode & 0o777) !== 0o700) return false;
    return true;
  } catch {
    return false;
  }
}

function isEligibleSession(ctx: ExtensionContext): boolean {
  if (!ctx) return false;
  if (ctx.mode !== "tui" || ctx.hasUI !== true) return false;
  const sm: any = ctx.sessionManager;
  if (!sm || typeof sm.getSessionId !== "function" || typeof sm.getBranch !== "function") return false;
  try {
    const sessionId = sm.getSessionId();
    if (typeof sessionId !== "string" || sessionId.length === 0) return false;
    if (typeof sm.getSessionFile === "function") {
      const file = sm.getSessionFile();
      if (typeof file !== "string" || file.length === 0) return false;
    }
  } catch {
    return false;
  }
  return true;
}

function ctxMatchesSession(b: Binding, ctx: ExtensionContext | undefined | null): boolean {
  if (!b || !ctx) return false;
  try {
    const sm: any = ctx.sessionManager;
    if (!sm || typeof sm.getSessionId !== "function") return false;
    return sm.getSessionId() === b.sessionId;
  } catch {
    return false;
  }
}

function matchesBindingEvent(b: Binding | null, ctx: ExtensionContext | undefined): Binding | null {
  if (!b || !b.active) return null;
  if (!ctx || ctx.mode !== "tui" || ctx.hasUI !== true) return null;
  if (!ctxMatchesSession(b, ctx)) return null;
  return b;
}

function modelString(model: any): string {
  if (!model || typeof model !== "object") return "unknown";
  const provider = typeof model.provider === "string" ? model.provider : "";
  const id = typeof model.id === "string" ? model.id : "";
  if (provider && id) return provider + "/" + id;
  if (id) return id;
  if (provider) return provider;
  return "unknown";
}

function extractMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (block && typeof block === "object" && (block as any).type === "text" && typeof (block as any).text === "string") {
      parts.push((block as any).text);
    }
  }
  return parts.join("\n");
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    let candidate = text.slice(0, mid);
    const last = candidate.charCodeAt(candidate.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) candidate = candidate.slice(0, -1);
    if (Buffer.byteLength(candidate, "utf8") <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  let out = text.slice(0, lo);
  if (out.length > 0) {
    const last = out.charCodeAt(out.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) out = out.slice(0, -1);
  }
  if (Buffer.byteLength(out, "utf8") > maxBytes) {
    while (out.length > 0 && Buffer.byteLength(out, "utf8") > maxBytes) out = out.slice(0, -1);
  }
  return out;
}

function extractSnapshotEntries(branch: any[], requestIds: Map<string, string>): SnapshotEntry[] {
  const entries: SnapshotEntry[] = [];
  const seen = new Set<string>();
  for (const entry of branch) {
    if (!entry || entry.type !== "message" || typeof entry.id !== "string" || !entry.id) continue;
    if (seen.has(entry.id)) continue;
    const msg = entry.message;
    if (!msg || (msg.role !== "user" && msg.role !== "assistant")) continue;
    const text = extractMessageText(msg.content);
    if (text.length === 0) continue;
    seen.add(entry.id);
    const item: SnapshotEntry = { id: entry.id, role: msg.role, text };
    if (msg.role === "user") {
      const requestId = requestIds.get(entry.id);
      if (requestId) item.requestId = requestId;
    }
    entries.push(item);
  }
  return entries;
}

function boundEntries(entries: SnapshotEntry[], budgetBytes: number): SnapshotEntry[] {
  const selected: SnapshotEntry[] = [];
  let used = 0;
  for (let i = entries.length - 1; i >= 0 && selected.length < MAX_SNAPSHOT_ENTRIES; i--) {
    const source = entries[i];
    const base = { ...source, text: "" };
    const baseBytes = Buffer.byteLength(JSON.stringify(base), "utf8") + 1;
    const remaining = budgetBytes - used - baseBytes;
    if (remaining <= 0) break;
    let text = source.text;
    if (Buffer.byteLength(text, "utf8") > MAX_ENTRY_TEXT_BYTES) {
      text = truncateUtf8(text, MAX_ENTRY_TEXT_BYTES);
    }
    if (Buffer.byteLength(text, "utf8") > remaining) {
      text = truncateUtf8(text, remaining);
    }
    if (text.length === 0 && source.text.length > 0) break;
    const item = { ...source, text };
    const itemBytes = Buffer.byteLength(JSON.stringify(item), "utf8") + 1;
    selected.push(item);
    used += itemBytes;
  }
  selected.reverse();
  return selected;
}

function isAppendBranch(previous: string[], next: string[]): boolean {
  if (next.length < previous.length) return false;
  for (let i = 0; i < previous.length; i++) {
    if (previous[i] !== next[i]) return false;
  }
  return true;
}

function pruneSeenRequestIds(b: Binding): void {
  while (b.seenRequestIds.size > MAX_SEEN_REQUEST_IDS) {
    const first = b.seenRequestIds.keys().next();
    if (first.done) break;
    b.seenRequestIds.delete(first.value);
  }
}

function pruneDispatches(b: Binding): void {
  if (b.extensionDispatches.length <= MAX_EXTENSION_DISPATCHES) return;
  b.extensionDispatches.splice(0, b.extensionDispatches.length - MAX_EXTENSION_DISPATCHES);
}

function resolveAttribution(b: Binding, branch: any[]): void {
  const indexById = new Map<string, number>();
  for (let i = 0; i < branch.length; i++) {
    const id = branch[i] && typeof branch[i].id === "string" ? branch[i].id : "";
    if (id) indexById.set(id, i);
  }
  for (let i = 0; i < branch.length; i++) {
    const entry = branch[i];
    if (!entry || entry.type !== "message" || typeof entry.id !== "string" || !entry.id) continue;
    const msg = entry.message;
    if (!msg || msg.role !== "user") continue;
    if (b.entryRequestIds.has(entry.id)) continue;
    const text = extractMessageText(msg.content);
    if (text.length === 0) continue;
    const textHash = hashText(text);
    const candidates: PendingRequest[] = [];
    for (const pending of b.pendingRequests.values()) {
      if (pending.generation !== b.generation) continue;
      if (pending.resolved || pending.ambiguous || pending.competingNative) continue;
      if (pending.textHash !== textHash) continue;
      if (pending.baselineLeafId === "") {
        // Empty session baseline: any entry currently on the branch is new.
        candidates.push(pending);
        continue;
      }
      const baseIdx = indexById.get(pending.baselineLeafId);
      if (baseIdx === undefined || !(i > baseIdx)) continue;
      candidates.push(pending);
    }
    if (candidates.length === 1) {
      const pending = candidates[0];
      pending.resolved = true;
      b.entryRequestIds.set(entry.id, pending.requestId);
      b.pendingRequests.delete(pending.requestId);
    } else if (candidates.length > 1) {
      for (const pending of candidates) pending.ambiguous = true;
    }
  }
}

function refreshState(rt: RuntimeState, b: Binding): SnapshotCore | null {
  if (!b.active || rt.binding !== b) return null;
  const ctx = b.ctx;
  try {
    if (ctx.sessionManager.getSessionId() !== b.sessionId) return null;
  } catch {
    return null;
  }
  let branch: any[];
  try {
    branch = ctx.sessionManager.getBranch();
  } catch {
    return null;
  }
  if (!Array.isArray(branch)) branch = [];
  const branchIds: string[] = [];
  for (const entry of branch) {
    if (entry && typeof entry.id === "string" && entry.id) branchIds.push(entry.id);
  }
  if (b.lastBranchIds !== null && !isAppendBranch(b.lastBranchIds, branchIds)) {
    b.generation = newGeneration();
    b.pendingBranchChanged = true;
    b.entryRequestIds.clear();
    b.pendingRequests.clear();
    b.extensionDispatches.length = 0;
    b.recentNonExtensionInputs.length = 0;
  }
  b.lastBranchIds = branchIds;
  resolveAttribution(b, branch);

  let position = "";
  try {
    const leaf = ctx.sessionManager.getLeafId?.();
    if (typeof leaf === "string") position = leaf;
  } catch {
    position = "";
  }

  const entries = extractSnapshotEntries(branch, b.entryRequestIds);
  const bounded = boundEntries(entries, MAX_SNAPSHOT_ENTRY_BUDGET);
  let model = b.model;
  try {
    const current = (ctx as any).model;
    if (current) model = modelString(current);
  } catch {
    // keep last known model
  }
  b.model = model;

  const runningSubagents = b.runningSubagentIds.size;
  let working = runningSubagents > 0;
  try {
    working = !ctx.isIdle() || runningSubagents > 0;
  } catch {
    // keep the subagent-derived state
  }
  let queued = 0;
  try {
    // ExtensionContext exposes only a boolean pending-message check.
    queued = ctx.hasPendingMessages() ? 1 : 0;
  } catch {
    queued = 0;
  }
  let contextPercent: number | undefined;
  try {
    const usage = ctx.getContextUsage?.();
    if (usage && typeof usage.percent === "number" && Number.isFinite(usage.percent)) {
      contextPercent = usage.percent;
    }
  } catch {
    contextPercent = undefined;
  }

  const core: SnapshotCore = {
    generation: b.generation,
    sessionId: b.sessionId,
    position,
    entries: bounded,
    model,
    working,
    runningSubagents,
    queued,
    needsInput: b.needsInput,
  };
  if (contextPercent !== undefined) core.contextPercent = contextPercent;
  return core;
}


function lstatSafe(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

function probeExistingSocket(socketPath: string): Promise<"live" | "stale" | "missing" | "unknown"> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: Timer | null = null;
    const socket = net.connect({ path: socketPath });
    const finish = (result: "live" | "stale" | "missing" | "unknown") => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      socket.removeAllListeners();
      socket.destroy();
      resolve(result);
    };
    timer = setTimeout(() => finish("unknown"), SOCKET_PROBE_TIMEOUT_MS);
    if (timer && typeof timer.unref === "function") timer.unref();
    socket.once("connect", () => finish("live"));
    socket.once("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") finish("missing");
      else if (err.code === "ECONNREFUSED") finish("stale");
      else finish("unknown");
    });
  });
}

async function ensureSocketAvailable(socketPath: string): Promise<boolean> {
  const st = lstatSafe(socketPath);
  if (!st) return true;
  if (!st.isSocket()) return false;
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) return false;
  const probe = await probeExistingSocket(socketPath);
  if (probe === "live" || probe === "unknown") return false;
  if (probe === "stale") {
    const again = lstatSafe(socketPath);
    if (!again || !again.isSocket() || again.dev !== st.dev || again.ino !== st.ino) return false;
    try {
      fs.unlinkSync(socketPath);
    } catch {
      return false;
    }
    return true;
  }
  return true;
}

function unlinkOwnedSocket(b: Binding): void {
  const identity = b.socketIdentity;
  if (!identity) return;
  const st = lstatSafe(b.launch.socketPath);
  if (!st || !st.isSocket()) return;
  if (st.dev !== identity.dev || st.ino !== identity.ino) return;
  try {
    fs.unlinkSync(b.launch.socketPath);
  } catch {
    // Another cleanup already removed it.
  }
}

function destroyConnections(b: Binding): void {
  for (const state of b.connectionStates.values()) {
    if (state.authTimer) {
      clearTimeout(state.authTimer);
      state.authTimer = null;
    }
  }
  for (const socket of [...b.connections]) {
    try {
      socket.destroy();
    } catch {
      // ignore
    }
  }
  b.connections.clear();
  b.connectionStates.clear();
  b.client = null;
}

function teardownSync(b: Binding): void {
  if (!b.active && !b.server) return;
  b.active = false;
  destroyConnections(b);
  const server = b.server;
  b.server = null;
  if (server) {
    try {
      server.close();
    } catch {
      // ignore
    }
  }
  unlinkOwnedSocket(b);
}

async function teardownBinding(rt: RuntimeState): Promise<void> {
  const b = rt.binding;
  if (!b) return;
  if (rt.binding === b) rt.binding = null;
  b.active = false;
  destroyConnections(b);
  if (b.snapshotScheduled) b.snapshotScheduled = false;
  const server = b.server;
  b.server = null;
  if (server) {
    if (server.listening) {
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          resolve();
        };
        try {
          server.close(() => finish());
        } catch {
          finish();
        }
        const timer = setTimeout(finish, 1000);
        if (timer && typeof timer.unref === "function") timer.unref();
      });
    } else {
      try {
        server.close();
      } catch {
        // ignore
      }
    }
  }
  unlinkOwnedSocket(b);
  if (rt.exitHook) {
    process.removeListener("exit", rt.exitHook);
    rt.exitHook = null;
  }
  b.pendingRequests.clear();
  b.entryRequestIds.clear();
  b.extensionDispatches.length = 0;
  b.runningSubagentIds.clear();
}

function sendFrame(b: Binding, socket: net.Socket | null, obj: unknown): boolean {
  if (!socket || socket.destroyed || !socket.writable) return false;
  let frame: string;
  try {
    frame = JSON.stringify(obj) + "\n";
  } catch {
    return false;
  }
  const bytes = Buffer.byteLength(frame, "utf8");
  if (bytes > MAX_FRAME_BYTES) return false;
  if (socket.writableLength + bytes > MAX_OUTBOUND_BUFFER_BYTES) {
    try {
      socket.destroy();
    } catch {
      // ignore
    }
    return false;
  }
  try {
    socket.write(frame);
    return true;
  } catch {
    try {
      socket.destroy();
    } catch {
      // ignore
    }
    return false;
  }
}

function sendSnapshotCore(b: Binding, socket: net.Socket | null, core: SnapshotCore): void {
  if (!socket || socket.destroyed || b.client !== socket) return;
  const seq = b.seq + 1;
  const snapshot: any = {
    type: "snapshot",
    generation: core.generation,
    sessionId: core.sessionId,
    position: core.position,
    seq,
    entries: core.entries.map((entry) => ({ ...entry })),
    model: core.model,
    working: core.working,
    runningSubagents: core.runningSubagents,
    queued: core.queued,
    needsInput: core.needsInput,
  };
  if (core.contextPercent !== undefined) snapshot.contextPercent = core.contextPercent;
  if (b.pendingBranchChanged) snapshot.branchChanged = true;
  let frame = JSON.stringify(snapshot) + "\n";
  while (Buffer.byteLength(frame, "utf8") > MAX_FRAME_BYTES && snapshot.entries.length > 0) {
    snapshot.entries.shift();
    frame = JSON.stringify(snapshot) + "\n";
  }
  const bytes = Buffer.byteLength(frame, "utf8");
  if (bytes > MAX_FRAME_BYTES) return;
  if (socket.writableLength + bytes > MAX_OUTBOUND_BUFFER_BYTES) {
    try {
      socket.destroy();
    } catch {
      // ignore
    }
    return;
  }
  try {
    socket.write(frame);
  } catch {
    try {
      socket.destroy();
    } catch {
      // ignore
    }
    return;
  }
  b.seq = seq;
  if (b.pendingBranchChanged) b.pendingBranchChanged = false;
}

function publishSnapshot(rt: RuntimeState, b: Binding): void {
  if (!b.active || rt.binding !== b) return;
  const core = refreshState(rt, b);
  if (!core) return;
  if (!b.client || b.client.destroyed) return;
  sendSnapshotCore(b, b.client, core);
}

function respondSnapshot(rt: RuntimeState, b: Binding, state: ConnectionState): void {
  if (!b.active || rt.binding !== b || !state.authenticated || b.client !== state.socket) return;
  const core = refreshState(rt, b);
  if (!core) return;
  sendSnapshotCore(b, state.socket, core);
}

function scheduleSnapshot(rt: RuntimeState, b: Binding): void {
  if (!b.active || rt.binding !== b || b.snapshotScheduled) return;
  b.snapshotScheduled = true;
  queueMicrotask(() => {
    b.snapshotScheduled = false;
    if (b.active && rt.binding === b) publishSnapshot(rt, b);
  });
}

function closeBadFrame(state: ConnectionState): void {
  try {
    state.socket.destroy();
  } catch {
    // ignore
  }
}

function sendRejected(
  b: Binding,
  state: ConnectionState,
  requestId: string,
  generation: string,
  sessionId: string,
  reason: string,
): void {
  if (b.client !== state.socket && state.authenticated) return;
  sendFrame(b, state.socket, {
    type: "rejected",
    requestId: requestId.slice(0, MAX_ID_LENGTH),
    generation: generation.slice(0, MAX_ID_LENGTH),
    sessionId: sessionId.slice(0, MAX_ID_LENGTH),
    reason,
  });
}

function sendForwarded(b: Binding, state: ConnectionState, requestId: string): void {
  if (b.client !== state.socket) return;
  sendFrame(b, state.socket, {
    type: "forwarded",
    requestId,
    generation: b.generation,
    sessionId: b.sessionId,
  });
}

function handleSubmit(rt: RuntimeState, b: Binding, state: ConnectionState, msg: any): void {
  const requestId = typeof msg.requestId === "string" ? msg.requestId : "";
  const generation = typeof msg.generation === "string" ? msg.generation : "";
  const sessionId = typeof msg.sessionId === "string" ? msg.sessionId : "";
  const text = typeof msg.text === "string" ? msg.text : null;
  if (
    !requestId ||
    requestId.length > MAX_ID_LENGTH ||
    !generation ||
    generation.length > MAX_ID_LENGTH ||
    !sessionId ||
    sessionId.length > MAX_ID_LENGTH ||
    text === null
  ) {
    sendRejected(b, state, requestId, generation, sessionId, "invalid_message");
    return;
  }
  if (text.trim().length === 0) {
    sendRejected(b, state, requestId, generation, sessionId, "empty_text");
    return;
  }
  if (!b.active || rt.binding !== b) {
    sendRejected(b, state, requestId, generation, sessionId, "unavailable");
    return;
  }
  // Refresh before accepting so a branch change earlier in this turn invalidates
  // the old generation before handoff.
  const core = refreshState(rt, b);
  if (!core) {
    sendRejected(b, state, requestId, generation, sessionId, "unavailable");
    return;
  }
  if (generation !== b.generation) {
    sendRejected(b, state, requestId, generation, sessionId, "stale_generation");
    return;
  }
  let currentSessionId = "";
  try {
    currentSessionId = b.ctx.sessionManager.getSessionId();
  } catch {
    currentSessionId = "";
  }
  if (sessionId !== b.sessionId || currentSessionId !== b.sessionId) {
    sendRejected(b, state, requestId, generation, sessionId, "stale_session");
    return;
  }
  if (b.needsInput) {
    sendRejected(b, state, requestId, generation, sessionId, "needs_input");
    return;
  }
  const seen = b.seenRequestIds.has(requestId);
  if (seen) {
    sendRejected(b, state, requestId, generation, sessionId, "duplicate_request_id");
    return;
  }
  if (b.pendingRequests.size >= MAX_PENDING_REQUESTS) {
    sendRejected(b, state, requestId, generation, sessionId, "too_many_pending");
    return;
  }

  b.seenRequestIds.set(requestId, true);
  pruneSeenRequestIds(b);

  const textHash = hashText(text);
  let baselineLeafId = "";
  try {
    const leaf = b.ctx.sessionManager.getLeafId?.();
    if (typeof leaf === "string") baselineLeafId = leaf;
  } catch {
    baselineLeafId = "";
  }
  const now = Date.now();
  let recentCompeting = false;
  for (let i = b.recentNonExtensionInputs.length - 1; i >= 0; i--) {
    const recent = b.recentNonExtensionInputs[i];
    if (now - recent.at > 5000) {
      b.recentNonExtensionInputs.splice(0, i + 1);
      break;
    }
    if (recent.textHash === textHash) recentCompeting = true;
  }
  const pending: PendingRequest = {
    requestId,
    generation: b.generation,
    textHash,
    baselineLeafId,
    resolved: false,
    ambiguous: false,
    competingNative: recentCompeting,
  };
  b.pendingRequests.set(requestId, pending);
  b.extensionDispatches.push({ requestId, textHash, at: now });
  pruneDispatches(b);

  try {
    const result: any = rt.pi.sendUserMessage(text, { deliverAs: "followUp" });
    if (result && typeof result.catch === "function") {
      result.catch(() => {
        if (rt.binding === b && b.pendingRequests.get(requestId) === pending) pending.ambiguous = true;
      });
    }
  } catch {
    b.pendingRequests.delete(requestId);
    b.extensionDispatches = b.extensionDispatches.filter((d) => d.requestId !== requestId);
    sendRejected(b, state, requestId, generation, sessionId, "send_failed");
    return;
  }
  sendForwarded(b, state, requestId);
  scheduleSnapshot(rt, b);
}

function recordInput(rt: RuntimeState, b: Binding, event: any): void {
  const text = typeof event?.text === "string" ? event.text : "";
  if (text.length === 0) return;
  const textHash = hashText(text);
  let ownDispatch = false;
  if (event?.source === "extension") {
    const idx = b.extensionDispatches.findIndex(
      (d) => d.textHash === textHash && (b.pendingRequests.has(d.requestId) || b.seenRequestIds.has(d.requestId)),
    );
    if (idx !== -1) {
      b.extensionDispatches.splice(idx, 1);
      ownDispatch = true;
    }
  }
  if (!ownDispatch) {
    const now = Date.now();
    b.recentNonExtensionInputs.push({ textHash, at: now });
    if (b.recentNonExtensionInputs.length > 32) {
      b.recentNonExtensionInputs.splice(0, b.recentNonExtensionInputs.length - 32);
    }
    for (const pending of b.pendingRequests.values()) {
      if (!pending.resolved && !pending.ambiguous && pending.generation === b.generation && pending.textHash === textHash) {
        pending.competingNative = true;
      }
    }
  }
  scheduleSnapshot(rt, b);
}

function handleMessage(rt: RuntimeState, b: Binding, state: ConnectionState, msg: any): void {
  if (!state.authenticated) {
    if (msg.type !== "hello" || typeof msg.token !== "string") {
      closeBadFrame(state);
      return;
    }
    if (!tokensMatch(b.launch.token, msg.token)) {
      closeBadFrame(state);
      return;
    }
    if (b.client && b.client !== state.socket && !b.client.destroyed) {
      closeBadFrame(state);
      return;
    }
    state.authenticated = true;
    if (state.authTimer) {
      clearTimeout(state.authTimer);
      state.authTimer = null;
    }
    for (const otherSocket of [...b.connections]) {
      if (otherSocket === state.socket) continue;
      const other = b.connectionStates.get(otherSocket);
      if (other && !other.authenticated) closeBadFrame(other);
    }
    b.client = state.socket;
    respondSnapshot(rt, b, state);
    return;
  }
  if (msg.type === "hello") {
    if (typeof msg.token !== "string" || !tokensMatch(b.launch.token, msg.token)) {
      closeBadFrame(state);
      return;
    }
    respondSnapshot(rt, b, state);
    return;
  }
  if (msg.type === "sync") {
    respondSnapshot(rt, b, state);
    return;
  }
  if (msg.type === "submit") {
    handleSubmit(rt, b, state, msg);
    return;
  }
  closeBadFrame(state);
}

function onSocketData(rt: RuntimeState, b: Binding, state: ConnectionState, chunk: Buffer): void {
  if (!b.active || b.connectionStates.get(state.socket) !== state) {
    closeBadFrame(state);
    return;
  }
  state.buffer = Buffer.concat([state.buffer, chunk]);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  while (true) {
    const newline = state.buffer.indexOf(0x0a);
    if (newline === -1) {
      if (state.buffer.length > MAX_FRAME_BYTES) closeBadFrame(state);
      return;
    }
    if (newline > MAX_FRAME_BYTES) {
      closeBadFrame(state);
      return;
    }
    let lineBuf = state.buffer.subarray(0, newline);
    state.buffer = state.buffer.subarray(newline + 1);
    if (lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0d) {
      lineBuf = lineBuf.subarray(0, lineBuf.length - 1);
    }
    if (lineBuf.length === 0) continue;
    let textLine: string;
    try {
      textLine = decoder.decode(lineBuf);
    } catch {
      closeBadFrame(state);
      return;
    }
    let msg: any;
    try {
      msg = JSON.parse(textLine);
    } catch {
      closeBadFrame(state);
      return;
    }
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
      closeBadFrame(state);
      return;
    }
    handleMessage(rt, b, state, msg);
    if (!b.active || state.socket.destroyed) return;
  }
}

function closeConnection(b: Binding, state: ConnectionState): void {
  if (state.authTimer) {
    clearTimeout(state.authTimer);
    state.authTimer = null;
  }
  b.connections.delete(state.socket);
  b.connectionStates.delete(state.socket);
  if (b.client === state.socket) b.client = null;
}

function acceptConnection(rt: RuntimeState, b: Binding, socket: net.Socket): void {
  socket.on("error", () => {});
  if (!b.active || rt.binding !== b) {
    socket.destroy();
    return;
  }
  if (b.client && !b.client.destroyed) {
    socket.destroy();
    return;
  }
  if (b.connections.size >= MAX_PREAUTH_CONNECTIONS + 1) {
    socket.destroy();
    return;
  }
  const state: ConnectionState = {
    socket,
    buffer: Buffer.alloc(0),
    authenticated: false,
    authTimer: null,
  };
  b.connections.add(socket);
  b.connectionStates.set(socket, state);
  state.authTimer = setTimeout(() => {
    if (!state.authenticated) closeBadFrame(state);
  }, AUTH_TIMEOUT_MS);
  if (state.authTimer && typeof state.authTimer.unref === "function") state.authTimer.unref();
  socket.on("data", (chunk: Buffer) => onSocketData(rt, b, state, chunk));
  socket.on("end", () => {
    try {
      socket.destroy();
    } catch {
      // ignore
    }
  });
  socket.on("close", () => closeConnection(b, state));
}

async function startServer(rt: RuntimeState, b: Binding): Promise<void> {
  const available = await ensureSocketAvailable(b.launch.socketPath);
  if (!available) throw new Error("socket endpoint already exists or is live");
  const server = net.createServer((socket) => acceptConnection(rt, b, socket));
  b.server = server;
  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onListening = () => {
      cleanup();
      resolve();
    };
    const cleanup = () => {
      server.removeListener("error", onError);
      server.removeListener("listening", onListening);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen({ path: b.launch.socketPath });
  });
  server.on("error", () => {});
  const st = fs.lstatSync(b.launch.socketPath);
  if (!st.isSocket()) throw new Error("listener did not create a socket");
  b.socketIdentity = { dev: st.dev, ino: st.ino };
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new Error("socket is not owned by this user");
  fs.chmodSync(b.launch.socketPath, 0o600);
  const after = fs.lstatSync(b.launch.socketPath);
  if (!after.isSocket() || (after.mode & 0o777) !== 0o600) throw new Error("socket permissions are not 0600");
  if (typeof server.unref === "function") server.unref();
}

function makeBinding(launch: LaunchConfig, ctx: ExtensionContext): Binding {
  const sessionId = ctx.sessionManager.getSessionId();
  let model = "unknown";
  try {
    model = modelString((ctx as any).model);
  } catch {
    model = "unknown";
  }
  return {
    active: true,
    launch,
    ctx,
    sessionId,
    generation: newGeneration(),
    seq: 0,
    model,
    runningSubagentIds: new Set(),
    needsInput: false,
    lastBranchIds: null,
    pendingBranchChanged: false,
    server: null,
    socketIdentity: null,
    connections: new Set(),
    connectionStates: new Map(),
    client: null,
    pendingRequests: new Map(),
    entryRequestIds: new Map(),
    seenRequestIds: new Map(),
    extensionDispatches: [],
    recentNonExtensionInputs: [],
    snapshotScheduled: false,
  };
}

export default function (pi: ExtensionAPI) {
  const rt: RuntimeState = { pi, binding: null, exitHook: null };

  function subagentId(event: unknown): string | null {
    if (!event || typeof event !== "object") return null;
    const id = (event as { id?: unknown }).id;
    return typeof id === "string" && id.length > 0 ? id : null;
  }

  pi.events.on("subagents:started", (event: unknown) => {
    const b = rt.binding;
    if (!b || !b.active) return;
    const id = subagentId(event);
    if (!id) return;
    b.runningSubagentIds.add(id);
    scheduleSnapshot(rt, b);
  });

  function subagentFinished(event: unknown) {
    const b = rt.binding;
    if (!b || !b.active) return;
    const id = subagentId(event);
    if (!id || !b.runningSubagentIds.delete(id)) return;
    scheduleSnapshot(rt, b);
  }

  pi.events.on("subagents:completed", subagentFinished);
  pi.events.on("subagents:failed", subagentFinished);

  pi.on("session_start", async (_event, ctx) => {
    if (!isEligibleSession(ctx)) return;
    const launch = parseLaunchEnv();
    if (!launch) return;
    if (!validatePrivateDirectory(launch.socketPath)) return;
    await teardownBinding(rt);
    const b = makeBinding(launch, ctx);
    rt.binding = b;
    rt.exitHook = () => {
      teardownSync(b);
      if (rt.binding === b) rt.binding = null;
    };
    process.on("exit", rt.exitHook);
    try {
      await startServer(rt, b);
      refreshState(rt, b);
    } catch (err) {
      const message = errorMessage(err);
      await teardownBinding(rt);
      try {
        if (ctx.hasUI) ctx.ui.notify("pi-nvim: " + message, "error");
      } catch {
        // notification is best effort
      }
    }
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    const b = rt.binding;
    if (!b || !b.active) return;
    if (ctx && ctx.sessionManager) {
      if (!ctxMatchesSession(b, ctx)) return;
    }
    await teardownBinding(rt);
  });

  const activeFor = (ctx: ExtensionContext | undefined): Binding | null => matchesBindingEvent(rt.binding, ctx);

  pi.on("agent_start", (_event, ctx) => {
    const b = activeFor(ctx);
    if (b) publishSnapshot(rt, b);
  });

  pi.on("agent_end", (_event, ctx) => {
    const b = activeFor(ctx);
    if (b) publishSnapshot(rt, b);
  });

  pi.on("agent_settled", (_event, ctx) => {
    const b = activeFor(ctx);
    if (b) publishSnapshot(rt, b);
  });

  pi.on("turn_start", (_event, ctx) => {
    const b = activeFor(ctx);
    if (b) publishSnapshot(rt, b);
  });

  pi.on("message_end", (event, ctx) => {
    const b = activeFor(ctx);
    if (!b) return;
    const role = (event as any)?.message?.role;
    if (role === "user" || role === "assistant") publishSnapshot(rt, b);
  });

  pi.on("session_tree", (_event, ctx) => {
    const b = activeFor(ctx);
    if (b) publishSnapshot(rt, b);
  });

  pi.on("session_compact", (_event, ctx) => {
    const b = activeFor(ctx);
    if (b) publishSnapshot(rt, b);
  });

  pi.on("model_select", (event, ctx) => {
    const b = activeFor(ctx);
    if (!b) return;
    const model = (event as any)?.model;
    if (model) b.model = modelString(model);
    publishSnapshot(rt, b);
  });

  pi.on("ui_prompt_start", (_event, ctx) => {
    const b = activeFor(ctx);
    if (!b) return;
    b.needsInput = true;
    publishSnapshot(rt, b);
  });

  pi.on("ui_prompt_end", (_event, ctx) => {
    const b = activeFor(ctx);
    if (!b) return;
    b.needsInput = false;
    publishSnapshot(rt, b);
  });

  pi.on("input", (event, ctx) => {
    const b = activeFor(ctx);
    if (!b) return;
    recordInput(rt, b, event);
  });
}
