/**
 * GUI：图片模型 / 网关启停 / 顺序调度面板（从 service.ts 拆出，阶段⑧）。
 *
 * 这一段是「网关侧」的界面接口：图片模型标记与生图、网关进程启停、
 * 顺序调度（冷却）面板。它与「源快照 CRUD」「模型组」是不同职责，
 * 之前混在一个文件里，改图片功能时要在一千多行里翻。
 *
 * 对外契约不变：service.ts 会 re-export，main.ts 无需改动。
 */

import fs from 'node:fs';
import path from 'node:path';
import { exists, readJson, writeFileAtomic, stringifyJson, listFiles, removeQuietly } from '../fsutil.js';
import { gatewayDataDir } from '../paths.js';
import { readRoutes, writeRoutes, addRoute, removeRoute, validateAlias, backendStateKey, DEFAULT_CONNECT_TIMEOUT_MS, DEFAULT_FIRST_BYTE_TIMEOUT_MS, type RouteBackend } from '../gateway/routes.js';
import { gatewayBase, gatewayChatUrl } from '../gateway/link.js';
import { readState } from '../state.js';
import { loadProfile, saveProfile, listProfileNames, resolveProfileName } from '../profiles.js';
import { hostOf } from '../config.js';
import { DEFAULT_SEQ_CONFIG, normalizeSeqConfig, seqConfigFromRoutes, type SeqConfig } from '../gateway/sequence.js';
import { DEFAULT_RATE_RETRIES, DEFAULT_RATE_MAX_WAIT_MS } from '../gateway/util.js';
import { getDaemonStatus, startDaemon, stopDaemon, pingGateway } from '../gateway/daemon.js';
import type { ModelEntry } from '../types.js';
import type { ComboMemberInput } from './service.js';
import { getRoot } from './shared.js';
import { listAllSources, findSource, setImageModel, imageModelsOf } from '../sources/store.js';


export interface ImageModelView {
  profile: string;
  model: string;
  host: string;
}

export interface ImageRouteView {
  alias: string;
  backends: { profile: string; model: string }[];
}

export interface ImageOverview {
  /** 各源里标记为 api=images 的模型 */
  models: ImageModelView[];
  /** 图片路由（kind=image） */
  routes: ImageRouteView[];
  /** 全部源名（供标记表单下拉） */
  profiles: { name: string; models: string[] }[];
  gatewayPort: number | null;
  gatewayRunning: boolean;
}

/** 单个后端的调度状态（页面「模型组 → 调度策略」表格一行） */
export interface SequenceBackendView {
  /**
   * 状态键：`target/profile/model`（无 target 时退回 `profile/model`）。
   * 必须与网关侧 `backendStateKey()` 同源，否则读不到状态（见下方 stateKey 说明）。
   */
  key: string;
  /** 该后端属于哪个 target；路由表跨 target 共享，同名源可能分属不同目标 */
  target?: string;
  profile: string;
  model: string;
  /** 引用该后端的路由别名（同一后端可能被多条路由共用） */
  aliases: string[];
  /** 是否仍被路由引用（false = 路由已删，只剩历史状态） */
  inRoutes: boolean;
  /** 连续异常次数（成功即清零） */
  consecutive: number;
  /** 已累计的异常组数 */
  groups: number;
  cooling: boolean;
  cooldownRemainMs: number;
  /** 当前是否被调度跳过 */
  skipped: boolean;
  /** 累计进入冷却次数 */
  enterCount: number;
  lastFailAt: string;
  lastCooldownAt: string;
  /** 累计失败次数（观测，与 okCount 同口径→可算成功率） */
  failCount: number;
  /** 累计成功次数（观测，与失败统计口径对称） */
  okCount: number;
  /** 最近一次成功时间（空串 = 从未） */
  lastOkAt: string;

  // ── 以下来自 BackendHealthTable（单后端熔断/统计），与组级 seq 是两套状态 ──
  /** 熔断器状态；unknown = 该后端还没有任何健康记录 */
  circuit: 'closed' | 'open' | 'half-open' | 'cooldown' | 'unknown';
  /** 熔断/确定性冷却剩余毫秒（0 = 不在冷却） */
  circuitRemainMs: number;
  /** 连续瞬时失败次数（熔断计数，与 consecutive 不是同一个） */
  consecutiveFails: number;
  /** health 判定是否可调度 */
  available: boolean;
  /** 当前在途请求数 */
  inflight: number;
  /** 近 64 次延迟的 p95（ms；null = 无样本） */
  p95: number | null;
  /** 成功率 0–1（null = 无样本） */
  successRate: number | null;
  /** 最近一次错误摘要（网关原始报文） */
  lastError: string;
  /** 归一化后的中文失败原因（派生字段，供界面直显；空串 = 无记录） */
  errorText: string;
  /**
   * health 那一套的原始计数（ok / fail）。
   *
   * `successRate` 就是 `ok / (ok + fail)`，但 okCount/failCount 是 **seq 的**
   * 计数器 —— 两套各记各的，数目不同。只显示「88% + 88/110」会让用户
   * 除一下发现对不上（88/110 = 80%）。要么全用 health，要么全用 seq。
   */
  healthOk: number;
  healthFail: number;
  /** 是否处于手动停用（区别于自动冷却） */
  blocked: boolean;
  /** 手动停用剩余毫秒 */
  blockedRemainMs: number;
}

