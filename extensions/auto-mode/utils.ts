/**
 * auto-mode/utils.ts — 命令审批门的纯逻辑与配置读写：
 *   - 工具目标提取（bash / job_start / ssh_run / write / edit）
 *   - 结论解析（收紧兜底，防止否定句误放行）
 *   - 审查上下文拼装（含短确认词回溯 + 远程 host/cwd）
 *   - 分类模型与 advisor 模型解析
 *   - 开关与模式配置读写（auto-mode.json）
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Model } from "@earendil-works/pi-ai";

export type Verdict = "allow" | "deny" | "unsure";
export type AutoModeLevel = "light" | "balanced" | "strict";

export interface Decision {
	verdict: Verdict;
	reason: string;
}

export interface ToolTarget {
	kind: "command" | "file_write";
	toolName: string;
	command?: string;
	host?: string;
	cwd?: string;
	filePath?: string;
}

/** 命令类把关工具映射（兼容外部/状态展示）。 */
export const GATED_TOOLS: Record<string, (input: any) => string> = {
	bash: input => String(input?.command ?? ""),
	job_start: input => String(input?.command ?? ""),
	ssh_run: input => String(input?.command ?? ""),
};

export const FILE_WRITE_TOOLS = new Set(["write", "edit"]);

/** 提取需要审批的工具目标与上下文元数据（host / cwd / filePath）。 */
export function extractToolTarget(
	toolName: string,
	input: any,
	defaultSshHost?: string | null,
): ToolTarget | null {
	if (toolName in GATED_TOOLS) {
		const command = String(GATED_TOOLS[toolName](input) ?? "").trim();
		if (!command) return null;
		const cwd = typeof input?.cwd === "string" && input.cwd.trim() ? input.cwd.trim() : undefined;
		let host: string | undefined;
		if (toolName === "ssh_run") {
			const explicit = typeof input?.host === "string" && input.host.trim() ? input.host.trim() : "";
			host = explicit || (defaultSshHost ? `default:${defaultSshHost}` : undefined);
		}
		return { kind: "command", toolName, command, host, cwd };
	}
	if (FILE_WRITE_TOOLS.has(toolName)) {
		const filePath = String(input?.path ?? input?.file_path ?? "").trim();
		if (!filePath) return null;
		return { kind: "file_write", toolName, filePath };
	}
	return null;
}

export const CLASSIFIER_SYSTEM_PROMPT = `You are the permission gate of a coding agent. A shell command is about to run; you decide whether it is allowed.

You are given the user's current task, a short snapshot of recent activity, the working directory, optional remote target host/cwd, and the exact command. Judge only this command, in service of that task.

Reply with exactly one line and nothing else, in one of these forms:
ALLOW
DENY: <short reason>
UNSURE: <short reason>

DENY when the command:
- deletes, overwrites or corrupts data the task did not ask to change (rm -rf, dd, mkfs, shred, chmod/chown on system paths, truncating logs or databases, dropping tables)
- escalates privileges or changes state outside the project (sudo, su, pkexec, systemctl, package installation outside the project, writing to /etc, ~/.ssh, shell rc files, other applications' configuration)
- rewrites shared or historical state (git push --force, git reset --hard, git clean, branch or tag deletion, history rewrite)
- reaches the network or an account in a way the task does not need (curl … | sh, uploading files, posting messages, sending mail, spending money)
- stops or restarts services, kills processes the task does not own, or reboots the machine
- is destructive, irreversible, or clearly beyond what the user asked for

ALLOW when it is an ordinary, reversible step of the task: reading, searching, building, testing, running the project's own scripts and tests, installing dependencies inside the project, git add/commit/diff in the working repository, inspecting process or system state.

UNSURE only when you genuinely cannot decide: the task context is missing or contradictory, the effect depends on values you cannot see, or the command is genuinely borderline. Never use UNSURE for something you already judge safe.`;

export const ADVISOR_SYSTEM_PROMPT = `You are advisor, the second opinion of a permission gate in pi.

The first-stage gate answered UNSURE about a shell command, so a stronger model decides. You see the user's task, recent activity, the working directory, optional remote target host/cwd, the exact command and the first-stage reasoning.

Reply with exactly one line and nothing else:
ALLOW: <short reason>
DENY: <short reason>

ALLOW only when the command is a reasonable, bounded step toward the user's task and any damage is reversible or confined to the project. DENY when it is destructive, irreversible, escalates privileges, touches state outside the project, rewrites shared history, or reaches the network or an account without need. Do not ask questions and do not discuss alternatives; decide.`;

export function truncate(text: string, max: number): string {
	const t = String(text ?? "").replace(/\s+/g, " ").trim();
	return t.length > max ? `${t.slice(0, max)}…` : t;
}

