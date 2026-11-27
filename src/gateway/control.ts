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

export interface ControlDeps {
  routeMap: Map<string, RouteEntry>;
  cfg: RuntimeConfig;
  health: BackendHealthTable;
  seq: SequenceScheduler;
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
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        ts: now(),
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

  // ── 手动解禁：清空异常计数与冷却 ──
  if (req.method === 'POST' && url === '/wb-gateway/sequence/reset') {
    const before = seq.snapshot().length;
    seq.reset();
    // 排空 body，避免 keep-alive 连接上残留字节影响下一个请求
    req.resume();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, cleared: before, ts: now() }));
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