export interface SequencePanelView {
  /** 当前生效调度参数（网关在跑时取网关内存里的活值） */
  config: SeqConfig;
  defaults: SeqConfig;
  /** routes.json 里是否显式写过 scheduler 段 */
  configured: boolean;
  gatewayRunning: boolean;
  port: number | null;
  routeCount: number;
  backendCount: number;
  backends: SequenceBackendView[];
  /** 状态来源：gateway = 实时内存；file = 网关没跑，读上次落盘；none = 无状态 */
  source: 'gateway' | 'file' | 'none';
  stateSavedAt: string;
  /** 当前调度模式（priority = 按成员顺序 / round-robin = 轮转） */
  scheduling: 'priority' | 'round-robin';
  /** 传输层时间预算（routes.json 顶层，与调度参数分开存） */
  timeouts: GatewayTimeouts;
  timeoutDefaults: GatewayTimeouts;
  /** 429 限流重试（routes.json 顶层，与调度参数分开存） */
  rate: RateRetryConfig;
  rateDefaults: RateRetryConfig;
}

/** 429 限流重试配置 */
export interface RateRetryConfig {
  /** 原地重试次数（0 = 关闭）。只在「后面没有可切换成员」时才会真的等 */
  retries: number;
  /** 单次等待上限（ms）；Retry-After 超过它就放弃等待 */
  maxWaitMs: number;
}

/** 传输层时间预算（ms） */
export interface GatewayTimeouts {
  connectTimeoutMs: number;
  firstByteTimeoutMs: number;
}

/**
 * 把网关记录的原始错误压成一句短因（模型状态表的次行要直显）。
 *
 * 只做「归类 + 去噪」，不编造：认不出来就原样截断。
 * 用户看到「限流冷却 · 剩 30 分」时最想知道的下一句是「为什么」，
 * 而 lastError 以前只藏在 tooltip 里，等于没有。
 */
export function summarizeBackendError(raw: string): string {
  const s = (raw || '').trim();
  if (!s) return '';
  const low = s.toLowerCase();
  // 顺序有讲究：quota 常伴随 429，但结论是「没钱」不是「太频繁」
  if (/quota|insufficient|balance|欠费|余额|arrears/.test(low)) return '配额/余额不足';
  if (/\b429\b|rate.?limit|too many requests|\btpm\b|\brpm\b/.test(low)) return '限流（429）';
  if (/\b401\b|unauthor|invalid.*(api.?key|token)|api.?key.*invalid/.test(low)) return '密钥无效（401）';
  if (/\b403\b|forbidden|not allowed|permission/.test(low)) return '无权限（403）';
  if (/\b404\b|not.?found|no such model|model.*not.*exist/.test(low)) return '模型不存在（404）';
  if (/econnrefused|enotfound|econnreset|eai_again|getaddrinfo/.test(low)) return '连接失败（地址不可达）';
  if (/etimedout|timeout|first.?byte|aborted|socket hang up/.test(low)) return '超时（首字节未到）';
  if (/\b5\d{2}\b|internal server|bad gateway|service unavailable|overloaded/.test(low)) return '上游 5xx';
  if (/invalid|empty|no valid|shape|not json|parse/.test(low)) return '响应无效（2xx 但没内容）';
  return s.length > 36 ? `${s.slice(0, 36)}…` : s;
}

/**
 * 从状态键尽力还原 target/profile/model。
 *
 * **只在路由表里找不到该键时兜底**（幽灵行：状态残留但路由已删）。
 * 正常行一律用路由里的真实字段，不靠拆字符串——model 本身可能含 `/`
 * （如 `meta-llama/Llama-3`），拆错了会把源名显示成 target。
 */
function splitStateKey(key: string): { target?: string; profile: string; model: string } {
  const parts = key.split('/');
  if (parts.length >= 3) {
    return { target: parts[0] ?? '', profile: parts[1] ?? '', model: parts.slice(2).join('/') };
  }
  if (parts.length === 2) return { profile: parts[0] ?? '', model: parts[1] ?? '' };
  return { profile: key, model: '' };
}

