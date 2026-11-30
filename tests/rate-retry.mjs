/**
 * 429 限流重试策略端到端测试（真实网关 + mock 上游）。
 *
 * 策略约定（见 server.ts 的 rateGate）：
 *   - 有备胎 → 立即切下一个，**不等待**（零延迟优先）
 *   - 无备胎 → 按 Retry-After 等待后重试；没有 Retry-After 时按 1s 退避
 *   - Retry-After 超过 rateRetryMaxWaitMs → 不等，直接失败
 *   - quota 型 429 → 永不重试（欠费等待是纯浪费）
 *   - rateRetry=0 → 关闭，回到「遇到 429 立刻切换」的老行为
 *
 * 用例：
 *   1. 单后端 429(Retry-After:0.3) → 等 300ms 后重试成功
 *   2. 单后端 429(无头) → 按 1s 退避后成功
 *   3. 单后端 quota 429 → 不重试，命中 1 次
 *   4. 单后端 429(Retry-After:30) → 超上限不等，命中 1 次
 *   5. 双后端：第一个恒 429 → 立即切第二个（耗时 < 800ms，证明没等）
 *   6. rateRetry=0 → 热加载后不重试
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-rate-'));
const CLI = path.resolve('dist/cli.js');

let passed = 0;
let failed = 0;
const check = (name, cond, detail = '') => {
  if (cond) { passed++; console.log(`  ok ${name}`); }
  else { failed++; console.error(`  FAIL ${name} ${detail}`); }
};

const okBody = (tag) => JSON.stringify({
  choices: [{ message: { role: 'assistant', content: `ok-${tag}` }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 1, completion_tokens: 1 },
});
const rateBody = JSON.stringify({ error: { message: 'rate limit exceeded' } });

/** 计数器：每个上游各一份 */
const hits = {};
const mkUp = (name, handler) => {
  hits[name] = 0;
  return http.createServer((req, res) => {
    req.resume();
    req.on('end', () => { hits[name]++; handler(res, hits[name]); });
  });
};

// 1) 第一次 429（带 0.3s），之后成功
const upRate = mkUp('rate', (res, n) => {
  if (n === 1) {
    res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '0.3' });
    res.end(rateBody);
  } else {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(okBody('rate'));
  }
});

// 2) 第一次 429（无 Retry-After），之后成功 → 走 1s 退避
const upNoHdr = mkUp('nohdr', (res, n) => {
  if (n === 1) {
    res.writeHead(429, { 'content-type': 'application/json' });
    res.end(rateBody);
  } else {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(okBody('nohdr'));
  }
});

// 3) 配额型：恒 429 + 欠费语义
const upQuota = mkUp('quota', (res) => {
  res.writeHead(429, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: { message: 'insufficient quota, please recharge' } }));
});

// 4) 长 Retry-After：30s，超过上限
const upLong = mkUp('long', (res) => {
  res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '30' });
  res.end(rateBody);
});

// 5) 恒 429（作为有备胎场景的第一位）
const upAlways429 = mkUp('always429', (res) => {
  res.writeHead(429, { 'content-type': 'application/json' });
  res.end(rateBody);
});

// 恒成功（备胎）
const upOk = mkUp('ok', (res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(okBody('ok'));
});

// 6) rateRetry=0 用：第一次 429 后成功（若重试就会成功，不重试则停在 429）
const upOff = mkUp('off', (res, n) => {
  if (n === 1) {
    res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '0.2' });
    res.end(rateBody);
  } else {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(okBody('off'));
  }
});

// 7) 流式：第一次 429，第二次回 SSE（模拟 WorkBuddy 真实请求形态）
const upStream = mkUp('stream', (res, n) => {
  if (n === 1) {
    res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '0.2' });
    res.end(rateBody);
    return;
  }
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' });
  res.write('data: {"choices":[{"delta":{"content":"stream-ok"},"finish_reason":null}]}\n\n');
  res.write('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n');
  res.write('data: [DONE]\n\n');
  res.end();
});

const listen = srv => new Promise(r => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));

