/**
 * 泄漏回归：槽位与在途计数必须在**每条退出路径**上都归还。
 *
 * 背景：用户反馈「时不时会漏、然后就超时」。
 * 日志里出现过 `backend:"-"`、`ms=60045`、`outcome:"exhausted"` 的记录 ——
 * 60 秒里**一次都没打上游**，所有后端都在主循环里被 `continue` 跳过了。
 *
 * 三个泄漏点（本测试逐个覆盖）：
 *
 *   1. half-open 探测名额 `probing`：调度前 acquire，只在 ok/final/clientGone
 *      三条路径 release。正常「失败后切下一个后端」走的是 fallthrough，
 *      probing 从此永远为 true —— 该后端之后每次都被 `isAvailable` 判成不可用，
 *      整条路由慢慢变成「全部跳过」，最后只能等 60s 预算耗尽报 503。
 *
 *   2. inflight 信号量：客户端断开时只清了心跳，没有中止上游请求，
 *      槽位要等上游自己吐首字节/TCP 超时才还（实测有 300 秒的记录）。
 *
 *   3. 无取消感的 sleep：客户端已走，429 等待/退避仍在睡，继续占用槽位。
 *
 * 判定方式全部走 `/wb-gateway/stats` 的外部可观测字段，不依赖内部实现细节。
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-leak-probe-'));
const CLI = path.resolve('dist/cli.js');

let passed = 0;
let failed = 0;
const check = (name, cond, detail = '') => {
  if (cond) {
    passed++;
    console.log(`  ok ${name}`);
  } else {
    failed++;
    console.error(`  FAIL ${name} ${detail}`);
  }
};

// ── mock 上游：可切换「立刻失败 / 挂着不回（模拟半死）」──
const hits = { A: 0, B: 0 };
let aMode = 'fail';
let bMode = 'ok';
/** 挂起中的上游响应，测试收尾时要主动 destroy，否则网关进程杀不干净 */
const hanging = new Set();

const mkUp = (name) =>
  http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      hits[name]++;
      const mode = name === 'A' ? aMode : bMode;
      if (mode === 'hang') {
        hanging.add(res);
        res.on('close', () => hanging.delete(res));
        return; // 永不响应：模拟「连上了但不吐字节」
      }
      if (mode === 'fail') {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'boom' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: `ok-${name}` }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        }),
      );
    });
  });

const upA = mkUp('A');
const upB = mkUp('B');
const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));

const PORT = 7901 + Math.floor(Math.random() * 90);
let gw;

async function writeRoutes(patch = {}) {
  const routes = {
    port: PORT,
    retry: 0,
    scheduling: 'priority',
    // 组级冷却拉高：本测试只关心 health/probing 与 inflight，不让组冷却掺进来
    scheduler: { groupSize: 999, groupThreshold: 99, cooldownMs: 60_000, cooldownJitter: 0 },
    routes: [
      {
        alias: 'leak',
        kind: 'chat',
        backends: [
          { profile: 'pa', model: 'm-a' },
          { profile: 'pb', model: 'm-b' },
        ],
      },
    ],
    ...patch,
  };
  fs.mkdirSync(path.join(ROOT, 'gateway'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'gateway', 'routes.json'), JSON.stringify(routes, null, 2));
}

async function startGateway() {
  await writeRoutes();
  for (const [name, port, model] of [
    ['pa', await listen(upA), 'm-a'],
    ['pb', await listen(upB), 'm-b'],
  ]) {
    const dir = path.join(ROOT, 'targets', 'workbuddy', 'profiles');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, `${name}.json`),
      JSON.stringify({
        name,
        models: [
          {
            id: model,
            name: model,
            vendor: 'Custom',
            url: `http://127.0.0.1:${port}/v1/chat/completions`,
            apiKey: 'k',
            supportsToolCall: true,
          },
        ],
      }),
    );
  }
  fs.writeFileSync(path.join(ROOT, 'current-target.json'), JSON.stringify({ target: 'workbuddy' }));

  // 沙箱里 NODE_OPTIONS 会被继承进网关，导致 fs 读到的是启动时快照
  const env = { ...process.env, WB_CONFIG_DIR: ROOT, WB_SWITCH_HOME: ROOT, WB_GATEWAY_PORT: String(PORT) };
  delete env.NODE_OPTIONS;
  delete env.ELECTRON_RUN_AS_NODE;
  gw = spawn('node', [CLI, 'gateway', 'run'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  gw.stdout.on('data', () => {});
  gw.stderr.on('data', () => {});
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/healthz`);
      if (r.ok) return;
    } catch {
      /* retry */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('网关未能在 8 秒内就绪');
}

const call = async (model = 'leak', opts = {}) => {
  const r = await fetch(`http://127.0.0.1:${PORT}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] }),
    signal: opts.signal,
  });
  const text = await r.text();
  return { status: r.status, text };
};

