/**
 * 网关服务器：OpenAI 兼容的本地反向代理（v2 调度核心）。
 *
 * 设计原则：**零智能配置 + 运行时自愈**。
 *   - 调度：priority（用户配置顺序，跳过不健康后端）/ round-robin（可选）
 *   - 失败分类重试：瞬时类指数退避重试；速率 429 冷却切源；配额/鉴权长冷却切源
 *   - 预算：全链 budgetMs（默认 60s），耗尽立即最终失败
 *   - 取消传播：客户端断开 → 中止重试循环与上游请求
 *   - 熔断：连续瞬时失败 → open 冷却 → half-open 探测 → 恢复
 *   - 并发：per-backend inflight 信号量（超限排队，超时跳过该后端）
 *   - 可观测：request_id 贯穿、attempt 级日志、/wb-gateway/stats、最终失败诊断头
 *
 * 非目标：协议转换、意图路由、脱敏（WorkBuddy 是 OpenAI 兼容客户端）。
 */

import http from 'node:http';
import { request as httpsRequest } from 'node:https';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readRoutes, resolveBackends, deriveImagesUrl, backendStateKey, DEFAULT_CONNECT_TIMEOUT_MS, DEFAULT_FIRST_BYTE_TIMEOUT_MS, type RouteEntry, type ResolvedBackend } from './routes.js';
import { loadProfile, loadProfileInTarget } from '../profiles.js';
import { gatewayDataDir } from '../paths.js';
import { chatToResponses, ChatToResponsesStreamer } from './responses.js';
import { readRegistry, negotiateProtocol, recordOutcome, hostKeyOf, type WireProtocol, type WireProtocolSetting } from './egress.js';
import { readRules as readRuleTable } from '../translate/rules.js';
import { decide, ruleAllows } from '../translate/decide.js';
import { planPath, type ConversionPath } from '../translate/plan.js';
import { getTranslator } from '../translate/registry.js';
import { convertResponseChain, streamResponseChain } from './response-chain.js';
import { chatToAnthropicResponse, chatChunkToAnthropicEvent, createChatToAnthropicState } from '../translate/converters/anthropic.js';
import { StringDecoder } from 'node:string_decoder';
import { rewriteJsonModel, SseModelRewriter } from './echo.js';
import { judgeJsonBody, judgeSseBuffer, judgeResponseText } from './response-shape.js';
import {
  now, sleep, sleepUnless, type RuntimeConfig,
  DEFAULT_RATE_RETRIES, DEFAULT_RATE_MAX_WAIT_MS,
} from './util.js';
import { deriveProtocolUrl } from './endpoint.js';
import { tryHandleControl } from './control.js';
import { BackendHealthTable, DEFAULT_HEALTH_CONFIG } from './health.js';
import { SequenceScheduler, seqConfigFromRoutes } from './sequence.js';
import { decideSmartRoute, extractFacts, type ClassifierInvoker } from './smart.js';
import { VERSION } from '../version.js';

/** 网关进程启动时刻（模块加载一次；stats 的 startedAt 用它，不是请求时刻） */
const PROCESS_STARTED_AT = new Date().toISOString();

export interface GatewayOptions {
  root: string;
  port?: number;
  host?: string;
  logDir?: string;
}

interface LogLine {
  ts: string;
  rid: string;
  alias: string;
  backend: string;
  status: number;
  ms: number;
  bytes: number;
  /**
   * 这条记录属于哪一类。
   *
   * 日志里混着两种形状：`attempt`（单次上游尝试，有 attempt 段号、无 outcome）
   * 和 `final`（一条请求的最终结论，有 outcome、无 attempt）。早期靠「有没有
   * outcome 字段」去猜，分析脚本一写就得写两套判断。显式标注后可以直接
   * `jq 'select(.kind=="final")'`。
   *
   * 旧日志没有这个字段，按「有 outcome → final，否则 attempt」兼容即可。
   */
  kind?: 'attempt' | 'final';
  attempt?: number;
  outcome?: 'ok' | 'partial' | 'switched' | 'exhausted' | 'aborted' | 'final' | 'cooldown' | 'retry' | 'smart_miss';
  /** 失败原因（**仅失败时写**；成功但经过协议转换请用 via） */
  failed?: string;
  /**
   * 本次请求经过的协议转换链（如 chat→responses）。
   *
   * 为什么不能塞进 failed：日志渲染把 failed 非空一律显示成红色 FAIL()，
   * 转换成功也会被读成失败 —— 用户看到「协议转换生效了」却以为出错。
   */
  via?: string;
  /**
   * 智能路由决策摘要（如 `smart:explicit/image→nano-banana`）。
   *
   * 单独字段而不是塞进 via：via 是协议转换链，二者会同时出现
   * （智能选了图片模型 + 该模型协议不同），混在一起就没法分别展示。
   */
  smart?: string;
}

const LOG_NAME = 'gateway.log';
const MAX_BODY = 64 * 1024 * 1024;

/** 单后端瞬时类重试上限（不含首次，即最多 1+N 次尝试） */
const TRANSIENT_RETRIES = 3;
/** 流式请求心跳间隔（ms）：让客户端知道「还活着」，避免它按无数据超时放弃 */
const HEARTBEAT_MS = Number(process.env.WB_GW_HEARTBEAT_MS) > 0
  ? Math.max(50, Number(process.env.WB_GW_HEARTBEAT_MS))
  : 5_000;
/** 已收到响应头后的空闲保护（ms）：上游半死时断开，别让客户端无限等待 */
const STREAM_IDLE_TIMEOUT_MS = 120_000;
/**
 * SSE 首事件体检的缓冲上限（字节）。
 *
 * 只攒到「第一个完整事件」就定案；攒到上限还没事件边界就放行 ——
 * 宁可漏判，也不能因为看门狗让正常请求卡住。
 */
const SHAPE_PROBE_MAX = 8_192;
/** 图片生成请求超时（ms）：U1.5 实测 ~100s，放宽到 5min 上限 */
const IMAGES_TIMEOUT_MS = 5 * 60_000;
/** 全链默认预算（ms） */
const DEFAULT_BUDGET_MS = 60_000;
const BACKOFF_BASE_MS = 500;
const BACKOFF_MAX_MS = 8_000;
const JITTER = 0.3;
/**
 * 429 没有 Retry-After 时的退避基准（ms）。
 * 比瞬时故障的 500ms 更保守：限流窗口通常是秒级，等 500ms 往往还在窗口里。
 */
const RATE_BACKOFF_BASE_MS = 1_000;
/** 等完 429 还要留多少预算给重试本身（ms），否则等到了也没时间发 */
const RATE_RETRY_RESERVE_MS = 1_500;
/** per-backend inflight 上限 */
const DEFAULT_MAX_INFLIGHT = 6;
const QUEUE_TIMEOUT_MS = 30_000;
/**
 * 单个后端在「还有后续成员」时，至少分到多少预算（ms）。
 *
 * 没有这个下限时，成员一多（比如 5 个后端的组合），每片只剩 12s，
 * 短暂的高延迟就可能把后面本来能活的成员饿死。
 */
const MIN_SLICE_MS = 5_000;
/**
 * 熔断/半开后端作为队尾兜底时，单次探测的预算上限（ms）。
 *
 * 这类后端大概率还是失败，探测的意义只是「万一恢复了」。给它整片预算
 * 会拖慢真正健康的成员，所以单独压一个短上限。
 */
const PROBE_BUDGET_MS = 15_000;

/**
 * 429 等待窗口（key = profile/model）。
 *
 * 没有它，N 个并发请求同时撞 429 会各自等到 Retry-After 结束、在同一秒一起重发，
 * 把刚恢复的窗口再次打满（典型惊群）。这里让「第一个决定等待的请求」占住窗口：
 * 窗口内的其它请求不再排队，直接按失败处理（切下一个成员或返回 429）。
 */
const rateWindows = new Map<string, number>();

function rateWindowBusy(key: string): boolean {
  return (rateWindows.get(key) ?? 0) > Date.now();
}

function markRateWindow(key: string, waitMs: number): void {
  if (rateWindows.size > 512) {
    const t = Date.now();
    for (const [k, until] of rateWindows) if (until <= t) rateWindows.delete(k);
  }
  // +1s 缓冲：覆盖醒来后重发的那一小段时间，避免窗口刚开就被下一批填满
  rateWindows.set(key, Date.now() + waitMs + 1_000);
}

/** 失败分类结果 */
type FailureClass =
  | { kind: 'transient'; status: number; detail: string }
  /**
   * 连接层不可达：端口没人听（ECONNREFUSED）、域名解析不了（ENOTFOUND）、
   * 路由不通（EHOSTUNREACH/ENETUNREACH）。
   *
   * 单独成一类而不是塞进 transient，是因为**重试毫无意义**：等 1 秒、2 秒、
   * 4 秒……地址不会因此活过来。而旧行为把它当瞬时错误重试 10 次，
   * 退避累计把 60s 预算吃干净 —— 于是后面的备用后端连一次机会都没有，
   * 整条 fallback 链被一个死后端拖死（日志里能看到 attempt 8/9/10 一直
   * 打同一个 ECONNREFUSED，最后 502「预算耗尽」，而备用后端全程没被访问）。
   */
  | { kind: 'unreachable'; detail: string }
  | { kind: 'rate'; retryAfterMs?: number; detail: string }
  | { kind: 'quota'; detail: string }
  | { kind: 'auth'; detail: string }
  /**
   * 2xx，但内容不是模型响应（站点横幅 / 2xx 里带 error / 首个事件就是 [DONE]）。
   *
   * 单独成一类而不是塞进 client：这类失败**不是**「配置写错了模型名」，
   * 而是「这个后端压根没回话」，必须换后端、并且要计入熔断与组级冷却
   * （否则每次请求都会先撞它一次、白等一轮）。
   *
   * 也刻意不塞进 transient：重试同一个后端不会让横幅变成回答，
   * 只会把预算烧在同一个坑里。
   */
  | { kind: 'invalid'; status: number; detail: string }
  /**
   * 客户端自己断开（取消请求 / 关了窗口）。
   *
   * 必须与 transient 分开：它不是后端的问题，不能记健康表、不能计熔断 ——
   * 否则用户多点几次「停止」，后端就被自己人推成 open，之后正常请求全被跳过。
   * 主循环拿到这一类会直接放弃本条请求（不再换后端，换了也没人收）。
   */
  | { kind: 'aborted'; detail: string }
  | { kind: 'client'; status: number; detail: string };

/** 这些错误码代表「地址当下就是不可用的」，重试不会改变结果 */
const UNREACHABLE_CODES = new Set([
  'ECONNREFUSED', // 端口没人监听（最常见：后端没启动）
  'ENOTFOUND', // DNS 查不到
  'EAI_AGAIN', // DNS 临时失败
  'EHOSTUNREACH', // 主机不可达
  'ENETUNREACH', // 网络不可达
  'EADDRNOTAVAIL', // 源地址不可用
]);

/**
 * 源未标记协议时的决策：回落到 egress 档案（按 host）+ 模型显式声明。
 *
 * 为什么必须保留这条回落：
 *   egress-registry 里可能已经「观测/嗅探」到该 host 只支持 chat。
 *   如果源没标记就一律直试，就把这套既有能力丢掉了 ——
 *   responses 客户端打到只支持 chat 的中转会直接 404。
 *   这条路径保证「加入源管理层之前的行为」逐字不变。
 */
function decideByEgress(
  clientProtocol: WireProtocol,
  backendUrl: string,
  decl: WireProtocol | 'auto' | undefined,
  registry: ReturnType<typeof readRegistry>,
): ReturnType<typeof decide> {
  const neg = negotiateProtocol(backendUrl, decl, registry, clientProtocol);
  if (neg.protocol === clientProtocol) {
    return { kind: 'passthrough', reason: `${neg.reason}（egress 档案）` };
  }
  // egress 认为上游用别的协议 → 按单跳转换处理
  const path = planPath(clientProtocol, neg.protocol);
  if (!path) {
    return {
      kind: 'blocked',
      reason: `egress 判定上游为 ${neg.protocol}，但没有 ${clientProtocol}→${neg.protocol} 的转换器`,
    };
  }
  return { kind: 'convert', path, reason: `${neg.reason}（egress 档案）` };
}

/**
 * 按转换路径逐跳转换请求 body。
 *
 * 单跳：直接调一次转换器。
 * 多跳：链式调用 —— A→B 的输出作为 B→C 的输入。
 *   例：responses body → (responses→chat) → chat body → (chat→anthropic) → anthropic body
 *
 * 返回 null 表示 body 不是合法 JSON（调用方据此返回 400）。
 * 任何一跳缺转换器时也返回 null —— 规划阶段已经保证路径上的边都存在，
 * 这里再兜一次底（防御注册表被运行时改动）。
 */
/**
 * 为「透传失败」挑一条退路：起点是客户端协议，终点必须**换个协议**。
 *
 * 为什么不能像原来那样把终点写死成 chat：
 *   WorkBuddy 是 chat 客户端。它透传失败时（上游其实只说 responses/anthropic），
 *   `planPath('chat','chat')` 返回零跳路径，转换等于原样重发同一端点，
 *   第二次必然还是 404 —— 表现成「有降级能力，但对最常用的客户端无效」。
 *   终点必须排除客户端协议本身，才有真正的第二条路。
 *
 * 候选顺序：声明清单里出现的其它协议优先（那是已知的候选终点），
 * 其余按 chat > responses > anthropic 补齐；同跳数时先出现者胜。
 * 只返回**一条** —— 连试多个协议会让一次失败放大成三四次请求，
 * 而全都不通时基本可判定不是协议问题。
 */
function planFallbackPath(
  clientProtocol: WireProtocol,
  declared: readonly WireProtocol[],
  allowed?: (from: WireProtocol, to: WireProtocol) => boolean,
): ConversionPath | null {
  const others = (['chat', 'responses', 'anthropic', 'gemini'] as WireProtocol[]).filter(
    p => p !== clientProtocol,
  );
  const ordered = [
    ...others.filter(p => declared.includes(p)),
    ...others.filter(p => !declared.includes(p)),
  ];
  let best: ConversionPath | null = null;
  for (const to of ordered) {
    const p = planPath(clientProtocol, to, allowed);
    if (!p) continue;
    if (!best || p.length < best.length) best = p;
  }
  return best;
}

function convertRequestOnce(
  raw: Buffer,
  path: ConversionPath,
  model: string,
): { body: Buffer; stream: boolean; headers: Record<string, string> } | null {
  if (path.length === 0) return { body: raw, stream: false, headers: {} };

  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }

  let stream = false;
  const headers: Record<string, string> = {};

  for (let i = 0; i < path.hops.length - 1; i++) {
    const from = path.hops[i]!;
    const to = path.hops[i + 1]!;
    const t = getTranslator(from, to);
    if (!t) return null; // 理论上不会发生（规划已校验）
    const conv = t.convertRequest(payload, model);
    payload = conv.payload;
    stream = conv.stream;
    if (conv.headers) Object.assign(headers, conv.headers);
  }

  return { body: Buffer.from(JSON.stringify(payload), 'utf8'), stream, headers };
}

