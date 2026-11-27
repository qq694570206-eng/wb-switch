/**
 * 协议端点推导：把「base + chat 路径」换成本协议的真实端点。
 *
 * 为什么单独成模块：
 *   这段逻辑原本是 gateway/server.ts 的私有函数，只在**转发时**用。
 *   但「协议匹配就直连」这条规则要求**写入层**也得知道源的真实端点——
 *   否则一个 responses-only 的源被直连写进 WorkBuddy 时，url 仍然是
 *   `/chat/completions`，请求必然打不通。
 *
 *   两处各写一份的下场是「写入说 A、转发说 B」，且都不报错。
 *   收口到本模块，写入层与转发层共用同一份推导。
 */

import type { WireProtocol } from '../sources/types.js';

/**
 * 由 chat 端点推导某协议的端点，只替换路径尾部，保留 base 路径（如 /v1）。
 *
 *   chat      → <base>/chat/completions
 *   responses → <base>/responses
 *   anthropic → <base>/messages
 *   gemini    → <base>/chat/completions（端点依赖模型名，无法纯 URL 推导）
 */
export function deriveProtocolUrl(chatUrl: string, protocol: WireProtocol): string {
  const base = stripEndpoint(chatUrl);
  switch (protocol) {
    case 'responses':
      return `${base}/responses`;
    case 'anthropic':
      return `${base}/messages`;
    case 'gemini':
      // gemini 端点依赖模型名，无法在纯 URL 推导里确定；
      // 留在 chat 路径上由上游报错，比猜一个错误地址更诚实
      return `${base}/chat/completions`;
    default:
      return `${base}/chat/completions`;
  }
}

/**
 * 剥掉任意协议端点后缀，得到「到端点之前为止」的 base。
 *
 * 必须覆盖全部四种端点：早前只剥 chat 后缀，于是把
 * `…/v1/responses` 转成 chat 会得到 `…/v1/responses/chat/completions`
 * —— 一个必然 404 的地址，而且不报错。
 *
 * 顺序讲究：先剥更长的 `/chat/completions`，再剥 `/completions`，
 * 否则 `/chat.completions` 会被 `/completions` 规则截成 `…/v1/chat`。
 */
function stripEndpoint(url: string): string {
  const u = url.replace(/\/+$/, '');
  if (/\/chat\/completions$/i.test(u)) return u.replace(/\/chat\/completions$/i, '');
  if (/\/completions$/i.test(u)) return u.replace(/\/completions$/i, '');
  if (/\/responses$/i.test(u)) return u.replace(/\/responses$/i, '');
  if (/\/messages$/i.test(u)) return u.replace(/\/messages$/i, '');
  return u;
}

/**
 * 选一个「直连时应该用哪个协议端点」。
 *
 * 调用前提：已经判定**不需要转换**（协议匹配或源未标记）。
 *   - 源声明了协议且含目标协议 → 用目标协议端点（原生匹配）
 *   - 源未标记协议            → 按目标协议端点（与 decide 的「按需直试」一致）
 *
 * 注意这里返回的是「按目标协议说话」，不是「按源最爱的协议」——
 * 既然不需要转换，双方说的就是同一个协议。
 */
export function directEndpointProtocol(targetProtocol: WireProtocol): WireProtocol {
  return targetProtocol;
}

/** 看起来像「某个协议的完整端点」的 url 尾巴 */
const ENDPOINT_TAIL = /\/(chat\/completions|completions|responses|messages)$/i;

/**
 * 把条目里的 url 投影成目标协议的真实端点（直连写入时用）。
 *
 * 与 deriveProtocolUrl 的区别：本函数**只在 url 明确带端点后缀时才改写**。
 *   带后缀  → 换成目标协议端点（旧数据里存着 /responses 的条目，
 *             直连写进 WorkBuddy 后必然是 404，这里顺手修正）
 *   不带后缀 → 原样返回。用户填的可能就是裸 base（他自己知道客户端会拼），
 *             擅自补 /chat/completions 反而可能拼错（例如少一段 /openai）。
 *
 * 幂等：对已经是目标协议端点的 url 调用两次结果相同。
 */
export function projectEndpoint(url: string, protocol: WireProtocol): string {
  const u = String(url ?? '').trim();
  if (!u) return u;
  if (!ENDPOINT_TAIL.test(u)) return u;
  return deriveProtocolUrl(u, protocol);
}
