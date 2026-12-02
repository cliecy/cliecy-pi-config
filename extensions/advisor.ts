/**
 * advisor.ts — Executor-Advisor extension with bidirectional Main <-> Advisor dialogue.
 *
 * Features:
 * 1. `advisor` tool: Main model (Executor) can consult a stronger Advisor model;
 *    Advisor can ask Main clarifying questions (`advisor_session`) and receive replies.
 * 2. `/advisor` command:
 *    - `/advisor model [spec]` — select Advisor model from magpie (or any provider), persisted in advisor.json
 *    - `/advisor <question>` — manually consult Advisor on current session context
 *    - `/advisor relay` — forward Advisor's pending question to Main so Main answers and replies
 *    - `/advisor auto on|off` — toggle automatic error & pre-settle review hooks
 *    - `/advisor on|off` / `/advisor status` / `/advisor dismiss`
 * 3. Automatic hooks:
 *    - Consecutive tool failure hook (`tool_result`): auto-consults Advisor after N consecutive tool errors
 *    - Pre-settle review hook (`agent_before_settle`): quick sanity check after substantial work
 */

import { uuidv7 } from "@earendil-works/pi-ai";
import type { AssistantMessage, Message, Model, UserMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Type } from "typebox";

const AGENT_DIR = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
const CONFIG_FILE = path.join(AGENT_DIR, "advisor.json");
const MEMORY_ENTRY = "advisor-memory-v1";
const MAX_MEMORY_NOTES = 10;

const DEFAULT_MODEL_ID = "auto/gpt-6.1-sol";
const MAX_DIALOGUE_TURNS = 5;
const MAX_SNAPSHOT_ENTRIES = 36;
const MAX_BLOCK_CHARS = 700;
const WIDGET_WIDTH = 96;
const MUTATING_TOOLS = new Set(["edit", "write", "bash"]);

interface AdvisorConfig {
	enabled: boolean;
	model: string | null; // "magpie/auto/gpt-6.1-sol" or null for auto-select
	autoOnError: boolean;
	autoReview: boolean;
	autoInterject: boolean;
	errorThreshold: number;
}

const DEFAULT_CONFIG: AdvisorConfig = {
	enabled: true,
	model: null,
	autoOnError: true,
	autoReview: true,
	autoInterject: false,
	errorThreshold: 3,
};

interface AdvisorSession {
	id: string;
	messages: Message[];
	turns: number;
	modelKey: string;
}

interface PendingRelay {
	sessionId: string;
	question: string;
	modelKey: string;
}

interface AdvisorNote {
	kind: "advice" | "question" | "interject" | "review" | "error";
	sessionId: string;
	summary: string;
	at: number;
}

const ADVISOR_SYSTEM_PROMPT = `You are "advisor", a senior technical advisor paired with a faster Main coding agent inside pi.

You see a compact snapshot of the Main agent's recent activity and the Main agent's question, error situation, or completed work.

Response protocol — start your reply with ONE of these exact prefixes:
1. QUESTION: <your concise question(s) for the Main agent>
   Use this when you need specific facts from the Main agent (e.g. file contents, command output, design intent, or clarification) before giving sound advice. The Main agent can run tools to check and will reply to you.
2. ADVICE: <your concise, actionable guidance>
   Use this when you have enough information to give clear architectural, debugging, or implementation advice.

Rules:
- Be direct, concrete, and concise. Avoid filler.
- Never fabricate file contents or test results you have not seen in the snapshot or Main's replies.
- Do not ask unnecessary questions if you can already give solid advice.`;

const REVIEW_SYSTEM_PROMPT = `You are "advisor", doing a brief pre-settle sanity check on the Main coding agent's completed run.

Look at the recent activity snapshot (and "Advisor rolling memory" if present).
- If the work looks solid and complete, reply with exactly: LGTM
- Only if you spot a concrete bug, missed requirement, unverified change, or have an important question for the Main agent, start your reply with:
  QUESTION: <question for Main>
  or
  ADVICE: <concise issue/fix to address before finishing>

Do not nitpick style, repeat already-addressed advice from rolling memory, or ask for extra work that was not requested.`;

const INTERJECT_SYSTEM_PROMPT = `You are "advisor", silently observing the Main coding agent between turns.

Look at the recent activity snapshot (and "Advisor rolling memory" if present).
- Most of the time, if Main is on track—or if you already gave the relevant advice in rolling memory—reply with exactly: PASS
- Interject ONLY when Main is heading in a wrong direction, about to make a risky/destructive mistake, missing a critical constraint, or needs an urgent clarification. When interjecting, start with:
  QUESTION: <concise question for Main>
  or
  ADVICE: <concise course-correction for Main>

Be very selective — do not interrupt routine progress or repeat prior advice.`;

