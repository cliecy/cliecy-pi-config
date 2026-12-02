import { homedir } from 'node:os';
import { resolve, join } from 'node:path';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { Jobs, tail, type Job } from './jobs.ts';

const id = Type.String({ description: 'Job ID in the current session' });
const response = (job: Job, text = JSON.stringify(job)) => ({ content: [{ type: 'text' as const, text }], details: job });
export default function jobsExtension(pi: ExtensionAPI) {
  let jobs: Jobs;
  let session: string;
  const claimed = new Set<string>();
  pi.on('session_start', (_event, ctx) => {
    session = ctx.sessionManager.getSessionId();
    claimed.clear();
    const agent = process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent');
    jobs = new Jobs(join(agent, 'jobs', session), job => {
      const completion = { session, id: job.id, deliver: !claimed.has(job.id) };
      pi.events.emit('jobs:completed', completion);
      claimed.delete(job.id);
      const text = `Job ${job.id} ${job.status} (exit ${job.code ?? job.signal ?? 'unknown'})\n${job.log}`;
      if (completion.deliver) pi.sendMessage({ customType: 'job-result', content: text, details: job, display: true }, { deliverAs: 'followUp', triggerTurn: true });
      else ctx.ui.notify(text);
    });
  });
  pi.events.on('jobs:lookup', (request: {session: string; id: string; claim?: boolean; job?: Job}) => {
    if (request.session !== session) return;
    try { request.job = jobs.get(request.id); } catch { return; }
    if (request.claim && request.job.status === 'running') claimed.add(request.id);
  });
  pi.on('session_shutdown', async () => { await jobs?.shutdown(); });
  pi.registerTool({ name: 'job_start', label: 'Start job', description: 'Start a background shell command and return its session-local ID.', parameters: Type.Object({ command: Type.String(), cwd: Type.Optional(Type.String()) }),
    async execute(_id, args, _signal, _update, ctx) { return response(await jobs.start(args.command, resolve(ctx.cwd, args.cwd ?? '.'))); } });
  pi.registerTool({ name: 'job_status', label: 'Job status', description: 'Inspect a background job including its exit status.', parameters: Type.Object({ id }),
    async execute(_id, args) { return response(jobs.get(args.id)); } });
  pi.registerTool({ name: 'job_log', label: 'Job log', description: 'Read the bounded tail of a job log.', parameters: Type.Object({ id, lines: Type.Optional(Type.Integer({ minimum: 1 })) }),
    async execute(_id, args) { const job = jobs.get(args.id); return response(job, `${tail(job, args.lines)}\n${job.log}`); } });
  pi.registerCommand('jobs', { description: 'List background jobs, inspect <id>, or stop <id>', handler: async (args, ctx: ExtensionContext) => {
    try {
      if (!args.trim()) return ctx.ui.notify(jobs.list().map(j => `${j.id}  ${j.status}  ${j.command}`).join('\n') || '本会话暂无任务');
      const job = args.startsWith('stop ') ? await jobs.stop(args.slice(5).trim()) : jobs.get(args.trim());
      ctx.ui.notify(`${JSON.stringify(job, null, 2)}\n${tail(job)}`);
    } catch (err) { ctx.ui.notify(String(err), 'error'); }
  } });
}
