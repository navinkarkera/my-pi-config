import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const MIND_GUARD_ENV = "PI_MIND_GUARD";

const TOPIC_URL_RE = /^https:\/\/ntfy\.sh\/[A-Za-z0-9_-]{1,64}$/;
const NOTIFICATION_TITLE = "🧠 Mind Idle";
const NOTIFICATION_BODY = "Mind done — waiting for user";
const NOTIFICATION_COOLDOWN_MS = 10_000;

function guardEnabled(): boolean {
  const raw = (process.env[MIND_GUARD_ENV] ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true";
}

function readTopicUrl(): string | null {
  try {
    const envFile = join(homedir(), ".config", "pi-ntfy-notify.env");
    const text = readFileSync(envFile, "utf8");
    const line = text.split(/\r?\n/).find((item) => item.startsWith("NTFY_TOPIC_URL="));
    if (!line) return null;
    const url = line.slice("NTFY_TOPIC_URL=".length);
    return TOPIC_URL_RE.test(url) ? url : null;
  } catch {
    return null;
  }
}

function subagentId(event: unknown): string | null {
  if (!event || typeof event !== "object") return null;
  const id = (event as { id?: unknown }).id;
  return typeof id === "string" && id.length > 0 ? id : null;
}

type SettleOutcome = "completed" | "aborted" | "error";

export default function mindIdleNotify(pi: ExtensionAPI): void {
  let capture: { outcome: SettleOutcome | null } | null = null;
  const runningSubagents = new Set<string>();
  let lastNotificationAt = -Infinity;

  async function notify(): Promise<void> {
    const now = Date.now();
    if (now - lastNotificationAt < NOTIFICATION_COOLDOWN_MS) return;
    lastNotificationAt = now;

    // Sound is best effort; a missing audio server or binary must not interrupt Pi.
    try {
      await pi.exec("canberra-gtk-play", ["--id=complete"], { timeout: 5000 });
    } catch {
      // Swallow playback failures.
    }

    const topicUrl = readTopicUrl();
    if (!topicUrl) return;
    // Desktop delivery lives in the host's pi-ntfy-notify.service subscriber.
    try {
      await pi.exec("curl", [
        "-X", "POST",
        "-d", NOTIFICATION_BODY,
        "-H", `Title: ${NOTIFICATION_TITLE}`,
        "--connect-timeout", "5",
        "--max-time", "10",
        topicUrl,
      ]);
    } catch {
      // Never log the URL or interrupt Pi on delivery failure.
    }
  }

  pi.events.on("subagents:started", (event: unknown) => {
    if (!guardEnabled()) return;
    const id = subagentId(event);
    if (id) runningSubagents.add(id);
  });

  function subagentFinished(event: unknown): void {
    if (!guardEnabled()) return;
    const id = subagentId(event);
    if (id) runningSubagents.delete(id);
  }

  pi.events.on("subagents:completed", subagentFinished);
  pi.events.on("subagents:failed", subagentFinished);

  pi.on("session_start", async () => {
    capture = null;
    runningSubagents.clear();
  });

  pi.on("session_shutdown", async () => {
    capture = null;
    runningSubagents.clear();
  });

  pi.on("agent_end", async () => {
    if (!guardEnabled()) return;
    capture = { outcome: null };
  });

  pi.on("agent_before_settle", async (event) => {
    if (!guardEnabled() || !capture) return;
    capture.outcome = event.outcome;
  });

  pi.on("agent_settled", async (event, ctx) => {
    if (!guardEnabled()) return;
    const current = capture;
    capture = null;
    if (!current || event.aborted || current.outcome !== "completed") return;
    if (!ctx.isIdle() || ctx.hasPendingMessages() || runningSubagents.size > 0) return;
    await notify();
  });
}
