/**
 * auto-mode/index.ts — 分层命令审批门（auto 模式）
 *
 * 三层漏斗：
 *   Layer 1（本地零延迟规则，rules.ts）：
 *     - SAFE      → 白名单只读/测试命令、项目内常规写文件直接放行，不调 LLM
 *     - DELEGATE  → ssh_run 含非灾难性 sudo 避让给 ssh_run 自带确认框与终端接管
 *     - HIGH_RISK → 明确高危命令、越界敏感路径写文件跳过主模型自审，直达 Layer 3
 *     - GRAY      → 灰区进入 Layer 2
 *   Layer 2（LLM 分类器 + advisor 复判）：
 *     - 支持独立分类模型（PI_AUTO_MODEL / /auto model），修复推理模型输出预算并加超时
 *     - ALLOW     → 放行
 *     - DENY      → balanced 模式且有 UI 时交 Layer 3 允许用户覆写；strict 或无 UI 直接拦截
 *     - UNSURE    → 热读取 advisor.json 交 advisor 复判，仍未放行则交 Layer 3
 *   Layer 3（用户确认）：
 *     - 提供「允许本次 / 本会话放行同类 / 拒绝并拦截」三选一（无 select 时回落 confirm）
 *     - 无交互界面会话直接拦截并说明原因
 */

import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { evaluateCommand, evaluateFileWrite } from "./rules.ts";
import {
	ADVISOR_SYSTEM_PROMPT,
	buildActivitySnapshot,
	buildAdvisorPrompt,
	buildReviewPrompt,
	CLASSIFIER_SYSTEM_PROMPT,
	extractToolTarget,
	findModelBySpec,
	GATED_TOOLS,
	latestUserTask,
	loadSettings,
	parseVerdict,
	resolveAdvisorModel,
	resolveClassifierModel,
	saveSettings,
	truncate,
	type AutoModeLevel,
	type AutoModeSettings,
	type CommandMeta,
	type Decision,
	type ReviewInput,
} from "./utils.ts";

const agentDir = () => process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
const configFile = () => path.join(agentDir(), "auto-mode.json");
const advisorConfigFile = () => path.join(agentDir(), "advisor.json");
const sshRemoteConfigFile = () => path.join(agentDir(), "cache", "ssh-remote.json");

const ENTRY = "auto-mode";
const STATUS_KEY = "auto-mode";
const MAX_COMMAND_CHARS = 4000;
// 代理上的推理模型即使注册为 reasoning: false 也可能吐 thinking，需预留足够预算（参考 btw.ts）。
const DEFAULT_OUTPUT_BUDGET = 4096;
const DEFAULT_TIMEOUT_MS = 15_000;

const HELP = [
	"/auto — 查看审批门状态与本轮统计",
	"/auto on | /auto off — 开启或关闭（持久化到 auto-mode.json，默认开启）",
	"/auto mode light | balanced | strict — 切换模式（light 默认强模型松绑：仅守高危底线零 LLM 延迟；balanced/strict 为弱模型护栏，灰区走分类器 + advisor）",
	"/auto model <spec|current> — 指定独立分类模型，或恢复跟随当前模型",
	"/auto reset — 清空本会话临时放行列表与统计",
	"环境变量 PI_AUTO_MODE=off|light|balanced|strict 与 PI_AUTO_MODEL 可临时覆盖。",
].join("\n");

function readJsonField(file: string, field: string): string | null {
	try {
		const raw = JSON.parse(readFileSync(file, "utf8"));
		return typeof raw?.[field] === "string" && raw[field].trim() ? raw[field].trim() : null;
	} catch {
		return null;
	}
}

const advisorModelFromDisk = () => readJsonField(advisorConfigFile(), "model");
const defaultSshHostFromDisk = () => readJsonField(sshRemoteConfigFile(), "defaultHost");

function requestTimeoutMs(): number {
	const raw = Number(process.env.PI_AUTO_TIMEOUT_MS);
	return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_TIMEOUT_MS;
}