/**
 * 取一条路由「第一个后端的源」声明的 wireProtocol（L1 显式配置）。
 *
 * 组合各成员的声明可能不同；协商以第一个后端为准，逐后端精确协商留给
 * forwardOnce 的失败回退处理（404/405 会降级到转换）。
 */
/**
 * 响应侧转换信封。
 *
 * 历史：这里曾是 responsesCtx / anthropicCtx 两个平行参数，各自绑定「客户端是
 * responses」「客户端是 anthropic」。后果是 chat 客户端无法表达「上游 responses、
 * 客户端 chat」——两个参数都只能是 null，响应会原样回给客户端，格式对不上。
 *
 * 现在只需要回答两个问题：客户端要什么、上游给什么。转换方向就是 upstream → protocol。
 */
interface ClientEnvelope {
  /** 客户端协议（响应要转回的目标） */
  protocol: WireProtocol;
  /** 上游实际返回的协议（响应格式的真相） */
  upstream: WireProtocol;
  /**
   * 请求侧实际走过的协议链：`hops[0]` = 客户端协议，末尾 = 上游协议。
   *
   * 响应侧必须**沿这条链倒着走回来**：responses → chat → anthropic 这种 2 跳
   * 请求，回程要 anthropic → chat → responses，只按「首尾两个协议」查一次
   * 转换器是查不到的（两端之间本来就没有直连转换器）。
   */
  hops: WireProtocol[];
  /** 写进响应体的模型名（通常用路由 alias） */
  model: string;
  /** 客户端是否要流式 */
  stream: boolean;
}

function firstDeclarationOf(route: RouteEntry, root: string): WireProtocolSetting | undefined {
  const b = route.backends?.[0];
  if (!b) return undefined;
  try {
    const profile = b.target
      ? loadProfileInTarget(root, b.target, b.profile)
      : loadProfile(root, b.profile);
    const entry = profile.models.find((m) => m.id === b.model);
    const v = entry?.wireProtocol;
    return typeof v === 'string' ? (v as WireProtocolSetting) : undefined;
  } catch {
    return undefined;
  }
}

