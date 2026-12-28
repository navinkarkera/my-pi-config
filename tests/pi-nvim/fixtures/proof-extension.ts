import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as fs from "node:fs";

function log(data: Record<string, unknown>) {
  const trace = process.env.PI_PROOF_TRACE;
  if (!trace) return;
  try {
    fs.appendFileSync(trace, JSON.stringify({ t: new Date().toISOString(), pid: process.pid, ...data }) + "\n");
  } catch {
    // best effort
  }
}

export default function (pi: ExtensionAPI) {
  pi.on("session_start", (event, ctx) => {
    log({
      event: "session_start",
      reason: event.reason,
      mode: ctx.mode,
      hasUI: ctx.hasUI,
      sessionId: ctx.sessionManager.getSessionId(),
      sessionFile: ctx.sessionManager.getSessionFile(),
      leafId: ctx.sessionManager.getLeafId(),
      leafEntry: ctx.sessionManager.getLeafEntry?.() ?? null,
      branchCount: ctx.sessionManager.getBranch().length,
      entryCount: ctx.sessionManager.getEntries().length,
      isTTY: process.stdout.isTTY,
      ppid: process.ppid,
    });
  });

  pi.on("session_shutdown", (event) => {
    log({ event: "session_shutdown", reason: event.reason });
  });

  pi.on("ui_prompt_start", (event) => {
    log({ event: "ui_prompt_start", kind: event.kind, title: event.title });
  });

  pi.on("ui_prompt_end", () => {
    log({ event: "ui_prompt_end" });
  });

  pi.registerCommand("proof-dialog", {
    description: "Open the proof interactive confirm dialog",
    handler: async (_args, ctx) => {
      log({ event: "proof_dialog_start", mode: ctx.mode });
      const answer = await ctx.ui.confirm(
        "Proof dialog",
        "Escape closes without submitting",
        { blockedKind: "question" },
      );
      log({ event: "proof_dialog_result", answer });
    },
  });
}
