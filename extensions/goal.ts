import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

interface Goal {
  text: string;
  status: "active" | "paused" | "blocked" | "done";
  note: string;
  continuations: number;
  waitForJob?: string;
  limit: number | null;
}

const ENTRY = "goal-state-v1";
const HELP = [
  "/goal <objective> — set a goal and start working",
  "/goal set <objective> — explicitly set a goal (including reserved words)",
  "/goal status — show the goal",
  "/goal pause — pause automatic continuation",
  "/goal resume — resume with a fresh continuation budget",
  "/goal done — mark complete manually",
  "/goal clear — remove the goal",
  "/goal forever [objective] — run without a continuation limit (reuse current goal if omitted)",
  "/goal limit <1-100|forever> — set the continuation limit (default: 5)",
].join("\n");

export default function goalExtension(pi: ExtensionAPI) {
  let goal: Goal | null = null;
  let sessionCtx: ExtensionContext;
  const FOREVER_SOFT_CAP = 30;
  function unclaimJob(ctx: ExtensionContext, id?: string) {
    if (!id) return;
    pi.events.emit('jobs:unclaim', { session: ctx.sessionManager.getSessionId(), id });
  }
  function lookup(ctx: ExtensionContext, id: string) {
    const request = { session: ctx.sessionManager.getSessionId(), id, claim: true, job: undefined as {status: string; code?: number | null} | undefined };
    pi.events.emit('jobs:lookup', request);
    return request.job;
  }
  pi.events.on('jobs:completed', (result: {session: string; id: string; deliver: boolean}) => {
    if (result.session !== sessionCtx?.sessionManager.getSessionId() || goal?.waitForJob !== result.id) return;
    result.deliver = goal.status === 'active';
    delete goal.waitForJob;
    save(sessionCtx);
  });

  const describe = () => goal
    ? `Goal: ${goal.text}\nStatus: ${goal.status}${goal.waitForJob ? `\nWaiting for job ${goal.waitForJob}` : ''}\nAutomatic continuations: ${goal.continuations}/${goal.limit ?? "forever"}${goal.note ? `\nNote: ${goal.note}` : ""}`
    : "No goal set. Use /goal <objective>.";

  const display = (ctx: ExtensionContext) => {
    if (ctx.hasUI) {
      ctx.ui.setStatus("goal", goal
        ? `Goal [${goal.status}] ${goal.text.replace(/\s+/g, " ").slice(0, 70)}`
        : undefined);
    }
  };

  const save = (ctx: ExtensionContext) => {
    pi.appendEntry(ENTRY, { goal: goal ? { ...goal } : null });
    display(ctx);
  };

  const restore = (_event: unknown, ctx: ExtensionContext) => {
    sessionCtx = ctx;
    goal = null;
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type === "custom" && entry.customType === ENTRY) {
        const data = entry.data as { goal: Goal | null };
        goal = data.goal ? { ...data.goal } : null;
      }
    }
    display(ctx);
  };
  pi.on("session_start", restore);
  pi.on("session_tree", restore);

  const start = () => pi.sendUserMessage(
    `Work toward the active goal: ${goal!.text}\nVerify the result. ${goal!.limit === null ? "This is an ongoing goal in forever mode: report verified progress with goal_check(status=progress), use bounded waits when idle, and keep working until the user pauses or ends the goal. Do not mark a completed cycle as goal completion." : "Use goal_check to report completion with evidence."} Report a blocker when you need required user input.`,
    { deliverAs: "followUp" },
  );

  pi.registerCommand("goal", {
    description: "Set and pursue a persistent goal; /goal help for controls",
    handler: async (args, ctx) => {
      const input = args.trim();
      const [command, ...rest] = input.split(/\s+/);
      const value = rest.join(" ");
      if (!input || command === "status" || command === "help") {
        ctx.ui.notify(command === "help" ? HELP : describe(), "info");
        return;
      }
      if (command === "clear") {
        unclaimJob(ctx, goal?.waitForJob);
        goal = null;
        save(ctx);
        ctx.ui.notify("Goal cleared.", "info");
        return;
      }
      if (command === "forever") {
        if (!value && !goal) {
          ctx.ui.notify("Usage: /goal forever <objective>", "warning");
          return;
        }
        if (!ctx.isIdle()) {
          ctx.ui.notify("请等当前运行结束后再切换目标，或先中止当前运行。", "warning");
          return;
        }
        unclaimJob(ctx, goal?.waitForJob);
        goal = {
          text: value || goal!.text, status: "active", note: "",
          continuations: 0, limit: null,
        };
        save(ctx);
        ctx.ui.notify(describe(), "info");
        start();
        return;
      }
      if (["pause", "resume", "done", "limit"].includes(command)) {
        if (!goal) {
          ctx.ui.notify("Set a goal first with /goal <objective>.", "warning");
          return;
        }
        if (command === "resume" && !ctx.isIdle()) {
          ctx.ui.notify("请等当前运行结束后再恢复目标。", "warning");
          return;
        }
        if (command === "limit") {
          const limit = value === "forever" ? null : Number(value);
          if (limit !== null && (!Number.isInteger(limit) || limit < 1 || limit > 100)) {
            ctx.ui.notify("Usage: /goal limit <1-100|forever>", "warning");
            return;
          }
          goal.limit = limit;
        } else {
          goal.status = command === "resume" ? "active" : command === "done" ? "done" : "paused";
          if (command !== 'resume') {
            unclaimJob(ctx, goal.waitForJob);
            delete goal.waitForJob;
          }
          goal.note = command === "resume" ? "" : `Marked ${goal.status} by user.`;
          if (command === "resume") goal.continuations = 0;
        }
        save(ctx);
        ctx.ui.notify(describe(), "info");
        if (command === "resume") start();
        return;
      }
      const text = command === "set" ? input.slice(3).trim() : input;
      if (!text) {
        ctx.ui.notify("Usage: /goal set <objective>", "warning");
        return;
      }
      if (!ctx.isIdle()) {
        ctx.ui.notify("请等当前运行结束后再设置新目标。", "warning");
        return;
      }
      unclaimJob(ctx, goal?.waitForJob);
      goal = { text, status: "active", note: "", continuations: 0, limit: 5 };
      save(ctx);
      start();
    },
  });

  pi.on("before_agent_start", () => {
    if (!goal || goal.status !== "active") return;
    return {
      message: {
        customType: "goal-context",
        content: `${describe()}\n${goal.limit === null ? "This is an ongoing goal in forever mode. Report verified progress with goal_check(status=progress); completing one cycle does not complete the goal. When idle, wait for new activity with a bounded wait rather than posting repetitive messages. Only the user can mark this goal done with /goal done. " : ""}Pursue this goal while following the user's latest instructions. Verify success before calling goal_check with status done and concrete evidence. If user input or permission is required, call goal_check with status blocked and explain what is needed. Do not invent success or repeat unsuccessful actions indefinitely.`,
        display: false,
      },
    };
  });

  pi.registerTool({
    name: "goal_check",
    label: "Goal check",
    description: "Inspect the current goal or report verified completion, progress, or a blocker. Completion is self-reported; include concrete verification evidence. Only the user can set or resume a goal.",
    parameters: Type.Object({
      status: Type.Union([Type.Literal("status"), Type.Literal("progress"), Type.Literal("done"), Type.Literal("blocked")]),
      waitForJob: Type.Optional(Type.String({description: 'For progress: wait for this session-local job until it finishes.'})),
      evidence: Type.Optional(Type.String({ description: "Verification evidence, progress details, or the blocker requiring user input" })),
    }),
    executionMode: "sequential",
    async execute(_id, params, _signal, _onUpdate, ctx) {
      let jobResult;
      if (params.waitForJob !== undefined && params.status !== 'progress') throw Error('waitForJob requires progress');
      if (params.status !== "status") {
        if (!goal || goal.status !== "active") throw new Error("There is no active goal to update.");
        if (!params.evidence?.trim()) throw new Error("Provide evidence or an explanation.");
        if (params.status === "done" && goal.limit === null) {
          throw new Error("This is an ongoing goal in forever mode. Report progress instead; only the user can end it with /goal done or pause it with /goal pause.");
        }
        if (params.waitForJob !== undefined) {
          const previous = goal.waitForJob;
          goal.waitForJob = params.waitForJob;
          jobResult = lookup(ctx, params.waitForJob);
          if (!jobResult) { goal.waitForJob = previous; throw Error('Unknown job in this session'); }
          if (jobResult.status !== 'running') delete goal.waitForJob;
        }
        goal.note = params.evidence.trim();
        if (params.status !== "progress") goal.status = params.status;
        save(ctx);
      }
      return {
        content: [{ type: "text", text: describe() + (jobResult ? `\nJob ${params.waitForJob}: ${JSON.stringify(jobResult)}` : '') }],
        details: { goal: goal ? { ...goal } : null },
      };
    },
  });

  pi.on("agent_before_settle", (event, ctx) => {
    if (!goal || goal.status !== "active") return;
    if (goal.waitForJob) {
      if (lookup(ctx, goal.waitForJob)?.status === 'running') return;
      delete goal.waitForJob;
      save(ctx);
    }
    if (event.continue) return;
    if (event.outcome !== "completed") {
      goal.status = "paused";
      goal.note = `Run ${event.outcome}. Use /goal resume to continue.`;
      save(ctx);
      return;
    }
    if (goal.limit !== null && goal.continuations >= goal.limit) {
      goal.status = "paused";
      goal.note = "Automatic continuation stopped. Use /goal resume to continue.";
      save(ctx);
      ctx.ui.notify(goal.note, "info");
      return;
    }
    if (goal.limit === null && goal.continuations >= FOREVER_SOFT_CAP) {
      goal.status = "paused";
      goal.note = `Forever mode reached safety checkpoint (${FOREVER_SOFT_CAP} continuations). Use /goal resume to continue.`;
      save(ctx);
      ctx.ui.notify(goal.note, "info");
      return;
    }
    goal.continuations++;
    save(ctx);
    return {
      continue: true,
      entries: [
        ...((event as any).entries ?? []),
        {
          type: "custom_message",
          customType: "goal-continue",
          content: `The goal is still active: ${goal.text}\n${goal.limit === null ? "Forever mode: continue with the next useful action, or use a bounded wait when there is no new work. Report verified progress with goal_check(status=progress). Do not complete the goal after one cycle or generate repetitive posts. " : "Continue with the next useful action. If finished, call goal_check with status done and verification evidence. "}If blocked or waiting for required user input, call goal_check with status blocked and explain why.`,
          display: false,
        },
      ],
    };
  });
}