const HELP = [
	"/advisor — show advisor status & config",
	"/advisor <question> — consult advisor about the current work",
	"/advisor nudge [hint] — ask advisor to interject/steer the Main agent right now",
	"/advisor model [provider/id|id] — pick advisor model from magpie (interactive if omitted)",
	"/advisor relay — send advisor's last question to the Main agent to answer",
	"/advisor memory [clear] — view or clear advisor's rolling session memory",
	"/advisor interject on|off — toggle automatic mid-run interjection on turn_end",
	"/advisor auto on|off — toggle all automatic hooks (interject, errors, pre-settle)",
	"/advisor on|off — enable or disable advisor",
	"/advisor dismiss — close the advisor widget",
].join("\n");

function loadConfig(reportSource: (source: string) => void): AdvisorConfig {
	try {
		const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
		reportSource(typeof raw?.autoInterject === 'boolean' ? 'advisor.json 显式值' : '安装版默认值');
		return {
			enabled: typeof raw.enabled === "boolean" ? raw.enabled : DEFAULT_CONFIG.enabled,
			model: typeof raw.model === "string" && raw.model.trim() ? raw.model.trim() : null,
			autoOnError: typeof raw.autoOnError === "boolean" ? raw.autoOnError : DEFAULT_CONFIG.autoOnError,
			autoReview: typeof raw.autoReview === "boolean" ? raw.autoReview : DEFAULT_CONFIG.autoReview,
			autoInterject: typeof raw.autoInterject === "boolean" ? raw.autoInterject : DEFAULT_CONFIG.autoInterject,
			errorThreshold:
				typeof raw.errorThreshold === "number" && raw.errorThreshold >= 1
					? Math.floor(raw.errorThreshold)
					: DEFAULT_CONFIG.errorThreshold,
		};
	} catch {
		reportSource('安装版默认值');
		return { ...DEFAULT_CONFIG };
	}
}

function saveConfig(cfg: AdvisorConfig): void {
	try {
		fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true });
		fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2) + "\n", "utf8");
	} catch {
		// best-effort persistence
	}
}

function truncate(text: string, max = MAX_BLOCK_CHARS): string {
	const t = text.replace(/\s+/g, " ").trim();
	return t.length > max ? t.slice(0, max) + "…" : t;
}

function extractText(msg: AssistantMessage): string {
	return msg.content
		.filter((c): c is { type: "text"; text: string } => c.type === "text")
		.map((c) => c.text)
		.join("\n")
		.trim();
}

function charDisplayWidth(ch: string): number {
	const code = ch.codePointAt(0) ?? 0;
	if (
		(code >= 0x1100 && code <= 0x115f) ||
		(code >= 0x2e80 && code <= 0xa4cf) ||
		(code >= 0xac00 && code <= 0xd7a3) ||
		(code >= 0xf900 && code <= 0xfaff) ||
		(code >= 0xfe10 && code <= 0xfe6f) ||
		(code >= 0xff00 && code <= 0xff60) ||
		(code >= 0xffe0 && code <= 0xffe6) ||
		(code >= 0x1f300 && code <= 0x1faff)
	) {
		return 2;
	}
	return 1;
}

function wrap(text: string, width = WIDGET_WIDTH): string[] {
	const out: string[] = [];
	for (const raw of text.split("\n")) {
		if (!raw) {
			out.push("");
			continue;
		}
		let line = "";
		let cols = 0;
		for (const ch of raw) {
			const w = charDisplayWidth(ch);
			if (cols + w > width && line.length > 0) {
				out.push(line);
				line = ch;
				cols = w;
			} else {
				line += ch;
				cols += w;
			}
		}
		if (line) out.push(line);
	}
	return out;
}

function modelKey(m: { provider: string; id: string }): string {
	return `${m.provider}/${m.id}`;
}

/**
 * Resolve a model spec (e.g. "magpie/auto/gpt-6.1-sol" or "auto/gpt-6.1-sol")
 * against the model registry, prioritizing the `magpie` provider.
 */
function findModelBySpec(ctx: ExtensionContext, spec: string): Model<any> | undefined {
	const trimmed = spec.trim();
	if (!trimmed) return undefined;

	const all = ctx.modelRegistry.getAll();
	const providers = new Set(all.map((m) => m.provider));
	const slash = trimmed.indexOf("/");
	if (slash > 0) {
		const prefix = trimmed.slice(0, slash);
		if (providers.has(prefix)) {
			const rest = trimmed.slice(slash + 1);
			const exact = ctx.modelRegistry.find(prefix, rest);
			if (exact) return exact;
		}
	}

	// Bare model id (including magpie ids like "auto/gpt-6.1-sol"): prefer magpie
	const magpieMatch = ctx.modelRegistry.find("magpie", trimmed);
	if (magpieMatch) return magpieMatch;

	return all.find((m) => m.id === trimmed || modelKey(m) === trimmed);
}

