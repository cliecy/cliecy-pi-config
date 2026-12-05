import assert from 'node:assert/strict';
import nodeTest from 'node:test';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

// 扩展在运行时会 import 这三个裸包名（plan-mode 要 typebox 的完整构造器，handoff /
// smart-context / advisor 要 pi 自己的导出）。独立测试进程里没有 node_modules，
// 必须映射到宿主 pi 安装目录里的真实模块，不能只用 tests/typebox-stub.mjs 那个最小桩。
const BARE_PACKAGES = ['typebox', '@earendil-works/pi-coding-agent', '@earendil-works/pi-ai'];
const AGENT_DIR = process.env.PI_CODING_AGENT_DIR || join(process.env.HOME ?? '', '.pi', 'agent');
const usable = dir => BARE_PACKAGES.every(name => existsSync(join(dir, 'node_modules', name)));

/** 从 package.json 的 exports["."]/main 解析入口文件，不硬编码 build/index.mjs 这类路径。 */
function entryOf(dir) {
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  const root = pkg.exports?.['.'];
  const rel = (typeof root === 'string' ? root : root?.import) ?? pkg.main ?? 'index.js';
  return join(dir, rel);
}

/**
 * 从 start 向上收集所有含 node_modules 的候选目录（兼容包目录直装、版本化安装与
 * Homebrew 布局）。收集全部而不是取第一个：同机多个 release 时取第一个会选错版本。
 */
function findHosts(start) {
  const seen = new Set(), hits = new Set();
  let dir = start;
  for (let i = 0; i < 10 && !seen.has(dir); i++) {
    seen.add(dir);
    const tries = [dir, join(dir,'libexec','lib','node_modules','@earendil-works','pi-coding-agent')];
    const rel = join(dir,'install','releases');
    if (existsSync(rel)) for (const v of readdirSync(rel)) tries.push(join(rel,v));
    for (const t of tries) if (existsSync(join(t, 'node_modules', 'typebox'))) hits.add(t);
    const parent = dirname(dir); if (parent === dir) break; dir = parent;
  }
  return [...hits];
}

/**
 * 宿主安装目录。优先级：PI_TEST_HOST > 安装器的活动版本指针（与 ~/.pi/agent/bin/pi
 * 启动器同一套解析）> 从 pi 可执行文件向上找。不再枚举 install/releases 里所有版本
 * 取第一个——同机存在多个 release 时那样会选错。多个候选时直接报错要求显式指定。
 */
function resolveHost() {
  const explicit = process.env.PI_TEST_HOST?.trim();
  if (explicit) {
    if (!usable(explicit)) throw new Error(`PI_TEST_HOST 下缺少 ${BARE_PACKAGES.join(' / ')}：${explicit}`);
    return resolve(explicit);
  }
  try {
    const version = readFileSync(join(AGENT_DIR, 'install', 'current-version'), 'utf8').trim();
    const dir = join(AGENT_DIR, 'install', 'releases', version);
    if (usable(dir)) return dir;
  } catch { /* 没有活动版本指针：继续回退 */ }
  const found = (process.env.PATH ?? '').split(delimiter)
    .map(p => join(p, 'pi')).filter(existsSync)
    .flatMap(p => findHosts(dirname(realpathSync(p)))).filter(usable);
  if (found.length === 1) return found[0];
  if (found.length > 1) throw new Error(`找到多个候选 pi 安装目录，请用 PI_TEST_HOST 指定其一：\n${found.join('\n')}`);
  throw new Error(`找不到可用的 pi 安装目录（需要 ${BARE_PACKAGES.join(' / ')}）：请确认 PATH 里有 pi，或用 PI_TEST_HOST 指定`);
}

