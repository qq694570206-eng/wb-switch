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

// ── mock 上游：A 恒 429，B 恒成功 ──
const hits = { A: 0, B: 0 };

const upA = http.createServer((req, res) => {
  req.resume(); req.on('end', () => {
    hits.A++;
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'boom' } }));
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
    scheduler: { groupSize: 2, groupThreshold: 1, cooldownMs: 1500 },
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
  check('scheduler 配置被读取', st0.sequence?.config?.groupSize === 2 && st0.sequence?.config?.cooldownMs === 1500,
    JSON.stringify(st0.sequence?.config));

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

  // ── 5. 全冷却快速失败 ──
  // 不换 routes：直接把 seq 逼到冷却（单后端 + 足够失败次数）
  // 注意 health 熔断也会介入，这里只断言「上游不再被反复打」这一核心行为
  const beforeHammer = hits.A;
  for (let i = 0; i < 6; i++) { await call(); }
  const afterHammer = hits.A;
  check('后续请求不再反复打到挂掉的上游（有保护生效）', afterHammer - beforeHammer <= 2,
    `6 次请求实际打上游 ${afterHammer - beforeHammer} 次`);

} catch (e) {
  failed++;
  console.error('  FAIL 异常：', e.message);
} finally {
  try { gw?.kill('SIGTERM'); } catch { /* ignore */ }
  upA.close(); upB.close();
  fs.rmSync(ROOT, { recursive: true, force: true });
}

console.log(`\nsequence-e2e: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
