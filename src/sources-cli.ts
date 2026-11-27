/**
 * CLI：源管理与转换规则（`wb-switch sources …` / `wb-switch translate …`）。
 *
 * 这一层只做参数解析与展示，业务全在 src/sources/*、src/translate/*。
 * 保持这个薄度很重要：GUI 与未来的 MCP 工具都复用同一批函数，
 * 而不是各自实现一遍。
 */

import fs from 'node:fs';
import path from 'node:path';
import { c, warn, heading, ok } from './ui.js';
import { ExitCode, UsageError } from './errors.js';
import {
  listAllSources,
  upsertSource,
  removeSource,
  setPreferredProtocol,
  sourceSummary,
  effectiveProtocols,
  normalizeBaseUrl,
  assertBaseUrlUsable,
} from './sources/store.js';
import { sniffAndPersist } from './sources/sniff.js';
import { judgeAll, supportMatrix } from './sources/select.js';
import { readRules, upsertRule, removeRule, isConversionImplemented } from './translate/rules.js';
import { bindModelToSource, sourceUsage, findOrphanBindings } from './sources/bind.js';
import { loadProfile, saveProfile } from './profiles.js';
import { resolveRootArg, wbSwitchHome } from './paths.js';
import type { WireProtocol } from './sources/types.js';
import type { ModelEntry } from './types.js';

const PROTOCOLS: WireProtocol[] = ['chat', 'responses', 'anthropic', 'gemini'];

/** 与 cli.ts 内部 Args 结构兼容的最小接口（避免把私有类型导出来） */
interface Args {
  positional: string[];
  flags: Map<string, string | boolean>;
}

function has(a: Args, name: string): boolean {
  return a.flags.has(name);
}
function str(a: Args, name: string): string | undefined {
  const v = a.flags.get(name);
  return typeof v === 'string' ? v : undefined;
}

function jsonOut(v: unknown): void {
  process.stdout.write(JSON.stringify(v, null, 2) + '\n');
}