function resolveAdvisorModel(ctx: ExtensionContext, cfg: AdvisorConfig): Model<any> | undefined {
	const envSpec = process.env.PI_ADVISOR_MODEL?.trim();
	const explicit = envSpec || cfg.model;
	if (explicit) {
		const found = findModelBySpec(ctx, explicit);
		if (found) return found;
	}

	// Auto-select: prefer magpie/auto/gpt-6.1-sol, then other magpie scoped/auto/group models
	const defaultMagpie = ctx.modelRegistry.find("magpie", DEFAULT_MODEL_ID);
	if (defaultMagpie) return defaultMagpie;

	const mainKey = ctx.model ? modelKey(ctx.model) : "";
	const scoped = ctx.scopedModels
		.map((s) => s.model)
		.find((m) => m.provider === "magpie" && modelKey(m) !== mainKey);
	if (scoped) return scoped;

	const all = ctx.modelRegistry.getAll();
	const magpiePreferred = all.find(
		(m) => m.provider === "magpie" && modelKey(m) !== mainKey && (m.id.startsWith("auto/") || m.id.startsWith("group/")),
	);
	if (magpiePreferred) return magpiePreferred;

	const anyMagpie = all.find((m) => m.provider === "magpie" && modelKey(m) !== mainKey);
	if (anyMagpie) return anyMagpie;

	return ctx.model;
}

function listCandidateModels(ctx: ExtensionContext): Model<any>[] {
	const all = ctx.modelRegistry.getAll();
	const scopedKeys = new Set(ctx.scopedModels.map((s) => modelKey(s.model)));

	const rank = (m: Model<any>): number => {
		if (m.provider === "magpie") {
			if (m.id === DEFAULT_MODEL_ID) return 0;
			if (scopedKeys.has(modelKey(m))) return 1;
			if (m.id.startsWith("auto/")) return 2;
			if (m.id.startsWith("group/")) return 3;
			return 4;
		}
		if (scopedKeys.has(modelKey(m))) return 5;
		return 6;
	};

	return [...all].sort((a, b) => {
		const ra = rank(a);
		const rb = rank(b);
		if (ra !== rb) return ra - rb;
		return modelKey(a).localeCompare(modelKey(b));
	});
}

function formatMemoryNotes(notes: AdvisorNote[]): string {
	if (!notes.length) return "";
	const lines = [
		"Advisor rolling memory (prior key notes in this pi session; avoid repeating advice already given unless ignored):",
	];
	for (const n of notes) {
		lines.push(`- [${n.kind} ${n.sessionId}] ${n.summary}`);
	}
	return lines.join("\n");
}

function buildSnapshot(ctx: ExtensionContext, notes: AdvisorNote[] = []): string {
	const lines: string[] = [];
	const mem = formatMemoryNotes(notes);
	if (mem) {
		lines.push(mem);
		lines.push("");
	}
	lines.push(`cwd: ${ctx.cwd}`);
	lines.push(`main model: ${ctx.model ? modelKey(ctx.model) : "unknown"}`);
	lines.push(`agent state: ${ctx.isIdle() ? "idle" : "working"}`);
	lines.push("");

	try {
		const branch = ctx.sessionManager.getBranch();
		const recent = branch.slice(-MAX_SNAPSHOT_ENTRIES);
		for (const entry of recent) {
			if (entry.type !== "message") continue;
			const msg = entry.message as any;
			if (!msg || typeof msg !== "object" || !("role" in msg)) continue;

			if (msg.role === "user") {
				const text = (msg.content ?? [])
					.filter((c: any) => c.type === "text")
					.map((c: any) => c.text)
					.join(" ");
				if (text.trim()) lines.push(`[user] ${truncate(text, 500)}`);
			} else if (msg.role === "assistant") {
				for (const c of msg.content ?? []) {
					if (c.type === "text" && c.text.trim()) {
						lines.push(`[main assistant] ${truncate(c.text, 500)}`);
					} else if (c.type === "toolCall") {
						const args = JSON.stringify(c.arguments ?? c.input ?? {}).slice(0, 220);
						lines.push(`[tool call] ${c.name}(${args})`);
					}
				}
			} else if (msg.role === "toolResult") {
				const text = (msg.content ?? [])
					.filter((c: any) => c.type === "text")
					.map((c: any) => c.text)
					.join(" ");
				const name = msg.toolName ?? msg.toolCallId ?? "tool";
				const errTag = msg.isError ? " ERROR" : "";
				lines.push(`[tool result: ${name}${errTag}] ${truncate(text, 350)}`);
			}
		}
	} catch {
		// snapshot is best-effort
	}

	return lines.join("\n");
}

