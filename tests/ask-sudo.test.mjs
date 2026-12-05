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
const { hasGraphicalPolkitSession, isPolkitAgentMissing, headlessHandover } =
	mod.__internals;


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

function recordingExec(handler) {
	const calls = [];
	const exec = async (cmd, args, _opts) => {
		calls.push([cmd, [...args]]);
		const step = handler?.(cmd, args, calls.length);
		return { code: 0, stdout: '', stderr: '', killed: false, ...step };
	};
	return { exec, calls };
}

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

async function withEnv(values, fn, platform = 'linux') {
	const keys = ['DISPLAY', 'WAYLAND_DISPLAY', 'SSH_CONNECTION'];
	const saved = {};
	for (const k of keys) saved[k] = process.env[k];
	const platformDesc = Object.getOwnPropertyDescriptor(process, 'platform');
	Object.defineProperty(process, 'platform', { value: platform, configurable: true });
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
			}
		}
	}
}

const AGENT_MISSING = 'Error executing command as another user: No authentication agent found.';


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
	assert.equal(isPolkitAgentMissing('Error accessing /usr/bin/true: No such file or directory'), false);
	assert.equal(isPolkitAgentMissing('Request dismissed'), false);
	assert.equal(isPolkitAgentMissing(''), false);
});

test('macOS returns the original command failure without replay in a terminal', async () => {
	await withEnv({}, () => withTty(true, async () => {
		const { exec, calls } = recordingExec(() => ({ code: 1, stderr: 'execution error: operation partially completed (1)' }));
		await assert.rejects(run(loadTool(exec), baseCtx({ mode: 'tui' })), /partially completed/);
		assert.equal(calls.length, 1);
	}), 'darwin');
});

test('headless RPC returns successful polkit result', async () => {
	await withEnv({}, async () => {
		const result = await run(loadTool(async () => ({ code: 0, stdout: 'ok' })), baseCtx());
		assert.equal(result.details.code, 0);
		assert.equal(result.content[0].text, 'ok');
	});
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
		await assert.rejects(() => run(tool, baseCtx()), /pkexec 执行异常/);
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
			const { exec, calls } = recordingExec(() => ({ code: 1, stderr: 'spawn pkexec ENOENT' }));
			await assert.rejects(() => run(loadTool(exec), baseCtx({ mode: 'tui' })), /MARKER_NO_SPAWN/);
			assert.deepEqual(calls, [['pkexec', ['--version']]]);
		}),
	);
});

test('desktop pkexec dispatches once on agent-like business errors, cancellation and transport errors', async () => {
	await withEnv({ DISPLAY: ':0' }, () => withTty(true, async () => {
		for (const failure of [{code:127, stderr:AGENT_MISSING}, {code:126, stderr:'Request dismissed'}, new Error('transport interrupted')]) {
			const { exec, calls } = recordingExec((_cmd, args) => {
				if (args[0] === '--version') return {code:0};
				if (failure instanceof Error) throw failure;
				return failure;
			});
			await assert.rejects(run(loadTool(exec), baseCtx({mode:'tui'})),
				failure instanceof Error ? /transport interrupted/ : new RegExp(failure.stderr.replace(/[.*+?^$()|[\]\\]/g, '\\$&')));
			assert.deepEqual(calls, [['pkexec',['--version']], ['pkexec',['--disable-internal-agent','/usr/bin/id','-u']]]);
		}
	}));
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