// bun 的 mock.module 按「解析后的文件路径」缓存：'typebox' 经根目录 tsconfig paths 正好指向
// tests/typebox-stub.mjs，这里把它映射成宿主真模块后，同进程其它测试文件（ask-sudo 等）
// 再导入那个桩文件也会拿到宿主模块——探针实测确认。因此本文件的用例改在子进程里跑，
// `bun test tests/` 只看得到一个汇总用例，真正的断言在子进程里执行。
const CHILD = process.env.PI_WORKFLOWS_CHILD === '1';
const test = CHILD ? nodeTest : () => {};
const SELF = fileURLToPath(import.meta.url);
if (!CHILD) {
  nodeTest('workflows 用例在子进程中运行（避开 mock.module 对同进程其它测试文件的污染）', () => {
    const args = typeof globalThis.Bun !== 'undefined' ? ['test', SELF] : ['--test', SELF];
    const result = spawnSync(process.execPath, args, {
      env: { ...process.env, PI_WORKFLOWS_CHILD: '1' }, stdio: 'inherit',
    });
    assert.equal(result.status, 0, 'workflows 子进程用例失败');
  });
}

let planMode, goal, jobs;
if (CHILD) {
  const host = resolveHost();
  const hostEntries = Object.fromEntries(BARE_PACKAGES.map(name => [name, entryOf(join(host, 'node_modules', name))]));
  const hostModules = {};
  for (const [name, entry] of Object.entries(hostEntries)) hostModules[name] = await import(pathToFileURL(entry).href);
  if (typeof globalThis.Bun !== 'undefined') {
    // bun test 没有 registerHooks，Bun.plugin 的 onResolve 对动态 import 也不生效（实测），
    // 用 bun:test 的 mock.module 把裸包名指向宿主真实模块；必须早于下面扩展的加载。
    const { mock } = await import('bun:test');
    for (const [name, mod] of Object.entries(hostModules)) mock.module(name, () => mod);
  } else {
    const { registerHooks } = await import('node:module');
    registerHooks({ resolve(spec, ctx, next) {
      const entry = hostEntries[spec];
      return entry ? { url: pathToFileURL(entry).href, format: 'module', shortCircuit: true } : next(spec, ctx);
    } });
  }
  ({default:planMode}=await import('../extensions/plan-mode/index.ts'));
  ({default:goal}=await import('../extensions/goal.ts'));
  ({default:jobs}=await import('../extensions/jobs/index.ts'));
}

function harness() {
  const hooks = new Map(), tools = new Map(), commands = new Map(), entries = [], messages = [];
  let active = ['read','edit','write','codemode','job_start','job_status','job_log'];
  const ctx = { cwd:process.cwd(), hasUI:false, sessionManager:{ getBranch:()=>entries, getSessionId:()=>'fixture' }, ui:{notify(){},setStatus(){},setWidget(){}}, isIdle:()=>true };
  const pi = {events:new EventEmitter(),registerFlag(){},registerShortcut(){},getFlag:()=>false,getActiveTools:()=>active,setActiveTools:a=>{active=a;}, registerCommand:(n,c)=>commands.set(n,c.handler),registerTool:t=>tools.set(t.name,t.execute),on:(n,h)=>hooks.set(n,[...(hooks.get(n)??[]),h]),appendEntry:(customType,data)=>entries.push({type:'custom',customType,data:structuredClone(data)}),sendMessage:m=>messages.push(m),sendUserMessage(){} };
  return {pi,ctx,messages,entries,command:(n,a)=>commands.get(n)(a,ctx),call:(n,a)=>tools.get(n)('',a,null,null,ctx),async emit(n,e={}){return Promise.all((hooks.get(n)??[]).map(h=>h(e,ctx)));}};
}

test('planning excludes job_start, also blocks nested calls and restores tool set', async()=>{
  const h=harness(); planMode(h.pi);const initial=[...h.pi.getActiveTools(),'ssh_run']; h.pi.setActiveTools(initial); await h.command('plan','');
  assert.deepEqual(h.pi.getActiveTools(), ['read','codemode','job_status','job_log']);
  for(const parentToolCallId of [undefined,'codemode/1']){
    for(const name of ['job_start','ssh_run','bash','ls','job_status','job_log']){
      const [v]=await h.emit('tool_call',{toolName:name,input:{},parentToolCallId});assert.equal(!!v?.block,!['job_status','job_log'].includes(name));
    }
  }
  await h.command('plan','');assert.deepEqual(h.pi.getActiveTools(),initial);
});

