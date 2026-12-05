/**
 * auto-recover.ts 回归测试：默认关闭、全局持久化、不双弹窗、保留 event.entries。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import autoRecover from "../extensions/auto-recover.ts";

test("auto-recover 默认关闭不劫持手动中断，/recover on 全局持久化且达上限不双弹窗", async t => {
	const dir = mkdtempSync(join(tmpdir(), "auto-recover-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const prev = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	t.after(() => { if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prev; });

	const hooks = new Map();
	const commands = new Map();
	const notices = [];
	const statuses = new Map();
	const sent = [];
	const pi = {
		events: new EventEmitter(),
		registerCommand: (n, c) => commands.set(n, c.handler),
		appendEntry: () => {},
		sendMessage: (m, o) => sent.push({ m, o }),
		on: (n, h) => hooks.set(n, [...(hooks.get(n) ?? []), h]),
	};
	const ctx = {
		hasUI: true,
		ui: { notify: (m, t) => notices.push({ m, t }), setStatus: (k, v) => statuses.set(k, v) },
		sessionManager: { getBranch: () => [] },
	};
	autoRecover(pi);

	const beforeSettle = (ev) => hooks.get("agent_before_settle")[0](ev, ctx);
	const settled = (ev) => hooks.get("agent_settled")[0](ev, ctx);

	// 默认关闭：aborted 不续跑
	assert.equal(beforeSettle({ outcome: "aborted", continue: false, entries: [] }), undefined);
	settled({ aborted: true });
	assert.equal(sent.length, 0);

	// /recover on 全局持久化
	await commands.get("recover")("on", ctx);
	assert.equal(JSON.parse(readFileSync(join(dir, "auto-recover.json"), "utf8")).enabled, true);
	assert.equal(statuses.get("auto-recover"), "recover: 开");

	// 保留已有 entries，且连续 3 次后达上限只弹一次警告
	const existing = { type: "custom_message", customType: "other", content: "keep", display: false };
	const r1 = beforeSettle({ outcome: "aborted", continue: false, entries: [existing] });
	assert.equal(r1.continue, true);
	assert.equal(r1.entries.length, 2);
	assert.equal(r1.entries[0], existing);
	beforeSettle({ outcome: "aborted", continue: false, entries: [] });
	beforeSettle({ outcome: "aborted", continue: false, entries: [] });

	const beforeWarnCount = notices.length;
	assert.equal(beforeSettle({ outcome: "aborted", continue: false, entries: [] }), undefined);
	settled({ aborted: true });
	assert.equal(notices.length - beforeWarnCount, 1, "达上限时不应连续弹两次警告");
});
