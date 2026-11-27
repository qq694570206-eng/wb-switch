/**
 * 协议嗅探（sniff）——判定一个接入源到底会说什么协议。
 *
 * 复用 gateway/probe.ts 的 fetchRaw，不另写 HTTP 层。
 *
 * 嗅探阶梯（成本递增，命中即停）：
 *   0. 静态指纹  已知 host 直接给初值，不打请求
 *   1. GET /models      通 = 地址与鉴权正确（同时排除一堆拼错地址的情况）
 *   2. POST /responses  哑探 max_tokens=1
 *   3. POST /messages   哑探（anthropic 形状）
 *   4. POST /chat/completions 哑探（兜底必测）
 *
 * 「支持」的判定不能只看 200——很多网关对未知字段报 400，那也说明端点存在
 * 且能吃这个形状。真正的「不支持」信号是 404 / 405 / 显式 unknown endpoint。
 *
 * 成本控制：每次哑探 max_tokens=1，最坏 3 次调用 ≈ 几分钱；只在手动触发
 * 或首次添加源时跑，绝不在请求路径里跑。
 */

import { fetchRaw } from '../gateway/probe.js';
import { effectiveProtocols, normalizeBaseUrl, readSources, writeSources } from './store.js';
import type { ProtocolMark, Source, WireProtocol } from './types.js';

const SNIFF_TIMEOUT_MS = 15_000;

/** 单次哑探的结论 */
export interface ProbeOutcome {
  protocol: WireProtocol;
  /** supported = 端点存在且能吃这个形状；unsupported = 明确没有；unknown = 无法判断 */
  verdict: 'supported' | 'unsupported' | 'unknown';
  /** HTTP 状态码（0 = 网络不通） */
  status: number;
  /** 给人看的说明 */
  detail: string;
}

/** 一个源的完整嗅探结果 */
export interface SniffResult {
  sourceId: string;
  baseUrl: string;
  /** 地址+鉴权是否通 */
  reachable: boolean;
  /** /models 返回的模型数（拿得到才有） */
  modelCount?: number;
  /** 各协议的哑探结论 */
  probes: ProbeOutcome[];
  /** 最终判定的支持协议（有序 = 偏好序） */
  supported: WireProtocol[];
  /** 结论来源 */
  at: string;
}

/** 已知 host 的协议能力指纹（L0，零成本） */
const KNOWN_HOSTS: { match: RegExp; protocols: WireProtocol[]; note: string }[] = [
  { match: /(^|\.)api\.openai\.com$/i, protocols: ['responses', 'chat'], note: 'OpenAI 官方双支持' },
  { match: /(^|\.)api\.anthropic\.com$/i, protocols: ['anthropic'], note: 'Anthropic 官方仅 messages' },
  { match: /(^|\.)generativelanguage\.googleapis\.com$/i, protocols: ['gemini', 'chat'], note: 'Gemini 官方' },
  { match: /(^|\.)openrouter\.ai$/i, protocols: ['chat', 'anthropic'], note: 'OpenRouter 支持 chat 与 anthropic' },
  { match: /(^|\.)api\.deepseek\.com$/i, protocols: ['chat'], note: 'DeepSeek 官方 chat' },
  { match: /(^|\.)api\.moonshot\.cn$/i, protocols: ['chat'], note: 'Moonshot 官方 chat' },
  { match: /(^|\.)dashscope\.aliyuncs\.com$/i, protocols: ['chat'], note: '阿里云百炼 chat 兼容' },
];

/**
 * 嗅探一个源。
 *
 * @param source  源实体（已 materialize，含 apiKey）
 * @param opts.fingerprintOnly  只跑 L0 指纹，不打任何请求
 * @param opts.protocols        只测这些协议（默认四个全测）
 */