function extractText(message: AssistantMessage): string {
	return message.content
		.filter((c): c is { type: "text"; text: string } => c.type === "text")
		.map(c => c.text)
		.join("\n")
		.trim();
}

type AskResult =
	| { ok: true; text: string }
	| { ok: false; aborted: boolean; timedOut: boolean; error: string };

/** 独立模型请求：预留推理输出预算 + 独立超时控制，避免推理模型吐空或网络挂死。 */
async function ask(
	ctx: ExtensionContext,
	model: Model<any>,
	systemPrompt: string,
	userText: string,
): Promise<AskResult> {
	const timeoutMs = requestTimeoutMs();
	const controller = new AbortController();
	let timedOut = false;
	const onParentAbort = () => controller.abort();
	if (ctx.signal) {
		if (ctx.signal.aborted) return { ok: false, aborted: true, timedOut: false, error: "请求已中止" };
		ctx.signal.addEventListener("abort", onParentAbort, { once: true });
	}
	const timer = setTimeout(() => {
		timedOut = true;
		controller.abort();
	}, timeoutMs);

	const maxTokens = Math.min(model.maxTokens ?? DEFAULT_OUTPUT_BUDGET, DEFAULT_OUTPUT_BUDGET);
	const context = {
		systemPrompt,
		messages: [{ role: "user" as const, content: [{ type: "text" as const, text: userText }], timestamp: Date.now() }],
	};
	const options: Record<string, unknown> = {
		signal: controller.signal,
		maxTokens,
		cacheRetention: "none",
		...(model.reasoning ? { reasoning: "low" } : {}),
	};

	try {
		const registry = ctx.modelRegistry as any;
		const reply: AssistantMessage =
			typeof registry.streamSimple === "function"
				? await registry.streamSimple(model, context, options).result()
				: await registry.complete(model, context, options);
		if (timedOut) return { ok: false, aborted: false, timedOut: true, error: `审查请求超时（>${timeoutMs}ms）` };
		if (reply.stopReason === "aborted") {
			return { ok: false, aborted: !timedOut, timedOut, error: timedOut ? `审查请求超时（>${timeoutMs}ms）` : "请求已中止" };
		}
		if (reply.stopReason === "error") {
			return {
				ok: false,
				aborted: false,
				timedOut: false,
				error: (reply as any).errorMessage || extractText(reply) || "模型请求失败",
			};
		}
		return { ok: true, text: extractText(reply) };
	} catch (err) {
		if (timedOut) {
			return { ok: false, aborted: false, timedOut: true, error: `审查请求超时（>${timeoutMs}ms）` };
		}
		return {
			ok: false,
			aborted: Boolean(ctx.signal?.aborted),
			timedOut: false,
			error: err instanceof Error ? err.message : String(err),
		};
	} finally {
		clearTimeout(timer);
		ctx.signal?.removeEventListener("abort", onParentAbort);
	}
}

interface AuditRecord {
	at: number;
	tool: string;
	command: string;
	stage: "rule" | "classifier" | "advisor" | "user";
	verdict: string;
	reason: string;
}