/** `wb-switch sources [list|add|rm|sniff|protocol]` */
export async function cmdSources(a: Args): Promise<number> {
  const sub = a.positional[1] ?? 'list';

  switch (sub) {
    case 'list':
    case 'ls': {
      const all = listAllSources();
      if (has(a, 'json')) {
        jsonOut(all.map((s) => ({
          id: s.id,
          label: s.label,
          baseUrl: s.baseUrl,
          protocols: effectiveProtocols(s),
          anonymous: s.anonymous,
          maskedKey: s.apiKey ? mask(s.apiKey) : '',
        })));
        return ExitCode.OK;
      }
      const sum = sourceSummary();
      heading(`源（${sum.total} 个：实名 ${sum.named} · 推导 ${sum.anonymous}）`);
      if (!all.length) {
        process.stdout.write(`  ${c.gray('还没有任何源。用 wb-switch sources add 添加。')}\n`);
        return ExitCode.OK;
      }
      for (const s of all) {
        const ps = effectiveProtocols(s);
        const tag = s.anonymous ? c.gray('（推导）') : '';
        const proto = ps.length ? ps.join('/') : c.gray('未标记');
        process.stdout.write(`  ${c.bold(s.label)}${tag}  ${c.gray(s.baseUrl)}\n`);
        process.stdout.write(`    ${c.gray('协议')} ${proto}${s.apiKey ? `  ${c.gray('key')} ${mask(s.apiKey)}` : ''}\n`);
      }
      process.stdout.write(`\n${c.gray('各协议可用源数：')}${PROTOCOLS.map((p) => `${p}=${sum.byProtocol[p]}`).join(' · ')}\n`);
      return ExitCode.OK;
    }

    case 'add': {
      const url = str(a, 'url') ?? a.positional[2];
      if (!url) throw new UsageError('用法：wb-switch sources add --url <baseUrl> [--key <key>] [--label <名称>]');
      assertBaseUrlUsable(url);
      const src = upsertSource({
        baseUrl: url,
        apiKey: str(a, 'key'),
        label: str(a, 'label'),
        ...(str(a, 'protocol') ? { preferredProtocol: str(a, 'protocol') as WireProtocol } : {}),
      });
      ok(`已添加源「${src.label}」(${src.id})`);
      process.stdout.write(`  ${c.gray('地址')} ${src.baseUrl}\n`);
      if (!has(a, 'no-sniff')) {
        process.stdout.write(`  ${c.gray('正在嗅探协议…')}\n`);
        const res = await sniffAndPersist({ ...src, apiKey: str(a, 'key') ?? '' });
        printSniff(res);
      } else {
        process.stdout.write(`  ${c.gray('已跳过嗅探；稍后可执行')} wb-switch sources sniff ${src.id}\n`);
      }
      return ExitCode.OK;
    }

    case 'rm':
    case 'remove': {
      const idOrLabel = a.positional[2];
      if (!idOrLabel) throw new UsageError('用法：wb-switch sources rm <id|名称>');
      const target = resolve(a, idOrLabel);
      const r = removeSource(target.id);
      ok(`已删除源「${r.removed.label}」`);
      return ExitCode.OK;
    }

    case 'sniff': {
      const which = a.positional[2];
      const targets = which ? [resolve(a, which)] : listAllSources();
      if (!targets.length) {
        warn('没有可嗅探的源。');
        return ExitCode.OK;
      }
      for (const s of targets) {
        process.stdout.write(`${c.bold(s.label)} ${c.gray(s.baseUrl)}\n`);
        const res = await sniffAndPersist(s, { fingerprintOnly: has(a, 'fingerprint') });
        printSniff(res, '  ');
      }
      return ExitCode.OK;
    }

    case 'protocol': {
      // 手动强制/清除某源的协议（覆盖嗅探与观测）
      const id = a.positional[2];
      const p = a.positional[3];
      if (!id) throw new UsageError('用法：wb-switch sources protocol <id> [chat|responses|anthropic|gemini|auto]');
      const src = resolve(a, id);
      if (!p || p === 'auto') {
        const next = setPreferredProtocol(src.id, null);
        ok(`已清除「${next.label}」的强制协议，回到自动判定`);
      } else {
        if (!PROTOCOLS.includes(p as WireProtocol)) {
          throw new UsageError(`未知协议「${p}」。可用：${PROTOCOLS.join('、')}`);
        }
        const next = setPreferredProtocol(src.id, p as WireProtocol);
        ok(`已把「${next.label}」强制标记为 ${p}`);
      }
      return ExitCode.OK;
    }

    case 'use':
    case 'bind': {
      // 把某源快照里的模型批量绑定到一个上游源
      const profileName = a.positional[2];
      if (!profileName) {
        throw new UsageError('用法：wb-switch sources use <源快照名> --source <源 id> [--url-match <字符串>]');
      }
      const srcId = str(a, 'source') ?? str(a, 'id');
      if (!srcId) throw new UsageError('需要 --source <源 id>');
      const src = resolve(a, srcId);
      const root = resolveRootArg(str(a, 'config-dir'));
      const prof = loadProfile(root, profileName);
      const match = str(a, 'url-match');

      let n = 0;
      const models = prof.models.map((m) => {
        // url-match 只绑定匹配的模型（一个源快照里可能混了多个上游）
        if (match && !String(m.url ?? '').includes(match)) return m;
        n++;
        return bindModelToSource(m, src.id);
      });
      if (!n) {
        warn(`没有模型被绑定（${match ? `url 不含「${match}」` : '源为空'}）。`);
        return ExitCode.OK;
      }
      saveProfile(root, { ...prof, models });
      ok(`已把「${profileName}」里 ${n} 个模型绑定到源「${src.label}」`);
      process.stdout.write(`  ${c.gray('写入目标时会用源地址')} ${src.baseUrl}\n`);
      return ExitCode.OK;
    }

    case 'usage': {
      const snaps = collectSnapshots();
      const which = a.positional[2];
      const targets = which ? [resolve(a, which)] : listAllSources().filter((s) => !s.anonymous);
      heading('源被引用情况');
      for (const s of targets) {
        const u = sourceUsage(s.id, snaps);
        process.stdout.write(`  ${c.bold(s.label)}  ${u.total ? `${u.total} 个模型` : c.gray('未被引用')}\n`);
        for (const p of u.byProfile) {
          process.stdout.write(`    ${c.gray(`${p.target}/${p.profile}`)}: ${p.models.join(', ')}\n`);
        }
      }
      const orphans = findOrphanBindings(snaps);
      if (orphans.length) {
        warn(`发现 ${orphans.length} 个失效绑定（源的 id 已不存在）：`);
        for (const o of orphans) {
          process.stdout.write(`  ${c.gray(`${o.target}/${o.profile}`)} ${o.modelId} → ${o.sourceId}\n`);
        }
      }
      return ExitCode.OK;
    }

    case 'matrix': {
      const rows = supportMatrix();
      if (has(a, 'json')) {
        jsonOut(rows.map((r) => ({ source: r.source.label, id: r.source.id, ...r.protocols })));
        return ExitCode.OK;
      }
      heading('协议支持矩阵（原生 / 可转换 / 不可用）');
      const pad = (s: string, n: number) => s + ' '.repeat(Math.max(0, n - s.length));
      process.stdout.write(`  ${pad('源', 24)}${PROTOCOLS.map((p) => pad(p, 12)).join('')}\n`);
      let anyUnmarked = false;
      for (const r of rows) {
        const cells = PROTOCOLS.map((p) => pad(shortMode(r.protocols[p]), 12)).join('');
        process.stdout.write(`  ${pad(r.source.label.slice(0, 22), 24)}${cells}\n`);
        if (effectiveProtocols(r.source).length === 0) anyUnmarked = true;
      }
      if (anyUnmarked) {
        process.stdout.write(
          `\n${c.gray('注：未标记协议的源（旧数据）按「直试」处理，因此全部显示为原生。')}\n` +
            `${c.gray('    执行 wb-switch sources sniff 可得到真实判定。')}\n`,
        );
      }
      return ExitCode.OK;
    }

    default:
      throw new UsageError(`未知子命令：sources ${sub}。可用：list / add / rm / sniff / protocol / matrix / use / usage`);
  }
}

