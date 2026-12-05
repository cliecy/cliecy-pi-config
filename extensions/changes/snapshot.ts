import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
// fs 默认导出单独引一份：大文件分支要走 fs.openSync，测试才能用 t.mock.method 拦住这次读取
// （bun 下对具名 ESM 导入打桩不会生效，见 tests/changes.test.mjs）。
import fs from 'node:fs';
import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, readSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve, relative, sep } from 'node:path';
import { tmpdir } from 'node:os';

const LIMIT = 1024 * 1024;
const SENSITIVE_FILE_RE = /(?:^|\/)(?:\.env(?:\.[^/]*)?|[^/]*\.(?:pem|key|p12|pfx)|id_(?:rsa|ed25519|ecdsa)|credentials\.json|secrets?\.json)$/i;

export function cleanupOldChanges(baseDir: string, excludeName?: string, maxDirs = 30, maxAgeMs = 14 * 24 * 60 * 60 * 1000) {
  try {
    if (!existsSync(baseDir)) return;
    const now = Date.now();
    const entries = readdirSync(baseDir, { withFileTypes: true })
      .filter(e => e.isDirectory() && e.name !== excludeName)
      .map(e => {
        const full = join(baseDir, e.name);
        try { return { full, mtimeMs: statSync(full).mtimeMs }; } catch { return null; }
      })
      .filter((x): x is { full: string; mtimeMs: number } => Boolean(x))
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (let i = 0; i < entries.length; i++) {
      if (i >= maxDirs || now - entries[i].mtimeMs > maxAgeMs) {
        rmSync(entries[i].full, { recursive: true, force: true });
      }
    }
  } catch {
    // 清理失败不影响主流程
  }
}
interface FileState { mode: string; hash: string; size?: number; blob?: string; statKey?: string }
type Layer = Record<string, FileState>;
interface Snapshot { root: string; index: Layer; work: Layer; warnings: string[] }
function git(cwd: string, ...args: string[]) {
  const proc = spawnSync('git', ['--no-optional-locks', '-C', cwd, ...args], {maxBuffer: 64*1024*1024});
  if (proc.status !== 0) throw Error(proc.stderr?.toString().trim() || 'Git 读取失败');
  return proc.stdout;
}
let lastBaseline: { store: string; state: Snapshot } | undefined;
function capture(cwd: string, store: string, persist: boolean, previous?: Snapshot): Snapshot {
  const root = git(cwd,'rev-parse','--show-toplevel').toString().replace(/\n$/,'');
  const index: Layer = Object.create(null), work: Layer = Object.create(null), warnings: string[] = [];
  const files = new Set<string>();
  for (const row of git(root,'ls-files','--stage','-z').toString().split('\0').filter(Boolean)) {
    const tab = row.indexOf('\t'); const path = row.slice(tab+1);
    const [mode,hash,stage] = row.slice(0,tab).split(' ');
    files.add(path);
    if(stage !== '0') {warnings.push(`索引冲突阶段 ${stage}: ${path}`); continue;}
    index[path] = {mode,hash,blob:hash};
  }
  for(const path of git(root,'ls-files','--others','--exclude-standard','-z').toString().split('\0')) if(path) files.add(path);
  const chunk = Buffer.alloc(64*1024);
  for(const path of files) {
    const full = join(root,path);
    if(full === store || full.startsWith(store+sep)) continue;
    try {
      const st = lstatSync(full, { bigint: true });
      if(!st.isFile() && !st.isSymbolicLink()){warnings.push(`仅比较索引：${path}`); continue;}
      const mode = st.isSymbolicLink() ? '120000' : st.mode & 0o111n ? '100755' : '100644';
      const statKey = [st.dev, st.ino, st.size, st.ctimeNs, st.mtimeNs, st.mode].join('/');
      const prior = previous?.root === root && Object.hasOwn(previous.work, path) ? previous.work[path] : undefined;
      if (prior?.statKey === statKey) {
        work[path] = prior;
        continue;
      }
      let bytes: Buffer | undefined, hash: string;
      if(st.isSymbolicLink() || st.size <= LIMIT){
        bytes=st.isSymbolicLink()?readlinkSync(full,{encoding:'buffer'}):readFileSync(full);
        hash=createHash('sha256').update(bytes).digest('hex');
      } else {
        const fd=fs.openSync(full,'r'), digest=createHash('sha256');
        try { let n; while((n=readSync(fd,chunk,0,chunk.length,null))>0) digest.update(chunk.subarray(0,n)); } finally { closeSync(fd); }
        hash=digest.digest('hex');
      }
      work[path]={mode,hash,size:bytes?.length??Number(st.size),statKey};
      if(persist && bytes && !SENSITIVE_FILE_RE.test(path)) {
        const indexed=index[path];
        const oid=indexed && createHash(indexed.hash.length===64?'sha256':'sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
        if(indexed && oid===indexed.hash) work[path].blob=indexed.hash;
        else if(!existsSync(join(store,hash))) writeFileSync(join(store,hash),bytes,{mode:0o600});
      }
    } catch(err){ if((err as NodeJS.ErrnoException).code!=='ENOENT') warnings.push(`无法完整读取 ${path}`); }
  }
  return {root,index,work,warnings};
}
export function baseline(cwd:string,store:string){
  mkdirSync(store,{recursive:true,mode:0o700});
  const state=capture(cwd,store,true,lastBaseline?.store === store ? lastBaseline.state : undefined), file=join(store,randomUUID()+'.json');
  writeFileSync(file,JSON.stringify(state),{mode:0o600});
  lastBaseline = { store, state };
  return file;
}
function content(root:string,path:string,state:FileState|undefined,store:string,old:boolean){
  if(!state)return Buffer.alloc(0);
  if(state.blob){
    if(state.mode==='160000')return Buffer.from(state.blob);
    state.size=Number(git(root,'cat-file','-s',state.blob).toString());
    return state.size<=LIMIT?git(root,'cat-file','blob',state.blob):undefined;
  }
  if((state.size??0)>LIMIT)return;
  if(old)return readFileSync(join(store,state.hash));
  return state.mode==='120000'?readlinkSync(join(root,path),{encoding:'buffer'}):readFileSync(join(root,path));
}
export function changes(file:string,cwd:string,requested?:string){
  const old:Snapshot=JSON.parse(readFileSync(file,'utf8')), store=resolve(file,'..');
  const now=capture(old.root,store,false,old);
  const rows=['本轮工作区变化', `范围：${old.root}（Git 索引、已跟踪及未忽略的未跟踪文件）`];
  const wanted=requested?relative(old.root,resolve(realpathSync(cwd),requested)):undefined;
  for(const [key,label] of [['index','索引'],['work','工作区']] as const){
    const a=old[key], b=now[key];
    for(const path of [...new Set([...Object.keys(a),...Object.keys(b)])].sort()){
      if(wanted!==undefined && wanted!==path)continue;
      const from=Object.hasOwn(a,path)?a[path]:undefined,to=b[path];
      if(from?.hash===to?.hash && from?.mode===to?.mode)continue;
      rows.push(`${label} ${!from?'新增':!to?'删除':'修改'}  ${path}`);
      if(wanted===undefined)continue;
      const left=content(old.root,path,from,store,true),right=content(old.root,path,to,store,false);
      if(from?.mode!==to?.mode)rows.push(`模式 ${from?.mode??'—'} → ${to?.mode??'—'}`);
      if(!left || !right || left.includes(0) || right.includes(0)){
        rows.push(`${!left||!right?'超过 1 MiB，仅比较内容指纹':'二进制文件'}，${from?.size??0} → ${to?.size??0} 字节`);continue;
      }
      const temp=mkdtempSync(join(tmpdir(),'pi-changes-'));
      try {
        writeFileSync(join(temp,'before'),left);writeFileSync(join(temp,'after'),right);
        const diff=spawnSync('diff',['-u','-L','before','-L','after','before','after'],{cwd:temp,encoding:'utf8',maxBuffer:8*LIMIT});
        if(diff.status!==0 && diff.status!==1)throw Error('文本比较失败');
        if(diff.stdout)rows.push(diff.stdout.trimEnd());
      } finally {rmSync(temp,{recursive:true,force:true});}
    }
  }
  if(rows.length===2) {
    const existsAnywhere = wanted === undefined
      || Object.hasOwn(old.index, wanted) || Object.hasOwn(old.work, wanted)
      || Object.hasOwn(now.index, wanted) || Object.hasOwn(now.work, wanted);
    rows.push(existsAnywhere ? '无变化' : `未找到路径：${requested}`);
  }
  for(const warning of new Set([...old.warnings,...now.warnings]))rows.push(warning);
  return rows.join('\n');
}
