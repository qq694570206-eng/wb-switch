/**
 * 转换规则表（translate rules）—— 明确声明「A 协议转成 B 协议」。
 *
 * 设计边界（这是本模块存在的意义，请勿破坏）：
 *   本模块**只回答一个问题**：「从 A 到 B 该怎么转，允许吗？」
 *   它不参与：选哪个源、组合成员、成员顺序、fallback 链、调度策略。
 *   因此它不 import combo.ts / routes.ts / sequence.ts —— 一旦需要
 *   「知道是哪个组」才能决定，说明规则设计错了，应改成 scope 更细的规则。
 *
 * 与模型组的关系：模型组给出「用哪些后端」；本模块只影响「每个后端怎么说话」。
 * 协议不匹配且无规则时，该后端被判 blocked，等价于「后端失败」，
 * 由模型组**既有**的 fallback 机制接管——不新增任何调度逻辑。
 */

import fs from 'node:fs';
import path from 'node:path';
import { translateRulesFile } from '../paths.js';
import { exists, readJson, writeFileAtomic, stringifyJson, withFileLock } from '../fsutil.js';
import { hasTranslator, listTranslators } from './registry.js';
import { planPath } from './plan.js';
// 副作用 import：确保内置转换器在任何人问「是否实现」之前已注册
import './install.js';
import type { WireProtocol } from '../sources/types.js';

/** 规则作用范围 */
export type RuleScope =
  /** 全局默认（兜底） */
  | { kind: 'global' }
  /** 只对某个源生效（覆盖全局） */
  | { kind: 'source'; sourceId: string }
  /** 只对某个客户端生效 */
  | { kind: 'client'; clientId: string };

export interface TranslateRule {
  /** 唯一的规则标识（便于界面增删改） */
  id: string;
  from: WireProtocol;
  to: WireProtocol;
  /** 是否启用；false = 显式拒绝该转换 */
  enabled: boolean;
  scope: RuleScope;
  /** 备注（给人看） */
  note?: string;
  createdAt?: string;
}

export interface RulesFile {
  version: 1;
  rules: TranslateRule[];
}

/**
 * 内置默认规则。
 *
 * 这些是「开箱即用」的：不写规则文件也能工作，与现状一致
 * （responses↔chat 双向转换本来就是网关的核心能力）。
 * 内置规则 == 全局 scope、enabled=true。
 */
export const BUILTIN_RULES: TranslateRule[] = [
  { id: 'builtin-responses-chat', from: 'responses', to: 'chat', enabled: true, scope: { kind: 'global' }, note: 'Codex 流量打到 chat 上游（现状核心能力）' },
  { id: 'builtin-chat-responses', from: 'chat', to: 'responses', enabled: true, scope: { kind: 'global' }, note: 'chat 客户端打到 responses 上游' },
  { id: 'builtin-chat-anthropic', from: 'chat', to: 'anthropic', enabled: true, scope: { kind: 'global' }, note: 'chat 客户端打到 Anthropic 源' },
  { id: 'builtin-anthropic-chat', from: 'anthropic', to: 'chat', enabled: true, scope: { kind: 'global' }, note: 'Claude 客户端打到 chat 源' },
  // 注意：responses→anthropic **没有**内置规则。它需要两跳（responses→chat→anthropic）。
  // 规划层已支持串联，但「是否默认允许」留给用户决定：
  // 两次转换有信息损失，默认开会让用户在不知情时踩到质量下降。
  // 需要时用 `wb-switch translate allow responses anthropic` 显式开启。
];

/**
 * 「有没有实现」的唯一真相来源 = 转换器注册表。
 *
 * 历史：这里曾维护一份 IMPLEMENTED_CONVERSIONS 常量，与 converters/ 下的
 * 实际实现各记一遍，两边漂移就会出现「规则说能转、运行时找不到函数」。
 * 现在统一问注册表：注册了就是实现了。
 *
 * 注意 install 的副作用注册由 install.ts 承担；本模块 ensure 一次，
 * 保证任何调用点（含只 import rules 的 CLI/GUI）都能拿到完整表。
 */
/**
 * 该转换是否**可以做到**。
 *
 * 三种情况都算「可以」：
 *   1. from === to（无需转换）
 *   2. 有直接转换器（单跳）
 *   3. 无直连但注册表里存在多跳路径（如 responses→chat→anthropic）
 *
 * 第 3 条是这次重构新增的能力：之前只认单跳，导致 responses→anthropic
 * 被误判为「未实现」，尽管两条边都已存在。
 *
 * 注意：这里只回答「技术上能不能」，是否**允许**仍由规则表决定。
 */
export function isConversionImplemented(from: WireProtocol, to: WireProtocol): boolean {
  if (from === to) return true;
  if (hasTranslator(from, to)) return true;
  // 多跳可达也算可实现（编排层会串联）
  return planPath(from, to) !== null;
}

/** 列出全部已实现转换（供界面/CLI 展示） */
export function implementedConversions(): { from: WireProtocol; to: WireProtocol; note?: string }[] {
  return listTranslators();
}

// ─────────────────────────── 读写 ───────────────────────────

