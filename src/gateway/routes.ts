/**
 * 网关路由表（routes.json）。
 *
 * 设计原则：**零智能，只查表**。
 *   - WorkBuddy 侧每个模型名（alias）只出现一次，指向本地网关，天然解决
 *     「同名模型不能重复配置」的限制。
 *   - 每条路由是一个 alias + 有序后端列表；后端引用现有 profiles 里的
 *     模型条目（profile 名 + 模型 id），按顺序尝试，失败自动落到下一个。
 *
 * 布局：~/.wb-switch/gateway/routes.json（跨 target 共享；旧位置
 *       <configRoot>/wb-switch/routes.json 仍会被读，用于平滑迁移）
 * {
 *   "port": 7533,
 *   "routes": [
 *     {
 *       "alias": "glm-4.7",
 *       "backends": [
 *         { "profile": "183", "model": "glm-4.7" },
 *         { "profile": "openrouter", "model": "z-ai/glm-4.7" }
 *       ]
 *     }
 *   ]
 * }
 */

import fs from 'node:fs';
import path from 'node:path';
import { ConfigError, UsageError } from '../errors.js';
import { exists, readJson, stringifyJson, writeFileAtomic, ensureDir } from '../fsutil.js';
import { dataDir, gatewayDataDir, getActiveTargetId, targetsDataRoot } from '../paths.js';
import { loadProfile, loadProfileInTarget, listProfileNames, findProfileEverywhere } from '../profiles.js';
import { findSource, effectiveProtocols } from '../sources/store.js';
import { modelProtocolsOf } from '../sources/model-protocols.js';
import { normalizeStrategy } from '../combo-strategy.js';
import type { WireProtocol } from '../sources/types.js';
import type { ComboMemberBackend } from '../types.js';
import { maskKey, hostOf } from '../config.js';
import { gatewayEntry } from './link.js';
import { evidenceProtocolsOf } from '../targets/routing.js';

/** 默认监听端口（避开 GUI 常用的 7532） */
export const DEFAULT_GATEWAY_PORT = 7533;

/** 失败时单后端重试次数（仍失败才切下一个源） */
export const DEFAULT_RETRY = 10;

/** 建连超时默认值（ms） */
export const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
/**
 * 首字节超时默认值（ms）。
 * 思考型模型 / 长上下文预填充常常 20~40s 才出首字节，早期写死 15s 会把它们
 * 当失败掐掉，客户端表现为「用户已取消」。流式请求有心跳保活，可以放心放宽。
 */
export const DEFAULT_FIRST_BYTE_TIMEOUT_MS = 45_000;

export interface RouteBackend {
  /**
   * 引用哪个 target 的源。
   *
   * 缺省 = 写入时的 active target（兼容旧路由表）。
   * 为什么需要它：源快照按 target 分目录存放，而路由表是跨 target 共享的。
   * 若两个 target 都有同名源（"ds"），只写 {profile,model} 时网关只能靠
   * findProfileInOtherTargets 的 readdir 顺序猜，命中谁算谁——不确定的 bug。
   * 带上 target 后网关可精确解析。
   */
  target?: string;
  /**
   * 引用源管理层的源 id（**新版引用方式**）。
   *
   * 给了它就用源管理层解析地址与凭据，profile/model 退化为展示标签。
   * 没给则沿用旧的 profile/model 引用 —— 旧数据零改动即可运行。
   */
  sourceId?: string;
  /** 引用的源（profile）名称 */
  profile: string;
  /** 该源内的模型 id */
  model: string;
  /**
   * 该后端可接受的协议清单（**强覆盖**，来自组合成员）。
   *
   * 给了它就压过「模型级声明 / 源级标记 / URL 证据」，且**不与它们合并**——
   * 合并会让「只支持 responses」的模型因源级 chat 标记被误判为原生支持 chat，
   * 于是请求打到 /chat/completions 拿到 404。
   *
   * 缺省 = 按 resolveBackends 的优先级自动推断（旧数据零改动）。
   */
  protocols?: WireProtocol[];
}

/**
 * 路由里的一个「成员」（组合的展开形态）。
 *
 * 与顶层 backends 的关系：backends 是全体成员链的扁平化（顺序调度用），
 * members 保留了**成员边界**（智能路由要按成员整条链切换，而不是只挑一个后端）。
 */