/** `wb-switch translate [list|allow|deny|rm]` */
export function cmdTranslate(a: Args): number {
  const sub = a.positional[1] ?? 'list';

  switch (sub) {
    case 'list':
    case 'ls': {
      const rules = readRules();
      if (has(a, 'json')) {
        jsonOut(rules.rules.map((r) => ({ ...r, implemented: isConversionImplemented(r.from, r.to) })));
        return ExitCode.OK;
      }
      heading(`转换规则（${rules.rules.length} 条）`);
      for (const r of rules.rules) {
        const impl = isConversionImplemented(r.from, r.to);
        const state = !r.enabled ? c.gray('禁用') : impl ? c.gray('启用') : `${c.gray('启用')} ${warnTag('缺转换器')}`;
        const scopeText =
          r.scope.kind === 'global' ? '全局' : r.scope.kind === 'source' ? `源:${r.scope.sourceId}` : `客户端:${r.scope.clientId}`;
        process.stdout.write(`  ${c.bold(`${r.from} → ${r.to}`)}  ${c.gray(scopeText)}  ${state}\n`);
        process.stdout.write(`    ${c.gray(r.id)}${r.note ? c.gray(` · ${r.note}`) : ''}\n`);
      }
      return ExitCode.OK;
    }

    case 'allow':
    case 'deny': {
      const from = a.positional[2] as WireProtocol | undefined;
      const to = a.positional[3] as WireProtocol | undefined;
      if (!from || !to) throw new UsageError('用法：wb-switch translate allow|deny <from> <to> [--source <id>]');
      assertProtocol(from);
      assertProtocol(to);
      const srcId = str(a, 'source');
      const rule = upsertRule({
        from,
        to,
        enabled: sub === 'allow',
        scope: srcId ? { kind: 'source', sourceId: resolve(a, srcId).id } : { kind: 'global' },
      });
      ok(`已${rule.enabled ? '允许' : '禁止'} ${from} → ${to}${srcId ? `（仅源 ${srcId}）` : ''}`);
      if (rule.enabled && !isConversionImplemented(from, to)) {
        warn(`注意：${from} → ${to} 的转换器尚未实现，规则暂不生效。`);
      }
      return ExitCode.OK;
    }

    case 'rm': {
      const id = a.positional[2];
      if (!id) throw new UsageError('用法：wb-switch translate rm <规则 id>');
      const done = removeRule(id);
      if (done) ok(`已删除规则 ${id}`);
      else warn(`规则不存在：${id}`);
      return ExitCode.OK;
    }

    case 'check': {
      // 检视「某协议下哪些源可用」，用于排查为什么某客户端用不了
      const need = (a.positional[2] ?? 'chat') as WireProtocol;
      assertProtocol(need);
      const all = judgeAll(need);
      heading(`协议 ${need} 下的源判定`);
      for (const v of all) {
        const mark = v.mode === 'native' ? '原生' : v.mode === 'convertible' ? `转换→${v.upstreamProtocol}` : '不可用';
        process.stdout.write(`  ${c.bold(v.source.label)}  ${mark}  ${c.gray(v.reason)}\n`);
      }
      return ExitCode.OK;
    }

    default:
      throw new UsageError(`未知子命令：translate ${sub}。可用：list / allow / deny / rm / check`);
  }
}

