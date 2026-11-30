/**
 * 组合命令组：wb-switch combo <sub> 与 wb-switch append。
 *
 *   combo create <名> --profile <源> --model <模型ID> [--profile2 ...] [--alias <别名>]
 *        创建组合（成员可后续 add）。alias 缺省 = 模型 ID。
 *   combo add <组合名> --profile <源> --model <模型ID> [--alias <别名>] [--after <成员别名>]
 *        向组合追加成员（可带自己的多源 fallback 链）
 *   combo rm-member <组合名> <别名>
 *   combo list / show <名> / lint [名]
 *   combo remove <名>
 *   use <组合名>        （主 CLI 分流：组合走追加模式）
 *   append <源名...>    追加普通源（--on-conflict error|skip|suffix）
 */

import fs from 'node:fs';
import path from 'node:path';
import { c, fail, heading, ok, warn } from './ui.js';
import type { ComboMember, ComboStrategy, SmartRule } from './types.js';
import {
  addComboMember,
  assertMembersResolvable,
  createCombo,
  lintCombo,
  listComboNames,
  loadCombo,
  removeComboMember,
  setComboStrategy,
} from './combo.js';
import { listProfileNames, deleteProfile, profileExists } from './profiles.js';
import { mergeComboIntoRoutes, removeAliasesFromRoutes } from './gateway/routes.js';
import { appendProfile, useCombo, type ConflictPolicy } from './appender.js';
import { probeModel, updateHealth } from './gateway/probe.js';
import { loadProfile } from './profiles.js';
import type { Args } from './gateway/cli-bridge.js';
import { resolveRootArg } from './paths.js';

const has = (a: Args, k: string) => a.flags.has(k) && a.flags.get(k) !== false;
const str = (a: Args, k: string): string | undefined => {
  const v = a.flags.get(k);
  return typeof v === 'string' ? v : undefined;
};

function jsonOut(value: unknown): void {
  process.stdout.write(JSON.stringify(value, null, 2) + '\n');
}

/** 解析一组成员（create/add 共用）：--alias 可选，fallback 链同 gateway route add */
export function parseMembersFromArgs(args: Args, comboName?: string): ComboMember[] {
  const groups: { profile?: string; model?: string }[] = [
    { profile: str(args, 'profile'), model: str(args, 'model') },
  ];
  for (let i = 2; i <= 5; i++) {
    const p = str(args, `profile${i}`);
    const m = str(args, `model${i}`);
    if (p || m) groups.push({ profile: p, model: m });
  }
  const alias = str(args, 'alias');
  const sources: { profile: string; model: string }[] = [];
  for (const g of groups) {
    if (!g.profile || !g.model) {
      fail(`来源需要成对提供 --profile <源> 与 --model <模型ID>（收到 profile=${g.profile ?? '无'} model=${g.model ?? '无'}）。`);
      throw new Error('usage');
    }
    sources.push({ profile: g.profile, model: g.model });
  }
  // alias 缺省 = 组合名-模型名（加前缀防与源里的同名模型混淆；无组合名时退回模型 ID）
  const fallback = comboName ? `${comboName}-${sources[0]!.model}` : sources[0]!.model;
  return [{ alias: alias ?? fallback, sources }];
}

export function cmdCombo(args: Args): number | Promise<number> {
  const sub = args.positional[1];
  const root = resolveRootArg(args.configDir);

  switch (sub) {
    case 'create':
      return cmdCreate(args, root);
    case 'add':
    case 'add-member':
      return cmdAddMember(args, root);    case 'rm-member':
    case 'remove-member':
      return cmdRmMember(args, root);
    case 'list':
    case 'ls':
      return cmdList(args, root);
    case 'show':
      return cmdShow(args, root);
    case 'lint':
      return cmdLint(args, root);
    case 'remove':
    case 'rm':
      return cmdRemove(args, root);
    case 'strategy':
    case 'policy':
      return cmdStrategy(args, root);
    default:
      fail(`未知 combo 子命令：${sub ?? '(空)'}`);
      process.stderr.write('可用：create add rm-member list show lint remove strategy\n');
      return 2;
  }
}

