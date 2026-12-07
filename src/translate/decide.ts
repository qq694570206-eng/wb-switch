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
import { isAllowed } from './allow.js';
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
    reason: noConverterHint(clientProtocol, upstreamProtocols),
  };
}

/**
 * 区分两种 blocked，别让用户以为是自己的源配错了。
 *
 * 「源不支持 X」听起来像源的问题；但 gemini 这类情况其实是**网关侧没有
 * 转换器实现**（`translate/install.ts` 只注册了 chat/responses/anthropic
 * 的两两互转）。两者的处置完全不同：前者换源即可，后者只能等实现或直连。
 */
function noConverterHint(clientProtocol: WireProtocol, upstreamProtocols: WireProtocol[]): string {
  const targets = upstreamProtocols.join('/');
  const known = new Set<WireProtocol>(['chat', 'responses', 'anthropic']);
  const unsupported = upstreamProtocols.filter((p) => !known.has(p));
  if (unsupported.length === upstreamProtocols.length) {
    return `网关暂未实现 ${unsupported.join('/')} 协议的转换器（当前只支持 chat/responses/anthropic 互转），无法从 ${clientProtocol} 转过去`;
  }
  return `源不支持 ${clientProtocol}（支持 ${targets}），且无可用的转换路径`;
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
 * 判定收口到 allow.pickRule（唯一实现），本函数只是保持既有签名与
 * 「接收已读好的规则数组、保持无 I/O」的约束，便于 decide 继续做纯函数。
 *
 * 收口带来一处**有意的行为变化**：client 级规则不再被无条件忽略。
 * 此前这里把 client scope 判为 -1（注释写「无客户端上下文」），
 * 而 rules.canTranslate 却让 client 参与排序（rank=2）——
 * 同一个「允不允许」问题，界面路径与转发路径给出不同答案。
 * 现在两边统一：没传 clientId 时 client 规则不适用（与旧行为一致），
 * 传了则参与且优先于 global（与 canTranslate 一致）。
 */
export function ruleAllows(
  rules: TranslateRule[],
  from: WireProtocol,
  to: WireProtocol,
  sourceId?: string,
  clientId?: string,
): boolean {
  return isAllowed(rules, from, to, { ...(sourceId ? { sourceId } : {}), ...(clientId ? { clientId } : {}) });
}
