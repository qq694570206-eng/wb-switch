/**
 * 响应侧多跳转换（协议链回程）。
 *
 * 背景：请求侧的多跳由 `translate/plan.ts` 规划、`server.convertRequestOnce` 逐跳执行，
 * 每一跳 `getTranslator(hops[i], hops[i+1]).convertRequest` 把「客户端侧协议」变成
 * 「更靠上游的协议」。响应侧必须把这条路**倒着走回来**：上游协议 → 中间协议 → 客户端协议。
 *
 * 为什么不能只查一跳：`decide()` 完全可能规划出 responses → chat → anthropic
 * 这种 2 跳路径（responses 与 anthropic 之间没有直连转换器）。
 * 只处理「客户端协议 ↔ 上游协议」一条边的话，这种路径会在响应侧报
 * 「缺少 anthropic→responses 的转换器」，请求明明已经成功了却回不出正确格式。
 *
 * 方向约定（与 registry 一致）：`getTranslator(a, b)` 的 `convertRequest` 走 a→b，
 * `convertResponse` 走 b→a。所以倒序取 `(hops[i], hops[i+1])` 就是
 * 「把 hops[i+1] 的响应还原成 hops[i]」。
 */

import { getTranslator } from '../translate/registry.js';
import type { WireProtocol } from '../sources/types.js';

/** 从上游 SSE 文本里取出事件对象（跳过 [DONE] 与非 data 行） */
function parseSseEvents(text: string): { events: Record<string, unknown>[]; sawSse: boolean } {
  const events: Record<string, unknown>[] = [];
  let sawSse = false;
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!t.startsWith('data:')) continue;
    sawSse = true;
    const payload = t.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    try {
      events.push(JSON.parse(payload) as Record<string, unknown>);
    } catch {
      /* 跳过坏 chunk：宁可少一个增量，也不要整条流失败 */
    }
  }
  return { events, sawSse };
}

/**
 * 整包响应沿协议链倒序转换。
 *
 * @param body 上游返回的整包响应（hops 末端的协议形状）
 * @param hops 请求侧规划的协议链，`hops[0]` = 客户端协议，末尾 = 上游协议
 * @returns 客户端协议的响应；链上缺转换器时返回 null（调用方负责明确报错）
 */
export function convertResponseChain(
  body: Record<string, unknown>,
  hops: WireProtocol[],
  model: string,
): Record<string, unknown> | null {
  let cur = body;
  for (let i = hops.length - 2; i >= 0; i--) {
    const t = getTranslator(hops[i]!, hops[i + 1]!);
    if (!t) return null;
    cur = t.convertResponse(cur, model);
  }
  return cur;
}

/**
 * 流式响应沿协议链倒序转换，返回可写给客户端的 SSE 文本。
 *
 * 做法：每一跳各建一个 streamer，把上游事件喂进「最后一跳」的 streamer 得到中间协议
 * 的 SSE 文本，再解析成事件喂给前一跳，直到最外层；最外层的文本就是客户端要的格式。
 *
 * `raw` 里没有 SSE 事件时（上游无视 stream 直接回整包 JSON），用 `fromWholeResponse`
 * 让最内层 streamer 把整包展开成一串事件。
 *
 * @returns 客户端协议的 SSE 文本；链上缺转换器时返回 null
 */
export function streamResponseChain(raw: string, hops: WireProtocol[], model: string): string | null {
  const stages: ReturnType<typeof getTranslator>[] = [];
  for (let i = hops.length - 2; i >= 0; i--) {
    const t = getTranslator(hops[i]!, hops[i + 1]!);
    if (!t) return null;
    stages.push(t);
  }
  if (!stages.length) return null;

  const parsed = parseSseEvents(raw);
  let events: Record<string, unknown>[] = parsed.events;
  let finalText = '';

  for (let i = 0; i < stages.length; i++) {
    const st = stages[i]!.createStreamer();
    let text = '';
    if (i === 0 && !parsed.sawSse) {
      // 最内层且上游没给 SSE：整包展开（解析失败就当作空流，随后 finish 兜底）
      try {
        text += st.fromWholeResponse(JSON.parse(raw) as Record<string, unknown>, model);
      } catch {
        /* 非 JSON：保持空 */
      }
    } else {
      for (const ev of events) text += st.push(ev, model);
    }
    text += st.finish(model);
    if (i === stages.length - 1) {
      finalText = text;
    } else {
      // 中间结果仍是 SSE：解析成事件喂给下一跳
      events = parseSseEvents(text).events;
    }
  }
  return finalText;
}
