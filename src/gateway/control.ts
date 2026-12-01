/**
 * 网关控制端点（从 server.ts 的 handle 里拆出，阶段⑧）。
 *
 * 这些端点与「代理转发」是两类东西：
 *   /healthz              存活探针
 *   /wb-gateway/stats     运行状态（健康表 + 顺序调度）
 *   /wb-gateway/sequence/reset  手动解禁全部冷却
 *   /v1/models            模型清单
 *
 * 它们的共同点：**同步返回、不碰上游、不写转发日志**。
 * 混在 handle 里会让人误以为它们也参与协议协商/重试，实际毫无关系。
 *
 * 拆出的另一个好处：这些端点的契约（返回什么字段）集中在一处，
 * 界面/脚本调用方想查「stats 有哪些字段」不用翻 1100 行的转发代码。
 */

import type http from 'node:http';
import type { RouteEntry } from './routes.js';
import type { BackendHealthTable } from './health.js';
import type { SequenceScheduler } from './sequence.js';
import type { RuntimeConfig } from './util.js';
import { now } from './util.js';

/** 控制端点处理结果：handled=false 表示不是控制端点，交给转发逻辑 */
export interface ControlResult {
  handled: boolean;
}

/**
 * stats 顶层的进程标识段。
 *
 * 为什么需要：网关是 detached 守护进程，**升级后旧进程不会自己退**——
 * v2.7.3 打包后 CLI 已是新版，网关仍跑旧代码，排查时只能解包 asar
 * 才能确认「运行的到底是哪版」。带上这三个字段，一条 curl stats 就能回答：
 *   version   跑的是哪个版本（与 CLI --version 对照）
 *   pid       是哪个进程（与 gateway.pid / ps 对照，判断是否陈旧进程）
 *   startedAt 什么时候起的（起了很久的 = 升级后没重启）
 */
export interface ControlMeta {
  version: string;
  pid: number;
  startedAt: string;
}

export interface ControlDeps {
  routeMap: Map<string, RouteEntry>;
  cfg: RuntimeConfig;
  health: BackendHealthTable;
  seq: SequenceScheduler;
  /** 进程标识（stats 顶层输出；缺省时用兜底值，保证字段始终存在） */
  meta?: ControlMeta;
}

/** 只取 query 部分（控制端点的 URL 不含 host，不能直接 new URL） */
function queryOf(url: string): URLSearchParams {
  const i = url.indexOf('?');
  return new URLSearchParams(i < 0 ? '' : url.slice(i + 1));
}

/**
 * 尝试把请求当作控制端点处理。
 *
 * 命中即写出响应并返回 { handled: true }；否则返回 { handled: false }，
 * 调用方继续走代理转发。这样 handle 里只剩一行调用。
 */
export function tryHandleControl(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  deps: ControlDeps,
): ControlResult {
  const url = req.url ?? '/';
  const { routeMap, cfg, health, seq } = deps;

  // ── 存活探针 ──
  if (url === '/healthz' || url === '/wb-gateway/healthz') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, routes: routeMap.size, ts: now() }));
    return { handled: true };
  }

  // ── 运行状态：健康表 + 顺序调度（界面「全部恢复」前先看这里）──
  if (req.method === 'GET' && (url === '/wb-gateway/stats' || url === '/wb-gateway/stats/')) {
    // 进程标识：跑的是哪个版本 / 哪个进程 / 什么时候起的。
    // 旧调用方只挑自己声明的字段读，多出来的字段是纯增量，不影响兼容。
    const meta = deps.meta ?? { version: 'unknown', pid: process.pid, startedAt: now() };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        ts: now(),
        version: meta.version,
        pid: meta.pid,
        startedAt: meta.startedAt,
        routes: routeMap.size,
        scheduling: cfg.scheduling,
        budgetMs: cfg.budgetMs,
        backends: health.snapshot(),
        // v3 顺序调度：各模型连续异常 / 组数 / 冷却剩余
        sequence: { config: seq.getConfig(), backends: seq.snapshot() },
      }),
    );
    return { handled: true };
  }

  // ── 手动解禁：清空异常计数与冷却（?key=profile/model 只恢复这一条）──
  if (
    req.method === 'POST' &&
    (url === '/wb-gateway/sequence/reset' || url.startsWith('/wb-gateway/sequence/reset?'))
  ) {
    const key = queryOf(url).get('key') || '';
    let seqCleared = 0;
    let healthCleared = 0;
    if (key) {
      if (seq.resetKey(key)) seqCleared = 1;
      if (health.resetKey(key)) healthCleared = 1;
    } else {
      seqCleared = seq.snapshot().length;
      seq.reset();
      healthCleared = health.reset();
    }
    // 排空 body，避免 keep-alive 连接上残留字节影响下一个请求
    req.resume();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, key: key || null, cleared: seqCleared, healthCleared, ts: now() }));
    return { handled: true };
  }

  // ── 手动停用 / 解除停用单条后端（运营介入：源欠费、要下线）──
  // 用 query 而不是 body：控制端点保持同步处理，不需要解析 JSON 流。
  if (req.method === 'POST' && url.startsWith('/wb-gateway/sequence/block')) {
    const q = queryOf(url);
    const key = q.get('key') || '';
    req.resume();
    if (!key) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'missing key' }));
      return { handled: true };
    }
    if (q.get('off') === '1') {
      const changed = seq.unblock(key);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, key, blocked: false, changed, ts: now() }));
      return { handled: true };
    }
    const minutes = Number(q.get('minutes'));
    const span = Number.isFinite(minutes) && minutes > 0 ? Math.min(minutes, 24 * 60) : 30;
    const until = seq.block(key, span * 60_000);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, key, blocked: true, until, minutes: span, ts: now() }));
    return { handled: true };
  }

  // ── 模型清单（客户端据此填下拉框）──
  if (req.method === 'GET' && (url === '/v1/models' || url === '/v1/models/')) {
    const models = [...routeMap.keys()].sort().map((id) => ({ id, object: 'model', owned_by: 'wb-gateway' }));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ object: 'list', data: models }));
    return { handled: true };
  }

  return { handled: false };
}
