/**
 * 协议探测：对同一个模型，逐个协议各打一次最小请求，看上游到底吃哪个。
 *
 * 为什么需要它：
 *   「模型协议」这套机制依赖**人标得对**。标错的后果是沉默的 ——
 *   网关按声明把请求转到错端点，拿 404，然后报一个和「协议」看起来无关的错。
 *   在给模型标协议之前，先花三个极小请求问上游「你会说什么」，比事后猜快得多。
 *
 * 判定原则（刻意保守）：
 *   只有 2xx 才算「支持」。400/500 一律不下结论 —— 模型名写错、额度不足、
 *   参数不合规都会回 400，把它们当成「不支持该协议」会让人把本来能用的模型
 *   标成不可用，比不探测更糟。
 */

import { deriveProtocolUrl } from '../gateway/endpoint.js';
import type { WireProtocol } from './types.js';

/** 每个协议的探测超时（ms）。三个串行最多 30s，够慢上游出首字节 */
const PROBE_TIMEOUT_MS = 10_000;

export type ProbeVerdict =
  /** 2xx：确认支持 */
  | 'supported'
  /** 404/405：该端点不存在 */
  | 'absent'
  /** 401/403：鉴权问题，与协议无关，无法判断 */
  | 'blocked-auth'
  /** 429：被限流，无法判断 */
  | 'rate-limited'
  /** 其它错误：端点存在但没法下结论（模型名、参数、额度都可能） */
  | 'inconclusive';

export interface ProbeResult {
  protocol: WireProtocol;
  url: string;
  verdict: ProbeVerdict;
  status: number;
  ms: number;
  /** 上游返回的前 200 字，便于用户自己判断 */
  detail?: string;
}

export interface ProbeReport {
  model: string;
  results: ProbeResult[];
  /** 只含确认支持的协议（可直接用来写声明） */
  supported: WireProtocol[];
}

/** 每个协议的最小请求体。体积压到最小：这是要花额度的请求 */
function bodyFor(protocol: WireProtocol, model: string): Record<string, unknown> | null {
  switch (protocol) {
    case 'chat':
      return { model, messages: [{ role: 'user', content: 'hi' }], max_tokens: 1, stream: false };
    case 'responses':
      // max_output_tokens 有下限（部分实现要求 >=16），给 16 而不是 1
      return { model, input: 'hi', max_output_tokens: 16, stream: false };
    case 'anthropic':
      return { model, max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] };
    default:
      // gemini 的端点由模型名决定，无法从 base url 推导 —— 探测它只会打到错地址
      return null;
  }
}

function headersFor(protocol: WireProtocol, apiKey: string): Record<string, string> {
  const h: Record<string, string> = { 'content-type': 'application/json' };
  if (!apiKey) return h;
  // anthropic 用 x-api-key；同时带 Bearer 对多数中转无害，兼容「假装是 anthropic」的门面
  if (protocol === 'anthropic') {
    h['x-api-key'] = apiKey;
    h['anthropic-version'] = '2023-06-01';
    h['authorization'] = `Bearer ${apiKey}`;
  } else {
    h['authorization'] = `Bearer ${apiKey}`;
  }
  return h;
}

function verdictOf(status: number): ProbeVerdict {
  if (status >= 200 && status < 300) return 'supported';
  if (status === 404 || status === 405) return 'absent';
  if (status === 401 || status === 403) return 'blocked-auth';
  if (status === 429) return 'rate-limited';
  return 'inconclusive';
}

async function probeOne(
  protocol: WireProtocol,
  chatUrl: string,
  apiKey: string,
  model: string,
): Promise<ProbeResult | null> {
  const payload = bodyFor(protocol, model);
  if (!payload) return null;
  const url = deriveProtocolUrl(chatUrl, protocol);
  const started = Date.now();
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), PROBE_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: headersFor(protocol, apiKey),
      body: JSON.stringify(payload),
      signal: ac.signal,
    });
    const text = await res.text().catch(() => '');
    return {
      protocol,
      url,
      verdict: verdictOf(res.status),
      status: res.status,
      ms: Date.now() - started,
      ...(text ? { detail: text.slice(0, 200) } : {}),
    };
  } catch (err) {
    return {
      protocol,
      url,
      // 连不上 / 超时：地址本身有问题，不是「不支持这个协议」
      verdict: 'inconclusive',
      status: 0,
      ms: Date.now() - started,
      detail: (err as Error).name === 'AbortError' ? `超时（${PROBE_TIMEOUT_MS}ms）` : (err as Error).message,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 探测一个模型支持哪些协议。
 *
 * 串行而不是并发：并发三个请求容易被上游按「短时突发」限流，
 * 结果是一堆 429，反而判不出来。串行慢一点但结论可信。
 */
export async function probeModelProtocols(opts: {
  chatUrl: string;
  apiKey: string;
  model: string;
  /** 要探测的协议；默认 chat / responses / anthropic（gemini 无法推导端点） */
  protocols?: WireProtocol[];
}): Promise<ProbeReport> {
  const list = opts.protocols ?? (['chat', 'responses', 'anthropic'] as WireProtocol[]);
  const results: ProbeResult[] = [];
  for (const p of list) {
    const r = await probeOne(p, opts.chatUrl, opts.apiKey, opts.model);
    if (r) results.push(r);
  }
  return {
    model: opts.model,
    results,
    supported: results.filter((r) => r.verdict === 'supported').map((r) => r.protocol),
  };
}

/** 给界面用的一句话结论 */
export function describeProbe(report: ProbeReport): string {
  if (!report.supported.length) {
    const reasons = report.results
      .filter((r) => r.verdict !== 'absent')
      .map((r) => `${r.protocol}：${r.status || r.detail || '无响应'}`);
    return reasons.length
      ? `没有探测到可用协议（${reasons.join('；')}）`
      : '三个端点都不存在，检查地址是否少了 /v1';
  }
  return `确认支持：${report.supported.join(' / ')}`;
}
