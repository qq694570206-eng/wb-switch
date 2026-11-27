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
import { exists, readJson, writeFileAtomic, stringifyJson } from '../fsutil.js';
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
  { id: 'builtin-responses-anthropic', from: 'responses', to: 'anthropic', enabled: true, scope: { kind: 'global' }, note: 'responses → anthropic（经 chat 中转，两次转换）' },
];

/**
 * 转换器注册表：协议对 → 是否已实现。
 *
 * 规则表只表达「允许不允许」，这里表达「有没有实现」。
 * 两者分开：用户可以允许一个尚未实现的转换，界面应提示「规则已启用但缺转换器」，
 * 而不是运行时才发现。
 */
export const IMPLEMENTED_CONVERSIONS: { from: WireProtocol; to: WireProtocol; converter: string }[] = [
  { from: 'responses', to: 'chat', converter: 'gateway/responses.responsesToChat' },
  { from: 'chat', to: 'responses', converter: 'gateway/responses.chatToResponses' },
  { from: 'chat', to: 'anthropic', converter: 'translate/converters/anthropic.chatToAnthropic' },
  { from: 'anthropic', to: 'chat', converter: 'translate/converters/anthropic.anthropicToChat' },
];

/** 该转换是否已实现（未实现时应拒绝，不要运行时炸） */
export function isConversionImplemented(from: WireProtocol, to: WireProtocol): boolean {
  if (from === to) return true;
  return IMPLEMENTED_CONVERSIONS.some((c) => c.from === from && c.to === to);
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
  for (const r of BUILTIN_RULES) byId.set(r.id, r);
  for (const r of userRules) byId.set(r.id, r);
  return { version: 1, rules: [...byId.values()] };
}

/** 只写用户规则（内置规则不进文件，避免固化成历史包袱） */
export function writeRules(data: RulesFile): void {
  const file = translateRulesFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const userOnly = data.rules.filter((r) => !BUILTIN_RULES.some((b) => b.id === r.id));
  writeFileAtomic(file, stringifyJson({ version: 1, rules: userOnly }, { indent: 2, trailingNewline: true, eol: '\n' }));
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
export function canTranslate(
  rules: RulesFile,
  from: WireProtocol,
  to: WireProtocol,
  sourceId?: string,
  clientId?: string,
): boolean {
  if (from === to) return true;
  // 规则允许 ≠ 能做出来：转换器没实现时一律拒绝，避免运行时才炸
  if (!isConversionImplemented(from, to)) return false;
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

/** 添加或更新规则（同 id 覆盖；未给 id 则生成） */
export function upsertRule(input: AddRuleInput): TranslateRule {
  if (input.from === input.to) {
    throw new Error('from 与 to 不能相同：同协议无需转换。');
  }
  const data = readRules();
  const id = input.id ?? `rule-${input.from}-${input.to}-${Date.now().toString(36)}`;
  const scope: RuleScope = input.scope ?? { kind: 'global' };

  const idx = data.rules.findIndex((r) => r.id === id);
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
  const data = readRules();
  const r = data.rules.find((x) => x.id === id);
  if (!r) throw new Error(`规则不存在：${id}`);
  r.enabled = enabled;
  writeRules(data);
  return r;
}
