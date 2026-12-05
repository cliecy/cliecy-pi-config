import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const ASCII_CHARS_PER_TOKEN = 4;
const CJK_CHARS_PER_TOKEN = 1.5;
const UPDATE_INTERVAL_MS = 200;
const MIN_LIVE_ELAPSED_MS = 1000;

function estimateDeltaTokens(delta: string): number {
	let cjk = 0;
	for (let i = 0; i < delta.length; i++) {
		const code = delta.charCodeAt(i);
		if (
			(code >= 0x3000 && code <= 0x9fff) ||
			(code >= 0xac00 && code <= 0xd7af) ||
			(code >= 0xf900 && code <= 0xfaff) ||
			(code >= 0xff00 && code <= 0xffef)
		) {
			cjk += 1;
		}
	}
	const ascii = delta.length - cjk;
	return ascii / ASCII_CHARS_PER_TOKEN + cjk / CJK_CHARS_PER_TOKEN;
}

export default function (pi: ExtensionAPI) {
	let startedAt: number | undefined;
	let estimatedTokens = 0;
	let lastRender = 0;

	const fmt = (tokPerSec: number, estimated: boolean) => {
		const v = tokPerSec >= 100 ? Math.round(tokPerSec) : tokPerSec.toFixed(1);
		return `⚡ ${estimated ? "~" : ""}${v} tok/s avg`;
	};

	const setStatus = (ctx: ExtensionContext, value: string | undefined) => {
		if (ctx.hasUI !== false) ctx.ui.setStatus("tokps", value);
	};

	const reset = (_event: unknown, ctx: ExtensionContext) => {
		startedAt = undefined;
		estimatedTokens = 0;
		lastRender = 0;
		setStatus(ctx, undefined);
	};

	pi.on("session_start", reset);
	pi.on("session_tree", reset);

	pi.on("message_start", (event, ctx) => {
		if (event.message.role !== "assistant") return;
		const timestamp = event.message.timestamp;
		const alreadyElapsed = Number.isFinite(timestamp) ? Math.max(0, Date.now() - timestamp) : 0;
		startedAt = performance.now() - alreadyElapsed;
		estimatedTokens = 0;
		lastRender = startedAt;
		setStatus(ctx, undefined);
	});

	pi.on("message_update", (event, ctx) => {
		if (startedAt === undefined) return;
		const ev = event.assistantMessageEvent;
		if (ev.type !== "text_delta" && ev.type !== "thinking_delta" && ev.type !== "toolcall_delta") return;
		if (!ev.delta.length) return;
		estimatedTokens += estimateDeltaTokens(ev.delta);

		const now = performance.now();
		const elapsedMs = now - startedAt;
		if (elapsedMs < MIN_LIVE_ELAPSED_MS || now - lastRender < UPDATE_INTERVAL_MS) return;
		lastRender = now;
		setStatus(ctx, fmt(estimatedTokens / (elapsedMs / 1000), true));
	});

	pi.on("message_end", (event, ctx) => {
		if (event.message.role !== "assistant") return;
		const measuredMs = startedAt === undefined ? 0 : performance.now() - startedAt;
		startedAt = undefined;
		const durationMs = event.message.durationMs;
		const elapsedMs = typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs > 0
			? durationMs
			: measuredMs;
		const output = event.message.usage?.output;
		const reported = typeof output === "number" && Number.isFinite(output) && output > 0;
		const tokens = reported ? output : estimatedTokens;
		if (elapsedMs <= 0 || tokens <= 0) {
			setStatus(ctx, undefined);
			return;
		}

		setStatus(ctx, fmt(tokens / (elapsedMs / 1000), !reported));
	});
}
