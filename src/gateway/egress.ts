/**
 * 上游协议档案（egress registry）——协议原生优先的判定依据。
 *
 * 设计原则（见 docs/多工具适配统一实现方案.md §3）：
 *   **协议选择 = min(客户端所需协议, 上游原生支持协议)，转换仅在两者不相交时发生。**
 *
 * 历史行为：网关对所有 Codex 流量无条件做 responses→chat 转换。即使上游是
 * OpenAI 官方（原生支持 /v1/responses），也被降级成 chat——多了一次无谓的
 * 有损转换。本模块让网关能知道「这个上游自己会说什么协议」，从而透传优先。
 *
 * 判定阶梯（L1→L4，L0 兜底）：
 *   L1 显式配置   model.wireProtocol = 'chat' | 'responses' | 'anthropic' | 'gemini'
 *   L2 静态指纹   按 host 识别的已知供应商能力（known_apis）
 *   L3 被动观测   历史真实转发的成功/失败记录（observed，比 probe 可信）
 *   L4 主动嗅探   仅在 auto 且档案为空时发生一次（本模块只提供读写，嗅探见 gateway/probe.ts）
 *   L0 兜底       全未知 → 按现有行为（chat），由失败回退纠正
 *
 * 档案按 **host** 维度存（同一 host 的多个源共用一份能力判断），
 * 落盘 ~/.wb-switch/gateway/egress-registry.json，与 routes.json 同样热加载。
 */

import fs from 'node:fs';
import path from 'node:path';
import { gatewayDataDir } from '../paths.js';

/** 网关能说 / 能转的协议 */
export type WireProtocol = 'chat' | 'responses' | 'anthropic' | 'gemini';

/** 源上的声明值：auto = 交给档案判定 */
export type WireProtocolSetting = WireProtocol | 'auto';

/** 档案条目的来源（用于优先级与冲突解决） */
export type RegistrySource = 'config' | 'probe' | 'observed';

export interface EgressRecord {
  /** 该上游支持的协议（按偏好排序，第一个为最优） */
  supported: WireProtocol[];
  /** 这条结论从哪来 */
  source: RegistrySource;
  /** 探测/观测时间 ISO */
  updatedAt: string;
  /** 各协议连续失败次数（用于负缓存判定） */
  failures?: Record<string, { count: number; lastAt: string }>;
}

export interface EgressRegistryFile {
  /** key = host（含端口，如 api.openai.com 或 127.0.0.1:8080） */
  hosts: Record<string, EgressRecord>;
}

/** 负缓存：同协议连续失败达到该次数就认为「此协议死路」 */
export const NEGATIVE_THRESHOLD = 3;
/** 负缓存有效期（ms）：24h 后重新尝试，避免一次网络抖动永久降级 */
export const NEGATIVE_TTL_MS = 24 * 60 * 60 * 1000;
/** probe 结论有效期（ms）：7 天；observed 不过期 */
export const PROBE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * 已知供应商的协议能力（L2 静态指纹）。
 *
 * 只在 host 精确匹配时命中，不做模糊猜测——猜错会引入转换开销或直接失败。
 * 新增供应商只在这里加一行。
 */
const KNOWN_HOSTS: { match: RegExp; supported: WireProtocol[]; note: string }[] = [
  // OpenAI 官方：chat + responses 双支持 → Codex 流量可透传 /responses
  { match: /(^|\.)api\.openai\.com$/i, supported: ['responses', 'chat'], note: 'OpenAI 官方，原生支持 responses' },
  { match: /(^|\.)chatgpt\.com$/i, supported: ['responses', 'chat'], note: 'ChatGPT 后端，原生 responses' },
  // Anthropic 官方：只有 messages 协议
  { match: /(^|\.)api\.anthropic\.com$/i, supported: ['anthropic'], note: 'Anthropic 官方，仅 messages' },
  // Gemini 官方：gemini 原生 + OpenAI 兼容层
  { match: /(^|\.)generativelanguage\.googleapis\.com$/i, supported: ['gemini', 'chat'], note: 'Gemini 官方' },
  // 常见中转站：OpenAI 兼容（chat），部分支持 responses
  { match: /(^|\.)(new-api|one-api)\b/i, supported: ['chat', 'responses'], note: '中转站，通常双支持' },
];

/** 从 url 取 host（含端口），解析失败返回空串 */
export function hostKeyOf(url: string): string {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return '';
  }
}

function registryFile(): string {
  return path.join(gatewayDataDir(), 'egress-registry.json');
}

/** 读档案；不存在或损坏返回空表（每请求重读，热加载） */
export function readRegistry(): EgressRegistryFile {
  const file = registryFile();
  try {
    if (!fs.existsSync(file)) return { hosts: {} };
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<EgressRegistryFile>;
    const hosts = raw && typeof raw.hosts === 'object' && raw.hosts ? raw.hosts : {};
    // 过滤掉结构不对的条目，避免一条坏数据拖垮整张表
    const clean: Record<string, EgressRecord> = {};
    for (const [host, rec] of Object.entries(hosts)) {
      if (!rec || typeof rec !== 'object') continue;
      const supported = Array.isArray((rec as EgressRecord).supported)
        ? (rec as EgressRecord).supported.filter((p): p is WireProtocol => VALID_PROTOCOLS.includes(p as WireProtocol))
        : [];
      clean[host] = {
        supported,
        source: normalizeSource((rec as EgressRecord).source),
        updatedAt: String((rec as EgressRecord).updatedAt ?? ''),
        ...(rec.failures && typeof rec.failures === 'object' ? { failures: rec.failures } : {}),
      };
    }
    return { hosts: clean };
  } catch {
    return { hosts: {} };
  }
}

