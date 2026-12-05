import { existsSync, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

interface AdvisorState {
  defaultValue: boolean;
  value: boolean;
  source: string;
}

function read(filePath: string): Buffer | undefined {
  try {
    return readFileSync(filePath);
  } catch {
    return undefined;
  }
}

function parseJson(bytes?: Buffer): { value?: Record<string, unknown>; problem?: string } {
  if (!bytes) return { problem: '缺失或不可读' };
  try {
    const value = JSON.parse(bytes.toString());
    return value && typeof value === 'object' && !Array.isArray(value) ? { value } : { problem: '配置类型无效' };
  } catch {
    return { problem: 'JSON 损坏' };
  }
}

function defaultAt(root: string) {
  const filePath = join(root, 'extensions/advisor.ts');
  const source = read(filePath)?.toString() ?? '';
  const block = /^const DEFAULT_CONFIG(?:\s*:\s*AdvisorConfig)?\s*=\s*\{([^{}]*)\};/m.exec(source);
  const field = block && /^\s*autoInterject:\s*(true|false)\s*,?\s*$/m.exec(block[1]);
  if (!block || !field) return { label: '未知', value: undefined };
  const pos = block.index + block[0].indexOf(block[1]) + field.index + field[0].indexOf('autoInterject');
  return { label: `${field[1]} (${filePath}:${source.slice(0, pos).split('\n').length})`, value: field[1] === 'true' };
}

function extensionFiles(root: string, notes: string[]) {
  const files = new Map<string, Buffer | undefined>();
  function walk(rel: string) {
    let entries;
    try {
      entries = readdirSync(join(root, rel), { withFileTypes: true });
    } catch {
      notes.push(`无法读取目录 ${join(root, rel)}`);
      return;
    }
    for (const e of entries) {
      if (e.name === 'node_modules' || e.name === '.DS_Store' || e.name.startsWith('.')) continue;
      if (rel === 'extensions' && !e.isDirectory() && !e.name.endsWith('.ts')) continue;
      const relPath = join(rel, e.name);
      if (e.isDirectory()) {
        walk(relPath);
      } else if (e.isSymbolicLink()) {
        try {
          files.set(relPath, Buffer.from(`link ${readlinkSync(join(root, relPath))}`));
        } catch {
          files.set(relPath, undefined);
        }
      } else if (e.isFile()) {
        files.set(relPath, read(join(root, relPath)));
      }
    }
  }
  walk('extensions');
  return files;
}

function comparison(left?: Buffer, right?: Buffer) {
  if (!left && !right) return '两侧缺失或不可读';
  if (!left) return '仅安装端可读';
  if (!right) return '仅仓库可读';
  return left.equals(right) ? '一致' : '内容不同';
}

function resolveRepo(rawArg: string, cwd: string): string | null {
  const cleaned = rawArg.trim().replace(/^(["'])(.*)\1$/, '$2');
  if (cleaned) return resolve(cwd, cleaned);
  if (process.env.PI_CONFIG_REPO?.trim()) return resolve(process.env.PI_CONFIG_REPO.trim());
  if (existsSync(join(cwd, 'sync.sh')) && existsSync(join(cwd, 'extensions'))) return cwd;
  return null;
}

export function diagnose(repo: string, agent: string, loaded?: AdvisorState) {
  const repoDefault = defaultAt(repo);
  const installedDefault = defaultAt(agent);
  const cfg = parseJson(read(join(agent, 'advisor.json')));
  const explicit = cfg.value?.autoInterject;
  const source = typeof explicit === 'boolean' ? 'advisor.json 显式值' : cfg.problem ?? (explicit === undefined ? '字段缺省' : '字段类型无效');
  const effective = typeof explicit === 'boolean' ? explicit : installedDefault.value;

  const autoModeCfg = parseJson(read(join(agent, 'auto-mode.json')));
  const autoRecoverCfg = parseJson(read(join(agent, 'auto-recover.json')));

  const rows = [
    'advisor.autoInterject',
    `仓库默认 ${repoDefault.label}`,
    `安装版默认 ${installedDefault.label}`,
    `磁盘有效值 ${effective ?? '未知'}（${source}${typeof explicit === 'boolean' ? '优先' : '，采用安装版默认值'}）`,
    loaded ? `当前会话 ${loaded.value}（${loaded.source}，加载时默认 ${loaded.defaultValue}）` : '当前会话 未知（advisor 未提供运行状态）',
    `auto-mode: ${autoModeCfg.value ? `enabled=${autoModeCfg.value.enabled ?? true}, mode=${autoModeCfg.value.mode ?? 'light'}` : '默认（enabled=true, mode=light）'}`,
    `auto-recover: ${autoRecoverCfg.value ? `enabled=${autoRecoverCfg.value.enabled ?? false}` : '默认（enabled=false）'}`,
  ];
  if (typeof explicit === 'boolean') rows.push(`部署仓库扩展后，advisor.json 显式值 ${explicit} 仍优先。`);

  const details = [`仓库 ${repo}`, `安装目录 ${agent}`];
  for (const name of ['settings.json', 'keybindings.json', 'models.json', 'mcp.json']) {
    const left = read(join(repo, name));
    const right = read(join(agent, name));
    const skip = name === 'models.json' || (name === 'mcp.json' && /<(?:REDACTED|AGENTBUS_TOKEN)>/.test(left?.toString() ?? ''));
    const pullRule = name === 'mcp.json' || name === 'models.json' ? '脱敏拉取' : '拉取';
    const direction = skip ? '部署跳过，保留安装版' : left ? '部署复制仓库版' : '部署无来源';
    details.push(`${name} · ${comparison(left, right)} · ${pullRule} · ${direction}`);
    const a = parseJson(left);
    const b = parseJson(right);
    if (a.problem || b.problem) details.push(`  仓库 ${a.problem ?? '可解析'}，安装端 ${b.problem ?? '可解析'}`);
    if (name === 'mcp.json') {
      const servers = (obj: unknown) => new Set(obj && typeof obj === 'object' && !Array.isArray(obj) ? Object.keys(obj) : []);
      const first = servers(a.value?.mcpServers);
      const second = servers(b.value?.mcpServers);
      for (const n of [...new Set([...first, ...second])].sort()) {
        details.push(`  ${n} · ${first.has(n) ? '仓库存在' : '仓库缺失'} · ${second.has(n) ? '安装端存在' : '安装端缺失'} · ${direction}`);
      }
    }
  }

  const a = extensionFiles(repo, details);
  const b = extensionFiles(agent, details);
  const diffs: string[] = [];
  let matched = 0;
  for (const filePath of [...new Set([...a.keys(), ...b.keys()])].sort()) {
    const status = comparison(a.get(filePath), b.get(filePath));
    if (status === '一致' && filePath !== 'extensions/magpie.ts') {
      matched += 1;
      continue;
    }
    let rule = '拉取并部署';
    if (filePath === 'extensions/magpie.ts') rule = '拉取和部署跳过';
    else if (!b.has(filePath)) rule = '拉取时移除仓库独有文件；部署复制仓库版';
    else if (!a.has(filePath)) {
      const parts = filePath.split('/');
      rule = parts.length > 2 && existsSync(join(repo, ...parts.slice(0, 2))) ? '拉取；部署替换整个扩展目录' : '拉取；部署保留安装版';
    }
    diffs.push(`${filePath} · ${status} · ${rule}`);
  }
  details.push(`扩展文件：${matched} 个一致${diffs.length ? `，${diffs.length} 个存在差异或特殊规则：` : '，无差异'}`);
  details.push(...diffs);
  return [...rows, '', ...details].join('\n');
}

export default function doctor(pi: ExtensionAPI) {
  pi.registerCommand('doctor', {
    description: '比较配置仓库与本机安装版本，检查扩展配置与差异',
    handler: async (args, ctx) => {
      const repo = resolveRepo(args, ctx.cwd);
      if (!repo) {
        return ctx.ui.notify('当前目录不是 pi-config 仓库（未找到 sync.sh）。请传入仓库路径：/doctor /path/to/pi-config，或设置环境变量 PI_CONFIG_REPO。', 'warning');
      }
      const agent = process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent');
      const query: { loaded?: AdvisorState } = {};
      pi.events.emit('doctor:advisor', query);
      ctx.ui.notify(diagnose(repo, agent, query.loaded));
    },
  });
}
