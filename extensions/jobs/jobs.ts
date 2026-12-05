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

const GROUP_DRAIN_LIMIT_MS = 2000;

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
  resolveId(idOrPrefix: string): string {
    const trimmed = idOrPrefix.trim();
    if (/^[\da-f-]{36}$/i.test(trimmed)) return trimmed;
    if (trimmed.length >= 6 && /^[\da-f-]+$/i.test(trimmed) && existsSync(this.dir)) {
      const matches = readdirSync(this.dir)
        .filter(f => f.endsWith('.json') && f.toLowerCase().startsWith(trimmed.toLowerCase()))
        .map(f => f.slice(0, -5));
      if (matches.length === 1) return matches[0];
      if (matches.length > 1) throw Error(`任务 ID 前缀不唯一：${matches.join(', ')}`);
    }
    throw Error('本会话没有该任务');
  }
  get(id: string): Job {
    const fullId = this.resolveId(id);
    const file = join(this.dir, fullId + '.json');
    if (!existsSync(file)) throw Error('本会话没有该任务');
    const job: Job = JSON.parse(readFileSync(file, 'utf8'));
    if (job.status === 'running' && !this.active.has(fullId)) job.status = 'unknown';
    return job;
  }
  list() {
    if (!existsSync(this.dir)) return [];
    const jobs: Job[] = [];
    for (const file of readdirSync(this.dir)) {
      if (!file.endsWith('.json')) continue;
      try {
        jobs.push(this.get(file.slice(0, -5)));
      } catch {
        // 忽略损坏或非任务 JSON 文件
      }
    }
    return jobs.sort((a, b) => b.started.localeCompare(a.started));
  }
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
    handle.finished.catch(err => console.error('jobs:', err.message));

    let settled = false;
    const finalize = (code: number | null, signal: NodeJS.Signals | null, errMsg?: string) => {
      if (settled) return;
      settled = true;
      if (errMsg) job.error = errMsg;
      job.ended = new Date().toISOString();
      job.code = code;
      job.signal = signal;
      job.status = handle.stopping ? 'stopped' : code === 0 && !job.error ? 'succeeded' : 'failed';
      try {
        this.save(job);
      } catch (err) {
        this.active.delete(id);
        rejectEnd(err as Error);
        return;
      }
      this.active.delete(id);
      resolveEnd(job);
      if (!this.closing && !job.error) this.onDone(job);
    };

    const started = new Promise<void>((res, rej) => {
      child.once('spawn', () => {
        handle.pid = child.pid;
        res();
      });
      child.once('error', err => {
        finalize(null, null, err.message);
        rej(err);
      });
    });

    child.once('close', async (code, signal) => {
      try {
        const deadline = Date.now() + GROUP_DRAIN_LIMIT_MS;
        while (handle.pid && Date.now() < deadline && signalGroup(handle.pid, 0)) {
          await delay(50);
        }
      } catch {
        // 忽略 EPERM 等权限错误，确保状态可正常落盘
      }
      finalize(code, signal);
    });

    try {
      await started;
    } catch (err) {
      await handle.finished;
      throw err;
    }
    return job;
  }
  async stop(id: string): Promise<Job> {
    const fullId = this.resolveId(id);
    const handle = this.active.get(fullId);
    if (!handle) return this.get(fullId);
    if (handle.pid && !handle.stopping) {
      handle.stopping = true;
      try { signalGroup(handle.pid, 'SIGTERM'); } catch { }
      const timer = setTimeout(() => {
        if (this.active.get(fullId) === handle && handle.pid) {
          try { signalGroup(handle.pid, 'SIGKILL'); } catch { }
        }
      }, 600);
      try { return await handle.finished; } finally { clearTimeout(timer); }
    }
    return handle.finished;
  }
  async shutdown() { this.closing = true; await Promise.all([...this.active.keys()].map(id => this.stop(id))); }
}

function signalGroup(pid: number, signal: NodeJS.Signals | 0) {
  try { process.kill(-pid, signal); return true; }
  catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ESRCH' || code === 'EPERM') return false;
    throw err;
  }
}

export function tail(job: Job, lines = 40) {
  if (!existsSync(job.log)) return '（日志文件不存在）';
  const fd = openSync(job.log, 'r');
  try {
    const size = fstatSync(fd).size;
    if (size === 0) return '';
    const truncated = size > 16384;
    const length = Math.min(size, 16384);
    const buf = Buffer.alloc(length);
    const bytes = readSync(fd, buf, 0, length, size - length);
    // 跳过可能被截断的 UTF-8 续字节（10xxxxxx），同时保证返回长度不超过 16384
    let start = 0;
    if (truncated) {
      while (start < bytes && (buf[start] & 0xc0) === 0x80) start += 1;
    }
    return buf.toString('utf8', start, bytes).trimEnd().split('\n').slice(-Math.max(1, Math.min(lines, 200))).join('\n');
  } finally { closeSync(fd); }
}