test('goal waits only for its job and completion wakes once', async t=>{
  const dir=mkdtempSync(join(tmpdir(),'goal-jobs-'));t.mock.method(process,'cwd',()=>dir);
  const old=process.env.PI_CODING_AGENT_DIR;process.env.PI_CODING_AGENT_DIR=dir;
  t.after(()=>{if(old===undefined)delete process.env.PI_CODING_AGENT_DIR;else process.env.PI_CODING_AGENT_DIR=old;rmSync(dir,{recursive:true});});
  const h=harness();goal(h.pi);jobs(h.pi);await h.emit('session_start');
  const state=()=>h.entries.filter(e=>e.customType==='goal-state-v1').at(-1).data.goal;
  for(const scenario of ['before','after','pause','clear','replace']){
    await h.command('goal','set fixture');const prior=h.messages.length;
    const job=(await h.call('job_start',{command:'sleep .15; exit 0'})).details;
    const wait=async()=>{for(let i=0;i<100;i++){if((await h.call('job_status',{id:job.id})).details.status==='succeeded')return;await delay(10);}assert.fail('job timed out');};
    if(scenario==='before')await wait();
    const result=await h.call('goal_check',{status:'progress',evidence:'waiting for fixture',waitForJob:job.id});
    if(scenario==='before')assert.match(result.content[0].text,/succeeded/);
    else {
      assert.equal(state().waitForJob,job.id);
      const [continuation]=await h.emit('agent_before_settle',{outcome:'completed'});assert.equal(continuation,undefined);assert.equal(state().continuations,0);
      if(['pause','clear','replace'].includes(scenario))await h.command('goal',scenario==='replace'?'set different':scenario);
      await wait();
    }
    assert.equal(state()?.waitForJob,undefined);
    assert.equal(h.messages.length-prior,['before','after'].includes(scenario)?1:0);
    if(scenario==='pause')assert.equal(state().status,'paused');
  }
  await h.emit('session_shutdown');
});

test('ssh dispatches once after a transport failure and uses the explicit port', async () => {
  const {default: ssh} = await import('../extensions/ssh-run.ts');
  const h = harness();
  const calls = [];
  h.pi.exec = async (_cmd, args) => {
    calls.push(args);
    return {code: 255, stdout: '', stderr: 'mux connection lost'};
  };
  ssh(h.pi);
  const result = await h.call('ssh_run', {host: 'test@[::1]:2222', command: 'fixture'});
  assert.equal(result.isError, true);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].slice(-5), ['-p', '2222', '--', 'test@::1', 'fixture']);
});

test('advisor includes string user messages and propagates provider errors', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'advisor-test-'));
  const prior = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => {
    if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prior;
    rmSync(dir, {recursive:true});
  });
  const {default: advisor} = await import('../extensions/advisor.ts');
  const h = harness();
  h.ctx.model = {provider:'fixture', id:'fixture'};
  h.ctx.scopedModels = [];
  h.ctx.modelRegistry = {
    getAll: () => [h.ctx.model], find: () => h.ctx.model,
    complete: async (_model, input) => {
      const prompt = input.messages[0].content[0].text;
      assert.match(prompt, /string fixture/);
      assert.match(prompt, /tool fixture/);
      return {stopReason:'error', content:[], errorMessage:'provider unavailable'};
    },
  };
  h.entries.push({type:'message',message:{role:'user',content:'string fixture'}},
    {type:'message',message:{role:'toolResult',content:[{type:'text',text:'tool fixture'}]}});
  advisor(h.pi);
  await assert.rejects(h.call('advisor', {message:'review'}), /provider unavailable/);
  assert.ok(!h.entries.some(e => e.customType === 'advisor-memory-v1'));
});

