import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { registerHooks } from 'node:module';
import { readdirSync, realpathSync, existsSync } from 'node:fs';
import { delimiter, dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
// Resolve host-provided TypeBox the same way Pi does when loading an extension.
const candidates = (process.env.PATH ?? '').split(delimiter).map(p => join(p,'pi')).filter(existsSync);
// 从 pi 可执行文件真实位置向上找含 node_modules/typebox 的目录；兼容多代安装布局：
//   - 包目录直装：<pkg>/node_modules/typebox
//   - 版本化安装：<root>/install/releases/<ver>/node_modules/typebox
//   - Homebrew：<Cellar>/pi-coding-agent/<ver>/libexec/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/typebox
function findHost(start) {
  const seen = new Set();
  let dir = start;
  for (let i = 0; i < 10 && !seen.has(dir); i++) {
    seen.add(dir);
    const tries = [dir, join(dir,'libexec','lib','node_modules','@earendil-works','pi-coding-agent')];
    const rel = join(dir,'install','releases');
    if (existsSync(rel)) for (const v of readdirSync(rel)) tries.push(join(rel,v));
    const hit = tries.find(d => existsSync(join(d,'node_modules','typebox')));
    if (hit) return hit;
    const parent = dirname(dir); if (parent === dir) break; dir = parent;
  }
  return undefined;
}
const host = candidates.map(p => findHost(dirname(realpathSync(p)))).find(Boolean);
if (!host) throw new Error('找不到 pi 安装内的 typebox：请确认 PATH 里有 pi（workflows 测试需用宿主 TypeBox 解析扩展）');
if (host) registerHooks({resolve(spec,ctx,next){return next(spec,spec==='typebox'?{...ctx,parentURL:pathToFileURL(join(host,'package.json')).href}:ctx);}});
const {default:planMode}=await import('../extensions/plan-mode/index.ts');
const {default:goal}=await import('../extensions/goal.ts');
const {default:jobs}=await import('../extensions/jobs/index.ts');

function harness() {
  const hooks = new Map(), tools = new Map(), commands = new Map(), entries = [], messages = [];
  let active = ['read','edit','write','codemode','job_start','job_status','job_log'];
  const ctx = { cwd:process.cwd(), hasUI:false, sessionManager:{ getBranch:()=>entries, getSessionId:()=>'fixture' }, ui:{notify(){},setStatus(){},setWidget(){}}, isIdle:()=>true };
  const pi = {events:new EventEmitter(),registerFlag(){},registerShortcut(){},getFlag:()=>false,getActiveTools:()=>active,setActiveTools:a=>{active=a;}, registerCommand:(n,c)=>commands.set(n,c.handler),registerTool:t=>tools.set(t.name,t.execute),on:(n,h)=>hooks.set(n,[...(hooks.get(n)??[]),h]),appendEntry:(customType,data)=>entries.push({type:'custom',customType,data:structuredClone(data)}),sendMessage:m=>messages.push(m),sendUserMessage(){} };
  return {pi,ctx,messages,entries,command:(n,a)=>commands.get(n)(a,ctx),call:(n,a)=>tools.get(n)('',a,null,null,ctx),async emit(n,e={}){return Promise.all((hooks.get(n)??[]).map(h=>h(e,ctx)));}};
}

test('planning excludes job_start, also blocks nested calls and restores tool set', async()=>{
  const h=harness(); planMode(h.pi);const initial=h.pi.getActiveTools(); await h.command('plan','');
  assert.ok(!h.pi.getActiveTools().includes('job_start'));
  for(const parentToolCallId of [undefined,'codemode/1']){
    for(const name of ['job_start','job_status','job_log']){
      const [v]=await h.emit('tool_call',{toolName:name,input:{},parentToolCallId});assert.equal(!!v?.block,name==='job_start');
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
