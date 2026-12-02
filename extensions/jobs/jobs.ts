import { spawn } from 'node:child_process';
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, renameSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export interface Job {
  id: string; command: string; cwd: string; log: string; started: string;
  status: 'running' | 'succeeded' | 'failed' | 'stopped' | 'unknown';
  ended?: string; code?: number | null; signal?: string | null; error?: string;
}
interface Handle { job: Job; pid?: number; stopping: boolean; finished: Promise<Job> }

export class Jobs {
  private active = new Map<string, Handle>();
  private closing = false;
  readonly dir: string;
  constructor(dir: string, privateDone: (job: Job) => void) { this.dir = dir; this.onDone = privateDone; }
  private onDone: (job: Job) => void;

  private save(job: Job) {
    const path = join(this.dir, job.id + '.json');
    const tmp = `${path}.${randomUUID()}.tmp`;
    writeFileSync(tmp, JSON.stringify(job), { mode: 0o600 });
    renameSync(tmp, path);
  }
  get(id: string): Job {
    if (!/^[\da-f-]{36}$/i.test(id) || !existsSync(join(this.dir, id + '.json'))) throw Error('本会话没有该任务');
    const job: Job = JSON.parse(readFileSync(join(this.dir, id + '.json'), 'utf8'));
    if (job.status === 'running' && !this.active.has(id)) job.status = 'unknown';
    return job;
  }
  list() { return existsSync(this.dir) ? readdirSync(this.dir).filter(f => f.endsWith('.json')).map(f => this.get(f.slice(0, -5))).sort((a,b) => b.started.localeCompare(a.started)) : []; }
  async start(command: string, cwd: string): Promise<Job> {
    if (this.closing || !command.trim()) throw Error('会话正在关闭或命令为空');
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const id = randomUUID();
    const job: Job = { id, command, cwd, started: new Date().toISOString(), status: 'running', log: join(this.dir, id + '.log') };
    const fd = openSync(job.log, 'wx', 0o600);
    const child = (() => {
      try {
        this.save(job);
        return spawn('/bin/sh', ['-c', command], { cwd, detached: true, stdio: ['ignore', fd, fd] });
      } finally { closeSync(fd); }
    })();
    let resolveEnd!: (job: Job) => void;
    let rejectEnd!: (reason: Error) => void;
    const handle: Handle = { job, pid: child.pid, stopping: false, finished: new Promise((res, rej) => { resolveEnd = res; rejectEnd = rej; }) };
    this.active.set(id, handle);
    // Disk failures after a detached command exits must also be observable without a waiter.
    handle.finished.catch(err => console.error('jobs:', err.message));
    const started = new Promise<void>((res, rej) => { child.once('spawn', res); child.once('error', err => { job.error = err.message; rej(err); }); });
    child.once('close', async (code, signal) => {
      try {
        while (handle.pid && signalGroup(handle.pid, 0)) await delay(50);
        job.ended = new Date().toISOString();
        job.code = code; job.signal = signal;
        job.status = handle.stopping ? 'stopped' : code === 0 && !job.error ? 'succeeded' : 'failed';
        this.save(job);
        this.active.delete(id);
        resolveEnd(job);
        if (!this.closing && !job.error) this.onDone(job);
      } catch (err) { this.active.delete(id); rejectEnd(err as Error); }
    });
    try { await started; } catch (err) { await handle.finished; throw err; }
    return job;
  }
  async stop(id: string): Promise<Job> {
    const handle = this.active.get(id);
    if (!handle) return this.get(id);
    if (handle.pid && !handle.stopping) {
      handle.stopping = true;
      signalGroup(handle.pid, 'SIGTERM');
      const timer = setTimeout(() => { if (this.active.get(id) === handle) signalGroup(handle.pid!, 'SIGKILL'); }, 600);
      try { return await handle.finished; } finally { clearTimeout(timer); }
    }
    return handle.finished;
  }
  async shutdown() { this.closing = true; await Promise.all([...this.active.keys()].map(id => this.stop(id))); }
}
function signalGroup(pid: number, signal: NodeJS.Signals | 0) {
  try { process.kill(-pid, signal); return true; }
  catch (err) { if ((err as NodeJS.ErrnoException).code === 'ESRCH') return false; throw err; }
}
export function tail(job: Job, lines = 40) {
  const fd = openSync(job.log, 'r');
  try {
    const size = fstatSync(fd).size;
    const length = Math.min(size, 16384);
    const buf = Buffer.alloc(length);
    const bytes = readSync(fd, buf, 0, length, size - length);
    return buf.toString('utf8', 0, bytes).trimEnd().split('\n').slice(-Math.max(1, Math.min(lines, 200))).join('\n');
  } finally { closeSync(fd); }
}
