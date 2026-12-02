/**
 * smart-context.ts — 动态上下文发现 + 80% 阈值压缩 + 可配置摘要模型
 *
 * 解决的问题：
 *   pi 只认 models.json 里的 contextWindow（缺失时硬编码兜底 128000），
 *   从不读上游 /v1/models 的 context_length / max_model_len；
 *   magpie 代理还会把 llmhub 部署的该字段丢成 null。
 *
 * 本插件做三件事：
 *   1. 动态发现：从上游探测真实 context window（magpie → llmhub 直连回退），
 *      结果缓存到磁盘（TTL 6h），并自动修正 models.json 里缺失/仍为
 *      128000 兜底值的 contextWindow（写前备份）。
 *   2. 80% 主动压缩：agent_settled 时若上下文 ≥ 80% × 有效窗口，主动 ctx.compact()。
 *      （有效窗口 = max(探测值, models.json 配置值)）
 *   3. 摘要模型可配置：默认不配置偏好 —— 压缩时返回 undefined，走 pi 默认压缩
 *      （当前模型自己给自己 compact）。可用 /smartctx summarizer <模型前缀> 持久化
 *      一个偏好摘要模型；压缩时先探测其可用性（在运行、窗口装得下），请求带 5 分钟
 *      超时；未配置、失败、装不下或未运行一律回落默认压缩。overflow 时同样处理，绝不取消。
 *
 * 另：pi 因 contextWindow 过期而过早触发 threshold 压缩时（< 80% × 探测窗口），
 *     取消该次并等本插件在正确阈值触发。
 *
 * 命令：
 *   /smartctx           查看当前模型的探测结果、阈值、用量与摘要模型
 *   /smartctx-refresh   强制重新探测并尝试修正 models.json
 *   /smartctx summarizer <模型前缀|off>  设置/清除偏好摘要模型（默认 = 当前模型自己压缩）
 */

import { uuidv7 } from "@earendil-works/pi-ai";
import type { Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { convertToLlm, serializeConversation } from "@earendil-works/pi-coding-agent";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// ---------- 配置 ----------

/** 压缩触发阈值：上下文占用达到有效窗口的该比例时压缩 */
const COMPACT_THRESHOLD = 0.8;
/** 探测结果磁盘缓存 TTL */
const DISCOVERY_TTL_MS = 6 * 60 * 60 * 1000;
/** 摘要请求的输出 token 预算上限 */
const SUMMARY_MAX_TOKENS = 8192;
/** 摘要输入之外需预留的 token（给输出留空间） */
const SUMMARY_HEADROOM = 2048;
/** 推理模型的摘要输出预算（思考内容也计入输出，需要更大） */
const SUMMARY_MAX_TOKENS_REASONING = 24576;
/** 摘要请求整体超时；超时回落默认压缩 */
const SUMMARY_TIMEOUT_MS = 5 * 60 * 1000;
/** llmhub 直连地址（模型 id 需去掉 "llmhub/" 前缀查询） */
/** llmhub 直连地址（模型 id 需去掉 "llmhub/" 前缀查询）。
 * 默认本机回环；自建/内网服务请设环境变量 LLMHUB_BASES（逗号分隔多个），
 * 空项会被过滤，列表为空则回落默认值。 */
const LLMHUB_BASES: string[] = (() => {
	const raw = (process.env.LLMHUB_BASES ?? "http://127.0.0.1:7860/v1")
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
	return raw.length ? raw : ["http://127.0.0.1:7860/v1"];
})();
/** pi 的 models.json 中表示「没配、落兜底」的值 */
const STALE_DEFAULT_WINDOW = 128000;

const AGENT_DIR = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
const CACHE_FILE = path.join(AGENT_DIR, "cache", "context-discovery.json");
const MODELS_JSON = path.join(AGENT_DIR, "models.json");
const BACKUP_JSON = path.join(AGENT_DIR, "models.json.before-smartctx");
/** 偏好摘要模型设置（/smartctx summarizer 持久化） */
const SETTINGS_FILE = path.join(AGENT_DIR, "cache", "smart-context-settings.json");

// ---------- 探测缓存 ----------

type CacheEntry = { window: number; at: number; running?: boolean };
type Discovery = { window: number; running?: boolean } | null;
let discoveryCache: Record<string, CacheEntry> = {};

function loadCache() {
	try {
		discoveryCache = JSON.parse(fs.readFileSync(CACHE_FILE, "utf8"));
	} catch {
		discoveryCache = {};
	}
}
function saveCache() {
	try {
		fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
		fs.writeFileSync(CACHE_FILE, JSON.stringify(discoveryCache, null, 2));
	} catch {
		/* 缓存写失败不影响功能 */
	}
}

// ---------- 摘要模型设置（持久化） ----------

type SmartSettings = { summarizerModel?: string | null };
let settings: SmartSettings = {};

function loadSettings() {
	try {
		settings = JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8"));
	} catch {
		settings = {};
	}
}
function saveSettings() {
	try {
		fs.mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true });
		fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2) + "\n");
	} catch {
		/* 设置写失败不影响功能 */
	}
}
const cacheKey = (m: { provider: string; id: string }) => `${m.provider}/${m.id}`;

