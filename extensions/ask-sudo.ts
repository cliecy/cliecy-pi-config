import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { spawn, type ChildProcess } from 'node:child_process';

const macScript = `on run argv
  set cmd to "cd / && exec"
  repeat with arg in argv
    set cmd to cmd & " " & quoted form of (contents of arg)
  end repeat
  return do shell script cmd with administrator privileges without altering line endings
end run`;

type Env = Record<string, string | undefined>;

export function hasGraphicalPolkitSession(env: Env): boolean {
	return Boolean(env.WAYLAND_DISPLAY) || (env.DISPLAY ?? '').trim().startsWith(':');
}

export function isPolkitAgentMissing(out: string): boolean {
	return (
		/no authentication agent/i.test(out) ||
		/cannot open authentication prompt/i.test(out) ||
		/error (organizing authentication|getting authority)/i.test(out) ||
		/could not connect|failed to connect to socket|cannot autolaunch d-?bus/i.test(out)
	);
}

export type TtyChannel = 'pkttyagent-tty' | 'pkexec-tty' | 'sudo-tty';

export function headlessHandover(
	hasPkexec: boolean,
	hasTtyAgent = false,
): {
	prefix: string[];
	channel: TtyChannel;
	cwd: string | undefined;
	ttyAgent: boolean;
	note: string;
} {
	if (hasPkexec && hasTtyAgent)
		return {
			prefix: ['pkexec', '--disable-internal-agent'],
			channel: 'pkttyagent-tty',
			cwd: undefined,
			ttyAgent: true,
			note: '无头会话：使用 pkttyagent 文本认证，提示会出现在你的终端',
		};
	if (hasPkexec)
		return {
			prefix: ['pkexec'],
			channel: 'pkexec-tty',
			cwd: undefined,
			ttyAgent: false,
			note: '无头会话：未找到 pkttyagent，使用 pkexec 内置文本认证（polkit ≥127 上可能输对密码也失败）',
		};
	return {
		prefix: ['sudo', '-H'],
		channel: 'sudo-tty',
		cwd: '/',
		ttyAgent: false,
		note: '未安装 pkexec，已降级为让出终端的 sudo 会话',
	};
}

function startTtyAgent(): Promise<{ agent: ChildProcess; err?: undefined } | { agent?: undefined; err: string }> {
	return new Promise((resolve) => {
		const agent = spawn('pkttyagent', ['--process', String(process.pid), '--notify-fd', '3'], {
			stdio: ['inherit', 'inherit', 'inherit', 'pipe'],
		});
		let done = false;
		const settle = (v: any) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			resolve(v);
		};
		const timer = setTimeout(() => {
			try {
				agent.kill('SIGTERM');
			} catch {  }
			settle({ err: 'pkttyagent 10 秒内未完成注册' });
		}, 10000);
		agent.stdio[3]?.on('close', () => {
			if (agent.exitCode === null && agent.signalCode === null) settle({ agent });
		});
		agent.stdio[3]?.on('error', () => {});
		(agent.stdio[3] as NodeJS.ReadableStream | null)?.resume();
		agent.on('error', (e) => settle({ err: `pkttyagent 无法启动（${e.message}）` }));
		agent.on('exit', (c, sig) => settle({ err: `pkttyagent 注册失败（退出码 ${c ?? sig}）` }));
	});
}

