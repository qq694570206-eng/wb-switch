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
import { readRoutes, resolveBackends, deriveImagesUrl, DEFAULT_CONNECT_TIMEOUT_MS, DEFAULT_FIRST_BYTE_TIMEOUT_MS, type RouteEntry, type ResolvedBackend } from './routes.js';
import { loadProfile, loadProfileInTarget } from '../profiles.js';
import { dataDir, gatewayDataDir } from '../paths.js';
import { responsesToChat, chatToResponses, ChatToResponsesStreamer } from './responses.js';
import { readRegistry, negotiateProtocol, recordOutcome, hostKeyOf, type WireProtocol, type WireProtocolSetting } from './egress.js';
import { readRules as readRuleTable, canTranslate } from '../translate/rules.js';
import { anthropicRequestToChat, chatToAnthropicResponse, chatChunkToAnthropicEvent, createChatToAnthropicState } from '../translate/converters/anthropic.js';
import { StringDecoder } from 'node:string_decoder';
import { rewriteJsonModel, SseModelRewriter } from './echo.js';
import { BackendHealthTable, DEFAULT_HEALTH_CONFIG } from './health.js';
import { SequenceScheduler, seqConfigFromRoutes } from './sequence.js';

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
  attempt?: number;
  outcome?: 'ok' | 'switched' | 'exhausted' | 'aborted' | 'final' | 'cooldown';
  failed?: string;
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
/** 图片生成请求超时（ms）：U1.5 实测 ~100s，放宽到 5min 上限 */
const IMAGES_TIMEOUT_MS = 5 * 60_000;
/** 全链默认预算（ms） */
const DEFAULT_BUDGET_MS = 60_000;
const BACKOFF_BASE_MS = 500;
const BACKOFF_MAX_MS = 8_000;
const JITTER = 0.3;
/** per-backend inflight 上限 */
const DEFAULT_MAX_INFLIGHT = 6;
const QUEUE_TIMEOUT_MS = 30_000;

/** 失败分类结果 */
type FailureClass =
  | { kind: 'transient'; status: number; detail: string }
  | { kind: 'rate'; retryAfterMs?: number; detail: string }
  | { kind: 'quota'; detail: string }
  | { kind: 'auth'; detail: string }
  | { kind: 'client'; status: number; detail: string };

/**
 * 按源管理层的协议标记协商（最精确的一档）。
 *
 * 返回 protocol = null 表示**不可用**（源不支持 desired，且转换规则不允许），
 * 调用方应把该后端当失败处理，走既有 fallback —— 不新增派发逻辑。
 *
 * 裁决分两步，边界清晰：
 *   1. 协议层：desired 在不在 supported 里（本函数）
 *   2. 规则层：允许不允许 from→to（translate/rules.canTranslate）
 * 两步都不通过才判不可用。
 */
function negotiateBySourceMark(
  supported: WireProtocol[],
  desired: WireProtocol,
  sourceId?: string,
): { protocol: WireProtocol | null; supported: WireProtocol[]; reason: string } {
  if (supported.includes(desired)) {
    return { protocol: desired, supported, reason: `源标记支持 ${desired}` };
  }
  // 候选转换目标：优先 chat（最通用）
  const candidates = supported.includes('chat') ? ['chat' as WireProtocol, ...supported.filter((p) => p !== 'chat')] : supported;
  const rules = readRuleTable();
  for (const to of candidates) {
    if (to === desired) continue;
    if (canTranslate(rules, desired, to, sourceId)) {
      return { protocol: to, supported, reason: `源标记不含 ${desired}，按规则转为 ${to}` };
    }
  }
  return {
    protocol: null,
    supported,
    reason: supported.length
      ? `源不支持 ${desired}（支持 ${supported.join('/')}），且无可用的 ${desired}→* 转换规则`
      : `源未标记协议`,
  };
}

