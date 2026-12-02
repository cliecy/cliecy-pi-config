/**
 * ask-sudo.ts — 本机管理员命令：桌面 GUI 认证优先，无头环境降级为终端文本认证
 *
 * 痛点：
 *   pi 常跑在 SSH 过去的无头机器上（登录节点、服务器、无桌面的 NixOS 等）。原实现一律
 *   `pkexec --disable-internal-agent`：依赖当前桌面会话注册的 polkit 认证代理（GUI 弹窗），
 *   无头会话没有任何注册代理，`--disable-internal-agent` 又显式关掉了 pkexec 内置的文本
 *   认证代理，于是 pkexec 直接报
 *   「Error executing command as another user: No authentication agent found.」退出 127。
 *
 * 通道（Linux 一律优先 polkit/pkexec，策略/审计与桌面通道一致）：
 *   1. 桌面会话（本地 X `DISPLAY=:N` 或 WAYLAND_DISPLAY；X11 转发的 DISPLAY 不算）：
 *      `pkexec --disable-internal-agent` → 桌面认证框（原行为，不变）。
 *   2. 无头会话 + 可让出终端：pi 停掉 TUI、让出前台真终端（ssh-run.ts 远程 sudo 同款机制），
 *      先以普通用户身份启动 `pkttyagent --process <pi 的 PID>`（只为 pi 这个进程注册文本认证
 *      代理，等 --notify-fd 确认注册完成），再运行 `pkexec --disable-internal-agent`。
 *      认证与输出实时显示在你的终端，密码走 键盘→内核 tty→pkttyagent→polkit helper，完全不经
 *      插件/模型/会话；工作目录仍由 pkexec 定为 root 主目录。
 *      为什么不用 pkexec 内置文本代理：polkit ≥127 改由 socket 激活的 root 服务做密码校验
 *      （polkit-agent-helper.socket），helper 用 SO_PEERCRED 取调用方 uid，而 setuid 的 pkexec
 *      内置代理拿到的是 euid 0，PAM 通过后 polkitd 仍拒绝（「No session for cookie」），表现为
 *      「输对密码也认证失败」（upstream polkit-org/polkit#686）。pkttyagent 以真实用户身份运行，
 *      不受影响。没有 pkttyagent 时才退回内置代理（polkit ≤126 上仍可用）。
 *   3. 桌面通道报「无认证代理」（Hyprland 忘开 hyprpolkitagent 等）且可让出终端：
 *      自动降级为文本通道重试一次。
 *   4. pkexec 缺失（未安装 polkit）且可让出终端 → 让出终端的 `sudo -H` 会话兜底
 *      （argv 原样传递，不经 shell，工作目录为 `/`）。
 *   5. 无 TTY（RPC / 输出重定向）→ 不静默改道：如实返回失败并附手动指引。
 *   macOS：`osascript with administrator privileges`（原行为）；非用户取消的失败且可让出终端 →
 *   降级为让出终端的 `sudo -H` 会话。
 *
 * 认证框被用户主动取消（pkexec 退出 126 / osascript -128）属于明确拒绝：如实报错，不自动改道。
 * 仅自己用一提：给模型暴露的永远是「绝对路径 + 字面参数」，两层防护是「确认框预览」与
 * 「系统级认证弹窗」，本扩展不持有、不转发任何密码。
 */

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

/** 图形会话判定（纯函数，便于单测）：本地 X 的 DISPLAY 以 ':' 开头，或设置了 WAYLAND_DISPLAY。
 *  X11 转发的 DISPLAY 形如 localhost:10.0 / host:10.0（非冒号开头），该会话没有本地注册的
 *  polkit 认证代理，视为无头。 */
export function hasGraphicalPolkitSession(env: Env): boolean {
	return Boolean(env.WAYLAND_DISPLAY) || (env.DISPLAY ?? '').trim().startsWith(':');
}