function sanitizeForDisplay(text: string): string {
	return text.replace(
		/[\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/gu,
		(char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
	);
}

function runTtyPrivileged(
	argv: string[],
	cwd: string | undefined,
	ttyAgent: boolean,
	note: string,
	signal: AbortSignal | undefined,
	ctx: any,
	onEnd: (info: { code: number; killed: boolean; err?: string }) => void,
) {
	if (signal?.aborted) {
		onEnd({ code: 130, killed: true });
		return;
	}
	let code: number | null = null;
	let killed = false;
	let spawnErr: string | undefined;
	ctx.ui.custom((tui: any, _theme: any, _kb: any, done: (v: any) => void) => {
		tui.stop();
		process.stdout.write(
			`\x1b[2J\x1b[H↯ pi 已让出终端 —— 管理员命令的认证与输出都在这里进行（密码由你输入，pi 不经手）\n` +
				`命令: ${sanitizeForDisplay(JSON.stringify(argv))}\n${note}\n(Ctrl-C 可中止；结束后 pi 自动接回)\n\n`,
		);
		const ignoreSigint = () => {};
		process.on('SIGINT', ignoreSigint);
		let agent: ChildProcess | undefined;
		let child: ChildProcess | undefined;
		let killTimer: ReturnType<typeof setTimeout> | undefined;
		const stopAgent = () => {
			try {
				agent?.kill('SIGTERM');
			} catch {  }
		};
		const hardKill = () => {
			killed = true;
			stopAgent();
			if (!child) {
				code = 130;
				finish();
				return;
			}
			try {
				child.kill('SIGTERM');
			} catch {  }
			killTimer = setTimeout(() => {
				try {
					child?.kill('SIGKILL');
				} catch {  }
			}, 1000);
		};
		const onAbort = () => hardKill();
		signal?.addEventListener('abort', onAbort, { once: true });
		let settled = false;
		const finish = () => {
			if (settled) return;
			settled = true;
			if (killTimer) clearTimeout(killTimer);
			process.off('SIGINT', ignoreSigint);
			signal?.removeEventListener('abort', onAbort);
			stopAgent();
			try {
				tui.start();
				tui.requestRender(true);
			} catch {  }
			done(null);
			onEnd({ code: code ?? 1, killed, err: spawnErr });
		};
		const launch = () => {
			if (settled) return;
			child = spawn(argv[0], argv.slice(1), { stdio: 'inherit', cwd });
			child.on('close', (c: number | null, sig: string | null) => {
				if (sig) killed = true;
				code = c ?? (sig ? 128 : 1);
				finish();
			});
			child.on('error', (e: Error) => {
				spawnErr = e.message;
				code = 1;
				finish();
			});
		};
		if (!ttyAgent) launch();
		else
			startTtyAgent().then((r) => {
				if (r.err !== undefined) {
					spawnErr = r.err;
					code = 1;
					finish();
					return;
				}
				agent = r.agent;
				if (settled) return stopAgent();
				launch();
			});
		return { render: () => [], invalidate: () => {} };
	});
}

export const __internals = {
	hasGraphicalPolkitSession,
	isPolkitAgentMissing,
	headlessHandover,
};

const NO_TTY_HINT =
	'当前会话没有 TTY，也无法弹出任何认证界面：请在交互式终端运行 pi 后重试，或按最小授权原则用 visudo 为需要的具体命令配置 NOPASSWD，或在另一个终端手动执行。';

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: 'ask_sudo',
		label: '请求管理员权限',
		description:
			"Run one executable as administrator after user approval in pi. On Linux authorization uses polkit/pkexec: desktop sessions show a GUI dialog, while headless/SSH sessions hand over pi's own terminal so the user can type the password into pkexec's textual prompt; an interactive sudo session is the last resort when polkit is missing. On macOS osascript is used, except in interactive SSH sessions which use terminal sudo. Working directory is the root user's home on Linux (pkexec) and / on macOS; interactive fallbacks keep the current directory. Use absolute paths. Never pass passwords.",
		parameters: Type.Object({
			executable: Type.String({ description: 'Absolute executable path on the host' }),
			args: Type.Array(Type.String(), { description: 'Literal arguments in order' }),
		}),
		async execute(_id, { executable, args }, signal, _update, ctx) {
			if (!executable.startsWith('/')) throw new Error('请使用可执行文件的绝对路径。');
			const argv = [executable, ...args];
			if (argv.some((arg) => arg.includes('\0'))) throw new Error('参数中不能包含 NUL。');
			const linux = process.platform === 'linux';
			if (!linux && process.platform !== 'darwin') throw new Error('支持 Linux 和 macOS。');
			if (!ctx.hasUI) throw new Error('需要可交互的 pi 会话来确认命令。');

			const canHandover = ctx.mode === 'tui' && Boolean(process.stdout.isTTY);
			const graphical = linux ? hasGraphicalPolkitSession(process.env) : true;

			const preview = sanitizeForDisplay(JSON.stringify(argv, null, 2));
			const cwd = linux ? 'root 用户的主目录（无 pkexec 兜底时为 /）' : '/';
			const extra = linux
				? graphical
					? ''
					: canHandover
						? '\n\n（无头会话：批准后 pi 将让出终端，认证与输出直接在该终端进行，密码由你输入。）'
						: `\n\n（无头会话且本会话没有 TTY：${NO_TTY_HINT}）`
				: process.env.SSH_CONNECTION
					? canHandover
						? '\n\n（macOS SSH 会话：批准后 pi 将让出终端使用 sudo -H 认证。）'
						: `\n\n（macOS SSH 且没有 TTY：${NO_TTY_HINT}）`
					: '';
			const approved = await ctx.ui.confirm('以管理员身份运行？', `工作目录 ${cwd}\n${preview}${extra}`, {
				signal,
			});
			signal?.throwIfAborted();
			if (!approved) throw new Error('用户取消了管理员命令。');

			const probe = async (cmd: string) => {
				try {
					const result = await pi.exec(cmd, ['--version'], { signal, maxBuffer: 4096 });
					signal?.throwIfAborted();
					return result.code === 0;
				} catch (e) {
					if (signal?.aborted) throw e;
					return false;
				}
			};
			const outputOf = (r: any) => {
				const raw = [r.stdout, r.stderr].filter(Boolean).join('\n');
				return raw.length > 16000 ? `…（前面已截去 ${raw.length - 16000} 字符）\n${raw.slice(-16000)}` : raw;
			};

			const ttyResult = async (
				argvH: string[],
				cwdH: string | undefined,
				channel: TtyChannel,
				note: string,
				ttyAgent = false,
			) => {
				const info = await new Promise<{ code: number; killed: boolean; err?: string }>((resolve) =>
					runTtyPrivileged(argvH, cwdH, ttyAgent, note, signal, ctx, resolve),
				);
				const notes = [
					'在 pi 让出终端的交互会话中执行：认证与输出实时显示在你的终端（pi 不记录正文），pi 只回收退出码；密码由你亲手输入，未经插件。',
					`（${note}）`,
					info.err ? `（spawn 异常: ${info.err}）` : '',
					info.killed
						? '会话被本地终止（中止/信号）：命令状态未知，未自动重跑——请先核实系统状态，必要时重新执行。'
						: '',
				].filter(Boolean);
				if (info.code !== 0)
					throw new Error(
						`管理员命令失败（退出码 ${info.code}，通道 ${channel}）\n${notes.join('\n')}`,
					);
				return {
					content: [
						{
							type: 'text',
							text: `执行成功（认证与输出已实时显示在让出的终端中）。\n\n${notes.join('\n')}`,
						},
					],
					details: { code: info.code, channel, interactive: true, killed: info.killed },
				};
			};

			if (linux) {
				if (canHandover) {
					const hasPkexec = await probe('pkexec');
					if (!graphical || !hasPkexec) {
						const plan = headlessHandover(hasPkexec, hasPkexec && (await probe('pkttyagent')));
						return await ttyResult([...plan.prefix, ...argv], plan.cwd, plan.channel, plan.note, plan.ttyAgent);
					}
				}
				let result: any;
				try {
					result = await pi.exec('pkexec', ['--disable-internal-agent', ...argv], { signal });
				} catch (e) {
					signal?.throwIfAborted();
					throw new Error(`pkexec 执行异常：${String(e)}${canHandover ? '' : '；' + NO_TTY_HINT}`);
				}
				const output = outputOf(result);
				if (result.code === 0) return {
					content: [{ type: 'text', text: output || '执行成功。' }],
					details: { code: 0, channel: 'pkexec', interactive: false },
				};
				const hint = isPolkitAgentMissing(output)
					? graphical ? '；请检查桌面 polkit 认证代理并核实命令状态' : `；${NO_TTY_HINT}`
					: '';
				throw new Error(`管理员命令失败（退出码 ${result.code}）${hint}\n${output}`);
			}

			if (process.env.SSH_CONNECTION) {
				if (!canHandover) throw new Error(`macOS SSH 会话无法弹出图形认证：${NO_TTY_HINT}`);
				const plan = headlessHandover(false);
				return await ttyResult([...plan.prefix, ...argv], plan.cwd, plan.channel, 'SSH 会话使用终端认证');
			}
			const result = await pi.exec('/usr/bin/osascript', ['-e', macScript, '--', ...argv], { signal });
			const output = outputOf(result);
			if (result.code === 0)
				return {
					content: [{ type: 'text', text: output || '执行成功。' }],
					details: { code: 0, channel: 'osascript', interactive: false },
				};
			throw new Error(`管理员命令失败（退出码 ${result.code}）\n${output}`);
		},
	});
}
