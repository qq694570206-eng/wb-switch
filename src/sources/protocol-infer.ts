/**
 * 从 url 读协议：**只认明确证据，不猜**。
 *
 * 为什么单独成模块：
 *   两处需要同一套证据规则，而它们互相不能 import（会成环）——
 *     · `sources/protocol-fill`：把证据写进模型级 `wireProtocol`
 *     · `targets/routing`：写入时用它判断「要不要转换」（不写盘）
 *   判定必须同源，否则会出现「补全工具认为已知、写入层认为未知」的自相矛盾。
 *
 * 判据只有「端点路径」和「协议专用域名」，两者都是强信号：
 *   · `/chat/completions`、`/completions` —— OpenAI 兼容的 chat 端点
 *   · `/responses`                        —— OpenAI responses 端点
 *   · `/messages`、api.anthropic.com      —— Anthropic 原生
 *   · `:generateContent`、generativelanguage.googleapis.com —— Gemini 原生
 *
 * `https://x.com/v1` 这类 base 地址返回 null：客户端到底往后面拼哪个端点，
 * 只有它自己知道，猜错就是把一个错误结论焊进用户配置。
 */

import type { WireProtocol } from './types.js';

/** 推断结果 */
export interface ProtocolGuess {
  protocol: WireProtocol;
  /** 推断依据（给人看，写进报告、日志、告警） */
  basis: string;
}

export function inferProtocolFromUrl(url: string): ProtocolGuess | null {
  const raw = typeof url === 'string' ? url.trim() : '';
  if (!raw) return null;

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    // 不是合法 URL（可能是相对路径或写错的地址）：不做任何推断
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  const pathname = parsed.pathname.replace(/\/+$/, '').toLowerCase();

  if (pathname.endsWith('/chat/completions')) return { protocol: 'chat', basis: '路径以 /chat/completions 结尾' };
  if (pathname.endsWith('/responses')) return { protocol: 'responses', basis: '路径以 /responses 结尾' };
  if (pathname.endsWith('/messages')) return { protocol: 'anthropic', basis: '路径以 /messages 结尾' };
  if (pathname.includes(':generatecontent')) {
    return { protocol: 'gemini', basis: '路径含 :generateContent' };
  }

  // 裸 base 地址：只有域名能作为证据时才推断
  if (host === 'api.anthropic.com') return { protocol: 'anthropic', basis: '域名 api.anthropic.com 只提供 Anthropic 原生协议' };
  if (host === 'generativelanguage.googleapis.com') {
    return { protocol: 'gemini', basis: '域名 generativelanguage.googleapis.com 只提供 Gemini 原生协议' };
  }
  // `/completions` 放在最后：它是 chat 的旧式写法，容易被 `/chat/completions` 前缀匹配走
  if (pathname.endsWith('/completions')) return { protocol: 'chat', basis: '路径以 /completions 结尾' };

  return null;
}