function cmdCreate(args: Args, root: string): Promise<number> {
  const name = args.positional[2];
  if (!name) {
    fail('用法：wb-switch combo create <组合名> --profile <源> --model <模型ID> [--profile2 <源> --model2 <模型ID>] [--alias <别名>]');
    return Promise.resolve(2);
  }

  let members: ComboMember[];
  try {
    members = parseMembersFromArgs(args, name);
  } catch {
    return Promise.resolve(2);
  }

  // 引用有效性预检
  try {
    assertMembersResolvable(root, members);
  } catch (err) {
    fail((err as Error).message);
    return Promise.resolve(1);
  }

  return cmdCreateWithProbe(args, root, name, members);
}

async function cmdCreateWithProbe(args: Args, root: string, name: string, members: ComboMember[]): Promise<number> {
  const noTest = has(args, 'no-test');
  const force = has(args, 'force');

  if (!noTest) {
    const allPass = await probeMembers(root, members, force);
    if (!allPass && !force) {
      return 1; // probeMembers 已输出失败详情
    }
  }

  try {
    const combo = createCombo(root, name, members, str(args, 'description') ?? str(args, 'desc'));
    const comboMembers = combo.combo ?? [];
    mergeComboIntoRoutes(root, combo);
    if (has(args, 'json')) {
      jsonOut({ created: combo.name, members: comboMembers });
      return 0;
    }
    ok(`已创建组合 ${c.bold(c.cyan(combo.name))}（${comboMembers.length} 个成员）。`);
    for (const m of comboMembers) {
      process.stdout.write(`  ${c.bold(m.alias)} ← ${m.sources.map(s => `${s.profile}/${s.model}`).join(c.gray(' → '))}\n`);
    }
    process.stdout.write(`\n${c.gray('选中组合（追加模式，不覆盖当前源）')} wb-switch use ${combo.name}\n`);
    return 0;
  } catch (err) {
    fail((err as Error).message);
    return 1;
  }
}

/** 对成员的所有后端跑 L3 探测；force=false 时失败即返回 false */
async function probeMembers(root: string, members: ComboMember[], _force: boolean): Promise<boolean> {
  let allPass = true;
  for (const m of members) {
    for (const s of m.sources) {
      try {
        const profile = loadProfile(root, s.profile);
        const entry = profile.models.find(x => x.id === s.model);
        if (!entry?.url) continue; // 无 url 无法测（lint 会报）
        process.stdout.write(`  ${c.gray('测试')} ${s.profile}/${s.model} …\n`);
        const r = await probeModel(entry.url, String(entry.apiKey ?? ''), s.model);
        updateHealth(root, `${s.profile}/${s.model}`, r);
        if (r.status === 'pass') {
          process.stdout.write(`    ${c.green('✓')} 通过\n`);
        } else if (r.status === 'degraded') {
          process.stdout.write(`    ${c.yellow('△')} ${r.reason}\n`);
        } else {
          process.stdout.write(`    ${c.red('✗')} ${r.reason}\n`);
          allPass = false;
        }
      } catch (err) {
        process.stdout.write(`    ${c.red('✗')} 探测异常：${(err as Error).message}\n`);
        allPass = false;
      }
    }
  }
  if (!allPass) {
    fail('存在测试未通过的模型；只有测试通过（或 429 限流降级通过）的模型才允许入组。');
    process.stderr.write(`  ${c.gray('处理')} 修正后重试；确认可用加 --force 强制（标记未验证）；跳过测试用 --no-test\n`);
  }
  return allPass;
}