/** pkexec 失败输出中「没有可用认证代理 / polkit 基础设施不可达」类错误的识别（宁缺勿滥，尽量
 *  只匹配确定要改道的错误，避免认证框被有意拒绝后还二次打扰）：
 *  实测样本：「Error executing command as another user: No authentication agent found.」（127）。
 *  特意不匹配：「Error accessing /usr/bin/xxx: No such file or directory」（程序本身缺失，
 *  NixOS 无 /usr/bin 时实测样本）与「Request dismissed」「请求被取消」（用户在桌面认证框点
 *  了取消，pkexec 退出码 126）——这两类如实报错、不自动改道。 */
export function isPolkitAgentMissing(out: string): boolean {
	return (
		/no authentication agent/i.test(out) ||
		/cannot open authentication prompt/i.test(out) ||
		/error (organizing authentication|getting authority)/i.test(out) ||
		/could not connect|failed to connect to socket|cannot autolaunch d-?bus/i.test(out)
	);
}

/** macOS osascript 失败是否为「无法弹出认证界面」类（而非用户主动取消）。
 *  AppleScript 的用户取消是 -128「User canceled」。空输出不算，避免吞掉未知成功形态。 */
export function isMacAuthUnavailable(out: string): boolean {
	return Boolean(out) && !/-128|user cancel|user.?interruption/i.test(out);
}

export type TtyChannel = 'pkttyagent-tty' | 'pkexec-tty' | 'sudo-tty';

/** 无头 + 可让出终端时的兜底通道选择（纯函数，便于单测）：装了 polkit 就优先 pkexec（与桌面
 *  通道同一套 polkit 策略、审计与 root 主目录语义），文本认证优先交给用户身份的 pkttyagent
 *  （polkit ≥127 下 pkexec 内置代理必定失败，见文件头）；pkexec 缺失才降级 sudo。 */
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

/** 启动 pkttyagent 只为 pi 进程注册（pkexec 以父进程即 pi 为认证主体），等它经 notify fd
 *  确认注册完成。失败（提前退出/超时）返回错误信息，调用方如实报错、不执行命令。 */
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
			} catch { /* ignore */ }
			settle({ err: 'pkttyagent 10 秒内未完成注册' });
		}, 10000);
		// pkttyagent 注册成功后关闭 notify fd
		agent.stdio[3]?.on('close', () => {
			if (agent.exitCode === null && agent.signalCode === null) settle({ agent });
		});
		agent.stdio[3]?.on('error', () => {});
		(agent.stdio[3] as NodeJS.ReadableStream | null)?.resume(); // 不消费就收不到 end/close
		agent.on('error', (e) => settle({ err: `pkttyagent 无法启动（${e.message}）` }));
		agent.on('exit', (c, sig) => settle({ err: `pkttyagent 注册失败（退出码 ${c ?? sig}）` }));
	});
}

/** pi 让出前台真终端的本地提权会话（ssh-run.ts runTtySudo 同款机制）：TUI stop → 清屏 →
 *  spawn(stdio: 'inherit') 接管真终端；认证提示与命令输出实时显示、由用户亲手输入密码
 *  （键盘→内核 tty→pkexec/sudo，完全不经插件、模型、会话）；结束后恢复 TUI，只回收退出码。
 *  不设超时：认证节奏与命令时长由用户决定（与桌面 pkexec 通道对齐，pkexec GUI 弹窗同样
 *  无超时）；工具调用被中止时先 SIGTERM 后 SIGKILL，被杀会话只如实报告「状态未知」，不重跑。 */