function seqStateFile(): string {
  return path.join(gatewayDataDir(), 'seq-state.json');
}

interface RawSeqStats {
  config?: Partial<SeqConfig>;
  backends?: {
    key: string;
    consecutive?: number;
    groups?: number;
    cooling?: boolean;
    cooldownRemainMs?: number;
    skipped?: boolean;
    enterCount?: number;
    lastFailAt?: string;
    lastCooldownAt?: string;
    failCount?: number;
    okCount?: number;
    lastOkAt?: string;
  }[];
}

/** health 快照里我们关心的字段（熔断/冷却/统计） */
interface RawHealth {
  key: string;
  circuit?: string;
  available?: boolean;
  cooldownRemainMs?: number;
  consecutiveFails?: number;
  ok?: number;
  fail?: number;
  inflight?: number;
  p95?: number | null;
  successRate?: number | null;
  lastError?: string;
  lastOkAt?: string | null;
}

interface RawStats {
  sequence?: RawSeqStats;
  backends?: RawHealth[];
}

/**
 * 拉网关 /wb-gateway/stats：**同时取 sequence 与 health 两段**。
 *
 * 早期只取了 sequence，把 `backends: health.snapshot()` 整段丢弃，
 * 结果模型状态表看不到熔断：一个后端连续 5 次瞬时失败、已被熔断 30s，
 * 界面仍显示「正常」。两套状态本来就在同一个响应里，没理由只显示一半。
 */
async function fetchStats(port: number): Promise<RawStats | null> {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 1200);
    const res = await fetch(`${gatewayBase(port)}/wb-gateway/stats`, { signal: ctrl.signal });
    clearTimeout(timer);
    if (!res.ok) return null;
    return (await res.json()) as RawStats;
  } catch {
    return null;
  }
}

