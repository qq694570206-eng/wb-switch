/**
 * 转换器注册表（Protocol Translator Registry）。
 *
 * 这是「转换编排」的数据源：网关不再按协议写 if/else，而是查这张表。
 * 加一个新协议的支持 = 往表里加一条，不改编排代码。
 *
 * 表里每条描述：
 *   - 请求怎么转（convertRequest）
 *   - 响应怎么转（convertResponse — 非流式）
 *   - 流式增量怎么转（createStreamer）
 *   - 需要哪些额外请求头（headers）
 *
 * 为什么用注册表而不是 if/else：
 *   现状 server.ts 里 responses 和 anthropic 各有一套几乎相同的
 *   「准备转换体 → 判透传/转换 → 响应侧转回」逻辑。加第三个协议
 *   （gemini）就要再抄一遍，且多跳转换（A→B→C）无法表达。
 *   收敛成表之后：
 *     · 单跳 = 查一条规则
 *     · 多跳 = 串起多条（见 plan.ts）
 *     · 缺转换器 = 表里没有，判 blocked（诚实失败）
 */

import type { WireProtocol } from '../sources/types.js';

/** 请求转换结果 */
export interface ConvertedRequest {
  payload: Record<string, unknown>;
  /** 是否需要流式 */
  stream: boolean;
  /** 该协议特有的请求头（如 anthropic-version） */
  headers?: Record<string, string>;
}

/** 流式转换器：把上游一种协议的 SSE 增量转成客户端协议的 SSE 文本 */
export interface StreamTranslator {
  /**
   * 处理一个上游 SSE 事件。
   * @param event 已解析的上游事件对象
   * @param model 要写进响应的模型名（通常是 alias）
   * @returns 要发给客户端的 SSE 文本（已含 event:/data: 行，可为空串）
   */
  push(event: Record<string, unknown>, model: string): string;
  /** 流结束时的收尾文本（如 anthropic 的 message_stop） */
  finish(model: string): string;
  /** 上游无视 stream 直接回整包 JSON 时的兜底：把整包转成完整 SSE 文本 */
  fromWholeResponse(body: Record<string, unknown>, model: string): string;
}

/** 一条转换器注册项 */
export interface Translator {
  from: WireProtocol;
  to: WireProtocol;
  /** 请求转换 */
  convertRequest(body: Record<string, unknown>, model: string): ConvertedRequest;
  /** 响应转换（非流式，整包） */
  convertResponse(body: Record<string, unknown>, model: string): Record<string, unknown>;
  /** 创建流式转换器 */
  createStreamer(): StreamTranslator;
  /** 说明（界面/日志用） */
  note?: string;
}

/**
 * 注册表本体。
 *
 * 刻意用可变数组 + 注册函数（而不是一次性常量）：
 * 转换器实现内部可能想复用已有函数，模块加载顺序很重要。
 */
const REGISTRY: Translator[] = [];

/** 注册一个转换器（同 from→to 覆盖旧的） */
export function registerTranslator(t: Translator): void {
  const i = REGISTRY.findIndex((x) => x.from === t.from && x.to === t.to);
  if (i >= 0) REGISTRY[i] = t;
  else REGISTRY.push(t);
}

/** 查一条转换器；没有返回 null */
export function getTranslator(from: WireProtocol, to: WireProtocol): Translator | null {
  if (from === to) return null; // 同协议无需转换
  return REGISTRY.find((t) => t.from === from && t.to === to) ?? null;
}

/** 是否已实现某条转换 */
export function hasTranslator(from: WireProtocol, to: WireProtocol): boolean {
  if (from === to) return true;
  return REGISTRY.some((t) => t.from === from && t.to === to);
}

/** 列出全部已实现的转换（界面展示 / 测试断言用） */
export function listTranslators(): { from: WireProtocol; to: WireProtocol; note?: string }[] {
  return REGISTRY.map((t) => ({ from: t.from, to: t.to, ...(t.note ? { note: t.note } : {}) }));
}
