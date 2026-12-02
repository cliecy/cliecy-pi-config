import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';

const macScript = `on run argv
  set cmd to "cd / && exec"
  repeat with arg in argv
    set cmd to cmd & " " & quoted form of (contents of arg)
  end repeat
  return do shell script cmd with administrator privileges without altering line endings
end run`;

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: 'ask_sudo',
    label: '请求管理员权限',
    description: 'Run one executable as administrator after user approval in pi and desktop authentication. Working directory is the root user’s home on Linux and / on macOS. Use absolute paths. Never pass passwords.',
    parameters: Type.Object({
      executable: Type.String({ description: 'Absolute executable path on the host' }),
      args: Type.Array(Type.String(), { description: 'Literal arguments in order' }),
    }),
    async execute(_id, { executable, args }, signal, _update, ctx) {
      if (!executable.startsWith('/')) throw new Error('请使用可执行文件的绝对路径。');
      const argv = [executable, ...args];
      if (argv.some(arg => arg.includes('\0'))) throw new Error('参数中不能包含 NUL。');
      const linux = process.platform === 'linux';
      if (!linux && process.platform !== 'darwin') throw new Error('支持 Linux 和 macOS。');
      if (!ctx.hasUI) throw new Error('需要可交互的 pi 会话来确认命令。');
      const preview = JSON.stringify(argv, null, 2).replace(/[\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/gu,
        char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
      const cwd = linux ? 'root 用户的主目录' : '/';
      const approved = await ctx.ui.confirm('以管理员身份运行？', `工作目录 ${cwd}\n${preview}`, { signal });
      signal?.throwIfAborted();
      if (!approved) throw new Error('用户取消了管理员命令。');
      const result = linux
        ? await pi.exec('pkexec', ['--disable-internal-agent', ...argv], { signal })
        : await pi.exec('/usr/bin/osascript', ['-e', macScript, '--', ...argv], { signal });
      const output = [result.stdout, result.stderr].filter(Boolean).join('\n');
      if (result.code !== 0) {
        const hint = linux ? '；若未出现认证框，请检查当前桌面的 polkit 认证代理' : '';
        throw new Error(`管理员命令失败（退出码 ${result.code}）${hint}\n${output.slice(-16000)}`);
      }
      return { content: [{ type: 'text', text: output.slice(-16000) || '执行成功。' }], details: { code: result.code } };
    },
  });
}