/** 模型组页的调度面板：参数 + 各后端异常/冷却实况 */
export async function getSequencePanel(): Promise<SequencePanelView> {
  const root = getRoot();
  const file = readRoutes(root);

  // 路由里出现过的后端（去重），保留别名引用，便于界面显示「这个后端被谁在用」
  //
  // 键必须用 backendStateKey()——与网关写状态时同一个函数。早先这里手拼
  // `${profile}/${model}`，而网关写的是 `target/profile/model`，两边永不相等：
  // 状态记录匹配不上 → base(key) 现造一行，profile 被拆成 target 名、
  // 别名列表为空（界面显示「—」）、inRoutes=false。表现为「有异常的行
  // 都不带引用，正常行永远是正常」，比原来的列太多更误导。
  interface BackendRef {
    target?: string;
    profile: string;
    model: string;
    aliases: string[];
  }
  const aliasMap = new Map<string, BackendRef>();
  for (const r of file.routes) {
    for (const b of r.backends) {
      if (!b?.profile || !b?.model) continue;
      const key = backendStateKey(b);
      const cur = aliasMap.get(key) ?? { target: b.target, profile: b.profile, model: b.model, aliases: [] };
      if (!cur.aliases.includes(r.alias)) cur.aliases.push(r.alias);
      aliasMap.set(key, cur);
    }
  }

  const base = (key: string, ref?: BackendRef): SequenceBackendView => {
    const { target, profile, model } = ref ?? splitStateKey(key);
    const aliases = ref?.aliases ?? [];
    return {
      key,
      ...(target ? { target } : {}),
      profile,
      model,
      aliases,
      inRoutes: !!ref,
      consecutive: 0,
      groups: 0,
      cooling: false,
      cooldownRemainMs: 0,
      skipped: false,
      enterCount: 0,
      lastFailAt: '',
      lastCooldownAt: '',
      failCount: 0,
      okCount: 0,
      lastOkAt: '',
      circuit: 'unknown',
      circuitRemainMs: 0,
      consecutiveFails: 0,
      available: true,
      inflight: 0,
      p95: null,
      successRate: null,
      lastError: '',
      errorText: '',
      healthOk: 0,
      healthFail: 0,
      blocked: false,
      blockedRemainMs: 0,
    };
  };

  const status = getDaemonStatus(root);
  const port = status.port ?? file.port ?? null;
  const live = port ? await fetchStats(port) : null;
  const liveSeq = live?.sequence ?? null;
  const liveHealth = live?.backends ?? null;

  const byKey = new Map<string, SequenceBackendView>();
  for (const [key, ref] of aliasMap) byKey.set(key, base(key, ref));

  let source: SequencePanelView['source'] = 'none';
  let stateSavedAt = '';

  if (liveSeq?.backends?.length) {
    source = 'gateway';
    for (const s of liveSeq.backends) {
      if (!s?.key) continue;
      const v = byKey.get(s.key) ?? base(s.key);
      v.consecutive = Number(s.consecutive) || 0;
      v.groups = Number(s.groups) || 0;
      v.cooling = s.cooling === true;
      v.cooldownRemainMs = Number(s.cooldownRemainMs) || 0;
      v.skipped = s.skipped === true;
      v.enterCount = Number(s.enterCount) || 0;
      v.lastFailAt = s.lastFailAt || '';
      v.lastCooldownAt = s.lastCooldownAt || '';
      v.failCount = Number(s.failCount) || 0;
      v.okCount = Number(s.okCount) || 0;
      v.lastOkAt = s.lastOkAt || '';
      byKey.set(s.key, v);
    }
  } else if (exists(seqStateFile())) {
    // 网关没跑（或刚崩）：读上次落盘状态，冷却剩余按当时的时间戳现算
    try {
      const raw = readJson<{
        savedAt?: string;
        states?: Record<string, { consecutive?: number; groups?: number; cooldownUntil?: number; blockedUntil?: number; enterCount?: number; lastFailAt?: number; lastCooldownAt?: number; failCount?: number; okCount?: number; lastOkAt?: number }>;
      }>(seqStateFile());
      source = 'file';
      stateSavedAt = typeof raw.savedAt === 'string' ? raw.savedAt : '';
      for (const [key, s] of Object.entries(raw.states ?? {})) {
        const v = byKey.get(key) ?? base(key);
        const until = Number(s?.cooldownUntil) || 0;
        const remain = until > 0 ? Math.max(0, until - Date.now()) : 0;
        const blockUntil = Number(s?.blockedUntil) || 0;
        const blockRemain = blockUntil > 0 ? Math.max(0, blockUntil - Date.now()) : 0;
        v.consecutive = Number(s?.consecutive) || 0;
        v.groups = Number(s?.groups) || 0;
        v.cooling = remain > 0;
        v.cooldownRemainMs = remain;
        v.blocked = blockRemain > 0;
        v.blockedRemainMs = blockRemain;
        v.skipped = remain > 0 || blockRemain > 0;
        v.enterCount = Number(s?.enterCount) || 0;
        v.lastFailAt = s?.lastFailAt ? new Date(Number(s.lastFailAt)).toISOString() : '';
        v.lastCooldownAt = s?.lastCooldownAt ? new Date(Number(s.lastCooldownAt)).toISOString() : '';
        v.failCount = Number(s?.failCount) || 0;
        v.okCount = Number(s?.okCount) || 0;
        v.lastOkAt = s?.lastOkAt ? new Date(Number(s.lastOkAt)).toISOString() : '';
        byKey.set(key, v);
      }
    } catch {
      /* 损坏的状态文件当空处理 */
    }
  }

  // health 快照合并：熔断状态、冷却剩余、在途数、p95、成功率
  if (liveHealth) {
    for (const h of liveHealth) {
      if (!h?.key) continue;
      const v = byKey.get(h.key) ?? base(h.key);
      const circuit = h.circuit === 'open' || h.circuit === 'half-open' || h.circuit === 'cooldown' ? h.circuit : 'closed';
      v.circuit = circuit;
      v.circuitRemainMs = Math.max(0, Number(h.cooldownRemainMs) || 0);
      v.consecutiveFails = Math.max(0, Number(h.consecutiveFails) || 0);
      v.available = h.available !== false;
      v.inflight = Math.max(0, Number(h.inflight) || 0);
      v.p95 = typeof h.p95 === 'number' && Number.isFinite(h.p95) ? h.p95 : null;
      v.successRate = typeof h.successRate === 'number' && Number.isFinite(h.successRate) ? h.successRate : null;
      v.healthOk = Math.max(0, Number(h.ok) || 0);
      v.healthFail = Math.max(0, Number(h.fail) || 0);
      v.lastError = typeof h.lastError === 'string' ? h.lastError : '';
      byKey.set(h.key, v);
    }
  }

  // 派生错误短因：界面状态列直显，原始报文仍留在 lastError 里给 tooltip
  for (const v of byKey.values()) v.errorText = summarizeBackendError(v.lastError);

  const config = seqConfigFromRoutes(file, DEFAULT_SEQ_CONFIG);
  const effective = liveSeq?.config ? normalizeSeqConfig({ ...config, ...liveSeq.config }) : config;

  // 有问题的排前面：停用/冷却 > 熔断 > 计数中 > 正常
  const backends = [...byKey.values()].sort((a, b) => {
    const rank = (v: SequenceBackendView) => {
      if (v.blocked || v.skipped) return 0;
      if (v.circuit === 'open' || v.circuit === 'cooldown' || v.circuit === 'half-open') return 1;
      if (v.consecutive > 0 || v.groups > 0 || v.consecutiveFails > 0) return 2;
      return 3;
    };
    const d = rank(a) - rank(b);
    return d !== 0 ? d : a.key.localeCompare(b.key);
  });

  return {
    config: effective,
    defaults: DEFAULT_SEQ_CONFIG,
    configured: !!file.scheduler,
    scheduling: file.scheduling === 'round-robin' ? 'round-robin' : 'priority',
    gatewayRunning: !!live,
    port,
    routeCount: file.routes.length,
    backendCount: aliasMap.size,
    backends,
    source,
    stateSavedAt,
    timeouts: readTimeouts(file),
    timeoutDefaults: {
      connectTimeoutMs: DEFAULT_CONNECT_TIMEOUT_MS,
      firstByteTimeoutMs: DEFAULT_FIRST_BYTE_TIMEOUT_MS,
    },
    rate: readRateRetry(file),
    rateDefaults: { retries: DEFAULT_RATE_RETRIES, maxWaitMs: DEFAULT_RATE_MAX_WAIT_MS },
  };
}