// ─────────────────────────── 辅助 ───────────────────────────

function resolve(a: Args, idOrLabel: string): ReturnType<typeof listAllSources>[number] {
  const all = listAllSources();
  const exact = all.find((s) => s.id === idOrLabel);
  if (exact) return exact;
  const byLabel = all.find((s) => s.label === idOrLabel);
  if (byLabel) return byLabel;
  const byBase = all.find((s) => s.baseUrl === normalizeBaseUrl(idOrLabel));
  if (byBase) return byBase;
  const fuzzy = all.filter((s) => s.id.includes(idOrLabel) || s.label.includes(idOrLabel));
  if (fuzzy.length === 1) return fuzzy[0]!;
  if (fuzzy.length > 1) {
    throw new UsageError(`「${idOrLabel}」匹配到多个源：${fuzzy.map((s) => s.id).join(', ')}`);
  }
  throw new UsageError(`找不到源：${idOrLabel}`);
}

function assertProtocol(p: string): void {
  if (!PROTOCOLS.includes(p as WireProtocol)) {
    throw new UsageError(`未知协议「${p}」。可用：${PROTOCOLS.join('、')}`);
  }
}

/**
 * 收集所有 target 的源快照（供「源被引用情况」与失效绑定检查）。
 *
 * 直接读磁盘：要覆盖用户所有已配置的上游，而不只是当前 target。
 */
function collectSnapshots(): { target: string; profile: string; models: ModelEntry[] }[] {
  const out: { target: string; profile: string; models: ModelEntry[] }[] = [];
  const root = path.join(wbSwitchHome(), 'targets');
  let dirs: string[] = [];
  try {
    dirs = fs.readdirSync(root);
  } catch {
    return out;
  }
  for (const t of dirs) {
    const pdir = path.join(root, t, 'profiles');
    let files: string[] = [];
    try {
      files = fs.readdirSync(pdir).filter((f) => f.endsWith('.json'));
    } catch {
      continue;
    }
    for (const f of files) {
      try {
        const raw = JSON.parse(fs.readFileSync(path.join(pdir, f), 'utf8')) as { models?: ModelEntry[] };
        if (Array.isArray(raw.models)) out.push({ target: t, profile: f.replace(/\.json$/, ''), models: raw.models });
      } catch {
        /* 跳过损坏快照 */
      }
    }
  }
  return out;
}

function mask(key: string): string {
  if (key.length <= 8) return `${key.slice(0, 2)}${'*'.repeat(Math.max(key.length - 2, 1))}`;
  return `${key.slice(0, 6)}…${key.slice(-4)}`;
}

function shortMode(m: string): string {
  return m === 'native' ? '原生' : m === 'convertible' ? '可转换' : '不可用';
}

function warnTag(s: string): string {
  return `[${s}]`;
}

function printSniff(
  res: { reachable: boolean; modelCount?: number; supported: WireProtocol[]; probes: { protocol: string; verdict: string; status: number; detail: string }[] },
  indent = '  ',
): void {
  process.stdout.write(`${indent}${c.gray('可达')} ${res.reachable ? '是' : '否'}${res.modelCount !== undefined ? `  ${c.gray('模型数')} ${res.modelCount}` : ''}\n`);
  for (const p of res.probes) {
    const mark = p.verdict === 'supported' ? '✓' : p.verdict === 'unsupported' ? '✗' : '?';
    process.stdout.write(`${indent}  ${mark} ${p.protocol.padEnd(10)} ${c.gray(p.detail)}\n`);
  }
  process.stdout.write(
    `${indent}${c.gray('判定支持：')}${res.supported.length ? res.supported.join(' / ') : c.gray('无（未标记）')}\n`,
  );
}
