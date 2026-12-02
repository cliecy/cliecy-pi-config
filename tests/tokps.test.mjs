import assert from "node:assert/strict";
import { test } from "node:test";
import tokps from "../extensions/tokps.ts";

function setup(t) {
	let now = 0;
	let status;
	const epoch = 1_800_000_000_000;
	t.mock.method(Date, "now", () => epoch + now);
	t.mock.method(performance, "now", () => now);
	const handlers = new Map();
	tokps({ on: (name, handler) => handlers.set(name, handler) });
	const emit = (name, event = {}) => handlers.get(name)(event, {
		ui: { setStatus: (key, value) => { assert.equal(key, "tokps"); status = value; } },
	});
	return {
		at: (ms) => { now = ms; },
		status: () => status,
		emit,
		start: (timestamp = epoch + now) => emit("message_start", { message: { role: "assistant", timestamp } }),
		delta: (chars, type = "text_delta") => emit("message_update", {
			assistantMessageEvent: { type, delta: "x".repeat(chars) },
		}),
		end: (output, durationMs) => emit("message_end", {
			message: { role: "assistant", usage: { output }, durationMs },
		}),
	};
}

test("buffered response uses the full request duration, including hidden reasoning", (t) => {
	const h = setup(t);
	h.start();
	h.at(10_000);
	h.delta(400);
	h.at(10_001);
	h.end(1000, 10_000);
	assert.equal(h.status(), "⚡ 100 tok/s avg"); // Previously 1,000,000 tok/s.
});

test("delayed message_start still includes the time spent waiting", (t) => {
	const h = setup(t);
	h.at(10_000);
	h.start(Date.now() - 10_000);
	h.delta(400);
	assert.equal(h.status(), "⚡ ~10.0 tok/s avg");
	h.at(10_001);
	h.end(100);
	assert.equal(h.status(), "⚡ 10.0 tok/s avg");
});

test("live estimates wait for a sample window and count text, thinking and tools", (t) => {
	const h = setup(t);
	h.start();
	h.at(1);
	h.delta(400);
	assert.equal(h.status(), undefined);
	h.at(1000);
	h.delta(200, "thinking_delta");
	assert.equal(h.status(), "⚡ ~150 tok/s avg");
	h.at(1100);
	h.delta(200, "toolcall_delta");
	assert.equal(h.status(), "⚡ ~150 tok/s avg");
	h.at(2000);
	h.delta(0);
	h.delta(0, "text_end");
	h.delta(400);
	assert.equal(h.status(), "⚡ ~150 tok/s avg");
	h.end(400, 2000);
	assert.equal(h.status(), "⚡ 200 tok/s avg");
});

test("without usage, the final value stays explicitly estimated", (t) => {
	const h = setup(t);
	h.start();
	h.at(2000);
	h.delta(400);
	h.end(0, 2000);
	assert.equal(h.status(), "⚡ ~50.0 tok/s avg");
});

test("new replies, empty failures and session changes clear stale stats", (t) => {
	const h = setup(t);
	h.start();
	h.at(2000);
	h.end(100, 2000);
	assert.equal(h.status(), "⚡ 50.0 tok/s avg");
	h.emit("message_start", { message: { role: "toolResult" } });
	assert.equal(h.status(), "⚡ 50.0 tok/s avg");
	h.start();
	assert.equal(h.status(), undefined);
	h.end(0, 0);
	assert.equal(h.status(), undefined);
	h.emit("session_start");
	h.delta(400);
	assert.equal(h.status(), undefined);
});

test("legacy duration fallback uses a monotonic clock", (t) => {
	const h = setup(t);
	h.start();
	h.at(2000);
	t.mock.method(Date, "now", () => 0); // Wall clock correction during a response.
	h.delta(400);
	h.end(100, Number.NaN);
	assert.equal(h.status(), "⚡ 50.0 tok/s avg");
});