export interface RouteMember {
  /** 成员别名（组内唯一） */
  alias: string;
  /** 该成员的端点类型；缺省 chat */
  kind?: 'chat' | 'image';
  /** 该成员的完整备用链 */
  backends: RouteBackend[];
}

export interface RouteEntry {
  /** WorkBuddy 里看到的模型名（全局唯一） */
  alias: string;
  /**
   * 路由类型：
   *   - chat（缺省）：OpenAI Chat 端点（/v1/chat/completions）
   *   - image：图片生成/编辑端点（/v1/images/generations|edits，
   *     SenseNova U1.5 等 OpenAI Images 兼容供应商）
   */
  kind?: 'chat' | 'image';
  /** 有序后端列表，按顺序尝试 */
  backends: RouteBackend[];
  /**
   * 成员边界（仅组合路由）。智能模式按成员整条链切换时用；
   * 普通路由没有这个字段，行为不变。
   */
  members?: RouteMember[];
  /**
   * 组合策略（仅组合路由，v2.7）。
   *
   * 网关**只读这里**，不去读 profile：路由表是唯一事实来源，
   * 避免「profile 改了但路由没同步」导致执行与配置不一致。
   */
  strategy?: import('../types.js').ComboStrategy;
}

export interface RoutesFile {
  port: number;
  /** 单后端瞬时类重试次数（重试完仍失败再切下一个源）；默认 10，v2 调度默认 3 */
  retry?: number;
  /** v2 调度模式：priority（默认，健康优先按序）/ round-robin（轮转分摊） */
  scheduling?: 'priority' | 'round-robin';
  /** v2 全链时间预算（ms）；缺省 60000 */
  budgetMs?: number;
  /**
   * 建连超时（ms）：TCP/TLS 握手多久没完成就放弃该后端，默认 10000。
   * 与首字节分开：连接慢属于“后端不可达”，应该快速换源，不该吃掉等待预算。
   */
  connectTimeoutMs?: number;
  /**
   * 首字节超时（ms）：请求发完到上游吐出第一个响应字节的等待上限，默认 45000。
   * 思考型模型 / 长上下文预填充常常 20~40s 才出首字节，压得太短会被误判为失败
   * （客户端侧表现为「用户已取消」）。流式请求另有心跳保活，可以放心放宽。
   */
  firstByteTimeoutMs?: number;
  /**
   * 429 原地重试次数（默认 1；0 = 关闭）。
   * **只在后面没有可切换成员时才真的等**：有备胎时切换是零延迟的，
   * 干等 Retry-After 只是把可用成员浪费掉。
   */
  rateRetry?: number;
  /**
   * 429 单次等待上限（ms，默认 5000，范围 200~60000）。
   * Retry-After 超过它就放弃等待，直接切换/失败 —— 等 30s 不如让客户端早知道。
   */
  rateRetryMaxWaitMs?: number;
  /**
   * v3 顺序调度参数（可选）：
   *   groupSize       连续异常多少次记 1 组（默认 10）
   *   groupThreshold  异常组达到多少组进入冷却（默认 5）
   *   cooldownMs      冷却时长 ms（默认 2.5 小时）
   */
  scheduler?: { groupSize?: number; groupThreshold?: number; cooldownMs?: number };
  routes: RouteEntry[];
}

/**
 * 路由表文件位置。
 *
 * 网关是跨 target 共享的（WorkBuddy 与 Codex 都指向同一个本地网关），
 * 所以放在 ~/.wb-switch/gateway/routes.json，而不是某个 target 的目录下。
 * 若共享目录尚无路由表但旧位置有，则读旧位置（平滑迁移）。
 */
export function routesFile(root: string): string {
  const shared = path.join(gatewayDataDir(), 'routes.json');
  if (exists(shared)) return shared;
  const legacyShared = path.join(dataDir(root), 'routes.json');
  if (exists(legacyShared)) return legacyShared;
  return shared;
}

