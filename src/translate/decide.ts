/**
 * 协议协商决策（gateway 的统一入口）。
 *
 * 把「客户端要 A、上游只会 B，该怎么办」收敛成一个纯函数决策：
 *
 *   decide(clientProtocol, upstreamProtocols, sourceId)
 *     → { kind: 'passthrough' }            直连，零转换
 *     → { kind: 'convert', path }          按路径转换（可能多跳）
 *     → { kind: 'blocked', reason }        无路可走，该后端按失败处理
 *
 * 为什么要这层：
 *   现状 server.ts 里 responses 和 anthropic 各写一套
 *   「查源标记 → 判透传/转换」，逻辑重复且无法表达多跳。
 *   收敛到本函数后，server.ts 只需「问决策 → 照做」。
 *
 * 本模块是**纯函数**：不读文件、不发请求、不感知路由与组合。
 * 规则表通过参数传入，避免隐式 I/O（便于测试与推理）。
 */

import type { WireProtocol } from '../sources/types.js';
import { planPath, type ConversionPath } from './plan.js';
import type { TranslateRule } from './rules.js';

export interface DecideInput {
  /** 客户端要求的协议 */
  clientProtocol: WireProtocol;
  /**
   * 上游源声明支持的协议。
   * 空数组 = 未标记（旧数据）→ 按「直试」处理，与加入源管理层之前一致。
   */
  upstreamProtocols: WireProtocol[];
  /** 源 id（规则按源细分时用） */
  sourceId?: string;
  /** 规则表（由调用方读好传入） */
  rules: TranslateRule[];
  /** 判断某边是否被规则允许；缺省只按 enabled 与 scope 判 */
  isAllowed?: (from: WireProtocol, to: WireProtocol) => boolean;
}

export type Decision =
  /** 上游原生支持客户端协议：原样转发，不做任何转换 */
  | { kind: 'passthrough'; reason: string }
  /** 需要转换（path.length === 1 是单跳，> 1 是多跳） */
  | { kind: 'convert'; path: ConversionPath; reason: string }
  /** 不可用：源不支持且无可用转换路径 */
  | { kind: 'blocked'; reason: string };

/**
 * 核心决策函数。
 *
 * 决策顺序：
 *   1. 源未标记 → 直试（passthrough）。这是旧数据零行为变更的命门：
 *      若这里判 blocked，升级后所有人的源会立刻不可用。
 *   2. 源原生支持 → passthrough（少一次有损转换）
 *   3. 找转换路径（含多跳）→ convert
 *   4. 都不行 → blocked
 */
export function decide(input: DecideInput): Decision {
  const { clientProtocol, upstreamProtocols, sourceId, rules } = input;

  // 1) 未标记 = 未知 = 直试
  if (upstreamProtocols.length === 0) {
    return { kind: 'passthrough', reason: '源未标记协议，按需直试（旧数据兼容）' };
  }

  // 2) 原生支持
  if (upstreamProtocols.includes(clientProtocol)) {
    return { kind: 'passthrough', reason: `源原生支持 ${clientProtocol}` };
  }

  // 3) 找路径：起点是 clientProtocol，终点必须是 upstreamProtocols 中的某一个。
  //    多个候选终点时，优先「跳数最少」的那条。
  const allowed =
    input.isAllowed ??
    ((from: WireProtocol, to: WireProtocol) => ruleAllows(rules, from, to, sourceId));

  let best: { path: ConversionPath; target: WireProtocol } | null = null;
  for (const target of preferOrder(upstreamProtocols)) {
    const p = planPath(clientProtocol, target, allowed);
    if (!p) continue;
    if (!best || p.length < best.path.length) best = { path: p, target };
  }

  if (best) {
    return {
      kind: 'convert',
      path: best.path,
      reason:
        best.path.length === 1
          ? `${clientProtocol} → ${best.target}（单跳转换）`
          : `${best.path.hops.join(' → ')}（${best.path.length} 跳转换）`,
    };
  }

  // 4) 无路可走
  return {
    kind: 'blocked',
    reason: `源不支持 ${clientProtocol}（支持 ${upstreamProtocols.join('/')}），且无可用的转换路径`,
  };
}

/**
 * 候选终点排序：chat 优先（最通用），其余保持声明顺序。
 * 目的是让转换尽量落到兼容性最好的协议上。
 */
function preferOrder(list: WireProtocol[]): WireProtocol[] {
  const out: WireProtocol[] = [];
  if (list.includes('chat')) out.push('chat');
  for (const p of list) if (p !== 'chat' && !out.includes(p)) out.push(p);
  return out;
}

/**
 * 规则是否允许某条边。
 *
 * 与 rules.canTranslate 的区别：这里接收已读好的规则数组（纯函数），
 * 便于 decide 保持无 I/O。判定语义保持一致：
 *   - 同协议恒允许
 *   - 越具体的 scope 越优先（source > global）
 *   - 显式 disabled 覆盖更宽范围的允许
 */
export function ruleAllows(
  rules: TranslateRule[],
  from: WireProtocol,
  to: WireProtocol,
  sourceId?: string,
): boolean {
  if (from === to) return true;
  const candidates = rules.filter((r) => r.from === from && r.to === to);
  if (!candidates.length) return false;

  const rank = (r: TranslateRule): number => {
    if (r.scope.kind === 'source') return sourceId && r.scope.sourceId === sourceId ? 3 : -1;
    if (r.scope.kind === 'global') return 1;
    return -1; // client 级规则在本层不考虑（无客户端上下文）
  };

  let best: { rule: TranslateRule; score: number } | null = null;
  for (const r of candidates) {
    const s = rank(r);
    if (s < 0) continue;
    if (!best || s > best.score) best = { rule: r, score: s };
  }
  return best ? best.rule.enabled : false;
}
