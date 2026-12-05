/**
 * _shared/aux-llm.ts 单元测试：推理预算、length 空正文翻倍重试、超时与错误分类。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { completeAux, safeMaxTokens } from "../extensions/_shared/aux-llm.ts";

test("safeMaxTokens 防止缺失或非法 maxTokens 变成 NaN", () => {
	assert.equal(safeMaxTokens(undefined, 4096), 4096);
	assert.equal(safeMaxTokens(0, 4096), 4096);
	assert.equal(safeMaxTokens(Number.NaN, 4096), 4096);
	assert.equal(safeMaxTokens(2048, 4096), 2048);
});

test("completeAux 在 length 空正文时自动翻倍预算重试并透传 low reasoning", async () => {
	const seen = [];
	const replies = [
		{ stopReason: "length", content: [{ type: "thinking", thinking: "deep thought" }] },
		{ stopReason: "stop", content: [{ type: "text", text: "final answer" }] },
	];
	const ctx = {
		modelRegistry: {
			streamSimple: (_m, _c, opts) => {
				seen.push(opts);
				return { result: async () => replies.shift() };
			},
		},
	};
	const res = await completeAux(
		ctx,
		{ provider: "magpie", id: "qwen4", reasoning: true, maxTokens: 32768 },
		{ systemPrompt: "sys", messages: [] },
		{ maxTokens: 4096, retryMaxTokens: 16384 },
	);
	assert.equal(res.ok, true);
	if (res.ok) assert.equal(res.text, "final answer");
	assert.equal(seen.length, 2);
	assert.equal(seen[0].maxTokens, 4096);
	assert.equal(seen[0].reasoning, "low");
	assert.equal(seen[1].maxTokens, 16384);
});

test("completeAux 严格区分 error / empty / timeout / aborted", async () => {
	const makeCtx = (fn) => ({ modelRegistry: { complete: fn } });
	const model = { provider: "magpie", id: "fast", maxTokens: 4096 };

	const errRes = await completeAux(makeCtx(async () => ({ stopReason: "error", errorMessage: "429", content: [] })), model, { messages: [] });
	assert.equal(errRes.ok, false);
	if (!errRes.ok) assert.equal(errRes.kind, "error");

	const emptyRes = await completeAux(makeCtx(async () => ({ stopReason: "stop", content: [] })), model, { messages: [] });
	assert.equal(emptyRes.ok, false);
	if (!emptyRes.ok) assert.equal(emptyRes.kind, "empty");

	const timeoutRes = await completeAux(
		makeCtx((_m, _c, opts) => new Promise((_r, rej) => opts.signal.addEventListener("abort", () => rej(new Error("aborted"))))),
		model,
		{ messages: [] },
		{ timeoutMs: 25 },
	);
	assert.equal(timeoutRes.ok, false);
	if (!timeoutRes.ok) assert.equal(timeoutRes.kind, "timeout");
});