/** 读路由表；不存在则返回空表（端口默认） */
export function readRoutes(root: string): RoutesFile {
  const file = routesFile(root);
  if (!exists(file)) return { port: DEFAULT_GATEWAY_PORT, retry: DEFAULT_RETRY, routes: [] };
  const raw = readJson<Partial<RoutesFile>>(file);
  const port =
    typeof raw.port === 'number' && raw.port >= 1 && raw.port <= 65535
      ? Math.floor(raw.port)
      : DEFAULT_GATEWAY_PORT;
  const retry =
    typeof raw.retry === 'number' && raw.retry >= 0 && raw.retry <= 100
      ? Math.floor(raw.retry)
      : DEFAULT_RETRY;
  // v2 调度配置（透传给网关运行时；缺省由网关侧兜底）
  const scheduling = raw.scheduling === 'round-robin' ? 'round-robin' : 'priority';
  const budgetMs =
    typeof raw.budgetMs === 'number' && raw.budgetMs > 1000 ? Math.floor(raw.budgetMs) : undefined;
  const routes = Array.isArray(raw.routes) ? raw.routes.filter(r => r && typeof r === 'object') : [];
  const seen = new Set<string>();
  const entries: RouteEntry[] = [];
  for (const r of routes as unknown[]) {
    const obj = r as Partial<RouteEntry>;
    const alias = typeof obj.alias === 'string' ? obj.alias.trim() : '';
    if (!alias || seen.has(alias)) continue; // 重复 / 空 alias 直接忽略
    const backends = Array.isArray(obj.backends) ? obj.backends : [];
    const kind = obj.kind === 'image' ? 'image' : 'chat';
    // 成员边界：只保留结构完整的条目；缺字段就当作没有（退回扁平顺序调度）
    const members: RouteMember[] = Array.isArray(obj.members)
      ? (obj.members as unknown[])
          .filter((m): m is Record<string, unknown> => !!m && typeof m === 'object')
          .map(m => ({
            alias: typeof m.alias === 'string' ? m.alias.trim() : '',
            ...(m.kind === 'image' ? { kind: 'image' as const } : {}),
            backends: (Array.isArray(m.backends) ? m.backends : []).filter(
              b => !!b && typeof b === 'object',
            ) as RouteBackend[],
          }))
          .filter(m => m.alias && m.backends.length > 0)
      : [];
    const strategy = normalizeStrategy(obj.strategy);
    entries.push({
      alias,
      kind,
      backends: backends.filter(b => b && typeof b === 'object') as RouteBackend[],
      ...(members.length ? { members } : {}),
      ...(strategy ? { strategy } : {}),
    });
    seen.add(alias);
  }
  // v3 调度参数（原样透传；校验交给 SequenceScheduler 归一化）
  const scheduler =
    raw.scheduler && typeof raw.scheduler === 'object' && !Array.isArray(raw.scheduler)
      ? (raw.scheduler as RoutesFile['scheduler'])
      : undefined;
  const num = (v: unknown, min: number, max: number): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? Math.floor(v) : undefined;
  return {
    port,
    retry,
    scheduling,
    budgetMs,
    scheduler,
    rateRetry: num(raw.rateRetry, 0, 5),
    rateRetryMaxWaitMs: num(raw.rateRetryMaxWaitMs, 200, 60_000),
    connectTimeoutMs: num(raw.connectTimeoutMs, 1000, 300_000),
    firstByteTimeoutMs: num(raw.firstByteTimeoutMs, 1000, 3_600_000),
    routes: entries,
  };
}

/**
 * 图片端点推导：从 chat/completions URL 推导 images 端点。
 *   https://host/v1/chat/completions → https://host/v1/images/generations
 * 兼容已存的裸 /v1、/v1/chat/completions、/v1/completions 形态。
 */
export function deriveImagesUrl(chatUrl: string, kind: 'generations' | 'edits'): string {
  let u = chatUrl.replace(/\/+$/, '');
  u = u.replace(/\/chat\/completions$/, '');
  u = u.replace(/\/completions$/, '');
  // 现在应到 /v1（或没有 /v1）
  if (!/\/v\d+$/.test(u)) u += '/v1';
  return `${u}/images/${kind}`;
}

/**
 * 校验 alias 合法性。
 *
 * @param label 报错时用的名称（默认「别名（alias）」）。
 *   组合成员别名复用同一套规则，只是文案要说「组合成员别名」。
 */
export function validateAlias(alias: string, label = '别名（alias）'): string {
  const a = alias.trim();
  if (!a) throw new UsageError(`${label}不能为空。`);
  if (/\s/.test(a)) throw new UsageError(`别名不能包含空白字符："${a}"。`);
  if (a.length > 96) throw new UsageError('别名过长（最多 96 字符）。');
  return a;
}

/** 写路由表 */
export function writeRoutes(root: string, file: RoutesFile): void {
  ensureDir(dataDir(root));
  writeFileAtomic(routesFile(root), stringifyJson(file, { indent: 2, trailingNewline: true, eol: '\n' }));
}