/** 读 routes.json 里的 429 重试配置（缺省回落默认值） */
function readRateRetry(file: ReturnType<typeof readRoutes>): RateRetryConfig {
  return {
    retries: file.rateRetry ?? DEFAULT_RATE_RETRIES,
    maxWaitMs: file.rateRetryMaxWaitMs ?? DEFAULT_RATE_MAX_WAIT_MS,
  };
}

/** 读 routes.json 里的传输层时间预算（缺省回落默认值） */
function readTimeouts(file: ReturnType<typeof readRoutes>): GatewayTimeouts {
  return {
    connectTimeoutMs: file.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
    firstByteTimeoutMs: file.firstByteTimeoutMs ?? DEFAULT_FIRST_BYTE_TIMEOUT_MS,
  };
}

/**
 * 保存调度参数到 routes.json（网关每个请求都会重读，保存即生效，无需重启）。
 * 传输层时间预算一并写顶层字段：它不属于 scheduler 段（调度是“怎么选”，传输是“等多久”）。
 */
export function saveSequenceConfig(
  patch: Partial<SeqConfig> & Partial<GatewayTimeouts> & { rateRetry?: number; rateRetryMaxWaitMs?: number },
): { config: SeqConfig; changed: string[]; timeouts: GatewayTimeouts; rate: RateRetryConfig } {
  const root = getRoot();
  const file = readRoutes(root);
  const cur = seqConfigFromRoutes(file, DEFAULT_SEQ_CONFIG);
  const next = normalizeSeqConfig({ ...cur, ...patch });
  const changed: string[] = (Object.keys(next) as (keyof SeqConfig)[]).filter((k) => next[k] !== cur[k]);
  file.scheduler = next;

  // 时间预算：只接受合理范围，非法值忽略（不让手抖把网关弄成 1ms 全超时）
  const curT = readTimeouts(file);
  const pick = (v: unknown, min: number, max: number, fallback: number): number =>
    typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? Math.floor(v) : fallback;
  const nextT: GatewayTimeouts = {
    connectTimeoutMs: pick(patch.connectTimeoutMs, 1000, 300_000, curT.connectTimeoutMs),
    firstByteTimeoutMs: pick(patch.firstByteTimeoutMs, 1000, 3_600_000, curT.firstByteTimeoutMs),
  };
  file.connectTimeoutMs = nextT.connectTimeoutMs;
  file.firstByteTimeoutMs = nextT.firstByteTimeoutMs;
  if (nextT.connectTimeoutMs !== curT.connectTimeoutMs) changed.push('connectTimeoutMs');
  if (nextT.firstByteTimeoutMs !== curT.firstByteTimeoutMs) changed.push('firstByteTimeoutMs');

  // 429 重试：次数与等待上限（顶层字段，网关下一个请求即读到）
  const curR = readRateRetry(file);
  const nextR: RateRetryConfig = {
    retries: pick(patch.rateRetry, 0, 5, curR.retries),
    // 下限 200ms：配 0 会变成「不复位就重试」，更容易再撞限流
    maxWaitMs: pick(patch.rateRetryMaxWaitMs, 200, 60_000, curR.maxWaitMs),
  };
  file.rateRetry = nextR.retries;
  file.rateRetryMaxWaitMs = nextR.maxWaitMs;
  if (nextR.retries !== curR.retries) changed.push('rateRetry');
  if (nextR.maxWaitMs !== curR.maxWaitMs) changed.push('rateRetryMaxWaitMs');

  writeRoutes(root, file);
  return { config: next, changed, timeouts: nextT, rate: nextR };
}

