/**
 * v3 顺序调度端到端测试（真实网关 + mock 上游）：
 *   1. 组内严格按序：第 1 个一直 429 → 切第 2 个
 *   2. 连续异常达阈值 → 该模型进冷却 → 后续请求直接跳过它
 *   3. 冷却期间请求不落到冷却模型上（用上游命中计数断言）
 *   4. 冷却到期 → 自动恢复调度
 *   5. 全部冷却 → 快速失败（不逐个打）
 *
 * 用小阈值（groupSize=2 / groupThreshold=1 / cooldown=1.5s）压缩测试时间。
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-seq-e2e-'));
const CLI = path.resolve('dist/cli.js');

let passed = 0;
let failed = 0;
const check = (name, cond, detail = '') => {
  if (cond) { passed++; console.log(`  ok ${name}`); }
  else { failed++; console.error(`  FAIL ${name} ${detail}`); }
};

// ── mock 上游：A 恒 500，B 恒成功，Dead 恒 500（单后端路由用）──
const hits = { A: 0, B: 0 };
const hitsDead = { n: 0 };

const upA = http.createServer((req, res) => {
  req.resume(); req.on('end', () => {
    hits.A++;
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'boom' } }));
  });
});
const upDead = http.createServer((req, res) => {
  req.resume(); req.on('end', () => {
    hitsDead.n++;
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'dead' } }));
  });
});
const upB = http.createServer((req, res) => {
  let body = ''; req.on('data', d => body += d); req.on('end', () => {
    hits.B++;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok-B' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
  });
});

const listen = srv => new Promise(r => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));

const PORT = 7601 + Math.floor(Math.random() * 100);
let gw;

async function startGateway() {
  const routes = {
    port: PORT,
    retry: 0,
    scheduling: 'priority',
    // v3 调度参数：2 次成 1 组，1 组即冷却，冷却 1.5 秒
    scheduler: { groupSize: 2, groupThreshold: 1, cooldownMs: 1500, cooldownJitter: 0 },
    routes: [
      { alias: 'seq-test', kind: 'chat', backends: [{ profile: 'pa', model: 'm-a' }, { profile: 'pb', model: 'm-b' }] },
    ],
  };
  fs.mkdirSync(path.join(ROOT, 'gateway'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'gateway', 'routes.json'), JSON.stringify(routes, null, 2));

  // 两个源，都指向本地 mock
  for (const [name, port, model] of [['pa', await listen(upA), 'm-a'], ['pb', await listen(upB), 'm-b']]) {
    const dir = path.join(ROOT, 'targets', 'workbuddy', 'profiles');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify({
      name,
      models: [{ id: model, name: model, vendor: 'Custom', url: `http://127.0.0.1:${port}/v1/chat/completions`, apiKey: 'k', supportsToolCall: true }],
    }, null, 2));
  }
  fs.writeFileSync(path.join(ROOT, 'current-target.json'), JSON.stringify({ target: 'workbuddy' }));

  gw = spawn('node', [CLI, 'gateway', 'run'], {
    env: { ...process.env, WB_CONFIG_DIR: ROOT, WB_SWITCH_HOME: ROOT, WB_GATEWAY_PORT: String(PORT) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  gw.stdout.on('data', () => {});
  gw.stderr.on('data', () => {});
  gw.stdout.on('data', () => {});
  // 等端口就绪
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/healthz`);
      if (r.ok) return;
    } catch { /* retry */ }
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('网关未能在 6 秒内就绪');
}

