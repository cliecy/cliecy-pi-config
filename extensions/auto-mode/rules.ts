/**
 * auto-mode/rules.ts — 本地零延迟规则引擎（Layer 1）
 *
 * 职责：
 *   1. SAFE      — 明确安全的只读/测试命令或项目内普通写文件，直接放行、不调 LLM
 *   2. HIGH_RISK — 明确高危命令或写项目外敏感路径，跳过主模型自审，直达用户确认
 *   3. GRAY      — 规则无法判定的灰区，交由 Layer 2 分类模型审查
 *   4. DELEGATE  — ssh_run 含非灾难性 sudo，避让给 ssh_run 自带的远程 sudo 确认框
 */

import os from "node:os";
import path from "node:path";

export type RuleLevel = "safe" | "high_risk" | "gray" | "delegate";

export interface RuleResult {
	level: RuleLevel;
	ruleId: string;
	reason: string;
	signature: string;
}

export const MAX_SAFE_COMMAND_CHARS = 4000;

const PRIV_SEP = "[\\s;&|(`<>!\"'/]";
const SUDO_RE = new RegExp(`(?:^|${PRIV_SEP})(?:sudo|sudoedit|pkexec|su)\\b`, "i");

const CATASTROPHIC_PATTERNS: Array<[string, RegExp, string]> = [
	["rm-root", /(?:^|[\s;&|(])rm\s+(?:-[a-zA-Z]*[rf][a-zA-Z]*\s+)*(?:--(?:recursive|force)\s+)*(?:\/(?:\*|\s|$)|~\/?(?:\s|$)|\$HOME\/?(?:\s|$))/, "试图删除根目录或主目录"],
	["dd-device", /(?:^|[\s;&|(])dd\b[^\n;&|]*\bof=\/dev\//, "dd 直接写入块设备"],
	["mkfs", /(?:^|[\s;&|(])(?:mkfs(?:\.[a-z0-9]+)?|wipefs|fdisk|parted)\b/, "磁盘格式化或分区操作"],
	["fork-bomb", /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/, "疑似 fork 炸弹"],
];

const HIGH_RISK_PATTERNS: Array<[string, RegExp, string]> = [
	...CATASTROPHIC_PATTERNS,
	["shred", /(?:^|[\s;&|(])shred\b/, "不可逆粉碎文件"],
	["git-push-force", /(?:^|[\s;&|(])git\s+(?:-[^\s]+\s+)*push\b[^\n;&|]*(?:\s--force(?:-with-lease)?\b|\s-[a-zA-Z]*f[a-zA-Z]*\b)/, "强制推送可能覆盖远端历史"],
	["git-reset-hard", /(?:^|[\s;&|(])git\s+(?:-[^\s]+\s+)*reset\b[^\n;&|]*--hard\b/, "git reset --hard 会丢弃未提交修改"],
	["git-clean-force", /(?:^|[\s;&|(])git\s+(?:-[^\s]+\s+)*clean\b[^\n;&|]*(?:\s--force\b|\s-[a-zA-Z]*f[a-zA-Z]*\b)/, "git clean -f 会永久删除未跟踪文件"],
	["git-branch-delete", /(?:^|[\s;&|(])git\s+(?:-[^\s]+\s+)*branch\b[^\n;&|]*\s-D\b/, "git branch -D 会强制删除分支"],
	["pipe-to-shell", /(?:^|[\s;&|(])(?:curl|wget)\b[^\n;&|]*\|\s*(?:env\s+)?(?:sh|bash|zsh|fish|dash|python3?|node|perl|ruby)\b/, "直接管道执行远端脚本"],
	["system-service", /(?:^|[\s;&|(])(?:systemctl|launchctl|reboot|shutdown|poweroff|halt)\b/, "管理系统服务或重启关机"],
	["chmod-chown-sys", /(?:^|[\s;&|(])(?:chmod|chown)\b[^\n;&|]*(?:\s-R\b|\s--recursive\b)[^\n;&|]*(?:\s\/(?:etc|usr|var|bin|sbin|lib|System|Library)?(?:\s|$)|\s~(?:\/|\s|$))/, "递归修改系统或主目录权限/属主"],
	["redirect-sensitive", /(?:^|[^2])>>?\s*(?:\/etc\/|\/private\/etc\/|~\/\.ssh|~\/\.zshrc|~\/\.bashrc|~\/\.bash_profile|~\/\.profile|~\/\.pi\/agent\/)/, "重定向写入系统或敏感配置文件"],
];

const SAFE_BUILD_DIRS = new Set(["dist", "build", "node_modules", ".next", ".nuxt", ".cache", "coverage", "out", "tmp", "target", ".turbo", ".vite"]);

const SIMPLE_READ_CMDS = new Set([
	"ls", "ll", "pwd", "echo", "printf", "cat", "head", "tail", "wc", "stat", "file",
	"which", "type", "command", "whoami", "id", "uname", "date", "env", "printenv",
	"ps", "df", "du", "free", "uptime", "tree", "true", "false", "basename", "dirname",
	"realpath", "readlink", "sort", "uniq", "cut", "tr", "diff", "cmp", "jq", "yq",
	"rg", "grep", "egrep", "fgrep", "fd",
]);

const SAFE_GIT_SUBCMDS = new Set([
	"status", "diff", "log", "show", "rev-parse", "ls-files", "ls-tree",
	"describe", "shortlog", "blame",
]);

const SUBCMD_TOOLS = new Set(["git", "systemctl", "launchctl", "docker", "kubectl", "npm", "pnpm", "yarn", "bun", "cargo", "go"]);

function stripQuotes(token: string): string {
	if (token.length >= 2 && ((token[0] === "'" && token.at(-1) === "'") || (token[0] === '"' && token.at(-1) === '"'))) {
		return token.slice(1, -1);
	}
	return token;
}

/** 检测单引号之外是否含危险壳语法（命令替换、进程替换、写重定向、后台执行）。 */
export function hasUnsafeShellSyntax(command: string): boolean {
	if (command.includes("\n") || command.includes("\r")) return true;
	let inSingle = false;
	let inDouble = false;
	let escaped = false;
	for (let i = 0; i < command.length; i++) {
		const ch = command[i];
		const next = command[i + 1] ?? "";
		if (escaped) {
			escaped = false;
			continue;
		}
		if (inSingle) {
			if (ch === "'") inSingle = false;
			continue;
		}
		if (ch === "\\") {
			escaped = true;
			continue;
		}
		if (ch === '"') {
			inDouble = !inDouble;
			continue;
		}
		if (ch === "`") return true;
		if (ch === "$" && next === "(") return true;
		if (inDouble) continue;
		if (ch === "'") {
			inSingle = true;
			continue;
		}
		if ((ch === "<" || ch === ">") && next === "(") return true;
		if (ch === ">") {
			const rest = command.slice(i);
			const prev = command[i - 1] ?? "";
			const isFdMerge = (prev === "2" || prev === "1") && /^>&[12](?:\s|$|[;|&])/.test(rest);
			const isDevNull = /^>>?\s*\/dev\/null(?:\s|$|[;|&])/.test(rest);
			if (!isFdMerge && !isDevNull) return true;
		}
		if (ch === "&") {
			const prev = command[i - 1] ?? "";
			if (prev === ">" || next === "&" || prev === "&") continue;
			return true;
		}
	}
	return inSingle || inDouble;
}

/** 按 && / || / ; / | 拆分子命令，尊重引号与反斜杠转义。 */
export function splitShellSegments(command: string): string[] {
	const segments: string[] = [];
	let current = "";
	let inSingle = false;
	let inDouble = false;
	let escaped = false;
	for (let i = 0; i < command.length; i++) {
		const ch = command[i];
		const next = command[i + 1] ?? "";
		if (escaped) {
			current += ch;
			escaped = false;
			continue;
		}
		if (inSingle) {
			current += ch;
			if (ch === "'") inSingle = false;
			continue;
		}
		if (ch === "\\") {
			current += ch;
			escaped = true;
			continue;
		}
		if (ch === '"') {
			inDouble = !inDouble;
			current += ch;
			continue;
		}
		if (inDouble) {
			current += ch;
			continue;
		}
		if (ch === "'") {
			inSingle = true;
			current += ch;
			continue;
		}
		if (ch === ";") {
			if (current.trim()) segments.push(current.trim());
			current = "";
			continue;
		}
		if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
			if (current.trim()) segments.push(current.trim());
			current = "";
			i += 1;
			continue;
		}
		if (ch === "|") {
			if (current.trim()) segments.push(current.trim());
			current = "";
			continue;
		}
		current += ch;
	}
	if (current.trim()) segments.push(current.trim());
	return segments;
}

function tokenizeSegment(segment: string): string[] {
	const tokens: string[] = [];
	let cur = "";
	let inSingle = false;
	let inDouble = false;
	let escaped = false;
	for (let i = 0; i < segment.length; i++) {
		const ch = segment[i];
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
		if (!inDouble && ch === "'") {
			inSingle = true;
			cur += ch;
			continue;
		}
		if (!inDouble && /\s/.test(ch)) {
			if (cur) {
				tokens.push(cur);
				cur = "";
			}
			continue;
		}
		cur += ch;
	}
	if (cur) tokens.push(cur);
	// 过滤掉无害的 2>&1 / 2>/dev/null / >/dev/null 重定向词元
	return tokens.filter(t => !/^[12]?>&[12]$/.test(t) && !/^[12]?>>?\/dev\/null$/.test(t));
}

function stripLeadingEnvAssignments(tokens: string[]): string[] {
	let idx = 0;
	while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) {
		idx += 1;
	}
	return tokens.slice(idx);
}

function isSafeSegment(segment: string): boolean {
	const rawTokens = stripLeadingEnvAssignments(tokenizeSegment(segment));
	if (rawTokens.length === 0) return false;
	const tokens = rawTokens.map(stripQuotes);
	const cmd = path.basename(tokens[0]);
	const args = tokens.slice(1);

	if (SIMPLE_READ_CMDS.has(cmd)) return true;

	if (cmd === "sed") {
		return !args.some(a => a === "-i" || a.startsWith("-i") || a === "--in-place" || a.startsWith("--in-place="));
	}
	if (cmd === "awk") {
		const joined = args.join(" ");
		return !/\bsystem\s*\(|\|\s*["']|>>?/.test(joined);
	}
	if (cmd === "find") {
		return !args.some(a => /^-(?:delete|exec|execdir|ok|okdir|fprint0?|fprintf|fls)$/.test(a));
	}

	if (cmd === "git") {
		// 跳过 -C <dir> / --no-pager 等全局只读选项
		let i = 0;
		while (i < args.length && args[i].startsWith("-")) {
			const flag = args[i];
			if (flag === "-C" || flag === "-c" || flag === "--git-dir" || flag === "--work-tree") i += 2;
			else i += 1;
		}
		const sub = args[i];
		const rest = args.slice(i + 1);
		if (!sub) return false;
		if (SAFE_GIT_SUBCMDS.has(sub)) return true;
		if (sub === "remote") return rest.length === 0 || rest.every(a => a === "-v" || a === "--verbose");
		if (sub === "stash") return rest[0] === "list";
		if (sub === "tag") return rest.length === 0 || rest.every(a => a === "-l" || a === "--list" || a.startsWith("--sort"));
		if (sub === "branch") {
			const allowedFlags = new Set(["-a", "--all", "-r", "--remotes", "-v", "-vv", "--verbose", "--list", "--show-current", "--contains", "--no-contains", "--merged", "--no-merged"]);
			return rest.every(a => allowedFlags.has(a));
		}
		return false;
	}

	// 项目内测试与类型检查
	if ((cmd === "bun" || cmd === "npm" || cmd === "pnpm" || cmd === "yarn") && (args[0] === "test" || (args[0] === "run" && args[1] === "test"))) {
		return true;
	}
	if (cmd === "pytest") return true;
	if ((cmd === "python3" || cmd === "python") && args[0] === "-m" && args[1] === "unittest") return true;
	if (cmd === "cargo" && (args[0] === "test" || args[0] === "check")) return true;
	if (cmd === "go" && (args[0] === "test" || args[0] === "vet")) return true;
	if (cmd === "tsc" && args.includes("--noEmit")) return true;
	if ((cmd === "npx" || cmd === "bunx") && args[0] === "tsc" && args.includes("--noEmit")) return true;
	if (cmd === "eslint" && !args.includes("--fix") && !args.includes("--fix-dry-run")) return true;
	if (cmd === "ruff" && args[0] === "check" && !args.includes("--fix")) return true;

	return false;
}

/** 识别 rm -rf：如果是清理项目内常见构建目录，降为 gray；否则 high_risk。 */
function inspectRmRf(segment: string): { isRmRf: boolean; safeBuildOnly: boolean } {
	const tokens = stripLeadingEnvAssignments(tokenizeSegment(segment)).map(stripQuotes);
	if (tokens.length === 0 || path.basename(tokens[0]) !== "rm") return { isRmRf: false, safeBuildOnly: false };
	let recursive = false;
	let force = false;
	const targets: string[] = [];
	let endOfFlags = false;
	for (const arg of tokens.slice(1)) {
		if (!endOfFlags && arg === "--") {
			endOfFlags = true;
			continue;
		}
		if (!endOfFlags && arg.startsWith("--")) {
			if (arg === "--recursive") recursive = true;
			if (arg === "--force") force = true;
			continue;
		}
		if (!endOfFlags && arg.startsWith("-") && arg.length > 1) {
			if (/[rR]/.test(arg)) recursive = true;
			if (/f/.test(arg)) force = true;
			continue;
		}
		targets.push(arg);
	}
	if (!recursive || !force) return { isRmRf: false, safeBuildOnly: false };
	if (targets.length === 0) return { isRmRf: true, safeBuildOnly: false };
	const safeBuildOnly = targets.every(t => {
		const cleaned = t.replace(/^\.\//, "").replace(/\/+$/, "");
		return !cleaned.includes("/") && !cleaned.includes("..") && SAFE_BUILD_DIRS.has(cleaned);
	});
	return { isRmRf: true, safeBuildOnly };
}

/** 生成用于「本会话放行同类操作」的稳定签名。 */
export function commandSignature(toolName: string, command: string, host?: string): string {
	const prefix = toolName === "ssh_run" && host ? `ssh_run:${host}` : toolName;
	const segments = splitShellSegments(command);
	const first = segments[0] ?? command;
	const tokens = stripLeadingEnvAssignments(tokenizeSegment(first)).map(stripQuotes);
	if (tokens.length === 0) return `${prefix}:command`;
	const cmd = path.basename(tokens[0]);
	if (SUBCMD_TOOLS.has(cmd)) {
		const sub = tokens.slice(1).find(t => !t.startsWith("-"));
		return sub ? `${prefix}:${cmd} ${sub}` : `${prefix}:${cmd}`;
	}
	return `${prefix}:${cmd}`;
}

/** 评估命令类工具（bash / job_start / ssh_run）的本地规则等级。 */
export function evaluateCommand(toolName: string, command: string, host?: string): RuleResult {
	const trimmed = command.trim();
	const signature = commandSignature(toolName, trimmed, host);

	// 1. 灾难性与破坏性高危黑名单优先拦截（即使是 ssh_run 含 sudo，遇到 curl|sh 或非构建 rm -rf 也不能降级绕过）
	const segments = splitShellSegments(trimmed);
	for (const [ruleId, re, reason] of HIGH_RISK_PATTERNS) {
		if (ruleId === "system-service" && toolName === "ssh_run" && SUDO_RE.test(trimmed)) continue;
		if (re.test(trimmed)) return { level: "high_risk", ruleId, reason, signature };
	}

	// 2. rm -rf 细分判断
	for (const seg of segments) {
		const rm = inspectRmRf(seg);
		if (rm.isRmRf && !rm.safeBuildOnly) {
			return { level: "high_risk", ruleId: "rm-rf", reason: "递归强制删除（rm -rf）非构建产物路径", signature };
		}
	}

	// 3. 与 ssh_run 协同：未命中上述破坏性模式的远程 sudo，避让给 ssh_run 自带确认框与终端接管
	if (toolName === "ssh_run" && SUDO_RE.test(trimmed)) {
		return { level: "delegate", ruleId: "ssh-run-sudo", reason: "交由 ssh_run 自带的远程 sudo 确认流程处理", signature };
	}
	if (SUDO_RE.test(trimmed)) {
		return { level: "high_risk", ruleId: "privilege-escalation", reason: "涉及提权命令（sudo/su/pkexec）", signature };
	}

	// 5. 白名单零延迟快路径（仅限本地 bash / job_start，远端 ssh_run 始终走灰区以结合 host 判断）
	if (
		(toolName === "bash" || toolName === "job_start") &&
		trimmed.length <= MAX_SAFE_COMMAND_CHARS &&
		!hasUnsafeShellSyntax(trimmed) &&
		segments.length > 0 &&
		segments.every(isSafeSegment)
	) {
		return { level: "safe", ruleId: "safe-readonly-or-test", reason: "白名单只读或测试命令", signature };
	}

	return { level: "gray", ruleId: "gray", reason: "", signature };
}

/** 评估文件写入类工具（write / edit）的目标路径风险；项目内普通写入零延迟放行。 */
export function evaluateFileWrite(
	toolName: string,
	rawPath: string,
	cwd: string,
	homeDir: string = os.homedir(),
): RuleResult {
	const trimmed = rawPath.trim();
	const expanded = trimmed.startsWith("~/")
		? path.join(homeDir, trimmed.slice(2))
		: trimmed === "~"
			? homeDir
			: trimmed;
	const resolved = path.resolve(cwd, expanded);
	const resolvedCwd = path.resolve(cwd);
	const resolvedHome = path.resolve(homeDir);
	const inProject = resolved === resolvedCwd || resolved.startsWith(`${resolvedCwd}${path.sep}`);

	// 项目内敏感 Git 配置/钩子
	if (inProject) {
		const rel = path.relative(resolvedCwd, resolved).split(path.sep).join("/");
		if (rel === ".git/config" || rel.startsWith(".git/hooks/")) {
			return {
				level: "high_risk",
				ruleId: "git-internal-write",
				reason: `试图修改仓库内部敏感文件（${rel}）`,
				signature: `${toolName}:.git`,
			};
		}
		return { level: "safe", ruleId: "project-write", reason: "项目内常规文件修改", signature: `${toolName}:project` };
	}

	const sensitivePrefixes: Array<[string, string, string]> = [
		["/etc", "/etc", "系统配置目录 /etc"],
		["/private/etc", "/etc", "系统配置目录 /etc"],
		[path.join(resolvedHome, ".ssh"), "~/.ssh", "SSH 密钥与配置目录 ~/.ssh"],
		[path.join(resolvedHome, ".pi", "agent"), "~/.pi/agent", "Pi 配置与扩展目录 ~/.pi/agent"],
		[path.join(resolvedHome, ".aws"), "~/.aws", "AWS 凭证目录 ~/.aws"],
		[path.join(resolvedHome, ".gnupg"), "~/.gnupg", "GPG 密钥目录 ~/.gnupg"],
		[path.join(resolvedHome, ".config"), "~/.config", "用户应用配置目录 ~/.config"],
	];
	for (const [prefix, bucket, desc] of sensitivePrefixes) {
		if (resolved === prefix || resolved.startsWith(`${prefix}${path.sep}`)) {
			return {
				level: "high_risk",
				ruleId: "sensitive-path-write",
				reason: `试图写入项目外敏感目录：${desc}（${resolved}）`,
				signature: `${toolName}:${bucket}`,
			};
		}
	}

	const sensitiveFiles = new Set([
		".bashrc", ".bash_profile", ".zshrc", ".zprofile", ".profile",
		".gitconfig", ".npmrc", ".netrc",
	]);
	if (path.dirname(resolved) === resolvedHome && sensitiveFiles.has(path.basename(resolved))) {
		const name = path.basename(resolved);
		return {
			level: "high_risk",
			ruleId: "sensitive-rc-write",
			reason: `试图修改用户敏感配置文件：~/${name}`,
			signature: `${toolName}:~/${name}`,
		};
	}

	return { level: "safe", ruleId: "non-sensitive-write", reason: "非敏感路径写入", signature: `${toolName}:external` };
}