function runTtyPrivileged(
	argv: string[],
	cwd: string | undefined,
	ttyAgent: boolean,
	note: string,
	signal: AbortSignal | undefined,
	ctx: any,
	onEnd: (info: { code: number; killed: boolean; err?: string }) => void,
) {
	let code: number | null = null;
	let killed = false;
	let spawnErr: string | undefined;
	ctx.ui.custom((tui: any, _theme: any, _kb: any, done: (v: any) => void) => {
		tui.stop();
		process.stdout.write(
			`\x1b[2J\x1b[H↯ pi 已让出终端 —— 管理员命令的认证与输出都在这里进行（密码由你输入，pi 不经手）\n` +
				`命令: ${JSON.stringify(argv)}\n${note}\n(Ctrl-C 可中止；结束后 pi 自动接回)\n\n`,
		);
		let agent: ChildProcess | undefined;
		let child: ChildProcess | undefined;
		const stopAgent = () => {
			try {
				agent?.kill('SIGTERM');
			} catch { /* ignore */ }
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
			} catch { /* ignore */ }
			setTimeout(() => {
				try {
					child?.kill('SIGKILL');
				} catch { /* ignore */ }
			}, 1000);
		};
		const onAbort = () => hardKill();
		signal?.addEventListener('abort', onAbort, { once: true });
		let settled = false; // error 之后 close 还会补发一次：防重入，TUI 只能恢复一次
		const finish = () => {
			if (settled) return;
			settled = true;
			signal?.removeEventListener('abort', onAbort);
			stopAgent();
			try {
				tui.start();
				tui.requestRender(true);
			} catch { /* ignore */ }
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
		// custom 组件从不真正渲染（TUI 已停）；返回空组件直到 done()
		return { render: () => [], invalidate: () => {} };
	});
}

/** 仅供单测：内部纯函数 */
export const __internals = {
	hasGraphicalPolkitSession,
	isPolkitAgentMissing,
	isMacAuthUnavailable,
	headlessHandover,
};

