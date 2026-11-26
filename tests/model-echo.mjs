/**
 * 响应 model 回显改写回归测试。
 *
 * 背景：客户端（WorkBuddy / Codex）把响应体里的 model 当作「这条回答出自哪个模型」
 * 显示在消息下方。网关转发时会把请求 model 换成后端真实模型名，上游如实回显，
 * 于是选了别名/组合、或发生回退时，界面会显示成另一个模型名
 * （线上出现过 z-sensenova-6.8-flash-lite、deepseek-v.1-flash）。
 *
 * 期望：客户端始终看到自己请求的 alias；真实后端名只出现在 x-wb-gateway 头与日志。
 *
 * 用法：node tests/model-echo.mjs
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { rewriteJsonModel, SseModelRewriter } from '../dist/gateway/echo.js';

const ALIAS = 'z-st';
const REAL = 'real-upstream-model';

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

// ───────────────── 1. 单元：JSON 改写 ─────────────────

{
  const body = JSON.stringify({ id: 'x', model: REAL, choices: [{ message: { content: 'hi' } }] });
  const out = JSON.parse(rewriteJsonModel(body, ALIAS));
  check('JSON: model 改写为 alias', out.model === ALIAS);
  check('JSON: 其余字段不动', out.id === 'x' && out.choices[0].message.content === 'hi');
}

{
  const body = '{"id":"x","choices":[]}'; // 没有 model 字段
  check('JSON: 无 model 字段原样返回', rewriteJsonModel(body, ALIAS) === body);
}

{
  const body = 'not-json';
  check('JSON: 非法 JSON 原样返回', rewriteJsonModel(body, ALIAS) === body);
}

{
  const body = JSON.stringify([{ model: REAL }]);
  check('JSON: 顶层数组原样返回', rewriteJsonModel(body, ALIAS) === body);
}

{
  const body = JSON.stringify({ model: ALIAS, id: 'x' });
  check('JSON: 已是 alias 时逐字返回', rewriteJsonModel(body, ALIAS) === body);
}

// ───────────────── 2. 单元：SSE 改写（含跨 chunk 切分）─────────────────

{
  const rw = new SseModelRewriter(ALIAS);
  const input =
    `data: ${JSON.stringify({ id: 'a', model: REAL, choices: [{ delta: { content: '你' } }] })}\n\n` +
    'data: [DONE]\n\n' +
    ': ping\n\n';
  const out = rw.push(input) + rw.flush();
  const lines = out.split('\n').filter(l => l.startsWith('data:'));
  const first = JSON.parse(lines[0].slice(5).trim());
  check('SSE: model 改写为 alias', first.model === ALIAS);
  check('SSE: 内容与帧结构保留', first.choices[0].delta.content === '你' && out.endsWith(': ping\n\n'));
  check('SSE: [DONE] 不被改写', out.includes('data: [DONE]'));
}

{
  // 把一个事件切成三段（含切在 JSON 中间），模拟真实 TCP 分包
  const rw = new SseModelRewriter(ALIAS);
  const event = `data: ${JSON.stringify({ id: 'a', model: REAL, choices: [{ delta: { content: 'ok' } }] })}\n\n`;
  const p1 = event.slice(0, 20);
  const p2 = event.slice(20, 45);
  const p3 = event.slice(45);
  const out = rw.push(p1) + rw.push(p2) + rw.push(p3) + rw.flush();
  const payload = JSON.parse(out.split('\n')[0].slice(5).trim());
  check('SSE: 跨 chunk 切分仍能改写', payload.model === ALIAS && payload.choices[0].delta.content === 'ok');
  check('SSE: 跨 chunk 后输出帧完整', out === `data: ${JSON.stringify({ id: 'a', model: ALIAS, choices: [{ delta: { content: 'ok' } }] })}\n\n`);
}

{
  // CRLF 上游：保留 \r
  const rw = new SseModelRewriter(ALIAS);
  const out = rw.push(`data: ${JSON.stringify({ model: REAL })}\r\n\r\n`) + rw.flush();
  check('SSE: CRLF 保留', out.endsWith('\r\n\r\n') && JSON.parse(out.slice(5).trim()).model === ALIAS);
}

// ───────────────── 3. 端到端：真网关 + mock 上游 ─────────────────

const upstream = http.createServer((req, res) => {
  let body = '';
  req.on('data', d => (body += d));
  req.on('end', () => {
    let parsed = {};
    try { parsed = JSON.parse(body); } catch { /* ignore */ }
    if (parsed.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      const full =
        `data: ${JSON.stringify({ id: 's1', model: REAL, choices: [{ delta: { content: '你' } }] })}\n\n` +
        `data: ${JSON.stringify({ id: 's1', model: REAL, choices: [{ delta: { content: '好' } }] })}\n\n` +
        'data: [DONE]\n\n';
      const buf = Buffer.from(full, 'utf8');
      // 故意切在多字节字符中间，验证解码与行缓冲都正确
      let cut = Math.floor(buf.length / 2);
      while (cut < buf.length && (buf[cut] & 0xc0) !== 0x80) cut++;
      res.write(buf.subarray(0, cut));
      setTimeout(() => { res.end(buf.subarray(cut)); }, 15);
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'c1',
      object: 'chat.completion',
      model: REAL, // 上游如实回显后端真名
      choices: [{ index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }],
    }));
  });
});

