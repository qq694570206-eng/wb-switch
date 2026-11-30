/**
 * 2xx 不等于「模型回答了」。
 *
 * 真实踩到的坑（v2.7.1）：
 * 某个源的 url 只填了裸域名 `https://api-inference.modelscope.cn`，
 * 网关把 chat 请求 POST 到了站点根路径，对方回 **200**：
 *
 *   {"message":"Welcome to the ModelScope API-Inference! Please refer to ..."}
 *
 * 网关当时只判状态码，于是把它记成 `outcome=ok` 原样转发。客户端拿到的
 * 是一个没有 `choices` 的 JSON，表现为「Model returned no valid response」，
 * 界面上则标成「用户已取消」——用户根本没点取消，请求也没超时，
 * 纯粹是这段欢迎语被当成了回答。
 *
 * 所以这里只做一件事：**看首包到底像不像一个模型响应**。不像就交给主循环
 * 换下一个后端，而不是把垃圾交给客户端。
 *
 * 判断刻意保守：只拒绝「明确不像」的（error 载荷、站点横幅、首个事件就是
 * [DONE]）。认不出来的形状一律放行 —— 未知厂商的自定义字段不该被误杀。
 */

export type ShapeVerdict = { ok: true } | { ok: false; why: string };

/**
 * 「这是一个模型响应」的字段证据。
 *
 * 覆盖四种协议的首包：chat（choices）、responses（object/type/output）、
 * anthropic（type/content/delta）、gemini（candidates）。
 */
const COMPLETION_MARKERS = [
  'choices',
  'candidates',
  'object',
  'type',
  'content',
  'output',
  'delta',
  'role',
  'usage',
  'tool_calls',
  'finish_reason',
];

/** 这些字段出现，说明对方是「回了一句话」，不是「回了一个回答」 */
const BANNER_KEYS = ['message', 'detail', 'msg', 'info'];

function clip(s: string, n = 120): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
}

function keysOf(o: Record<string, unknown>): string {
  const ks = Object.keys(o);
  return ks.length ? ks.slice(0, 6).join(',') : '（空对象）';
}

/** 判断一个 JSON 载荷是不是模型响应 */
export function judgeJsonPayload(payload: unknown): ShapeVerdict {
  if (payload === null || typeof payload !== 'object') return { ok: true };
  if (Array.isArray(payload)) return { ok: true };
  const obj = payload as Record<string, unknown>;

  // 200 里带 error：上游用 2xx 表达失败（部分中转站这么做），照样要换后端
  const err = obj.error ?? obj.errors;
  if (err !== undefined && err !== null) {
    let msg = '';
    if (typeof err === 'string') msg = err;
    else if (typeof err === 'object') {
      const m = (err as Record<string, unknown>).message ?? (err as Record<string, unknown>).msg;
      if (typeof m === 'string') msg = m;
    }
    return { ok: false, why: `2xx 里带 error：${clip(msg) || keysOf(obj)}` };
  }

  if (COMPLETION_MARKERS.some(k => k in obj)) return { ok: true };

  // 只剩 message/detail 之类：典型的「站点横幅」「服务说明」
  for (const k of BANNER_KEYS) {
    const v = obj[k];
    if (typeof v === 'string' && !('object' in obj)) return { ok: false, why: `非模型响应：${clip(v)}` };
  }
  return { ok: false, why: `非模型响应（字段 ${keysOf(obj)}）` };
}

/** 整包响应（application/json）的体检 */
export function judgeJsonBody(raw: string): ShapeVerdict {
  const t = raw.trim();
  if (!t) return { ok: false, why: '空响应体' };
  try {
    return judgeJsonPayload(JSON.parse(t));
  } catch {
    return { ok: true }; // 非 JSON：可能是厂商自定义，不在这里判死刑
  }
}

/**
 * SSE 首事件体检。
 *
 * 返回 `state='wait'` 表示「还没攒够一个完整事件」，调用方继续缓冲；
 * 一旦拿到第一个 `data:` 就能定案 —— 这一步必须在往客户端写第一个字节之前做，
 * 否则横幅已经被当成回答发出去了，再换后端也收不回来。
 */
export function judgeSseBuffer(
  text: string,
  maxBytes = 8192,
): { state: 'wait' | 'ok' | 'bad'; why?: string } {
  const end = text.search(/\r?\n\r?\n/);
  if (end < 0) {
    // 攒到上限还没有事件边界：认不出来，放行（不因为我们的保守让请求卡住）
    return text.length >= maxBytes ? { state: 'ok' } : { state: 'wait' };
  }
  const block = text.slice(0, end);
  const dataLines: string[] = [];
  for (const line of block.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith(':')) continue;
    if (t.startsWith('data:')) dataLines.push(t.slice(5).trim());
  }
  // 只有 event:/id: 没有 data:（心跳块）→ 继续等下一个事件
  if (dataLines.length === 0) {
    return text.length >= maxBytes ? { state: 'ok' } : { state: 'wait' };
  }
  const payload = dataLines.join('\n');
  if (payload === '[DONE]') {
    return { state: 'bad', why: '首个事件就是 [DONE]，没有任何内容' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return { state: 'ok' }; // 非 JSON 的 data（自定义协议）不判
  }
  const v = judgeJsonPayload(parsed);
  return v.ok ? { state: 'ok' } : { state: 'bad', why: v.why };
}

/**
 * 整段响应体（可能是一次性完整读取的 JSON，也可能是已经读完的 SSE 文本）。
 * 转换类分支拿到的就是这种「全部内容」，写客户端之前统一过一遍。
 */
export function judgeResponseText(raw: string): ShapeVerdict {
  const t = raw.trim();
  if (!t) return { ok: false, why: '空响应体' };
  if (t.startsWith('{') || t.startsWith('[')) return judgeJsonBody(t);
  if (t.includes('data:')) {
    const s = judgeSseBuffer(t);
    return s.state === 'bad' ? { ok: false, why: s.why ?? '首事件不是模型响应' } : { ok: true };
  }
  return { ok: true };
}

/** 日志/错误信息里用的短标签 */
export function shapeLabel(raw: string, limit = 40): string {
  return clip(raw, limit);
}