/**
 * 把组合（combo）合入路由表：**组合整体是一条路由**。
 *   - alias = 组合名（WorkBuddy 里组合就是这一个模型名）
 *   - backends = 全体成员的 sources 按成员顺序扁平化
 *     （成员 1 的整条备用链 → 成员 2 的整条备用链 → …）
 * 已存在的同名 alias 覆盖（组合是最新意图）；
 * 旧版「按成员 alias 各建一条路由」的遗留路由一并清理。
 */
export function mergeComboIntoRoutes(root: string, comboPath: import('../types.js').Profile): RoutesFile {
  const file = readRoutes(root);
  const members = comboPath.combo ?? [];
  const legacy = new Set(members.map(m => m.alias));
  file.routes = file.routes.filter(r => !legacy.has(r.alias) && r.alias !== comboPath.name);
  // 带上当前 target：成员引用的源在哪个 target 的目录下，网关才能精确解析
  const targetId = getActiveTargetId();
  const toBackend = (s: ComboMemberBackend): RouteBackend => ({
    target: targetId,
    profile: s.profile,
    model: s.model,
    // 成员级协议强覆盖：只透传「有声明」的，缺省保持字段不出现，
    // 让网关回落到源/模型/证据推断（旧组合零改动）
    ...(Array.isArray(s.protocols) && s.protocols.length ? { protocols: [...s.protocols] } : {}),
  });
  /**
   * 同时写两份视图：
   *   - members：保留成员边界，智能模式按「成员整条链」切换
   *   - backends：扁平化，顺序调度与旧逻辑完全一致
   * 两份都由同一组 source 生成，不会漂移。
   */
  const memberRoutes: RouteMember[] = members
    .map(m => ({ alias: m.alias, backends: (m.sources ?? []).map(toBackend) }))
    .filter(m => m.backends.length > 0);
  const backends = memberRoutes.flatMap(m => m.backends);
  const strategy = normalizeStrategy(comboPath.strategy);
  if (backends.length > 0) {
    file.routes.push({
      alias: comboPath.name,
      backends,
      ...(memberRoutes.length ? { members: memberRoutes } : {}),
      ...(strategy ? { strategy } : {}),
    });
  }
  file.routes.sort((a, b) => a.alias.localeCompare(b.alias, 'zh-CN'));
  writeRoutes(root, file);
  return file;
}

/** 从路由表移除一组 alias（删除组合成员/组合时同步清理路由） */
export function removeAliasesFromRoutes(root: string, aliases: string[]): RoutesFile {
  const file = readRoutes(root);
  const set = new Set(aliases.map(a => a.trim()));
  file.routes = file.routes.filter(r => !set.has(r.alias));
  writeRoutes(root, file);
  return file;
}

/**
 * 非 WorkBuddy 目标（如 Codex）写入模型清单后，按需补齐网关路由。
 *
 * Codex 的所有模型都指向网关（wire_api=responses），网关按模型名查表转发；
 * 若路由表里没有该模型的条目，请求进来就是 404「未知模型」。
 * 此函数为每个「还没有路由」的模型生成一条自路由（backend = 该模型所在源自身），
 * 已有路由的模型保持不动（用户手工配过的转发链不被覆盖）。
 *
 * 模型 → 所在源的映射由调用方提供（一个模型可能出现在多个源里，取第一个）。
 */