const call = async () => {
  const r = await fetch(`http://127.0.0.1:${PORT}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'seq-test', messages: [{ role: 'user', content: 'hi' }] }),
  });
  const text = await r.text();
  return { status: r.status, text };
};

const stats = async () => (await (await fetch(`http://127.0.0.1:${PORT}/wb-gateway/stats`)).json());

try {
  console.log('· 起网关 + mock 上游');
  await startGateway();

  const st0 = await stats();
  const cfg0 = st0.sequence?.config;
  check('scheduler 配置被读取', cfg0?.groupSize === 2 && cfg0?.cooldownMs === 1500 && cfg0?.cooldownJitter === 0,
    JSON.stringify(cfg0));

  // ── 1. 首次请求：A 429 → 切 B 成功 ──
  const r1 = await call();
  check('第 1 次请求成功（A 挂 → B 顶上）', r1.status === 200 && r1.text.includes('ok-B'), `${r1.status} ${r1.text.slice(0, 100)}`);
  check('A 被命中 1 次', hits.A === 1, `hits.A=${hits.A}`);

  // ── 2. 再打 1 次：A 累计 2 次失败 → 达 groupSize=2 → 1 组 → 达 threshold=1 → 冷却 ──
  const r2 = await call();
  check('第 2 次请求仍成功（B 顶上）', r2.status === 200 && r2.text.includes('ok-B'));

  const st1 = await stats();
  const aState = st1.sequence?.backends?.find(b => b.key === 'pa/m-a');
  check('A 已进入冷却', !!aState && aState.cooling === true, JSON.stringify(aState));

  const aHitsBefore = hits.A;
  // ── 3. 冷却期内再请求：不应再打 A ──
  const r3 = await call();
  check('冷却期请求成功', r3.status === 200 && r3.text.includes('ok-B'));
  check('冷却期内 A 未被再次命中（关键：不反复打限流源）', hits.A === aHitsBefore, `hits.A ${aHitsBefore} → ${hits.A}`);

  // ── 4. 等冷却到期 → A 重新纳入（再被尝试）──
  await new Promise(r => setTimeout(r, 1800));
  const st2 = await stats();
  const aAfter = st2.sequence?.backends?.find(b => b.key === 'pa/m-a');
  check('冷却到期后状态重置（不再 cooling）', !aAfter || aAfter.cooling === false, JSON.stringify(aAfter));

  const aBeforeReuse = hits.A;
  const r4 = await call();
  check('恢复后再请求成功', r4.status === 200);
  check('冷却结束后 A 被重新尝试', hits.A > aBeforeReuse, `hits.A ${aBeforeReuse} → ${hits.A}`);

  // ── 5. 单后端路由（之前完全不受保护的场景）──
  // 关键回归：final 分支（最后/唯一后端失败）必须记账，且同一请求的多轮重试只计一次。
  // 这里把 retry 提到 2（单请求最多 3 次尝试）+ 新增只有 1 个死后端的 solo 路由。
  const soloProfileDir = path.join(ROOT, 'targets', 'workbuddy', 'profiles');
  const deadPort = await listen(upDead);
  fs.writeFileSync(path.join(soloProfileDir, 'pc.json'), JSON.stringify({
    name: 'pc',
    models: [{ id: 'm-c', name: 'm-c', vendor: 'Custom', url: `http://127.0.0.1:${deadPort}/v1/chat/completions`, apiKey: 'k' }],
  }, null, 2));
  const routes2 = {
    port: PORT,
    retry: 2,
    scheduling: 'priority',
    // 冷却要明显长于「3 次尝试 + 退避」的耗时，否则断言时已过期
    scheduler: { groupSize: 2, groupThreshold: 1, cooldownMs: 4000, cooldownJitter: 0 },
    routes: [
      { alias: 'seq-test', kind: 'chat', backends: [{ profile: 'pa', model: 'm-a' }, { profile: 'pb', model: 'm-b' }] },
      { alias: 'solo', kind: 'chat', backends: [{ profile: 'pc', model: 'm-c' }] },
    ],
  };
  fs.writeFileSync(path.join(ROOT, 'gateway', 'routes.json'), JSON.stringify(routes2, null, 2));

  const callSolo = async () => {
    const r = await fetch(`http://127.0.0.1:${PORT}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'solo', messages: [{ role: 'user', content: 'hi' }] }),
    });
    const text = await r.text();
    return { status: r.status, text, retryAfter: r.headers.get('retry-after'), rid: r.headers.get('x-wb-gateway') };
  };

  const deadBefore = hitsDead.n;
  const s1 = await callSolo();
  check('单后端路由失败被透传', s1.status === 500, `${s1.status}`);
  check('单后端路由一次请求重试 3 次', hitsDead.n - deadBefore === 3, `实际 ${hitsDead.n - deadBefore} 次`);

  let stSolo = (await stats()).sequence?.backends?.find(b => b.key === 'pc/m-c');
  check('单后端路由的失败已计入调度（原先永远为 0）', !!stSolo && stSolo.consecutive === 1,
    JSON.stringify(stSolo));
  check('同请求多轮重试只计 1 次（rid 去重）', stSolo?.consecutive === 1, `consecutive=${stSolo?.consecutive}`);

  const s2 = await callSolo();
  check('第 2 个请求仍失败', s2.status === 500, `${s2.status}`);
  stSolo = (await stats()).sequence?.backends?.find(b => b.key === 'pc/m-c');
  check('单后端路由进入冷却（2 次成 1 组 → 达阈值）', stSolo?.cooling === true, JSON.stringify(stSolo));
  check('冷却时保留组证据', stSolo?.groups >= 1, JSON.stringify(stSolo));

  const deadBeforeCooling = hitsDead.n;
  const s3 = await callSolo();
  check('全冷却 → 503（不再是含混的 502）', s3.status === 503, `${s3.status} ${s3.text.slice(0, 120)}`);
  check('全冷却 → 上游零命中（不再逐个打一遍）', hitsDead.n === deadBeforeCooling,
    `冷却期仍打上游 ${hitsDead.n - deadBeforeCooling} 次`);
  check('全冷却 → 带 Retry-After 头', !!s3.retryAfter && Number(s3.retryAfter) > 0, `retry-after=${s3.retryAfter}`);
  check('冷却期响应体含 all-cooling 诊断', s3.text.includes('all-cooling'), s3.text.slice(0, 160));

  await new Promise(r => setTimeout(r, 4300));
  stSolo = (await stats()).sequence?.backends?.find(b => b.key === 'pc/m-c');
  check('单后端路由冷却到期后自动解禁', !stSolo || stSolo.cooling === false, JSON.stringify(stSolo));

} catch (e) {
  failed++;
  console.error('  FAIL 异常：', e.message);
} finally {
  try { gw?.kill('SIGTERM'); } catch { /* ignore */ }
  upA.close(); upB.close(); upDead.close();
  fs.rmSync(ROOT, { recursive: true, force: true });
}

console.log(`\nsequence-e2e: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
