/**
 * ssh-run.ts — 远程命令执行 + 远程 sudo 审批
 *
 * 痛点：
 *   1. 让 pi 在远端跑命令时，模型得手工拼 `ssh host "…"`，转义/超时/输出截断全靠碰运气；
 *   2. 远端需要 sudo 的命令没有任何审批环节。
 *
 * 提供：
 *   - `ssh_run` 工具：在远端主机执行 shell 命令，自动处理 cwd、超时与输出截断；
 *     host 省略时使用 `/remote default` 设置的默认主机。
 *   - 远程 sudo/su/pkexec（尽力而为的正则识别，含绝对路径与引号上下文）→ 先弹确认框（与本地 ask_sudo
 *     同款 UX），拒绝即中止。sudo/sudoedit 先静默探测免密/票据；需要密码时 pi 让出前台真终端
 *     （官方 interactive-shell 同款机制）：你直接输 sudo 密码——密码走 键盘→内核 tty→ssh→远端
 *     pty，完全不经插件/模型/会话；输出实时显示在你的终端，pi 不记录正文、只回收退出码。
 *     su/pkexec 无法预校验 → 原样执行 + 手动 `ssh -t` 指引。
 *     ⚠️ 识别是尽力而为、不是安全边界：命令文本匹配无法保证脚本内部嵌套的提权操作经过审批，
 *     真正的特权边界仍应在远端 sudoers / 主机本身。
 *   - `/remote` 命令：default <主机>|off、test [主机]、hosts（列 ~/.ssh/config 别名）。
 *
 * 连接：BatchMode=yes（密钥认证，禁止交互输密码）+ `-T -n`（无 TTY、不占 stdin）
 *   + ControlMaster 复用（ControlPersist 15m，僵死 socket 自动绕过重试一次）。
 *   首次连接的新主机请先手动 ssh 一次完成主机密钥确认。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// ---------- 配置 ----------

const AGENT_DIR = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
const SETTINGS_FILE = path.join(AGENT_DIR, "cache", "ssh-remote.json");

/** 默认命令超时（秒） */
const DEFAULT_TIMEOUT_SEC = 120;
/** 命令超时上限（秒） */
const MAX_TIMEOUT_SEC = 3600;
/** 返回给模型的最大输出长度（字符，尾部截取） */
const OUTPUT_LIMIT = 40_000;
/** 单次 ssh 输出捕获上限（超出由 pi 终止命令） */
const MAX_BUFFER = 8 * 1024 * 1024;
/** ssh 连接层超时（秒） */
const CONNECT_TIMEOUT_SEC = 10;
/** ControlMaster 连接复用保活时间 */
const CONTROL_PERSIST = "15m";

const CONTROL_PATH = path.join(os.homedir(), ".ssh", "control-%C");

type RemoteSettings = { defaultHost?: string | null };
let settings: RemoteSettings = {};

function loadSettings() {
	try {
		settings = JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8"));
	} catch {
		settings = {};
	}
}
function saveSettings() {
	try {
		fs.mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true });
		fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2) + "\n");
	} catch {
		/* 设置写失败不影响功能 */
	}
}

// ---------- 辅助 ----------

/** 目标必须是合法的 ssh destination（别名或 user@host[:port]），防止被当成 ssh 选项 */
function validHost(host: string): boolean {
	return (
		host.length > 0 &&
		!host.startsWith("-") &&
		!host.includes("=") &&
		!/[\s\x00-\x1f\x7f]/.test(host)
	);
}

