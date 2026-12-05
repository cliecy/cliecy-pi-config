import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { parsePlan, type TodoItem } from "./utils.ts";

type Mode = "idle" | "planning" | "running" | "paused" | "done";
interface Plan {
	mode: Mode;
	id: string;
	source: string;
	todos: TodoItem[];
	reason?: string;
	toolsBeforePlanMode?: string[];
}
interface LegacyPlan {
	enabled: boolean;
	todos?: TodoItem[];
	executing?: boolean;
	toolsBeforePlanMode?: string[];
}
const fresh = (): Plan => ({ mode: "idle", id: "", source: "", todos: [] });
const HELP = "/plan · 切换规划模式\n/plan run [文件] · 执行文件，默认 plan.md\n/plan execute · 执行会话草稿\n/plan status 或 /todos · 查看步骤和依据\n/plan pause · 暂停执行\n/plan resume · 从当前步骤继续\n/plan clear · 清除当前计划";
const READ_ONLY = new Set(["read", "ls", "find", "grep", "questionnaire", "job_status", "job_log", "web_search", "web_fetch", "advisor"]);
const REPORT = "plan_step";
const MAX_INJECTED_DOC_CHARS = 16_000;

export default function planModeExtension(pi: ExtensionAPI) {
	let plan = fresh();
	let document = "";
	let reminders = 0;
	let offerDraft = false;
	const current = () => plan.todos.find(item => !item.completed);
	const count = () => `${plan.todos.filter(item => item.completed).length}/${plan.todos.length}`;
	const label = () => ({ idle: "空闲", planning: "规划中", running: "执行中", paused: "已暂停", done: "已完成" })[plan.mode];

	function render(ctx: ExtensionContext) {
		if (!ctx.hasUI) return;
		const step = current();
		ctx.ui.setStatus("plan-mode", plan.mode === "idle" ? undefined : `计划 ${label()} ${plan.todos.length ? count() : ""}`.trim());
		const lines = [step?.section, step && `${step.step}. ${step.text.slice(0, 110)}`, plan.reason].filter((s): s is string => Boolean(s));
		ctx.ui.setWidget("plan-todos", ["running", "paused"].includes(plan.mode) ? lines : undefined);
	}
	function save(ctx: ExtensionContext) {
		pi.appendEntry("plan-mode", structuredClone(plan));
		render(ctx);
	}
	function status(ctx: ExtensionContext) {
		const lines = [`${label()} ${count()} ${plan.source}`, plan.reason];
		for (const item of plan.todos) {
			const mark = item.completed ? "✓" : item === current() ? "→" : "·";
			lines.push(`${mark} ${item.step}. ${item.section ? item.section + ' › ' : ''}${item.text}`, item.evidence && `    ${item.evidence}`);
		}
		ctx.ui.notify(lines.filter(Boolean).join("\n"));
	}
	function configureTools() {
		const active = (plan.toolsBeforePlanMode ?? pi.getActiveTools()).filter(t => t !== REPORT);
		if (plan.mode === "planning") {
			plan.toolsBeforePlanMode ??= active;
			pi.setActiveTools(active.filter(t => READ_ONLY.has(t)));
		} else {
			pi.setActiveTools(plan.mode === "running" ? [...active, REPORT] : active);
			delete plan.toolsBeforePlanMode;
		}
	}
	function pause(ctx: ExtensionContext, reason: string) {
		plan.mode = "paused";
		plan.reason = reason;
		configureTools();
		save(ctx);
		ctx.ui.notify(`${reason}  /plan resume 可继续。`, "info");
	}
	function toggle(ctx: ExtensionContext) {
		if (plan.mode === "running" || plan.mode === "paused") return status(ctx);
		plan = { ...fresh(), mode: plan.mode === "planning" ? "idle" : "planning", toolsBeforePlanMode: plan.toolsBeforePlanMode };
		document = "";
		offerDraft = false;
		configureTools();
		save(ctx);
	}
	function loadDocument(source: string, body: string, todos: TodoItem[]) {
		plan = { mode: plan.mode, toolsBeforePlanMode: plan.toolsBeforePlanMode, id: randomUUID(), source, todos };
		document = body;
		pi.appendEntry("plan-source", { id: plan.id, body });
	}
	function run(ctx: ExtensionContext) {
		plan.mode = current() ? "running" : "done";
		delete plan.reason;
		reminders = 0;
		configureTools();
		save(ctx);
		if (!current()) return status(ctx);
		pi.sendMessage({ customType: "plan-start", content: `执行计划 ${plan.source}，从第 ${current()!.step} 步继续。`, display: true }, { triggerTurn: true, deliverAs: "followUp" });
	}

	pi.registerFlag("plan", { type: "boolean", description: "Start in planning mode", default: false });
	pi.registerShortcut("ctrl+alt+p", { description: "Toggle planning or show execution progress", handler: async ctx => toggle(ctx) });
	pi.registerCommand("todos", { description: "查看计划进度和验证依据", handler: async (_args, ctx) => status(ctx) });
	pi.registerCommand("plan", {
		description: "规划或执行 Markdown 计划 · run [file] | status | pause | resume | clear",
		handler: async (args, ctx) => {
			const input = args.trim();
			if (!input) return toggle(ctx);
			if (input === "status") return status(ctx);
			if (input === "pause" && plan.mode === "running") {
				pause(ctx, "用户暂停了计划。");
				if (!ctx.isIdle()) {
					pi.events.emit("auto-recover:skip-current-abort", {});
					ctx.abort();
				}
				return;
			}
			if (input === "clear" && plan.mode === "running") return ctx.ui.notify("请先 /plan pause，再清除计划。", "info");
			if (input === "clear") {
				plan.mode = "idle";
				configureTools();
				plan = fresh();
				document = "";
				save(ctx);
				return ctx.ui.notify("已清除当前计划。");
			}
			if (input === "pause") return ctx.ui.notify(`计划当前${label()}。`, "info");
			if (input === "execute" || input === "resume") {
				const ready = input === "execute" ? plan.mode === "planning" && plan.todos.length > 0 : plan.mode === "paused";
				if (!ready) return ctx.ui.notify(input === "execute" ? "当前没有待执行的会话草稿。用 /plan run 执行文件计划。" : "当前没有已暂停的计划。", "info");
				if (!ctx.isIdle()) return ctx.ui.notify("请在当前运行结束后继续。", "info");
				return run(ctx);
			}
			const match = /^run(?:\s+(.+))?$/.exec(input);
			if (!match) return ctx.ui.notify(HELP);
			if (plan.mode === "paused" || plan.mode === "running") return ctx.ui.notify("已有未完成计划。用 /plan status 查看，/plan resume 继续，或暂停后用 /plan clear 清除。", "warning");
			if (!ctx.isIdle()) return ctx.ui.notify("当前运行结束后可以启动计划。", "warning");
			const path = resolve(ctx.cwd, (match[1] ?? "plan.md").replace(/^(["'])(.*)\1$/, "$2"));
			try {
				if (!statSync(path).isFile()) throw new Error("请选择普通 Markdown 文件");
				const body = readFileSync(path, "utf8");
				const todos = parsePlan(body);
				if (!todos.length) throw new Error("未找到编号步骤或 Markdown 复选框");
				loadDocument(path, body, todos);
			} catch (err) {
				return ctx.ui.notify(`无法载入 ${path}\n${err instanceof Error ? err.message : err}`, "error");
			}
			run(ctx);
		},
	});

	function instruction() {
		const step = current()!;
		return `Plan ${plan.id}, step ${step.step}/${plan.todos.length}. ${step.section ?? ""}\n${step.text}\nCheck existing work before taking action. Execute and verify this step. Call plan_step with planId, step, status=done and concrete evidence, or status=blocked and the blocker. Before completing the final step, verify remaining delivery requirements in the source. Respect newer user instructions.`;
	}
	pi.registerTool({
		name: REPORT, label: "Plan step", description: "Report verified completion or a blocker for the current plan step.", defaultActive: false,
		parameters: Type.Object({ planId: Type.String(), step: Type.Integer({ minimum: 1 }), status: Type.Union([Type.Literal("done"), Type.Literal("blocked")]), evidence: Type.String({ minLength: 1 }) }),
		executionMode: "sequential",
		async execute(_id, params, _signal, _update, ctx) {
			if (params.planId !== plan.id || plan.mode !== "running") throw new Error("该执行实例已经结束或暂停。请检查 /plan status。");
			const item = plan.todos[params.step - 1];
			const evidence = params.evidence.trim();
			if (!evidence) throw new Error("请提供验证依据或具体阻塞原因。");
			if (item?.completed && params.status === "done") return { content: [{ type: "text", text: `第 ${item.step} 步已记录。${instruction()}` }], details: {} };
			if (item !== current() || !item) throw new Error(`当前应执行第 ${current()?.step} 步。`);
			if (params.status === "blocked") pause(ctx, evidence);
			else {
				item.completed = true;
				item.evidence = evidence;
				reminders = 0;
				if (!current()) {
					plan.mode = "done";
					configureTools();
					ctx.ui.notify(`计划已完成 ${count()}。/plan status 可查看验证依据。`);
				}
				save(ctx);
			}
			const text = plan.mode === "running" ? instruction() : `${label()} ${count()}。请向用户汇报结果。`;
			return { content: [{ type: "text", text }], details: { step: item.step, status: params.status } };
		},
	});

	pi.on("tool_call", event => {
		if (plan.mode !== "planning") return;
		if (!READ_ONLY.has(event.toolName) || !plan.toolsBeforePlanMode?.includes(event.toolName)) {
			return { block: true, reason: "当前处于规划模式。" };
		}
	});
	function modeInstruction() {
		if (plan.mode === "planning") return "Explore in planning mode. Use read-only operations. Write the proposed steps in visible Markdown under a Plan: header, using a numbered list.";
		if (plan.mode === "running") {
			const clipped = document.length > MAX_INJECTED_DOC_CHARS
				? `${document.slice(0, MAX_INJECTED_DOC_CHARS)}\n…（计划正文已截断，完整内容见 ${plan.source}）`
				: document;
			return `${clipped}\n\n${instruction()}`;
		}
		if (plan.mode === "paused") return `Plan execution is paused: ${plan.reason}. Only the user can resume it with /plan resume.`;
	}
	pi.on("context", event => {
		const messages = event.messages.filter(m => m.role !== "custom" || !["plan-mode-context", "plan-execution-context"].includes(m.customType));
		const content = modeInstruction();
		if (content) messages.push({ role: "custom", customType: "plan-mode-context", content, display: false, timestamp: 0 });
		if (content || messages.length !== event.messages.length) return { messages };
	});
	pi.on("agent_start", () => {
		if (plan.mode === "running") pi.events.emit("auto-recover:skip-current-abort", {});
	});
	pi.on("agent_before_settle", (event, ctx) => {
		if (plan.mode !== "running") return;
		if (event.continue) return;
		if (event.outcome !== "completed") {
			pause(ctx, `本轮执行异常结束 (${event.outcome})。`);
			return;
		}
		if (++reminders > 2) {
			pause(ctx, `第 ${current()!.step} 步连续两次提醒后仍未提交依据。`);
			return;
		}
		const reminder = { type: "custom_message" as const, customType: "plan-continue", content: instruction(), display: false };
		return { continue: true, entries: [...event.entries, reminder] };
	});
	pi.on("agent_end", (event, ctx) => {
		if (plan.mode !== "planning") return;
		const reply = event.messages.findLast(m => m.role === "assistant");
		if (reply?.role !== "assistant" || reply.stopReason === "error" || reply.stopReason === "aborted") return;
		const visible = reply.content.filter(b => b.type === "text").map(b => b.text).join("\n");
		// 仅识别显式计划标题，避免把规划阶段普通问答中的 1. 2. 3. 列表误判成计划草稿并弹窗
		const header = /^\s*(?:#+\s*)?(?:\*\*)?(?:(?:Implementation|Action|Execution)\s+)?(?:Plan|计划|实施计划|执行计划)\s*[:：]?(?:\*\*)?\s*$/im.exec(visible);
		if (!header) return;
		const todos = parsePlan(visible.slice(header.index + header[0].length));
		if (!todos.length) return;
		loadDocument("会话计划", visible, todos);
		save(ctx);
		offerDraft = true;
	});
	pi.on("agent_settled", async (event, ctx) => {
		if (event.aborted && plan.mode === "running") pause(ctx, "执行已中断。");
		if (!offerDraft || plan.mode !== "planning") return;
		offerDraft = false;
		if (event.aborted || ctx.mode !== "tui") return;
		const choice = await ctx.ui.select(`执行这份计划的 ${plan.todos.length} 个步骤？`, ["执行计划", "继续规划", "修改计划"]);
		if (choice === "执行计划") run(ctx);
		if (choice === "修改计划") {
			const prompt = await ctx.ui.editor("修改要求", "");
			if (prompt?.trim()) pi.sendUserMessage(prompt.trim(), { deliverAs: "followUp" });
		}
	});

	function restore(ctx: ExtensionContext, switchingBranch = false) {
		if (switchingBranch && plan.mode === "planning") {
			plan.mode = "idle";
			configureTools();
		}
		const branch = ctx.sessionManager.getBranch();
		const entry = branch.findLast(e => e.type === "custom" && e.customType === "plan-mode");
		const saved = entry?.type === "custom" ? structuredClone(entry.data) as Plan | LegacyPlan : undefined;
		plan = fresh();
		document = "";
		offerDraft = false;
		reminders = 0;
		if (saved && "mode" in saved) plan = saved;
		else if (saved) {
			plan = { ...plan, mode: saved.executing ? "running" : saved.enabled ? "planning" : "idle", source: "旧版会话计划", id: randomUUID(), todos: saved.todos ?? [], toolsBeforePlanMode: saved.toolsBeforePlanMode };
		} else if (pi.getFlag("plan") === true) plan.mode = "planning";
		delete plan.toolsBeforePlanMode;
		const source = branch.findLast(e => e.type === "custom" && e.customType === "plan-source" && (e.data as { id: string }).id === plan.id);
		document = source?.type === "custom" ? (source.data as { body: string }).body : plan.todos.map(t => `${t.step}. ${t.text}`).join("\n");
		if (plan.mode === "running") return pause(ctx, "已恢复会话进度，请核对当前步骤后继续。");
		configureTools();
		render(ctx);
	}
	pi.on("session_start", (_event, ctx) => restore(ctx));
	pi.on("session_tree", (_event, ctx) => restore(ctx, true));
}