async function cmdAddMember(args: Args, root: string): Promise<number> {
  const comboName = args.positional[2];
  if (!comboName) {
    fail('用法：wb-switch combo add <组合名> --profile <源> --model <模型ID> [--alias <别名>] [--after <成员别名>]');
    return Promise.resolve(2);
  }
  let members: ComboMember[];
  try {
    members = parseMembersFromArgs(args, comboName);
  } catch {
    return Promise.resolve(2);
  }

  // L3 连通性测试（默认开启）
  if (!has(args, 'no-test')) {
    const pass = await probeMembers(root, members, has(args, 'force'));
    if (!pass && !has(args, 'force')) return 1;  }

  try {
    const combo = addComboMember(root, comboName, members[0]!, str(args, 'after'));
    const comboMembers = combo.combo ?? [];
    mergeComboIntoRoutes(root, combo);
    if (has(args, 'json')) {
      jsonOut({ updated: combo.name, members: comboMembers });
      return 0;
    }
    ok(`已向组合 ${c.bold(c.cyan(combo.name))} 追加成员 ${c.bold(members[0]!.alias)}（共 ${comboMembers.length} 个）。`);
    return 0;
  } catch (err) {
    fail((err as Error).message);
    return 1;
  }
}

function cmdRmMember(args: Args, root: string): number {
  const comboName = args.positional[2];
  const alias = args.positional[3];
  if (!comboName || !alias) {
    fail('用法：wb-switch combo rm-member <组合名> <别名>');
    return 2;
  }
  try {
    const combo = removeComboMember(root, comboName, alias);
    ok(`已从组合 ${combo.name} 移除成员 ${alias}（剩 ${combo.combo?.length ?? 0} 个，组合路由已同步）。`);
    return 0;
  } catch (err) {
    fail((err as Error).message);
    return 1;
  }
}

function cmdList(args: Args, root: string): number {
  const names = listComboNames(root);
  if (names.length === 0) {
    warn('还没有组合。');
    process.stdout.write(`  ${c.gray('创建：')} wb-switch combo create <名> --profile <源> --model <模型ID>\n`);
    return 0;
  }
  if (has(args, 'json')) {
    const out = names.map(n => {
      const combo = loadCombo(root, n);
      return { name: n, members: combo.combo.map(m => ({ alias: m.alias, sources: m.sources })) };
    });
    jsonOut(out);
    return 0;
  }
  heading(`组合（${names.length} 个）`);
  for (const n of names) {
    try {
      const combo = loadCombo(root, n);
      process.stdout.write(`  ${c.bold(c.cyan(n))} ${c.gray(`· ${combo.combo.length} 成员 · ${combo.description ?? ''}`)}\n`);
      for (const m of combo.combo) {
        process.stdout.write(`    ${m.alias} ← ${m.sources.map(s => `${s.profile}/${s.model}`).join(c.gray(' → '))}\n`);
      }
    } catch {
      process.stdout.write(`  ${c.red(n)} ${c.gray('(读取失败)')}\n`);
    }
  }
  return 0;
}

function cmdShow(args: Args, root: string): number {
  const name = args.positional[2];
  if (!name) {
    fail('用法：wb-switch combo show <组合名>');
    return 2;
  }
  try {
    const combo = loadCombo(root, name);
    if (has(args, 'json')) {
      jsonOut(combo);
      return 0;
    }
    heading(`组合 ${combo.name}`);
    process.stdout.write(`  ${c.gray('描述')} ${combo.description ?? '-'}\n`);
    for (const m of combo.combo) {
      process.stdout.write(`  ${c.bold(m.alias)}\n`);
      m.sources.forEach((s, i) => {
        const mark = i === 0 ? c.green('①') : c.gray(String(i + 1));
        process.stdout.write(`    ${mark} ${s.profile}${c.gray('/')}${s.model}\n`);
      });
    }
    return 0;
  } catch (err) {
    fail((err as Error).message);
    return 1;
  }
}

function cmdLint(args: Args, root: string): number {
  const name = args.positional[2];
  const names = name ? [name] : listComboNames(root);
  if (names.length === 0) {
    warn('还没有组合。');
    return 0;
  }
  let totalProblems = 0;
  for (const n of names) {
    let problems: { alias: string; problems: string[] }[] = [];
    try {
      problems = lintCombo(root, n);
    } catch (err) {
      fail(`组合 ${n}：${(err as Error).message}`);
      totalProblems++;
      continue;
    }
    if (problems.length === 0) {
      if (!has(args, 'json')) ok(`组合 ${n} 全部有效。`);
    } else {
      totalProblems += problems.length;
      if (has(args, 'json')) continue;
      warn(`组合 ${n} 有 ${problems.length} 个问题：`);
      for (const p of problems) {
        process.stdout.write(`  ${c.red('!')} ${p.alias}\n`);
        for (const e of p.problems) process.stdout.write(`      ${c.gray(e)}\n`);
      }
    }
  }
  if (has(args, 'json')) {
    const out: Record<string, unknown> = {};
    for (const n of names) {
      try { out[n] = lintCombo(root, n); } catch { out[n] = [{ alias: '(error)', problems: ['读取失败'] }]; }
    }
    jsonOut({ ok: totalProblems === 0, problems: out });
  }
  return totalProblems === 0 ? 0 : 1;
}