/** POSIX 单引号转义，用于远端 shell 的 cwd 参数 */
function shQuote(s: string): string {
	return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * 尽力而为的提权命令识别（保守方向宁可误报）：覆盖绝对路径（/usr/bin/sudo）、引号上下文，
 * 以及 su 的全部形态 —— 任意目标用户（su postgres -c …）、长选项（su --login）、裸 su。
 * 代价是自然文本（如 "fake su story"）也会触发确认框；命令文本匹配无法保证脚本内部
 * 嵌套的提权操作经过审批，真正的边界在远端 sudoers
 */
const PRIV_SEP = "[\\s;&|(`<>!\"'/]";
const SUDO_RE = new RegExp(`(?:^|${PRIV_SEP})(?:sudo|sudoedit|pkexec|su)\\b`, "i");
function mentionsSudo(command: string): boolean {
	return SUDO_RE.test(command);
}

/** 远端 sudo 密码类失败 → 给出 NOPASSWD 配置指引（中英文 sudo 报错都识别） */
function sudoPasswordHint(output: string): string | null {
	if (
		/a terminal is required|no password was provided|a password is required|incorrect password|authentication failure|需要终端来进行身份验证|需要密码|读取密码|密码错误|认证失败|身份验证失败/i.test(
			output,
		)
	)
		return "远端 sudo 需要密码：本工具无 TTY。请按最小授权原则在远端 `sudo visudo` 为需要的具体命令配置 NOPASSWD（不要放开全部命令），或手动 `ssh -t <主机>` 交互执行。";
	return null;
}

/** 远端 sudo 密码类报错判定（中英文）。仅用于给非交互失败结果附手动指引；
 * 通道在首次执行前已选定，认证失败一律如实返回退出码，绝不触发自动重跑 */
function isSudoPasswordNeeded(output: string): boolean {
	return /a password is required|no password was provided|a terminal is required|incorrect password|authentication failure|需要终端来进行身份验证|需要密码|读取密码|密码错误|认证失败|身份验证失败/i.test(
		output,
	);
}

/** 命令里是否有可走凭据票据机制的 sudo/sudoedit（su、pkexec 无法预校验） */
function hasSudoToken(cmd: string): boolean {
	return new RegExp(`(?:^|${PRIV_SEP})(?:sudo|sudoedit)\\b`).test(cmd);
}

/** pi 让出前台真终端的交互式 sudo 会话（pi 官方 interactive-shell 示例同款机制）：
 * TUI stop → 清屏 → `ssh -tt`（stdio: inherit、直连、不套 bash、不记 tee）接管真终端，
 * 用户亲手输入 sudo 密码：密码走 键盘→内核 tty→ssh→远端 pty→sudo，完全不经过插件、
 * 模型、会话；输出实时显示在用户终端，pi 不记录正文，只回收 ssh 的退出码。
 * 会话结束/超时/中止后在 close/error 回调里恢复 TUI；超时或中止被杀的会话不自动重跑
 * （远端命令状态未知）。ControlMaster 复用连接加速；此处不设 BatchMode（允许交互认证）。 */
function runTtySudo(
	host: string,
	shellCmd: string,
	timeoutMs: number,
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
			`\x1b[2J\x1b[H↯ pi 已让出终端 —— 在下面直接与远端交互（sudo 密码由你输入，pi 不经手）\n主机: ${host}\n(Ctrl-C 可中止；结束后 pi 自动接回)\n\n`,
		);
		const child = spawn(
			"ssh",
			[
				"-o",
				`ConnectTimeout=${CONNECT_TIMEOUT_SEC}`,
				"-o",
				"ControlMaster=auto",
				"-o",
				`ControlPath=${CONTROL_PATH}`,
				"-o",
				`ControlPersist=${CONTROL_PERSIST}`,
				"-tt",
				host,
				shellCmd,
			],
			{ stdio: "inherit" },
		);
		const hardKill = () => {
			killed = true;
			try {
				child.kill("SIGTERM");
			} catch { /* ignore */ }
			setTimeout(() => {
				try {
					child.kill("SIGKILL");
				} catch { /* ignore */ }
			}, 1000);
		};
		const timer = setTimeout(hardKill, timeoutMs);
		const onAbort = () => hardKill();
		signal?.addEventListener("abort", onAbort, { once: true });
		let settled = false; // error 之后 close 还会补发一次：防重入，TUI 只能恢复一次
		const finish = () => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			try {
				tui.start();
				tui.requestRender(true);
			} catch { /* ignore */ }
			done(null);
			onEnd({ code: code ?? 1, killed, err: spawnErr });
		};
		child.on("close", (c: number | null, sig: string | null) => {
			if (sig) killed = true;
			code = c ?? (sig ? 128 : 1);
			finish();
		});
		child.on("error", (e: Error) => {
			spawnErr = e.message;
			code = 1;
			finish();
		});
		// custom 组件从不真正渲染（TUI 已停）；返回空组件直到 done()
		return { render: () => [], invalidate: () => {} };
	});
}

/** 仅供单测：内部纯函数 */
export const __internals = { hasSudoToken, isSudoPasswordNeeded };

