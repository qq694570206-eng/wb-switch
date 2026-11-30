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
import { exists, readJson, listFiles, removeQuietly } from '../fsutil.js';
import { gatewayDataDir } from '../paths.js';
import { readRoutes, writeRoutes, addRoute, removeRoute, validateAlias, DEFAULT_CONNECT_TIMEOUT_MS, DEFAULT_FIRST_BYTE_TIMEOUT_MS, type RouteBackend } from '../gateway/routes.js';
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
  /** profile/model */
  key: string;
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

/** 拉网关 /wb-gateway/stats 的 sequence 段；网关没跑/超时返回 null */
async function fetchSeqStats(port: number): Promise<RawSeqStats | null> {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 1200);
    const res = await fetch(`${gatewayBase(port)}/wb-gateway/stats`, { signal: ctrl.signal });
    clearTimeout(timer);
    if (!res.ok) return null;
    const body = (await res.json()) as { sequence?: RawSeqStats };
    return body.sequence ?? null;
  } catch {
    return null;
  }
}

/** 模型组页的调度面板：参数 + 各后端异常/冷却实况 */
export async function getSequencePanel(): Promise<SequencePanelView> {
  const root = getRoot();
  const file = readRoutes(root);

  // 路由里出现过的后端（去重），保留别名引用，便于界面显示「这个后端被谁在用」
  const aliasMap = new Map<string, string[]>();
  for (const r of file.routes) {
    for (const b of r.backends) {
      if (!b?.profile || !b?.model) continue;
      const key = `${b.profile}/${b.model}`;
      const arr = aliasMap.get(key) ?? [];
      if (!arr.includes(r.alias)) arr.push(r.alias);
      aliasMap.set(key, arr);
    }
  }

  const base = (key: string): SequenceBackendView => {
    const i = key.indexOf('/');
    return {
      key,
      profile: i < 0 ? key : key.slice(0, i),
      model: i < 0 ? '' : key.slice(i + 1),
      aliases: aliasMap.get(key) ?? [],
      inRoutes: aliasMap.has(key),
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
    };
  };

  const status = getDaemonStatus(root);
  const port = status.port ?? file.port ?? null;
  const live = port ? await fetchSeqStats(port) : null;

  const byKey = new Map<string, SequenceBackendView>();
  for (const key of aliasMap.keys()) byKey.set(key, base(key));

  let source: SequencePanelView['source'] = 'none';
  let stateSavedAt = '';

  if (live?.backends?.length) {
    source = 'gateway';
    for (const s of live.backends) {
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
        states?: Record<string, { consecutive?: number; groups?: number; cooldownUntil?: number; enterCount?: number; lastFailAt?: number; lastCooldownAt?: number; failCount?: number; okCount?: number; lastOkAt?: number }>;
      }>(seqStateFile());
      source = 'file';
      stateSavedAt = typeof raw.savedAt === 'string' ? raw.savedAt : '';
      for (const [key, s] of Object.entries(raw.states ?? {})) {
        const v = byKey.get(key) ?? base(key);
        const until = Number(s?.cooldownUntil) || 0;
        const remain = until > 0 ? Math.max(0, until - Date.now()) : 0;
        v.consecutive = Number(s?.consecutive) || 0;
        v.groups = Number(s?.groups) || 0;
        v.cooling = remain > 0;
        v.cooldownRemainMs = remain;
        v.skipped = remain > 0;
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

  const config = seqConfigFromRoutes(file, DEFAULT_SEQ_CONFIG);
  const effective = live?.config ? normalizeSeqConfig({ ...config, ...live.config }) : config;

  // 有问题的排前面：更符合「一打开就想看谁被停用了」
  const backends = [...byKey.values()].sort((a, b) => {
    const rank = (v: SequenceBackendView) => (v.skipped ? 0 : v.consecutive > 0 || v.groups > 0 ? 1 : 2);
    const d = rank(a) - rank(b);
    return d !== 0 ? d : a.key.localeCompare(b.key);
  });

  return {
    config: effective,
    defaults: DEFAULT_SEQ_CONFIG,
    configured: !!file.scheduler,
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

/** 手动解除停用：清空所有后端的异常计数与冷却 */
export async function resetSequenceState(): Promise<{ via: 'gateway' | 'file' | 'none'; cleared: number; message: string }> {
  const root = getRoot();
  const file = readRoutes(root);
  const status = getDaemonStatus(root);
  const port = status.port ?? file.port;
  if (port) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 1500);
      const res = await fetch(`${gatewayBase(port)}/wb-gateway/sequence/reset`, {
        method: 'POST',
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      if (res.ok) {
        const body = (await res.json()) as { cleared?: number };
        const cleared = Number(body.cleared) || 0;
        return { via: 'gateway', cleared, message: cleared ? `已清空 ${cleared} 条调度状态` : '当前没有异常/冷却记录' };
      }
    } catch {
      /* 落到下面删文件 */
    }
  }
  // 网关没跑：直接删落盘状态（下次启动即空表）
  const had = exists(seqStateFile());
  removeQuietly(seqStateFile());
  return {
    via: had ? 'file' : 'none',
    cleared: 0,
    message: had ? '网关未运行，已清除落盘状态（重启后从零开始）' : '网关未运行，也没有落盘状态',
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