/**
 * 取一条路由「第一个后端的源」声明的 wireProtocol（L1 显式配置）。
 *
 * 组合各成员的声明可能不同；协商以第一个后端为准，逐后端精确协商留给
 * forwardOnce 的失败回退处理（404/405 会降级到转换）。
 */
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

    const writeLog = (line: LogLine) => {
      try {
        fs.appendFileSync(logFile, JSON.stringify(line) + '\n');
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

      if (url === '/healthz' || url === '/wb-gateway/healthz') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, routes: routeMap.size, ts: now() }));
        return;
      }

      if (req.method === 'GET' && (url === '/wb-gateway/stats' || url === '/wb-gateway/stats/')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ts: now(),
          routes: routeMap.size,
          scheduling: cfg.scheduling,
          budgetMs: cfg.budgetMs,
          backends: health.snapshot(),
          // v3 顺序调度状态：各模型连续异常 / 组数 / 冷却剩余
          sequence: { config: seq.getConfig(), backends: seq.snapshot() },
        }));
        return;
      }

      // 手动解禁：清空顺序调度的异常计数与冷却（页面上「全部恢复」按钮用）
      if (req.method === 'POST' && url === '/wb-gateway/sequence/reset') {
        const before = seq.snapshot().length;
        seq.reset();
        req.resume(); // 排空 body，避免 keep-alive 连接上残留字节影响下一个请求
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, cleared: before, ts: now() }));
        return;
      }

      if (req.method === 'GET' && (url === '/v1/models' || url === '/v1/models/')) {
        const models = [...routeMap.keys()].sort().map(id => ({ id, object: 'model', owned_by: 'wb-gateway' }));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: models }));
        return;
      }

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

      const route = routeMap.get(model);
      if (!route) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          error: { message: `wb-gateway: 未知模型 "${model}"。可用：${[...routeMap.keys()].sort().join(', ')}` },
        }));
        return;
      }

      // ── 协议协商（原生优先）──
      // 客户端协议 = 请求路径决定；上游协议 = 按 L1 显式配置 / L2 指纹 / L3 观测
      // 判定。只有两者不相交时才转换——上游原生支持 responses 时透传，
      // 少一次有损转换（OpenAI 官方、部分中转站都属于这种情况）。
      const clientProtocol: WireProtocol = isResponses ? 'responses' : isAnthropic ? 'anthropic' : 'chat';

      // ── anthropic 入口的协议处理 ──
      // 上游原生 anthropic → 原样透传；上游只有 chat → 转成 chat 再转发，
      // 响应侧再转回 anthropic（见 forwardOnce 的 anthropicCtx）。
      let anthropicCtx: { model: string; stream: boolean } | null = null;
      let passthroughAnthropic = false;
      if (isAnthropic) {
        const fb = (() => {
          try {
            return resolveBackends(root, route.backends)[0] ?? null;
          } catch {
            return null;
          }
        })();
        const srcProtocols = fb?.sourceProtocols ?? [];
        const canNative = srcProtocols.length === 0 || srcProtocols.includes('anthropic');
        if (canNative) {
          passthroughAnthropic = srcProtocols.includes('anthropic');
        }
        // 无论透传还是转换，都准备一份 chat 版 body 作为降级/转换用
        let chatPayload: Buffer | null = null;
        let stream = false;
        try {
          const parsed = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
          stream = parsed.stream === true;
          const conv = anthropicRequestToChat(parsed, model);
          chatPayload = Buffer.from(JSON.stringify(conv.payload), 'utf8');
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'body 不是合法 JSON' } }));
          return;
        }
        if (passthroughAnthropic) {
          anthropicCtx = null; // 透传：响应原样回给客户端
          console.log(`[wb-gateway] ${rid} 协议协商：透传 anthropic（源原生支持）`);
        } else {
          body = chatPayload!;
          anthropicCtx = { model, stream };
          console.log(`[wb-gateway] ${rid} 协议协商：anthropic→chat 转换`);
        }
      }
      const egressRegistry = readRegistry();
      // 组合各成员的声明可能不同；这里取第一个后端的声明做判断，
      // 逐后端精确协商在 forwardOnce 内按 backend 再做一次（见下）。
      const firstBackend = (() => {
        try {
          return resolveBackends(root, route.backends)[0] ?? null;
        } catch {
          return null;
        }
      })();
      const firstBackendUrl = firstBackend?.url ?? '';

      // responses 客户端：先看上游能不能直接吃 responses
      let responsesCtx: { model: string; stream: boolean } | null = null;
      let passthroughResponses = false;
      /**
       * 透传失败后的降级副本：上游虽然「看起来」支持 responses，实际返回
       * 404/405 或「unknown field」时，改走转换重发。两份 body 都预先算好，
       * 避免失败路径上再做一次解析。
       */
      let convertFallback: { body: Buffer; responsesCtx: { model: string; stream: boolean } } | null = null;
      /** 客户端原始 responses body（per-backend 重新协商的起点） */
      let originalResponsesBody: Buffer | null = null;
      if (isResponses) {
        const decl = firstDeclarationOf(route, root);
        /**
         * 协商优先级：源管理层标记（最精确，按源而非按 host）
         *   > 模型条目 wireProtocol 声明 > egress 档案（host 级）。
         *
         * 源标记为空表示「未知」（旧数据）→ 回落到 egress 按 host 判定，
         * 与加入源管理层之前的行为完全一致。
         */
        const srcProtocols = firstBackend?.sourceProtocols ?? [];
        const neg = srcProtocols.length
          ? negotiateBySourceMark(srcProtocols, 'responses', firstBackend?.sourceId)
          : negotiateProtocol(firstBackendUrl, decl, egressRegistry, 'responses');

        /**
         * 首后端协议不可用 ≠ 整个路由不可用。
         * 组合/多后端场景里，后面很可能有原生支持 responses 的源。
         * 这里不打 502，而是记下原因，让主循环逐后端判定
         * （blocked 的后端按「失败」跳过，走既有 fallback）。
         */
        if (neg.protocol === null) {
          console.log(`[wb-gateway] ${rid} 协议协商：首后端不可用（${neg.reason}），交由 fallback 逐后端判定`);
        }
        const originalBody = body;
        // 转换版总是先准备好（既用于直接判定，也用于透传失败时降级）
        let convPayload: Buffer | null = null;
        let convCtx: { model: string; stream: boolean } | null = null;
        try {
          const parsed = JSON.parse(originalBody.toString('utf8')) as Record<string, unknown>;
          const conv = responsesToChat(parsed);
          convPayload = Buffer.from(JSON.stringify(conv.payload), 'utf8');
          convCtx = { model, stream: conv.stream };
        } catch {
          if (neg.protocol !== 'responses') {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'body 不是合法 JSON' } }));
            return;
          }
          // 透传时 body 解析失败也无妨：上游自己会报错，原样发过去更符合「透传」语义
        }

        if (neg.protocol === 'responses') {
          // 透传：原样转发 responses 请求，网关不改 body 也不换格式
          passthroughResponses = true;
          if (convPayload && convCtx) convertFallback = { body: convPayload, responsesCtx: convCtx };
          console.log(`[wb-gateway] ${rid} 协议协商：透传 responses（${neg.reason}）`);
        } else {
          body = convPayload!;
          responsesCtx = convCtx;
          console.log(`[wb-gateway] ${rid} 协议协商：responses→chat 转换（${neg.reason}）`);
        }
        // 记住原始 responses body：per-backend 重新协商时要能回到起点
        originalResponsesBody = originalBody;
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
      const flow: StreamFlow = { opened: false, stop() { /* 由 openStream 赋值 */ } };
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
        heartbeat = setInterval(() => {
          try {
            if (!res.writableEnded) res.write(': keep-alive\n\n');
          } catch { /* 客户端已走 */ }
        }, HEARTBEAT_MS);
        flow.stop = () => {
          if (heartbeat) { clearInterval(heartbeat); heartbeat = null; }
        };
      };

      /**
       * 终态失败。已开流时不能用状态码，改用 SSE error 事件 + [DONE]，
       * 客户端据此显示错误信息（而不是「用户已取消」）。
       */
      const failFinal = (attempts: string[], reason: string, detail = ''): void => {
        if (flow.opened && !res.writableEnded) {
          flow.stop();
          try {
            res.write(`data: ${JSON.stringify({ error: { message: `wb-gateway: ${reason}`, type: 'gateway_error', rid, attempts, detail } })}\n\n`);
            res.write('data: [DONE]\n\n');
          } catch { /* ignore */ }
          try { res.end(); } catch { /* ignore */ }
          return;
        }
        writeFinalFailure(res, rid, route.alias, attempts, reason);
      };

      // ── 客户端取消传播 ──
      let clientGone = false;
      res.on('close', () => {
        clientGone = true;
        if (heartbeat) { clearInterval(heartbeat); heartbeat = null; }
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
        const remains = usable.map(b => seq.cooldownRemainMs(`${b.profile}/${b.model}`));
        const cooling = usable.map((b, i) => `${b.profile}/${b.model}:${remains[i]}ms`).join(', ');
        const minRemain = Math.max(1000, Math.min(...remains));
        // 503 + Retry-After：让客户端知道「等多久再来」，而不是盲目重试把冷却又撑爆
        writeFinalFailure(res, rid, route.alias, ['all-cooling'], '组内全部模型均在冷却期（限流保护）', {
          status: 503,
          retryAfterMs: minRemain,
        });
        writeLog({ ts: now(), rid, alias: route.alias, backend: '-', status: 503, ms: Date.now() - started, bytes: 0, outcome: 'exhausted', failed: `all cooling (${cooling})` });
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

      // 流式请求在真正开始转发前开流（此后的等待都有心跳兜着）
      if (clientStream) openStream();

      for (let i = 0; i < ordered.length; i++) {
        if (clientGone) {
          writeLog({ ts: now(), rid, alias: route.alias, backend: '-', status: 0, ms: Date.now() - started, bytes: 0, outcome: 'aborted', failed: 'client closed' });
          return;
        }
        if (Date.now() > deadline) {
          attemptsLog.push('budget-exhausted');
          failFinal(attemptsLog, `预算 ${cfg.budgetMs}ms 耗尽`);
          writeLog({ ts: now(), rid, alias: route.alias, backend: '-', status: 503, ms: Date.now() - started, bytes: 0, outcome: 'exhausted', failed: 'budget' });
          return;
        }

        const backend = ordered[i]!;
        const bKey = `${backend.profile}/${backend.model}`;
        const isLast = i === ordered.length - 1;

        /**
         * ── 逐后端协议判定 ──
         * 组合里各成员的协议能力可能不同：第一个只支持 chat、第二个原生 responses。
         * 不能拿首后端的结论套到所有后端上，否则会漏掉原生路径或误报不可用。
         *
         * 判定为 blocked（源不支持且规则不允许）时，视同该后端失败，
         * 记录后 continue —— 复用既有 fallback，不新增派发逻辑。
         */
        let backendBody = forwardBody;
        let backendRespCtx = responsesCtx;
        if (isResponses) {
          const bProtocols = backend.sourceProtocols ?? [];
          if (bProtocols.length) {
            const bNeg = negotiateBySourceMark(bProtocols, 'responses', backend.sourceId);
            if (bNeg.protocol === null) {
              attemptsLog.push(`${bKey}:protocol-blocked`);
              lastFailure = `protocol-blocked: ${bNeg.reason}`;
              continue;
            }
            // 该后端能原生吃 responses，但整体 body 已被转成 chat → 换回原始 responses body
            if (bNeg.protocol === 'responses' && originalResponsesBody) {
              backendBody = originalResponsesBody;
              backendRespCtx = null;
            }
          }
        }

        health.tryEnterHalfOpen(bKey);
        if (!health.acquireProbeSlot(bKey)) {
          attemptsLog.push(`${bKey}:probing`);
          continue;
        }

        const gotSlot = await acquireInflight(health, bKey, deadline);
        if (!gotSlot) {
          attemptsLog.push(`${bKey}:queue-timeout`);
          health.releaseProbeSlot(bKey);
          continue;
        }

        try {
          const maxAttempts = 1 + cfg.transientRetries;
          let attemptFailure = '';
          /** 本次后端是否还有「透传 → 转换」的降级机会 */
          let canFallbackToConvert = passthroughResponses && convertFallback !== null;
          let usedBody = backendBody;
          let usedCtx = backendRespCtx;

          for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            if (clientGone) break;
            if (Date.now() >= deadline) break;

            const result = await forwardOnce(req, usedBody, backend, res, isLast, rid, route.alias, started, attempt, writeLog, {
              imagesMode,
              wrapAsChat: route.kind === 'image' && isChat,
              alias: route.alias,
            }, usedCtx, flow, maxAttempts, anthropicCtx);
            if (result.outcome === 'ok') {
              health.recordOk(bKey, Date.now() - started);
              seq.recordOk(bKey, rid); // v3：成功清连续异常（组记录保留）；rid 去重与失败侧口径一致
              attemptsLog.push(`${bKey}:ok`);
              health.releaseProbeSlot(bKey);
              // 被动观测：记下这个上游确实会说该协议，后续请求直接命中
              recordOutcome(hostKeyOf(backend.url), passthroughResponses && !canFallbackToConvert ? 'responses' : 'chat', 'ok');
              return;
            }
            // ── 透传降级：上游虽然看起来支持 responses，实际没有该端点 ──
            // 404/405 或 400「unknown field」是协议类信号，不是模型/网络问题，
            // 改走转换重发一次（同一后端，不消耗调度额度）。
            if (canFallbackToConvert && result.failure) {
              const fc0 = result.failure;
              const protocolish =
                (fc0.kind === 'client' && (fc0.status === 404 || fc0.status === 405)) ||
                (fc0.kind === 'client' && /unknown|unsupported|invalid.*(field|parameter)/i.test(fc0.detail)) ||
                (fc0.kind === 'transient' && (fc0.status === 404 || fc0.status === 405));
              if (protocolish && !flow.opened) {
                canFallbackToConvert = false;
                usedBody = convertFallback!.body;
                usedCtx = convertFallback!.responsesCtx;
                attemptsLog.push(`${bKey}:passthrough-failed→convert`);
                // 记录协议不可用（达到阈值后进负缓存，下次直接转换）
                recordOutcome(hostKeyOf(backend.url), 'responses', 'protocol-unsupported');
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
            recordFailureToHealth(health, bKey, fc);
            // v3：非客户端错误（429/限流/5xx/超时等真实异常）才计连续异常；
            // 400/404 多半是模型名错配，重试没意义，但也不该烧掉组额度。
            // rid 去重：同一请求的多轮重试只计一次，避免 retry=N 把阈值放大 N 倍。
            if (fc.kind !== 'client') {
              const seqr = seq.recordFail(bKey, rid);
              if (seqr.enteredCooldown) {
                attemptsLog.push(`${bKey}:cooldown-${seq.getConfig().cooldownMs}ms`);
                writeLog({ ts: now(), rid, alias: route.alias, backend: bKey, status: 0, ms: Date.now() - started, bytes: 0, outcome: 'cooldown', failed: `连续异常达 ${seq.getConfig().groupThreshold} 组，冷却 ${Math.round(seq.getConfig().cooldownMs / 60000)} 分钟` });
              }
            }

            if (result.outcome === 'final') {
              attemptsLog.push(`${bKey}:${result.detail ?? 'final'}`);
              health.releaseProbeSlot(bKey);
              return; // 最终失败已回复客户端
            }

            // 非瞬时类：不重试本后端，立即切换
            if (fc.kind !== 'transient') {
              attemptsLog.push(`${bKey}:${fc.kind}`);
              break;
            }
            // 瞬时类还有次数：退避后重试
            if (attempt < maxAttempts && !clientGone && Date.now() < deadline) {
              const delay = backoffMs(attempt);
              await sleep(Math.min(delay, Math.max(0, deadline - Date.now())));
            }
          }

          if (clientGone) {
            writeLog({ ts: now(), rid, alias: route.alias, backend: bKey, status: 0, ms: Date.now() - started, bytes: 0, outcome: 'aborted', failed: 'client closed' });
            health.releaseProbeSlot(bKey);
            return;
          }

          if (!isLast) {
            writeLog({
              ts: now(), rid, alias: route.alias, backend: bKey, status: 0,
              ms: Date.now() - started, bytes: 0, outcome: 'switched',
              failed: `give-up (${attemptFailure}) → next`,
            });
          }
          lastFailure = attemptFailure;
        } finally {
          health.endInflight(bKey);
        }
      }

      failFinal(attemptsLog.length ? attemptsLog : ['no-attempt'], lastFailure || 'all backends failed');
      writeLog({ ts: now(), rid, alias: route.alias, backend: '-', status: 502, ms: Date.now() - started, bytes: 0, outcome: 'exhausted', failed: lastFailure });
    }

    // ─────────────────────────── 转发一次 ───────────────────────────

    interface ForwardResult {
      outcome: 'ok' | 'final' | 'retry';
      failure?: FailureClass;
      detail?: string;
    }

    /** 提前开流后的状态句柄（流式请求才有） */
    interface StreamFlow {
      opened: boolean;
      stop: () => void;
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
      responsesCtx?: { model: string; stream: boolean } | null,
      streamFlow?: StreamFlow,
      maxAttempts = 1,
      /** anthropic 客户端：上游返回 chat 时要转回 anthropic 格式 */
      anthropicCtx?: { model: string; stream: boolean } | null,
    ): Promise<ForwardResult> {
      // 图片请求：端点从 chat url 换成 images/generations|edits
      let target = new URL(backend.url);
      const isTls = target.protocol === 'https:';
      if (imagesCtx?.imagesMode) {
        target = new URL(deriveImagesUrl(backend.url, imagesCtx.imagesMode));
      }
      const backendLabel = `${backend.profile}/${backend.model}`;
      const bKey = backendLabel;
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
        const firstByteMs = isImages ? IMAGES_TIMEOUT_MS : rt.firstByteTimeoutMs;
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
          if (!settled) { settled = true; resolvePromise(r); }
        };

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

            // 先「偷看」错误体再决定消费方式：
            //   失败（非 2xx）→ 缓存整个 body 后分类处理
            //   成功（2xx）→ 不缓冲，直接流式透传（不能在 end 之后再挂监听）
            if (status < 200 || status >= 300) {
              const chunks: Buffer[] = [];
              upstreamRes.on('data', (c: Buffer) => chunks.push(c));
              upstreamRes.on('end', () => {
                const errBody = Buffer.concat(chunks).toString('utf8');
                const fc = classifyFailure(status, errBody, retryAfter);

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
            // 与 responsesCtx 同构，只是目标协议不同（转换器来自 translate/converters）。
            if (anthropicCtx) {
              const chunks: Buffer[] = [];
              upstreamRes.on('data', (c: Buffer) => chunks.push(c));
              upstreamRes.on('end', () => {
                const raw = Buffer.concat(chunks).toString('utf8');
                try {
                  if (anthropicCtx.stream) {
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
            if (responsesCtx) {
              const chunks: Buffer[] = [];
              upstreamRes.on('data', (c: Buffer) => chunks.push(c));
              upstreamRes.on('end', () => {
                const raw = Buffer.concat(chunks).toString('utf8');
                if (process.env.WB_GW_DEBUG) {
                  // eslint-disable-next-line no-console
                  console.error(
                    `[responses-debug] stream=${responsesCtx.stream} bytes=${raw.length} head=${JSON.stringify(raw.slice(0, 120))}`,
                  );
                }
                try {
                  if (responsesCtx.stream) {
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
                  outcome: 'ok', failed: 'responses-converted',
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
            if (!streamOpened) {
              try {
                // 名字被改写过时留一条诊断头：客户端只看到 alias，真实后端在这里/日志里
                if (echoAlias) res.setHeader('x-wb-gateway', `rid=${rid},backend=${backendLabel},alias=${alias}`);
                res.writeHead(status, outHeaders);
              } catch { /* ignore */ }
            }

            let bytes = 0;
            let streamFailed = false;
            const sse = echoSse ? new SseModelRewriter(echoAlias!) : null;
            const decoder = sse ? new StringDecoder('utf8') : null;
            const jsonChunks: Buffer[] = [];
            const buffering = echoJson || wrapJsonAsSse;
            upstreamRes.on('data', (chunk: Buffer) => {
              bytes += chunk.length;
              // 需要整包才能改写/包装（否则 JSON 会被切成半截写出去）
              if (buffering) { jsonChunks.push(chunk); return; }
              try {
                const out = sse ? sse.push(decoder!.write(chunk)) : chunk;
                if (out.length && !res.write(out)) upstreamRes.pause(); // 背压
              } catch { upstreamRes.pause(); }
            });
            res.on('drain', () => upstreamRes.resume());
            upstreamRes.on('end', () => {
              try {
                if (buffering) {
                  const raw = Buffer.concat(jsonChunks).toString('utf8');
                  const body = echoAlias ? rewriteJsonModel(raw, echoAlias) : raw;
                  if (wrapJsonAsSse) res.write(`data: ${body}\n\ndata: [DONE]\n\n`);
                  else res.write(body);
                  res.end();
                } else {
                  if (sse) {
                    // 冲掉被 TCP 切断的末尾半行 + 解码器残留的多字节字符
                    const tail = sse.flush() + decoder!.end();
                    if (tail) res.write(tail);
                  }
                  res.end();
                }
              } catch { /* ignore */ }
              if (streamFailed) health.recordFail(bKey, 'stream', 'mid-stream');
              writeLog({ ts: now(), rid, alias, backend: backendLabel, status, ms: Date.now() - started, bytes, outcome: 'ok' });
              finish({ outcome: 'ok' });
            });
            upstreamRes.on('error', err => {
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
                outcome: 'ok', failed: `stream error: ${err.message}`,
              });
              finish({ outcome: 'ok' }); // 已尽力交付，不切换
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
          writeLog({
            ts: now(), rid, alias, backend: backendLabel, status: 0,
            ms: Date.now() - started, bytes: 0, attempt, failed: `network: ${msg}`,
          });
          finish({ outcome: 'retry', failure: { kind: 'transient', status: 0, detail: msg } });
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
      const seqOrdered = seq.order(usable, b => `${b.profile}/${b.model}`);
      if (seqOrdered.length === 0) return []; // 全部冷却：调用方快速失败
      if (scheduling === 'round-robin') {
        const cur = cursors.get(route.alias) ?? 0;
        cursors.set(route.alias, cur + 1);
        const start = cur % seqOrdered.length;
        return [...seqOrdered.slice(start), ...seqOrdered.slice(0, start)];
      }
      // priority：健康优先；熔断中的后端仅在「无健康后端可用」时兜底
      const healthy: ResolvedBackend[] = [];
      const cooling: ResolvedBackend[] = [];
      for (const b of seqOrdered) {
        const key = `${b.profile}/${b.model}`;
        ht.tryEnterHalfOpen(key);
        if (ht.isAvailable(key)) healthy.push(b);
        else cooling.push(b);
      }
      return healthy.length > 0 ? healthy : cooling;
    }

    async function acquireInflight(ht: BackendHealthTable, key: string, deadline: number): Promise<boolean> {
      const t0 = Date.now();
      for (;;) {
        if (ht.inflightOf(key) < DEFAULT_MAX_INFLIGHT) {
          ht.beginInflight(key);
          return true;
        }
        if (Date.now() - t0 > QUEUE_TIMEOUT_MS || Date.now() > deadline) return false;
        await sleep(50);
      }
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

interface RuntimeConfig {
  scheduling: 'priority' | 'round-robin';
  transientRetries: number;
  budgetMs: number;
  connectTimeoutMs: number;
  firstByteTimeoutMs: number;
}

function resolveRuntimeConfig(file: { retry?: number; scheduling?: unknown; budgetMs?: unknown; connectTimeoutMs?: unknown; firstByteTimeoutMs?: unknown }): RuntimeConfig {
  let transientRetries = TRANSIENT_RETRIES;
  if (typeof file.retry === 'number' && file.retry >= 0) {
    transientRetries = Math.min(Math.floor(file.retry), 20);
  }
  const scheduling = file.scheduling === 'round-robin' ? 'round-robin' : 'priority';
  const budgetMs = typeof file.budgetMs === 'number' && file.budgetMs > 1000 ? Math.floor(file.budgetMs) : DEFAULT_BUDGET_MS;
  const connectTimeoutMs =
    typeof file.connectTimeoutMs === 'number' && file.connectTimeoutMs >= 1000
      ? Math.min(Math.floor(file.connectTimeoutMs), 300_000)
      : DEFAULT_CONNECT_TIMEOUT_MS;
  const firstByteTimeoutMs =
    typeof file.firstByteTimeoutMs === 'number' && file.firstByteTimeoutMs >= 1000
      ? Math.min(Math.floor(file.firstByteTimeoutMs), 3_600_000)
      : DEFAULT_FIRST_BYTE_TIMEOUT_MS;
  return { scheduling, transientRetries, budgetMs, connectTimeoutMs, firstByteTimeoutMs };
}
export { resolveRuntimeConfig };

/** 失败分类：null = 成功 */
function classifyFailure(status: number, errBody: string, retryAfterMs?: number): FailureClass | null {
  if (status >= 200 && status < 300) return null;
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

function parseRetryAfter(v: string | string[] | undefined): number | undefined {
  if (!v) return undefined;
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

function sleep(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms));
}

function now(): string {
  return new Date().toISOString();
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