/** ssh 固定参数；mux=false 时不走 ControlMaster（兜底重试用） */
function sshArgs(host: string, mux: boolean): string[] {
	const args = ["-o", "BatchMode=yes", "-o", `ConnectTimeout=${CONNECT_TIMEOUT_SEC}`, "-T", "-n"];
	if (mux)
		args.push(
			"-o",
			"ControlMaster=auto",
			"-o",
			`ControlPath=${CONTROL_PATH}`,
			"-o",
			`ControlPersist=${CONTROL_PERSIST}`,
		);
	args.push("--", host);
	return args;
}

/** 解析 ~/.ssh/config 的 Host 别名（忽略通配模式） */
function sshConfigHosts(): string[] {
	try {
		const text = fs.readFileSync(path.join(os.homedir(), ".ssh", "config"), "utf8");
		const hosts: string[] = [];
		for (const line of text.split("\n")) {
			const m = /^Host\s+(.+)$/i.exec(line.trim());
			if (!m) continue;
			for (const h of m[1].split(/\s+/)) {
				if (h && h !== "*" && !h.includes("*") && !h.includes("?")) hosts.push(h);
			}
		}
		return [...new Set(hosts)];
	} catch {
		return [];
	}
}

/** 连通性探测（/remote default、/remote test 使用） */
async function probeHost(
	pi: ExtensionAPI,
	host: string,
): Promise<{ ok: boolean; ms: number; error?: string }> {
	const t0 = Date.now();
	try {
		const r = await pi.exec("ssh", [...sshArgs(host, true), "echo pi-remote-ok"], {
			timeout: 20_000,
			maxBuffer: 4096,
		});
		const ms = Date.now() - t0;
		if (r.code === 0) return { ok: true, ms };
		return {
			ok: false,
			ms,
			error: [r.stdout, r.stderr].filter(Boolean).join("\n").slice(-2000),
		};
	} catch (e) {
		return { ok: false, ms: Date.now() - t0, error: e instanceof Error ? e.message : String(e) };
	}
}

// ---------- 插件主体 ----------