export function startGatewayServer(options: GatewayOptions): Promise<http.Server> {
  return new Promise((resolve, reject) => {
    const { root } = options;
    const bootRoutes = readRoutes(root);
    const port = options.port ?? bootRoutes.port;
    const host = options.host ?? '127.0.0.1';
    const logDir = options.logDir ?? path.join(gatewayDataDir(), 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    const logFile = path.join(logDir, LOG_NAME);

    if (bootRoutes.routes.length === 0) {
      reject(new Error('路由表为空：先执行 wb-switch gateway route add 配置至少一条路由。'));
      return;
    }

    const cfgRef = { cfg: resolveRuntimeConfig(bootRoutes) };
    const health = new BackendHealthTable(DEFAULT_HEALTH_CONFIG);
    // 状态落盘：冷却动辄 2.5h，而网关会因装新版/切源/restart 重启，纯内存等于冷却作废
    const seq = new SequenceScheduler({
      ...seqConfigFromRoutes(bootRoutes),
      statePath: path.join(gatewayDataDir(), 'seq-state.json'),
    });
    const rrCursors = new Map<string, number>();

    let lastGoodRoutes: RouteEntry[] = bootRoutes.routes;
    let lastGoodRaw: { retry?: number; scheduling?: unknown; budgetMs?: unknown; routes: RouteEntry[] } = { ...bootRoutes };
    const loadRouteMap = (): { routeMap: Map<string, RouteEntry>; cfg: RuntimeConfig } => {
      try {
        const file = readRoutes(root);
        const map = new Map<string, RouteEntry>();
        for (const r of file.routes) map.set(r.alias, r);
        lastGoodRoutes = file.routes;
        lastGoodRaw = { ...file };
        cfgRef.cfg = resolveRuntimeConfig(file); // budget/scheduling 同步热加载
        seq.updateConfig(seqConfigFromRoutes(file, seq.getConfig())); // v3 调度参数热加载
        return { routeMap: map, cfg: cfgRef.cfg };
      } catch {
        const map = new Map<string, RouteEntry>();
        for (const r of lastGoodRoutes) map.set(r.alias, r);
        return { routeMap: map, cfg: cfgRef.cfg };
      }
    };

    /**
     * 日志轮转状态。
     *
     * appendFileSync 不设上限，长期常驻的网关会把 gateway.log 撑到几十 MB：
     * 一次 `tail` 读进内存就卡，界面上的日志视图也会拖慢。这里做最朴素的
     * 「单文件超阈值就改名轮转、只留 N 份」，足以应对「一个常驻进程跑几个月」。
     *
     * 计数放在内存里（每 N 次写才 stat 一次），避免每条日志都触发 syscall。
     */
    const LOG_MAX_BYTES = Number(process.env.WB_GW_LOG_MAX_BYTES) > 0
      ? Number(process.env.WB_GW_LOG_MAX_BYTES)
      : 8 * 1024 * 1024; // 8MB
    const LOG_KEEP = Number(process.env.WB_GW_LOG_KEEP) > 0
      ? Math.min(20, Number(process.env.WB_GW_LOG_KEEP))
      : 3;
    let logWrites = 0;
    let logBytes = 0;

    /** 启动时摸一下现有大小，别等写到 8MB 才发现文件早就超了 */
    try { logBytes = fs.statSync(logFile).size; } catch { logBytes = 0; }

    const rotateLogIfNeeded = (): void => {
      if (logBytes < LOG_MAX_BYTES) return;
      try {
        // 从最老的往前挪：.2 → .3、.1 → .2、log → .1，超出保留数的自然被覆盖
        for (let i = LOG_KEEP - 1; i >= 1; i--) {
          const from = `${logFile}.${i}`;
          if (fs.existsSync(from)) fs.renameSync(from, `${logFile}.${i + 1}`);
        }
        fs.renameSync(logFile, `${logFile}.1`);
      } catch {
        /* 轮转失败不能影响转发：继续往原文件写就是了 */
      }
      logBytes = 0;
    };

    const writeLog = (line: LogLine) => {
      try {
        /*
         * 自动补 kind：调用点有几十处，逐个改容易漏，而且漏一处就出现
         * 「有的带 kind 有的不带」。统一在这里按形状推断。
         *
         * 判定顺序**必须先看 attempt**：有些 attempt 级记录为了复用渲染
         * 也写了 outcome:'final'（表示「这一发就是个终态错误」），但它们本质
         * 仍是「第 N 次上游尝试」。用 attempt 存在与否区分才准确：
         *   有 attempt 段号 → attempt（单次上游尝试）
         *   否则            → final（一条请求的最终结论 / 心跳统计）
         */
        const kind: 'attempt' | 'final' =
          line.kind ?? (line.attempt !== undefined ? 'attempt' : 'final');
        const text = JSON.stringify({ ...line, kind }) + '\n';
        logBytes += Buffer.byteLength(text);
        // 每 200 条查一次大小，避免每条日志都 stat
        if (++logWrites % 200 === 0) rotateLogIfNeeded();
        fs.appendFileSync(logFile, text);
      } catch {
        /* 日志失败不影响转发 */
      }
    };

    const server = http.createServer((req, res) => {
      void handle(req, res).catch(err => {
        try {
          if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: `wb-gateway: 内部错误：${(err as Error).message}` } }));
          } else {
            res.end();
          }
        } catch { /* ignore */ }
      });
    });

    server.on('error', reject);
    server.listen(port, host, () => {
      const c = cfgRef.cfg;
      console.log(`[wb-gateway] listening on http://${host}:${port} · ${bootRoutes.routes.length} routes · scheduling=${c.scheduling} · retry=${c.transientRetries} · budget=${c.budgetMs}ms · log ${logFile}`);
      resolve(server);
    });

    server.on('close', () => console.log('[wb-gateway] closed'));

    async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
      const rid = crypto.randomUUID().slice(0, 8);
      const started = Date.now();
      const url = req.url ?? '/';
      const { routeMap, cfg } = loadRouteMap();
      /**
       * 智能路由递归深度：分类请求由网关**发给自己**，带 `x-wb-smart-depth: 1`。
       *
       * 只允许深度 0（真正的外部请求）做智能决策。否则「分类模型本身也是个
       * 智能组合」时会无限自调用 —— 一个请求打爆整个进程。
       */
      const smartDepth = Number(req.headers['x-wb-smart-depth']) || 0;

      /**
       * 调前置分类模型：把请求发回本网关。
       *
       * 为什么不直接构造上游请求：分类同样需要协议协商、429 重试、熔断、
       * 并发槽这些能力，重写一套必然与主链路逐渐分叉。发回自己等于
       * 把分类请求变成一条普通请求，所有策略自动生效。
       *
       * 代价是多一次 HTTP 回环（本机 <1ms）和一条独立日志。
       */
      async function invokeClassifier(args: {
        alias: string;
        system: string;
        user: string;
        timeoutMs: number;
      }): Promise<{ text: string; ms: number } | { error: string }> {
        const t0 = Date.now();
        const addr = server.address();
        const actualPort = typeof addr === 'object' && addr ? addr.port : port;
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), Math.max(200, args.timeoutMs));
        try {
          const r = await fetch(`http://127.0.0.1:${actualPort}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-wb-smart-depth': '1' },
            body: JSON.stringify({
              model: args.alias,
              messages: [
                { role: 'system', content: args.system },
                { role: 'user', content: args.user },
              ],
              stream: false,
              temperature: 0,
              max_tokens: 256,
            }),
            signal: ctrl.signal,
          });
          const raw = await r.text();
          if (!r.ok) {
            // 只保留一行摘要：分类失败的原因要能看出是 404（alias 不存在）
            // 还是 401（key 不对），但不该把整个上游错误体塞进主请求日志
            return { error: `HTTP ${r.status}${r.status === 404 ? '（分类模型 alias 不存在）' : ''}` };
          }
          let content = '';
          try {
            const j = JSON.parse(raw) as { choices?: Array<{ message?: { content?: unknown } }> };
            const c = j.choices?.[0]?.message?.content;
            if (typeof c === 'string') content = c;
          } catch {
            /* 非 JSON：交给解析器当纯文本处理 */
          }
          return { text: content || raw, ms: Date.now() - t0 };
        } catch (err) {
          const aborted = (err as Error).name === 'AbortError';
          return { error: aborted ? `超时 ${args.timeoutMs}ms` : (err as Error).message };
        } finally {
          clearTimeout(timer);
        }
      }
      // ── 控制端点（healthz / stats / sequence-reset / models）──
      // 已抽到 gateway/control.ts：同步返回、不碰上游、不写转发日志，
      // 与代理转发是两类东西。
      // meta 里的 startedAt 用网关进程启动时刻（模块加载时记一次），
      // 不是请求时刻 —— 它回答的是「这个网关是什么时候起的」。
      if (
        tryHandleControl(req, res, {
          routeMap,
          cfg,
          health,
          seq,
          meta: { version: VERSION, pid: process.pid, startedAt: PROCESS_STARTED_AT },
        }).handled
      )
        return;

      const isChat = req.method === 'POST' && (url.endsWith('/chat/completions') || url.endsWith('/completions'));
      // Codex 只发 /v1/responses；网关把它翻译成上游的 chat/completions
      const isResponses = req.method === 'POST' && url.endsWith('/responses');
      const isImages = req.method === 'POST' && (url.endsWith('/images/generations') || url.endsWith('/images/edits'));
      /**
       * Claude Code 走 /anthropic/v1/messages。
       * 上游原生 anthropic → 透传；上游只支持 chat → 由 chat↔anthropic 转换器接手。
       */
      const isAnthropic = req.method === 'POST' && url.endsWith('/messages') && url.includes('/anthropic');
      if (!isChat && !isResponses && !isImages && !isAnthropic) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `wb-gateway: 不支持的路径 ${url}` } }));
        return;
      }

      let body: Buffer;
      try {
        body = await readBody(req);
      } catch (err) {
        res.writeHead(413, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `body 读取失败：${(err as Error).message}` } }));
        return;
      }

      let model = '';
      try {
        const parsed = JSON.parse(body.toString('utf8')) as { model?: unknown };
        model = typeof parsed.model === 'string' ? parsed.model : '';
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'body 不是合法 JSON' } }));
        return;
      }

      let route = routeMap.get(model);
      if (!route) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          error: { message: `wb-gateway: 未知模型 "${model}"。可用：${[...routeMap.keys()].sort().join(', ')}` },
        }));
        return;
      }

      /**
       * ── 智能路由：先决定「这次打哪个模型」──
       *
       * 这一步只换 route，不改 body 语义：换完之后协议协商、图片适配、
       * 调度排序、重试熔断全部按**目标路由**继续执行 —— 智能层不复制执行链，
       * 只做一个"选路"的前置动作。这也是它能扩展新策略而不影响稳定性的原因。
       *
       * 客户端看到的 alias 始终是组合名；内部分流对它透明。
       */
      let smartNote = '';
      if (route.strategy?.mode === 'smart' && smartDepth === 0) {
        const fromAlias = route.alias;
        /**
         * 流式请求在决策阶段**还没开流**（开流依赖决策后的 route），
         * 客户端这段时间收不到任何字节。分类超时配得太长会表现成「首字节很慢」，
         * 所以流式场景把分类预算压到 3s 以内 —— 超过这个时间，
         * 用户宁可要一个次优模型，也不愿意盯着空屏。
         */
        const wantStream = (() => {
          try {
            return (JSON.parse(body.toString('utf8')) as { stream?: unknown }).stream === true;
          } catch {
            return false;
          }
        })();
        const effStrategy =
          wantStream && route.strategy.smart
            ? {
                ...route.strategy,
                smart: {
                  ...route.strategy.smart,
                  timeoutMs: Math.min(route.strategy.smart.timeoutMs ?? 2000, 3000),
                },
              }
            : route.strategy;
        try {
          const outcome = await decideSmartRoute({
            strategy: effStrategy,
            route,
            facts: extractFacts(body),
            routeMap,
            invoke: invokeClassifier,
          });
          smartNote = `smart:${outcome.by}${outcome.intent ? `/${outcome.intent}` : ''}→${outcome.target.alias}`;
          console.log(
            `[wb-gateway] ${rid} 智能路由 ${fromAlias} → ${outcome.target.alias} ` +
              `[${outcome.by}] ${outcome.reason} (${outcome.ms}ms)`,
          );
          /**
           * 配置问题（规则目标指向已不存在的路由）会让请求悄悄落到兜底模型上，
           * 表现为「我要图片、它回文字」却没有任何报错。单独打一条 WARN，
           * 让这类"离线漂移"在日志里能被直接搜出来。
           *
           * 同时写进结构化日志（不是只打 stderr）：stderr 归 daemon 的
           * out/err.log，与转发日志分开存放，排查时通常只看后者。
           */
          if (outcome.miss) {
            smartNote += ` (miss:${outcome.target.alias})`;
            console.warn(`[wb-gateway] ${rid} 智能路由配置有问题：${outcome.miss}`);
            writeLog({
              ts: now(), rid, alias: fromAlias, backend: '-', status: 0,
              ms: Date.now() - started, bytes: 0, outcome: 'smart_miss', failed: outcome.miss,
            });
          }
          route = outcome.target;
        } catch (err) {
          // 只有用户显式配了 onError=fail 才会走到这里：宁可报错也不误导流
          const msg = (err as Error).message;
          res.writeHead(502, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            error: { type: 'smart_route_failed', message: `wb-gateway: ${msg}`, rid },
          }));
          writeLog({
            ts: now(), rid, alias: fromAlias, backend: '-', status: 502,
            ms: Date.now() - started, bytes: 0, outcome: 'exhausted', failed: msg,
          });
          return;
        }
      }

      /** 带智能决策标注的日志出口：后续每一行都能看出这次是谁被选中、为什么 */
      const log = (line: LogLine): void => {
        writeLog(smartNote ? { ...line, smart: smartNote } : line);
      };

      // ── 统一协议协商（所有非 chat 入口共用同一条逻辑）──
      // 客户端协议 = 请求路径决定；上游协议 = 源标记 / L1 声明 / L2 指纹 / L3 观测。
      // 只有两者不相交时才转换——上游原生支持时透传，少一次有损转换。
      //
      // 历史问题：responses 和 anthropic 各写一套「查源标记 → 判透传/转换」，
      // 逻辑重复且无法表达多跳（responses→chat→anthropic 做不到）。
      // 现在统一走 translate/decide.ts 的纯函数决策，本处只负责：
      //   1. 问决策       2. 按决策准备 body       3. 记下响应侧要用的上下文
      //
      // 决策对「首后端」做一次（用于准备初始 body）；逐后端会再判一次
      // （见主循环），因为组合成员协议可能不同。
      const clientProtocol: WireProtocol = isResponses ? 'responses' : isAnthropic ? 'anthropic' : 'chat';
      const egressRegistry = readRegistry();
      /** 首后端 url（egress 档案按 host 查询要用；组合成员可能不同，故取第一个） */
      const firstBackendUrl = (() => {
        try {
          return resolveBackends(root, route.backends)[0]?.url ?? '';
        } catch {
          return '';
        }
      })();

      /** 响应侧需要转回客户端协议时非空 */
      let clientEnvelope: ClientEnvelope | null = null;
      /**
       * 透传失败后的降级副本：上游「看起来」支持该协议，实际返回 404/405
       * 或「unknown field」时改走转换重发。两份 body 都预先算好。
       *
       * 每个后端都要重算（不同后端的协议声明可能不同），所以主循环开头会清空，
       * 否则会拿着上一个后端的副本去打新后端。
       */
      let convertFallback: { body: Buffer; envelope: ClientEnvelope; target: WireProtocol } | null = null;

      /**
       * 准备「透传失败 → 换协议重发」的副本。
       *
       * 返回 null = 没有第二条路（其它协议都没转换器，或 body 不是 JSON）。
       * 调用方据此决定是否允许降级 —— 不允许时 forwardOnce 会照常把原始错误
       * 写给客户端，而不是先吞掉再干等着。
       */
      function buildFallback(
        clientBody: Buffer | null,
        proto: WireProtocol,
        declared: readonly WireProtocol[],
        sourceId?: string,
      ): { body: Buffer; envelope: ClientEnvelope; target: WireProtocol } | null {
        if (!clientBody) return null;
        const convPath = planFallbackPath(proto, declared, (a, b) =>
          ruleAllows(readRuleTable().rules, a, b, sourceId),
        );
        if (!convPath) return null;
        const conv = convertRequestOnce(clientBody, convPath, model);
        if (!conv) return null;
        const upstream = convPath.hops[convPath.hops.length - 1]!;
        return {
          body: conv.body,
          envelope: { protocol: proto, upstream, hops: [...convPath.hops], model, stream: conv.stream },
          target: upstream,
        };
      }
      /** 客户端原始 body（per-backend 重新协商时的起点） */
      let originalClientBody: Buffer | null = null;
      /** 客户端协议（供主循环逐后端复判） */
      const needProtocol = clientProtocol;

      /**
       * 哪些请求要参与协议协商？
       *
       * v2.6 起 **chat 客户端也进协商**。此前这里写的是 `isResponses || isAnthropic`，
       * 于是 WorkBuddy（chat）永远不会被转换：模型声明「只支持 responses」也照样直打
       * /chat/completions，拿 404。放开后 chat 成为和其他协议一样的一等输入。
       *
       * 两种请求不参与：
       *   - 图片模型的 chat 请求：它走 adaptChatToImages 改写 body，与协议无关；
       *   - 纯 images 请求：客户端本来就在说 images 协议。
       */
      const negotiateProtocols = (isChat && route.kind !== 'image') || isResponses || isAnthropic;

      if (negotiateProtocols) {
        const fb = (() => {
          try {
            return resolveBackends(root, route.backends)[0] ?? null;
          } catch {
            return null;
          }
        })();
        const srcProtocols = fb?.sourceProtocols ?? [];
        /**
         * 协商优先级：源标记（最精确，按源）> egress 档案（按 host）。
         *
         * 源标记为空 = 未标记（旧数据）→ **必须回落到 egress 判定**，
         * 而不是简单「直试」。因为 egress-registry 里可能已经观测/嗅探到
         * 该 host 只支持 chat —— 那正需要转换。若这里直接透传，
         * 就是丢掉了既有能力（egress 测试会立刻发现）。
         */
        const decl = firstDeclarationOf(route, root);
        const decision =
          srcProtocols.length > 0
            ? decide({
                clientProtocol,
                upstreamProtocols: srcProtocols,
                ...(fb?.sourceId ? { sourceId: fb.sourceId } : {}),
                rules: readRuleTable().rules,
              })
            : clientProtocol === 'chat'
              // chat 客户端 + 无任何声明 = 旧数据 → 直试（**绝不查 egress**）。
              // 查了就会把历史上「观测到该 host 只支持 responses」的结论套到所有
              // chat 流量上，等于给老用户凭空打开转换，属于未声明的行为变更。
              ? decide({ clientProtocol, upstreamProtocols: [], rules: [] })
              : decideByEgress(clientProtocol, firstBackendUrl, decl, egressRegistry);

        originalClientBody = body;

        if (decision.kind === 'passthrough') {
          // 直连：body 原样，响应原样
          // 降级副本不在这里准备：主循环会按**每个后端**的声明分别准备
          // （组合成员的协议可能不同，用首后端的候选终点去试别的后端是错的）
          console.log(`[wb-gateway] ${rid} 协议协商：透传 ${clientProtocol}（${decision.reason}）`);
        } else if (decision.kind === 'convert') {
          const conv = convertRequestOnce(originalClientBody, decision.path, model);
          if (!conv) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'body 不是合法 JSON' } }));
            return;
          }
          body = conv.body;
          clientEnvelope = {
            protocol: clientProtocol,
            upstream: decision.path.hops[decision.path.hops.length - 1]!,
            hops: [...decision.path.hops],
            model,
            stream: conv.stream,
          };
          console.log(`[wb-gateway] ${rid} 协议协商：${decision.reason}`);
        } else {
          // 首后端不可用 ≠ 整个路由不可用（后面可能有原生支持的源），
          // 交给主循环逐后端判定。
          console.log(`[wb-gateway] ${rid} 协议协商：首后端不可用（${decision.reason}），交由 fallback 逐后端判定`);
          // body 仍是客户端原样，属于透传语义；降级副本由主循环按每个后端的
          // 声明分别准备（首后端 blocked 时拿不到它的候选终点）
        }
      }

      // ── 图片模型的 chat 适配：把 chat 请求翻译成 images 请求 ──
      // WorkBuddy 发 chat（messages），网关侧转换：prompt 取最后一条 user 文本，
      // 有图片输入（image_url）则走 edits，否则 generations；
      // images 响应包装回 chat 格式（content = markdown 图链），WorkBuddy 零改动。
      let forwardBody = body;
      let imagesMode: 'generations' | 'edits' | null = null;
      if (route.kind === 'image' && isChat) {
        const adapted = adaptChatToImages(body, route.alias);
        if (typeof adapted === 'string') {
          // 无法适配（如空 prompt）：直接 400，不进转发
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: `wb-gateway: ${adapted}` } }));
          return;
        }
        forwardBody = Buffer.from(JSON.stringify(adapted.payload), 'utf8');
        imagesMode = adapted.mode;
      } else if (route.kind === 'image' && isImages) {
        // 客户端直接发 OpenAI Images 请求：原样透传（只需记录模式）
        imagesMode = url.endsWith('/images/edits') ? 'edits' : 'generations';
        // 响应不做 chat 包装：原样返回
      } else if (route.kind !== 'image' && isImages) {
        // chat 模型收到了 images 请求：透传到该后端的 images 端点（尽力而为）
        imagesMode = url.endsWith('/images/edits') ? 'edits' : 'generations';
      }

      // ── 流式请求：提前开流 + 心跳保活 ──
      // 客户端（WorkBuddy 等）在「一个字节都没收到」时大约 24s 就会放弃，
      // 并把放弃归类成「用户已取消」；而思考型模型/长上下文常常 20~40s 才出首字节。
      // 所以对流式请求先回 200 + SSE 头，并周期发注释心跳（`: keep-alive`），
      // 让客户端知道网关还在等；真实数据一到就停心跳、按原样透传。
      // 代价：开流之后无法再用状态码表达失败，失败统一以 SSE error 事件下发。
      let clientStream = false;
      if (isChat && !imagesMode) {
        try {
          const probe = JSON.parse(forwardBody.toString('utf8')) as { stream?: unknown };
          clientStream = probe.stream === true;
        } catch { /* 解析失败按非流式处理 */ }
      }
      let heartbeat: NodeJS.Timeout | null = null;
      const flow: StreamFlow = {
        opened: false,
        stop() { /* 由 openStream 赋值 */ },
        resume() { /* 同上 */ },
      };
      const beat = (): void => {
        if (heartbeat) return;
        heartbeat = setInterval(() => {
          try {
            if (!res.writableEnded) res.write(': keep-alive\n\n');
          } catch { /* 客户端已走 */ }
        }, HEARTBEAT_MS);
      };
      const openStream = (): void => {
        if (flow.opened || res.headersSent || res.writableEnded) return;
        flow.opened = true;
        try {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no',
            'x-wb-gateway': `rid=${rid},alias=${route.alias},pending=1`,
          });
        } catch {
          return;
        }
        beat();
        flow.stop = () => {
          if (heartbeat) { clearInterval(heartbeat); heartbeat = null; }
        };
        flow.resume = () => {
          if (!flow.opened || res.writableEnded) return;
          beat();
        };
      };

      /**
       * 被协议判定挡下的后端（decision=blocked）。
       *
       * 为什么要单独收集：这类失败与「上游挂了」性质完全不同——请求压根没发出去，
       * 是**配置/能力不匹配**。用户看到的必须是「这个模型不会说 chat，请改协议或换模型」，
       * 而不是笼统的「全部后端失败」。收集起来才能在终态时给出结构化错误。
       */
      const protocolBlocks: ProtocolBlock[] = [];

      /**
       * 终态失败。已开流时不能用状态码，改用 SSE error 事件 + [DONE]，
       * 客户端据此显示错误信息（而不是「用户已取消」）。
       */
      const failFinal = (attempts: string[], reason: string, detail = ''): void => {
        /**
         * 全部后端都是「协议不匹配」时，返回结构化的 protocol_mismatch：
         * 带上客户端协议与每个后端各自支持的协议，界面/CLI 可直接据此提示
         * 「把某个成员的协议改成 X」。
         *
         * 判据是「有 blocked 且没有其它类型的失败」——只要有一个后端是因为
         * 网络/限流失败的，就仍是链路问题，不该谎报成协议问题。
         */
        const onlyProtocolProblem =
          protocolBlocks.length > 0 &&
          attempts.every(a => a.endsWith(':protocol-blocked') || a === 'no-attempt');
        const payload = onlyProtocolProblem
          ? {
              type: 'protocol_mismatch',
              message:
                `wb-gateway: 模型组「${route.alias}」没有可用后端：当前客户端是 ${needProtocol}，` +
                protocolBlocks
                  .map(b => `成员 ${b.profile}/${b.model} 只支持 ${b.protocols.join('/') || '未知'}（${b.reason}）`)
                  .join('；'),
              rid,
              attempts,
              details: {
                clientProtocol: needProtocol,
                route: route.alias,
                backends: protocolBlocks,
              },
            }
          : { type: 'gateway_error', message: `wb-gateway: ${reason}`, rid, attempts, detail };

        if (flow.opened && !res.writableEnded) {
          flow.stop();
          try {
            res.write(`data: ${JSON.stringify({ error: payload })}\n\n`);
            res.write('data: [DONE]\n\n');
          } catch { /* ignore */ }
          try { res.end(); } catch { /* ignore */ }
          return;
        }
        if (onlyProtocolProblem) {
          writeProtocolMismatch(res, payload, attempts, rid);
          return;
        }
        writeFinalFailure(res, rid, route.alias, attempts, reason);
      };

      // ── 客户端取消传播 ──
      /**
       * 请求级取消信号。客户端断开时 abort，所有「还没吐数据的等待」立即结束。
       *
       * 以前只置了 `clientGone` 这个布尔量，睡觉中的请求要睡完才看它一眼，
       * upstream 请求更是完全没有被中止 —— 客户端早就走了，网关还攥着 socket
       * 等上游首字节（实测有 300 秒才释放 inflight 的记录）。这就是「时不时
       * 会漏」的直接来源：并发达上限后，新请求只能排队到 queue-timeout。
       */
      const reqAbort = new AbortController();
      let clientGone = false;
      res.on('close', () => {
        clientGone = true;
        if (heartbeat) { clearInterval(heartbeat); heartbeat = null; }
        // 中途 abort 不能影响已经写完的响应，只在真的没写完时才显得有意义；
        // abort() 本身是幂等的，重复调用无副作用。
        try { reqAbort.abort(); } catch { /* ignore */ }
      });

      const backends = resolveBackends(root, route.backends, { kind: route.kind });
      const usable = backends.filter(b => !b.error);
      if (usable.length === 0) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          error: { message: `wb-gateway: 路由 "${route.alias}" 的后端全部不可用`, detail: backends.map(b => b.error) },
        }));
        return;
      }

      // ── 调度排序 ──
      const ordered = scheduleBackends(route, usable, cfg.scheduling, rrCursors, health);

      // v3：组内全部模型都在冷却期 → 快速失败，不再逐个打已知不可用的源
      if (ordered.length === 0) {
        const remains = usable.map(b => seq.cooldownRemainMs(backendStateKey(b)));
        const cooling = usable.map((b, i) => `${b.profile}/${b.model}:${remains[i]}ms`).join(', ');
        const minRemain = Math.max(1000, Math.min(...remains));
        // 503 + Retry-After：让客户端知道「等多久再来」，而不是盲目重试把冷却又撑爆
        writeFinalFailure(res, rid, route.alias, ['all-cooling'], '组内全部模型均在冷却期（限流保护）', {
          status: 503,
          retryAfterMs: minRemain,
        });
        log({ ts: now(), rid, alias: route.alias, backend: '-', status: 503, ms: Date.now() - started, bytes: 0, outcome: 'exhausted', failed: `all cooling (${cooling})` });
        return;
      }

      // ── 主循环 ──
      // 图片生成是长任务（U1.5 实测 ~100s）：image 路由预算放宽到 IMAGES_TIMEOUT + 余量，
      // 普通请求维持 budgetMs 不变
      const isImageRoute = route.kind === 'image';
      const effectiveBudget = isImageRoute ? Math.max(cfg.budgetMs, IMAGES_TIMEOUT_MS + 30_000) : cfg.budgetMs;
      const deadline = started + effectiveBudget;
      const attemptsLog: string[] = [];
      let lastFailure = '';
      /**
       * 本条请求已经为 429「原地等待」过几次（跨后端累计）。
       *
       * 为什么按请求计而不是按后端计：额度语义是「这条请求最多愿意为限流多等多久」。
       * 若按后端各算各的，5 个成员都 429 就会等 5 次，用户侧延迟不可控。
       */
      let rateWaits = 0;

      /**
       * ── 预算是全链共享的，但必须按成员切片 ──
       *
       * 反例（v2.7.5 及以前）：链头后端一次请求重试 `retry` 轮（默认 3，
       * 有人配成 10），退避 500ms→8s 累计正好吃满 60s 预算。日志特征：
       * 同一个 backend 出现 attempt=1..N 的连续记录，最后一行 `switched
       * (give-up)`，紧接着整链 `exhausted: budget` —— **后面的成员一次
       * 都没被完整打过**。
       *
       * 更隐蔽的后果：链头能攒满异常组进入冷却，而排在后面的成员永远只
       * 捡到链头吃剩的零碎时间、攒不满组阈值 → **永远不会冷却**，位置固定
       * 在队头继续吃预算，形成自锁循环。
       *
       * 所以：每个健康成员分到「剩余预算 ÷ 剩余成员数」的一份，且不低于
       * MIN_SLICE_MS。用它同时约束首字节超时和重试次数，任何一个成员都
       * 吃不掉别人的那份。
       */
      const sliceOf = (idx: number): number => {
        const remain = Math.max(0, deadline - Date.now());
        const rest = ordered.length - idx;
        if (rest <= 1) return remain; // 末位成员吃掉剩下的全部
        return Math.max(MIN_SLICE_MS, Math.floor(remain / rest));
      };

      // 流式请求在真正开始转发前开流（此后的等待都有心跳兜着）
      if (clientStream) openStream();

      for (let i = 0; i < ordered.length; i++) {
        if (clientGone) {
          log({ ts: now(), rid, alias: route.alias, backend: '-', status: 0, ms: Date.now() - started, bytes: 0, outcome: 'aborted', failed: 'client closed' });
          return;
        }
        if (Date.now() > deadline) {
          attemptsLog.push('budget-exhausted');
          failFinal(attemptsLog, `预算 ${cfg.budgetMs}ms 耗尽`);
          log({ ts: now(), rid, alias: route.alias, backend: '-', status: 503, ms: Date.now() - started, bytes: 0, outcome: 'exhausted', failed: 'budget' });
          return;
        }

        const backend = ordered[i]!;
        // 状态键必须带 target：不同 target 的同名后端不能共用健康/冷却槽
        const bKey = backendStateKey(backend);
        const isLast = i === ordered.length - 1;

        /**
         * 换后端时把心跳接回来。
         *
         * 上一个后端一旦吐了真实数据就会 stop() 停心跳（避免注释行插进半行
         * JSON 中间）；如果那一包被判成「不是模型响应」，请求转给下一个后端，
         * 期间客户端一个字节都收不到 —— 又是「用户已取消」。
         */
        flow.resume();

        /**
         * ── 逐后端协议判定 ──
         * 组合里各成员的协议能力可能不同：第一个只支持 chat、第二个原生 anthropic。
         * 不能拿首后端的结论套到所有后端上，否则会漏掉原生路径或误报不可用。
         *
         * 每个后端都重新走一次统一决策（同一个 decide），并按**该后端**的路径
         * 重新准备 body —— 不同后端可能要转到不同协议。
         * blocked 视同该后端失败，continue 走既有 fallback。
         */
        let backendBody = forwardBody;
        let backendEnvelope = clientEnvelope;
        /**
         * 该后端实际要打的上游协议（决定请求打到 /chat/completions 还是 /messages）。
         * 未标记协议/透传时是 chat（backend.url 的默认形态）；
         * 转换后则是路径终点协议。
         */
        let backendTargetProtocol: WireProtocol = 'chat';
        /** 本后端是否走透传（envelope 为空即响应原样回传） */
        let backendPassthrough = backendEnvelope === null;
        // 降级副本按后端单独准备：上一轮的副本终点未必适配这个后端
        convertFallback = null;

        if (originalClientBody) {
          const bProtocols = backend.sourceProtocols ?? [];
          if (bProtocols.length) {
            const bDec = decide({
              clientProtocol: needProtocol,
              upstreamProtocols: bProtocols,
              ...(backend.sourceId ? { sourceId: backend.sourceId } : {}),
              rules: readRuleTable().rules,
            });

            if (bDec.kind === 'blocked') {
              attemptsLog.push(`${bKey}:protocol-blocked`);
              protocolBlocks.push({
                profile: backend.profile,
                model: backend.model,
                protocols: [...bProtocols],
                reason: bDec.reason,
              });
              lastFailure = `protocol-blocked: ${bDec.reason}`;
              continue;
            }

            if (bDec.kind === 'passthrough') {
              // 该后端原生支持客户端协议：原始 body，响应不做格式转换
              backendBody = originalClientBody;
              backendEnvelope = null;
              backendPassthrough = true;
              // 透传到非 chat 入口时，端点也要跟着换（如 anthropic 客户端打 anthropic 源）
              backendTargetProtocol = needProtocol === 'chat' ? 'chat' : needProtocol;
            } else {
              const conv = convertRequestOnce(originalClientBody, bDec.path, model);
              if (!conv) {
                attemptsLog.push(`${bKey}:convert-failed`);
                lastFailure = 'convert-failed: body 不是合法 JSON';
                continue;
              }
              backendBody = conv.body;
              backendEnvelope = {
                protocol: needProtocol,
                upstream: bDec.path.hops[bDec.path.hops.length - 1]!,
                hops: [...bDec.path.hops],
                model,
                stream: conv.stream,
              };
              backendPassthrough = false;
              // 端点按路径终点协议推导（多跳时终点可能不是 chat）
              backendTargetProtocol = bDec.path.hops[bDec.path.hops.length - 1]!;
            }
          }

          /**
           * 该后端未声明协议 → 按客户端协议直试（与首轮协商同一口径）。
           *
           * 端点必须跟着客户端协议走：默认值 'chat' 会让 anthropic 客户端把
           * /messages 形状的 body 发到 /chat/completions。上游要么 404，
           * 要么按 chat 解析出一个空消息 —— 表现为「请求通了但回复是空的」。
           */
          {
            if (!bProtocols.length) backendTargetProtocol = needProtocol;
          }

          /**
           * 透传（含「该后端未声明协议」）时准备换协议退路。
           *
           * 这是 chat 客户端唯一的自愈机会：WorkBuddy 发 chat、上游其实只说
           * responses，直打 /chat/completions 必然 404；有副本就能在同一次请求内
           * 改成 chat→responses 重发，用户无感。以前副本终点被写死成 chat，
           * chat 客户端等于没有退路。
           */
          if (backendPassthrough) {
            convertFallback = buildFallback(originalClientBody, needProtocol, bProtocols, backend.sourceId);
          }
        }

        health.tryEnterHalfOpen(bKey);
        if (!health.acquireProbeSlot(bKey)) {
          attemptsLog.push(`${bKey}:probing`);
          continue;
        }

        /**
         * 探测名额与并发槽位必须成对归还，且要覆盖**所有**退出路径。
         *
         * 原来的写法只在 ok / final / clientGone 三条路径 releaseProbeSlot，
         * 而「正常失败 → 切下一个后端」走的是 fallthrough —— 这条最常见的路径
         * 上 probing 永远留在 true。此后该后端每次都被 isAvailable 判成不可用，
         * 一条路由的成员逐个失效，最终所有后端都被跳过：请求空转满 60 秒预算
         * 后报 503（日志特征正是 backend:"-"、ms≈60045、outcome:"exhausted"）。
         */
        let gotSlot = false;
        /**
         * 本后端可用的截止时间。默认等于全链 deadline，拿到并发槽位后按
         * 「剩余预算 ÷ 剩余成员数」收窄 —— 见上方 sliceOf 的说明。
         * 声明在 try 之外，finally 里要用它归还名额。
         */
        let backendDeadline = deadline;
        try {
          gotSlot = await acquireInflight(health, bKey, deadline, reqAbort.signal);
          if (!gotSlot) {
            attemptsLog.push(`${bKey}:queue-timeout`);
            continue;
          }

          /**
           * 待探测后端（熔断到期 / half-open）只给一次短探测，不重试、不占整片预算。
           * 它大概率还是坏的，把重试次数和预算花在它身上等于把后面健康成员饿死。
           */
          const probingBackend = !health.isHealthy(bKey);
          const isLastBackend = i === ordered.length - 1;
          if (probingBackend) {
            backendDeadline = Math.min(deadline, Date.now() + PROBE_BUDGET_MS);
          } else if (!isLastBackend) {
            backendDeadline = Math.min(deadline, Date.now() + sliceOf(i));
          }

          const maxAttempts = probingBackend ? 1 : 1 + cfg.transientRetries;
          let attemptFailure = '';
          /** 本次后端是否还有「透传 → 换协议转换」的降级机会 */
          let canFallbackToConvert = backendEnvelope === null && convertFallback !== null;
          let usedBody = backendBody;
          let usedEnvelope = backendEnvelope;

          for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            if (clientGone) break;
            // 用本后端的切片截止时间，而不是全链 deadline：否则链头会吃掉整片预算
            if (Date.now() >= backendDeadline) break;

            /**
             * 429 闸门：只有「末位后端 + 还有等待额度」才允许原地等。
             * 有备胎时 allow=false，forwardOnce 会照原逻辑交回主循环切下一个（零延迟）。
             */
            const rateGate = {
              allow: isLast && rateWaits < cfg.rateRetries,
              maxWaitMs: cfg.rateMaxWaitMs,
              /*
               * 用本后端的切片截止时间而不是全链 deadline：
               * 首字节超时、429 原地等待都会以它为上界，避免某个后端在
               * 自己的切片已经用完时还继续占用全链预算。
               */
              deadline: backendDeadline,
              // 上游没给 Retry-After 时的兜底等待：1s → 2s → 4s，±20% 抖动防惊群
              prepWaitMs: Math.round(RATE_BACKOFF_BASE_MS * 2 ** rateWaits * (1 + (Math.random() * 2 - 1) * 0.2)),
              key: bKey,
            };
            const result = await forwardOnce(req, usedBody, backend, res, isLast, rid, route.alias, started, attempt, log, {
              imagesMode,
              wrapAsChat: route.kind === 'image' && isChat,
              alias: route.alias,
            }, usedEnvelope, flow, maxAttempts, backendTargetProtocol, canFallbackToConvert, rateGate, reqAbort.signal);
            if (result.outcome === 'ok') {
              if (result.partial) {
                /*
                 * 部分交付：失败已由 forwardOnce 记进健康表（stream 类）。
                 * 这里**不能**再 recordOk —— 一次成功会把连续失败清零、把熔断
                 * 直接关上，"流断在半路"就永远学不到任何东西。
                 */
                attemptsLog.push(`${bKey}:partial`);
                return;
              }
              health.recordOk(bKey, Date.now() - started);
              seq.recordOk(bKey, rid); // v3：成功清连续异常（组记录保留）；rid 去重与失败侧口径一致
              attemptsLog.push(`${bKey}:ok`);
              // 探测名额不在这里还：外层 finally 统一归还，避免再有路径漏掉
              // 被动观测：记录该后端**实际**说成的协议（透传=客户端协议，转换=路径终点）。
              // 早前这里写死 'responses' : 'chat'，与实际协议脱钩，会把只支持 anthropic
              // 的上游记成 chat，污染 egress 档案。
              recordOutcome(hostKeyOf(backend.url), backendTargetProtocol, 'ok');
              return;
            }
            // ── 429 原地等待重试 ──
            // forwardOnce 已判定「值得等」（次数/时长/预算三关都过），这里只负责睡。
            // 不记 seq：等到就成功的限流不该算进「连续异常」（否则会误推到组冷却）；
            // 但 health 要记 —— 它确实限流过，并发请求不该在这段时间继续扑上去。
            if (result.waitMs && result.waitMs > 0) {
              if (result.failure) recordFailureToHealth(health, bKey, result.failure);
              rateWaits++;
              attemptsLog.push(`${bKey}:rate-wait-${Math.round(result.waitMs)}ms`);
              // 可取消等待：客户端已断开就立刻放弃，别把槽位睡满
              if (!(await sleepUnless(result.waitMs, reqAbort.signal))) break;
              attempt--; // 429 等待不消耗瞬时重试额度
              continue;
            }
            // ── 透传降级：端点其实不存在（或字段对不上）时换协议重发 ──
            // 404/405 或 400「unknown field」是协议类信号，不是模型/网络问题，
            // 改走转换重发一次（同一后端，不消耗调度额度）。
            if (canFallbackToConvert && result.failure) {
              const fc0 = result.failure;
              if (isProtocolIshFailure(fc0) && !flow.opened) {
                canFallbackToConvert = false;
                const failedProto = backendTargetProtocol;
                usedBody = convertFallback!.body;
                usedEnvelope = convertFallback!.envelope;
                /**
                 * 降级后上游协议变了：透传时用的是客户端协议（端点也按它推导），
                 * 改走转换后终点是路径末端（chat / responses / anthropic 都可能）。
                 * 不同步这一项，重发会继续打旧端点，第二次仍然 404 ——
                 * 客户端只会看到「降级等于没做」。
                 */
                backendTargetProtocol = convertFallback!.envelope.upstream;
                attemptsLog.push(`${bKey}:passthrough-failed→${convertFallback!.target}`);
                /**
                 * 记的是「透传实际失败的那个协议」，不是转换终点。
                 * 记反会把上游真正支持的能力标成不可用：responses 客户端打
                 * /responses 拿 404，却把 chat 记成不支持，之后所有 chat 请求
                 * 都会被错误地转走。
                 */
                recordOutcome(hostKeyOf(backend.url), failedProto, 'protocol-unsupported');
                attempt--; // 降级不算一次瞬时重试
                continue;
              }
            }
            // ── 失败记账（必须早于 final 返回）──
            // final 分支是「最后一个后端失败，错误已透传给客户端」，它同样是一次真实失败；
            // 早期实现把它 return 在记账之前，导致单后端路由（占多数）与每个路由的末位后端
            // 永远不会累计异常、永远不会冷却——保护形同虚设。
            const fc = result.failure!;
            attemptFailure = `${fc.kind}:${fc.detail}`;
            /**
             * 客户端取消：立刻收尾，别换后端 —— 换了也没人收结果。
             *
             * 也**不记健康表**：这不是后端的错。早期把这类并进 transient，
             * 用户连点几次「停止」就能把正常后端推成 open。
             */
            if (fc.kind === 'aborted') {
              attemptsLog.push(`${bKey}:aborted`);
              log({ ts: now(), rid, alias: route.alias, backend: bKey, status: 0, ms: Date.now() - started, bytes: 0, outcome: 'aborted', failed: 'client closed' });
              return;
            }
            recordFailureToHealth(health, bKey, fc);
            // v3：非客户端错误（429/限流/5xx/超时等真实异常）才计连续异常；
            // 400/404 多半是模型名错配，重试没意义，但也不该烧掉组额度。
            // rid 去重：同一请求的多轮重试只计一次，避免 retry=N 把阈值放大 N 倍。
            if (fc.kind !== 'client') {
              const seqr = seq.recordFail(bKey, rid);
              if (seqr.enteredCooldown) {
                attemptsLog.push(`${bKey}:cooldown-${seq.getConfig().cooldownMs}ms`);
                log({ ts: now(), rid, alias: route.alias, backend: bKey, status: 0, ms: Date.now() - started, bytes: 0, outcome: 'cooldown', failed: `连续异常达 ${seq.getConfig().groupThreshold} 组，冷却 ${Math.round(seq.getConfig().cooldownMs / 60000)} 分钟` });
              }
            }
            /*
             * 熔断探测连败升级（v2.7.6）：half-open 探测连败到阈值时，
             * 健康表会置起升级 latch。在这里消费：直接给顺序调度记 1 组，
             * 让「真死了的源」跳过攒组过程、尽快进入小时级冷却。
             *
             * 消费放在 recordFail 之后：同一次失败两边都要记账 ——
             * 常规失败按请求去重计数，升级组是「熔断周期的证据」，口径不同不冲突。
             */
            if (health.consumeEscalation(bKey)) {
              seq.recordEscalation(bKey);
              attemptsLog.push(`${bKey}:probe-escalated`);
              log({ ts: now(), rid, alias: route.alias, backend: bKey, status: 0, ms: Date.now() - started, bytes: 0, outcome: 'cooldown', failed: `熔断探测连败达阈值，记 1 组（升级）` });
            }

            if (result.outcome === 'final') {
              attemptsLog.push(`${bKey}:${result.detail ?? 'final'}`);
              return; // 最终失败已回复客户端（名额由外层 finally 归还）
            }

            // 非瞬时类：不重试本后端，立即切换
            if (fc.kind !== 'transient') {
              attemptsLog.push(`${bKey}:${fc.kind}`);
              break;
            }
            // 瞬时类还有次数：退避后重试
            if (attempt < maxAttempts && !clientGone && Date.now() < backendDeadline) {
              const delay = backoffMs(attempt);
              /*
               * 退避后如果已经越过本后端的切片上界，就不要再睡了 —— 提前收工
               * 把剩下的预算留给后面的成员。这是「链头吃光预算」最直接的堵口：
               * 睡下去必有下一次尝试，那次尝试必然超出切片。
               */
              if (Date.now() + delay >= backendDeadline) break;
              // 可取消退避：客户端已走就别再睡
              if (!(await sleepUnless(Math.min(delay, Math.max(0, backendDeadline - Date.now())), reqAbort.signal))) break;
            }
          }

          if (clientGone) {
            log({ ts: now(), rid, alias: route.alias, backend: bKey, status: 0, ms: Date.now() - started, bytes: 0, outcome: 'aborted', failed: 'client closed' });
            return;
          }

          if (!isLast) {
            log({
              ts: now(), rid, alias: route.alias, backend: bKey, status: 0,
              ms: Date.now() - started, bytes: 0, outcome: 'switched',
              failed: `give-up (${attemptFailure}) → next`,
            });
          }
          lastFailure = attemptFailure;
        } finally {
          /**
           * 两个名额都在这里还，且顺序无关：endInflight 只减计数，
           * releaseProbeSlot 只是把 probing 置 false。
           *
           * `gotSlot` 为 false 说明并发槽位压根没拿到，不能减 —— 否则会把
           * 别人在跑的请求的占用也扣掉，信号量就此失真。
           */
          if (gotSlot) health.endInflight(bKey);
          health.releaseProbeSlot(bKey);
        }
      }

      failFinal(attemptsLog.length ? attemptsLog : ['no-attempt'], lastFailure || 'all backends failed');
      log({ ts: now(), rid, alias: route.alias, backend: '-', status: 502, ms: Date.now() - started, bytes: 0, outcome: 'exhausted', failed: lastFailure });
    }

    // ─────────────────────────── 转发一次 ───────────────────────────

    interface ForwardResult {
      outcome: 'ok' | 'final' | 'retry';
      failure?: FailureClass;
      detail?: string;
      /** 429 原地重试：主循环需要先等这么久再重发同一后端 */
      waitMs?: number;
      /**
       * 部分交付：上游流中途断了，客户端只收到半截内容。
       *
       * 语义上算「这次没拿到完整回答」，所以上层不能再调 `recordOk` ——
       * 否则会把 forwardOnce 内部刚记下的 `recordFail('stream')` 当场抹掉，
       * 表现为「流断了但成功率还是 100%」。
       */
      partial?: boolean;
    }

    /** 一个「因协议不匹配而被挡下」的后端（终态错误里回给客户端） */
    interface ProtocolBlock {
      profile: string;
      model: string;
      /** 该后端声明支持的协议（空 = 未声明，通常不会走到 blocked） */
      protocols: WireProtocol[];
      /** 判定理由（来自 decide） */
      reason: string;
    }

    /** 提前开流后的状态句柄（流式请求才有） */
    interface StreamFlow {
      opened: boolean;
      stop: () => void;
      /**
       * 重新开始心跳。换后端时必须调用：真实数据一到就 stop() 停心跳，
       * 但若那一包被判定为「不是模型响应」，请求会转给下一个后端 ——
       * 这段时间客户端一个字节都收不到，会再次掉进「用户已取消」。
       */
      resume: () => void;
    }

    interface ImagesContext {
      /** 本请求应打到 images 的哪个端点（null = 普通 chat 转发） */
      imagesMode: 'generations' | 'edits' | null;
      /** 成功后是否把 images 响应包装成 chat completions 格式（chat 适配用） */
      wrapAsChat: boolean;
      alias: string;
    }

    async function forwardOnce(
      req: http.IncomingMessage,
      body: Buffer,
      backend: ResolvedBackend,
      res: http.ServerResponse,
      isLast: boolean,
      rid: string,
      alias: string,
      started: number,
      attempt: number,
      writeLog: (l: LogLine) => void,
      imagesCtx?: ImagesContext,
      /**
       * 响应侧转换信封：非空表示『上游给的是 envelope.upstream，客户端要 envelope.protocol』。
       * 两个协议相同时调用方应传 null（纯透传，响应零干预）。
       */
      clientEnvelope?: ClientEnvelope | null,
      streamFlow?: StreamFlow,
      maxAttempts = 1,
      /**
       * 上游实际使用的协议（转换后的目标协议）。
       * 单跳/多跳转换后可能是 anthropic —— 此时请求要打到 /messages，
       * 而不是 backend.url 里默认的 /chat/completions。
       */
      upstreamProtocol?: WireProtocol,
      /**
       * 还有「降级为转换」这张牌时置 true：协议类失败（404/405/字段不认识）
       * **不要**立刻写给客户端，交回主循环换协议重发。
       *
       * 为什么必须这样：最后一个后端失败时 forwardOnce 会直接把上游错误透传给客户端
       * 并 end()，之后主循环再做降级已经无处可写 —— 客户端拿到的是 404，
       * 而降级其实成功了。表现为「降级能力形同不存在」。
       */
      deferClientError = false,
      /**
       * 429 等待重试的闸门（由主循环算好后传入）。
       *
       * 为什么放在参数里而不是在这里判断：是否「还有备胎」、还剩几次等待额度、
       * 全局预算还剩多少，都只有主循环知道；forwardOnce 只负责在闸门允许时
       * 把等待毫秒数交回去（`waitMs`），真正 sleep 由主循环做。
       */
      rateGate?: { allow: boolean; maxWaitMs: number; deadline: number; prepWaitMs: number; key: string },
      /**
       * 客户端取消信号。
       *
       * 一旦 abort：立刻 destroy 上游请求并 finish —— 不等首字节超时。
       * 少了这一步，客户端走了网关还攥着 socket，inflight 槽位要等到
       * first-byte / read timeout 才还（实测出现过 300 秒），并发一满
       * 后续请求就全排在 queue-timeout 上，用户侧表现为「莫名卡住」。
       */
      abortSignal?: AbortSignal,
    ): Promise<ForwardResult> {
      // 图片请求：端点从 chat url 换成 images/generations|edits
      let target = new URL(backend.url);
      const isTls = target.protocol === 'https:';
      if (imagesCtx?.imagesMode) {
        target = new URL(deriveImagesUrl(backend.url, imagesCtx.imagesMode));
      } else if (upstreamProtocol && upstreamProtocol !== 'chat') {
        // 非 chat 上游：把 /chat/completions 换成该协议的真实端点
        target = new URL(deriveProtocolUrl(backend.url, upstreamProtocol));
      } else if (!upstreamProtocol || upstreamProtocol === 'chat') {
        /**
         * 裸域名补齐 chat 端点。
         *
         * 真实踩坑：源里 url 只填了 `https://api-inference.modelscope.cn`，
         * 于是 chat 请求 POST 到了站点根路径，对方回 **200 + 一段欢迎语**。
         * 状态码是 200，但内容根本不是回答（客户端显示「Model returned no
         * valid response」，界面显示「用户已取消」）。
         *
         * 只在「没有路径」时补：/v1、/openai/v1 这类自定义前缀原样保留，
         * 用户填的完整端点更是一个字都不碰。
         */
        if (target.pathname === '' || target.pathname === '/') {
          target = new URL(`${target.origin}/chat/completions`);
        }
      }
      const backendLabel = `${backend.profile}/${backend.model}`;
      // 日志用可读 label；状态键带 target（见 backendStateKey 注释）
      const bKey = backendStateKey(backend);
      /** 客户端侧已经用 SSE 开了流：状态码已发出，失败只能用 error 事件表达 */
      const streamOpened = !!streamFlow?.opened;

      /** 已开流时的失败下发：停心跳 → 写 SSE error 事件 → [DONE] */
      const sendStreamError = (status: number, body: string): void => {
        streamFlow?.stop();
        let msg = body;
        try {
          const j = JSON.parse(body) as { error?: { message?: unknown } };
          if (typeof j?.error?.message === 'string') msg = j.error.message;
        } catch { /* 非 JSON：保留原文 */ }
        try {
          res.write(`data: ${JSON.stringify({ error: { message: `wb-gateway: 上游 ${status}：${String(msg).slice(0, 500)}`, type: 'upstream_error', rid } })}\n\n`);
          res.write('data: [DONE]\n\n');
          res.end(); // 终态：必须收尾，否则客户端会一直等（就是「卡住不返回」）
        } catch { /* 客户端已走 */ }
      };

      let outBody: Buffer;
      try {
        const parsed = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
        parsed.model = backend.model;
        outBody = Buffer.from(JSON.stringify(parsed), 'utf8');
      } catch {
        outBody = body;
      }

      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        const key = k.toLowerCase();
        if (['host', 'authorization', 'content-length', 'connection', 'transfer-encoding', 'keep-alive', 'accept-encoding'].includes(key)) continue;
        if (typeof v === 'string') headers[key] = v;
        else if (Array.isArray(v)) headers[key] = v.join(', ');
      }
      headers['content-type'] = String(req.headers['content-type'] ?? 'application/json');
      headers['content-length'] = String(outBody.length);
      if (backend.apiKey) headers['authorization'] = `Bearer ${backend.apiKey}`;

      return new Promise<ForwardResult>(resolvePromise => {
        let settled = false;
        // ── 时间预算分两段 ──
        // 建连慢 = 后端不可达，快速换源；首字节慢 = 模型在思考，必须耐心等。
        // 早期把两者合成一个 15s 的 socket 超时，慢模型会被当失败掐掉，
        // 客户端等不到任何字节就显示「用户已取消」。
        let phaseTimer: NodeJS.Timeout | null = null;
        const clearPhase = (): void => {
          if (phaseTimer) { clearTimeout(phaseTimer); phaseTimer = null; }
        };
        const rt = cfgRef.cfg;
        const isImages = !!imagesCtx?.imagesMode;
        const connectMs = isImages ? IMAGES_TIMEOUT_MS : rt.connectTimeoutMs;
        /**
         * 首字节预算要**同时**受全局 deadline 约束。
         *
         * 原来只看 firstByteTimeoutMs（默认 45s，用户配到 120s）：一个后端在
         * 预算只剩 3 秒时开始思考，仍会等满 120s —— 客户端早就该拿到 503 了，
         * 却在第 60 秒之后才被发现超预算。日志里 `ms≈60045` 且 `backend:"-"`
         * 的空转记录，一部分就是这么来的。
         *
         * 取「本段超时」与「距离 deadline 还剩多少」的较小值，保证不超总预算。
         */
        const remainingBudget = Math.max(1_000, (rateGate?.deadline ?? Date.now() + rt.firstByteTimeoutMs) - Date.now());
        const firstByteMs = isImages
          ? IMAGES_TIMEOUT_MS
          : Math.min(rt.firstByteTimeoutMs, remainingBudget);
        const armFirstByte = (): void => {
          clearPhase();
          phaseTimer = setTimeout(() => {
            phaseTimer = null;
            upstreamReq.destroy(new Error(`first-byte timeout ${firstByteMs}ms`));
          }, firstByteMs);
        };
        phaseTimer = setTimeout(() => {
          phaseTimer = null;
          upstreamReq.destroy(new Error(`connect timeout ${connectMs}ms`));
        }, connectMs);

        const finish = (r: ForwardResult) => {
          clearPhase();
          detachAbort();
          if (!settled) { settled = true; resolvePromise(r); }
        };

        /**
         * 客户端取消 → 立刻断上游。
         *
         * 用 destroy 而不是 abort()：我们需要它走 upstreamReq 的 'error' 路径之外
         * 的一条确定分支（直接 finish），否则错误会被当成普通网络失败记进健康表，
         * 把「用户自己取消」算成后端故障，白白推高熔断。
         */
        const onAbort = (): void => {
          if (settled) return;
          try { upstreamReq.destroy(); } catch { /* ignore */ }
          finish({ outcome: 'retry', failure: { kind: 'aborted', detail: 'client closed' } });
        };
        const detachAbort = (): void => {
          abortSignal?.removeEventListener('abort', onAbort);
        };
        if (abortSignal) {
          if (abortSignal.aborted) { onAbort(); return; }
          abortSignal.addEventListener('abort', onAbort, { once: true });
        }

        const upstreamReq = (isTls ? httpsRequest : http.request)(
          {
            protocol: target.protocol as 'http:' | 'https:',
            hostname: target.hostname,
            port: target.port || (isTls ? 443 : 80),
            path: target.pathname + target.search,
            method: req.method,
            headers,
          },
          upstreamRes => {
            clearPhase(); // 已经拿到响应头：首字节预算到此为止，剩余时间交给流式传输
            // 流式阶段的空闲保护：上游半死时别让客户端永远挂着
            // （心跳只能向客户端证明网关还活着，证明不了上游还活着）
            upstreamReq.setTimeout(STREAM_IDLE_TIMEOUT_MS, () => {
              upstreamReq.destroy(new Error(`stream idle timeout ${STREAM_IDLE_TIMEOUT_MS}ms`));
            });
            // 响应结束就撤掉空闲计时，避免它在 keep-alive 复用的 socket 上误伤下一个请求
            upstreamRes.on('close', () => upstreamReq.setTimeout(0));
            const status = upstreamRes.statusCode ?? 502;
            const retryAfter = parseRetryAfter(upstreamRes.headers['retry-after']);

            /**
             * 2xx 但内容不是模型响应 → 当作这个后端失败，交回主循环换下一个。
             *
             * 关键前提：**还没往客户端写过真实数据**（最多只有 `: keep-alive`
             * 注释行，客户端会忽略）。所以这里可以安全地不写、直接递归换后端；
             * 一旦写了第一字节，就只能硬着头皮把垃圾交给客户端。
             */
            const rejectInvalid = (why: string, seenBytes: number): void => {
              streamFlow?.stop();
              try { upstreamRes.destroy(); } catch { /* ignore */ }
              writeLog({
                ts: now(), rid, alias, backend: backendLabel, status,
                ms: Date.now() - started, bytes: seenBytes, attempt,
                failed: `invalid-response: ${why}`,
              });
              finish({ outcome: 'retry', failure: { kind: 'invalid', status, detail: why } });
            };

            // 先「偷看」错误体再决定消费方式：
            //   失败（非 2xx）→ 缓存整个 body 后分类处理
            //   成功（2xx）→ 不缓冲，直接流式透传（不能在 end 之后再挂监听）
            if (status < 200 || status >= 300) {
              const chunks: Buffer[] = [];
              upstreamRes.on('data', (c: Buffer) => chunks.push(c));
              upstreamRes.on('end', () => {
                const errBody = Buffer.concat(chunks).toString('utf8');
                const fc = classifyFailure(status, errBody, retryAfter);

                /**
                 * ── 429 限流：值得等就原地等，不值得就交给原逻辑 ──
                 *
                 * 为什么只在 isLast 时等：后面还有成员时，切过去是**零延迟**的。
                 * 干等 Retry-After 会把「换个 key 立刻能通」拖成秒级卡顿 —— 这是
                 * 纯亏损。只有走到最后一位、没得切了，等待才是唯一出路。
                 *
                 * 三道闸门缺一不可：
                 *   - 次数：一条请求最多等 cfg.rateRetries 次（默认 1）
                 *   - 时长：Retry-After 超过 rateMaxWaitMs 就不等（等 30s 不如快失败）
                 *   - 预算：等完还要留 1.5s 给重试本身，否则等到了也没时间发
                 * 没有 Retry-After 时按 1s→2s→4s 退避并带 ±20% 抖动，避免同批
                 * 客户端在同一秒集体重试（惊群会把限流窗口再次打满）。
                 *
                 * quota 型 429（余额不足 / Retry-After > 60s）在 classifyFailure
                 * 里已经归为 'quota'，进不到这里 —— 欠费等待是纯浪费。
                 */
                if (fc && fc.kind === 'rate' && rateGate?.allow && !rateWindowBusy(rateGate.key)) {
                  const want = fc.retryAfterMs !== undefined && fc.retryAfterMs > 0
                    ? fc.retryAfterMs
                    : rateGate.prepWaitMs;
                  if (want <= rateGate.maxWaitMs && Date.now() + want + RATE_RETRY_RESERVE_MS <= rateGate.deadline) {
                    // 占住窗口：并发请求看到它就直接按失败处理，不再排队一起醒来
                    markRateWindow(rateGate.key, want);
                    writeLog({
                      ts: now(), rid, alias, backend: backendLabel, status,
                      ms: Date.now() - started, bytes: 0, attempt,
                      outcome: 'retry', via: `429 → 等 ${want}ms 后重试（无备胎可切）`,
                    });
                    finish({ outcome: 'retry', failure: fc, waitMs: want });
                    return;
                  }
                }

                // 本后端是否还有重试价值：
                //   - 非最后后端：直接把失败交给主循环去切下一个（原有行为）
                //   - 最后/唯一后端：只有「瞬时类 + 仍有重试次数」才原地重试。
                //     早期实现是 `!isLast` 才 retry，导致最后一个后端一次都不重试，
                //     retry 配置对单后端路由（占多数）完全无效——瞬时抖动本来能救回来。
                const canRetryHere = !!fc && (!isLast || (fc.kind === 'transient' && attempt < maxAttempts));
                if (fc && canRetryHere) {
                  writeLog({
                    ts: now(), rid, alias, backend: backendLabel, status,
                    ms: Date.now() - started, bytes: 0, attempt,
                    failed: `${fc.kind}${fc.detail ? ': ' + fc.detail : ''}`,
                  });
                  finish({ outcome: 'retry', failure: fc });
                  return;
                }

                if (fc && deferClientError && isProtocolIshFailure(fc)) {
                  // 还能降级：先别写客户端，让主循环换成转换后的 body 重发同一后端
                  writeLog({
                    ts: now(), rid, alias, backend: backendLabel, status,
                    ms: Date.now() - started, bytes: 0, attempt,
                    failed: `defer-to-convert:${fc.kind}${fc.detail ? ':' + fc.detail : ''}`,
                  });
                  finish({ outcome: 'retry', failure: fc });
                  return;
                }

                if (fc) {
                  // isLast 且失败：透传原始错误 + 诊断头（已开流则改发 error 事件）
                  if (streamOpened) {
                    sendStreamError(status, errBody);
                  } else {
                    try {
                      res.setHeader('x-wb-gateway', `rid=${rid},attempts=${attempt},backend=${backendLabel},class=${fc.kind}`);
                      res.writeHead(status, { 'Content-Type': String(upstreamRes.headers['content-type'] ?? 'application/json') });
                      res.end(errBody || JSON.stringify({ error: { message: `upstream ${status}` } }));
                    } catch { /* ignore */ }
                  }
                  writeLog({
                    ts: now(), rid, alias, backend: backendLabel, status,
                    ms: Date.now() - started, bytes: Buffer.byteLength(errBody), attempt,
                    outcome: 'final', failed: `${fc.kind}`,
                  });
                  finish({ outcome: 'final', failure: fc, detail: `${fc.kind}(${status})` });
                  return;
                }

                // 不可分类的非 2xx（理论到这里都是 fail 类）：透传
                if (streamOpened) {
                  sendStreamError(status, errBody);
                } else {
                  try {
                    res.writeHead(status, { 'Content-Type': String(upstreamRes.headers['content-type'] ?? 'application/json') });
                    res.end(errBody);
                  } catch { /* ignore */ }
                }
                finish({ outcome: 'ok' });
              });
              return;
            }

            // ── 成功（2xx）：按需处理 ──
            if (imagesCtx?.wrapAsChat) {
              // chat 适配：缓存整个 images 响应，包装成 chat completions 后返回
              const chunks: Buffer[] = [];
              upstreamRes.on('data', (c: Buffer) => chunks.push(c));
              upstreamRes.on('end', () => {
                const raw = Buffer.concat(chunks).toString('utf8');
                const wrapped = wrapImagesAsChat(raw, imagesCtx.alias, rid);
                try {
                  res.writeHead(200, { 'Content-Type': 'application/json' });
                  res.end(wrapped);
                } catch { /* ignore */ }
                writeLog({ ts: now(), rid, alias, backend: backendLabel, status, ms: Date.now() - started, bytes: Buffer.byteLength(raw), outcome: 'ok', failed: imagesCtx.imagesMode ?? undefined });
                finish({ outcome: 'ok' });
              });
              upstreamRes.on('error', err => {
                try {
                  res.writeHead(502, { 'Content-Type': 'application/json' });
                  res.end(JSON.stringify({ error: { message: `wb-gateway: 图片上游中断：${err.message}`, rid } }));
                } catch { /* ignore */ }
                finish({ outcome: 'ok' });
              });
              return;
            }

            // ── anthropic 客户端：把上游 chat 响应翻译回 anthropic 格式 ──
            // 与 responses 分支同构，只是目标协议不同（转换器来自 translate/converters）。
            if (clientEnvelope?.protocol === 'anthropic' && clientEnvelope.upstream === 'chat') {
              const chunks: Buffer[] = [];
              upstreamRes.on('data', (c: Buffer) => chunks.push(c));
              upstreamRes.on('end', () => {
                const raw = Buffer.concat(chunks).toString('utf8');
                // 转换前先确认上游真的回了话：横幅会被转成一堆空事件，
                // 客户端看到的是「通了但回复是空的」，比报错更难查
                const shape = judgeResponseText(raw);
                if (!shape.ok) { rejectInvalid(shape.why, Buffer.byteLength(raw)); return; }
                try {
                  if (clientEnvelope.stream) {
                    // chat SSE chunk → anthropic SSE 事件
                    const st = createChatToAnthropicState();
                    let out = '';
                    for (const line of raw.split(/\r?\n/)) {
                      const t = line.trim();
                      if (!t.startsWith('data:')) continue;
                      const payload = t.slice(5).trim();
                      if (!payload || payload === '[DONE]') continue;
                      try {
                        out += chatChunkToAnthropicEvent(JSON.parse(payload) as Record<string, unknown>, String(alias), st);
                      } catch {
                        /* 跳过坏 chunk */
                      }
                    }
                    res.writeHead(200, {
                      'Content-Type': 'text/event-stream; charset=utf-8',
                      'Cache-Control': 'no-cache',
                      Connection: 'keep-alive',
                    });
                    res.end(out + 'event: message_stop\ndata: {"type":"message_stop"}\n\n');
                  } else {
                    const chat = JSON.parse(raw) as Record<string, unknown>;
                    const anth = chatToAnthropicResponse(chat, String(alias));
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify(anth));
                  }
                } catch (err) {
                  res.writeHead(502, { 'Content-Type': 'application/json' });
                  res.end(JSON.stringify({ type: 'error', error: { type: 'upstream_error', message: (err as Error).message } }));
                }
                finish({ outcome: 'ok' });
              });
              upstreamRes.on('error', (err: Error) => {
                try {
                  if (!res.headersSent) {
                    res.writeHead(502, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ type: 'error', error: { type: 'upstream_error', message: err.message } }));
                  }
                } catch { /* ignore */ }
                finish({ outcome: 'ok' });
              });
              return;
            }

            // ── responses 客户端：把上游 chat 响应翻译回 responses 格式 ──
            if (clientEnvelope?.protocol === 'responses' && clientEnvelope.upstream === 'chat') {
              const chunks: Buffer[] = [];
              upstreamRes.on('data', (c: Buffer) => chunks.push(c));
              upstreamRes.on('end', () => {
                const raw = Buffer.concat(chunks).toString('utf8');
                const shape = judgeResponseText(raw);
                if (!shape.ok) { rejectInvalid(shape.why, Buffer.byteLength(raw)); return; }
                if (process.env.WB_GW_DEBUG) {
                  // eslint-disable-next-line no-console
                  console.error(
                    `[responses-debug] stream=${clientEnvelope.stream} bytes=${raw.length} head=${JSON.stringify(raw.slice(0, 120))}`,
                  );
                }
                try {
                  if (clientEnvelope.stream) {
                    // 上游是 chat SSE：逐行解析并转成 responses 事件
                    const streamer = new ChatToResponsesStreamer(String(alias));
                    let out = '';
                    let sawSse = false;
                    for (const line of raw.split(/\r?\n/)) {
                      const t = line.trim();
                      if (!t.startsWith('data:')) continue;
                      sawSse = true;
                      const payload = t.slice(5).trim();
                      if (!payload || payload === '[DONE]') continue;
                      try {
                        out += streamer.feed(JSON.parse(payload) as Record<string, unknown>);
                      } catch {
                        /* 跳过坏 chunk */
                      }
                    }
                    // 上游忽略了 stream 参数、直接返回普通 JSON：这里补偿，
                    // 用同一条响应喂给 streamer 生成完整事件序列
                    if (!sawSse) {
                      try {
                        const chat = JSON.parse(raw) as Record<string, unknown>;
                        const choices = Array.isArray(chat.choices)
                          ? (chat.choices as Record<string, unknown>[])
                          : [];
                        const msg = (choices[0]?.message ?? {}) as Record<string, unknown>;
                        streamer.feed({
                          choices: [
                            {
                              delta: {
                                content: typeof msg.content === 'string' ? msg.content : '',
                                tool_calls: msg.tool_calls,
                              },
                            },
                          ],
                        });
                        out += streamer.end(chat.usage as Record<string, unknown> | undefined);
                      } catch {
                        out += streamer.end();
                      }
                    } else {
                      out += streamer.end();
                    }
                    res.writeHead(200, {
                      'Content-Type': 'text/event-stream; charset=utf-8',
                      'Cache-Control': 'no-cache',
                      Connection: 'keep-alive',
                    });
                    res.end(out);
                  } else {
                    const chat = JSON.parse(raw) as Record<string, unknown>;
                    const conv = chatToResponses(chat, String(alias));
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify(conv));
                  }
                } catch (err) {
                  try {
                    res.writeHead(502, { 'Content-Type': 'application/json' });
                    res.end(
                      JSON.stringify({
                        error: { message: `wb-gateway: 协议转换失败：${(err as Error).message}`, rid },
                      }),
                    );
                  } catch { /* ignore */ }
                }
                writeLog({
                  ts: now(), rid, alias, backend: backendLabel, status,
                  ms: Date.now() - started, bytes: Buffer.byteLength(raw),
                  outcome: 'ok', via: 'responses',
                });
                finish({ outcome: 'ok' });
              });
              upstreamRes.on('error', err => {
                try {
                  res.writeHead(502, { 'Content-Type': 'application/json' });
                  res.end(JSON.stringify({ error: { message: `wb-gateway: 上游中断：${err.message}`, rid } }));
                } catch { /* ignore */ }
                finish({ outcome: 'ok' });
              });
              return;
            }

            // ── 通用回程转换：把上游响应沿协议链倒着转回客户端协议 ──
            //
            // 为什么需要这一段：上面两个分支是「上游 chat → 客户端非 chat」的硬编码实现。
            // 反过来（WorkBuddy 发 chat、模型只支持 responses/anthropic）此前根本没有入口，
            // 响应会原样回给 chat 客户端，格式对不上；2 跳路径（responses→chat→anthropic）
            // 更是连查一次转换器都查不到。这里交给 response-chain 沿 hops 逐跳回程。
            if (clientEnvelope && clientEnvelope.upstream !== clientEnvelope.protocol) {
              // 先探一次「这条回程链有没有断」：没有就明确报错，别把上游格式原样喷给客户端
              const chainOk = clientEnvelope.hops
                .slice(0, -1)
                .every((from, i) => Boolean(getTranslator(from, clientEnvelope!.hops[i + 1]!)));
              if (!chainOk) {
                const msg =
                  `网关缺少 ${clientEnvelope.hops.join('→')} 回程所需的响应转换器，` +
                  '无法把上游响应还原成客户端要求的格式';
                try {
                  if (!res.headersSent) {
                    res.writeHead(502, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: { type: 'protocol_mismatch', message: `wb-gateway: ${msg}`, rid } }));
                  } else {
                    res.write(`data: ${JSON.stringify({ error: { type: 'protocol_mismatch', message: `wb-gateway: ${msg}`, rid } })}\n\ndata: [DONE]\n\n`);
                    res.end();
                  }
                } catch { /* ignore */ }
                writeLog({
                  ts: now(), rid, alias, backend: backendLabel, status, ms: Date.now() - started,
                  bytes: 0, outcome: 'final', failed: 'no-response-translator',
                });
                finish({ outcome: 'ok' });
                return;
              }
              const chunks: Buffer[] = [];
              upstreamRes.on('data', (c: Buffer) => chunks.push(c));
              upstreamRes.on('end', () => {
                const raw = Buffer.concat(chunks).toString('utf8');
                /**
                 * 流式请求的 SSE 头早就发出去了（openStream：给客户端保活用），
                 * 此时**不能**再 writeHead —— 会抛 ERR_HTTP_HEADERS_SENT，被下面的
                 * catch 吞掉后既不写正文也不结束响应，客户端表现为「卡住不返回」。
                 * 已开流时只需停心跳、把转换好的 SSE 文本写出去。
                 */
                const headersSentAlready = streamOpened || res.headersSent;
                try {
                  const out = clientEnvelope.stream
                    ? streamResponseChain(raw, clientEnvelope.hops, String(alias))
                    : JSON.stringify(
                        convertResponseChain(
                          JSON.parse(raw) as Record<string, unknown>,
                          clientEnvelope.hops,
                          String(alias),
                        ) ?? {},
                      );
                  if (out === null) throw new Error(`回程链不通：${clientEnvelope.hops.join('→')}`);
                  streamFlow?.stop();
                  if (clientEnvelope.stream) {
                    if (!headersSentAlready) {
                      res.writeHead(200, {
                        'Content-Type': 'text/event-stream; charset=utf-8',
                        'Cache-Control': 'no-cache',
                        Connection: 'keep-alive',
                      });
                    }
                    res.end(out);
                  } else {
                    if (!headersSentAlready) res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(out);
                  }
                } catch (err) {
                  const msg = `wb-gateway: 协议转换失败：${(err as Error).message}`;
                  try {
                    if (headersSentAlready) {
                      // 头已发：只能用 SSE error 事件表达，且必须收尾
                      res.write(`data: ${JSON.stringify({ error: { type: 'protocol_mismatch', message: msg, rid } })}\n\ndata: [DONE]\n\n`);
                      res.end();
                    } else {
                      res.writeHead(502, { 'Content-Type': 'application/json' });
                      res.end(JSON.stringify({ error: { type: 'protocol_mismatch', message: msg, rid } }));
                    }
                  } catch { /* ignore */ }
                }
                writeLog({
                  ts: now(), rid, alias, backend: backendLabel, status,
                  ms: Date.now() - started, bytes: Buffer.byteLength(raw), outcome: 'ok',
                  via: clientEnvelope.hops.join('→'),
                });
                finish({ outcome: 'ok' });
              });
              upstreamRes.on('error', err => {
                try {
                  if (!res.headersSent) {
                    res.writeHead(502, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: { message: `wb-gateway: 上游中断：${err.message}`, rid } }));
                  } else {
                    res.write(`data: ${JSON.stringify({ error: { message: `wb-gateway: 上游中断：${err.message}`, rid } })}\n\ndata: [DONE]\n\n`);
                    res.end();
                  }
                } catch { /* ignore */ }
                finish({ outcome: 'ok' });
              });
              return;
            }

            // ── 普通 chat：默认纯透传；仅当「响应 model 需要改写」时做最小干预 ──
            // 客户端（WorkBuddy / Codex）把响应体里的 model 当作「这条回答出自哪个模型」。
            // 上游回显的是后端真实模型名，一旦别名≠后端名（组合 / 网关别名 / 回退命中
            // 另一个源），界面就会显示成另一个模型，看起来像被偷偷换了模型。
            // 因此这种情况下把 model 改写成 alias；真实后端走 x-wb-gateway 头与日志。
            const ctype = String(upstreamRes.headers['content-type'] ?? '').toLowerCase();
            const isSse = ctype.includes('text/event-stream');
            const isJson = ctype.includes('application/json');
            // 已提前开流（SSE 头已发）：上游若无视 stream 返回整包 JSON，必须包成 SSE 事件，
            // 否则客户端按 SSE 解析会直接报错。
            const wrapJsonAsSse = streamOpened && isJson;
            const echoAlias = alias !== String(backend.model) ? alias : null;
            const echoJson = !streamOpened && !!echoAlias && isJson;
            const echoSse = !!echoAlias && isSse;

            // 真实数据要来了：先停心跳，避免注释行插进上游的半行数据中间
            if (streamOpened) streamFlow?.stop();

            const outHeaders: Record<string, string | string[]> = {};
            for (const [k, v] of Object.entries(upstreamRes.headers)) {
              const key = k.toLowerCase();
              if (['connection', 'transfer-encoding', 'keep-alive'].includes(key)) continue;
              // 整包改写后长度不再等于上游长度：交给 Node 用 chunked 重新算
              if (key === 'content-length' && (upstreamRes.headers['transfer-encoding'] || echoJson || wrapJsonAsSse)) continue;
              outHeaders[key] = v as string | string[];
            }
            // 状态码/响应头**延迟到第一字节真正要写出去时**再发。
            // 不能提前发：2xx 也可能是横幅，那时 headers 已经出门，换后端就只能
            // 在 200 里塞别的东西（客户端看到的是「200 + 一段错误 JSON」）。
            let headersFlushed = streamOpened;
            const flushHeaders = (): void => {
              if (headersFlushed) return;
              headersFlushed = true;
              try {
                // 名字被改写过时留一条诊断头：客户端只看到 alias，真实后端在这里/日志里
                if (echoAlias) res.setHeader('x-wb-gateway', `rid=${rid},backend=${backendLabel},alias=${alias}`);
                res.writeHead(status, outHeaders);
              } catch { /* ignore */ }
            };

            let bytes = 0;
            let streamFailed = false;
            /** 已被判成「不是模型响应」：后续的 end/error/close 都不能再写客户端 */
            let rejected = false;
            const sse = echoSse ? new SseModelRewriter(echoAlias!) : null;
            const decoder = sse ? new StringDecoder('utf8') : null;
            const jsonChunks: Buffer[] = [];
            /**
             * JSON 整包必须缓冲：既为了改写 model，也为在写给客户端之前
             * 判断「这到底是不是一个回答」—— 有些源对任何请求都回
             * 200 + 一段站点说明（见 response-shape.ts 的注释）。
             */
            const buffering = echoJson || wrapJsonAsSse || isJson;

            const writeOut = (buf: Buffer): void => {
              try {
                const out = sse ? sse.push(decoder!.write(buf)) : buf;
                if (out.length) {
                  flushHeaders();
                  if (!res.write(out)) upstreamRes.pause(); // 背压
                }
              } catch { upstreamRes.pause(); }
            };

            /**
             * SSE 首事件体检：先攒、看清楚了再放行。
             *
             * 为什么不能边收边写：横幅一旦作为第一条 `data:` 发出去，客户端
             * 就已经把它当成回答开始渲染了，再换后端也只能追加在后面 ——
             * 表现为「回答里混进一段欢迎语」或者「没有有效响应」。
             */
            const probe: Buffer[] = [];
            let probed = !isSse;

            upstreamRes.on('data', (chunk: Buffer) => {
              bytes += chunk.length;
              // 需要整包才能改写/包装/体检（否则 JSON 会被切成半截写出去）
              if (buffering) { jsonChunks.push(chunk); return; }
              if (!probed) {
                probe.push(chunk);
                const v = judgeSseBuffer(Buffer.concat(probe).toString('utf8'), SHAPE_PROBE_MAX);
                if (v.state === 'wait') return;
                if (v.state === 'bad') {
                  rejected = true;
                  rejectInvalid(v.why ?? '首事件不是模型响应', bytes);
                  return;
                }
                probed = true;
                for (const b of probe) writeOut(b);
                probe.length = 0;
                return;
              }
              writeOut(chunk);
            });
            res.on('drain', () => upstreamRes.resume());
            upstreamRes.on('end', () => {
              if (rejected) return;
              try {
                if (buffering) {
                  const raw = Buffer.concat(jsonChunks).toString('utf8');
                  const v = judgeJsonBody(raw);
                  if (!v.ok) {
                    rejected = true;
                    rejectInvalid(v.why, bytes);
                    return;
                  }
                  const body = echoAlias ? rewriteJsonModel(raw, echoAlias) : raw;
                  flushHeaders();
                  if (wrapJsonAsSse) res.write(`data: ${body}\n\ndata: [DONE]\n\n`);
                  else res.write(body);
                  res.end();
                } else {
                  // 一个完整事件都没等到就结束了：把攒下的原样放出去，别丢数据
                  if (!probed) {
                    const text = Buffer.concat(probe).toString('utf8');
                    if (!text.trim()) {
                      rejected = true;
                      rejectInvalid('空响应流', bytes);
                      return;
                    }
                    for (const b of probe) writeOut(b);
                    probe.length = 0;
                    probed = true;
                  }
                  if (sse) {
                    // 冲掉被 TCP 切断的末尾半行 + 解码器残留的多字节字符
                    const tail = sse.flush() + decoder!.end();
                    if (tail) { flushHeaders(); res.write(tail); }
                  }
                  flushHeaders();
                  res.end();
                }
              } catch { /* ignore */ }
              /*
               * 流式收尾：`streamFailed` 表示「上游中途断了」，但客户端仍然收到了
               * 已写出的那部分内容 —— 旧实现一律记 `outcome:'ok'`，于是日志里出现
               * `{"outcome":"ok","failed":"stream error: aborted","ms":639710}` 这种
               * 自相矛盾的记录，成功率被虚高掩盖。
               *
               * 现在把交付结果如实带回去：成功判定改为同时看 `ok` 与 `failed` 为空。
               * 注意**仍然返回 ok**（不切换后端）—— 流已经发出去了，重放会重复内容。
               */
              if (streamFailed) {
                health.recordFail(bKey, 'stream', 'mid-stream');
                writeLog({
                  ts: now(), rid, alias, backend: backendLabel, status, ms: Date.now() - started, bytes,
                  outcome: 'partial', failed: 'stream interrupted mid-delivery',
                });
                finish({ outcome: 'ok', partial: true });
              } else {
                writeLog({ ts: now(), rid, alias, backend: backendLabel, status, ms: Date.now() - started, bytes, outcome: 'ok' });
                finish({ outcome: 'ok' });
              }
            });
            upstreamRes.on('error', err => {
              if (rejected) return;
              streamFailed = true;
              // 流已开始：不可重放。SSE 补发显式 error 事件后断流
              try {
                const isSSE = String(upstreamRes.headers['content-type'] ?? '').includes('text/event-stream');
                if (isSSE && !res.writableEnded) {
                  res.write(`data: ${JSON.stringify({ error: { message: `wb-gateway: 上游流中断：${err.message}`, rid } })}\n\n`);
                }
                res.end();
              } catch { /* ignore */ }
              health.recordFail(bKey, 'stream', err.message);
              writeLog({
                ts: now(), rid, alias, backend: backendLabel, status, ms: Date.now() - started, bytes,
                outcome: 'partial', failed: `stream error: ${err.message}`,
              });
              finish({ outcome: 'ok', partial: true }); // 已尽力交付，不切换；partial 让上层不记成功
            });
            // 客户端断开：停止透传（中止上游流）
            res.on('close', () => {
              if (!res.writableEnded) {
                streamFailed = true;
                try { upstreamRes.destroy(); } catch { /* ignore */ }
              }
            });
          },
        );

        // 连接建立后，把计时从「建连预算」切到「首字节预算」
        upstreamReq.on('socket', sock => {
          if (sock.connecting) sock.once('connect', armFirstByte);
          else armFirstByte();
        });

        upstreamReq.on('error', err => {
          const msg = err instanceof Error ? err.message : String(err);
          const code = (err as NodeJS.ErrnoException).code ?? '';
          writeLog({
            ts: now(), rid, alias, backend: backendLabel, status: 0,
            ms: Date.now() - started, bytes: 0, attempt, failed: `network: ${msg}`,
          });
          // 连接层不可达 → 不重试，立刻让主循环切下一个后端（见 FailureClass 注释）
          finish({
            outcome: 'retry',
            failure: UNREACHABLE_CODES.has(code)
              ? { kind: 'unreachable', detail: msg }
              : { kind: 'transient', status: 0, detail: msg },
          });
        });

        upstreamReq.end(outBody);
      });
    }

    // ─────────────────────────── 辅助 ───────────────────────────

    function scheduleBackends(
      route: RouteEntry,
      usable: ResolvedBackend[],
      scheduling: 'priority' | 'round-robin',
      cursors: Map<string, number>,
      ht: BackendHealthTable,
    ): ResolvedBackend[] {
      // v3 顺序调度：严格按组内配置顺序；冷却中/限流的模型剔除，避免反复打不可用源
      const seqOrdered = seq.order(usable, b => backendStateKey(b));
      if (seqOrdered.length === 0) return []; // 全部冷却：调用方快速失败
      // 先按熔断状态分层，两种调度模式共用这一层：
      //   - healthy：可正常调度（closed，或 half-open 还有探测名额）
      //   - degraded：熔断/冷却中，不打头阵，但保留为队尾兜底
      //
      // 以前 round-robin 分支完全跳过这一步，熔断 open 的后端照样被轮到，
      // 等于「轮转模式没有熔断保护」；priority 分支则把 degraded 整批剔除，
      // 3 个成员里 1 个熔断时，前两个都挂了也不会补第 3 个，直接 failFinal。
      const healthy: ResolvedBackend[] = [];
      const degraded: ResolvedBackend[] = [];
      for (const b of seqOrdered) {
        const key = backendStateKey(b);
        ht.tryEnterHalfOpen(key);
        if (ht.isAvailable(key)) healthy.push(b);
        else degraded.push(b);
      }

      let lead: ResolvedBackend[];
      if (scheduling === 'round-robin') {
        const cur = cursors.get(route.alias) ?? 0;
        cursors.set(route.alias, cur + 1);
        const start = healthy.length ? cur % healthy.length : 0;
        lead = healthy.length ? [...healthy.slice(start), ...healthy.slice(0, start)] : [];
      } else {
        // priority：成员配置顺序即优先级，不再重排
        lead = healthy;
      }

      // degraded 永远排在健康后端之后：前面全失败时才轮到它们试一次。
      // 冷却中的源虽然大概率还是失败，但「试一次」比直接对客户端报错有用。
      return [...lead, ...degraded];
    }

    async function acquireInflight(
      ht: BackendHealthTable,
      key: string,
      deadline: number,
      signal?: AbortSignal,
    ): Promise<boolean> {
      const t0 = Date.now();
      for (;;) {
        if (signal?.aborted) return false;
        if (ht.inflightOf(key) < DEFAULT_MAX_INFLIGHT) {
          ht.beginInflight(key);
          return true;
        }
        if (Date.now() - t0 > QUEUE_TIMEOUT_MS || Date.now() > deadline) return false;
        await sleep(50);
      }
    }

    /**
     * 协议不匹配的终态响应（400）。
     *
     * 为什么用 400 而不是 502：请求本身没问题，是「这个模型不会说你这种协议」，
     * 属于配置错误、客户端重试也不会好。用 400 能让客户端/日志把「配错了」
     * 与「上游挂了」区分开——这正是需求里「无法匹配时给出明确错误」的落点。
     */
    function writeProtocolMismatch(
      res: http.ServerResponse,
      error: Record<string, unknown>,
      attempts: string[],
      rid: string,
    ): void {
      if (res.headersSent) {
        try { res.end(); } catch { /* ignore */ }
        return;
      }
      try {
        res.setHeader('x-wb-gateway', `rid=${rid},attempts=${attempts.map(a => a.replace(/,/g, ';')).join('|')}`);
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error }));
      } catch { /* ignore */ }
    }

    function writeFinalFailure(
      res: http.ServerResponse,
      rid: string,
      alias: string,
      attempts: string[],
      reason: string,
      opts: { status?: number; retryAfterMs?: number } = {},
    ): void {
      if (res.headersSent) {
        try { res.end(); } catch { /* ignore */ }
        return;
      }
      try {
        res.setHeader('x-wb-gateway', `rid=${rid},attempts=${attempts.map(a => a.replace(/,/g, ';')).join('|')}`);
        const headers: Record<string, string | number> = { 'Content-Type': 'application/json' };
        if (opts.retryAfterMs && opts.retryAfterMs > 0) {
          headers['Retry-After'] = Math.ceil(opts.retryAfterMs / 1000);
        }
        res.writeHead(opts.status ?? 502, headers);
        res.end(JSON.stringify({
          error: {
            message: `wb-gateway: 全部后端失败（${reason}）`,
            request_id: rid,
            attempts,
          },
        }));
      } catch { /* ignore */ }
    }
  });
}

