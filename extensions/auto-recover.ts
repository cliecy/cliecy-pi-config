import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const ENTRY = "auto-recover-state-v1";
const HELP = [
  "/recover — 查看自动续跑状态",
  "/recover on — 开启异常中止自动续跑（全局持久化，适合长时间挂机）",
  "/recover off — 关闭自动续跑（默认关闭，避免劫持手动 Esc/Ctrl-C 中断）",
].join("\n");

interface State {
  enabled: boolean;
}

const configFile = () =>
  path.join(process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent"), "auto-recover.json");

function loadDiskEnabled(): boolean {
  try {
    const raw = JSON.parse(readFileSync(configFile(), "utf8"));
    return typeof raw?.enabled === "boolean" ? raw.enabled : false;
  } catch {
    return false;
  }
}

function saveDiskEnabled(enabled: boolean): void {
  try {
    const file = configFile();
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify({ enabled }, null, 2)}\n`, "utf8");
  } catch {
    // 写盘失败不影响本会话内存状态
  }
}

const RECOVER_PROMPT =
  "The previous run was interrupted (Operation aborted). Continue the interrupted task from where it left off without repeating completed steps. If you need user input or confirmation, stop and ask the user directly.";

export default function autoRecoverExtension(pi: ExtensionAPI) {
  let enabled = loadDiskEnabled();
  let consecutive = 0;
  let handledInBeforeSettle = false;
  let skipCurrentAbort = false;
  pi.events.on("auto-recover:skip-current-abort", () => { skipCurrentAbort = true; });
  const limit = 3;

  const render = (ctx: ExtensionContext) => {
    if (ctx.hasUI) ctx.ui.setStatus("auto-recover", enabled ? "recover: 开" : undefined);
  };

  const restore = (_event: unknown, ctx: ExtensionContext) => {
    enabled = loadDiskEnabled();
    skipCurrentAbort = false;
    consecutive = 0;
    handledInBeforeSettle = false;
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type === "custom" && entry.customType === ENTRY) {
        enabled = (entry.data as State).enabled;
      }
    }
    render(ctx);
  };
  pi.on("session_start", restore);
  pi.on("session_tree", restore);
  pi.on("agent_start", () => {
    handledInBeforeSettle = false;
  });

  const describe = () =>
    `auto-recover: ${enabled ? "on" : "off"}, consecutive auto-continues ${consecutive}/${limit}`;

  pi.registerCommand("recover", {
    description: "异常中止自动续跑（默认关闭）；/recover on|off",
    handler: async (args, ctx) => {
      const value = args.trim().toLowerCase();
      if (!value || value === "status" || value === "help") {
        ctx.ui.notify(value === "help" ? HELP : describe(), "info");
        return;
      }
      if (value === "on" || value === "off") {
        enabled = value === "on";
        if (enabled) consecutive = 0;
        saveDiskEnabled(enabled);
        pi.appendEntry(ENTRY, { enabled } satisfies State);
        render(ctx);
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
      handledInBeforeSettle = true;
      ctx.ui.notify(
        `auto-recover: 已连续自动续跑 ${limit} 次，本次不再续。需要继续请手动说 "continue"，或用 /recover off 关闭。`,
        "warning",
      );
      return;
    }
    consecutive++;
    handledInBeforeSettle = true;
    ctx.ui.notify(`auto-recover: run 中止，自动续跑 (${consecutive}/${limit})…`, "info");
    return {
      continue: true,
      entries: [
        ...((event as any).entries ?? []),
        {
          type: "custom_message",
          customType: "auto-recover",
          content: RECOVER_PROMPT,
          display: false,
        },
      ],
    };
  });

  pi.on("agent_settled", (event, ctx) => {
    const skipped = skipCurrentAbort;
    skipCurrentAbort = false;
    if (!event.aborted || skipped) {
      consecutive = 0;
      handledInBeforeSettle = false;
      return;
    }
    if (handledInBeforeSettle) {
      handledInBeforeSettle = false;
      return;
    }
    if (!enabled) return;
    if (consecutive >= limit) {
      ctx.ui.notify(
        `auto-recover: 已连续自动续跑 ${limit} 次，本次不再续。需要继续请手动说 "continue"，或用 /recover off 关闭。`,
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
