/**
 * 「这个模型要不要经网关」的**唯一判据**。
 *
 * 业务规则（用户明确定义）：
 *   工具请求的协议 与 模型源原生协议 **一致** → 直接调用，不经网关、不转换
 *   两者**不一致** 且存在转换路径          → 经网关转换
 *
 * 即：以「是否需要协议转换」为本质标准，而不是「哪个工具」。
 *   Codex  + chat 源      → 转换（Codex 说 responses）→ 走网关
 *   Codex  + responses 源 → 直连 → 不走网关
 *   WB     + chat 源      → 直连 → 不走网关
 *   WB     + responses 源 → 转换 → 走网关
 *
 * 为什么不能只看目标：收口前用 `TargetAdapter.routesViaGateway` 一个布尔
 * 决定全目标走向，等价于「Codex 永远走网关、WorkBuddy 永远直连」。
 * 后果不只是多一跳：
 *   WorkBuddy + responses-only 源 → 直连写了 /chat/completions 端点，
 *   请求必然打不通（**功能性错误**，不是性能问题）。
 *
 * 与 decide() 的关系：**不另造判断**。decide() 已经完整表达了
 * 「passthrough / convert / blocked」，本函数只是把它的结论翻译成
 * 写入层要的一个布尔值，避免写入层和转发层各有一套协议判断。
 */

import type { WireProtocol } from '../sources/types.js';
import { decide } from './decide.js';
import type { TranslateRule } from './rules.js';
// 副作用 import：确保内置转换器在本模块被使用前已注册。
// 缺了它，planPath 里的 hasTranslator 全为 false，所有「该走网关」的
// 组合都会被误判成 blocked（表现得像「没有可用的转换路径」）。
import './install.js';

export interface NeedGatewayInput {
  /** 目标工具的原生协议（Tool 侧协议：WB=chat、Codex=responses、Claude=anthropic） */
  targetProtocol: WireProtocol;
  /**
   * 模型源声明的原生协议。
   * 空数组 = 未标记（旧数据）→ 按 native 直连，与 decide() 及 judgeSource() 一致。
   */
  sourceProtocols: WireProtocol[];
  /** 规则表；用于判断「不一致时是否真的有路可转」 */
  rules: TranslateRule[];
  /** 源 id（source 级规则细分时用） */
  sourceId?: string;
  /** 可选：判断某条边是否被允许（默认按 rules 判） */
  isAllowed?: (from: WireProtocol, to: WireProtocol) => boolean;
}

export interface NeedsGatewayResult {
  /** true = 必须经网关；false = 直接调用上游 */
  needed: boolean;
  /** 决策依据，便于界面/日志解释「为什么」 */
  reason: string;
  /**
   * 结论来源：
   *   native → 协议一致，直连
   *   convert → 协议不一致且可转换，走网关
   *   blocked → 协议不一致且无路可转（写入层应拒绝该模型，而不是当成直连）
   */
  kind: 'native' | 'convert' | 'blocked';
}

/**
 * 判断某个（目标, 源）组合是否需要网关。
 *
 * **判定粒度是「源」而不是「模型」**（重要）：
 *   协议能力是**供应商**的属性——同一供应商下所有模型共用同一套协议支持，
 *   现实里大量供应商同时支持 chat + anthropic（甚至再加 responses）。
 *   所以 `sourceProtocols` 传的是该源支持的全部协议，一个源一次判定，
 *   同源下的所有模型结论一致。不要退化成「逐模型猜协议」：
 *   模型条目上没有协议信息，硬猜只会制造不一致。
 *
 * 多协议源的处理：只要目标协议命中源支持的任意一个，就是直连（native），
 * 不需要转换——这正是「多协议供应商不必走网关」的直接体现。
 *
 * 注意：返回 kind='blocked' 时**不能**当成直连放行——那会把一个
 * 根本转不了的模型写成直连端点，结果必然是运行时失败。调用方应
 * 跳过该模型并告警（等价于该后端被判不可用）。
 */
export function needsGatewayFor(input: NeedGatewayInput): NeedsGatewayResult {
  const { targetProtocol, sourceProtocols, rules, sourceId, isAllowed } = input;

  // 协议未知 → 按 native 直连（旧数据零行为变更）。
  // 与 decide() 第 1 条、judgeSource() 的「未标记按需直试」完全一致。
  if (sourceProtocols.length === 0) {
    return { needed: false, reason: '源未标记协议，按 native 直连', kind: 'native' };
  }

  const d = decide({
    clientProtocol: targetProtocol,
    upstreamProtocols: sourceProtocols,
    ...(sourceId ? { sourceId } : {}),
    rules,
    ...(isAllowed ? { isAllowed } : {}),
  });

  if (d.kind === 'passthrough') {
    return { needed: false, reason: d.reason, kind: 'native' };
  }
  if (d.kind === 'convert') {
    return { needed: true, reason: d.reason, kind: 'convert' };
  }
  return { needed: false, reason: d.reason, kind: 'blocked' };
}

/** 便捷包装：只要布尔值 */
export function needGatewayToConvert(input: NeedGatewayInput): boolean {
  return needsGatewayFor(input).needed;
}
