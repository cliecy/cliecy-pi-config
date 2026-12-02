// ask-sudo 回归测试。
//
// 运行（本机 /usr/bin/node 无 TS 支持，用 bun）：
//   bun test tests/ask-sudo.test.mjs
// 在带 TypeScript 支持的 node（≥22.18，如 macOS 那台）：
//   node --test tests/ask-sudo.test.mjs
//
// 覆盖：
//   - 通道选择纯函数（图形会话判定 / 无代理错误分类 / macOS 分类 / 无头兜底通道）
//   - execute() 的通道选择：桌面 GUI、无头无 TTY 如实失败 + 指引、无头 TUI 让出终端、
//     桌面无代理自动降级、用户拒绝/取消不二次打扰。
//   - 让出终端路径通过 ctx.ui.custom 抛标记验证「确实走到让出终端」，不真的 spawn
//     pkexec/sudo（真实交互需人工在无头机器上验证，见 README）。
//
// 两个运行时都独立于仓库运行，pi 自带的 typebox 解析不到——用桩替换：
// bun 走仓库根 tsconfig.json 的 paths 映射；node 走 registerHooks
// （旧版本退回 tests/typebox-hooks.mjs）。

import assert from 'node:assert/strict';

const isBun = typeof Bun !== 'undefined';
if (!isBun) {
	const { registerHooks } = await import('node:module');
	if (typeof registerHooks === 'function') {
		registerHooks({
			resolve(specifier, _context, nextResolve) {
				if (specifier === 'typebox') {
					return { shortCircuit: true, url: new URL('./typebox-stub.mjs', import.meta.url).href };
				}
				return nextResolve(specifier, _context);
			},
		});
	} else {
		const { register } = await import('node:module');
		register('./typebox-hooks.mjs', import.meta.url);
	}
}

const { test } = isBun ? await import('bun:test') : await import('node:test');

const mod = await import('../extensions/ask-sudo.ts');
const { hasGraphicalPolkitSession, isPolkitAgentMissing, isMacAuthUnavailable, headlessHandover } =
	mod.__internals;

// ---------- 测试脚手架 ----------

function loadTool(execImpl) {
	let tool;
	const pi = {
		registerTool: (t) => {
			tool = t;
		},
		exec: execImpl,
	};
	mod.default(pi);
	assert.ok(tool?.execute, '应注册 ask_sudo 工具');
	return tool;
}

/** 记录每次 pi.exec 调用；handler 可按调用返回部分结果对象或直接抛错 */
function recordingExec(handler) {
	const calls = [];
	const exec = async (cmd, args, _opts) => {
		calls.push([cmd, [...args]]);
		const step = handler?.(cmd, args, calls.length);
		return { code: 0, stdout: '', stderr: '', killed: false, ...step };
	};
	return { exec, calls };
}

/** 哑 ctx：rpc 模式默认不可让出终端；tui 模式的 custom 一被调用即抛标记（阻止真实 spawn） */
function baseCtx(over = {}) {
	return {
		hasUI: true,
		mode: 'rpc',
		ui: {
			confirm: async () => true,
			custom: () => {
				throw new Error('MARKER_NO_SPAWN');
			},
		},
		...over,
	};
}

function run(tool, ctx, executable = '/usr/bin/id', args = ['-u']) {
	return Promise.resolve(tool.execute('t', { executable, args }, undefined, undefined, ctx));
}

/** 临时覆盖 DISPLAY / WAYLAND_DISPLAY，用完恢复（不依赖各运行时对 t.after 的支持差异；
 *  本机开发机就是图形会话，每条 execute 用例都必须先清场，否则会误走桌面通道）。
 *  execute 用例都是 Linux 场景：同时把 process.platform 伪装成 linux，macOS 上也能跑全套。 */