export default function (pi: ExtensionAPI) {
	loadSettings();

	// ControlMaster socket 目录懒建（与 ssh 自身行为一致）
	try {
		fs.mkdirSync(path.join(os.homedir(), ".ssh"), { recursive: true });
	} catch {
		/* ignore */
	}

	pi.registerTool({
		name: "ssh_run",
		label: "SSH 远程执行",
		description:
			"Run a shell command on a remote host over SSH and return combined stdout/stderr with the exit code. The host must be an ~/.ssh/config alias or user@host[:port] with key-based auth (interactive passwords are disabled). Supports an optional remote cwd and a timeout (default 120s). When host is omitted, the default host set via /remote default is used. Commands that appear to need sudo trigger a user-approval dialog first; if the remote sudo needs a password, pi hands over its own terminal for an interactive ssh session (the password never passes through pi) and reads back only the exit code.",
		promptSnippet: "Run shell commands on a remote host over SSH (default host, cwd, timeout, sudo approval)",
		promptGuidelines: [
			"Use ssh_run (not local bash wrapping ssh) whenever a command should run on a remote server; it handles quoting, timeouts and output limits, and asks the user before any detected remote sudo.",
			"In ssh_run, a pipeline's exit code is the last stage's: prepend `set -o pipefail;` or drop the pipe when the exit status of a sudo stage matters.",
		],
		parameters: Type.Object({
			command: Type.String({ description: "Shell command to run on the remote host" }),
			host: Type.Optional(
				Type.String({
					description:
						"SSH destination: ~/.ssh/config alias or user@host[:port]. Omit to use the default host set via /remote default.",
				}),
			),
			cwd: Type.Optional(
				Type.String({
					description: "Remote working directory to cd into before running the command",
				}),
			),
			timeoutSec: Type.Optional(
				Type.Number({
					description: `Command timeout in seconds (default ${DEFAULT_TIMEOUT_SEC}, max ${MAX_TIMEOUT_SEC})`,
				}),
			),
		}),
		async execute(_id, params, signal, _onUpdate, ctx) {
			const host = (params.host?.trim() || settings.defaultHost || "").trim();
			if (!host)
				throw new Error("未指定 host，且未设置默认主机。先运行 /remote default <主机>，或显式传 host。");
			if (!validHost(host)) throw new Error(`非法的 SSH 目标: ${JSON.stringify(host)}`);
			const command = (params.command ?? "").trim();
			if (!command) throw new Error("command 不能为空。");

			// 远程提权 → 先征求用户批准（同本地 ask_sudo 的体验）
			if (mentionsSudo(command)) {
				if (!ctx.hasUI)
					throw new Error("远程 sudo 命令需要交互确认，但当前 pi 会话没有 UI。");
				const preview =
					`主机: ${host}${params.cwd ? `\n目录: ${params.cwd}` : ""}\n命令:\n${command}\n\n批准后执行；若远端 sudo 需要密码，pi 将临时让出终端，由你直接输入（密码不经插件），结束后 pi 自动接回并读取退出码。`;
				const ok = await ctx.ui.confirm("在远程主机上执行 sudo？", preview, { signal });
				signal?.throwIfAborted();
				if (!ok) throw new Error("用户拒绝了该远程管理员命令。");
			}

			const timeoutSec = Math.min(
				Math.max(Math.round(params.timeoutSec ?? DEFAULT_TIMEOUT_SEC), 1),
				MAX_TIMEOUT_SEC,
			);
			let shell = command;
			if (params.cwd?.trim()) shell = `cd ${shQuote(params.cwd.trim())} && ${command}`;

			const t0 = Date.now();
			const run = (mux: boolean) =>
				pi.exec("ssh", [...sshArgs(host, mux), shell], {
					signal,
					timeout: timeoutSec * 1000,
					maxBuffer: MAX_BUFFER,
				});
			try {
				let result: any;
				let output = "";
				let interactive = false;
				const sudoable = mentionsSudo(command) && hasSudoToken(command);

				// sudo/sudoedit 且有 UI：在首次执行前用 `sudo -n true` 探测当前认证状态以选定通道
				// （探测不改动任何东西，但可能在远端留下 sudo 审计记录），
				// 选定后不再切换（as-is 中途撞密码墙也不重跑——前缀副作用可能已执行，宁可如实报失败）
				if (sudoable && ctx.hasUI) {
					const probe = await pi.exec("ssh", [...sshArgs(host, true), "sudo -n true"], {
						signal,
						timeout: Math.min(30_000, timeoutSec * 1000),
						maxBuffer: 4096,
					});
					if (probe.code === 0 || probe.code === 255) {
						// 0=免密/有票据 255=SSH 层故障 → 原样执行一次（透传真实结果）
						result = await run(true);
					} else if (ctx.mode === "tui" && process.stdout.isTTY) {
						// 需要密码 → pi 让出前台真终端：你亲手输 sudo 密码（密码不经插件、不进会话）
						result = await new Promise<any>((resolve) =>
							runTtySudo(
								host,
								shell,
								Math.max(timeoutSec, 300) * 1000,
								signal,
								ctx,
								(info) =>
									resolve({
										stdout: "",
										stderr: "",
										code: info.code,
										killed: info.killed,
										spawnErr: info.err,
									}),
							),
						);
						interactive = true;
					} else {
						// 非 TUI 会话（RPC/重定向输出）无法让出终端 → 原样执行，失败时给手动指引
						result = await run(true);
					}
				} else {
					result = await run(true);
				}
				output = [result.stdout, result.stderr].filter(Boolean).join("\n");
				// ControlMaster 僵死 socket 兜底：去掉复用再试一次
				if (
					!interactive &&
					result.code === 255 &&
					/mux|ControlSocket|Multiplexor/i.test(output)
				) {
					result = await run(false);
					output = [result.stdout, result.stderr].filter(Boolean).join("\n");
				}

				const timedOut =
					Boolean(result.killed) && Date.now() - t0 >= timeoutSec * 1000 - 250;

				let text = output;
				let truncated = false;
				if (text.length > OUTPUT_LIMIT) {
					text = `…(前面已截去 ${text.length - OUTPUT_LIMIT} 字符)\n${text.slice(-OUTPUT_LIMIT)}`;
					truncated = true;
				}
				if (!text.trim() && result.code === 0) text = "(无输出)";

				const notes: string[] = [`[ssh ${host} · exit ${result.code}]`];
				if (result.code === 255)
					notes.push(
						"ssh 连接失败：检查 ~/.ssh/config 别名、密钥认证（BatchMode 禁止交互输密码）与主机密钥（首次连接请先手动 ssh 一次）。",
					);
				if (interactive) {
					notes.push(
						`在 pi 让出终端的交互会话中执行：输出实时显示在你的终端（pi 不记录正文），pi 只回收退出码；sudo 密码由你亲手输入，未经插件。${result.spawnErr ? `（spawn 异常: ${result.spawnErr}）` : ""}`,
					);
					if (result.killed)
						notes.push(
							"会话被本地终止（超时 / 中止）：远端命令状态未知，未自动重跑——请先核实远端状态，必要时重新运行。",
						);
				} else {
					// 不看 exit code 直接扫描：管道（sudo x | tail）会用末段 exit 0 掩盖 sudo 失败
					const pw = sudoPasswordHint(output);
					if (pw) notes.push(pw);
				}
				if (timedOut)
					notes.push(`已超时（${timeoutSec}s）：本地 ssh 已终止，远端进程可能仍在运行。`);
				else if (result.killed) notes.push("命令被 pi 终止（超时 / 中断 / 输出超限）。");
				if (truncated) notes.push("输出超长，仅保留末尾部分。");

				return {
					content: [{ type: "text", text: [text.trim(), ...notes].join("\n\n") }],
					details: { host, exitCode: result.code, killed: result.killed, truncated, timeoutSec, interactive },
					isError: result.code !== 0,
				};
			} catch (e) {
				if (signal?.aborted) throw e;
				return {
					content: [
						{ type: "text", text: `ssh 执行异常: ${e instanceof Error ? e.message : e}` },
					],
					details: { host },
					isError: true,
				};
			}
		},
	});

	// /remote — 默认主机与连通性管理
	pi.registerCommand("remote", {
		description: "SSH 远程执行设置：default <主机>|off、test [主机]、hosts",
		handler: async (args: string, ctx) => {
			const argv = (args || "").trim().split(/\s+/).filter(Boolean);
			const [sub, ...rest] = argv;

			if (!sub) {
				const hosts = sshConfigHosts();
				return ctx.ui.notify(
					[
						`默认远程主机: ${settings.defaultHost ?? "未设置"}`,
						`~/.ssh/config 别名: ${hosts.length ? hosts.join(", ") : "（无）"}`,
						"用法: /remote default <主机> | default off | test [主机] | hosts",
					].join("\n"),
					"info",
				);
			}

			if (sub === "hosts") {
				const hosts = sshConfigHosts();
				return ctx.ui.notify(
					hosts.length ? hosts.join("\n") : "~/.ssh/config 中没有别名",
					hosts.length ? "info" : "warning",
				);
			}

			if (sub === "default") {
				const target = rest[0];
				if (!target || target === "off" || target === "none") {
					settings.defaultHost = null;
					saveSettings();
					return ctx.ui.notify("已清除默认远程主机", "info");
				}
				if (!validHost(target))
					return ctx.ui.notify(`非法的 SSH 目标: ${JSON.stringify(target)}`, "error");
				const probe = await probeHost(pi, target);
				if (!probe.ok)
					return ctx.ui.notify(
						`探测 ${target} 失败（保持原默认 ${settings.defaultHost ?? "未设置"}）:\n${probe.error ?? `exit ≠ 0（${probe.ms}ms）`}`,
						"warning",
					);
				settings.defaultHost = target;
				saveSettings();
				return ctx.ui.notify(`默认远程主机已设为 ${target}（探测成功 ${probe.ms}ms）`, "info");
			}

			if (sub === "test") {
				const target = rest[0] || settings.defaultHost || "";
				if (!target) return ctx.ui.notify("未指定主机，且未设置默认主机", "warning");
				if (!validHost(target))
					return ctx.ui.notify(`非法的 SSH 目标: ${JSON.stringify(target)}`, "error");
				const probe = await probeHost(pi, target);
				return ctx.ui.notify(
					probe.ok
						? `${target} 连接正常（${probe.ms}ms）`
						: `${target} 连接失败:\n${probe.error}`,
					probe.ok ? "info" : "warning",
				);
			}

			return ctx.ui.notify(
				"用法: /remote default <主机>|off | test [主机] | hosts",
				"warning",
			);
		},
	});
}
