/**
 * Workmux status tracking extension for pi.
 *
 * Reports agent status to workmux for tmux window status display.
 * See: https://workmux.raine.dev/guide/status-tracking
 */

import { spawn } from "node:child_process";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

type AssistantState = { stopReason?: string; errorMessage?: string };
type PendingPrompt = { text: string; cwd: string };

// `pi.exec` cannot write to stdin, so prompt-carrying reports spawn directly.
// Like `pi.exec`, this resolves with an exit code and never throws.
function execWithPrompt(args: string[], prompt: PendingPrompt): Promise<number> {
  return new Promise((resolve) => {
    try {
      const child = spawn("workmux", args, {
        cwd: prompt.cwd,
        shell: false,
        stdio: ["pipe", "ignore", "ignore"],
      });
      child.on("error", () => resolve(1));
      child.on("close", (code) => resolve(code ?? 1));
      child.stdin.on("error", () => {});
      child.stdin.end(JSON.stringify({ prompt: prompt.text }));
    } catch {
      resolve(1);
    }
  });
}

export default function (pi: ExtensionAPI) {
  let sessionActive = false;
  let parentWorking = false;
  const runningSubagents = new Set<string>();
  let writes = Promise.resolve();
  let pendingPrompt: PendingPrompt | undefined;

  function subagentId(event: unknown): string | null {
    if (!event || typeof event !== "object") return null;
    const id = (event as { id?: unknown }).id;
    return typeof id === "string" && id.length > 0 ? id : null;
  }

  function isBusy() {
    return parentWorking || runningSubagents.size > 0;
  }

  function setStatus(status: string, takePrompt = true) {
    // A pending prompt rides the next `working` report.
    const prompt = takePrompt && status === "working" ? pendingPrompt : undefined;
    if (prompt) pendingPrompt = undefined;
    // Event bus callbacks are not awaited by pi. Serialize external writes so an
    // older command cannot finish after a newer status and overwrite it.
    writes = writes.then(async () => {
      const args = ["set-window-status", status];
      try {
        if (prompt) await execWithPrompt(args, prompt);
        else await pi.exec("workmux", args);
      } catch {
        // Workmux may not be active; status is best-effort.
      }
    });
    return writes;
  }

  function latestAssistantWasAborted(ctx: ExtensionContext) {
    const branch = ctx.sessionManager.getBranch() as Array<{
      type?: string;
      message?: AssistantState & { role?: string };
    }>;
    for (let index = branch.length - 1; index >= 0; index--) {
      const entry = branch[index];
      if (entry?.type !== "message" || entry.message?.role !== "assistant") {
        continue;
      }
      return (
        entry.message.stopReason === "aborted" ||
        (entry.message.stopReason === "error" &&
          /\boperation was aborted\b/i.test(entry.message.errorMessage ?? ""))
      );
    }
    return false;
  }

  async function syncStatus() {
    await setStatus(isBusy() ? "working" : "done", false);
  }

  pi.events.on("subagents:started", (event: unknown) => {
    if (!sessionActive) return;
    const id = subagentId(event);
    if (!id) return;
    runningSubagents.add(id);
    void setStatus("working", false);
  });

  function subagentFinished(event: unknown) {
    if (!sessionActive) return;
    const id = subagentId(event);
    if (!id || !runningSubagents.delete(id)) return;
    void syncStatus();
  }

  pi.events.on("subagents:completed", subagentFinished);
  pi.events.on("subagents:failed", subagentFinished);

  pi.on("session_start", async (_event, ctx) => {
    sessionActive = false;
    await writes;
    pendingPrompt = undefined;
    runningSubagents.clear();
    parentWorking = !ctx.isIdle();
    await pi.exec("workmux", ["register-agent"]).catch(() => {});
    sessionActive = true;
    await writes;
  });

  pi.on("input", async (event, ctx) => {
    if (!sessionActive || event.source === "extension" || !event.text.trim()) return;
    pendingPrompt = { text: event.text, cwd: ctx.cwd };
    // Steering and follow-up messages are handled inside the running agent
    // loop, which starts no new `agent_start`.
    if (parentWorking) await setStatus("working");
  });

  pi.on("agent_start", async () => {
    if (!sessionActive) return;
    parentWorking = true;
    await setStatus("working");
  });

  pi.on("agent_settled", async (_event, ctx) => {
    if (!sessionActive) return;
    const wasAborted = latestAssistantWasAborted(ctx);
    parentWorking = !ctx.isIdle() || wasAborted;
    if (!wasAborted) await syncStatus();
  });

  pi.on("session_shutdown", async () => {
    sessionActive = false;
    runningSubagents.clear();
    await writes;
  });
}