await new Promise(r => upstream.listen(0, '127.0.0.1', r));
const upPort = upstream.address().port;

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-echo-test-'));
const CLI = path.resolve('dist/cli.js');

fs.mkdirSync(path.join(ROOT, 'targets', 'workbuddy', 'profiles'), { recursive: true });
fs.mkdirSync(path.join(ROOT, 'gateway'), { recursive: true });
fs.writeFileSync(
  path.join(ROOT, 'targets', 'workbuddy', 'profiles', 'up.json'),
  JSON.stringify({
    name: 'up',
    models: [{
      id: REAL, name: REAL, vendor: 'Custom',
      url: `http://127.0.0.1:${upPort}/v1/chat/completions`, apiKey: 'sk-up',
    }],
  }),
);

const freePort = await new Promise(resolve => {
  const s = http.createServer();
  s.listen(0, '127.0.0.1', () => {
    const p = s.address().port;
    s.close(() => resolve(p));
  });
});

fs.writeFileSync(
  path.join(ROOT, 'gateway', 'routes.json'),
  JSON.stringify({ port: freePort, retry: 0, routes: [{ alias: ALIAS, backends: [{ profile: 'up', model: REAL }] }] }),
);

const gw = spawn('node', [CLI, 'gateway', 'run', '--port', String(freePort)], {
  env: { ...process.env, WB_CONFIG_DIR: ROOT, WB_SWITCH_HOME: ROOT },
  stdio: ['ignore', 'pipe', 'pipe'],
});

const base = `http://127.0.0.1:${freePort}`;
let up = false;
for (let i = 0; i < 60 && !up; i++) {
  try {
    const res = await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(300) });
    up = res.ok;
  } catch { /* 还没起来 */ }
  if (!up) await new Promise(r => setTimeout(r, 100));
}
check('网关启动', up);

if (up) {
  // 非流式
  {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: ALIAS, messages: [{ role: 'user', content: 'ping' }], stream: false }),
    });
    const body = await res.json();
    check('E2E: 非流式 200', res.status === 200);
    check('E2E: 非流式 model 回显 alias', body.model === ALIAS, `实际=${body.model}`);
    check('E2E: 非流式内容未损坏', body.choices?.[0]?.message?.content === 'pong');
    check('E2E: 诊断头暴露真实后端', String(res.headers.get('x-wb-gateway') ?? '').includes(REAL));
  }

  // 流式
  {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: ALIAS, messages: [{ role: 'user', content: 'ping' }], stream: true }),
    });
    const text = await res.text();
    const payloads = text
      .split('\n')
      .filter(l => l.startsWith('data:'))
      .map(l => l.slice(5).trim())
      .filter(p => p && p !== '[DONE]')
      .map(p => JSON.parse(p));
    check('E2E: 流式事件数正确', payloads.length === 2, `实际=${payloads.length}`);
    check('E2E: 流式 model 全部回显 alias', payloads.every(p => p.model === ALIAS), JSON.stringify(payloads.map(p => p.model)));
    check('E2E: 流式内容跨分包完整', payloads.map(p => p.choices[0].delta.content).join('') === '你好');
  }
}

gw.kill('SIGTERM');
upstream.close();
await new Promise(r => setTimeout(r, 200));
fs.rmSync(ROOT, { recursive: true, force: true });

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
