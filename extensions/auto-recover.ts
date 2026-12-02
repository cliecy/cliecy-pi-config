import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const ENTRY = "auto-recover-state-v1";
const HELP = [
  "/recover — show auto-recover status",
  "/recover on — auto-continue after an accidental abort (default)",
  "/recover off — disable the fallback",
].join("\n");

interface State {
  enabled: boolean;
}

/**
 * Fallback for spurious "Operation aborted" runs.
 *
 * When a run settles with outcome "aborted" (e.g. a lone ESC byte misdetected
 * from a split escape sequence, or an Esc pressed reflexively), this extension
 * asks the agent to continue from where it stopped instead of letting the task
 * die. Consecutive auto-continues are capped so an intentional abort loop
 * cannot spin forever; use /recover off to disable entirely.
 */
const RECOVER_PROMPT =
  "The previous run was interrupted (Operation aborted). Continue the interrupted task from where it left off; do not redo steps that already completed. If you were mid-way through a multi-step operation, pick up at the next unfinished step. If you are waiting on required user input, call goal_check with status blocked or stop and ask.";

export default function autoRecoverExtension(pi: ExtensionAPI) {
  let enabled = true;
  let consecutive = 0;
  let recoveredInBeforeSettle = false;
  let skipCurrentAbort = false;
  pi.events.on("auto-recover:skip-current-abort", () => { skipCurrentAbort = true; });
  const limit = 3;

  const restore = (_event: unknown, ctx: ExtensionContext) => {
    enabled = true;
    skipCurrentAbort = false;
    consecutive = 0;
    recoveredInBeforeSettle = false;
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type === "custom" && entry.customType === ENTRY) {
        enabled = (entry.data as State).enabled;
      }
    }
  };
  pi.on("session_start", restore);
  pi.on("session_tree", restore);
  pi.on("agent_start", () => {
    recoveredInBeforeSettle = false;
  });

  const describe = () =>
    `auto-recover: ${enabled ? "on" : "off"}, consecutive auto-continues ${consecutive}/${limit}`;

  pi.registerCommand("recover", {
    description: "Auto-continue after an aborted run; /recover on|off",
    handler: async (args, ctx) => {
      const value = args.trim();
      if (!value || value === "status" || value === "help") {
        ctx.ui.notify(value === "help" ? HELP : describe(), "info");
        return;
      }
      if (value === "on" || value === "off") {
        enabled = value === "on";
        if (enabled) consecutive = 0;
        pi.appendEntry(ENTRY, { enabled } satisfies State);
        ctx.ui.notify(describe(), "info");
        return;
      }
      ctx.ui.notify(HELP, "warning");
    },
  });

  pi.on("agent_before_settle", (event, ctx) => {
    if (!enabled || skipCurrentAbort) return;
    if (event.outcome === "completed") {
      consecutive = 0;
      return;
    }
    if (event.outcome !== "aborted") return;
    if (event.continue) return;
    if (consecutive >= limit) {
      ctx.ui.notify(
        `auto-recover: 已连续自动续跑 ${limit} 次，本次不再续。需要继续请手动说 "continue"。`,
        "warning",
      );
      return;
    }
    consecutive++;
    recoveredInBeforeSettle = true;
    ctx.ui.notify(`auto-recover: run 中止，自动续跑 (${consecutive}/${limit})…`, "info");
    return {
      continue: true,
      entries: [
        {
          type: "custom_message",
          customType: "auto-recover",
          content: RECOVER_PROMPT,
          display: false,
        },
      ],
    };
  });

  // Aborted runs initiated by user/signal skip agent_before_settle and settle with event.aborted = true.
  pi.on("agent_settled", (event, ctx) => {
    const skipped = skipCurrentAbort;
    skipCurrentAbort = false;
    if (!event.aborted || skipped) {
      consecutive = 0;
      recoveredInBeforeSettle = false;
      return;
    }
    if (recoveredInBeforeSettle) {
      recoveredInBeforeSettle = false;
      return;
    }
    if (!enabled) return;
    if (consecutive >= limit) {
      ctx.ui.notify(
        `auto-recover: 已连续自动续跑 ${limit} 次，本次不再续。需要继续请手动说 "continue"，或用 /recover off 关闭自动续跑。`,
        "warning",
      );
      return;
    }
    consecutive++;
    ctx.ui.notify(`auto-recover: run 中止，自动续跑 (${consecutive}/${limit})…（/recover off 可关闭）`, "info");
    pi.sendMessage(
      {
        customType: "auto-recover",
        content: RECOVER_PROMPT,
        display: false,
      },
      { triggerTurn: true },
    );
  });
}