function cmdRemove(args: Args, root: string): number {
  const name = args.positional[2];
  if (!name) {
    fail('用法：wb-switch combo remove <组合名>');
    return 2;
  }
  try {
    const combo = loadCombo(root, name);
    // 同步清理路由表：组合级路由（alias=组合名）+ 旧版成员 alias 路由
    removeAliasesFromRoutes(root, [combo.name, ...combo.combo.map(m => m.alias)]);
    const kept = deleteProfile(root, combo.name, has(args, 'purge'));
    ok(`已删除组合 ${combo.name}${kept ? c.gray(`（副本：${path.basename(kept)}` + '）') : ''}。`);
    return 0;
  } catch (err) {
    fail((err as Error).message);
    return 1;
  }
}

// ─────────────────────────── append（追加源） ───────────────────────────

/**
 * combo strategy <名>：查看 / 设置组合策略。
 *
 * 无参数 = 打印当前策略（JSON，便于脚本读取）。
 * --clear = 回到「按成员顺序」（字段整个消失，零行为变更）。
 *
 * 规则用 --rules 传 JSON 数组或 JSON 文件路径：一条规则的可读表达
 * （意图 + 关键词 + 目标 + 类型 + 优先级）在命令行里用 flag 拼会很别扭，
 * JSON 反而是最不容易出错的形式。
 */
function cmdStrategy(args: Args, root: string): number {
  const name = args.positional[2];
  if (!name) {
    fail(
      '用法：combo strategy <组合名> [--mode sequential|smart] [--classifier <路由别名>] ' +
        '[--default <目标>] [--on-error default|first|fail] [--timeout <ms>] [--rules <JSON或文件>] [--clear]',
    );
    return 2;
  }

  let combo;
  try {
    combo = loadCombo(root, name);
  } catch (err) {
    fail((err as Error).message);
    return 2;
  }

  const changing =
    has(args, 'clear') ||
    str(args, 'mode') !== undefined ||
    str(args, 'classifier') !== undefined ||
    str(args, 'default') !== undefined ||
    str(args, 'on-error') !== undefined ||
    str(args, 'timeout') !== undefined ||
    str(args, 'rules') !== undefined;

  if (!changing) {
    jsonOut(combo.strategy ?? { mode: 'sequential' });
    return 0;
  }

  if (has(args, 'clear')) {
    setComboStrategy(root, name, null);
    ok(`已清除「${name}」的组合策略，回到按成员顺序调度。`);
    return 0;
  }

  // ── 规则表：内联 JSON 或文件 ──
  let rules: SmartRule[] | undefined;
  const rulesArg = str(args, 'rules');
  if (rulesArg !== undefined) {
    let raw = rulesArg;
    if (!raw.trim().startsWith('[')) {
      try {
        raw = fs.readFileSync(raw, 'utf8');
      } catch {
        fail(`读不到规则文件：${rulesArg}`);
        return 2;
      }
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      fail(`规则不是合法 JSON：${(err as Error).message}`);
      return 2;
    }
    if (!Array.isArray(parsed)) {
      fail('--rules 必须是规则数组，如 [{"intent":"image","target":"nano-banana","kind":"image"}]');
      return 2;
    }
    rules = parsed as SmartRule[];
  }

  const base = combo.strategy;
  const prevSmart = base?.smart;
  const modeArg = str(args, 'mode');
  const mode: ComboStrategy['mode'] =
    modeArg === 'smart' ? 'smart' : modeArg === 'sequential' ? 'sequential' : (base?.mode ?? 'sequential');

  const timeoutArg = Number(str(args, 'timeout'));
  const onErrorArg = str(args, 'on-error');
  const next: ComboStrategy = {
    mode,
    smart: {
      classifier: str(args, 'classifier') ?? prevSmart?.classifier ?? '',
      timeoutMs: Number.isFinite(timeoutArg) && timeoutArg > 0 ? timeoutArg : (prevSmart?.timeoutMs ?? 2000),
      onError:
        onErrorArg === 'first' || onErrorArg === 'fail' || onErrorArg === 'default'
          ? onErrorArg
          : (prevSmart?.onError ?? 'default'),
      defaultTarget: str(args, 'default') ?? prevSmart?.defaultTarget ?? combo.combo[0]?.alias ?? '',
      rules: rules ?? prevSmart?.rules ?? [],
    },
    ...(base?.policy ? { policy: base.policy } : {}),
  };

  setComboStrategy(root, name, next);

  const issues = lintCombo(root, name).find(p => p.alias === '(策略)');
  if (issues) {
    // 只有「错误」才算配置失败：警告（如某条规则没有显式条件）是提示，
    // 不该让脚本因为一句提示就拿到非零退出码
    const errors = issues.problems.filter(p => p.startsWith('错误：'));
    for (const p of issues.problems) warn(p);
    if (errors.length) {
      warn(`策略已写入，但有 ${errors.length} 个错误需要修：修好前这些规则不会生效。`);
      return 1;
    }
  }
  ok(`「${name}」策略已保存：${mode === 'smart' ? `智能分流（分类模型 ${next.smart!.classifier}，${next.smart!.rules.length} 条规则）` : '按成员顺序'}`);
  return 0;
}

