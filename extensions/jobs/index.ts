import { homedir } from 'node:os';
import { resolve, join } from 'node:path';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { Jobs, tail, type Job } from './jobs.ts';

const id = Type.String({ description: 'Job ID (or 6+ char prefix) in the current session' });
const response = (job: Job, text = JSON.stringify(job)) => ({ content: [{ type: 'text' as const, text }], details: job });

export default function jobsExtension(pi: ExtensionAPI) {
  let jobs: Jobs | undefined;
  let session = '';
  const claimed = new Set<string>();

  pi.on('session_start', (_event, ctx) => {
    const previous = jobs;
    if (previous) void previous.shutdown();
    const sid = ctx.sessionManager.getSessionId();
    session = sid;
    claimed.clear();
    const agent = process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent');
    jobs = new Jobs(join(agent, 'jobs', sid), job => {
      if (sid !== session) return;
      const completion = { session: sid, id: job.id, deliver: !claimed.has(job.id) };
      pi.events.emit('jobs:completed', completion);
      claimed.delete(job.id);
      const excerpt = tail(job, 15);
      const text = `Job ${job.id} ${job.status} (exit ${job.code ?? job.signal ?? 'unknown'})\n${job.log}${excerpt ? `\n${excerpt}` : ''}`;
      if (completion.deliver) {
        pi.sendMessage({ customType: 'job-result', content: text, details: job, display: true }, { deliverAs: 'followUp', triggerTurn: true });
      } else {
        ctx.ui.notify(text);
      }
    });
  });

  pi.events.on('jobs:lookup', (request: { session: string; id: string; claim?: boolean; job?: Job }) => {
    if (request.session !== session || !jobs) return;
    try { request.job = jobs.get(request.id); } catch { return; }
    if (request.claim && request.job.status === 'running') claimed.add(request.job.id);
  });

  pi.events.on('jobs:unclaim', (request: { session: string; id: string }) => {
    if (request.session !== session) return;
    claimed.delete(request.id);
  });

  pi.on('session_shutdown', async () => { await jobs?.shutdown(); });

  pi.registerTool({
    name: 'job_start',
    label: 'Start job',
    description: 'Start a background shell command and return its session-local ID.',
    parameters: Type.Object({ command: Type.String(), cwd: Type.Optional(Type.String()) }),
    async execute(_id, args, _signal, _update, ctx) {
      if (!jobs) throw Error('任务管理器尚未初始化');
      return response(await jobs.start(args.command, resolve(ctx.cwd, args.cwd ?? '.')));
    },
  });

  pi.registerTool({
    name: 'job_status',
    label: 'Job status',
    description: 'Inspect a background job including its exit status.',
    parameters: Type.Object({ id }),
    async execute(_id, args) {
      if (!jobs) throw Error('任务管理器尚未初始化');
      return response(jobs.get(args.id));
    },
  });

  pi.registerTool({
    name: 'job_log',
    label: 'Job log',
    description: 'Read the bounded tail of a job log.',
    parameters: Type.Object({ id, lines: Type.Optional(Type.Integer({ minimum: 1 })) }),
    async execute(_id, args) {
      if (!jobs) throw Error('任务管理器尚未初始化');
      const job = jobs.get(args.id);
      return response(job, `${tail(job, args.lines)}\n${job.log}`);
    },
  });

  pi.registerTool({
    name: 'job_stop',
    label: 'Stop job',
    description: 'Stop a running background job (SIGTERM then SIGKILL to its process group).',
    parameters: Type.Object({ id }),
    async execute(_id, args) {
      if (!jobs) throw Error('任务管理器尚未初始化');
      const job = await jobs.stop(args.id);
      claimed.delete(job.id);
      return response(job);
    },
  });

  pi.registerCommand('jobs', {
    description: 'List background jobs, inspect <id>, or stop <id>',
    handler: async (args, ctx: ExtensionContext) => {
      if (!jobs) return ctx.ui.notify('本会话暂无任务');
      try {
        const trimmed = args.trim();
        if (!trimmed) {
          return ctx.ui.notify(jobs.list().map(j => `${j.id.slice(0, 8)}  ${j.status}  ${j.command}`).join('\n') || '本会话暂无任务');
        }
        const job = trimmed.startsWith('stop ') ? await jobs.stop(trimmed.slice(5).trim()) : jobs.get(trimmed);
        ctx.ui.notify(`${job.id} [${job.status}] ${job.command}\n日志：${job.log}\n${tail(job, 25)}`);
      } catch (err) {
        ctx.ui.notify(String(err), 'error');
      }
    },
  });
}