export async function sniffSource(
  source: Pick<Source, 'id' | 'baseUrl'> & { apiKey?: string },
  opts: { fingerprintOnly?: boolean; protocols?: WireProtocol[] } = {},
): Promise<SniffResult> {
  const baseUrl = normalizeBaseUrl(source.baseUrl);
  const apiKey = source.apiKey ?? '';
  const at = new Date().toISOString();
  const probes: ProbeOutcome[] = [];

  // ── L0 指纹 ──
  let host = '';
  try {
    host = new URL(baseUrl).host;
  } catch {
    /* 非标准 url 跳过指纹 */
  }
  const known = KNOWN_HOSTS.find((k) => k.match.test(host));
  if (known) {
    for (const p of known.protocols) {
      probes.push({ protocol: p, verdict: 'supported', status: 0, detail: `指纹：${known.note}` });
    }
  }

  if (opts.fingerprintOnly) {
    return {
      sourceId: source.id,
      baseUrl,
      reachable: true,
      probes,
      supported: known?.protocols ?? [],
      at,
    };
  }

  // ── L1 连通性（/models）──
  let reachable = false;
  let modelCount: number | undefined;
  if (/^https?:\/\//i.test(baseUrl)) {
    try {
      const res = await fetchRaw(`${baseUrl}/models`, apiKey, SNIFF_TIMEOUT_MS);
      if (res.status === 200) {
        reachable = true;
        try {
          const data = JSON.parse(res.body) as { data?: unknown[] };
          if (Array.isArray(data.data)) modelCount = data.data.length;
        } catch {
          /* 列表解析失败不影响连通判定 */
        }
      } else if (res.status === 401 || res.status === 403) {
        // 地址对、Key 错：仍然算「不可用」，但这是明确信号，不是网络问题
        probes.push({
          protocol: 'chat',
          verdict: 'unknown',
          status: res.status,
          detail: `鉴权失败（${res.status}）：Key 可能无效`,
        });
        return { sourceId: source.id, baseUrl, reachable: false, probes, supported: known?.protocols ?? [], at };
      } else if (res.status === 404) {
        // 没有 /models 不一定是错：有些网关只实现 completions 端点
        reachable = true;
      }
    } catch (err) {
      probes.push({
        protocol: 'chat',
        verdict: 'unknown',
        status: 0,
        detail: `不可达：${(err as Error).message}`,
      });
      return { sourceId: source.id, baseUrl, reachable: false, probes, supported: known?.protocols ?? [], at };
    }
  }

  // ── L2/L3/L4 协议哑探 ──
  // 未指定协议时：已有指纹的只补测「指纹没覆盖」的；完全未知则四个都测
  const toTest =
    opts.protocols ??
    (known
      ? VALID_PROTOCOLS.filter((p) => !known.protocols.includes(p))
      : VALID_PROTOCOLS);

  for (const p of toTest) {
    // 已有结论的不重复打
    if (probes.some((x) => x.protocol === p)) continue;
    const outcome = await probeProtocol(baseUrl, apiKey, p);
    probes.push(outcome);
  }

  const supported = resolveSupported(probes);
  return { sourceId: source.id, baseUrl, reachable, ...(modelCount !== undefined ? { modelCount } : {}), probes, supported, at };
}

const VALID_PROTOCOLS: WireProtocol[] = ['chat', 'responses', 'anthropic', 'gemini'];

/** 各协议的哑探请求（形状 + 端点） */
function probeRequest(baseUrl: string, protocol: WireProtocol): { url: string; body: string } {
  switch (protocol) {
    case 'chat':
      return {
        url: `${baseUrl}/chat/completions`,
        body: JSON.stringify({ model: 'probe', messages: [{ role: 'user', content: 'ping' }], max_tokens: 1, stream: false }),
      };
    case 'responses':
      return {
        url: `${baseUrl}/responses`,
        body: JSON.stringify({ model: 'probe', input: 'ping', max_output_tokens: 1, stream: false }),
      };
    case 'anthropic':
      return {
        url: `${baseUrl}/messages`,
        body: JSON.stringify({ model: 'probe', max_tokens: 1, messages: [{ role: 'user', content: 'ping' }] }),
      };
    case 'gemini':
      return {
        url: `${baseUrl}/models/probe:generateContent`,
        body: JSON.stringify({ contents: [{ parts: [{ text: 'ping' }] }], generationConfig: { maxOutputTokens: 1 } }),
      };
  }
}

/**
 * 单协议哑探。
 *
 * 判定规则（关键）：
 *   200 / 400(模型不存在或参数问题) → 端点存在且能吃这个形状 → supported
 *   404 / 405                        → 端点不存在 → unsupported
 *   401 / 403                        → 鉴权问题，与协议无关 → unknown
 *   429 / 5xx                        → 上游忙，无法判断 → unknown
 *   网络错误                          → unknown
 */
async function probeProtocol(baseUrl: string, apiKey: string, protocol: WireProtocol): Promise<ProbeOutcome> {
  const { url, body } = probeRequest(baseUrl, protocol);
  try {
    const res = await fetchRaw(url, apiKey, SNIFF_TIMEOUT_MS, { method: 'POST', body });
    const s = res.status;
    if (s === 200) {
      // 200 只说明「端点接受了请求」。gemini/chat 这类可能被网关兜底路由
      // （任意路径都回 200），需要用响应形状二次确认，否则会误判成支持。
      const shapeOk = looksLikeProtocolResponse(res.body, protocol);
      return {
        protocol,
        verdict: shapeOk ? 'supported' : 'unknown',
        status: s,
        detail: shapeOk ? '端点存在且返回 200' : '200 但响应形状不符（可能是兜底路由）',
      };
    }
    if (s === 404 || s === 405) {
      return { protocol, verdict: 'unsupported', status: s, detail: `端点不存在（${s}）` };
    }
    if (s === 401 || s === 403) {
      return { protocol, verdict: 'unknown', status: s, detail: `鉴权失败（${s}），无法判断协议` };
    }
    if (s >= 400 && s < 500) {
      // 400/422 等：端点存在，只是不认 probe 这个模型或参数 → 说明形状可被接受
      const bodyLow = res.body.toLowerCase();
      if (/unknown.*(endpoint|route|url)|no such (route|endpoint)|not supported/i.test(bodyLow)) {
        return { protocol, verdict: 'unsupported', status: s, detail: `上游明确表示不支持该端点（${s}）` };
      }
      return { protocol, verdict: 'supported', status: s, detail: `端点存在（${s}，参数/模型被拒但形状被接受）` };
    }
    if (s === 429) return { protocol, verdict: 'unknown', status: s, detail: '限流中，无法判断' };
    return { protocol, verdict: 'unknown', status: s, detail: `HTTP ${s}` };
  } catch (err) {
    return { protocol, verdict: 'unknown', status: 0, detail: `请求失败：${(err as Error).message}` };
  }
}