test('preferred compaction rejects truncated text and cools down failed discovery', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'smart-context-test-'));
  const prior = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => {
    if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prior;
    rmSync(dir, {recursive:true});
  });
  mkdirSync(join(dir, 'cache'));
  writeFileSync(join(dir,'cache','smart-context-settings.json'), JSON.stringify({summarizerModel:'test/model'}));
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => { requests++; throw Error('offline'); });
  const {default: smart} = await import('../extensions/smart-context.ts');
  const h = harness();
  h.ctx.model = {provider:'test', id:'model', contextWindow:200000, baseUrl:'http://fixture.invalid'};
  let stopReason = 'length';
  h.ctx.modelRegistry = {
    getAvailableOfType: async () => [h.ctx.model],
    complete: async () => ({stopReason,content:[{type:'text',text:'summary fixture'}]}),
  };
  smart(h.pi);
  const compact = (signal) => h.emit('session_before_compact', {reason:'manual',signal,preparation:{
    tokensBefore:123, messagesToSummarize:[], firstKeptEntryId:'keep',
  }});
  assert.deepEqual(await Promise.all([compact(), compact()]), [[undefined],[undefined]]);
  assert.equal(requests, 2);
  await compact();
  assert.equal(requests, 2);
  for (stopReason of ['error','aborted']) assert.deepEqual(await compact(), [undefined]);
  stopReason = 'stop';
  assert.equal((await compact())[0].compaction.summary, 'summary fixture');
  assert.deepEqual(await compact(AbortSignal.abort()), [{cancel:true}]);
  await h.command('smartctx-refresh', '');
  assert.equal(requests, 4);

});

test('restoring an older plan respects the current session tool selection', async () => {
  const h = harness();
  h.pi.setActiveTools(['read']);
  h.entries.push({type:'custom', customType:'plan-mode', data:{
    mode:'planning', id:'old', source:'fixture', todos:[], toolsBeforePlanMode:['read','edit','bash','grep'],
  }});
  planMode(h.pi);
  await h.emit('session_start');
  const saved = h.entries.pop();
  await h.emit('session_tree');
  assert.deepEqual(h.pi.getActiveTools(), ['read']);
  h.entries.push(saved);
  await h.emit('session_tree');
  assert.deepEqual(h.pi.getActiveTools(), ['read']);
  await h.command('plan', '');
  assert.deepEqual(h.pi.getActiveTools(), ['read']);
});

test('btw sends the string request and later tool result to the side model', async () => {
  const {default: btw} = await import('../extensions/btw.ts');
  const h = harness();
  h.ctx.model = {id:'fixture', reasoning:false, maxTokens:131072};
  h.entries.push({type:'message',message:{role:'user',content:'original request'}},
    {type:'message',message:{role:'toolResult',toolName:'read',content:[{type:'text',text:'later result'}]}});
  const calls = [];
  const thinking = {type:'thinking', thinking:'private reasoning'};
  h.ctx.modelRegistry = {streamSimple: (_, input, options) => {
    calls.push({input, options});
    return {result: async () => calls.length === 1 ? {stopReason:'length', content:[thinking]}
      : {stopReason:'stop', content:[thinking, {type:'text',text:'reply'}]}};
  }};
  const reply = Promise.withResolvers();
  h.ctx.ui.notify = message => reply.resolve(message);
  btw(h.pi);
  await h.command('btw', 'question');
  assert.equal(await reply.promise, 'btw: reply');
  assert.match(calls[0].input.messages[0].content[0].text, /original request[\s\S]*later result/);
  assert.deepEqual(calls.map(c => c.options.maxTokens), [8192, 16384]);
  assert.equal(calls[0].options.reasoning, undefined);
});

test('btw requests reasoning and reports provider errors or missing final text', async () => {
  const {default: btw} = await import('../extensions/btw.ts');
  for (const [response, expected] of [
    [{stopReason:'error', errorMessage:'upstream unavailable', content:[]}, /upstream unavailable/],
    [{stopReason:'length', content:[{type:'thinking', thinking:'private reasoning'}]}, /thinking but no answer.*stopReason=length/],
  ]) {
    const h = harness();
    h.ctx.model = {id:'fixture', reasoning:true, maxTokens:4096};
    const calls = [];
    h.ctx.modelRegistry = {streamSimple: (_, input, options) => {
      calls.push(options);
      return {result: async () => response};
    }};
    const reply = Promise.withResolvers();
    h.ctx.ui.notify = (message, level) => reply.resolve({message, level});
    btw(h.pi);
    await h.command('btw', 'question');
    const {message, level} = await reply.promise;
    assert.equal(level, 'error');
    assert.match(message, expected);
    assert.doesNotMatch(message, /private reasoning/);
    assert.deepEqual(calls.map(o => [o.reasoning, o.maxTokens]), [['low',4096]]);
  }
});

