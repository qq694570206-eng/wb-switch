/**
 * 转换规则表（translate rules）—— 网关内置的「A 协议能转成 B 协议」清单。
 *
 * **只读**：规则表恒等于 BUILTIN_RULES，没有用户可编辑的规则文件、界面或命令
 * （2026-11-30 按用户决定整块移除）。要新增转换能力，是在 converters/ 里实现
 * 转换器 + 在 BUILTIN_RULES 里声明，走代码评审。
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

import { hasTranslator, listTranslators } from './registry.js';
import { planPath } from './plan.js';
import { pickRule } from './allow.js';
// 副作用 import：确保内置转换器在任何人问「是否实现」之前已注册
import './install.js';
import type { WireProtocol } from '../sources/types.js';

/** 规则作用范围。当前只有 global 会被生产代码用到（内置规则全是全局）；
 *  source / client 两维保留在判定层（allow.ts 的分级语义与测试），但没有用户入口。 */
export type RuleScope =
  /** 全局默认（兜底） */
  | { kind: 'global' }
  /** 只对某个源生效（覆盖全局） */
  | { kind: 'source'; sourceId: string }
  /** 只对某个客户端生效 */
  | { kind: 'client'; clientId: string };

export interface TranslateRule {
  /** 唯一的规则标识（内置规则用它解释「谁说了算」） */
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

/**
 * 规则表 = 内置规则，**只读**。
 *
 * 2026-11-30 按用户决定「转换规则整块去掉」：界面、CLI、用户规则写入全部移除。
 * 现在规则表恒等于 BUILTIN_RULES，磁盘上的旧 `translate/rules.json` 不再读取
 * （也不会出现「界面删了、文件还在」的两套真相）。
 *
 * 返回值仍保留 RulesFile 结构而不是直接给数组：planRouting / canTranslate /
 * 网关都按 `{ rules }` 取值，改签名会扩散到转发核心，收益为零。
 *
 * 深拷贝是必须的：内置常量绝不能把对象引用交出去，否则某处就地改 enabled
 * 会污染后续所有读取（早前踩过这个坑，整个进程的判定一起漂）。
 */
export function readRules(): RulesFile {
  return { version: 1, rules: BUILTIN_RULES.map((r) => ({ ...r, scope: { ...r.scope } })) };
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
  // 判定收口到 pickRule（唯一实现），这里只叠加「有没有转换器」这个前置条件。
  // 收口前这里与 decide.ruleAllows 各写一份 rank，语义已漂移。
  return pickRule(rules.rules, from, to, { ...(sourceId ? { sourceId } : {}), ...(clientId ? { clientId } : {}) })
    .enabled;
}

/** 列出某条链路上可用的转换（给界面「为什么不能用」的解释用） */
export function explainNoTranslation(
  rules: RulesFile,
  from: WireProtocol,
  to: WireProtocol,
  sourceId?: string,
): string {
  const candidates = rules.rules.filter((r) => r.from === from && r.to === to);
  if (!candidates.length) {
    return `网关没有 ${from}→${to} 的内置转换能力，只能换一个支持该协议的源。`;
  }
  const disabled = candidates.filter((r) => !r.enabled);
  if (disabled.length === candidates.length) {
    return `${from}→${to} 的内置转换不可用（${disabled.map((r) => r.id).join(', ')}）。`;
  }
  const scoped = candidates.filter((r) => r.scope.kind === 'source');
  if (scoped.length) {
    return `${from}→${to} 只对特定源生效，未包含 ${sourceId ?? '该源'}。`;
  }
  return `${from}→${to} 当前不可用。`;
}

// 增删改（upsertRule / removeRule / setRuleEnabled）已随「转换规则整块去掉」删除。
// 规则表只读，没有用户入口；需要新转换能力时在 converters/ 里实现 +
// 在 BUILTIN_RULES 里声明，走代码评审而不是运行时配置。