async function withEnv(values, fn) {
	const keys = ['DISPLAY', 'WAYLAND_DISPLAY'];
	const saved = {};
	for (const k of keys) saved[k] = process.env[k];
	const platformDesc = Object.getOwnPropertyDescriptor(process, 'platform');
	Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
	try {
		for (const k of keys) delete process.env[k];
		for (const [k, v] of Object.entries(values ?? {})) {
			if (v == null) delete process.env[k];
			else process.env[k] = v;
		}
		return await fn();
	} finally {
		Object.defineProperty(process, 'platform', platformDesc);
		for (const [k, v] of Object.entries(saved)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	}
}

/** 临时覆写 process.stdout.isTTY（tests 下通常非 TTY；交互运行时妥善保存/还原原描述符） */
async function withTty(value, fn) {
	const desc = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
	Object.defineProperty(process.stdout, 'isTTY', { value, configurable: true });
	try {
		return await fn();
	} finally {
		if (desc) Object.defineProperty(process.stdout, 'isTTY', desc);
		else {
			try {
				delete process.stdout.isTTY;
			} catch {
				/* ignore */
			}
		}
	}
}

/** gui 认证框点取消 / 无头无代理 的固定输出样本，避免和真实会话共用错误实例 */
const AGENT_MISSING = 'Error executing command as another user: No authentication agent found.';

// ---------- 纯函数单元测试 ----------

test('图形会话判定：本地 X / Wayland 算图形，X11 转发与无头不算', () => {
	assert.equal(hasGraphicalPolkitSession({ DISPLAY: ':0' }), true);
	assert.equal(hasGraphicalPolkitSession({ WAYLAND_DISPLAY: 'wayland-1', DISPLAY: '' }), true);
	assert.equal(hasGraphicalPolkitSession({ DISPLAY: 'localhost:10.0' }), false);
	assert.equal(hasGraphicalPolkitSession({ DISPLAY: 'host:10.0' }), false);
	assert.equal(hasGraphicalPolkitSession({}), false);
	assert.equal(hasGraphicalPolkitSession({ DISPLAY: '' }), false);
});

test('pkexec 无代理错误分类：只匹配代理缺失/不可达，不匹配取消与程序缺失', () => {
	assert.equal(isPolkitAgentMissing(AGENT_MISSING), true);
	assert.equal(
		isPolkitAgentMissing('Cannot open authentication prompt: no authentication agent available.'),
		true,
	);
	assert.equal(
		isPolkitAgentMissing('Error getting authority: Error initializing authority: Could not connect: No such file or directory'),
		true,
	);
	assert.equal(isPolkitAgentMissing('Cannot autolaunch D-Bus without X11 $DISPLAY'), true);
	// 程序本身缺失（NixOS 无 /usr/bin 时的实测输出）：如实报错，不改道
	assert.equal(isPolkitAgentMissing('Error accessing /usr/bin/true: No such file or directory'), false);
	// 用户在桌面认证框点了取消（pkexec 退出码 126）：明确拒绝，不二次打扰
	assert.equal(isPolkitAgentMissing('Request dismissed'), false);
	assert.equal(isPolkitAgentMissing(''), false);
});

test('macOS 分类：用户主动取消(-128)不改道，其余失败可降级', () => {
	assert.equal(
		isMacAuthUnavailable('osascript: execution error: User interaction is not allowed. (-1713)'),
		true,
	);
	assert.equal(isMacAuthUnavailable('execution error: User canceled. (-128)'), false);
	assert.equal(isMacAuthUnavailable(''), false);
});

test('无头兜底通道：pkttyagent 优先（polkit ≥127 内置代理失效），缺 pkexec 才 sudo', () => {
	const agent = headlessHandover(true, true);
	assert.deepEqual(agent.prefix, ['pkexec', '--disable-internal-agent']);
	assert.equal(agent.channel, 'pkttyagent-tty');
	assert.equal(agent.ttyAgent, true);
	assert.equal(agent.cwd, undefined);
	assert.equal(headlessHandover(false, true).channel, 'sudo-tty');
	assert.equal(headlessHandover(true).ttyAgent, false);
	assert.deepEqual(headlessHandover(true).prefix, ['pkexec']);
	assert.equal(headlessHandover(true).channel, 'pkexec-tty');
	assert.equal(headlessHandover(true).cwd, undefined);
	assert.deepEqual(headlessHandover(false).prefix, ['sudo', '-H']);
	assert.equal(headlessHandover(false).channel, 'sudo-tty');
	assert.equal(headlessHandover(false).cwd, '/');
});

// ---------- execute 通道选择 ----------

test('桌面通道：--disable-internal-agent + GUI 认证（原行为不变）', async () => {
	await withEnv({ DISPLAY: ':0' }, async () => {
		const { exec, calls } = recordingExec(() => ({ code: 0, stdout: 'uid=0(root)', stderr: '' }));
		const tool = loadTool(exec);
		const res = await run(tool, baseCtx());
		assert.equal(res.details.channel, 'pkexec');
		assert.equal(res.details.interactive, false);
		assert.equal(calls[0][0], 'pkexec');
		assert.deepEqual(calls[0][1], ['--disable-internal-agent', '/usr/bin/id', '-u']);
		assert.match(res.content[0].text, /uid=0\(root\)/);
	});
});

test('用户在确认框拒绝：任何通道都不执行', async () => {
	await withEnv({ DISPLAY: ':0' }, async () => {
		const { exec, calls } = recordingExec(() => ({ code: 0, stdout: '', stderr: '' }));
		const tool = loadTool(exec);
		const refuse = baseCtx({ ui: { confirm: async () => false } });
		await assert.rejects(() => run(tool, refuse), /用户取消了管理员命令/);
		assert.equal(calls.length, 0);
	});
});

test('无头 + 无 TTY：如实报无认证代理并附手动指引（不静默改道）', async () => {
	await withEnv({}, async () => {
		const { exec, calls } = recordingExec(() => ({ code: 127, stderr: AGENT_MISSING }));
		const tool = loadTool(exec);
		await assert.rejects(() => run(tool, baseCtx()), /No authentication agent found/);
		await assert.rejects(() => run(tool, baseCtx()), /NOPASSWD/);
		assert.equal(calls.length, 2);
		assert.deepEqual(calls[0][1], ['--disable-internal-agent', '/usr/bin/id', '-u']);
	});
});

test('无头 + 无 TTY + pkexec 缺失：报启动失败并附指引', async () => {
	await withEnv({}, async () => {
		const tool = loadTool(async () => {
			throw new Error('spawn pkexec ENOENT');
		});
		await assert.rejects(() => run(tool, baseCtx()), /pkexec 无法启动/);
		await assert.rejects(() => run(tool, baseCtx()), /交互式终端/);
	});
});

test('无头 + TUI：先探测 pkexec 与 pkttyagent，然后让出终端', async () => {
	await withEnv({}, () =>
		withTty(true, async () => {
			const { exec, calls } = recordingExec((_cmd, args) =>
				args[0] === '--version' ? { code: 0, stdout: 'version 127' } : undefined,
			);
			const tool = loadTool(exec);
			await assert.rejects(() => run(tool, baseCtx({ mode: 'tui' })), /MARKER_NO_SPAWN/);
			assert.deepEqual(calls, [
				['pkexec', ['--version']],
				['pkttyagent', ['--version']],
			]);
		}),
	);
});

test('无头 + TUI + pkexec 缺失：改用 sudo 兜底（同样让出终端，不静默改道）', async () => {
	await withEnv({}, () =>
		withTty(true, async () => {
			const tool = loadTool(async () => {
				throw new Error('spawn pkexec ENOENT');
			});
			await assert.rejects(() => run(tool, baseCtx({ mode: 'tui' })), /MARKER_NO_SPAWN/);
		}),
	);
});

test('桌面 + 认证代理缺失 + TUI：自动降级 pkexec 文本认证（让出终端重试一次）', async () => {
	await withEnv({ DISPLAY: ':0' }, () =>
		withTty(true, async () => {
			const { exec, calls } = recordingExec((_cmd, args) =>
				args[0] === '--disable-internal-agent' ? { code: 127, stderr: AGENT_MISSING } : undefined,
			);
			const tool = loadTool(exec);
			await assert.rejects(() => run(tool, baseCtx({ mode: 'tui' })), /MARKER_NO_SPAWN/);
			// 不重跑整条命令（只多一次 pkttyagent 探测），仅在让出的终端里认证重试
			assert.deepEqual(calls.map((c) => c[0]), ['pkexec', 'pkttyagent']);
		}),
	);
});

test('桌面 + 用户在 GUI 认证框取消(126)：如实报错，不自动降级、不二次打扰', async () => {
	await withEnv({ DISPLAY: ':0' }, () =>
		withTty(true, async () => {
			const { exec, calls } = recordingExec(() => ({ code: 126, stderr: 'Request dismissed' }));
			const tool = loadTool(exec);
			await assert.rejects(() => run(tool, baseCtx({ mode: 'tui' })), /退出码 126/);
			assert.equal(calls.length, 1);
		}),
	);
});

test('参数与平台校验保持原样', async () => {
	await withEnv({}, async () => {
		const tool = loadTool(async () => {
			throw new Error('不应执行任何命令');
		});
		await assert.rejects(() => run(tool, baseCtx(), 'sudo', []), /绝对路径/);
		await assert.rejects(() => run(tool, baseCtx(), '/usr/bin/id', ['a\0b']), /NUL/);
		await assert.rejects(() => run(tool, baseCtx({ hasUI: false })), /需要可交互/);
	});
});