function parseAdvisorReply(raw: string): { kind: "question" | "advice" | "lgtm"; body: string } {
	const trimmed = raw.trim();
	if (/^(LGTM|PASS)\b/i.test(trimmed)) {
		return { kind: "lgtm", body: trimmed };
	}
	const qMatch = trimmed.match(/^QUESTION\s*:\s*([\s\S]+)$/i);
	if (qMatch) {
		return { kind: "question", body: qMatch[1].trim() };
	}
	const aMatch = trimmed.match(/^ADVICE\s*:\s*([\s\S]+)$/i);
	if (aMatch) {
		return { kind: "advice", body: aMatch[1].trim() };
	}
	return { kind: "advice", body: trimmed };
}

export default function advisorExtension(pi: ExtensionAPI) {
	let interjectSource = '安装版默认值';
	const recordSource = (source: string) => { interjectSource = source; };
	let config = loadConfig(recordSource);
	pi.events.on('doctor:advisor', (query: { loaded?: { defaultValue: boolean; value: boolean; source: string } }) => {
		query.loaded = { defaultValue: DEFAULT_CONFIG.autoInterject, value: config.autoInterject, source: interjectSource };
	});
	const sessions = new Map<string, AdvisorSession>();
	let sessionCounter = 0;
	let consecutiveErrors = 0;
	let errorConsultedThisStreak = false;
	let reviewedThisRun = false;
	let toolCallsInRun = 0;
	let mutatingCallsInRun = 0;
	let lastInterjectCheckTurn = -10;
	let isConsulting = false;
	let pendingRelay: PendingRelay | null = null;
	let cmdController: AbortController | undefined;
	let memoryNotes: AdvisorNote[] = [];

	const restoreMemory = (ctx: ExtensionContext) => {
		memoryNotes = [];
		try {
			for (const entry of ctx.sessionManager.getBranch()) {
				if (entry.type === "custom" && entry.customType === MEMORY_ENTRY) {
					const data = entry.data as { notes?: AdvisorNote[] } | undefined;
					if (Array.isArray(data?.notes)) {
						memoryNotes = data.notes.slice(-MAX_MEMORY_NOTES);
					}
				}
			}
		} catch {
			memoryNotes = [];
		}
	};

	const recordNote = (kind: AdvisorNote["kind"], sessionId: string, rawText: string) => {
		const parsed = parseAdvisorReply(rawText);
		if (parsed.kind === "lgtm") return;
		const summary = truncate(parsed.body, 260);
		if (!summary) return;
		memoryNotes = [...memoryNotes, { kind, sessionId, summary, at: Date.now() }].slice(-MAX_MEMORY_NOTES);
		pi.appendEntry(MEMORY_ENTRY, { notes: [...memoryNotes] });
	};

	const updateStatus = (ctx: ExtensionContext, extra?: string) => {
		if (!ctx.hasUI) return;
		if (!config.enabled) {
			ctx.ui.setStatus("advisor", "advisor: off");
			return;
		}
		const model = resolveAdvisorModel(ctx, config);
		const label = model ? model.id : "none";
		ctx.ui.setStatus("advisor", extra ? `advisor (${label}): ${extra}` : `advisor: ${label}`);
	};

	const dismissWidget = (ctx: ExtensionContext) => {
		cmdController?.abort();
		if (ctx.hasUI) ctx.ui.setWidget("advisor", undefined);
		updateStatus(ctx);
	};

	const createSession = (model: Model<any>, initialUserText: string): AdvisorSession => {
		sessionCounter += 1;
		const id = `adv-${sessionCounter}`;
		const userMsg: UserMessage = {
			role: "user",
			content: [{ type: "text", text: initialUserText }],
			timestamp: Date.now(),
		};
		const session: AdvisorSession = {
			id,
			messages: [userMsg],
			turns: 0,
			modelKey: modelKey(model),
		};
		sessions.set(id, session);
		return session;
	};

	const runAdvisorTurn = async (
		ctx: ExtensionContext,
		model: Model<any>,
		session: AdvisorSession,
		systemPrompt: string,
		signal?: AbortSignal,
	): Promise<{ response: AssistantMessage; text: string }> => {
		session.turns += 1;
		const extraHint =
			session.turns >= MAX_DIALOGUE_TURNS
				? "\n\n[Note: This is the final dialogue turn. You MUST reply with ADVICE: now.]"
				: "";

		const messages =
			extraHint && session.messages.length > 0
				? [
						...session.messages.slice(0, -1),
						{
							...session.messages[session.messages.length - 1],
							content: [
								{
									type: "text" as const,
									text:
										((session.messages[session.messages.length - 1] as UserMessage).content[0] as any)
											?.text + extraHint,
								},
							],
						} as UserMessage,
					]
				: session.messages;

		const response = await ctx.modelRegistry.complete(
			model,
			{ systemPrompt, messages },
			{ signal, maxTokens: 2048, cacheRetention: "none", sessionId: uuidv7() },
		);

		session.messages.push(response);
		const text = extractText(response) || "(empty response)";
		return { response, text };
	};

	const formatToolOutput = (
		session: AdvisorSession,
		rawText: string,
		allowQuestion: boolean,
	): { text: string; isQuestion: boolean } => {
		const parsed = parseAdvisorReply(rawText);
		if (parsed.kind === "question" && allowQuestion && session.turns < MAX_DIALOGUE_TURNS) {
			return {
				isQuestion: true,
				text: [
					`[Advisor Question | model: ${session.modelKey} | advisor_session: ${session.id} | turn ${session.turns}/${MAX_DIALOGUE_TURNS}]`,
					parsed.body,
					"",
					`Action required: Gather any needed facts (use read/bash if necessary) and reply by calling \`advisor\` with advisor_session="${session.id}" and your answer in \`message\`.`,
				].join("\n"),
			};
		}
		return {
			isQuestion: false,
			text: `[Advisor Advice | model: ${session.modelKey} | advisor_session: ${session.id}]\n${parsed.body}`,
		};
	};

	// ---------- Lifecycle ----------

	pi.on("session_start", (_event, ctx) => {
		config = loadConfig(recordSource);
		sessions.clear();
		pendingRelay = null;
		restoreMemory(ctx);
		dismissWidget(ctx);
		updateStatus(ctx);
	});

	pi.on("session_tree", (_event, ctx) => {
		sessions.clear();
		pendingRelay = null;
		restoreMemory(ctx);
		updateStatus(ctx);
	});

	pi.on("model_select", (_event, ctx) => {
		updateStatus(ctx);
	});

	pi.on("session_shutdown", () => {
		cmdController?.abort();
	});

	pi.on("agent_start", (_event, ctx) => {
		consecutiveErrors = 0;
		errorConsultedThisStreak = false;
		reviewedThisRun = false;
		toolCallsInRun = 0;
		mutatingCallsInRun = 0;
		lastInterjectCheckTurn = -10;
		updateStatus(ctx);
	});

	pi.on("before_agent_start", (_event, ctx) => {
		if (!config.enabled) return;
		const model = resolveAdvisorModel(ctx, config);
		if (!model) return;
		return {
			message: {
				customType: "advisor-instructions",
				content: [
					`Advisor available (${modelKey(model)}): You have the \`advisor\` tool to consult a stronger advisor model before major architectural changes, when stuck, or for a second opinion.`,
					`If the advisor replies with [Advisor Question | ... advisor_session: <id>], you MUST gather any requested facts (using tools if needed) and reply by calling \`advisor\` with that \`advisor_session\` until you receive [Advisor Advice].`,
				].join(" "),
				display: false,
			},
		};
	});

	// ---------- Tool: advisor ----------

	pi.registerTool({
		name: "advisor",
		label: "Advisor",
		description:
			"Consult the configured stronger advisor model for architectural guidance, debugging help, or plan review. Supports multi-turn dialogue via advisor_session when the advisor asks you a question.",
		parameters: Type.Object({
			message: Type.String({ description: "Your question, plan, or reply to the advisor's question." }),
			context: Type.Optional(Type.String({ description: "Optional code snippet, error output, or constraints." })),
			advisor_session: Type.Optional(
				Type.String({ description: "Existing advisor_session ID when replying to an advisor's question." }),
			),
		}),
		executionMode: "sequential",
		async execute(_id, params, signal, _onUpdate, ctx) {
			if (!config.enabled) {
				return {
					content: [{ type: "text", text: "Advisor is currently disabled (/advisor on to enable)." }],
					details: {},
				};
			}

			const model = resolveAdvisorModel(ctx, config);
			if (!model) {
				throw new Error("No advisor model available. Configure one with /advisor model.");
			}

			updateStatus(ctx, "consulting…");
			try {
				let session = params.advisor_session ? sessions.get(params.advisor_session) : undefined;
				if (session) {
					const replyText = params.context
						? `[Main model reply]:\n${params.message}\n\n[Additional context]:\n${params.context}`
						: `[Main model reply]:\n${params.message}`;
					session.messages.push({
						role: "user",
						content: [{ type: "text", text: replyText }],
						timestamp: Date.now(),
					});
				} else {
					const promptParts = [
						`Recent session activity:\n${buildSnapshot(ctx, memoryNotes)}`,
						`Main model's request:\n${params.message}`,
					];
					if (params.context?.trim()) {
						promptParts.push(`Additional context:\n${params.context.trim()}`);
					}
					session = createSession(model, promptParts.join("\n\n"));
				}

				const { response, text } = await runAdvisorTurn(ctx, model, session, ADVISOR_SYSTEM_PROMPT, signal);
				if (response.stopReason === "aborted") {
					throw new Error("Advisor request aborted.");
				}

				const formatted = formatToolOutput(session, text, true);
				recordNote(formatted.isQuestion ? "question" : "advice", session.id, text);
				updateStatus(ctx);
				return {
					content: [{ type: "text", text: formatted.text }],
					details: {
						advisorModel: modelKey(model),
						advisorSession: session.id,
						turn: session.turns,
						isQuestion: formatted.isQuestion,
					},
					usage: response.usage,
				};
			} catch (err) {
				updateStatus(ctx);
				throw err;
			}
		},
	});

	// ---------- Automatic Hook 1: Consecutive tool errors ----------

	pi.on("tool_result", async (event, ctx) => {
		if (event.toolName === "advisor") return;

		toolCallsInRun += 1;
		if (MUTATING_TOOLS.has(event.toolName)) mutatingCallsInRun += 1;

		if (!event.isError) {
			consecutiveErrors = 0;
			errorConsultedThisStreak = false;
			return;
		}

		consecutiveErrors += 1;
		if (!config.enabled || !config.autoOnError || errorConsultedThisStreak || isConsulting) return;
		if (consecutiveErrors < config.errorThreshold) return;

		const model = resolveAdvisorModel(ctx, config);
		if (!model) return;

		errorConsultedThisStreak = true;
		isConsulting = true;
		updateStatus(ctx, "auto-advising on errors…");
		try {
			const errText = event.content
				.filter((c): c is { type: "text"; text: string } => c.type === "text")
				.map((c) => c.text)
				.join("\n");
			const prompt = [
				`Recent session activity:\n${buildSnapshot(ctx, memoryNotes)}`,
				`Automatic trigger: The Main model has hit ${consecutiveErrors} consecutive tool errors. Latest failing tool: ${event.toolName}.`,
				`Latest error:\n${truncate(errText, 1200)}`,
				`Give concise guidance to help unblock the Main model, or ask a targeted QUESTION: if critical context is missing.`,
			].join("\n\n");

			const session = createSession(model, prompt);
			const { response, text } = await runAdvisorTurn(ctx, model, session, ADVISOR_SYSTEM_PROMPT, ctx.signal);
			updateStatus(ctx);
			if (response.stopReason === "aborted") return;

			const formatted = formatToolOutput(session, text, true);
			recordNote("error", session.id, text);
			return {
				content: [...event.content, { type: "text" as const, text: `\n\n${formatted.text}` }],
			};
		} catch {
			updateStatus(ctx);
			return;
		} finally {
			isConsulting = false;
		}
	});

	// ---------- Automatic Hook 2: Mid-run interjection (turn_end) ----------

	pi.on("turn_end", async (event, ctx) => {
		if (!config.enabled || !config.autoInterject || isConsulting) return;
		if (event.outcome !== "completed") return;
		if (!event.toolResults || event.toolResults.length === 0) return;

		// Skip if Main just called advisor this turn (avoid self-triggering)
		if (event.toolResults.some((tr: any) => tr.toolName === "advisor")) return;

		const explicitEdit = event.toolResults.some((tr) => tr.toolName === "edit" || tr.toolName === "write");
		if (!explicitEdit && event.turnIndex - lastInterjectCheckTurn < 2) return;

		const model = resolveAdvisorModel(ctx, config);
		if (!model) return;

		lastInterjectCheckTurn = event.turnIndex;
		isConsulting = true;
		updateStatus(ctx, "observing…");
		try {
			const prompt = [
				`Recent session activity:\n${buildSnapshot(ctx, memoryNotes)}`,
				`Main just completed turn ${event.turnIndex} with ${event.toolResults.length} tool call(s). Should you interject, or PASS?`,
			].join("\n\n");

			const session = createSession(model, prompt);
			const { response, text } = await runAdvisorTurn(ctx, model, session, INTERJECT_SYSTEM_PROMPT, ctx.signal);
			updateStatus(ctx);
			if (response.stopReason === "aborted") return;

			const parsed = parseAdvisorReply(text);
			if (parsed.kind === "lgtm") return;

			const formatted = formatToolOutput(session, text, true);
			recordNote("interject", session.id, text);
			return {
				entries: [
					...(event.entries ?? []),
					{
						type: "custom_message",
						customType: "advisor-interject",
						content: formatted.text,
						display: true,
					},
				],
			};
		} catch {
			updateStatus(ctx);
			return;
		} finally {
			isConsulting = false;
		}
	});

	// ---------- Automatic Hook 3: Pre-settle review ----------

	pi.on("agent_before_settle", async (event, ctx) => {
		if (!config.enabled || !config.autoReview || isConsulting) return;
		if (event.outcome !== "completed" || event.continue) return;
		if (reviewedThisRun) return;
		if (toolCallsInRun < 2 && mutatingCallsInRun < 1) return;

		const model = resolveAdvisorModel(ctx, config);
		if (!model) return;

		reviewedThisRun = true;
		updateStatus(ctx, "reviewing…");
		try {
			const prompt = [
				`Recent session activity:\n${buildSnapshot(ctx, memoryNotes)}`,
				`The Main model is about to finish this run. Perform a brief sanity check.`,
			].join("\n\n");

			const session = createSession(model, prompt);
			const { response, text } = await runAdvisorTurn(ctx, model, session, REVIEW_SYSTEM_PROMPT, ctx.signal);
			updateStatus(ctx);
			if (response.stopReason === "aborted") return;

			const parsed = parseAdvisorReply(text);
			if (parsed.kind === "lgtm") return;

			const formatted = formatToolOutput(session, text, true);
			recordNote("review", session.id, text);
			return {
				continue: true,
				entries: [
					{
						type: "custom_message",
						customType: "advisor-review",
						content: formatted.text,
						display: true,
					},
				],
			};
		} catch {
			updateStatus(ctx);
			return;
		}
	});

	// ---------- Command: /advisor ----------

	pi.registerCommand("advisor", {
		description: "Consult advisor, pick magpie advisor model, or toggle auto-hooks (/advisor help)",
		handler: async (args, ctx) => {
			const input = args.trim();
			const [sub = "", ...rest] = input.split(/\s+/);
			const lower = sub.toLowerCase();
			const restText = rest.join(" ").trim();

			if (!input || lower === "status") {
				const model = resolveAdvisorModel(ctx, config);
				const summary = [
					`Advisor: ${config.enabled ? "on" : "off"}`,
					`Configured model: ${config.model ?? "(auto)"}`,
					`Resolved model: ${model ? modelKey(model) : "(none)"}`,
					`Auto-interject (turn_end): ${config.autoInterject ? "on" : "off"}`,
					`Auto-errors (>= ${config.errorThreshold}) & pre-settle review: ${
						config.autoOnError || config.autoReview ? "on" : "off"
					}`,
					`Rolling memory notes: ${memoryNotes.length}/${MAX_MEMORY_NOTES}`,
					"",
					HELP,
				].join("\n");
				ctx.ui.notify(summary, "info");
				return;
			}

			if (lower === "help") {
				ctx.ui.notify(HELP, "info");
				return;
			}

			if (lower === "dismiss" || lower === "clear") {
				dismissWidget(ctx);
				return;
			}

			if (lower === "on" || lower === "off") {
				config.enabled = lower === "on";
				saveConfig(config);
				if (!config.enabled) dismissWidget(ctx);
				updateStatus(ctx);
				ctx.ui.notify(`Advisor ${config.enabled ? "enabled" : "disabled"}.`, "info");
				return;
			}

			if (lower === "interject") {
				if (restText !== "on" && restText !== "off") {
					ctx.ui.notify("Usage: /advisor interject on|off", "warning");
					return;
				}
				interjectSource = '/advisor interject';
				config.autoInterject = restText === "on";
				saveConfig(config);
				ctx.ui.notify(`Advisor auto-interject ${config.autoInterject ? "enabled" : "disabled"}.`, "info");
				return;
			}

			if (lower === "auto") {
				if (restText !== "on" && restText !== "off") {
					ctx.ui.notify("Usage: /advisor auto on|off", "warning");
					return;
				}
				const on = restText === "on";
				config.autoOnError = on;
				config.autoReview = on;
				interjectSource = '/advisor auto';
				config.autoInterject = on;
				saveConfig(config);
				ctx.ui.notify(`Advisor auto-hooks ${on ? "enabled" : "disabled"}.`, "info");
				return;
			}

			if (lower === "memory") {
				if (restText === "clear") {
					memoryNotes = [];
					pi.appendEntry(MEMORY_ENTRY, { notes: [] });
					ctx.ui.notify("Advisor rolling memory cleared.", "info");
					return;
				}
				ctx.ui.notify(
					memoryNotes.length
						? formatMemoryNotes(memoryNotes)
						: "Advisor rolling memory is empty.",
					"info",
				);
				return;
			}

			if (lower === "nudge") {
				const model = resolveAdvisorModel(ctx, config);
				if (!model) {
					ctx.ui.notify("No advisor model available. Set one with /advisor model.", "error");
					return;
				}
				updateStatus(ctx, "interjecting…");
				try {
					const prompt = [
						`Recent session activity:\n${buildSnapshot(ctx, memoryNotes)}`,
						restText
							? `User asked you to interject with focus on: ${restText}`
							: `User asked you to interject now. Give the Main agent concise course-correction, guidance, or a QUESTION: if needed.`,
					].join("\n\n");
					const session = createSession(model, prompt);
					const { response, text } = await runAdvisorTurn(ctx, model, session, ADVISOR_SYSTEM_PROMPT);
					updateStatus(ctx);
					if (response.stopReason === "aborted") return;
					const formatted = formatToolOutput(session, text, true);
					recordNote("interject", session.id, text);
					pi.sendMessage(
						{
							customType: "advisor-interject",
							content: formatted.text,
							display: true,
						},
						{ deliverAs: "steer", triggerTurn: true },
					);
				} catch (err) {
					updateStatus(ctx);
					ctx.ui.notify(`advisor nudge failed: ${err instanceof Error ? err.message : String(err)}`, "error");
				}
				return;
			}

			if (lower === "model") {
				if (restText) {
					if (restText === "auto" || restText === "default") {
						config.model = null;
						saveConfig(config);
						updateStatus(ctx);
						const resolved = resolveAdvisorModel(ctx, config);
						ctx.ui.notify(
							`Advisor model reset to auto (${resolved ? modelKey(resolved) : "none"}).`,
							"info",
						);
						return;
					}
					const found = findModelBySpec(ctx, restText);
					if (!found) {
						ctx.ui.notify(`Model not found in registry: ${restText}`, "error");
						return;
					}
					config.model = modelKey(found);
					saveConfig(config);
					updateStatus(ctx);
					ctx.ui.notify(`Advisor model set to ${config.model}`, "info");
					return;
				}

				const candidates = listCandidateModels(ctx);
				if (!candidates.length) {
					ctx.ui.notify("No models available in registry.", "error");
					return;
				}

				const autoItem = `(auto) default (${DEFAULT_MODEL_ID})`;
				const items = [
					autoItem,
					...candidates.map((m) => {
						const key = modelKey(m);
						const mark = config.model === key ? " [current]" : "";
						return `${key} — ${m.name}${mark}`;
					}),
				];

				const choice = await ctx.ui.select("Select Advisor model (magpie first)", items);
				if (!choice) return;

				if (choice === autoItem) {
					config.model = null;
				} else {
					config.model = choice.split(" — ")[0].trim();
				}
				saveConfig(config);
				updateStatus(ctx);
				const resolved = resolveAdvisorModel(ctx, config);
				ctx.ui.notify(`Advisor model: ${resolved ? modelKey(resolved) : config.model ?? "auto"}`, "info");
				return;
			}

			if (lower === "relay") {
				if (!pendingRelay) {
					ctx.ui.notify("No pending advisor question to relay.", "info");
					return;
				}
				const relay = pendingRelay;
				pendingRelay = null;
				dismissWidget(ctx);
				pi.sendMessage(
					{
						customType: "advisor-dialogue",
						content: [
							`[Advisor Question | model: ${relay.modelKey} | advisor_session: ${relay.sessionId}]`,
							relay.question,
							"",
							`Please inspect any needed context and reply by calling \`advisor\` with advisor_session="${relay.sessionId}".`,
						].join("\n"),
						display: true,
					},
					{ triggerTurn: true },
				);
				return;
			}

			// Manual consultation: /advisor <question>
			const model = resolveAdvisorModel(ctx, config);
			if (!model) {
				ctx.ui.notify("No advisor model available. Set one with /advisor model.", "error");
				return;
			}

			cmdController?.abort();
			cmdController = new AbortController();
			const controller = cmdController;

			updateStatus(ctx, "thinking…");
			try {
				const prompt = [
					`Recent session activity:\n${buildSnapshot(ctx, memoryNotes)}`,
					`User's request to Advisor:\n${input}`,
				].join("\n\n");
				const session = createSession(model, prompt);
				const { response, text } = await runAdvisorTurn(ctx, model, session, ADVISOR_SYSTEM_PROMPT, controller.signal);
				updateStatus(ctx);
				if (response.stopReason === "aborted" || controller.signal.aborted) return;

				const parsed = parseAdvisorReply(text);
				recordNote(parsed.kind === "question" ? "question" : "advice", session.id, text);
				if (parsed.kind === "question") {
					pendingRelay = { sessionId: session.id, question: parsed.body, modelKey: modelKey(model) };
				} else {
					pendingRelay = null;
				}

				const footer =
					parsed.kind === "question"
						? "(Advisor asked Main — run /advisor relay to let Main answer, or /advisor dismiss)"
						: "(dismiss with: /advisor dismiss)";

				if (ctx.hasUI) {
					ctx.ui.setWidget("advisor", [
						`── advisor (${modelKey(model)}): ${truncate(input, 80)} ──`,
						"",
						...wrap(parsed.kind === "question" ? `QUESTION: ${parsed.body}` : parsed.body),
						"",
						footer,
					]);
				} else {
					ctx.ui.notify(`advisor: ${truncate(parsed.body, 220)}`, "info");
				}
			} catch (err) {
				updateStatus(ctx);
				if (!controller.signal.aborted) {
					ctx.ui.notify(`advisor failed: ${err instanceof Error ? err.message : String(err)}`, "error");
				}
			}
		},
	});
}