export function ensureRoutesForModels(
  root: string,
  modelToProfile: Map<string, { profile: string; model: string }[]>,
): RoutesFile {
  const file = readRoutes(root);
  const existing = new Map(file.routes.map(r => [r.alias, r]));
  const targetId = getActiveTargetId();
  let changed = false;
  for (const [alias, backendSources] of modelToProfile) {
    const prev = existing.get(alias);

    /**
     * 已有同名路由时怎么办？
     *
     * 这里曾经一律 `continue`，导致一个跨 target 的串台：
     *   WorkBuddy 先给 glm-4 建了路由（target=workbuddy），
     *   之后切到 Codex，Codex 也有同名 glm-4 —— 路由被跳过，
     *   Codex 的请求实际打到了 WorkBuddy 的源和 Key（静默用错凭据）。
     *
     * 修正判据：只有「该路由**完全属于其它 target**」时才重建。
     *   - 属于当前 target → 保留（可能是用户手工配的转发链）
     *   - 混合归属（有当前也有别的）→ 保留（不擅自改用户的链）
     *   - 完全属于别的 target → 重建，因为当前 target 才是正在生效的那个
     *
     * 与 mergeComboIntoRoutes 的语义对齐：组合是「最新意图胜出」，
     * 这里让普通源在跨 target 冲突时也遵循同一原则。
     */
    if (prev) {
      const ownsCurrent = prev.backends.some(b => b.target === targetId || (!b.target && targetId === 'workbuddy'));
      const ownsOnlyOthers =
        prev.backends.length > 0 && prev.backends.every(b => b.target && b.target !== targetId);
      if (ownsCurrent || !ownsOnlyOthers) continue;
    }

    const backends = backendSources
      .filter(b => b.profile && b.model)
      // 带上当前 target：网关解析时精确命中，不靠 readdir 顺序猜同名源
      .map(b => ({ target: targetId, profile: b.profile, model: b.model }));
    if (!backends.length) continue;

    if (prev) {
      // 重建：替换掉那条指向其它 target 的路由
      file.routes = file.routes.filter(r => r.alias !== alias);
    }
    file.routes.push({ alias, backends });
    existing.set(alias, { alias, backends });
    changed = true;
  }
  if (changed) {
    file.routes.sort((a, b) => a.alias.localeCompare(b.alias, 'zh-CN'));
    writeRoutes(root, file);
  }
  return file;
}

/** 新增一条路由；alias 已存在则报错（或 force 覆盖） */
export function addRoute(
  root: string,
  alias: string,
  backends: RouteBackend[],
  options: { force?: boolean; kind?: 'chat' | 'image' } = {},
): RoutesFile {
  const norm = validateAlias(alias);
  const file = readRoutes(root);
  if (file.routes.some(r => r.alias === norm) && !options.force) {
    throw new ConfigError(
      `路由别名已存在：${norm}`,
      '换个别名，或用 --force 覆盖已有路由。',
    );
  }
  if (backends.length === 0) throw new UsageError('至少需要一个后端（--profile <源> --模型ID>）。');
  file.routes = file.routes.filter(r => r.alias !== norm);
  file.routes.push({ alias: norm, kind: options.kind === 'image' ? 'image' : undefined, backends });
  file.routes.sort((a, b) => a.alias.localeCompare(b.alias, 'zh-CN'));
  writeRoutes(root, file);
  return file;
}

/** 删除一条路由；不存在返回 false */
export function removeRoute(root: string, alias: string): boolean {
  const file = readRoutes(root);
  const before = file.routes.length;
  file.routes = file.routes.filter(r => r.alias !== alias.trim());
  if (file.routes.length === before) return false;
  writeRoutes(root, file);
  return true;
}

/** 展开路由表：把 profile/model 引用解析成实际的上游地址与密钥 */
export interface ResolvedBackend {
  profile: string;
  model: string;
  url: string;
  apiKey: string;
  /**
   * 该后端归属的 target（workbuddy / codex …）。
   *
   * 为什么必须带上：健康表与顺序调度的状态键是「后端」，
   * 而 `profile/model` 在不同 target 下**可以重名**。
   * 不带 target 时，WorkBuddy 的 `ds/deepseek-chat` 被限流进冷却，
   * Codex 的同名后端会被一起判为不可用 —— 一个 target 的故障
   * 把另一个 target 的请求全部拖死（静默 502）。
   */
  target?: string;
  /** 解析失败原因（url/密钥缺失、协议不可用等） */
  error?: string;
  /**
   * 该后端可接受的协议清单（有序 = 偏好序）。
   * 空数组 = 未声明（旧数据），转发时按客户端协议直试（零行为变更）；
   * 非空 = 已声明，由转发路径据此判断能否直连/转换。
   *
   * 来源按优先级取**第一个非空**（不合并）：
   *   ① 组合成员的 protocols 强覆盖
   *   ② 源 modelProtocols[model]（模型级声明）
   *   ③ ModelEntry.wireProtocol（非 'auto'）
   *   ④ 源级 protocolSupport（effectiveProtocols）
   *   ⑤ URL 端点证据
   */
  sourceProtocols?: WireProtocol[];
  /** 命中的源 id（有 sourceId 时才有） */
  sourceId?: string;
}

/**
 * 后端的**状态键**：健康表 / 冷却表 / 日志都用它。
 *
 * 必须带 target。只写 `profile/model` 会让两个 target 的同名后端
 * 共用一个状态槽，导致跨 target 的故障传染（见 ResolvedBackend.target 注释）。
 * 没有 target 时退回旧格式，保证旧数据/旧日志的兼容。
 */
