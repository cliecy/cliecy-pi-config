import { isIP } from "node:net";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
// child_process 默认导出单独引一份：tests/workflows.test.mjs 靠 t.mock.method 统计 spawn
// 调用来验证预检与交互派发共用同一期限与目标，而 bun 下具名 ESM 绑定不会被桩替换。
import childProcess from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";


const AGENT_DIR = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
const SETTINGS_FILE = path.join(AGENT_DIR, "cache", "ssh-remote.json");

const DEFAULT_TIMEOUT_SEC = 120;
const MAX_TIMEOUT_SEC = 3600;
const OUTPUT_LIMIT = 40_000;
const MAX_BUFFER = 8 * 1024 * 1024;
const CONNECT_TIMEOUT_SEC = 10;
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
	}
}


function destinationArgs(host: string): string[] | undefined {
	if (!host || host.startsWith("-") || /[=\s\x00-\x1f\x7f]/.test(host)) return;
	const match = /^(?:([^@:/]+)@)?(?:\[([^\]]+)\]|([^@:\[\]]+))(?::([0-9]+))?$/.exec(host);
	if (!match) {
		const bare = host.split("@");
		if (bare.length <= 2 && isIP(bare.at(-1)!) === 6) return ["--", host];
		return;
	}
	const [, user, ipv6, name, port] = match;
	if (ipv6 && isIP(ipv6) !== 6) return;
	if (port && (Number(port) < 1 || Number(port) > 65535)) return;
	const target = (user ? user + "@" : "") + (ipv6 ?? name);
	return port ? ["-p", port, "--", target] : ["--", target];
}

