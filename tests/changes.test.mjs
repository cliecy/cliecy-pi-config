import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync, renameSync, symlinkSync, unlinkSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { baseline, changes } from '../extensions/changes/snapshot.ts';
import extension from '../extensions/changes/index.ts';

test('index and worktree baselines handle staging, modes, links, binary and large files',t=>{
  const tmp=mkdtempSync(join(tmpdir(),'changes-'));t.after(()=>rmSync(tmp,{recursive:true}));
  const repo=join(tmp,'repo');mkdirSync(repo);const store=join(tmp,'agent','changes','session');
  const git=(...args)=>execFileSync('git',['-C',repo,...args]);const p=name=>join(repo,name);
  git('init','-q');writeFileSync(p('existing file'),'index\n');writeFileSync(p('clean'),'clean\n');git('add','.');
  writeFileSync(p('existing file'),'prior work\n');writeFileSync(p('untracked'),'prior new\n');symlinkSync('clean',p('link'));writeFileSync(p('binary'),Buffer.from([0,1]));
  const index=()=>readFileSync(p('.git/index'));const original=index();const snap=baseline(repo,store);const report=name=>changes(snap,repo,name);
  assert.deepEqual(original,index());assert.match(report(),/无变化/);assert.ok(JSON.parse(readFileSync(snap)).work.clean.blob);
  writeFileSync(p('existing file'),'new work\n');assert.match(report('existing file'),/-prior work\n\+new work/);assert.doesNotMatch(report(),/untracked|索引 修改/);
  git('add','untracked');writeFileSync(p('added'),'new');unlinkSync(p('clean'));chmodSync(p('existing file'),0o755);
  unlinkSync(p('link'));symlinkSync('added',p('link'));writeFileSync(p('binary'),Buffer.from([0,2,3]));writeFileSync(p('large'),Buffer.alloc(1024*1024+1));
  const staged=index();const a=report();assert.equal(a,report());assert.deepEqual(staged,index());assert.equal(readFileSync(p('existing file'),'utf8'),'new work\n');
  for(const pattern of [/索引 新增  untracked/,/工作区 新增  added/,/工作区 删除  clean/,/工作区 修改  link/])assert.match(a,pattern);
  assert.match(report('binary'),/二进制文件，2 → 3/);assert.match(report('large'),/超过 1 MiB/);assert.match(report('existing file'),/100644 → 100755/);assert.match(report('link'),/-clean[\s\S]*\+added/);
  assert.deepEqual(staged,index());
});

test('branch restoration and missing/non-Git snapshots',async t=>{
  const tmp=mkdtempSync(join(tmpdir(),'changes-'));t.after(()=>rmSync(tmp,{recursive:true}));
  const prev=process.env.PI_CODING_AGENT_DIR;process.env.PI_CODING_AGENT_DIR=join(tmp,'agent');t.after(()=>{if(prev===undefined)delete process.env.PI_CODING_AGENT_DIR;else process.env.PI_CODING_AGENT_DIR=prev;});
  const hooks={},notes=[];let branch=[],cmd;const pi={on:(n,h)=>hooks[n]=h,registerCommand:(_,d)=>cmd=d.handler,appendEntry:(customType,data)=>branch.push({type:'custom',customType,data})};
  const ctx={cwd:tmp,sessionManager:{getBranch:()=>branch,getSessionId:()=>'session'},ui:{notify:m=>notes.push(m)}};extension(pi);
  const emit=(name,event={})=>hooks[name](event,ctx);const query=async()=>{await cmd('',ctx);return notes.at(-1);};
  function request(id){const message={role:'user',timestamp:Date.now(),content:id};emit('input',{source:'interactive',text:id});emit('message_start',{message});branch.push({type:'message',id,message});emit('context');}
  request('outside');assert.match(await query(),/基线采集失败/);execFileSync('git',['init','-q',tmp]);request('inside');const saved=branch.slice();writeFileSync(join(tmp,'sample'),'new');assert.match(await query(),/sample/);
  branch=[];emit('session_tree');assert.match(await query(),/尚无/);branch=saved;emit('session_start');assert.match(await query(),/sample/);unlinkSync(saved.at(-1).data.file);assert.match(await query(),/失效/);
});

test('unchanged large files are fingerprinted once across requests and re-read after a write', async t => {
  const {default: fs} = await import('node:fs');
  const {syncBuiltinESMExports} = await import('node:module');
  const tmp = mkdtempSync(join(tmpdir(), 'changes-io-'));
  t.after(() => rmSync(tmp, {recursive:true}));
  const repo = join(tmp, 'repo'), store = join(tmp, 'snapshots');
  mkdirSync(repo);
  execFileSync('git', ['-C', repo, 'init', '-q']);
  const large = join(repo, 'large.bin');
  writeFileSync(large, Buffer.alloc(2 * 1024 * 1024));
  const open = fs.openSync;
  let reads = 0;
  const mock = t.mock.method(fs, 'openSync', (path, ...args) => {
    if (String(path).endsWith('/large.bin') && args[0] === 'r') reads++;
    return open(path, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  baseline(repo, store);
  assert.equal(reads, 1);
  const second = baseline(repo, store);
  assert.match(changes(second, repo), /无变化/);
  assert.equal(reads, 1);
  writeFileSync(large, Buffer.alloc(2 * 1024 * 1024, 1));
  assert.match(changes(second, repo), /工作区 修改  large.bin/);
  assert.equal(reads, 2);
  const third = baseline(repo, store);
  const replacement = join(tmp, 'replacement');
  writeFileSync(replacement, Buffer.alloc(2 * 1024 * 1024, 2));
  renameSync(replacement, large);
  assert.match(changes(third, repo), /工作区 修改  large.bin/);
  const fourth = baseline(repo, store);
  chmodSync(large, 0o755);
  assert.match(changes(fourth, repo, 'large.bin'), /100644 → 100755/);

});