/**
 * 手动解除停用：清空所有后端的异常计数与冷却（传 key 只恢复这一条）。
 *
 * 注意必须**同时清 health 熔断**：界面上「全部恢复」以前只发 seq reset，
 * 用户看到表清了，实际请求仍被 health 的 open/cooldown 跳过 —— 按钮等于失效。
 */
export async function resetSequenceState(
  key?: string,
): Promise<{ via: 'gateway' | 'file' | 'none'; cleared: number; healthCleared: number; message: string }> {
  const root = getRoot();
  const file = readRoutes(root);
  const status = getDaemonStatus(root);
  const port = status.port ?? file.port;
  if (port) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 1500);
      const suffix = key ? `?key=${encodeURIComponent(key)}` : '';
      const res = await fetch(`${gatewayBase(port)}/wb-gateway/sequence/reset${suffix}`, {
        method: 'POST',
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      if (res.ok) {
        const body = (await res.json()) as { cleared?: number; healthCleared?: number };
        const cleared = Number(body.cleared) || 0;
        const healthCleared = Number(body.healthCleared) || 0;
        if (key) {
          const hit = cleared + healthCleared;
          return {
            via: 'gateway',
            cleared,
            healthCleared,
            message: hit ? `已恢复 ${key}（清调度状态 + 熔断）` : `${key} 当前没有异常记录`,
          };
        }
        return {
          via: 'gateway',
          cleared,
          healthCleared,
          message: cleared || healthCleared
            ? `已清空 ${cleared} 条调度状态、${healthCleared} 条熔断记录`
            : '当前没有异常/冷却记录',
        };
      }
    } catch {
      /* 落到下面删文件 */
    }
  }
  // 网关没跑：直接改落盘状态（下次启动即生效）
  if (key) {
    try {
      const raw = readJson<{ states?: Record<string, unknown> }>(seqStateFile());
      if (raw?.states && key in raw.states) {
        delete raw.states[key];
        writeFileAtomic(seqStateFile(), stringifyJson({ ...raw, savedAt: new Date().toISOString() }));
        return { via: 'file', cleared: 1, healthCleared: 0, message: `已在落盘状态里移除 ${key}` };
      }
    } catch {
      /* 文件损坏当没有 */
    }
    return { via: 'none', cleared: 0, healthCleared: 0, message: `网关未运行，落盘状态里也没有 ${key}` };
  }
  const had = exists(seqStateFile());
  removeQuietly(seqStateFile());
  return {
    via: had ? 'file' : 'none',
    cleared: 0,
    healthCleared: 0,
    message: had ? '网关未运行，已清除落盘状态（重启后从零开始）' : '网关未运行，也没有落盘状态',
  };
}

/**
 * 手动停用/启用单个后端。
 *
 * @param minutes 停用分钟数；0 = 立即解除停用
 */
export async function blockSequenceBackend(
  key: string,
  minutes: number,
): Promise<{ via: 'gateway' | 'file' | 'none'; ok: boolean; message: string }> {
  const root = getRoot();
  const file = readRoutes(root);
  const status = getDaemonStatus(root);
  const port = status.port ?? file.port;
  if (port) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 1500);
      const q = new URLSearchParams({ key });
      if (minutes > 0) q.set('minutes', String(minutes));
      else q.set('off', '1');
      const res = await fetch(`${gatewayBase(port)}/wb-gateway/sequence/block?${q.toString()}`, {
        method: 'POST',
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      if (res.ok) {
        return {
          via: 'gateway',
          ok: true,
          message: minutes > 0 ? `已停用 ${key}（${minutes} 分钟后自动恢复）` : `已解除 ${key} 的停用`,
        };
      }
    } catch {
      /* 落到下面提示 */
    }
  }
  return {
    via: port ? 'gateway' : 'none',
    ok: false,
    message: '网关未运行，无法手动停用（停用状态需要网关进程持有）',
  };
}

function ensureGatewayRunning(root: string): Promise<number | null> {
  return (async () => {
    const status = getDaemonStatus(root);
    if (status.running && status.port && (await pingGateway(status.port))) return status.port;
    const { port } = startDaemon(root);
    for (let i = 0; i < 40; i++) {
      if (await pingGateway(port)) return port;
      await new Promise((r) => setTimeout(r, 150));
    }
    return null;
  })();
}

/** 图片页：网关手动启动 / 重启（用户可见的兜底操作） */
export function startGateway(): { ok: boolean; port: number | null; message: string } {
  const root = getRoot();
  try {
    // 重启语义：先尝试启动；报「已在运行」就 stop 再启动
    const { port } = startDaemon(root);
    return { ok: true, port, message: `网关已启动（端口 ${port}）` };
  } catch (err) {
    const msg = String((err as Error).message);
    if (/已在运行/.test(msg)) {
      return { ok: true, port: getDaemonStatus(root).port, message: `网关已在运行（${msg.match(/pid \d+/)?.[0] ?? ''}）` };
    }
    return { ok: false, port: null, message: msg };
  }
}

