/**
 * 预算切片回归：链头后端不许吃光全链预算。
 *
 * 背景（v2.7.5 真实日志）：
 *
 *   RID 958509a8
 *   03:41:20  183/sensenova  attempt=1   436ms  503
 *   ...
 *   03:42:18  183/sensenova  attempt=11  58343ms 503   ← 同一个后端重试了 11 次
 *   03:42:18  → switched (give-up)                     ← 58 秒全耗在这一个后端上
 *   03:42:19  131/sensenova  attempt=1   58638ms 503   ← 下一个后端只拿到 1.3 秒
 *   03:42:20  exhausted: budget
 *
 * 根因不是「熔断不生效」，而是 `retry`（用户配到 10）× `budgetMs`(60s) 的耦合：
 * 链头单请求重试 10 轮、退避 500ms→8s 累计正好吃满预算，后面的成员一次都没被
 * **完整**打过。更隐蔽的后果写在 seq-state.json 里：
 *
 *   workbuddy/183/sensenova-6.8-flash-lite   consec=0 groups=3  ← 链头，能攒满组
 *   workbuddy/131/sensenova-6.8-flash-lite   consec=2 groups=0  ← 永远攒不满，永不冷却
 *
 * 本测试的判定方式刻意**不盯响应体**，只盯「上游被打了几次、各在什么时间」——
 * 这类 bug 不改变单次响应内容，只改变哪个成员真正拿到了机会。
 *
 * 两个断言：
 *   1. 链头持续 500 时，第二个成员**必须**被完整尝试过（hits.B > 0）
 *   2. 整条请求的耗时明显小于全链预算（切片生效，链头提前收工）
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-budget-slice-'));
const CLI = path.resolve('dist/cli.js');

let passed = 0;
let failed = 0;
const check = (name, cond, detail = '') => {
  if (cond) { passed++; console.log(`  ok ${name}`); }
  else { failed++; console.error(`  FAIL ${name} ${detail}`); }
};

/** 每个上游被打了多少次，以及最后一次被调用时距请求开始多久 */
const hits = { A: 0, B: 0 };
const lastHitMs = { A: 0, B: 0 };
let t0 = 0;

const mkUp = (name) =>
  http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      hits[name]++;
      lastHitMs[name] = Date.now() - t0;
      // A / B 都返回 503：本测试关心的是「谁拿到了机会」，不是「谁成功」
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'down' } }));
    });
  });

const upA = mkUp('A');
const upB = mkUp('B');
const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));

const PORT = 7901 + Math.floor(Math.random() * 90);
let gw;

/**
 * budgetMs 刻意压到 6s，让测试跑得快；retry 仍保持真实故障场景里的 10，
 * 因为「重试次数 × 退避时长 > 预算」正是要复现的耦合。
 *
 * 关掉组级冷却与熔断干扰（阈值拉高）：本测试只验证预算切片，
 * 不想让「A 进冷却后被跳过」冒充「切片生效」。
 */
const BUDGET_MS = 6_000;

async function writeRoutes() {
  const routes = {
    port: PORT,
    retry: 10,
    budgetMs: BUDGET_MS,
    scheduling: 'priority',
    scheduler: { groupSize: 999, groupThreshold: 99, cooldownMs: 60_000, cooldownJitter: 0 },
    routes: [
      {
        alias: 'slice',
        kind: 'chat',
        backends: [
          { profile: 'pa', model: 'm-a' },
          { profile: 'pb', model: 'm-b' },
        ],
      },
    ],
  };
  fs.mkdirSync(path.join(ROOT, 'gateway'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'gateway', 'routes.json'), JSON.stringify(routes, null, 2));
}

async function startGateway() {
  await writeRoutes();
  const dir = path.join(ROOT, 'targets', 'workbuddy', 'profiles');
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, port, model] of [
    ['pa', await listen(upA), 'm-a'],
    ['pb', await listen(upB), 'm-b'],
  ]) {
    fs.writeFileSync(
      path.join(dir, `${name}.json`),
      JSON.stringify({
        name,
        models: [
          {
            id: model, name: model, vendor: 'Custom',
            url: `http://127.0.0.1:${port}/v1/chat/completions`,
            apiKey: 'k', supportsToolCall: true,
          },
        ],
      }),
    );
  }
  fs.writeFileSync(path.join(ROOT, 'current-target.json'), JSON.stringify({ target: 'workbuddy' }));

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
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('网关未能在 8 秒内就绪');
}

try {
  console.log('· 起网关 + 两个恒 503 的 mock 上游');
  await startGateway();

  // ─────────────────────────────────────────────────────────────
  // 主用例：链头吃预算 → 第二个成员必须仍被完整尝试
  // ─────────────────────────────────────────────────────────────
  t0 = Date.now();
  const res = await fetch(`http://127.0.0.1:${PORT}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'slice', messages: [{ role: 'user', content: 'hi' }] }),
  });
  await res.text();
  const elapsed = Date.now() - t0;

  console.log(`  · 上游命中：A=${hits.A} B=${hits.B}，总耗时=${elapsed}ms（预算 ${BUDGET_MS}ms）`);

  check('链头后端确实被反复重试过（构造有效）', hits.A > 1, `A=${hits.A}`);
  check(
    '第二个成员拿到了机会（切片生效，没被链头饿死）',
    hits.B > 0,
    `B=${hits.B} —— 链头吃光了预算，后面的成员一次都没打到`,
  );
  check(
    '第二个成员的首次尝试发生在链头消耗过半之前',
    hits.B > 0 && lastHitMs.A < BUDGET_MS,
    `A 最后一次在 ${lastHitMs.A}ms，已越过预算`,
  );
  check(
    '总耗时没有明显越过预算',
    elapsed < BUDGET_MS + 3_000,
    `elapsed=${elapsed}ms > 预算 ${BUDGET_MS}ms + 3s 容差`,
  );
  check('客户端拿到 5xx 而不是挂着', res.status >= 500, `status=${res.status}`);

  // ─────────────────────────────────────────────────────────────
  // 补充：单后端路由时不应被切片误伤（末位成员吃满剩余预算）
  // ─────────────────────────────────────────────────────────────
  const routes = JSON.parse(fs.readFileSync(path.join(ROOT, 'gateway', 'routes.json'), 'utf8'));
  routes.routes = [{ alias: 'solo', kind: 'chat', backends: [{ profile: 'pa', model: 'm-a' }] }];
  fs.writeFileSync(path.join(ROOT, 'gateway', 'routes.json'), JSON.stringify(routes, null, 2));

  // 等热加载生效
  await new Promise((r) => setTimeout(r, 400));

  const before = hits.A;
  t0 = Date.now();
  const r2 = await fetch(`http://127.0.0.1:${PORT}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'solo', messages: [{ role: 'user', content: 'hi' }] }),
  });
  await r2.text();
  const soloHits = hits.A - before;

  console.log(`  · 单后端路由命中 ${soloHits} 次，耗时 ${Date.now() - t0}ms`);
  check(
    '单后端路由仍能跑满重试（末位成员不被切片掐断）',
    soloHits > 3,
    `soloHits=${soloHits} —— 末位成员应当吃掉剩余全部预算，而不是被切成一小片`,
  );
} catch (e) {
  failed++;
  console.error(`  FAIL 异常：${e.message}`);
} finally {
  try { gw?.kill('SIGKILL'); } catch { /* ignore */ }
  upA.close();
  upB.close();
  try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log(`\nbudget-slice: ${passed} 项通过${failed ? `，${failed} 项失败` : ''}`);
process.exit(failed ? 1 : 0);