// ─────────────────────────── 图片 chat 适配（模块级辅助） ───────────────────────────

/**
 * 把 OpenAI Chat 请求翻译成 SenseNova Images（OpenAI Images 兼容）请求。
 * 提取规则：
 *   - prompt：messages 里最后一条 user 的文本内容（多条拼接）
 *   - 图片：messages 里所有 image_url（http(s) 或 data: URL）→ images[]（edits 模式）
 *   - 有图 → edits；无图 → generations
 *   - size/response_format/output_format/watermark/prompt_extend/n 透传顶层字段（若客户端有传）
 * 返回 string = 适配失败原因（如空 prompt）；否则 { payload, mode }。
 */
function adaptChatToImages(
  body: Buffer,
  _alias: string,
): { payload: Record<string, unknown>; mode: 'generations' | 'edits' } | string {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
  } catch {
    return 'body 不是合法 JSON';
  }
  const messages = Array.isArray(parsed.messages) ? (parsed.messages as unknown[]) : [];

  // 收集最后一条 user 的文本 + 全部图片
  let prompt = '';
  const imageUrls: string[] = [];
  for (const msgRaw of messages) {
    const msg = msgRaw as { role?: unknown; content?: unknown };
    if (msg?.role !== 'user') continue;
    const content = msg.content;
    const texts: string[] = [];
    if (typeof content === 'string') {
      texts.push(content);
    } else if (Array.isArray(content)) {
      for (const part of content as Array<{ type?: string; text?: string; image_url?: { url?: string } }>) {
        if (part?.type === 'text' && typeof part.text === 'string') texts.push(part.text);
        if (part?.type === 'image_url' && typeof part.image_url?.url === 'string') imageUrls.push(part.image_url.url);
      }
    }
    if (texts.length) prompt = texts.join('\n');
  }
  if (!prompt.trim() && imageUrls.length === 0) {
    return '图片模型需要在消息中提供 prompt（文本描述）';
  }

  const payload: Record<string, unknown> = {
    model: parsed.model,
    prompt: prompt.trim() || '编辑这张图片',
  };

  // 透传客户端显式给的可选参数（不在 chat 请求里，通常没有——保底用对生成友好的默认值）
  if (typeof parsed.size === 'string') payload.size = parsed.size;
  if (typeof parsed.response_format === 'string') payload.response_format = parsed.response_format;
  if (typeof parsed.output_format === 'string') payload.output_format = parsed.output_format;
  if (typeof parsed.watermark === 'boolean') payload.watermark = parsed.watermark;
  if (typeof parsed.prompt_extend === 'boolean') payload.prompt_extend = parsed.prompt_extend;
  if (typeof parsed.n === 'number') payload.n = parsed.n;

  if (imageUrls.length > 0) {
    payload.images = imageUrls.slice(0, 5).map(u => ({ image_url: u }));
    return { payload, mode: 'edits' };
  }
  return { payload, mode: 'generations' };
}