test('handoff sends compacted history, branch summary and job result to the model', async () => {
  const {buildSessionProjection, initTheme} = await import('@earendil-works/pi-coding-agent');
  const {default: handoff} = await import('../extensions/handoff.ts');
  initTheme('dark', false);
  const h = harness();
  const entries = [
    {type:'message', message:{role:'user', content:'superseded request'}},
    {type:'message', message:{role:'user', content:'kept request'}},
    {type:'compaction', summary:'compacted history', tokensBefore:100, firstKeptEntryId:'1'},
    {type:'branch_summary', summary:'branch decision', fromId:'0'},
    {type:'custom_message', customType:'job-result', content:'job completed', display:true},
  ].map((e,i) => ({...e,id:String(i),parentId:i ? String(i-1) : null,timestamp:new Date(0).toISOString()}));
  Object.assign(h.ctx, {mode:'tui', model:{id:'fixture'}});
  h.ctx.sessionManager.getSessionFile = () => undefined;
  h.ctx.sessionManager.buildSessionProjection = () => buildSessionProjection(entries,'4');
  let prompt;
  h.ctx.modelRegistry = {complete: async (_,input) => {
    prompt = input.messages[0].content[0].text;
    return {stopReason:'stop', content:[{type:'text', text:'draft'}]};
  }};
  h.ctx.ui.custom = factory => new Promise(resolve => {
    const loader = factory({requestRender(){}}, {fg:(_,text)=>text}, {}, result => {loader.dispose(); resolve(result);});
  });
  h.ctx.ui.editor = async () => undefined;
  handoff(h.pi);
  await h.command('handoff', 'next task');
  for (const phrase of ['compacted history','branch decision','job completed','kept request','next task']) assert.ok(prompt.includes(phrase));
  assert.ok(!prompt.includes('superseded request'));
});

test('SSH preflight and interactive dispatch share one deadline and destination', async t => {
  const childProcess = (await import('node:child_process')).default;
  const {default: ssh} = await import('../extensions/ssh-run.ts');
  const h = harness();
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const timers = [];
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis,'setTimeout',(fn,ms,...args) => {
    timers.push(ms);
    return schedule(fn,ms,...args);
  });
  const tty = Object.getOwnPropertyDescriptor(process.stdout,'isTTY');
  Object.defineProperty(process.stdout,'isTTY',{value:true, configurable:true});
  t.after(() => tty ? Object.defineProperty(process.stdout,'isTTY',tty) : delete process.stdout.isTTY);
  const calls = [];
  const spawn = t.mock.method(childProcess,'spawn', (name,args) => {
    calls.push({name,args});
    const child = new EventEmitter();
    queueMicrotask(() => child.emit('close',0,null));
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => {spawn.mock.restore(); syncBuiltinESMExports();});
  h.ctx.hasUI = true;
  h.ctx.mode = 'tui';
  h.ctx.ui.confirm = async () => true;
  h.ctx.ui.custom = factory => factory({stop(){},start(){},requestRender(){}},{},{},()=>{});
  h.pi.exec = async (name,args,opts) => {
    calls.push({name,args,timeout:opts.timeout});
    now += 400;
    return {code:1,stdout:'',stderr:''};
  };
  ssh(h.pi);
  for (const [host,destination] of [['fixture',['--','fixture']],['user@host:2222',['-p','2222','--','user@host']],['[::1]:2200',['-p','2200','--','::1']]]) {
    calls.length = 0;
    await h.command('remote', 'test ' + host);
    await h.call('ssh_run',{host, command:'sudo fixture',timeoutSec:1});
    assert.equal(calls.length,3);
    for (const call of calls) assert.deepEqual(call.args.slice(-1-destination.length,-1),destination);
    assert.equal(calls[1].timeout,1000);
    assert.equal(calls[2].args.at(-1),'sudo fixture');
    assert.ok(calls[2].args.includes('-tt'));
    assert.equal(timers.at(-1),600);
  }
});
