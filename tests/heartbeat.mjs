/**
 * 流式请求「提前开流 + 心跳保活」回归测试。
 *
 * 背景（线上问题）：客户端在「一个字节都没收到」时约 24s 就会放弃，并把放弃
 * 显示成「用户已取消」——但用户根本没点取消。根因是网关要等上游响应头才开始
 * 回写，而思考型模型/长上下文常常 20~40s 才出首字节。
 *
 * 期望行为：
 *   1. 流式请求立刻回 200 + SSE 头，等待期间发 `: keep-alive` 注释心跳
 *   2. 首字节超时可配（routes.json.firstByteTimeoutMs），超时后按序换下一个后端
 *   3. 已开流后所有后端失败 → 用 SSE error 事件 + [DONE] 表达（不能再改状态码）
 *   4. 上游无视 stream 直接返回整包 JSON → 包成 SSE 事件
 *   5. 非流式请求完全不受影响（仍是状态码 + JSON）
 *
 * 用法：node tests/heartbeat.mjs
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';

let passed = 0;
let failed = 0;
function check(name, cond, detail = '') {
  if (cond) {
    passed++;
    console.log(`  ok ${name}`);
  } else {
    failed++;
    console.error(`  FAIL ${name} ${detail}`);
  }
}

// ── mock 上游：按路径区分行为 ──
const hits = { late: 0, ok: 0, fail: 0, dead: 0, jsonapi: 0 };

const upstream = http.createServer((req, res) => {
  let body = '';
  req.on('data', d => (body += d));
  req.on('end', () => {
    const url = req.url || '';
    if (url.startsWith('/late')) {
      // 3s 后才吐首字节（模拟慢思考）
      hits.late++;
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        res.write(`data: ${JSON.stringify({ model: 'up-late', choices: [{ delta: { content: '慢' } }] })}\n\n`);
        setTimeout(() => {
          res.write(`data: ${JSON.stringify({ model: 'up-late', choices: [{ delta: { content: '到' } }] })}\n\n`);
          res.end('data: [DONE]\n\n');
        }, 50);
      }, 3000);
      return;
    }
    if (url.startsWith('/ok')) {
      hits.ok++;
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      res.write(`data: ${JSON.stringify({ model: 'up-ok', choices: [{ delta: { content: 'ok' } }] })}\n\n`);
      res.end('data: [DONE]\n\n');
      return;
    }
    if (url.startsWith('/jsonapi')) {
      // 上游忽略 stream，直接返回整包 JSON
      hits.jsonapi++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ model: 'up-json', choices: [{ message: { role: 'assistant', content: '整包' } }] }));
      return;
    }
    if (url.startsWith('/fail')) {
      hits.fail++;
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'upstream boom' } }));
      return;
    }
    // /dead：永不响应
    hits.dead++;
  });
});

await new Promise(r => upstream.listen(0, '127.0.0.1', r));
const upPort = upstream.address().port;
const U = p => `http://127.0.0.1:${upPort}${p}`;

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-hb-test-'));
const CLI = path.resolve('dist/cli.js');
const PROFILES = path.join(ROOT, 'targets', 'workbuddy', 'profiles');
fs.mkdirSync(PROFILES, { recursive: true });
fs.mkdirSync(path.join(ROOT, 'gateway'), { recursive: true });

function writeProfile(name, id, url) {
  fs.writeFileSync(
    path.join(PROFILES, `${name}.json`),
    JSON.stringify({ name, models: [{ id, name: id, vendor: 'Custom', url, apiKey: 'sk-test' }] }),
  );
}
writeProfile('late', 'm-late', U('/late/v1/chat/completions'));
writeProfile('ok', 'm-ok', U('/ok/v1/chat/completions'));
writeProfile('fail', 'm-fail', U('/fail/v1/chat/completions'));
writeProfile('dead', 'm-dead', U('/dead/v1/chat/completions'));
writeProfile('jsonapi', 'm-json', U('/jsonapi/v1/chat/completions'));

const freePort = await new Promise(resolve => {
  const s = http.createServer();
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});

fs.writeFileSync(path.join(ROOT, 'gateway', 'routes.json'), JSON.stringify({
  port: freePort,
  retry: 0,
  budgetMs: 20000,
  connectTimeoutMs: 1000,
  // 第一轮先给足首字节预算（验证慢上游不被误杀）；第 2 个用例会热改成 1200 验证换源
  firstByteTimeoutMs: 15000,
  routes: [
    { alias: 'hb', backends: [{ profile: 'late', model: 'm-late' }] },
    { alias: 'fb', backends: [{ profile: 'dead', model: 'm-dead' }, { profile: 'ok', model: 'm-ok' }] },
    { alias: 'boom', backends: [{ profile: 'fail', model: 'm-fail' }] },
    { alias: 'json', backends: [{ profile: 'jsonapi', model: 'm-json' }] },
  ],
}));

const gw = spawn('node', [CLI, 'gateway', 'run', '--port', String(freePort)], {
  env: {
    ...process.env,
    WB_CONFIG_DIR: ROOT,
    WB_SWITCH_HOME: ROOT,
    WB_GW_HEARTBEAT_MS: '300', // 测试里把心跳压到 300ms
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});

const base = `http://127.0.0.1:${freePort}`;
let up = false;
for (let i = 0; i < 60 && !up; i++) {
  try {
    const r = await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(300) });
    up = r.ok;
  } catch { /* 还没起来 */ }
  if (!up) await new Promise(r => setTimeout(r, 100));
}
check('网关启动', up);