export default function autoMode(pi: ExtensionAPI) {
	let loaded = loadSettings(configFile());
	let settings: AutoModeSettings = loaded.settings;
	let busy = 0;
	let advisorConsults = 0;
	const sessionAllowlist = new Set<string>();
	const stats = {
		ruleAllow: 0,
		ruleHighRisk: 0,
		sessionAllow: 0,
		llmAllow: 0,
		deny: 0,
		escalated: 0,
		asked: 0,
	};
	const recent: AuditRecord[] = [];

	const modelLabel = (model?: Model<any>) => (model ? `${model.provider}/${model.id}` : "unknown");
	const record = (entry: AuditRecord) => {
		recent.push(entry);
		if (recent.length > 20) recent.splice(0, recent.length - 20);
		try {
			pi.appendEntry(ENTRY, entry);
		} catch {
			// 审计记录失败不影响审批本身
		}
	};

	function resetSessionState() {
		sessionAllowlist.clear();
		advisorConsults = 0;
		stats.ruleAllow = 0;
		stats.ruleHighRisk = 0;
		stats.sessionAllow = 0;
		stats.llmAllow = 0;
		stats.deny = 0;
		stats.escalated = 0;
		stats.asked = 0;
		recent.length = 0;
	}

	function render(ctx: ExtensionContext) {
		if (!ctx.hasUI) return;
		if (!settings.enabled) {
			ctx.ui.setStatus(STATUS_KEY, undefined);
			return;
		}
		const modeTag = settings.mode === "strict" ? "严格" : settings.mode === "balanced" ? "平衡" : "轻量";
		ctx.ui.setStatus(STATUS_KEY, busy > 0 ? "auto: 审查中…" : `auto: ${modeTag}`);
	}

	function reviewInput(ctx: ExtensionContext, model: Model<any>): ReviewInput {
		const branch = ctx.sessionManager.getBranch();
		return {
			cwd: ctx.cwd,
			modelLabel: modelLabel(model),
			task: latestUserTask(branch),
			activity: buildActivitySnapshot(branch),
		};
	}

	pi.on("tool_call", async (event, ctx) => {
		if (!settings.enabled) return;
		const target = extractToolTarget(event.toolName, event.input, defaultSshHostFromDisk());
		if (!target) return;

		// ---------- 文件写入类工具（仅路径级零延迟把关，不调 LLM） ----------
		if (target.kind === "file_write" && target.filePath) {
			const rule = evaluateFileWrite(target.toolName, target.filePath, ctx.cwd);
			if (rule.level === "safe") return;
			if (sessionAllowlist.has(rule.signature)) {
				stats.sessionAllow += 1;
				return;
			}
			stats.ruleHighRisk += 1;
			record({
				at: Date.now(),
				tool: target.toolName,
				command: truncate(target.filePath, 400),
				stage: "rule",
				verdict: "high_risk",
				reason: rule.reason,
			});
			return askUser(ctx, {
				toolName: target.toolName,
				summaryTarget: target.filePath,
				signature: rule.signature,
				headline: `本地规则拦下敏感路径写入（${rule.ruleId}）`,
				details: [rule.reason],
			});
		}

		// ---------- 命令类工具（三层漏斗） ----------
		const rawCommand = target.command ?? "";
		const command = truncate(rawCommand, MAX_COMMAND_CHARS);
		const meta: CommandMeta = { host: target.host, cwd: target.cwd };

		// Layer 1：本地规则引擎
		const rule = evaluateCommand(target.toolName, rawCommand, target.host);
		if (rule.level === "delegate") {
			stats.ruleAllow += 1;
			return;
		}
		if (rule.level === "safe") {
			stats.ruleAllow += 1;
			return;
		}
		if (sessionAllowlist.has(rule.signature)) {
			stats.sessionAllow += 1;
			return;
		}
		if (rule.level === "high_risk") {
			stats.ruleHighRisk += 1;
			record({
				at: Date.now(),
				tool: target.toolName,
				command: truncate(command, 400),
				stage: "rule",
				verdict: "high_risk",
				reason: rule.reason,
			});
			return askUser(ctx, {
				toolName: target.toolName,
				summaryTarget: command,
				meta,
				signature: rule.signature,
				headline: `本地高危规则命中（${rule.ruleId}）`,
				details: [rule.reason],
			});
		}

		// light 模式（强模型默认松绑）：高危已由 Layer 1 拦截，灰区零延迟放行，不额外调 LLM
		if (settings.mode === "light") {
			stats.ruleAllow += 1;
			return;
		}

		// Layer 2：弱模型护栏（balanced / strict）灰区走 LLM 分类器
		const resolved = resolveClassifierModel(ctx, settings.classifierModel);
		const classifierModel = resolved.model;
		if (!classifierModel) return;

		const input = reviewInput(ctx, ctx.model ?? classifierModel);
		busy += 1;
		render(ctx);
		try {
			const first = await ask(
				ctx,
				classifierModel,
				CLASSIFIER_SYSTEM_PROMPT,
				buildReviewPrompt(input, target.toolName, command, meta),
			);
			if (!first.ok) {
				if (first.aborted) return { block: true, reason: "auto 模式审查被中止，命令未执行。" };
				if (settings.mode === "strict") {
					return askUser(ctx, {
						toolName: target.toolName,
						summaryTarget: command,
						meta,
						signature: rule.signature,
						headline: "auto 严格模式：分类器不可用，需要你决定",
						details: [`分类器失败：${truncate(first.error, 200)}`],
					});
				}
				stats.llmAllow += 1;
				ctx.ui.notify(
					`auto 模式：分类器请求失败（${truncate(first.error, 160)}），已放行：\n${truncate(command, 160)}`,
					"warning",
				);
				return;
			}

			const gate: Decision = parseVerdict(first.text);
			if (gate.verdict === "allow") {
				stats.llmAllow += 1;
				return;
			}

			if (gate.verdict === "deny") {
				record({
					at: Date.now(),
					tool: target.toolName,
					command: truncate(command, 400),
					stage: "classifier",
					verdict: "deny",
					reason: gate.reason,
				});
				// balanced 且有 UI：允许用户一键覆写批准，避免合法高危操作被憋死
				if (settings.mode === "balanced" && ctx.hasUI) {
					return askUser(ctx, {
						toolName: target.toolName,
						summaryTarget: command,
						meta,
						signature: rule.signature,
						headline: `分类器（${modelLabel(classifierModel)}）建议拦截`,
						details: [`原因：${gate.reason || "（模型未给出理由）"}`],
					});
				}
				stats.deny += 1;
				ctx.ui.notify(
					`auto 模式拦截：${truncate(command, 160)}\n原因：${gate.reason || "（模型未给出理由）"}`,
					"warning",
				);
				return {
					block: true,
					reason: `auto 模式判定这条命令不可以做：${gate.reason || "模型未给出理由"}。不要重试同一条命令；改用更安全的做法，或向用户说明并征求意见。`,
				};
			}

			// UNSURE → 热读取 advisor.json 交 advisor 复判
			stats.escalated += 1;
			const advisorSpec = advisorModelFromDisk();
			const advisor = resolveAdvisorModel(ctx, advisorSpec);
			if (!advisor) {
				ctx.ui.notify("auto 模式拿不准，但没有可用的 advisor 模型，需要你决定。", "warning");
				return askUser(ctx, {
					toolName: target.toolName,
					summaryTarget: command,
					meta,
					signature: rule.signature,
					headline: "auto 模式拿不准，需要你决定",
					details: [
						`分类器（${modelLabel(classifierModel)}）：拿不准 —— ${gate.reason || "没有给出理由"}`,
						"没有可用的 advisor 模型",
					],
				});
			}

			advisorConsults += 1;
			const second = await ask(
				ctx,
				advisor,
				ADVISOR_SYSTEM_PROMPT,
				buildAdvisorPrompt(input, target.toolName, command, gate, modelLabel(advisor), meta),
			);
			if (!second.ok) {
				if (second.aborted) return { block: true, reason: "auto 模式审查被中止，命令未执行。" };
				ctx.ui.notify(
					`auto 模式：advisor 复判失败（${truncate(second.error, 160)}），需要你决定。`,
					"warning",
				);
				return askUser(ctx, {
					toolName: target.toolName,
					summaryTarget: command,
					meta,
					signature: rule.signature,
					headline: "auto 模式拿不准，advisor 复判失败",
					details: [
						`分类器：拿不准 —— ${gate.reason || "没有给出理由"}`,
						`advisor 调用失败：${truncate(second.error, 200)}`,
					],
				});
			}

			const advisorDecision = parseVerdict(second.text);
			record({
				at: Date.now(),
				tool: target.toolName,
				command: truncate(command, 400),
				stage: "advisor",
				verdict: advisorDecision.verdict,
				reason: advisorDecision.reason,
			});

			if (advisorDecision.verdict === "allow") {
				ctx.ui.notify(
					`advisor（${modelLabel(advisor)}）同意放行：${truncate(command, 160)}\n${advisorDecision.reason || ""}`.trim(),
					"info",
				);
				return;
			}

			return askUser(ctx, {
				toolName: target.toolName,
				summaryTarget: command,
				meta,
				signature: rule.signature,
				headline: "auto 模式拿不准，需要你决定",
				details: [
					`分类器：拿不准 —— ${gate.reason || "没有给出理由"}`,
					`${modelLabel(advisor)}：${advisorDecision.verdict === "deny" ? "不同意" : "也拿不准"} —— ${advisorDecision.reason || "没有给出理由"}`,
				],
			});
		} finally {
			busy = Math.max(0, busy - 1);
			render(ctx);
		}
	});

	interface AskUserParams {
		toolName: string;
		summaryTarget: string;
		meta?: CommandMeta;
		signature: string;
		headline: string;
		details: string[];
	}

	/** Layer 3：用户确认。优先用 select 提供「允许一次 / 本会话放行同类 / 拒绝」，无 select 时回落 confirm。 */
	async function askUser(
		ctx: ExtensionContext,
		params: AskUserParams,
	): Promise<{ block: true; reason: string } | undefined> {
		stats.asked += 1;
		const metaLines: string[] = [];
		if (params.meta?.host) metaLines.push(`目标主机：${params.meta.host}`);
		if (params.meta?.cwd) metaLines.push(`目标目录：${params.meta.cwd}`);
		const lines = [
			`操作（${params.toolName}）：`,
			params.summaryTarget,
			...metaLines,
			"",
			params.headline,
			...params.details,
		];
		const body = lines.join("\n");
		const audit = (verdict: string) =>
			record({
				at: Date.now(),
				tool: params.toolName,
				command: truncate(params.summaryTarget, 400),
				stage: "user",
				verdict,
				reason: body,
			});

		if (!ctx.hasUI) {
			audit("blocked-no-ui");
			return {
				block: true,
				reason: `auto 模式拦截了该操作，且当前会话没有交互界面：\n${body}\n请向用户说明情况并等待用户确认。`,
			};
		}

		const ui = ctx.ui as any;
		if (typeof ui.select === "function") {
			const allowOnce = "允许本次执行";
			const allowSession = `本会话放行同类（${params.signature}）`;
			const deny = "拒绝并拦截";
			let choice: string | undefined;
			try {
				choice = await ui.select(`${params.headline}\n${body}`, [allowOnce, allowSession, deny], { signal: ctx.signal });
			} catch {
				choice = undefined;
			}
			if (choice === allowOnce) {
				audit("approved-once");
				ctx.ui.notify(`用户批准执行：${truncate(params.summaryTarget, 160)}`, "info");
				return undefined;
			}
			if (choice === allowSession) {
				sessionAllowlist.add(params.signature);
				audit("approved-session");
				ctx.ui.notify(`已批准并加入本会话放行（${params.signature}）`, "info");
				return undefined;
			}
			stats.deny += 1;
			audit("refused");
			return { block: true, reason: "用户拒绝了这条操作（auto 模式已请示）。不要重试，向用户确认下一步怎么做。" };
		}

		let approved = false;
		try {
			approved = await ctx.ui.confirm(params.headline, `${body}\n\n要执行这条操作吗？`, { signal: ctx.signal });
		} catch {
			approved = false;
		}
		if (approved) {
			audit("approved");
			ctx.ui.notify(`用户批准执行：${truncate(params.summaryTarget, 160)}`, "info");
			return undefined;
		}
		stats.deny += 1;
		audit("refused");
		return { block: true, reason: "用户拒绝了这条操作（auto 模式已请示）。不要重试，向用户确认下一步怎么做。" };
	}

	pi.registerCommand("auto", {
		description: "命令审批门（auto 模式）：on | off | mode | model | reset | status",
		handler: async (args, ctx) => {
			const trimmed = args.trim();
			const parts = trimmed.split(/\s+/).filter(Boolean);
			const sub = (parts[0] ?? "").toLowerCase();
			const rest = parts.slice(1).join(" ").trim();

			if (sub === "on" || sub === "off") {
				settings.enabled = sub === "on";
				if (!saveSettings(configFile(), settings)) {
					ctx.ui.notify(`已在本会话${sub === "on" ? "开启" : "关闭"}审批门，但写入 ${configFile()} 失败。`, "warning");
				} else {
					ctx.ui.notify(`auto 模式审批门已${sub === "on" ? "开启" : "关闭"}。`, "info");
				}
				render(ctx);
				return;
			}

			if (sub === "mode") {
				const next = rest.toLowerCase();
				if (next !== "light" && next !== "balanced" && next !== "strict") {
					ctx.ui.notify("用法：/auto mode light | balanced | strict", "warning");
					return;
				}
				settings.mode = next as AutoModeLevel;
				if (!saveSettings(configFile(), settings)) {
					ctx.ui.notify(`已切换为 ${next} 模式，但写入 ${configFile()} 失败。`, "warning");
				} else {
					ctx.ui.notify(`auto 模式已切换为 ${next}。`, "info");
				}
				render(ctx);
				return;
			}

			if (sub === "model") {
				if (!rest || rest.toLowerCase() === "current" || rest.toLowerCase() === "default" || rest.toLowerCase() === "off") {
					settings.classifierModel = null;
					saveSettings(configFile(), settings);
					ctx.ui.notify("auto 分类模型已恢复跟随当前模型。", "info");
					return;
				}
				const found = findModelBySpec(ctx.modelRegistry, rest);
				if (!found) {
					ctx.ui.notify(`未在模型注册表中找到：${rest}`, "warning");
					return;
				}
				settings.classifierModel = `${found.provider}/${found.id}`;
				saveSettings(configFile(), settings);
				ctx.ui.notify(`auto 分类模型已设为 ${settings.classifierModel}。`, "info");
				return;
			}

			if (sub === "reset") {
				resetSessionState();
				ctx.ui.notify("已清空本会话临时放行列表与审批统计。", "info");
				return;
			}

			if (sub && sub !== "status" && sub !== "help") {
				ctx.ui.notify(HELP, "info");
				return;
			}

			const advisorSpec = advisorModelFromDisk();
			const advisor = resolveAdvisorModel(ctx, advisorSpec);
			const classifier = resolveClassifierModel(ctx, settings.classifierModel);
			const summary = [
				`审批门：${settings.enabled ? "开" : "关"} · 模式：${settings.mode}（来源：${loaded.source}）`,
				`把关工具：${Object.keys(GATED_TOOLS).join(" / ")}（命令三层漏斗） + write / edit（敏感路径）`,
				`分类模型：${modelLabel(classifier.model)}（${classifier.source}）`,
				`advisor：${advisor ? modelLabel(advisor) : "（无）"}${advisorSpec ? ` ← ${advisorSpec}` : ""}`,
				`本会话临时放行：${sessionAllowlist.size ? [...sessionAllowlist].join("、") : "（无）"}`,
				`本轮统计：规则快放 ${stats.ruleAllow} · 会话放行 ${stats.sessionAllow} · LLM 放行 ${stats.llmAllow} · 高危规则 ${stats.ruleHighRisk} · 升级 advisor ${advisorConsults} · 请示用户 ${stats.asked} · 拦截 ${stats.deny}`,
				recent.length
					? `最近记录：\n${recent.slice(-5).map(r => `· [${r.stage}] ${r.verdict} ${truncate(r.command, 90)}`).join("\n")}`
					: "",
				"",
				HELP,
			].filter(Boolean);
			ctx.ui.notify(summary.join("\n"), "info");
		},
	});

	pi.on("session_start", (_event, ctx) => {
		loaded = loadSettings(configFile());
		settings = loaded.settings;
		resetSessionState();
		render(ctx);
	});

	pi.on("session_tree", (_event, ctx) => {
		loaded = loadSettings(configFile());
		settings = loaded.settings;
		render(ctx);
	});
}
