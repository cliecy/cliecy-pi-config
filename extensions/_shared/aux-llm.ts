/**
 * _shared/aux-llm.ts — 辅助 LLM 请求公共封装
 *
 * 供 advisor / web-search / handoff / btw / auto-mode 等扩展复用：
 *   - 优先使用 streamSimple 并为推理模型传入 reasoning: "low"，降低思考耗时
 *   - 预留合理输出预算；若 stopReason === "length" 且正文为空，自动翻倍预算重试一次
 *   - 内置独立超时 AbortController，并与上游 ctx.signal 联动，严格区分用户中止与超时
 *   - 默认 cacheRetention: "none" + 独立 sessionId，不污染主会话 prompt cache
 *   - 统一判别联合返回值，杜绝吞错或把空文本伪装成正常回复
 */

import { randomUUID } from "node:crypto";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export interface AuxRequestOptions {
	signal?: AbortSignal;
	maxTokens?: number;
	retryMaxTokens?: number;
	timeoutMs?: number;
	reasoning?: "low" | "medium" | "high" | "none";
	cacheRetention?: "none" | "short" | "long";
	sessionId?: string;
}

export type AuxResult =
	| { ok: true; text: string; message: AssistantMessage }
	| { ok: false; kind: "aborted" | "timeout" | "error" | "empty"; error: string; message?: AssistantMessage };

const DEFAULT_MAX_TOKENS = 4096;
const DEFAULT_RETRY_MAX_TOKENS = 16384;
const DEFAULT_TIMEOUT_MS = 30_000;

export function safeMaxTokens(modelMax: unknown, desired: number): number {
	if (typeof modelMax === "number" && Number.isFinite(modelMax) && modelMax > 0) {
		return Math.min(Math.floor(modelMax), desired);
	}
	return desired;
}

export function extractAssistantText(message: AssistantMessage | undefined): string {
	if (!message || !Array.isArray(message.content)) return "";
	return message.content
		.filter((c): c is { type: "text"; text: string } => Boolean(c && c.type === "text" && typeof (c as any).text === "string"))
		.map(c => c.text)
		.join("\n")
		.trim();
}

export async function completeAux(
	ctx: Pick<ExtensionContext, "modelRegistry"> & { signal?: AbortSignal },
	model: Model<any>,
	context: { systemPrompt?: string; messages: any[] },
	opts: AuxRequestOptions = {},
): Promise<AuxResult> {
	const parentSignal = opts.signal ?? ctx.signal;
	if (parentSignal?.aborted) {
		return { ok: false, kind: "aborted", error: "请求已中止" };
	}

	const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const controller = new AbortController();
	let timedOut = false;
	const onParentAbort = () => controller.abort();
	parentSignal?.addEventListener("abort", onParentAbort, { once: true });
	const timer =
		timeoutMs > 0 && Number.isFinite(timeoutMs)
			? setTimeout(() => {
					timedOut = true;
					controller.abort();
				}, timeoutMs)
			: null;

	const initialBudget = safeMaxTokens(model.maxTokens, opts.maxTokens ?? DEFAULT_MAX_TOKENS);
	const retryBudget = safeMaxTokens(model.maxTokens, opts.retryMaxTokens ?? DEFAULT_RETRY_MAX_TOKENS);
	const sessionId = opts.sessionId ?? randomUUID();
	const cacheRetention = opts.cacheRetention ?? "none";
	const reasoning = opts.reasoning ?? (model.reasoning ? "low" : undefined);
	const registry = ctx.modelRegistry as any;

	const invoke = async (maxTokens: number): Promise<AssistantMessage> => {
		const callOpts: Record<string, unknown> = {
			signal: controller.signal,
			maxTokens,
			sessionId,
			cacheRetention,
			...(reasoning && reasoning !== "none" ? { reasoning } : {}),
		};
		if (typeof registry.streamSimple === "function") {
			return await registry.streamSimple(model, context, callOpts).result();
		}
		return await registry.complete(model, context, callOpts);
	};

	try {
		let maxTokens = initialBudget;
		while (true) {
			const reply = await invoke(maxTokens);
			if (timedOut) {
				return { ok: false, kind: "timeout", error: `请求超时（>${timeoutMs}ms）`, message: reply };
			}
			if (parentSignal?.aborted || reply.stopReason === "aborted") {
				return { ok: false, kind: "aborted", error: "请求已中止", message: reply };
			}
			if (reply.stopReason === "error") {
				const errText = (reply as any).errorMessage || extractAssistantText(reply) || "模型请求失败";
				return { ok: false, kind: "error", error: String(errText), message: reply };
			}
			const text = extractAssistantText(reply);
			if (text) {
				return { ok: true, text, message: reply };
			}
			if (reply.stopReason === "length" && maxTokens < retryBudget) {
				maxTokens = retryBudget;
				continue;
			}
			const reason =
				reply.stopReason === "length"
					? "模型输出达到 token 上限但未产生正文（可能全部用于思考）"
					: "模型未返回文本内容";
			return { ok: false, kind: "empty", error: reason, message: reply };
		}
	} catch (err) {
		if (timedOut) {
			return { ok: false, kind: "timeout", error: `请求超时（>${timeoutMs}ms）` };
		}
		if (parentSignal?.aborted) {
			return { ok: false, kind: "aborted", error: "请求已中止" };
		}
		return {
			ok: false,
			kind: "error",
			error: err instanceof Error ? err.message : String(err),
		};
	} finally {
		if (timer) clearTimeout(timer);
		parentSignal?.removeEventListener("abort", onParentAbort);
	}
}