async function streamRequest(alias, payloadExtra = {}) {
  const t0 = Date.now();
  const res = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: alias, messages: [{ role: 'user', content: 'hi' }], stream: true, ...payloadExtra }),
  });
  const headersMs = Date.now() - t0;
  // 逐块读取，记录「首个 chunk 到第 N 个 chunk」的内容，便于检查心跳与数据
  const chunks = [];
  const dec = new TextDecoder();
  let text = '';
  for await (const part of res.body) {
    const piece = dec.decode(part, { stream: true });
    chunks.push({ at: Date.now() - t0, text: piece });
    text += piece;
  }
  text += dec.decode();
  return { res, headersMs, chunks, text, totalMs: Date.now() - t0 };
}

if (up) {
  // ── 1. 慢上游：立刻开流 + 心跳保活 + 数据完整 ──
  {
    const r = await streamRequest('hb');
    check('慢上游：HTTP 200 提前返回', r.res.status === 200);
    check('慢上游：响应头在 1s 内到达（不是等 3s 上游）', r.headersMs < 1000, `${r.headersMs}ms`);
    check('慢上游：content-type 是 SSE', String(r.res.headers.get('content-type')).includes('text/event-stream'));

    const beforeData = r.chunks.filter(c => c.at < 2900).map(c => c.text).join('');
    const heartbeats = (beforeData.match(/: keep-alive/g) || []).length;
    check('慢上游：等待期间收到 ≥2 次心跳', heartbeats >= 2, `实际 ${heartbeats} 次`);

    check('慢上游：数据完整', r.text.includes('慢') && r.text.includes('到'));
    check('慢上游：以 [DONE] 收尾', r.text.trim().endsWith('data: [DONE]'));
    // 心跳不能插进数据行里
    const dataLines = r.text.split('\n').filter(l => l.startsWith('data:') && !l.includes('[DONE]'));
    check('慢上游：每个 data 行都是合法 JSON', dataLines.every(l => {
      try { JSON.parse(l.slice(5).trim()); return true; } catch { return false; }
    }), JSON.stringify(dataLines));
    check('慢上游：model 回显 alias', JSON.parse(dataLines[0].slice(5).trim()).model === 'hb');
  }

  // ── 2. 首字节超时（1200ms）→ 自动换下一个后端 ──
  {
    // 热改配置：一个永不响应的后端 + 一个正常后端，超时必须让它换源而不是干等
    const routesFile = path.join(ROOT, 'gateway', 'routes.json');
    const cfg = JSON.parse(fs.readFileSync(routesFile, 'utf8'));
    cfg.firstByteTimeoutMs = 1200;
    fs.writeFileSync(routesFile, JSON.stringify(cfg));

    const r = await streamRequest('fb');
    check('超时换源：仍然 200 且拿到第二个后端数据', r.res.status === 200 && r.text.includes('ok'), r.text.slice(0, 200));
    check('超时换源：确实打过 dead 后端', hits.dead >= 1);
    check('超时换源：在预算内完成（<6s）', r.totalMs < 6000, `${r.totalMs}ms`);
  }

  // ── 3. 已开流后全后端失败 → SSE error 事件 ──
  {
    const r = await streamRequest('boom');
    check('失败：状态码已发出（200）', r.res.status === 200);
    check('失败：下发 error 事件', /data: \{.*"error"/s.test(r.text), r.text.slice(0, 200));
    check('失败：带 [DONE] 收尾', r.text.includes('data: [DONE]'));
  }

  // ── 4. 上游无视 stream 返回 JSON → 包成 SSE ──
  {
    const r = await streamRequest('json');
    const dataLines = r.text.split('\n').filter(l => l.startsWith('data:') && !l.includes('[DONE]'));
    check('JSON 包装：只有一条 data 事件', dataLines.length === 1, r.text.slice(0, 160));
    let ok = false;
    try { ok = JSON.parse(dataLines[0].slice(5).trim()).choices[0].message.content === '整包'; } catch { /* ignore */ }
    check('JSON 包装：内容完整且为合法 JSON', ok);
  }

  // ── 5. 非流式：行为不变（状态码 + JSON 错误） ──
  {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'boom', messages: [{ role: 'user', content: 'hi' }], stream: false }),
    });
    const text = await res.text();
    check('非流式：仍是上游状态码', res.status === 500, String(res.status));
    check('非流式：body 是 JSON 而不是 SSE', text.trim().startsWith('{'), text.slice(0, 120));
  }
}

gw.kill('SIGTERM');
upstream.close();
await new Promise(r => setTimeout(r, 200));
fs.rmSync(ROOT, { recursive: true, force: true });

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