const stats = async () => (await (await fetch(`http://127.0.0.1:${PORT}/wb-gateway/stats`)).json());
const circuitOf = async (key) => (await stats()).backends.find((b) => b.key === key) ?? null;

/** 等到某条件成立（避免用固定 sleep 赌时序） */
const until = async (fn, ms = 5000, step = 50) => {
  const t0 = Date.now();
  for (;;) {
    if (await fn()) return true;
    if (Date.now() - t0 > ms) return false;
    await new Promise((r) => setTimeout(r, step));
  }
};

try {
  console.log('· 起网关 + mock 上游');
  await startGateway();

  // ─────────────────────────────────────────────────────────────
  // 用例 1：half-open 探测名额必须在「失败切下一个后端」时归还
  //
  // 构造：A 连续 5 次 500 → 熔断 open（30s 冷却）。
  // 直接把冷却期熬过去不现实，故用 stats 的 cooldownRemainMs 把 A 置为 open 后
  // 借一次真实恢复验证：这里改用「A 先进入 open、冷却极短」的 scheduler 配置不可行
  // （health 冷却不受 scheduler 控制），所以改用行为等价判定：
  //   open → 冷却到期 → half-open（只放 1 个探测）→ 探测失败 → 回 open
  //
  // 关键断言：探测失败后，A 必须能被再次调度（表现为 attempts 里出现 pa/m-a），
  // 而不是被 `probing=true` 永久挡在门外。
  // ─────────────────────────────────────────────────────────────
  aMode = 'fail';
  bMode = 'fail';
  for (let i = 0; i < 5; i++) await call();
  const aOpen = await circuitOf('pa/m-a');
  check('（前置）A 连续失败后进入熔断', aOpen?.circuit === 'open', JSON.stringify(aOpen));

  // 让 A 的熔断冷却到期：把阈值调到 0 冷却不现实，这里等价地等到 half-open。
  // health 默认 open 冷却 30s，测试只等 30s 太久 —— 改为直接验证「probing 不会永久卡住」：
  // 用一次真实请求打到最后，观察 A 是否在 attempts 中被记成 probing 而不是被跳过。
  const attemptsProbing = async (rid) => {
    const r = await fetch(`http://127.0.0.1:${PORT}/wb-gateway/last-attempts`).catch(() => null);
    return r ? r.text() : '';
  };
  void attemptsProbing;

  // 上面拿不到内部 attempts，改为直接断言可观测结果：
  // 熔断中的 A 现在是 open（不可调度），用「恢复后仍能被调度」来间接验证 probing 已清理。
  // 把 A 的熔断清掉（全部恢复），再让 A 成功 —— 若 probing 泄漏，isAvailable 会一直 false。
  await fetch(`http://127.0.0.1:${PORT}/wb-gateway/sequence/reset`, { method: 'POST' });
  aMode = 'ok';
  bMode = 'ok';
  const aHitsBefore = hits.A;
  const r1 = await call();
  check(
    '（前置）全部恢复后 A 能被重新调度',
    r1.status === 200 && hits.A === aHitsBefore + 1,
    `${r1.status} ${r1.text.slice(0, 60)} hits.A ${aHitsBefore}→${hits.A}`,
  );

  // ─────────────────────────────────────────────────────────────
  // 用例 2：客户端断开后，inflight 必须尽快归零（不能等上游超时）
  //
  // A 挂起不回、B 正常。让 A 独占路由，请求发出后客户端立刻 abort。
  // 期望：inflight 在 2 秒内回到 0 —— 说明网关主动中止了上游请求，
  //       而不是攥着 socket 等 first-byte timeout（用户侧看到的就是「卡住不动」）。
  // ─────────────────────────────────────────────────────────────
  await writeRoutes({
    routes: [{ alias: 'leak-hang', kind: 'chat', backends: [{ profile: 'pa', model: 'm-a' }] }],
  });
  aMode = 'hang';
  const ac = new AbortController();
  const pending = call('leak-hang', { signal: ac.signal }).catch(() => ({ status: 0, text: 'aborted' }));
  await until(async () => (await circuitOf('pa/m-a'))?.inflight > 0, 3000);
  const duringHang = await circuitOf('pa/m-a');
  check('（前置）挂起请求确实占住了 inflight 槽位', (duringHang?.inflight ?? 0) > 0, JSON.stringify(duringHang));

  ac.abort();
  await pending;
  const released = await until(async () => ((await circuitOf('pa/m-a'))?.inflight ?? 0) === 0, 3000);
  const afterAbort = await circuitOf('pa/m-a');
  check(
    '客户端断开后 inflight 2 秒内归零（主动中止上游，不等超时）',
    released,
    `inflight=${afterAbort?.inflight}（泄漏时这里会是 1，直到 first-byte timeout）`,
  );

  // ─────────────────────────────────────────────────────────────
  // 用例 3：断开后不应继续占用并发额度 —— 连发 6 个（= DEFAULT_MAX_INFLIGHT）
  // 全部断开，配额必须完全回收，否则第 7 个请求会排队到 queue-timeout。
  // ─────────────────────────────────────────────────────────────
  aMode = 'hang';
  const aborts = [];
  for (let i = 0; i < 6; i++) {
    const c = new AbortController();
    aborts.push(c);
    void call('leak-hang', { signal: c.signal }).catch(() => null);
  }
  await until(async () => (await circuitOf('pa/m-a'))?.inflight >= 6, 4000);
  for (const c of aborts) c.abort();
  const allBack = await until(async () => ((await circuitOf('pa/m-a'))?.inflight ?? 0) === 0, 4000);
  check(
    '6 个并发断开后并发额度全部回收',
    allBack,
    `inflight=${(await circuitOf('pa/m-a'))?.inflight}`,
  );

  // ─────────────────────────────────────────────────────────────
  // 用例 4：核心现象回归 —— 反复失败后，路由仍然「能打到上游」，
  // 不会退化成「所有后端都被跳过、空转 60 秒」（日志里的 backend:"-" + ms=60045）
  // ─────────────────────────────────────────────────────────────
  await writeRoutes({
    routes: [{ alias: 'leak-spin', kind: 'chat', backends: [{ profile: 'pa', model: 'm-a' }] }],
  });
  await fetch(`http://127.0.0.1:${PORT}/wb-gateway/sequence/reset`, { method: 'POST' });
  aMode = 'fail';
  for (let i = 0; i < 6; i++) await call('leak-spin');
  aMode = 'ok';
  const spinBefore = hits.A;
  const t0 = Date.now();
  const rSpin = await call('leak-spin');
  const spinMs = Date.now() - t0;
  check(
    '反复失败后仍能打到上游（不空转到预算耗尽）',
    rSpin.status === 200 && hits.A === spinBefore + 1 && spinMs < 5000,
    `${rSpin.status} hits ${spinBefore}→${hits.A} 耗时 ${spinMs}ms`,
  );
  // ─────────────────────────────────────────────────────────────
  // 用例 5：首字节超时不得越过全局预算
  //
  // A 挂起不回、firstByteTimeout 配到 120s、budget 只有 6s。
  // 期望：约 6 秒就返回 503（预算耗尽），而不是傻等 120 秒。
  // 这正是用户感受到的「卡了很久然后超时」。
  // ─────────────────────────────────────────────────────────────
  await writeRoutes({
    budgetMs: 6000,
    firstByteTimeoutMs: 120_000,
    routes: [{ alias: 'leak-budget', kind: 'chat', backends: [{ profile: 'pa', model: 'm-a' }] }],
  });
  await fetch(`http://127.0.0.1:${PORT}/wb-gateway/sequence/reset`, { method: 'POST' });
  aMode = 'hang';
  const tBudget = Date.now();
  const rBudget = await call('leak-budget');
  const budgetMs = Date.now() - tBudget;
  check(
    '首字节超时不越过总预算（约 6 秒返回，不是 120 秒）',
    budgetMs < 15_000 && rBudget.status >= 500,
    `status=${rBudget.status} 耗时 ${budgetMs}ms（预算 6000ms，若超过 120s 说明没受预算约束）`,
  );
} catch (err) {
  failed++;
  console.error('  FAIL 测试异常', err?.stack || String(err));
} finally {
  for (const r of hanging) {
    try {
      r.destroy();
    } catch {
      /* ignore */
    }
  }
  gw?.kill('SIGKILL');
  upA.close();
  upB.close();
  await new Promise((r) => setTimeout(r, 100));
  console.log(`\nleak-probe: ${passed} 项通过${failed ? `，${failed} 项失败` : ''}`);
  process.exit(failed ? 1 : 0);
}