const PORT = 7701 + Math.floor(Math.random() * 100);
let gw;

const SOURCES = [
  ['p-rate', upRate, 'm-rate'],
  ['p-nohdr', upNoHdr, 'm-nohdr'],
  ['p-quota', upQuota, 'm-quota'],
  ['p-long', upLong, 'm-long'],
  ['p-429', upAlways429, 'm-429'],
  ['p-ok', upOk, 'm-ok'],
  ['p-off', upOff, 'm-off'],
  ['p-stream', upStream, 'm-stream'],
];

async function writeRoutes(rateRetry) {
  const routes = {
    port: PORT,
    retry: 0,
    scheduling: 'priority',
    rateRetry,
    rateRetryMaxWaitMs: 5000,
    // 阈值拉高：本测试只关心 429 重试，不想被组级冷却干扰
    scheduler: { groupSize: 100, groupThreshold: 100, cooldownMs: 60_000, cooldownJitter: 0 },
    routes: [
      { alias: 'solo-rate', kind: 'chat', backends: [{ profile: 'p-rate', model: 'm-rate' }] },
      { alias: 'solo-nohdr', kind: 'chat', backends: [{ profile: 'p-nohdr', model: 'm-nohdr' }] },
      { alias: 'solo-quota', kind: 'chat', backends: [{ profile: 'p-quota', model: 'm-quota' }] },
      { alias: 'solo-long', kind: 'chat', backends: [{ profile: 'p-long', model: 'm-long' }] },
      {
        alias: 'pair',
        kind: 'chat',
        backends: [{ profile: 'p-429', model: 'm-429' }, { profile: 'p-ok', model: 'm-ok' }],
      },
      { alias: 'solo-off', kind: 'chat', backends: [{ profile: 'p-off', model: 'm-off' }] },
      { alias: 'solo-stream', kind: 'chat', backends: [{ profile: 'p-stream', model: 'm-stream' }] },
    ],
  };
  fs.mkdirSync(path.join(ROOT, 'gateway'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'gateway', 'routes.json'), JSON.stringify(routes, null, 2));
}

async function startGateway() {
  await writeRoutes(1);
  const dir = path.join(ROOT, 'targets', 'workbuddy', 'profiles');
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, srv, model] of SOURCES) {
    const port = await listen(srv);
    fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify({
      name,
      models: [{
        id: model, name: model, vendor: 'Custom',
        url: `http://127.0.0.1:${port}/v1/chat/completions`,
        apiKey: 'k', supportsToolCall: true,
      }],
    }, null, 2));
  }
  fs.writeFileSync(path.join(ROOT, 'current-target.json'), JSON.stringify({ target: 'workbuddy' }));

  // 沙箱里 NODE_OPTIONS / ELECTRON_RUN_AS_NODE 会被子进程继承，
  // 导致网关的文件读取被 broker 化、停在启动快照（配置热加载失效）。
  const env = {
    ...process.env,
    WB_CONFIG_DIR: ROOT,
    WB_SWITCH_HOME: ROOT,
    WB_GATEWAY_PORT: String(PORT),
  };
  delete env.NODE_OPTIONS;
  delete env.ELECTRON_RUN_AS_NODE;
  gw = spawn('node', [CLI, 'gateway', 'run'], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  gw.stdout.on('data', () => {});
  gw.stderr.on('data', () => {});
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/healthz`);
      if (r.ok) return;
    } catch { /* 未就绪 */ }
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('网关未能在 8 秒内就绪');
}

const call = async (model, stream = false) => {
  const t0 = Date.now();
  const r = await fetch(`http://127.0.0.1:${PORT}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model, stream, messages: [{ role: 'user', content: 'hi' }] }),
  });
  const text = await r.text();
  return { status: r.status, text, ms: Date.now() - t0 };
};

const stats = async () => (await (await fetch(`http://127.0.0.1:${PORT}/wb-gateway/stats`)).json());