/** 读规则表（含内置规则；文件里的同 id 规则覆盖内置） */
export function readRules(): RulesFile {
  const file = translateRulesFile();
  let userRules: TranslateRule[] = [];
  if (exists(file)) {
    try {
      const raw = readJson<Partial<RulesFile>>(file);
      userRules = Array.isArray(raw.rules) ? raw.rules.filter(isValidRule) : [];
    } catch {
      /* 规则文件坏了：回落到只有内置规则，不影响主流程 */
      userRules = [];
    }
  }
  const byId = new Map<string, TranslateRule>();
  // 深拷贝内置规则：绝不能把常量对象的引用交出去。
  // 否则调用方就地改 enabled 会污染 BUILTIN_RULES 常量本身，
  // 导致 writeRules 比较「默认值」时两边已被同化 → 差异消失 → 永不落盘。
  for (const r of BUILTIN_RULES) byId.set(r.id, { ...r, scope: { ...r.scope } });
  for (const r of userRules) byId.set(r.id, r);
  return { version: 1, rules: [...byId.values()] };
}

/**
 * 只写用户规则（内置规则不重复存一份完整定义，但**状态覆盖要存**）。
 *
 * 关键修正：早前这里把所有 builtin id 的规则一律过滤掉，导致
 * `setRuleEnabled('builtin-xxx', false)` 写不进磁盘 —— 内存里改了，
 * 重启就还原，用户以为禁用成功实际没有。
 *
 * 现在的规则：
 *   - 与内置定义**完全一致**的规则 → 不写（避免固化历史包袱）
 *   - 与内置定义**有差异**（enabled/scope/note 变了）→ 只写差异部分
 * 读取时用 id 覆盖内置定义，因此文件里只需要存「改了什么」。
 */
export function writeRules(data: RulesFile): void {
  const file = translateRulesFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });

  const overrides = data.rules
    .map((r) => {
      const base = BUILTIN_RULES.find((b) => b.id === r.id);
      if (!base) return r; // 用户自己的规则，全部落盘
      // 内置规则：只有偏离默认值时才落盘，且只存**差异字段**
      // （from/to/note 来自内置定义，不必重复；id 是覆盖的锚点必须留）
      const diff: TranslateRule = {
        id: r.id,
        from: r.from,
        to: r.to,
        enabled: r.enabled,
        scope: r.scope,
      };
      return diff;
    })
    .filter((r) => {
      const base = BUILTIN_RULES.find((b) => b.id === r.id);
      if (!base) return true;
      return (
        r.enabled !== base.enabled ||
        r.from !== base.from ||
        r.to !== base.to ||
        JSON.stringify(r.scope) !== JSON.stringify(base.scope)
      );
    });

  writeFileAtomic(file, stringifyJson({ version: 1, rules: overrides }, { indent: 2, trailingNewline: true, eol: '\n' }));
}

function isValidRule(r: unknown): r is TranslateRule {
  if (!r || typeof r !== 'object') return false;
  const o = r as Partial<TranslateRule>;
  return (
    typeof o.id === 'string' &&
    typeof o.from === 'string' &&
    typeof o.to === 'string' &&
    typeof o.enabled === 'boolean' &&
    Boolean(o.scope) &&
    typeof (o.scope as RuleScope).kind === 'string'
  );
}

// ─────────────────────────── 查询 ───────────────────────────

/**
 * 能不能把 from 转成 to？
 *
 * 优先级（越具体越优先）：
 *   1. source 级规则（+ 该源）
 *   2. 全局规则
 * 客户端级规则用于「某个客户端特批」，排在 source 之后、global 之前。
 *
 * 注意：`enabled: false` 的规则是**显式拒绝**，会覆盖更宽范围的允许。
 * 这是刻意的——用户说「这个源不许转 anthropic」就该生效。
 */
/**
 * 某条**边**（单跳）是否被允许。
 *
 * 注意语义边界：本函数只判单跳，不做多跳串联。
 *   - canTranslate(responses, anthropic) 在只有 responses→chat 和
 *     chat→anthropic 两条规则时返回 **false** —— 因为不存在这条边。
 *   - 多跳可达性由 planPath(from, to, allowed) 负责：
 *     它用本函数判每条边，再串联。
 *
 * 这个区分很重要：早前把「多跳可达」塞进 isConversionImplemented，
 * 导致 canTranslate 被绕过（规则表里没有该边也判为可转）。
 * 现在 isConversionImplemented 仍表示「技术上能做到」，
 * 但 canTranslate 严格只回答「这条边有没有被允许」。
 */
export function canTranslate(
  rules: RulesFile,
  from: WireProtocol,
  to: WireProtocol,
  sourceId?: string,
  clientId?: string,
): boolean {
  if (from === to) return true;
  // 规则允许 ≠ 能做出来：该边没有直接转换器时一律拒绝
  // （多跳请用 planPath + 本函数作为边界条件）
  if (!hasTranslator(from, to)) return false;
  const candidates = rules.rules.filter((r) => r.from === from && r.to === to);
  if (!candidates.length) return false;

  // 按具体度排序：source > client > global
  const rank = (r: TranslateRule): number => {
    if (r.scope.kind === 'source') return sourceId && r.scope.sourceId === sourceId ? 3 : -1;
    if (r.scope.kind === 'client') return clientId && r.scope.clientId === clientId ? 2 : -1;
    return 1;
  };

  let best: { rule: TranslateRule; score: number } | null = null;
  for (const r of candidates) {
    const s = rank(r);
    if (s < 0) continue; // 不适用于本次上下文
    if (!best || s > best.score) best = { rule: r, score: s };
  }
  return best ? best.rule.enabled : false;
}