/**
 * 把 Images 响应（data[].url 或 data[].b64_json）包装成 chat completions。
 * content = markdown 图链（url 直接引用；b64 内联 data URI——注意体积）。
 */
function wrapImagesAsChat(raw: string, alias: string, rid: string): string {
  let resp: {
    created?: number;
    data?: Array<{ url?: string; b64_json?: string }>;
    size?: string;
    output_format?: string;
    usage?: Record<string, unknown>;
  };
  try {
    resp = JSON.parse(raw);
  } catch {
    // 非 JSON：包成错误
    return JSON.stringify({
      error: { message: `wb-gateway: 图片上游返回非 JSON 内容`, request_id: rid },
    });
  }
  const items = Array.isArray(resp.data) ? resp.data : [];
  const links: string[] = [];
  for (const it of items) {
    if (typeof it?.url === 'string') links.push(`![${alias}](${it.url})`);
    else if (typeof it?.b64_json === 'string') links.push(`![${alias}](data:image/${resp.output_format ?? 'png'};base64,${it.b64_json})`);
  }
  const content = links.length
    ? `已生成 ${links.length} 张图片：\n\n${links.join('\n\n')}`
    : '图片生成未返回任何结果';

  return JSON.stringify({
    id: `chatcmpl-img-${rid}`,
    object: 'chat.completion',
    created: resp.created ?? Math.floor(Date.now() / 1000),
    model: alias,
    choices: [{
      index: 0,
      message: { role: 'assistant', content },
      finish_reason: 'stop',
    }],
    usage: resp.usage
      ? {
          prompt_tokens: (resp.usage as { input_tokens?: number }).input_tokens ?? 0,
          completion_tokens: (resp.usage as { output_tokens?: number }).output_tokens ?? 0,
          total_tokens: (resp.usage as { total_tokens?: number }).total_tokens ?? 0,
        }
      : undefined,
  });
}