export async function restartGateway(): Promise<{ ok: boolean; port: number | null; message: string }> {
  const root = getRoot();
  try {
    const status = getDaemonStatus(root);
    if (status.running) await stopDaemon(root);
  } catch {
    /* 停不了就硬启 */
  }
  try {
    const { port } = startDaemon(root);
    for (let i = 0; i < 40; i++) {
      if (await pingGateway(port)) return { ok: true, port, message: `网关已重启（端口 ${port}）` };
      await new Promise((r) => setTimeout(r, 150));
    }
    return { ok: false, port: null, message: '网关启动超时（6 秒内未探活成功）' };
  } catch (err) {
    return { ok: false, port: null, message: String((err as Error).message) };
  }
}

/** 图片页签总览：已标记模型 + 图片路由 + 可标记的源/模型清单 */
export async function getImageOverview(): Promise<ImageOverview> {
  const root = getRoot();
  const models: ImageModelView[] = [];
  const profiles: { name: string; models: string[] }[] = [];

  /**
   * 图片标记现在有两个来源，**必须都读**：
   *   1. 源级 `Source.imageModels`（新，权威）——图片能力属于上游本身，
   *      与当前目标工具无关，所以标在源上才能跨 workbuddy/codex 共享
   *   2. Profile 里的 `api === 'images'`（旧数据）——没绑源的模型只能标在
   *      自己身上，迁移前留下的标记必须继续认，否则用户的图片模型会突然消失
   */
  const fromSources = new Set<string>();
  try {
    for (const s of listAllSources()) {
      for (const id of imageModelsOf(s)) fromSources.add(`${s.id}\u0000${String(id).trim()}`);
    }
  } catch {
    /* 源数据坏了不影响页面打开，只是少了源级标记 */
  }

  for (const n of listProfileNames(root)) {
    try {
      const p = loadProfile(root, n);
      profiles.push({ name: p.name, models: p.models.map((m) => m.id) });
      for (const m of p.models) {
        const sid = typeof m.sourceId === 'string' ? m.sourceId.trim() : '';
        const sourceMarked = sid ? fromSources.has(`${sid}\u0000${String(m.id).trim()}`) : false;
        // 旧标记：`api` 是客户端配置里的字段，从这里读
        const legacyMarked = (m as Record<string, unknown>).api === 'images';
        if (sourceMarked || legacyMarked) {
          models.push({ profile: p.name, model: m.id, host: hostOf(m.url) });
        }
      }
    } catch {
      /* skip */
    }
  }
  const file = readRoutes(root);
  const routes: ImageRouteView[] = file.routes
    .filter((r) => r.kind === 'image')
    .map((r) => ({ alias: r.alias, backends: r.backends.map((b) => ({ profile: b.profile, model: b.model })) }));
  const status = getDaemonStatus(root);
  const port = status.port ?? file.port ?? null;
  // 不只看 pid：pid 活着也可能是陈旧进程，真实探活才算「在跑」
  let alive = false;
  if (port) {
    try {
      alive = await pingGateway(port);
    } catch {
      alive = false;
    }
  }
  return { models, routes, profiles, gatewayPort: port, gatewayRunning: alive };
}

/**
 * 标记 / 取消标记源模型为图片模型。
 *
 * 存储位置按「能不能定位到实名源」分流：
 *   · 绑定了实名源 → 写到 `Source.imageModels`。图片能力是上游的属性，
 *     与当前目标工具无关；标在源上，同一模型在 workbuddy / codex 下就不必
 *     各标一次（Profile 快照是按 target 分目录的，原来标两次很容易不一致）。
 *   · 没绑源（旧数据/匿名源）→ 保持旧行为，写 Profile 里的 `api` 字段。
 *     没有源可以承载这个标记，只能留在模型自己身上。
 */
export function markImageModel(profileName: string, modelId: string, on: boolean): { profile: string; model: string } {
  const root = getRoot();
  const real = resolveProfileName(root, profileName);
  const p = loadProfile(root, real);
  const hit = p.models.find((m) => m.id === modelId);
  if (!hit) throw new Error(`源「${p.name}」里没有模型 ${modelId}`);

  const sid = typeof hit.sourceId === 'string' ? hit.sourceId.trim() : '';

  // 已经是新写法的模型：只动源，不再重复写 Profile，
  // 否则同一条标记会分裂成两份（源上有、Profile 上也有），取消时容易漏一边。
  if (sid && findSource(sid)) {
    setImageModel(sid, modelId, on);
    // 清掉可能残留的旧标记，避免「源上取消了、Profile 里还在」
    if (!on && (hit as Record<string, unknown>).api === 'images') {
      delete (hit as Record<string, unknown>).api;
      saveProfile(root, p);
    }
    return { profile: p.name, model: hit.id };
  }

  if (on) (hit as Record<string, unknown>).api = 'images';
  else delete (hit as Record<string, unknown>).api;
  saveProfile(root, p);
  return { profile: p.name, model: hit.id };
}

