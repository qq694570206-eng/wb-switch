/**
 * 规则判定的**唯一实现**：给定上下文，挑出应当生效的那条规则。
 *
 * 为什么单独成文件：
 *   收口前有两份各自维护的判定，语义已经开始漂移——
 *     - rules.canTranslate  ：先查 hasTranslator，client 级 scope 参与排序（rank=2）
 *     - decide.ruleAllows   ：不查 hasTranslator，client 级 scope 直接判 -1 忽略
 *   两处注释都写着「保持一致」，但只靠自觉。改一处忘另一处的后果是
 *   「界面说能用、转发说不行」，且两边都不报错——最难排查的一类问题。
 *
 * 本模块是**纯函数 + 只有类型依赖**，因此 decide.ts 可以安全 import 它
 * 而不破坏「decide 不读文件」的约束。
 *
 * 语义边界（重要，别在这里加能力）：
 *   本函数**只回答「允不允许」**，不回答「能不能做到」。
 *   「有没有转换器」属于转换器注册表（registry.ts），由调用方自行叠加。
 *   历史教训：早前把 hasTranslator 混进判定，导致
 *   「规则表里没有该边」和「没有转换器」两种原因无法区分，界面解释全都是错的。
 */

import type { TranslateRule, RuleScope } from './rules.js';

/** 判定所需的上下文。缺省字段表示「该维度不参与」 */
export interface RuleContext {
  /** 当前源 id；不传则 source 级规则不参与 */
  sourceId?: string;
  /** 当前客户端 id；不传则 client 级规则不参与 */
  clientId?: string;
}

export interface RulePick {
  /** 命中的规则；没有任何规则适用时为 null */
  rule: TranslateRule | null;
  /** 是否允许该转换。没有命中的规则一律视为不允许（白名单语义） */
  enabled: boolean;
  /**
   * 命中规则的精确度：source=3、client=2、global=1、无=0。
   * 便于调用方解释「为什么是这条规则说了算」。
   */
  score: number;
}

/**
 * 单条规则在本次上下文中的适用度。
 *
 * -1 表示「不适用」（不是「不精确」）——例如规则只对源 A 生效而当前是源 B。
 * 这种规则必须整个跳过，不能当成低优先级候选，否则会出现
 * 「B 源被 A 源的禁用规则误伤」。
 */
function scopeRank(scope: RuleScope, ctx: RuleContext): number {
  if (scope.kind === 'source') {
    return ctx.sourceId && scope.sourceId === ctx.sourceId ? 3 : -1;
  }
  if (scope.kind === 'client') {
    return ctx.clientId && scope.clientId === ctx.clientId ? 2 : -1;
  }
  return 1; // global
}

/**
 * 挑出用于判定 (from → to) 的规则。
 *
 * 优先级：source > client > global。同级取第一个（数组顺序稳定）。
 * 同协议恒允许（无需转换），不查规则表。
 */
export function pickRule(
  rules: readonly TranslateRule[],
  from: string,
  to: string,
  ctx: RuleContext = {},
): RulePick {
  if (from === to) return { rule: null, enabled: true, score: 0 };

  const candidates = rules.filter((r) => r.from === from && r.to === to);
  if (!candidates.length) return { rule: null, enabled: false, score: 0 };

  let best: TranslateRule | null = null;
  let bestScore = -1;
  for (const r of candidates) {
    const s = scopeRank(r.scope, ctx);
    if (s < 0) continue; // 该规则不适用于本次上下文
    if (s > bestScore) {
      best = r;
      bestScore = s;
    }
  }
  if (!best) return { rule: null, enabled: false, score: 0 };
  return { rule: best, enabled: best.enabled, score: bestScore };
}

/** 便捷包装：只关心「允不允许」 */
export function isAllowed(
  rules: readonly TranslateRule[],
  from: string,
  to: string,
  ctx: RuleContext = {},
): boolean {
  return pickRule(rules, from, to, ctx).enabled;
}