// ─────────────────────────── 模块级辅助 ───────────────────────────


function resolveRuntimeConfig(file: { retry?: number; scheduling?: unknown; budgetMs?: unknown; connectTimeoutMs?: unknown; firstByteTimeoutMs?: unknown; rateRetry?: unknown; rateRetryMaxWaitMs?: unknown }): RuntimeConfig {
  let transientRetries = TRANSIENT_RETRIES;
  if (typeof file.retry === 'number' && file.retry >= 0) {
    transientRetries = Math.min(Math.floor(file.retry), 20);
  }
  const scheduling = file.scheduling === 'round-robin' ? 'round-robin' : 'priority';
  const budgetMs = typeof file.budgetMs === 'number' && file.budgetMs > 1000 ? Math.floor(file.budgetMs) : DEFAULT_BUDGET_MS;
  // 429 重试：0 = 关闭（回到「遇到 429 立刻切换」的老行为）
  const rateRetries =
    typeof file.rateRetry === 'number' && Number.isFinite(file.rateRetry) && file.rateRetry >= 0
      ? Math.min(Math.floor(file.rateRetry), 5)
      : DEFAULT_RATE_RETRIES;
  // 下限 200ms：配成 0 会变成「不复位就重试」，反而更容易再撞限流
  const rateMaxWaitMs =
    typeof file.rateRetryMaxWaitMs === 'number' && Number.isFinite(file.rateRetryMaxWaitMs) && file.rateRetryMaxWaitMs >= 200
      ? Math.min(Math.floor(file.rateRetryMaxWaitMs), 60_000)
      : DEFAULT_RATE_MAX_WAIT_MS;
  const connectTimeoutMs =
    typeof file.connectTimeoutMs === 'number' && file.connectTimeoutMs >= 1000
      ? Math.min(Math.floor(file.connectTimeoutMs), 300_000)
      : DEFAULT_CONNECT_TIMEOUT_MS;
  const firstByteTimeoutMs =
    typeof file.firstByteTimeoutMs === 'number' && file.firstByteTimeoutMs >= 1000
      ? Math.min(Math.floor(file.firstByteTimeoutMs), 3_600_000)
      : DEFAULT_FIRST_BYTE_TIMEOUT_MS;
  return { scheduling, transientRetries, budgetMs, connectTimeoutMs, firstByteTimeoutMs, rateRetries, rateMaxWaitMs };
}
export { resolveRuntimeConfig };

