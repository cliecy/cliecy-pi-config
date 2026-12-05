import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { UserMessage } from "@earendil-works/pi-ai";
import { completeAux } from "./_shared/aux-llm.ts";

const BTW_SYSTEM_PROMPT = `You are "btw", a quiet side-channel assistant inside the pi coding agent.

The user is watching the agent work on a task and fires a quick "by the way" question about what it is doing, why it made a choice, what an error means, etc. You never see the full conversation — only a compact snapshot of recent activity.

Rules:
- Answer briefly and directly (a few sentences at most, short bullets are fine).
- Ground your answer in the activity snapshot; say what you can infer and what you cannot know.
- Never issue instructions to the main agent and never promise actions; you are read-only commentary.
- Do not use markdown headers. Plain text only.`;

const MAX_ENTRIES = 30;
const MAX_BLOCK_CHARS = 700;
// Some gateways stream thinking even for models registered with reasoning: false.
const OUTPUT_BUDGET = 8192;
const RETRY_OUTPUT_BUDGET = 16384;
const WIDGET_WIDTH = 96;
const DISMISS_WORDS = new Set(["off", "clear", "dismiss", "close", "hide"]);

function truncate(text: string, max = MAX_BLOCK_CHARS): string {
	const t = text.replace(/\s+/g, " ").trim();
	return t.length > max ? t.slice(0, max) + "…" : t;
}

function buildSnapshot(ctx: ExtensionContext): string {
	const lines: string[] = [];
	lines.push(`cwd: ${ctx.cwd}`);
	lines.push(`agent state: ${ctx.isIdle() ? "idle" : "WORKING (streaming)"}`);
	if (ctx.model) lines.push(`model: ${ctx.model.id}`);
	lines.push("");

	try {
		const branch = ctx.sessionManager.getBranch();
		const recent = branch.slice(-MAX_ENTRIES);
		for (const entry of recent) {
			if (entry.type !== "message") continue;
			const msg = entry.message as any;
			if (!msg || typeof msg !== "object" || !("role" in msg)) continue;

			if (msg.role === "user") {
				const text = typeof msg.content === "string" ? msg.content : (msg.content ?? [])
					.filter((c: any) => c.type === "text")
					.map((c: any) => c.text)
					.join(" ");
				if (text.trim()) lines.push(`[user] ${truncate(text, 400)}`);
			} else if (msg.role === "assistant") {
				for (const c of msg.content ?? []) {
					if (c.type === "text" && c.text.trim()) {
						lines.push(`[assistant] ${truncate(c.text, 400)}`);
					} else if (c.type === "toolCall") {
						const args = JSON.stringify(c.arguments ?? c.input ?? {}).slice(0, 200);
						lines.push(`[tool call] ${c.name}(${args})`);
					}
				}
			} else if (msg.role === "toolResult") {
				const text = (msg.content ?? [])
					.filter((c: any) => c.type === "text")
					.map((c: any) => c.text)
					.join(" ");
				const name = (msg as any).toolName ?? (msg as any).toolCallId ?? "tool";
				lines.push(`[tool result: ${name}${(msg as any).isError ? " ERROR" : ""}] ${truncate(text, 300)}`);
			}
		}
	} catch {
	}

	return lines.join("\n");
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

export default function (pi: ExtensionAPI) {
	let seq = 0;
	let controller: AbortController | undefined;
	let widgetVisible = false;

	const dismiss = (ctx: ExtensionContext) => {
		controller?.abort();
		widgetVisible = false;
		if (ctx.hasUI) {
			ctx.ui.setWidget("btw", undefined);
			ctx.ui.setStatus("btw", undefined);
		}
	};

	const answer = async (question: string, ctx: ExtensionContext) => {
		if (!ctx.model) {
			ctx.ui.notify("btw: no model selected", "error");
			return;
		}

		controller?.abort();
		controller = new AbortController();
		const { signal } = controller;
		const id = seq + 1;
		seq = id;

		if (ctx.hasUI) ctx.ui.setStatus("btw", `thinking… (${question.slice(0, 40)})`);
		try {
			const userMessage: UserMessage = {
				role: "user",
				content: [{ type: "text", text: `Recent activity snapshot:\n${buildSnapshot(ctx)}\n\nUser's btw question: ${question}` }],
				timestamp: Date.now(),
			};

			const res = await completeAux(
				ctx,
				ctx.model,
				{ systemPrompt: BTW_SYSTEM_PROMPT, messages: [userMessage] },
				{ signal, maxTokens: OUTPUT_BUDGET, retryMaxTokens: RETRY_OUTPUT_BUDGET, timeoutMs: 45_000 },
			);
			if (signal.aborted || seq !== id) return;
			if (!res.ok) {
				if (res.kind !== "aborted") {
					ctx.ui.notify(`btw failed: ${res.error}`, "error");
				}
				return;
			}

			if (ctx.hasUI) {
				widgetVisible = true;
				ctx.ui.setWidget("btw", [
					`── btw: ${truncate(question, 110)} ──`,
					"",
					...wrap(res.text),
					"",
					"(dismiss with: btw off)",
				]);
			} else {
				ctx.ui.notify(`btw: ${truncate(res.text, 200)}`, "info");
			}
		} finally {
			if (seq === id && ctx.hasUI) ctx.ui.setStatus("btw", undefined);
		}
	};

	pi.on("input", async (event, ctx) => {
		const dismissMatch = event.text.match(/^\s*btw\s+(off|clear|dismiss|close|hide)\s*$/i);
		if (dismissMatch) {
			dismiss(ctx);
			return { action: "handled" };
		}
		// 仅拦截显式带冒号的 btw: / btw：，避免误吞 "btw remember to update the tests" 等正常指令
		const match = event.text.match(/^\s*btw\s*[:：]\s*(\S[\s\S]*?)\s*$/i);
		if (!match) return { action: "continue" };

		if (DISMISS_WORDS.has(match[1].toLowerCase())) {
			dismiss(ctx);
			return { action: "handled" };
		}

		void answer(match[1], ctx);
		return { action: "handled" };
	});

	pi.registerCommand("btw", {
		description: "Ask a side question about the current work (btw <question>); 'off' dismisses",
		handler: async (args, ctx) => {
			const question = args.trim();
			if (!question || DISMISS_WORDS.has(question.toLowerCase())) {
				if (widgetVisible || question) {
					dismiss(ctx);
				} else {
					ctx.ui.notify("Usage: /btw <question>", "info");
				}
				return;
			}
			void answer(question, ctx);
		},
	});

	pi.on("session_start", (_event, ctx) => {
		dismiss(ctx);
	});

	pi.on("session_shutdown", async () => {
		controller?.abort();
		widgetVisible = false;
	});
}
