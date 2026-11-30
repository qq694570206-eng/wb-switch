/**
 * 调度与模型状态的策略回归（真实网关 + mock 上游）：
 *
 *   1. round-robin 也要过熔断过滤：open 的后端不再被轮到
 *   2. priority 下熔断后端是「队尾兜底」，不是整批剔除
 *   3. 单条停用 / 单条恢复
 *   4. 「全部恢复」要同时清 health 熔断（否则界面清空但请求仍被跳过）
 *   5. 429 并发闸门：同一后端只让一个请求进入等待
 *
 * 这些行为都在 server.ts / control.ts 里，纯单测覆盖不到「调度顺序」，
 * 只能起真网关看命中次数。
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-sched-health-'));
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

// ── mock 上游：A / B 的成败可切换，便于构造「熔断后再兜底」 ──
const hits = { A: 0, B: 0 };
let aMode = 'fail';
let bMode = 'ok';

const mkUp = (name) =>
  http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      hits[name]++;
      const mode = name === 'A' ? aMode : bMode;
      if (mode === 'rate') {
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '0.15' });
        res.end(JSON.stringify({ error: { message: 'slow down' } }));
        return;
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

const PORT = 7801 + Math.floor(Math.random() * 100);
let gw;

async function writeRoutes(patch = {}) {
  const routes = {
    port: PORT,
    retry: 0,
    scheduling: 'priority',
    // groupSize 拉高：本测试只关心 health 熔断，别让组级冷却掺进来
    scheduler: { groupSize: 999, groupThreshold: 99, cooldownMs: 60_000, cooldownJitter: 0 },
    routes: [
      {
        alias: 'sched-h',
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
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/healthz`);
      if (r.ok) return;
    } catch {
      /* retry */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('网关未能在 6 秒内就绪');
}