/** 列出某条链路上可用的转换（给界面「为什么不能用」的解释用） */
export function explainNoTranslation(
  rules: RulesFile,
  from: WireProtocol,
  to: WireProtocol,
  sourceId?: string,
): string {
  const candidates = rules.rules.filter((r) => r.from === from && r.to === to);
  if (!candidates.length) return `没有 ${from}→${to} 的转换规则；可在「转换规则」里添加并启用。`;
  const disabled = candidates.filter((r) => !r.enabled);
  if (disabled.length === candidates.length) {
    return `${from}→${to} 的规则全部被显式禁用（${disabled.map((r) => r.id).join(', ')}）。`;
  }
  const scoped = candidates.filter((r) => r.scope.kind === 'source');
  if (scoped.length) {
    return `${from}→${to} 只对特定源启用，未包含 ${sourceId ?? '该源'}。`;
  }
  return `${from}→${to} 当前不可用。`;
}

// ─────────────────────── 增删改 ───────────────────────

export interface AddRuleInput {
  from: WireProtocol;
  to: WireProtocol;
  scope?: RuleScope;
  enabled?: boolean;
  note?: string;
  /** 指定 id（更新时用） */
  id?: string;
}

/**
 * 添加或更新规则。
 *
 * 关键语义：同一 (from, to, scope) 组合**只有一条规则**。
 * 之前用 `id ?? 生成新 id` 的做法会导致：
 *   translate deny chat anthropic → 新增一条 enabled=false，
 *   但内置的 enabled=true 仍在，两条同 scope，判定取「并列最优」里的第一条
 *   （内置那条），于是 deny 静默失效。
 * 现在改为：同 scope 已存在规则时就地改写它的 enabled，而不是并列新增。
 */
export function upsertRule(input: AddRuleInput): TranslateRule {
  return withFileLock(translateRulesFile(), () => upsertRuleUnlocked(input));
}

function upsertRuleUnlocked(input: AddRuleInput): TranslateRule {
  if (input.from === input.to) {
    throw new Error('from 与 to 不能相同：同协议无需转换。');
  }
  const data = readRules();
  const scope: RuleScope = input.scope ?? { kind: 'global' };

  const sameScope = (r: TranslateRule): boolean => {
    if (r.from !== input.from || r.to !== input.to) return false;
    if (r.scope.kind !== scope.kind) return false;
    if (r.scope.kind === 'source' && scope.kind === 'source') return r.scope.sourceId === scope.sourceId;
    if (r.scope.kind === 'client' && scope.kind === 'client') return r.scope.clientId === scope.clientId;
    return r.scope.kind === 'global';
  };

  // 1) 指定了 id → 按 id 更新
  // 2) 未指定 id 但同 scope 已有规则 → 就地更新（deny 才能真正覆盖内置 allow）
  const idx = input.id
    ? data.rules.findIndex((r) => r.id === input.id)
    : data.rules.findIndex(sameScope);

  const id = idx >= 0 ? data.rules[idx]!.id : `rule-${input.from}-${input.to}-${Date.now().toString(36)}`;

  const next: TranslateRule = {
    id,
    from: input.from,
    to: input.to,
    enabled: input.enabled ?? true,
    scope,
    ...(input.note ? { note: input.note } : {}),
    createdAt: idx >= 0 ? data.rules[idx]!.createdAt : new Date().toISOString(),
  };
  if (idx >= 0) data.rules[idx] = next;
  else data.rules.push(next);

  writeRules(data);
  return next;
}

/** 删除规则（内置规则不可删，只能禁用） */
export function removeRule(id: string): boolean {
  return withFileLock(translateRulesFile(), () => removeRuleUnlocked(id));
}

function removeRuleUnlocked(id: string): boolean {
  if (BUILTIN_RULES.some((b) => b.id === id)) {
    throw new Error(`内置规则 ${id} 不能删除，可改成 enabled:false 禁用。`);
  }
  const data = readRules();
  const before = data.rules.length;
  data.rules = data.rules.filter((r) => r.id !== id);
  if (data.rules.length === before) return false;
  writeRules(data);
  return true;
}

/** 启用/禁用规则 */
export function setRuleEnabled(id: string, enabled: boolean): TranslateRule {
  return withFileLock(translateRulesFile(), () => setRuleEnabledUnlocked(id, enabled));
}

function setRuleEnabledUnlocked(id: string, enabled: boolean): TranslateRule {
  const data = readRules();
  const r = data.rules.find((x) => x.id === id);
  if (!r) throw new Error(`规则不存在：${id}`);
  r.enabled = enabled;
  writeRules(data);
  return r;
}
