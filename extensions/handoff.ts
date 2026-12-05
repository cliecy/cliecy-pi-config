import type { Message } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { BorderedLoader, convertToLlm, serializeConversation } from "@earendil-works/pi-coding-agent";
import { completeAux, type AuxResult } from "./_shared/aux-llm.ts";

const SYSTEM_PROMPT = `You are a context transfer assistant. Given a conversation history and the user's goal for a new thread, generate a focused prompt that:

1. Summarizes relevant context from the conversation (decisions made, approaches taken, key findings)
2. Lists any relevant files that were discussed or modified
3. Clearly states the next task based on the user's goal
4. Is self-contained - the new thread should be able to proceed without the old conversation

Format your response as a prompt the user can send to start the new thread. Be concise but include all necessary context. Do not include any preamble like "Here's the prompt" - just output the prompt itself.

Example output format:
## Context
We've been working on X. Key decisions:
- Decision 1
- Decision 2

Files involved:
- path/to/file1.ts
- path/to/file2.ts

## Task
[Clear description of what to do next based on user's goal]`;

const DEFAULT_MAX_CHARS = 100_000;

function safeSliceStart(text: string, len: number): string {
	let s = text.slice(0, len);
	if (s.length > 0) {
		const last = s.charCodeAt(s.length - 1);
		if (last >= 0xd800 && last <= 0xdbff) s = s.slice(0, -1);
	}
	return s;
}

function safeSliceEnd(text: string, len: number): string {
	let s = text.slice(-len);
	if (s.length > 0) {
		const first = s.charCodeAt(0);
		if (first >= 0xdc00 && first <= 0xdfff) s = s.slice(1);
	}
	return s;
}

function clipConversation(text: string, contextWindow?: number): string {
	const limit =
		typeof contextWindow === "number" && Number.isFinite(contextWindow) && contextWindow > 0
			? Math.max(24_000, Math.min(200_000, Math.floor(contextWindow * 1.6)))
			: DEFAULT_MAX_CHARS;
	if (text.length <= limit) return text;
	const headLen = Math.floor(limit * 0.2);
	const tailLen = limit - headLen;
	return `${safeSliceStart(text, headLen)}\n\n…（中间过长，已省略 ${text.length - limit} 字符）…\n\n${safeSliceEnd(text, tailLen)}`;
}

export default function (pi: ExtensionAPI) {
	pi.registerCommand("handoff", {
		description: "生成交接摘要并开启新会话（主动缩减上下文）",
		handler: async (args, ctx) => {
			if (ctx.mode !== "tui") {
				ctx.ui.notify("handoff 需要交互模式（TUI）", "error");
				return;
			}

			if (!ctx.model) {
				ctx.ui.notify("未选择模型", "error");
				return;
			}

			const goal = args.trim() || "继续当前工作";
			const currentSessionFile = ctx.sessionManager.getSessionFile();

			const messages = ctx.sessionManager.buildSessionProjection().messages;
			if (messages.length === 0) {
				ctx.ui.notify("当前会话没有可交接的内容", "error");
				return;
			}

			const conversationText = clipConversation(
				serializeConversation(convertToLlm(messages)),
				ctx.model.contextWindow,
			);

			const result = await ctx.ui.custom<AuxResult>((tui, theme, _kb, done) => {
				const loader = new BorderedLoader(tui, theme, "正在生成交接摘要…");
				loader.onAbort = () => done({ ok: false, kind: "aborted", error: "已取消" });

				const userMessage: Message = {
					role: "user",
					content: [
						{
							type: "text",
							text: `## Conversation History\n\n${conversationText}\n\n## User's Goal for New Thread\n\n${goal}`,
						},
					],
					timestamp: Date.now(),
				};

				completeAux(
					ctx,
					ctx.model!,
					{ systemPrompt: SYSTEM_PROMPT, messages: [userMessage] },
					{ signal: loader.signal, maxTokens: 8192, retryMaxTokens: 16384, timeoutMs: 60_000 },
				).then(done);

				return loader;
			});

			if (!result.ok) {
				if (result.kind === "aborted") {
					ctx.ui.notify("已取消", "info");
				} else {
					ctx.ui.notify(`交接摘要生成失败：${result.error}`, "error");
				}
				return;
			}

			const editedPrompt = await ctx.ui.editor("编辑交接提示词", result.text);
			if (editedPrompt === undefined) {
				ctx.ui.notify("已取消", "info");
				return;
			}

			const newSessionResult = await ctx.newSession({
				parentSession: currentSessionFile,
				withSession: async (replacementCtx) => {
					replacementCtx.ui.setEditorText(editedPrompt);
					replacementCtx.ui.notify("交接就绪：确认提交即开始新会话。", "info");
				},
			});

			if (newSessionResult.cancelled) {
				ctx.ui.notify("新会话已取消", "info");
			}
		},
	});
}