/** 新建图片路由（kind=image，成员按序 fallback） */
export function addImageRoute(
  alias: string,
  backends: ComboMemberInput[],
  options: { force?: boolean } = {},
): { alias: string; backendCount: number } {
  const root = getRoot();
  validateAlias(alias);
  const parsed: RouteBackend[] = backends.map((b) => ({ profile: b.profile, model: b.model }));
  if (parsed.length === 0) throw new Error('图片路由至少要有一个后端。');
  addRoute(root, alias, parsed, { force: options.force === true, kind: 'image' });
  return { alias, backendCount: parsed.length };
}

/** 删除图片路由 */
export function removeImageRoute(alias: string): { alias: string; removed: boolean } {
  const root = getRoot();
  return { alias, removed: removeRoute(root, alias) !== null };
}

export interface ImageGenInput {
  alias: string;
  prompt: string;
  size?: string;
  format?: string;
  responseFormat?: 'url' | 'b64_json';
  watermark?: boolean;
  promptExtend?: boolean;
}

export interface ImageGenResult {
  images: { url?: string; dataUrl?: string }[];
  raw?: unknown;
}

/** 生图（走网关 /v1/images/generations，自动拉起网关） */
export async function generateImage(input: ImageGenInput): Promise<ImageGenResult> {
  const root = getRoot();
  const port = await ensureGatewayRunning(root);
  if (!port) throw new Error('网关无法启动（wb-switch gateway status 排查）');
  const payload: Record<string, unknown> = { model: input.alias, prompt: input.prompt };
  if (input.size) payload.size = input.size;
  if (input.format) payload.output_format = input.format;
  payload.response_format = input.responseFormat ?? 'url';
  if (input.watermark === false) payload.watermark = false;
  if (input.promptExtend === false) payload.prompt_extend = false;
  return callImageEndpoint(port, '/v1/images/generations', payload);
}

export interface ImageEditInput extends ImageGenInput {
  /** 本地文件路径 / https URL / data URL */
  images: string[];
}

/** 图片编辑（走网关 /v1/images/edits，本地文件自动转 data URL） */
export async function editImage(input: ImageEditInput): Promise<ImageGenResult> {
  const root = getRoot();
  const port = await ensureGatewayRunning(root);
  if (!port) throw new Error('网关无法启动（wb-switch gateway status 排查）');
  if (!input.images?.length) throw new Error('图片编辑至少需要一张输入图片。');
  const dataUrls = input.images.slice(0, 5).map(resolveImageInputPath);
  const payload: Record<string, unknown> = {
    model: input.alias,
    prompt: input.prompt,
    images: dataUrls.map((u) => ({ image_url: u })),
  };
  if (input.size) payload.size = input.size;
  if (input.format) payload.output_format = input.format;
  payload.response_format = input.responseFormat ?? 'url';
  if (input.watermark === false) payload.watermark = false;
  return callImageEndpoint(port, '/v1/images/edits', payload);
}

function resolveImageInputPath(input: string): string {
  if (/^https?:\/\//i.test(input) || input.startsWith('data:')) return input;
  const file = path.resolve(input);
  if (!fs.existsSync(file)) throw new Error(`图片不存在：${input}`);
  const ext = path.extname(file).toLowerCase().replace('.', '') || 'png';
  const mime = ext === 'jpg' ? 'jpeg' : ext;
  return `data:image/${mime};base64,${fs.readFileSync(file).toString('base64')}`;
}

async function callImageEndpoint(port: number, endpoint: string, payload: Record<string, unknown>): Promise<ImageGenResult> {
  const res = await fetch(`${gatewayBase(port)}${endpoint}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* 非 JSON */
  }
  if (res.status !== 200) {
    throw new Error(`HTTP ${res.status}：${String(json?.error?.message ?? text).slice(0, 300)}`);
  }
  const data: any[] = Array.isArray(json?.data) ? json.data : [];
  const images: { url?: string; dataUrl?: string }[] = [];
  for (const it of data) {
    if (it?.url) images.push({ url: String(it.url) });
    else if (it?.b64_json) images.push({ dataUrl: `data:image/png;base64,${String(it.b64_json)}` });
  }
  return { images };
}