try {
  console.log('· 起网关 + mock 上游');
  await startGateway();

  // ── 1. Retry-After: 0.3 → 精确等待后重试成功 ──
  const r1 = await call('solo-rate');
  check('单后端 429(Retry-After) 最终成功', r1.status === 200 && r1.text.includes('ok-rate'),
    `${r1.status} ${r1.text.slice(0, 120)}`);
  check('重试一次（上游命中 2 次）', hits.rate === 2, `hits=${hits.rate}`);
  check('确实等了 Retry-After（≥250ms）', r1.ms >= 250, `${r1.ms}ms`);

  // ── 2. 无 Retry-After → 1s 退避 ──
  const r2 = await call('solo-nohdr');
  check('无 Retry-After 时也能救回', r2.status === 200 && r2.text.includes('ok-nohdr'),
    `${r2.status} ${r2.text.slice(0, 120)}`);
  check('命中 2 次', hits.nohdr === 2, `hits=${hits.nohdr}`);
  check('走默认退避（≥800ms）', r2.ms >= 800, `${r2.ms}ms`);

  // ── 3. 配额型 429 不重试 ──
  const r3 = await call('solo-quota');
  check('配额型 429 透传', r3.status === 429, `${r3.status}`);
  check('配额型不重试（命中 1 次）', hits.quota === 1, `hits=${hits.quota}`);

  // ── 4. Retry-After 超上限 → 不等 ──
  const r4 = await call('solo-long');
  check('长等待 429 透传', r4.status === 429, `${r4.status}`);
  check('超上限不重试（命中 1 次）', hits.long === 1, `hits=${hits.long}`);
  check('没有真的等 30s（<2000ms）', r4.ms < 2000, `${r4.ms}ms`);

  // ── 5. 有备胎 → 零等待切换 ──
  const r5 = await call('pair');
  check('有备胎时切下一个成功', r5.status === 200 && r5.text.includes('ok-ok'),
    `${r5.status} ${r5.text.slice(0, 120)}`);
  check('第一位命中 1 次', hits.always429 === 1, `hits=${hits.always429}`);
  check('没有干等限流源（<800ms）', r5.ms < 800, `${r5.ms}ms`);

  // ── 6. 流式：WorkBuddy 默认形态，开流后遇 429 也要能等到重试 ──
  // 关键：流式请求在进主循环前就写了 200 + SSE 头（为了发心跳），
  // 所以这里只能靠 body 里有没有真实内容来判断重试是否生效。
  const rs = await call('solo-stream', true);
  check('流式 429 后重试成功', rs.status === 200 && rs.text.includes('stream-ok'),
    `${rs.status} ${rs.text.slice(0, 160)}`);
  check('流式重试命中 2 次', hits.stream === 2, `hits=${hits.stream}`);
  check('流式没有下发上游错误', !rs.text.includes('上游 429'), rs.text.slice(0, 160));

  // ── 7. rateRetry=0 → 关闭重试（热加载生效）──
  await writeRoutes(0);
  const r6 = await call('solo-off');
  check('关闭后 429 直接透传', r6.status === 429, `${r6.status}`);
  check('关闭后不重试（命中 1 次）', hits.off === 1, `hits=${hits.off}`);

  // ── 7. 等待重试成功不该污染组级异常计数 ──
  const st = await stats();
  const rateState = st.sequence?.backends?.find(b => b.key === 'p-rate/m-rate');
  check('等待后成功不计连续异常', !rateState || rateState.consecutive === 0, JSON.stringify(rateState));
} catch (err) {
  failed++;
  console.error(`  FAIL 测试异常：${err?.stack ?? err}`);
} finally {
  try { gw?.kill('SIGTERM'); } catch { /* ignore */ }
  await new Promise(r => setTimeout(r, 200));
  for (const srv of [upRate, upNoHdr, upQuota, upLong, upAlways429, upOk, upOff]) {
    try { srv.close(); } catch { /* ignore */ }
  }
  try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log(`\n${failed === 0 ? 'PASS' : 'FAIL'}  passed=${passed} failed=${failed}`);
process.exit(failed === 0 ? 0 : 1);