export function backendStateKey(b: { target?: string; profile: string; model: string }): string {
  return b.target ? `${b.target}/${b.profile}/${b.model}` : `${b.profile}/${b.model}`;
}

export function resolveBackends(
  root: string,
  backends: RouteBackend[],
  _options: { kind?: 'chat' | 'image'; /** 客户端所需协议（用于选源判定） */ need?: WireProtocol } = {},
): ResolvedBackend[] {
  // 注意：这里始终返回源里保存的 chat url；图片端点推导统一由
  // server.forwardOnce 按 imagesMode 处理（避免双重推导）。
  return backends.map(b => {
    try {
      // ── 优先走源管理层：backend 带 sourceId 时，通过 sourceId 取地址与凭据 ──
      // 注意：这里只做**数据解析**（拿到 url/key + 该后端可接受的协议清单），
      // 协议**决策**（是否可用、要不要转换）留给转发路径，由 translate 层裁决。
      // 这样模型组层仍然不感知协议语义，只多带了一个清单。
      if (b.sourceId) {
        const src = findSource(b.sourceId);
        if (!src) {
          return { profile: b.profile, model: b.model, url: '', apiKey: '', sourceId: b.sourceId, ...(b.target ? { target: b.target } : {}), error: `源 ${b.sourceId} 不存在` };
        }
        // 这条路径没有 ModelEntry（profile/model 只是展示标签），
        // 所以优先级只有 ① 成员 > ② 模型级 > ④ 源级。
        const declared =
          firstDeclared(b.protocols) ??
          modelProtocolsOf(src, b.model) ??
          firstDeclared(effectiveProtocols(src));
        return {
          profile: b.profile || src.label,
          model: b.model,
          url: src.chatUrl,
          apiKey: src.apiKey,
          sourceId: b.sourceId,
          // target 决定状态键（健康/冷却），缺失时按未指定处理而不是猜
          ...(b.target ? { target: b.target } : {}),
          // 保持旧口径：未声明时给 []（「未知」），不是省略字段
          sourceProtocols: declared ?? [],
        };
      }

      // ── 兼容路径：沿用 profile/model 引用（旧数据，行为不变） ──
      // backend.target 存在 → 精确解析该 target 的源，不跨 target 兜底。
      // 两个 target 都有同名源时，这才能明确取到正确那一份。
      const profile = b.target
        ? loadProfileInTarget(root, b.target, b.profile)
        : loadProfile(root, b.profile);
      const entry = profile.models.find(m => m.id === b.model);
      if (!entry) {
        return { profile: b.profile, model: b.model, url: '', apiKey: '', ...(b.target ? { target: b.target } : {}), error: `源「${b.profile}」中没有模型 ${b.model}` };
      }
      if (!entry.url) {
        return { profile: b.profile, model: b.model, url: '', apiKey: '', ...(b.target ? { target: b.target } : {}), error: `模型 ${b.model} 未配置 url` };
      }
      /**
       * URL 端点证据顺带告诉网关「该把什么协议转成什么协议」。
       *
       * 只传 evidence==='url' 的情况（声明由 egress 的 L1 直接读，不必重复传）：
       * 写入层正是拿这个证据决定「这个模型该走网关」，若网关拿不到同一结论，
       * 它只能按 egress 指纹或「按客户端协议直试」去猜——对只支持 chat 的上游，
       * 猜错就是 404，等于写入层的判断白做了。
       */
      const ev = evidenceProtocolsOf(entry);
      // 模型级 / 源级声明：模型条目带了源引用才查得到（旧数据没有 sourceId）
      const src = entry.sourceId ? findSource(entry.sourceId) : undefined;
      const declared =
        firstDeclared(b.protocols) ??
        modelProtocolsOf(src, b.model) ??
        // 'auto' 视同「未声明」——塞进数组会让 decide() 判成「已标记且不支持该协议」→ blocked
        (entry.wireProtocol && entry.wireProtocol !== 'auto' ? [entry.wireProtocol] : undefined) ??
        (src ? firstDeclared(effectiveProtocols(src)) : undefined) ??
        (ev.evidence === 'url' ? firstDeclared(ev.protocols) : undefined);
      return {
        profile: b.profile,
        model: b.model,
        url: entry.url,
        apiKey: String(entry.apiKey ?? ''),
        ...(b.target ? { target: b.target } : {}),
        ...(declared ? { sourceProtocols: declared } : {}),
      };
    } catch (err) {
      return { profile: b.profile, model: b.model, url: '', apiKey: '', ...(b.target ? { target: b.target } : {}), error: (err as Error).message };
    }
  });
}