const NO_TTY_HINT =
	'当前会话没有 TTY，也无法弹出任何认证界面：请在交互式终端运行 pi 后重试，或按最小授权原则用 visudo 为需要的具体命令配置 NOPASSWD，或在另一个终端手动执行。';

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: 'ask_sudo',
		label: '请求管理员权限',
		description:
			"Run one executable as administrator after user approval in pi. On Linux authorization uses polkit/pkexec: desktop sessions show a GUI dialog, while headless/SSH sessions hand over pi's own terminal so the user can type the password into pkexec's textual prompt; an interactive sudo session is the last resort when polkit is missing. On macOS osascript is used, with the same terminal fallback when no GUI session is available. Working directory is the root user's home on Linux (pkexec) and / on macOS; interactive fallbacks keep the current directory. Use absolute paths. Never pass passwords.",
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

			// 可否让出前台真终端（与 ssh-run 相同的判定）
			const canHandover = ctx.mode === 'tui' && Boolean(process.stdout.isTTY);
			const graphical = linux ? hasGraphicalPolkitSession(process.env) : true;

			const preview = JSON.stringify(argv, null, 2).replace(
				/[\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/gu,
				(char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
			);
			const cwd = linux ? 'root 用户的主目录' : '/';
			const extra = linux
				? graphical
					? ''
					: canHandover
						? '\n\n（无头会话：批准后 pi 将让出终端，认证与输出直接在该终端进行，密码由你输入。）'
						: `\n\n（无头会话且本会话没有 TTY：${NO_TTY_HINT}）`
				: '';
			const approved = await ctx.ui.confirm('以管理员身份运行？', `工作目录 ${cwd}\n${preview}${extra}`, {
				signal,
			});
			signal?.throwIfAborted();
			if (!approved) throw new Error('用户取消了管理员命令。');

			// —— 共用小件 ——
			/** 可执行文件是否可用（--version 能启动即算；中止原样抛出） */
			const probe = async (cmd: string) => {
				try {
					await pi.exec(cmd, ['--version'], { signal, maxBuffer: 4096 });
					return true;
				} catch (e) {
					if (signal?.aborted) throw e;
					return false;
				}
			};
			const outputOf = (r: any) =>
				[r.stdout, r.stderr].filter(Boolean).join('\n').slice(-16000);

			/** pi.exec 抛错时的分类：被中止属正常路径原样抛出；其余视为「pkexec 无法启动」。
			 *  可让出终端 → sudo 兜底；否则如实报错附指引。 */
			const handleLaunchError = (launcher: string, e: unknown): Promise<any> => {
				if (signal?.aborted) throw e;
				const msg = e instanceof Error ? e.message : String(e);
				if (canHandover) {
					const plan = headlessHandover(false);
					return ttyResult([...plan.prefix, ...argv], plan.cwd, plan.channel, `${launcher} 无法启动（${msg}），${plan.note}`);
				}
				throw new Error(`${launcher} 无法启动（${msg}）；${NO_TTY_HINT}`);
			};

			/** 让出终端的交互会话：输出实时显示在用户终端，pi 只回收退出码 */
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
				if (graphical) {
					// 桌面会话：GUI polkit 认证框（原行为）
					let result: any;
					try {
						result = await pi.exec('pkexec', ['--disable-internal-agent', ...argv], { signal });
					} catch (e) {
						return await handleLaunchError('pkexec', e);
					}
					const output = outputOf(result);
					if (result.code === 0)
						return {
							content: [{ type: 'text', text: output || '执行成功。' }],
							details: { code: 0, channel: 'pkexec', interactive: false },
						};
					// 桌面代理没起来（Hyprland 未启动代理等）：自动降级为 pkexec 内置文本认证
					if (isPolkitAgentMissing(output) && canHandover) {
						const plan = headlessHandover(true, await probe('pkttyagent'));
						return await ttyResult([...plan.prefix, ...argv], plan.cwd, plan.channel,
							`桌面未找到可用的 polkit 认证代理，已改用文本认证（${plan.note}）`, plan.ttyAgent);
					}
					const hint = isPolkitAgentMissing(output) && !canHandover
						? `；${NO_TTY_HINT}`
						: '；若未出现认证框，请检查当前桌面的 polkit 认证代理';
					throw new Error(`管理员命令失败（退出码 ${result.code}）${hint}\n${output}`);
				}

				// 无头会话
				if (canHandover) {
					const hasPkexec = await probe('pkexec');
					const plan = headlessHandover(hasPkexec, hasPkexec && (await probe('pkttyagent')));
					return await ttyResult([...plan.prefix, ...argv], plan.cwd, plan.channel, plan.note, plan.ttyAgent);
				}
				// 无 TTY：原样执行一次（快速失败），如实返回结果与指引，不静默改道
				let result: any;
				try {
					result = await pi.exec('pkexec', ['--disable-internal-agent', ...argv], { signal });
				} catch (e) {
					return await handleLaunchError('pkexec', e);
				}
				const output = outputOf(result);
				const hint = isPolkitAgentMissing(output) ? `；${NO_TTY_HINT}` : '';
				throw new Error(`管理员命令失败（退出码 ${result.code}）${hint}\n${output}`);
			}

			// macOS：osascript 优先，无法弹认证界面时降级 sudo 会话
			let result: any;
			try {
				result = await pi.exec('/usr/bin/osascript', ['-e', macScript, '--', ...argv], { signal });
			} catch (e) {
				return await handleLaunchError('osascript', e);
			}
			const output = outputOf(result);
			if (result.code === 0)
				return {
					content: [{ type: 'text', text: output || '执行成功。' }],
					details: { code: 0, channel: 'osascript', interactive: false },
				};
			if (isMacAuthUnavailable(output) && canHandover) {
				const plan = headlessHandover(false);
				return await ttyResult([...plan.prefix, ...argv], plan.cwd, plan.channel,
					'osascript 无法弹出认证界面（SSH 会话无 GUI 等），已降级为 sudo 会话');
			}
			throw new Error(`管理员命令失败（退出码 ${result.code}）\n${output}`);
		},
	});
}