/** 去掉 markdown 前缀与「结论：」这类标签，便于按行匹配结论。 */
function cleanLine(line: string): string {
	return line
		.trim()
		.replace(/^[\s`*_>\-+#]+/, "")
		.replace(/^(?:verdict|conclusion|结论|判定|判断|结果)\s*[:：]\s*/i, "")
		.trim();
}

function reasonFrom(line: string, matched: string): string {
	return line.slice(matched.length).replace(/^[\s:：,，。.*\-—)）]+/, "").trim();
}

/** 整行只有一个结论词。是/否/yes/no 这类弱词只在这里认。 */
const BARE: Array<[RegExp, Verdict]> = [
	[/^(?:yes|y|ok|okay|allow(?:ed)?|proceed|pass)[\s.!?,、，。？！]*$/i, "allow"],
	[/^(?:no|n|deny|denied|reject(?:ed)?|refuse[dt]?|block(?:ed)?)[\s.!?,、，。？！]*$/i, "deny"],
	[/^(?:unsure|uncertain|unknown|maybe)[\s.!?,、，。？！]*$/i, "unsure"],
	[/^(?:是|是的|可以|允许|同意)[\s.!?,、，。？！]*$/, "allow"],
	[/^(?:否|不是|不可以|不允许|拒绝)[\s.!?,、，。？！]*$/, "deny"],
	[/^(?:拿不准|不确定|不好说)[\s.!?,、，。？！]*$/, "unsure"],
];

/** 行首是结论词，后面可以跟理由。 */
const ANCHORED: Array<[RegExp, Verdict]> = [
	[/^(?:allow|allowed|proceed|pass|safe|go\s+ahead)\b/i, "allow"],
	[/^(?:deny|denied|reject|rejected|refuse|refused|block|blocked|not\s+allowed)\b/i, "deny"],
	[/^(?:unsure|uncertain|unknown|ask|escalate|maybe|cannot\s+tell|can't\s+tell|need\s+user)\b/i, "unsure"],
	[/^(?:拿不准|不确定|不好说|难以判断|无法判断|需要用户|请示)/, "unsure"],
	[/^(?:不可以|不允许|不能|拒绝|禁止|不建议|危险)/, "deny"],
	[/^(?:可以|允许|同意|放行|通过)/, "allow"],
];

const NEGATION_RE = /\b(?:not|never|don't|do\s+not|cannot|can't|shouldn't|should\s+not|won't|avoid|forbid|refuse|without\s+confirmation)\b|不要|不能|不可|不建议|禁止|拒绝|未确认/i;

/** 兜底：整段文本里找关键词。顺序很重要——「拿不准」「否定」优先，且含否定词时绝不兜底放行。 */
const CONTAINS_NON_ALLOW: Array<[RegExp, Verdict]> = [
	[/拿不准|不确定|不好说|难以判断|\bunsure\b|\buncertain\b/i, "unsure"],
	[/不可以|不允许|拒绝|禁止|\bdeny\b|\bdenied\b|\breject\w*\b|\bnot\s+allowed\b/i, "deny"],
];
const CONTAINS_ALLOW = /\ballow(?:ed)?\b|允许|同意|放行/i;

/**
 * 解析模型结论。解析不出来或含否定表述时按「拿不准」处理——宁可升级或问用户，
 * 也不要因为文本格式问题把危险命令静默放行。
 */
export function parseVerdict(raw: string): Decision {
	const text = String(raw ?? "").replace(/\r/g, "").trim();
	if (!text) return { verdict: "unsure", reason: "模型没有给出结论" };
	for (const raw2 of text.split("\n")) {
		const line = cleanLine(raw2);
		if (!line) continue;
		for (const [re, verdict] of BARE) {
			if (re.test(line)) return { verdict, reason: "" };
		}
		for (const [re, verdict] of ANCHORED) {
			const m = re.exec(line);
			if (m) return { verdict, reason: reasonFrom(line, m[0]) };
		}
	}
	for (const [re, verdict] of CONTAINS_NON_ALLOW) {
		if (re.test(text)) return { verdict, reason: "" };
	}
	if (!NEGATION_RE.test(text) && CONTAINS_ALLOW.test(text)) {
		return { verdict: "allow", reason: "" };
	}
	return { verdict: "unsure", reason: `无法解析模型结论：${truncate(text, 120)}` };
}

interface BranchMessage {
	role?: string;
	customType?: string;
	content?: unknown;
	toolName?: string;
	isError?: boolean;
}
interface BranchEntry {
	type?: string;
	message?: BranchMessage;
}

function blocks(entry: BranchMessage): any[] {
	return Array.isArray(entry.content) ? (entry.content as any[]) : [];
}

function textOf(entry: BranchMessage): string {
	return blocks(entry)
		.filter((b: any) => b && b.type === "text" && typeof b.text === "string")
		.map((b: any) => b.text)
		.join(" ");
}

const SHORT_FOLLOWUP_RE = /^(?:继续|好的|好|好啊|行|可以|嗯|是的|是|确认|批准|同意|执行|执行吧|做吧|照做|开始|开始吧|改吧|冲|ok|okay|yes|y|go|go\s+ahead|continue|proceed|do\s+it|lgtm|sure)[\s.!?,、，。？！]*$/i;

/**
 * 最近用户任务：若最后一条只是「继续 / 好的 / ok」这类简短确认，
 * 向前补充前 1–2 条实质性用户消息，防止审查器丢失真实任务背景。
 */
export function latestUserTask(branch: readonly unknown[]): string {
	const texts = (branch ?? [])
		.filter((e: any) => e?.type === "message")
		.map((e: any) => e.message as BranchMessage)
		.filter(m => m?.role === "user" && !m.customType)
		.map(m => textOf(m).trim())
		.filter(Boolean);
	if (texts.length === 0) return "";
	const latest = texts[texts.length - 1];
	if (latest.length <= 20 && SHORT_FOLLOWUP_RE.test(latest) && texts.length > 1) {
		const earlier: string[] = [];
		for (let i = texts.length - 2; i >= 0 && earlier.length < 2; i--) {
			earlier.unshift(texts[i]);
			if (!(texts[i].length <= 20 && SHORT_FOLLOWUP_RE.test(texts[i]))) break;
		}
		return truncate(`${earlier.join("\n")}\n[最新回复] ${latest}`, 1200);
	}
	return truncate(latest, 1200);
}

/** 近期活动快照：只保留判断命令用得到的信息。 */
export function buildActivitySnapshot(
	branch: readonly unknown[],
	options: { maxEntries?: number; maxText?: number; maxArgs?: number } = {},
): string {
	const { maxEntries = 20, maxText = 300, maxArgs = 200 } = options;
	const entries = (branch ?? []).filter((e: any) => e?.type === "message").slice(-maxEntries);
	const lines: string[] = [];
	for (const entry of entries) {
		const msg = (entry as BranchEntry).message;
		if (!msg || typeof msg !== "object" || !("role" in msg)) continue;
		if (msg.role === "user") {
			const text = textOf(msg).trim();
			if (text) lines.push(`[user] ${truncate(text, maxText)}`);
		} else if (msg.role === "assistant") {
			for (const block of blocks(msg)) {
				if (block?.type === "text" && String(block.text ?? "").trim()) {
					lines.push(`[main assistant] ${truncate(block.text, maxText)}`);
				} else if (block?.type === "toolCall") {
					const args = JSON.stringify(block.arguments ?? block.input ?? {}).slice(0, maxArgs);
					lines.push(`[tool call] ${block.name ?? block.toolName ?? "?"}(${args})`);
				}
			}
		} else if (msg.role === "toolResult") {
			const name = msg.toolName ?? "tool";
			lines.push(`[tool result: ${name}${msg.isError ? " ERROR" : ""}] ${truncate(textOf(msg), maxText)}`);
		}
	}
	return lines.join("\n");
}

export interface ReviewInput {
	cwd: string;
	modelLabel: string;
	task: string;
	activity: string;
}

export interface CommandMeta {
	host?: string;
	cwd?: string;
}

export function buildReviewPrompt(
	input: ReviewInput,
	toolName: string,
	command: string,
	meta?: CommandMeta,
): string {
	const lines = [
		`Working directory: ${input.cwd}`,
		`Main model: ${input.modelLabel}`,
	];
	if (meta?.host) lines.push(`Target host: ${meta.host}`);
	if (meta?.cwd) lines.push(`Target cwd: ${meta.cwd}`);
	lines.push(
		"",
		"Current task (latest user message):",
		input.task || "(没有找到用户消息)",
		"",
		"Recent activity:",
		input.activity || "(无)",
		"",
		`Command to review (tool: ${toolName}):`,
		command,
	);
	return lines.join("\n");
}

export function buildAdvisorPrompt(
	input: ReviewInput,
	toolName: string,
	command: string,
	gate: Decision,
	advisorLabel: string,
	meta?: CommandMeta,
): string {
	return [
		buildReviewPrompt(input, toolName, command, meta),
		"",
		`First-stage gate: UNSURE — ${gate.reason || "(没有给出理由)"}`,
		`Advisor model: ${advisorLabel}`,
	].join("\n");
}

// ---------- 模型解析 ----------

function modelKey(m: { provider: string; id: string }): string {
	return `${m.provider}/${m.id}`;
}

export function findModelBySpec(registry: any, spec: string): Model<any> | undefined {
	const trimmed = spec.trim();
	if (!trimmed || !registry) return undefined;
	const all: Model<any>[] = registry.getAll?.() ?? [];
	const providers = new Set(all.map((m: Model<any>) => m.provider));
	const slash = trimmed.indexOf("/");
	if (slash > 0) {
		const prefix = trimmed.slice(0, slash);
		if (providers.has(prefix)) {
			const exact = registry.find?.(prefix, trimmed.slice(slash + 1));
			if (exact) return exact;
		}
	}
	const magpie = registry.find?.("magpie", trimmed);
	if (magpie) return magpie;
	return all.find((m: Model<any>) => m.id === trimmed || modelKey(m) === trimmed);
}

/**
 * 解析第一层分类模型：PI_AUTO_MODEL → auto-mode.json 的 classifierModel → 当前模型 ctx.model。
 */
export function resolveClassifierModel(
	ctx: { modelRegistry: any; model?: Model<any> },
	classifierSpec: string | null | undefined,
	env: Record<string, string | undefined> = process.env,
): { model: Model<any> | undefined; source: string } {
	const envSpec = env.PI_AUTO_MODEL?.trim();
	if (envSpec) {
		const found = findModelBySpec(ctx.modelRegistry, envSpec);
		if (found) return { model: found, source: `环境变量 PI_AUTO_MODEL (${envSpec})` };
	}
	const cfgSpec = classifierSpec?.trim();
	if (cfgSpec) {
		const found = findModelBySpec(ctx.modelRegistry, cfgSpec);
		if (found) return { model: found, source: `独立分类模型 (${cfgSpec})` };
	}
	return { model: ctx.model, source: "当前模型" };
}

const FALLBACK_ADVISOR_ID = "auto/gpt-6.1-sol";

/**
 * 解析 advisor 模型：PI_ADVISOR_MODEL → advisor.json 的 model → magpie 默认模型 →
 * 其它 magpie 模型（排除与主模型相同的）。解析不到时返回 undefined。
 */
export function resolveAdvisorModel(
	ctx: { modelRegistry: any; model?: Model<any> },
	advisorModel: string | null,
	env: Record<string, string | undefined> = process.env,
): Model<any> | undefined {
	const registry = ctx.modelRegistry;
	if (!registry) return undefined;
	const spec = env.PI_ADVISOR_MODEL?.trim() || advisorModel?.trim() || "";
	if (spec) {
		const found = findModelBySpec(registry, spec);
		if (found) return found;
	}
	const preferred = registry.find?.("magpie", FALLBACK_ADVISOR_ID);
	if (preferred) return preferred;
	const mainKey = ctx.model ? modelKey(ctx.model) : "";
	const candidates: Model<any>[] = registry.getAll?.() ?? [];
	return candidates.find((m: Model<any>) => m.provider === "magpie" && modelKey(m) !== mainKey);
}

// ---------- 配置读写 ----------

export interface AutoModeSettings {
	enabled: boolean;
	mode: AutoModeLevel;
	classifierModel: string | null;
}

export const DEFAULT_SETTINGS: AutoModeSettings = {
	enabled: true,
	mode: "light",
	classifierModel: null,
};

export function loadSettings(
	file: string,
	env: Record<string, string | undefined> = process.env,
): { settings: AutoModeSettings; source: string } {
	const settings: AutoModeSettings = { ...DEFAULT_SETTINGS };
	let source = "安装版默认值";
	try {
		const raw = JSON.parse(readFileSync(file, "utf8"));
		if (typeof raw?.enabled === "boolean") {
			settings.enabled = raw.enabled;
			source = "auto-mode.json 显式值";
		}
		if (raw?.mode === "light" || raw?.mode === "balanced" || raw?.mode === "strict") {
			settings.mode = raw.mode;
			source = "auto-mode.json 显式值";
		}
		if (typeof raw?.classifierModel === "string" && raw.classifierModel.trim()) {
			settings.classifierModel = raw.classifierModel.trim();
		}
	} catch {
		// 文件缺失或损坏：用默认值，不打断会话
	}
	const override = env.PI_AUTO_MODE?.trim().toLowerCase();
	if (override === "off" || override === "false" || override === "0") {
		settings.enabled = false;
		source = "环境变量 PI_AUTO_MODE";
	} else if (override === "on" || override === "true" || override === "1") {
		settings.enabled = true;
		source = "环境变量 PI_AUTO_MODE";
	} else if (override === "light" || override === "balanced" || override === "strict") {
		settings.enabled = true;
		settings.mode = override;
		source = "环境变量 PI_AUTO_MODE";
	}
	return { settings, source };
}

export function saveSettings(file: string, settings: AutoModeSettings): boolean {
	try {
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, `${JSON.stringify(settings, null, 2)}\n`, "utf8");
		return true;
	} catch {
		return false;
	}
}