function shQuote(s: string): string {
	return `'${s.replace(/'/g, `'\\''`)}'`;
}

function commandHeads(command: string): string[] {
	const heads: string[] = [];
	const segments: string[] = [];
	let cur = "";
	let inSingle = false;
	let inDouble = false;
	let escaped = false;
	for (let i = 0; i < command.length; i++) {
		const ch = command[i];
		const next = command[i + 1] ?? "";
		if (escaped) {
			cur += ch;
			escaped = false;
			continue;
		}
		if (inSingle) {
			cur += ch;
			if (ch === "'") inSingle = false;
			continue;
		}
		if (ch === "\\") {
			cur += ch;
			escaped = true;
			continue;
		}
		if (ch === '"') {
			inDouble = !inDouble;
			cur += ch;
			continue;
		}
		if (inDouble) {
			cur += ch;
			continue;
		}
		if (ch === "'") {
			inSingle = true;
			cur += ch;
			continue;
		}
		if (ch === ";" || ch === "\n") {
			if (cur.trim()) segments.push(cur.trim());
			cur = "";
			continue;
		}
		if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
			if (cur.trim()) segments.push(cur.trim());
			cur = "";
			i += 1;
			continue;
		}
		if (ch === "|") {
			if (cur.trim()) segments.push(cur.trim());
			cur = "";
			continue;
		}
		cur += ch;
	}
	if (cur.trim()) segments.push(cur.trim());
	for (const seg of segments) {
		const cleaned = seg.replace(/^[(![\s]+/, "");
		const tokens = cleaned.split(/\s+/);
		let idx = 0;
		while (idx < tokens.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx]) || tokens[idx] === "env" || tokens[idx] === "command" || tokens[idx] === "nohup" || tokens[idx] === "time")) {
			idx += 1;
		}
		const head = tokens[idx];
		if (head) heads.push(path.basename(head.replace(/^["']|["']$/g, "")).toLowerCase());
	}
	return heads;
}

const PRIV_HEADS = new Set(["sudo", "sudoedit", "pkexec", "su"]);
const SUDO_HEADS = new Set(["sudo", "sudoedit"]);

function mentionsSudo(command: string): boolean {
	return commandHeads(command).some(h => PRIV_HEADS.has(h));
}

function sudoPasswordHint(output: string): string | null {
	if (
		/a terminal is required|no password was provided|a password is required|incorrect password|authentication failure|需要终端来进行身份验证|需要密码|读取密码|密码错误|认证失败|身份验证失败/i.test(
			output,
		)
	)
		return "远端 sudo 需要密码：本工具无 TTY。请按最小授权原则在远端 `sudo visudo` 为需要的具体命令配置 NOPASSWD（不要放开全部命令），或手动 `ssh -t <主机>` 交互执行。";
	return null;
}

function isSudoPasswordNeeded(output: string): boolean {
	return /a password is required|no password was provided|a terminal is required|incorrect password|authentication failure|需要终端来进行身份验证|需要密码|读取密码|密码错误|认证失败|身份验证失败/i.test(
		output,
	);
}

function hasSudoToken(cmd: string): boolean {
	return commandHeads(cmd).some(h => SUDO_HEADS.has(h));
}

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
		const child = childProcess.spawn(
			"ssh",
			[...sshArgs(host, true), shellCmd],
			{ stdio: "inherit" },
		);
		const ignoreSigint = () => {};
		process.on("SIGINT", ignoreSigint);
		let killTimer: ReturnType<typeof setTimeout> | undefined;
		const hardKill = () => {
			killed = true;
			try {
				child.kill("SIGTERM");
			} catch {  }
			killTimer = setTimeout(() => {
				try {
					child.kill("SIGKILL");
				} catch {  }
			}, 1000);
		};
		const timer = setTimeout(hardKill, timeoutMs);
		const onAbort = () => hardKill();
		signal?.addEventListener("abort", onAbort, { once: true });
		let settled = false;
		const finish = () => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (killTimer) clearTimeout(killTimer);
			process.off("SIGINT", ignoreSigint);
			signal?.removeEventListener("abort", onAbort);
			try {
				tui.start();
				tui.requestRender(true);
			} catch {  }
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
		return { render: () => [], invalidate: () => {} };
	});
}

export const __internals = { hasSudoToken, isSudoPasswordNeeded };

function sshArgs(host: string, interactive = false): string[] {
	const destination = destinationArgs(host);
	if (!destination) throw new Error("非法的 SSH 目标");
	return [
		"-o", `ConnectTimeout=${CONNECT_TIMEOUT_SEC}`,
		"-o", "ControlMaster=auto", "-o", `ControlPath=${CONTROL_PATH}`,
		"-o", `ControlPersist=${CONTROL_PERSIST}`,
		...(interactive ? ["-tt"] : ["-o", "BatchMode=yes", "-T", "-n"]),
		...destination,
	];
}

function sshConfigHosts(): string[] {
	try {
		const text = fs.readFileSync(path.join(os.homedir(), ".ssh", "config"), "utf8");
		const hosts: string[] = [];
		for (const line of text.split("\n")) {
			const cleaned = line.replace(/#.*$/, "").trim();
			const m = /^Host(?:\s+|=)(.+)$/i.exec(cleaned);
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

async function probeHost(
	pi: ExtensionAPI,
	host: string,
): Promise<{ ok: boolean; ms: number; error?: string }> {
	const t0 = Date.now();
	try {
		const r = await pi.exec("ssh", [...sshArgs(host), "echo pi-remote-ok"], {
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


export default function (pi: ExtensionAPI) {
	loadSettings();

	try {
		fs.mkdirSync(path.join(os.homedir(), ".ssh"), { recursive: true, mode: 0o700 });
	} catch {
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
			if (!params.host?.trim()) loadSettings();
			const host = (params.host?.trim() || settings.defaultHost || "").trim();
			if (!host)
				throw new Error("未指定 host，且未设置默认主机。先运行 /remote default <主机>，或显式传 host。");
			if (!destinationArgs(host)) throw new Error(`非法的 SSH 目标: ${JSON.stringify(host)}`);
			const command = (params.command ?? "").trim();
			if (!command) throw new Error("command 不能为空。");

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
			if (params.cwd?.trim()) shell = `cd ${shQuote(params.cwd.trim())} && {\n${command}\n}`;

			const t0 = Date.now();
			const remaining = () => {
				signal?.throwIfAborted();
				const ms = timeoutSec * 1000 - (Date.now() - t0);
				if (ms <= 0) throw new Error(`SSH 操作已超时（${timeoutSec}s）`);
				return ms;
			};
			const run = () =>
				pi.exec("ssh", [...sshArgs(host), shell], {
					signal,
					timeout: remaining(),
					maxBuffer: MAX_BUFFER,
				});
			try {
				let result: any;
				let interactive = false;
				const sudoable = mentionsSudo(command) && hasSudoToken(command);

				if (sudoable && ctx.hasUI) {
					const probe = await pi.exec("ssh", [...sshArgs(host), "sudo -n true"], {
						signal,
						timeout: Math.min(30_000, remaining()),
						maxBuffer: 4096,
					});
					if (probe.code === 0 || probe.code === 255) {
						result = await run();
					} else if (ctx.mode === "tui" && process.stdout.isTTY) {
						result = await new Promise<any>((resolve) =>
							runTtySudo(
								host,
								shell,
								remaining(),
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
						result = await run();
					}
				} else {
					result = await run();
				}
				const output = [result.stdout, result.stderr].filter(Boolean).join("\n");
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
						"SSH 返回 255，远端执行结果未知。请核实远端状态。检查 ~/.ssh/config 别名、密钥认证（BatchMode 禁止交互输密码）与主机密钥（首次连接请先手动 ssh 一次）。",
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
				if (!destinationArgs(target))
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
				if (!destinationArgs(target))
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
