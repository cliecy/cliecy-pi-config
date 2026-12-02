/**
 * tokps - shows request-average tokens/second in the footer status area.
 *
 * - While streaming: estimated tokens (chars/4) divided by full request time.
 * - On completion: reported output tokens divided by Pi's recorded request duration.
 *
 * Both include time to first token: buffered delivery and hidden reasoning make
 * client-observed delta timing unsuitable for measuring model generation speed.
 * Loads automatically from ~/.pi/agent/extensions/ (use /reload to pick it up).
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const CHARS_PER_TOKEN = 4; // rough estimate for live display
const UPDATE_INTERVAL_MS = 200;
const MIN_LIVE_ELAPSED_MS = 1000;

export default function (pi: ExtensionAPI) {
	let startedAt: number | undefined;
	let chars = 0;
	let lastRender = 0;

	const fmt = (tokPerSec: number, estimated: boolean) => {
		const v = tokPerSec >= 100 ? Math.round(tokPerSec) : tokPerSec.toFixed(1);
		return `⚡ ${estimated ? "~" : ""}${v} tok/s avg`;
	};

	pi.on("session_start", (_event, ctx) => {
		startedAt = undefined;
		chars = 0;
		lastRender = 0;
		ctx.ui.setStatus("tokps", undefined);
	});

	pi.on("message_start", (event, ctx) => {
		if (event.message.role !== "assistant") return;
		// Some providers emit message_start only after waiting for the response.
		const timestamp = event.message.timestamp;
		const alreadyElapsed = Number.isFinite(timestamp) ? Math.max(0, Date.now() - timestamp) : 0;
		startedAt = performance.now() - alreadyElapsed;
		chars = 0;
		lastRender = startedAt;
		ctx.ui.setStatus("tokps", undefined);
	});

	pi.on("message_update", (event, ctx) => {
		if (startedAt === undefined) return;
		const ev = event.assistantMessageEvent;
		if (ev.type !== "text_delta" && ev.type !== "thinking_delta" && ev.type !== "toolcall_delta") return;
		if (!ev.delta.length) return;
		chars += ev.delta.length;

		const now = performance.now();
		const elapsedMs = now - startedAt;
		if (elapsedMs < MIN_LIVE_ELAPSED_MS || now - lastRender < UPDATE_INTERVAL_MS) return;
		lastRender = now;
		ctx.ui.setStatus("tokps", fmt((chars / CHARS_PER_TOKEN) / (elapsedMs / 1000), true));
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
		const tokens = reported ? output : chars / CHARS_PER_TOKEN;
		if (elapsedMs <= 0 || tokens <= 0) {
			ctx.ui.setStatus("tokps", undefined);
			return;
		}

		ctx.ui.setStatus("tokps", fmt(tokens / (elapsedMs / 1000), !reported));
	});
}