// ---------- 上游探测 ----------

function firstPositive(...vals: unknown[]): number | null {
	for (const v of vals) {
		const n = Number(v);
		if (Number.isFinite(n) && n > 0) return n;
	}
	return null;
}

function extractWindow(entry: any): { window: number; running?: boolean } | null {
	if (!entry || typeof entry !== "object") return null;
	const window = firstPositive(
		entry.context_length,
		entry.max_model_len,
		entry.context_window,
		entry.max_input_tokens,
	);
	if (!window) return null;
	// running: true/false；上游不报状态字段时为 undefined（不惩罚）
	const status = String(entry.status ?? entry.state ?? "").toLowerCase();
	const running =
		status === ""
			? undefined
			: ["running", "ready", "loaded", "online", "active"].includes(status);
	return { window, running };
}

/** 从 /v1/models 响应里找出目标模型的条目 */
function pickEntry(data: any, modelId: string): any {
	const list: any[] = Array.isArray(data?.data)
		? data.data
		: Array.isArray(data)
			? data
			: data && typeof data === "object"
				? [data]
				: [];
	const bare = modelId.replace(/^llmhub\//, "");
	return (
		list.find((m) => typeof m?.id === "string" && m.id.length > 0 && m.id === modelId) ??
		list.find((m) => typeof m?.id === "string" && m.id.length > 0 && m.id === bare) ??
		list.find((m) => typeof m?.id === "string" && m.id.length > 0 && modelId.endsWith(`/${m.id}`)) ??
		null
	);
}

async function fetchJson(url: string, headers: Record<string, string>): Promise<any> {
	const res = await fetch(url, { headers, signal: AbortSignal.timeout(8000) });
	if (!res.ok) throw new Error(`HTTP ${res.status}`);
	return res.json();
}

let cachedProviderKeys: Record<string, string> | null = null;

/** provider 的 apiKey（懒加载读 models.json；无则空） */
function providerApiKey(provider: string): string {
	if (!cachedProviderKeys) {
		cachedProviderKeys = {};
		try {
			const conf = JSON.parse(fs.readFileSync(MODELS_JSON, "utf8"));
			for (const [k, v] of Object.entries<any>(conf?.providers ?? {})) {
				if (v?.apiKey) cachedProviderKeys[k] = String(v.apiKey);
			}
		} catch {
			/* ignore */
		}
	}
	return cachedProviderKeys[provider] ?? "";
}

async function resolveAuthHeaders(model: Model<any>, ctx?: any): Promise<Record<string, string>> {
	try {
		const resolved = await ctx?.modelRegistry?.getApiKeyAndHeaders?.(model);
		if (resolved?.ok) {
			const headers: Record<string, string> = { ...(resolved.headers ?? {}) };
			const hasAuth = Object.keys(headers).some((k) => k.toLowerCase() === "authorization");
			if (resolved.apiKey && !hasAuth) {
				headers.Authorization = `Bearer ${resolved.apiKey}`;
			}
			return headers;
		}
	} catch {
		/* 回落读 models.json */
	}
	const key = providerApiKey(model.provider);
	return key ? { Authorization: `Bearer ${key}` } : {};
}

/**
 * 探测一个模型的真实 context window（附带运行状态，llmhub 返回 status 字段时可得）。
 * 链路：代理 /v1/models/<id> → 代理 /v1/models → llmhub 直连（llmhub/ 前缀模型）。
 */
async function discoverWindow(model: Model<any>, force = false, ctx?: any): Promise<Discovery> {
	const key = cacheKey(model);
	const hit = discoveryCache[key];
	if (!force && hit && Date.now() - hit.at < DISCOVERY_TTL_MS)
		return { window: hit.window, running: hit.running };

	const headers = await resolveAuthHeaders(model, ctx);
	const base = (model.baseUrl ?? "").replace(/\/+$/, "");
	const tries: Array<() => Promise<any>> = [];

	if (base) {
		tries.push(() => fetchJson(`${base}/models/${encodeURIComponent(model.id)}`, headers));
		tries.push(() => fetchJson(`${base}/models`, headers));
	}
	if (model.id.startsWith("llmhub/")) {
		const bare = model.id.slice("llmhub/".length);
		for (const hub of LLMHUB_BASES) {
			tries.push(() => fetchJson(`${hub}/models/${encodeURIComponent(bare)}`, {}));
			tries.push(() => fetchJson(`${hub}/models`, {}));
		}
	}

	for (const tryFetch of tries) {
		try {
			const found = extractWindow(pickEntry(await tryFetch(), model.id));
			if (found) {
				discoveryCache[key] = { ...found, at: Date.now() };
				saveCache();
				return found;
			}
		} catch {
			/* 换下一链路 */
		}
	}
	return hit ? { window: hit.window, running: hit.running } : null; // 全失败时退回旧缓存（哪怕过期）
}

/** 有效窗口 = 探测值 ?? models.json 配置值，都无则 null */
async function effectiveWindow(model: Model<any>, force = false, ctx?: any): Promise<number | null> {
	const discovered = (await discoverWindow(model, force, ctx))?.window ?? null;
	const configured = Number(model.contextWindow) > 0 ? Number(model.contextWindow) : null;
	return discovered ?? configured;
}

// ---------- models.json 自动修正 ----------

const fixedThisSession = new Set<string>();

type Notify = (text: string, level?: "info" | "warning" | "error") => void;

async function maybeFixModelsJson(model: Model<any>, notify: Notify, ctx?: any) {
	const key = cacheKey(model);
	if (fixedThisSession.has(key)) return;
	const discovered = (await discoverWindow(model, false, ctx))?.window;
	if (!discovered) return;
	fixedThisSession.add(key);

	let conf: any;
	try {
		conf = JSON.parse(fs.readFileSync(MODELS_JSON, "utf8"));
	} catch {
		return;
	}
	const entry = conf?.providers?.[model.provider]?.models?.find((m: any) => m?.id === model.id);
	if (!entry) return;

	if (entry.contextWindow != null && entry.contextWindow !== STALE_DEFAULT_WINDOW) {
		if (entry.contextWindow !== discovered) {
			notify(
				`[smart-context] ${model.id}: models.json 手填值 ${entry.contextWindow} ≠ 上游探测值 ${discovered}，尊重手填值未改动`,
				"warning",
			);
		}
		return;
	}

	try {
		if (!fs.existsSync(BACKUP_JSON)) fs.copyFileSync(MODELS_JSON, BACKUP_JSON);
		entry.contextWindow = discovered;
		if (entry.maxTokens == null) entry.maxTokens = Math.min(discovered, 131072);
		fs.writeFileSync(MODELS_JSON, JSON.stringify(conf, null, 2) + "\n");
		cachedProviderKeys = null;
		let refreshed = false;
		try {
			await ctx?.modelRegistry?.refresh?.();
			if (typeof model === "object" && model !== null) {
				(model as any).contextWindow = discovered;
			}
			refreshed = true;
		} catch {
			/* 刷新失败不阻断，重启生效 */
		}
		notify(
			`已将 ${model.id} 的 contextWindow 修正为 ${discovered}（备份: models.json.before-smartctx，${refreshed ? "已热更新生效" : "重启 pi 生效"}）`,
		);
	} catch (e) {
		notify(`写入 models.json 失败: ${e instanceof Error ? e.message : e}`, "error");
	}
}

// ---------- 可配置摘要模型（默认：不配置 = 当前模型自己压缩） ----------

interface SummarizerCandidate {
	model: Model<any>;
	win: number | null; // 探测/配置得到的有效窗口；null = 未知
	via: string;
}

/** 注册表里的全部 chat 模型 */
async function chatModels(ctx: any): Promise<Model<any>[]> {
	return (((await ctx.modelRegistry?.getAvailableOfType?.("chat")) ??
		ctx.modelRegistry?.getModelsOfType?.("chat") ??
		[]) as Model<any>[]);
}

/** 解析偏好摘要模型。null = 未配置（走默认压缩）；skip = 配了但当前不可用 */
async function resolveSummarizer(
	ctx: any,
	tokensBefore: number,
): Promise<{ cand: SummarizerCandidate } | { skip: string; via: string } | null> {
	const pref = settings.summarizerModel?.trim();
	if (!pref) return null;
	const all = await chatModels(ctx);
	const model =
		all.find((m) => `${m.provider}/${m.id}` === pref) ??
		all.find((m) => m.id === pref) ??
		all.find((m) => `${m.provider}/${m.id}`.endsWith(pref));
	if (!model) return { skip: "模型注册表中已不存在", via: pref };
	const via = `${model.provider}/${model.id}`;
	const d = await discoverWindow(model, false, ctx).catch(() => null);
	const cfgWin = Number(model.contextWindow);
	const fallbackWin =
		Number.isFinite(cfgWin) && cfgWin > 0 && cfgWin !== STALE_DEFAULT_WINDOW ? cfgWin : null;
	const win = d?.window ?? fallbackWin;
	if (d?.running === false) return { skip: "上游显示该副本未运行（stopped）", via };
	// 摘要提示词 = 序列化对话 + 系统指令 + 文件清单，比 tokensBefore 多占一些，多留 2k 余量
	const needed = tokensBefore + SUMMARY_HEADROOM + 2048;
	if (win != null && win < needed)
		return { skip: `窗口装不下（约需 ${needed.toLocaleString()} tok，有效 ${win.toLocaleString()}）`, via };
	return { cand: { model, win, via }, via };
}

const SUMMARY_SYSTEM_PROMPT = `You are a conversation summarizer for a coding agent session. Produce a summary in exactly this markdown structure (omit sections with nothing to say; keep every concrete detail an agent needs to continue the work):

## Goal
## Constraints & Preferences
## Progress
### Done
### In Progress
### Blocked
## Key Decisions
## Next Steps
## Critical Context

Rules:
- Preserve exact file paths, commands, error messages, and technical values.
- The summary replaces the summarized conversation span; later turns stay verbatim, so focus on what happened before them.
- Be thorough but concise.`;

async function summarizeWithPreferred(
	ctx: any,
	preparation: any,
	customInstructions: string | undefined,
	signal: AbortSignal | undefined,
): Promise<{ summary: string; usage: any; via: string } | { skip: string; via: string } | null> {
	const resolved = await resolveSummarizer(ctx, preparation.tokensBefore);
	if (!resolved) return null; // 未配置偏好 → 默认压缩
	if (!("cand" in resolved)) return resolved;
	const cand = resolved.cand;

	const { messagesToSummarize, turnPrefixMessages, previousSummary, tokensBefore, fileOps } =
		preparation;
	const focus = customInstructions?.trim()
		? `\n\nUser-provided focus for this summary (honor it):
${customInstructions.trim()}`
		: "";

	const conversationText = serializeConversation(
		convertToLlm([...messagesToSummarize, ...(turnPrefixMessages ?? [])]),
	);

	const fileLines: string[] = [];
	const ops = fileOps ?? { read: new Set(), written: new Set(), edited: new Set() };
	if (ops.read?.size) fileLines.push(`<read-files>\n${[...ops.read].join("\n")}\n</read-files>`);
	if (ops.written?.size || ops.edited?.size) {
		fileLines.push(
			`<modified-files>\n${[...(ops.written ?? []), ...(ops.edited ?? [])].join("\n")}\n</modified-files>`,
		);
	}

	const previousContext = previousSummary
		? `\n\nPrevious compaction summary (update it rather than starting from scratch):\n${previousSummary}`
		: "";

	const messages = [
		{
			role: "user" as const,
			content: [
				{
					type: "text" as const,
					text: `${SUMMARY_SYSTEM_PROMPT}${previousContext}${focus}

<conversation>
${conversationText}
</conversation>
${fileLines.join("\n")}`,
				},
			],
			timestamp: Date.now(),
		} as any,
	];

	// 推理模型把预算烧在思考上，给更大的输出空间；上限不超过模型 maxTokens 与剩余窗口
	const reasoning = Boolean((cand.model as any).reasoning);
	const modelMax = Number(cand.model.maxTokens);
	const budget = Math.min(
		reasoning ? SUMMARY_MAX_TOKENS_REASONING : SUMMARY_MAX_TOKENS,
		Number.isFinite(modelMax) && modelMax > 0 ? modelMax : Number.POSITIVE_INFINITY,
	);
	const maxTokens =
		cand.win != null ? Math.min(budget, Math.max(1024, cand.win - tokensBefore - 1024)) : budget;

	// 整体超时：超时/失败静默回落默认压缩；用户取消交给 pi 处理
	const timeoutSignal = AbortSignal.timeout(SUMMARY_TIMEOUT_MS);
	const callSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
	try {
		const response = await ctx.modelRegistry.complete(
			cand.model,
			{ messages },
			{ maxTokens, signal: callSignal, cacheRetention: "none", sessionId: uuidv7() },
		);
		const summary = (response?.content ?? [])
			.filter((c: any): c is { type: "text"; text: string } => c.type === "text")
			.map((c: any) => c.text)
			.join("\n")
			.trim();
		if (summary) return { summary, usage: response?.usage, via: cand.via };
		return { skip: "摘要模型返回了空内容（可能预算被推理耗尽）", via: cand.via };
	} catch (e) {
		if (signal?.aborted) return null;
		return { skip: `摘要请求失败: ${e instanceof Error ? e.message : e}`, via: cand.via };
	}
}

// ---------- /smartctx summarizer 子命令 ----------

async function summarizerSubcommand(args: string[], ctx: any) {
	const sub = args[0];
	if (!sub) {
		const cur = settings.summarizerModel || "未设置（默认：当前模型自己压缩）";
		if (!settings.summarizerModel)
			return ctx.ui.notify(`摘要模型: ${cur}\n用法: /smartctx summarizer <模型前缀|off>`, "info");
		const resolved = await resolveSummarizer(ctx, 0);
		if (!resolved) return ctx.ui.notify(`摘要模型: ${cur}`, "info");
		if (!("cand" in resolved))
			return ctx.ui.notify(`摘要模型: ${cur}\n当前不可用: ${resolved.skip}`, "warning");
		return ctx.ui.notify(
			`摘要模型: ${resolved.cand.via}\n窗口: ${resolved.cand.win?.toLocaleString() ?? "未知"}`,
			"info",
		);
	}
	if (sub === "off" || sub === "none") {
		settings.summarizerModel = null;
		saveSettings();
		return ctx.ui.notify("已清除偏好摘要模型：压缩时由当前模型自己生成摘要", "info");
	}
	const pref = sub.toLowerCase();
	const all = await chatModels(ctx);
	const matches = all.filter((m) => `${m.provider}/${m.id}`.toLowerCase().includes(pref));
	if (matches.length === 0)
		return ctx.ui.notify(`没有匹配「${sub}」的 chat 模型。/model 可查看模型列表`, "warning");
	if (matches.length > 1)
		return ctx.ui.notify(
			`「${sub}」匹配到 ${matches.length} 个模型，请更精确:\n  ${matches
				.map((m) => `${m.provider}/${m.id}`)
				.join("\n  ")}`,
			"warning",
		);
	const m = matches[0];
	settings.summarizerModel = `${m.provider}/${m.id}`;
	saveSettings();
	const d = await discoverWindow(m, false, ctx).catch(() => null);
	ctx.ui.notify(
		`摘要模型已设为 ${m.provider}/${m.id}` +
			(d?.window
				? `（窗口 ${d.window.toLocaleString()}${d.running === false ? "，注意：当前未运行" : ""}）`
				: ""),
		d?.running === false ? "warning" : "info",
	);
}

// ---------- 插件主体 ----------

export default function (pi: ExtensionAPI) {
	let compactInFlight = false;
	let lastDeferredNotify = 0;

	loadCache();
	loadSettings();

	// 会话启动：预热探测 + 修正 models.json
	pi.on("session_start", async (_event, ctx) => {
		compactInFlight = false;
		const model = ctx.model;
		if (model)
			await maybeFixModelsJson(model, (text, level = "info") => ctx.ui.notify(text, level), ctx);
	});

	// 会中切换模型：探测并尝试修正 models.json
	pi.on("model_select", async (event, ctx) => {
		if (event.model)
			await maybeFixModelsJson(
				event.model,
				(text, level = "info") => ctx.ui.notify(text, level),
				ctx,
			);
	});

	pi.on("session_shutdown", () => {
		compactInFlight = false;
	});

	// 空闲时按 80% 阈值主动触发压缩
	pi.on("agent_settled", async (event, ctx) => {
		if (event.aborted) return;
		const model = ctx.model;
		if (!model || compactInFlight) return;
		const usage = ctx.getContextUsage?.();
		if (!usage?.tokens) return;

		const win = await effectiveWindow(model, false, ctx);
		if (!win) return;

		if (usage.tokens >= COMPACT_THRESHOLD * win) {
			compactInFlight = true;
			try {
				ctx.ui.notify(
					`上下文 ${usage.tokens.toLocaleString()} ≥ ${(COMPACT_THRESHOLD * 100).toFixed(0)}% × ${win.toLocaleString()}，开始压缩…`,
					"info",
				);
				ctx.compact({
					onComplete: () => {
						compactInFlight = false;
					},
					onError: () => {
						compactInFlight = false;
					},
				});
			} catch {
				compactInFlight = false;
			}
		}
	});

	// 压缩结束/失败后复位
	pi.on("session_compact", () => {
		compactInFlight = false;
	});
	pi.on("session_compact_failed", () => {
		compactInFlight = false;
	});

	// 摘要生成：偏好模型（若配置）优先，失败/未配置回落默认
	pi.on("session_before_compact", async (event, ctx) => {
		const { preparation, reason, customInstructions, signal } = event;
		const model = ctx.model;
		if (!model) return;

		const configured = Number(model.contextWindow) > 0 ? Number(model.contextWindow) : null;
		const discovered = (await discoverWindow(model, false, ctx))?.window ?? null;

		// pi 因过期的 contextWindow（如 128k 兜底）过早触发 threshold 压缩 → 推迟
		if (
			reason === "threshold" &&
			discovered &&
			configured &&
			discovered > configured &&
			preparation.tokensBefore < COMPACT_THRESHOLD * discovered
		) {
			const now = Date.now();
			if (now - lastDeferredNotify > 5 * 60 * 1000) {
				lastDeferredNotify = now;
				ctx.ui.notify(
					`[smart-context] 已推迟过早的压缩：${preparation.tokensBefore.toLocaleString()} tok < ${(COMPACT_THRESHOLD * 100).toFixed(0)}% × 探测窗口 ${discovered.toLocaleString()}（models.json 里还是 ${configured.toLocaleString()}，重启 pi 或运行 /smartctx-refresh 修正）`,
					"info",
				);
			}
			return { cancel: true };
		}

		const pref = settings.summarizerModel?.trim();
		ctx.ui.notify(
			`压缩（${reason}）：${preparation.tokensBefore.toLocaleString()} tok，${pref ? `用偏好摘要模型 ${pref} 生成摘要…` : "由当前模型生成摘要（默认）"}`,
			"info",
		);

		const result = await summarizeWithPreferred(ctx, preparation, customInstructions, signal);
		if (signal?.aborted) return undefined; // 取消时不回落、也不追加提示
		if (result && "summary" in result) {
			ctx.ui.notify(`摘要由 ${result.via} 生成`, "info");
			return {
				compaction: {
					summary: result.summary,
					firstKeptEntryId: preparation.firstKeptEntryId,
					tokensBefore: preparation.tokensBefore,
					usage: result.usage,
					details: { summarizer: result.via, reason, threshold: COMPACT_THRESHOLD },
				},
			};
		}
		if (result)
			ctx.ui.notify(
				`偏好摘要模型 ${result.via} 不可用（${result.skip}），回落默认压缩（当前模型自己 compact）`,
				"warning",
			);
		return undefined; // 未配置偏好或不可用 → 默认压缩
	});

	// /smartctx — 查看/设置状态
	pi.registerCommand("smartctx", {
		description: "上下文探测/压缩状态；summarizer <模型前缀|off> 设置偏好摘要模型",
		handler: async (args: string, ctx) => {
			const argv = (args || "").trim().split(/\s+/).filter(Boolean);
			if (argv[0] === "summarizer") return summarizerSubcommand(argv.slice(1), ctx);

			const model = ctx.model;
			if (!model) return ctx.ui.notify("无活动模型", "warning");
			const usage = ctx.getContextUsage?.();
			const configured = Number(model.contextWindow) > 0 ? Number(model.contextWindow) : null;
			const discovered = (await discoverWindow(model, false, ctx))?.window;
			const effective = discovered ?? configured;

			const lines = [
				`模型: ${model.provider}/${model.id}`,
				`models.json 配置窗口: ${configured?.toLocaleString() ?? "未配置(兜底128k)"}`,
				`上游探测窗口: ${discovered?.toLocaleString() ?? "探测失败"}`,
				`有效窗口: ${effective?.toLocaleString() ?? "?"}`,
				`压缩阈值: ${(COMPACT_THRESHOLD * 100).toFixed(0)}% = ${effective ? Math.round(COMPACT_THRESHOLD * effective).toLocaleString() : "?"} tok`,
				`当前用量: ${usage?.tokens?.toLocaleString() ?? "?"} tok (${usage?.percent != null ? usage.percent.toFixed(1) : "?"}%)`,
				`摘要模型: ${settings.summarizerModel || "未设置（默认：当前模型自己压缩）"}`,
			];
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});

	// /smartctx-refresh — 强制重新探测
	pi.registerCommand("smartctx-refresh", {
		description: "强制重新探测上游 context window 并尝试修正 models.json",
		handler: async (_args, ctx) => {
			const model = ctx.model;
			if (!model) return ctx.ui.notify("无活动模型", "warning");
			fixedThisSession.delete(cacheKey(model));
			const found = await discoverWindow(model, true, ctx);
			if (found?.window) {
				await maybeFixModelsJson(
					model,
					(text, level = "info") => ctx.ui.notify(text, level),
					ctx,
				);
				ctx.ui.notify(`重新探测成功：${model.id} → ${found.window.toLocaleString()} tok${found.running === false ? "（部署未运行）" : ""}`, "info");
			} else {
				ctx.ui.notify(`重新探测失败：所有上游链路均未返回窗口字段`, "warning");
			}
		},
	});
}