/**
 * 这个失败像不像「协议/端点不匹配」？
 *
 * 只认三类信号：404（端点不存在）、405（方法不允许）、400 带
 * unknown/unsupported/invalid field 提示。这类失败换个协议重发有机会成功；
 * 而限流、鉴权、网络类失败不该被当成协议问题（会白烧一次转换请求）。
 */
function isProtocolIshFailure(fc: FailureClass): boolean {
  const statusIsh =
    (fc.kind === 'client' || fc.kind === 'transient') && (fc.status === 404 || fc.status === 405);
  if (statusIsh) return true;
  return fc.kind === 'client' && /unknown|unsupported|invalid.*(field|parameter)/i.test(fc.detail ?? '');
}

/** 失败分类：null = 成功 */
function classifyFailure(status: number, errBody: string, retryAfterMs?: number): FailureClass | null {  if (status >= 200 && status < 300) return null;
  if (status === 429) {
    const quotaHit = /quota|balance|insufficient|exceeded_current_quota|billing|recharge|欠费|余额/i.test(errBody);
    if (quotaHit || (retryAfterMs !== undefined && retryAfterMs > 60_000)) {
      return { kind: 'quota', detail: `429 quota${retryAfterMs ? ` (retry-after ${Math.round(retryAfterMs / 1000)}s)` : ''}` };
    }
    return { kind: 'rate', retryAfterMs, detail: `429 rate${retryAfterMs ? ` (retry-after ${Math.round(retryAfterMs / 1000)}s)` : ''}` };
  }
  if (status === 401 || status === 403) {
    return { kind: 'auth', detail: `${status}` };
  }
  if (status >= 500 || status === 408) {
    return { kind: 'transient', status, detail: `upstream ${status}` };
  }
  return { kind: 'client', status, detail: `upstream ${status}` };
}