/**
 * 取第一个「非空」的协议声明。
 *
 * 空数组一律当作「未声明」继续往下落，绝不返回 []：
 * `decide()` 把空清单当「未知 → 直试」，而把非空清单当「已标记」——
 * 若这里错误地返回 []，本应回落到源级标记的后端会变成「什么协议都不支持」。
 */
function firstDeclared(list: WireProtocol[] | undefined | null): WireProtocol[] | undefined {
  return Array.isArray(list) && list.length ? list : undefined;
}

/**
 * 校验整个路由表，返回问题列表（空 = 全部可用）。
 *
 * 增加「歧义」检查：backend 没写 target 而该源名在多个 target 下都存在时，
 * 网关只能靠 readdir 顺序猜，结果不确定——报出来让用户显式指定。
 */
export function lintRoutes(root: string): { alias: string; problems: string[] }[] {
  const file = readRoutes(root);
  const problems: { alias: string; problems: string[] }[] = [];
  const names = new Set(listProfileNames(root).map(n => n.toLowerCase()));
  for (const r of file.routes) {
    const errs: string[] = [];
    if (r.backends.length === 0) errs.push('没有后端');
    for (const b of r.backends) {
      // 未指定 target：该源名若在多个 target 下都有，属歧义引用
      if (!b.target) {
        const hits = findProfileEverywhere(b.profile);
        if (hits.length > 1) {
          errs.push(
            `源「${b.profile}」在多个目标下都存在（${hits.map(h => h.targetId).join('、')}），` +
              `路由未指定 target，解析结果不确定；请补 target 字段`,
          );
        }
      }
      // 有 target 的 backend 用精确检查，没有的沿用当前 target 的清单
      const namesForBackend = b.target
        ? new Set(listProfileNamesInTarget(b.target).map(n => n.toLowerCase()))
        : names;
      if (!namesForBackend.has(b.profile.toLowerCase())) {
        errs.push(`源「${b.profile}」不存在（可用：${[...namesForBackend].join(', ') || '无'}）`);
        continue;
      }
      try {
        const profile = b.target
          ? loadProfileInTarget(root, b.target, b.profile)
          : loadProfile(root, b.profile);
        const m = profile.models.find(x => x.id === b.model);
        if (!m) errs.push(`源「${b.profile}」没有模型 ${b.model}`);
        else if (!m.url) errs.push(`${b.profile}/${b.model} 缺 url`);
        else if (!m.apiKey) errs.push(`${b.profile}/${b.model} 缺 apiKey（匿名上游可忽略）`);
      } catch (err) {
        errs.push((err as Error).message);
      }
    }
    if (errs.length) problems.push({ alias: r.alias, problems: errs });
  }
  return problems;
}

/** 列出某个 target 下的源名（lint 精确检查用） */
function listProfileNamesInTarget(targetId: string): string[] {
  const dir = path.join(targetsDataRoot(), targetId, 'profiles');
  if (!exists(dir)) return [];
  try {
    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => {
        try {
          const data = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) as { name?: unknown };
          return typeof data.name === 'string' && data.name ? data.name : path.basename(f, '.json');
        } catch {
          return path.basename(f, '.json');
        }
      });
  } catch {
    return [];
  }
}

/** 生成指向网关的 models.json 条目列表（bind 用） */
export function buildGatewayModels(file: RoutesFile, port: number): import('../types.js').ModelEntry[] {
  return file.routes.map(r =>
    gatewayEntry(r.alias, port, {
      // 图片模型也统一指向 chat 端点：网关会在 chat 适配层把请求转成 images 调用，
      // WorkBuddy 侧零改动（聊天框里 @ 该模型发 prompt 即可生图）
      supportsImages: r.kind === 'image',
    }),
  );
}

/** 脱敏展示用 */
export function describeBackend(b: ResolvedBackend): string {
  const where = b.error ? b.error : `${b.profile}/${b.model}`;
  return `${where} ${b.url ? `· ${hostOf(b.url)}` : ''} ${b.apiKey ? `· key ${maskKey(b.apiKey)}` : ''}`.trim();
}