const VALID_PROTOCOLS: WireProtocol[] = ['chat', 'responses', 'anthropic', 'gemini'];

function normalizeSource(s: unknown): RegistrySource {
  return s === 'config' || s === 'probe' ? s : 'observed';
}

/** 写档案（原子写；目录不存在则创建） */
export function writeRegistry(data: EgressRegistryFile): void {
  const file = registryFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
}

/**
 * 判定某个上游「最优的可用协议」。
 *
 * @param url       上游 chat url（取 host 用）
 * @param declared  源上声明的 wireProtocol（L1，缺省 auto）
 * @param registry  已读入的档案（调用方复用，避免每 backend 重复读盘）
 * @param desired   客户端希望用的协议（如 Codex = responses）
 *
 * 返回 { protocol, supported, reason }：protocol 是本次应该用的上游协议，
 * supported 是该上游被认为支持的全集（供失败回退判断）。
 */
export function negotiateProtocol(
  url: string,
  declared: WireProtocolSetting | undefined,
  registry: EgressRegistryFile,
  desired: WireProtocol,
): { protocol: WireProtocol; supported: WireProtocol[]; reason: string } {
  const host = hostKeyOf(url);
  const entry = host ? registry.hosts[host] : undefined;

  // L1 显式配置：直接短路，不嗅探、不猜
  if (declared && declared !== 'auto') {
    return {
      protocol: declared,
      supported: [declared],
      reason: `显式配置 wireProtocol=${declared}`,
    };
  }

  // L3/L4 档案（probe/observed）：按 supported 顺序取第一个「未进负缓存」的
  if (entry && entry.supported.length) {
    const usable = entry.supported.filter((p) => !isNegativelyCached(entry, p));
    if (usable.length) {
      const pick = usable.includes(desired) ? desired : usable[0]!;
      return {
        protocol: pick,
        supported: usable,
        reason: `上游档案(${entry.source}) 支持 ${usable.join('/')}`,
      };
    }
    // 全部进负缓存 → 回落到客户端协议，交给失败回退处理
    return {
      protocol: desired,
      supported: [],
      reason: `档案内协议均连续失败（负缓存），按客户端协议尝试`,
    };
  }

  // L2 静态指纹
  const known = KNOWN_HOSTS.find((k) => k.match.test(host));
  if (known) {
    const usable = known.supported.filter((p) => !entry || !isNegativelyCached(entry, p));
    const pick = usable.includes(desired) ? desired : usable[0] ?? known.supported[0]!;
    return { protocol: pick, supported: usable.length ? usable : known.supported, reason: known.note };
  }

  // L0 兜底：全未知 → 按客户端协议直接试（现状行为），失败后由回退纠正
  return {
    protocol: desired,
    supported: [desired],
    reason: '未识别上游，按客户端协议直试（失败后回退）',
  };
}

/** 该协议是否已进负缓存（连续失败达阈值且未过 TTL） */
export function isNegativelyCached(entry: EgressRecord | undefined, protocol: WireProtocol): boolean {
  const f = entry?.failures?.[protocol];
  if (!f || f.count < NEGATIVE_THRESHOLD) return false;
  const at = Date.parse(f.lastAt);
  if (!Number.isFinite(at)) return false;
  return Date.now() - at < NEGATIVE_TTL_MS;
}

/**
 * 记录一次转发结果（被动观测，常开、零额外成本）。
 *
 * 成功：把该协议确认为支持（若原档案没有），连续失败计数清零。
 * 失败：只对「协议类失败」（404/405/unknown field）累加计数——
 *       业务错误（如 429、模型不存在）与协议无关，不能据此降级。
 */
export function recordOutcome(
  host: string,
  protocol: WireProtocol,
  outcome: 'ok' | 'protocol-unsupported',
): void {
  if (!host) return;
  const data = readRegistry();
  const prev = data.hosts[host];
  const now = new Date().toISOString();

  if (outcome === 'ok') {
    const supported = prev?.supported?.length ? [...prev.supported] : [];
    if (!supported.includes(protocol)) supported.unshift(protocol);
    const failures = { ...(prev?.failures ?? {}) };
    delete failures[protocol];
    data.hosts[host] = {
      supported,
      // 成功观测比 probe 更可信：直接标 observed
      source: 'observed',
      updatedAt: now,
      ...(Object.keys(failures).length ? { failures } : {}),
    };
  } else {
    const failures = { ...(prev?.failures ?? {}) };
    const cur = failures[protocol] ?? { count: 0, lastAt: now };
    failures[protocol] = { count: cur.count + 1, lastAt: now };
    data.hosts[host] = {
      supported: prev?.supported ?? [],
      source: prev?.source ?? 'observed',
      updatedAt: now,
      failures,
    };
  }
  try {
    writeRegistry(data);
  } catch {
    /* 档案写失败不影响转发：只是下次少一条提示 */
  }
}