function parseRetryAfter(v: string | string[] | undefined): number | undefined {  if (!v) return undefined;
  const raw = (Array.isArray(v) ? v[0] : v) ?? '';
  const s = Number.parseFloat(raw);
  if (Number.isFinite(s)) return s <= 100 ? s * 1000 : s; // 秒（>100 视为已换算的 ms，兼容非标实现）
  const d = Date.parse(raw);
  if (!Number.isNaN(d)) return Math.max(0, d - Date.now());
  return undefined;
}

function recordFailureToHealth(ht: BackendHealthTable, key: string, fc: FailureClass): void {
  switch (fc.kind) {
    case 'transient': ht.recordFail(key, 'transient', fc.detail); break;
    // 2xx 却回了横幅：和「连不上」等价地不可用，同样参与熔断/冷却
    case 'invalid': ht.recordFail(key, 'transient', fc.detail); break;
    // 不可达同样是「这个后端现在不能用」，按传输类故障记账（参与熔断/冷却）
    case 'unreachable': ht.recordFail(key, 'transient', fc.detail); break;
    case 'rate': ht.recordFail(key, 'rate', fc.detail, fc.retryAfterMs); break;
    case 'quota': ht.recordFail(key, 'quota', fc.detail); break;
    case 'auth': ht.recordFail(key, 'auth', fc.detail); break;
    case 'client': ht.recordFail(key, 'client', fc.detail); break;
  }
}

function backoffMs(attempt: number): number {
  const base = Math.min(BACKOFF_BASE_MS * 2 ** (attempt - 1), BACKOFF_MAX_MS);
  const jitter = 1 + (Math.random() * 2 - 1) * JITTER;
  return Math.round(base * jitter);
}



function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY) {
        reject(new Error(`body 超过 ${Math.round(MAX_BODY / 1024 / 1024)}MB`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/** 网关日志目录（统一在 ~/.wb-switch/gateway/logs，与 pid/路由同处） */
export function gatewayLogDir(_root?: string): string {
  return path.join(gatewayDataDir(), 'logs');
}
