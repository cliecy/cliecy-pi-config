/**
 * handoff.ts — 主动交接：把当前对话浓缩成一份「交接提示词」，开一个新会话
 *
 * 与 /compact 的区别：compaction 是有损压缩、留在原会话里；handoff 则是
 * 生成一份自包含的交接摘要（Context / 关键文件 / 下一步任务），然后创建
 * 新会话并把摘要放进编辑器，你确认或修改后提交即可无缝续上。
 *
 * 用法：
 *   /handoff 接着把团队版也实现了        ← 指定新会话的任务目标
 *   /handoff                            ← 不带参数时默认「继续当前工作」
 *
 * 流程：汇总当前分支消息（含已有 compaction 摘要）→ 当前模型生成交接提示词
 * → 编辑器里人工审校 → ctx.newSession() 开新会话并预填编辑器。
 * 生成长度可控（截断过长的工具输出），上下文装不下时用「尾部窗口」保重点。
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { type Message, uuidv7 } from "@earendil-works/pi-ai";
import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import { BorderedLoader, convertToLlm, serializeConversation } from "@earendil-works/pi-coding-agent";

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

/** 交给摘要模型的会话文本上限（字符），超出截尾，防止交接请求本身爆上下文 */
const MAX_CONVERSATION_CHARS = 100_000;

function entryToMessage(entry: SessionEntry): AgentMessage | undefined {
	if (entry.type === "message") {
		return entry.message;
	}
	if (entry.type === "compaction") {
		return {
			role: "compactionSummary",
			summary: entry.summary,
			tokensBefore: entry.tokensBefore,
			timestamp: new Date(entry.timestamp).getTime(),
		};
	}
	return undefined;
}

/**
 * 取当前分支上「对模型可见」的消息：若发生过 compaction，
 * 用最近一次摘要 + firstKeptEntryId 之后的原始消息，和 pi 重建上下文的方式一致。
 */
function getHandoffMessages(branch: SessionEntry[]): AgentMessage[] {
	let compactionIndex = -1;
	for (let i = branch.length - 1; i >= 0; i--) {
		if (branch[i].type === "compaction") {
			compactionIndex = i;
			break;
		}
	}
	if (compactionIndex < 0) {
		return branch.map(entryToMessage).filter((message) => message !== undefined);
	}

	const compaction = branch[compactionIndex];
	const firstKeptIndex =
		compaction.type === "compaction"
			? branch.findIndex((entry) => entry.id === compaction.firstKeptEntryId)
			: -1;
	const compactedBranch = [
		compaction,
		...(firstKeptIndex >= 0 ? branch.slice(firstKeptIndex, compactionIndex) : []),
		...branch.slice(compactionIndex + 1),
	];
	return compactedBranch.map(entryToMessage).filter((message) => message !== undefined);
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

			// 不带参数时默认延续当前工作
			const goal = args.trim() || "继续当前工作";
			const currentSessionFile = ctx.sessionManager.getSessionFile();

			const messages = getHandoffMessages(ctx.sessionManager.getBranch());
			if (messages.length === 0) {
				ctx.ui.notify("当前会话没有可交接的内容", "error");
				return;
			}

			let conversationText = serializeConversation(convertToLlm(messages));
			if (conversationText.length > MAX_CONVERSATION_CHARS) {
				conversationText = `…（前文过长，已截断）\n${conversationText.slice(-MAX_CONVERSATION_CHARS)}`;
			}

			// 生成 loading UI，模型回包后由 done() 带出
			const result = await ctx.ui.custom<string | null>((tui, theme, _kb, done) => {
				const loader = new BorderedLoader(tui, theme, "正在生成交接摘要…");
				loader.onAbort = () => done(null);

				const doGenerate = async () => {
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

					const response = await ctx.modelRegistry.complete(
						ctx.model!,
						{ systemPrompt: SYSTEM_PROMPT, messages: [userMessage] },
						{
							signal: loader.signal,
							cacheRetention: "none",
							sessionId: uuidv7(),
						},
					);

					if (response.stopReason === "aborted") {
						return null;
					}

					return response.content
						.filter((c): c is { type: "text"; text: string } => c.type === "text")
						.map((c) => c.text)
						.join("\n");
				};

				doGenerate()
					.then(done)
					.catch((err) => {
						console.error("交接摘要生成失败:", err);
						done(null);
					});

				return loader;
			});

			if (result === null) {
				ctx.ui.notify("已取消", "info");
				return;
			}

			// 人工审校：可改可清空，Esc 取消
			const editedPrompt = await ctx.ui.editor("编辑交接提示词", result);
			if (editedPrompt === undefined) {
				ctx.ui.notify("已取消", "info");
				return;
			}

			// 开新会话。切换成功后原 ctx 已失效，只能在 withSession 的 replacement ctx 里操作。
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