const call = async (model = 'sched-h') => {
  const r = await fetch(`http://127.0.0.1:${PORT}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] }),
  });
  const text = await r.text();
  return { status: r.status, text };
};

const stats = async () => (await (await fetch(`http://127.0.0.1:${PORT}/wb-gateway/stats`)).json());
const post = async (p) => {
  const r = await fetch(`http://127.0.0.1:${PORT}${p}`, { method: 'POST' });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
const circuitOf = async (key) => (await stats()).backends.find((b) => b.key === key);

try {
  console.log('· 起网关 + mock 上游');
  await startGateway();

  // ── 构造：A 连续 5 次瞬时失败 → health 熔断 open ──
  for (let i = 0; i < 5; i++) await call();
  const aOpen = await circuitOf('pa/m-a');
  check('A 连续 5 次失败进入熔断', aOpen?.circuit === 'open' && aOpen?.available === false, JSON.stringify(aOpen));

  // ── 1. priority：熔断的 A 作为队尾兜底 ──
  // 让 A 恢复成功、B 开始失败：健康集合只有 B，B 必挂，兜底应轮到 A
  aMode = 'ok';
  bMode = 'fail';
  const aBefore = hits.A;
  const r1 = await call();
  check(
    'priority 熔断后端仍作队尾兜底（B 挂 → A 顶上成功）',
    r1.status === 200 && r1.text.includes('ok-A') && hits.A === aBefore + 1,
    `${r1.status} ${r1.text.slice(0, 80)} hits.A=${hits.A}`,
  );

  // ── 2. round-robin：open 的后端不再被轮到 ──
  // 用例 1 里 A 兜底成功，熔断已清零；这里重新让它连续失败 5 次进 open
  bMode = 'ok';
  aMode = 'fail';
  for (let i = 0; i < 5; i++) await call();
  const aOpen2 = await circuitOf('pa/m-a');
  check('A 再次熔断（轮转用例前置）', aOpen2?.circuit === 'open', JSON.stringify(aOpen2));

  await writeRoutes({ scheduling: 'round-robin' });
  aMode = 'ok'; // 若轮转还打 A，A 会返回 200，命中数就会涨
  const aRoundBefore = hits.A;
  for (let i = 0; i < 3; i++) await call();
  check(
    'round-robin 跳过熔断中的后端',
    hits.A === aRoundBefore,
    `hits.A ${aRoundBefore} → ${hits.A}（应为不变）`,
  );

  // ── 3. 单条停用 / 单条恢复 ──
  await writeRoutes({ scheduling: 'priority' });
  await post('/wb-gateway/sequence/reset');
  const block = await post('/wb-gateway/sequence/block?key=pa/m-a&minutes=5');
  check('单条停用返回 ok', block.status === 200 && block.body.blocked === true, JSON.stringify(block.body));
  const blockedState = (await stats()).sequence.backends.find((b) => b.key === 'pa/m-a');
  check(
    '停用后状态为 blocked + skipped',
    blockedState?.blocked === true && blockedState?.skipped === true && blockedState?.skipReason === 'manual',
    JSON.stringify(blockedState),
  );

  aMode = 'ok';
  const aBlockedBefore = hits.A;
  for (let i = 0; i < 2; i++) await call();
  check('停用中的后端不再被调度', hits.A === aBlockedBefore, `hits.A ${aBlockedBefore} → ${hits.A}`);

  const un = await post('/wb-gateway/sequence/block?key=pa/m-a&off=1');
  const unState = (await stats()).sequence.backends.find((b) => b.key === 'pa/m-a');
  check(
    '解除停用后恢复调度',
    un.status === 200 && unState?.blocked === false && unState?.skipped === false,
    JSON.stringify(unState),
  );

  const single = await post('/wb-gateway/sequence/reset?key=pa/m-a');
  check('单条恢复只清这一条', single.status === 200 && single.body.key === 'pa/m-a', JSON.stringify(single.body));

  // ── 4. 全部恢复要清 health 熔断 ──
  aMode = 'fail';
  for (let i = 0; i < 5; i++) await call();
  const beforeReset = await circuitOf('pa/m-a');
  check('（前置）A 又熔断了', beforeReset?.circuit === 'open', JSON.stringify(beforeReset));
  const all = await post('/wb-gateway/sequence/reset');
  const afterReset = await circuitOf('pa/m-a');
  check(
    '全部恢复同时清掉 health 熔断',
    all.status === 200 && (!afterReset || afterReset.circuit === 'closed' || afterReset.available === true),
    `healthCleared=${all.body.healthCleared} after=${JSON.stringify(afterReset)}`,
  );

  // ── 5. 429 并发闸门 ──
  // 单后端路由、恒 429、允许等 1 次：并发 3 个请求，只有一个应真的等并重试
  await post('/wb-gateway/sequence/reset');
  await writeRoutes({
    scheduling: 'priority',
    rateRetry: 1,
    rateRetryMaxWaitMs: 3000,
    scheduler: { groupSize: 999, groupThreshold: 99, cooldownMs: 60_000, cooldownJitter: 0 },
    routes: [{ alias: 'solo-rate', kind: 'chat', backends: [{ profile: 'pa', model: 'm-a' }] }],
  });
  aMode = 'rate';
  const rateBefore = hits.A;
  const results = await Promise.all([call('solo-rate'), call('solo-rate'), call('solo-rate')]);
  const rateHits = hits.A - rateBefore;
  check('并发 429 都返回 429（不无限重试）', results.every((r) => r.status === 429), results.map((r) => r.status).join(','));
  check(
    '429 并发闸门：3 个并发最多 5 次上游命中（1 等 + 3 首发 + 余量），不是 6 次',
    rateHits <= 5,
    `hits=${rateHits}`,
  );
} catch (err) {
  failed++;
  console.error('  FAIL 测试异常', err?.stack || String(err));
} finally {
  gw?.kill('SIGKILL');
  upA.close();
  upB.close();
  await new Promise((r) => setTimeout(r, 100));
  console.log(`\nsched-health: ${passed} 项通过${failed ? `，${failed} 项失败` : ''}`);
  process.exit(failed ? 1 : 0);
}