export function cmdAppend(args: Args): number {
  const names = args.positional.slice(1);
  if (names.length === 0) {
    fail('用法：wb-switch append <源名...> [--on-conflict error|skip|suffix]');
    return 2;
  }
  const root = resolveRootArg(args.configDir);
  const policyRaw = str(args, 'on-conflict') ?? str(args, 'conflict');
  const policy: ConflictPolicy = policyRaw === 'skip' || policyRaw === 'suffix' ? policyRaw : 'error';
  if (policyRaw && !['error', 'skip', 'suffix'].includes(policyRaw)) {
    fail(`--on-conflict 取值应为 error|skip|suffix，收到：${policyRaw}`);
    return 2;
  }

  // 预检：名称都得存在
  const known = new Set(listProfileNames(root).map(n => n.toLowerCase()));
  for (const n of names) {
    if (!known.has(n.toLowerCase())) {
      fail(`源不存在：${n}`);
      return 1;
    }
  }

  try {
    const results = names.map(n => {
      const r = n === names[0] && profileExists(root, n) && loadComboQuiet(root, n)
        ? useCombo(n, { configDir: root, onConflict: policy })
        : appendProfile(n, { configDir: root, onConflict: policy });
      return r;
    });
    if (has(args, 'json')) {
      jsonOut(results);
      return 0;
    }
    for (const r of results) {
      const bits = [`${r.added.length} 追加`];
      if (r.skipped.length) bits.push(`${r.skipped.length} 跳过`);
      if (r.renamed.length) bits.push(`${r.renamed.length} 改名`);
      ok(`「${r.name}」→ ${bits.join(' · ')}（models.json 共 ${r.total} 条）`);
      for (const rn of r.renamed) process.stdout.write(`    ${c.gray(rn.from + ' → ' + rn.to)}\n`);
    }
    const order = (results[0]?.appended ?? []).join(c.gray(' → '));
    process.stdout.write(`\n${c.gray('追加顺序')} ${order}\n`);
    return 0;
  } catch (err) {
    fail((err as Error).message);
    if ((err as { hint?: string }).hint) process.stderr.write(`  ${c.gray((err as { hint: string }).hint)}\n`);
    return 1;
  }
}

function loadComboQuiet(root: string, name: string): boolean {
  try {
    loadCombo(root, name);
    return true;
  } catch {
    return false;
  }
}
