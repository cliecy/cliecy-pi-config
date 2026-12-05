import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { baseline, changes, cleanupOldChanges } from './snapshot.ts';

interface Record { request?: string; file?: string; error?: string }
const ENTRY = 'changes-baseline-v1';
const MAX_NOTIFY_LINES = 120;

export default function changesExtension(pi: ExtensionAPI) {
  const inputs: { text: string; external: boolean }[] = [];
  let record: Record | undefined;
  let pending: { timestamp: number; data: Record } | undefined;

  const baseDir = () => join(process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent'), 'changes');

  function restore(_event: unknown, ctx: ExtensionContext) {
    inputs.length = 0;
    pending = undefined;
    record = undefined;
    const branch = ctx.sessionManager.getBranch();
    for (const entry of branch) {
      if (entry.type === 'custom' && entry.customType === ENTRY) record = entry.data as Record;
    }
  }

  function bind(ctx: ExtensionContext) {
    if (!pending) return;
    const stamp = pending.timestamp;
    const user = ctx.sessionManager.getBranch().findLast(
      e => e.type === 'message' && e.message.role === 'user' && e.message.timestamp === stamp,
    );
    if (!user) return;
    record = { ...pending.data, request: user.id };
    pending = undefined;
    pi.appendEntry(ENTRY, record);
  }

  pi.on('session_start', (event, ctx) => {
    restore(event, ctx);
    cleanupOldChanges(baseDir(), ctx.sessionManager.getSessionId());
  });
  pi.on('session_tree', restore);
  pi.on('input', e => {
    // 斜杠命令不入队，避免污染后续扩展 sendUserMessage 的基线匹配
    if (e.text.trim().startsWith('/')) return;
    inputs.push({ text: e.text, external: e.source !== 'extension' });
  });

  pi.on('message_start', (e, ctx) => {
    bind(ctx);
    if (e.message.role !== 'user') return;
    const content = e.message.content;
    const text = typeof content === 'string' ? content : content.filter(b => b.type === 'text').map(b => b.text).join('');
    const i = inputs.findIndex(x => x.text === text);
    if (i < 0 || !inputs.splice(i, 1)[0].external) return;
    try {
      record = { file: baseline(ctx.cwd, join(baseDir(), ctx.sessionManager.getSessionId())) };
    } catch (err) {
      record = { error: `基线采集失败：${String(err)}` };
    }
    pending = { timestamp: e.message.timestamp, data: record };
  });

  pi.on('context', (_event, ctx) => { bind(ctx); });
  pi.on('agent_settled', (_event, ctx) => { bind(ctx); inputs.length = 0; });

  pi.registerCommand('changes', {
    description: '本轮工作区变化，可指定文件路径查看差异',
    handler: async (args, ctx) => {
      bind(ctx);
      if (!record?.file) return ctx.ui.notify(record?.error ?? '该分支尚无请求基线（非 Git 仓库或尚未发送请求）');
      if (!existsSync(record.file)) return ctx.ui.notify('基线快照已失效');
      try {
        const output = changes(record.file, ctx.cwd, args.trim().replace(/^(["'])(.*)\1$/, '$2') || undefined);
        const lines = output.split('\n');
        const clipped = lines.length > MAX_NOTIFY_LINES
          ? `${lines.slice(0, MAX_NOTIFY_LINES).join('\n')}\n…（共 ${lines.length} 行，已截断；可指定具体文件路径或用 git diff 查看完整差异）`
          : output;
        ctx.ui.notify(clipped);
      } catch (err) {
        ctx.ui.notify(`无法比较基线：${String(err)}`, 'warning');
      }
    },
  });
}
