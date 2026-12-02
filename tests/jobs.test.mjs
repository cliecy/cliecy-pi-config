import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { Jobs, tail } from '../extensions/jobs/jobs.ts';

test('parallel completion, bounded logs and session isolation', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'jobs-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const notices = [];
  const jobs = new Jobs(dir, j => notices.push(j.id));
  const [a,b] = await Promise.all([jobs.start('sleep .1; echo ok',dir), jobs.start('sleep .1; echo failed >&2; exit 3',dir)]);
  assert.equal(JSON.parse(readFileSync(join(dir,a.id+'.json'))).status,'running');
  for (let n=0; n<100 && notices.length<2; n++) await sleep(20);
  assert.deepEqual(notices.sort(),[a.id,b.id].sort());
  assert.deepEqual([jobs.get(a.id).code,jobs.get(b.id).code],[0,3]);
  assert.deepEqual([tail(a),tail(b)],['ok','failed']);
  const reopened = new Jobs(dir, () => assert.fail());
  assert.equal(tail(reopened.get(a.id)), 'ok');
  const other = new Jobs(join(dir,'other'), () => assert.fail());
  await assert.rejects(other.stop(a.id));
  writeFileSync(a.log,'x'.repeat(50000));
  assert.equal(tail(a).length,16384);
});

test('process group termination, failure paths and repeated shutdown', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'jobs-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const jobs = new Jobs(dir, () => {});
  const stubborn = await jobs.start(`sh -c 'trap "" TERM; echo $$; exec sleep 30' & wait`,dir);
  const other = await jobs.start('sleep 30', dir);
  const reopened = new Jobs(dir, () => assert.fail());
  assert.equal(reopened.get(other.id).status,'unknown');
  for (let n=0;n<50 && !tail(stubborn);n++) await sleep(10);
  const pid=Number(tail(stubborn)); assert.ok(pid>0);
  assert.equal((await jobs.stop(stubborn.id)).status,'stopped');
  assert.throws(() => process.kill(pid,0), {code:'ESRCH'});
  assert.deepEqual(await jobs.stop(stubborn.id),jobs.get(stubborn.id));
  assert.equal(jobs.get(other.id).status,'running');
  await assert.rejects(jobs.start('true',join(dir,'missing')));
  await jobs.shutdown(); await jobs.shutdown();
  assert.equal(jobs.list().filter(j=>j.status==='running').length,0);
  await assert.rejects(new Jobs(other.log,()=>{}).start('true',dir));
});