/**
 * 200 响应的形状是否像该协议的「正常返回或正常报错」。
 *
 * 目的：挡住「任意路径都回 200」的兜底网关，避免误判。
 * 判定宽松——只要求响应里有该协议的特征字段，或者是个明确的错误对象。
 */
function looksLikeProtocolResponse(body: string, protocol: WireProtocol): boolean {
  const t = body.trim();
  if (!t) return false;
  let j: unknown;
  try {
    j = JSON.parse(t);
  } catch {
    // 非 JSON（如 HTML 落地页、纯文本 404 页）→ 不可信
    return false;
  }
  if (!j || typeof j !== 'object') return false;
  const o = j as Record<string, unknown>;
  // 明确的错误对象：说明端点存在且做了解析（模型名 probe 不存在是正常现象）
  if (o.error) return true;
  switch (protocol) {
    case 'chat':
      return Array.isArray(o.choices) || typeof o.object === 'string';
    case 'responses':
      return Array.isArray(o.output) || typeof o.object === 'string';
    case 'anthropic':
      return Array.isArray(o.content) || typeof o.type === 'string';
    case 'gemini':
      return Array.isArray(o.candidates) || 'promptFeedback' in o;
  }
}

/** 从哑探结论汇总「支持协议」，保持 chat 在前（最通用的优先列） */
function resolveSupported(probes: ProbeOutcome[]): WireProtocol[] {
  const ok = new Set(probes.filter((p) => p.verdict === 'supported').map((p) => p.protocol));
  const order: WireProtocol[] = ['chat', 'responses', 'anthropic', 'gemini'];
  return order.filter((p) => ok.has(p));
}

// ─────────────────────── 落盘：把结论写回源 ───────────────────────

/**
 * 嗅探并持久化协议标记。
 *
 * 只对实名源落盘；匿名源（旧数据推导的）无处可写，只返回结果供展示。
 * 标记写入策略：
 *   - 嗅探结论覆盖旧的 sniffed 标记
 *   - declared / observed（更可信）的标记保留不动
 *   - 用户 preferredProtocol 存在时照写不误（effectiveProtocols 会让它优先）
 */
export async function sniffAndPersist(
  source: Pick<Source, 'id' | 'baseUrl'> & { apiKey?: string; derived?: boolean },
  opts: { fingerprintOnly?: boolean; protocols?: WireProtocol[] } = {},
): Promise<SniffResult> {
  const result = await sniffSource(source, opts);

  if (source.derived) return result; // 匿名源不落盘

  const data = readSources();
  const idx = data.sources.findIndex((s) => s.id === source.id);
  if (idx < 0) return result;

  const prev = data.sources[idx]!;
  const kept = (prev.protocolSupport ?? []).filter((m) => m.source !== 'sniffed');
  const at = result.at;
  const fresh: ProtocolMark[] = result.supported.map((p) => ({ protocol: p, source: 'sniffed', at }));

  // 顺序：保留的强标记（declared/observed）在前，新的嗅探标记在后
  const merged: ProtocolMark[] = [...kept];
  for (const m of fresh) {
    if (!merged.some((x) => x.protocol === m.protocol)) merged.push(m);
  }

  data.sources[idx] = { ...prev, protocolSupport: merged, sniffedAt: at };
  writeSources(data);
  return result;
}

/**
 * 读源的有效协议（带「是否需重新确认」提示）。
 *
 * stale 的语义要分清：只有 sniffed 结论会过期（7 天）。
 * declared（用户手标）与 observed（真实转发成功过）不会过期——
 * 把它们算成 stale 会让界面一直挂着「协议待确认」，属于误报。
 */
export function protocolStatus(source: Source): {
  protocols: WireProtocol[];
  sniffedAt?: string;
  stale: boolean;
} {
  const protocols = effectiveProtocols(source);
  const sniffedAt = source.sniffedAt;

  // 有恒久可信的标记 → 永不过期
  const marks = Array.isArray(source.protocolSupport) ? source.protocolSupport : [];
  const hasDurable = marks.some((m) => m.source === 'declared' || m.source === 'observed');
  if (source.preferredProtocol || hasDurable) {
    return { protocols, ...(sniffedAt ? { sniffedAt } : {}), stale: false };
  }

  // 只有嗅探结论（或什么都没有）→ 按 7 天判过期
  const stale = sniffedAt ? Date.now() - Date.parse(sniffedAt) > 7 * 24 * 60 * 60 * 1000 : true;
  return { protocols, ...(sniffedAt ? { sniffedAt } : {}), stale };
}
