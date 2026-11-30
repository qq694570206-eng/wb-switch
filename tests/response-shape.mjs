/**
 * 「2xx 但不是模型响应」端到端测试（真实网关 + mock 上游）。
 *
 * 背景（真实事故）：某个源的 url 只填了裸域名，chat 请求被 POST 到站点根路径，
 * 对方回 **200 + 一段欢迎语**。网关只判状态码 → 记成 ok → 客户端拿到没有
 * choices 的 JSON → WorkBuddy 显示「Model returned no valid response」，
 * 界面上标成「用户已取消」（用户没点取消、请求也没超时）。
 *
 * 约定：
 *   - 2xx 但内容不像模型响应 → 记 `invalid`，换下一个后端（不计入瞬时重试）
 *   - 一个后端都没回话时 → 明确报错，而不是把横幅当回答交出去
 *   - 流式请求：首事件先体检，确认是模型响应才放行（心跳继续保活）
 *   - 裸域名 url（无路径）→ 补 /chat/completions，不再 POST 到站点根
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-shape-'));
const CLI = path.resolve('dist/cli.js');

let passed = 0;
let failed = 0;
const check = (name, cond, detail = '') => {
  if (cond) { passed++; console.log(`  ok ${name}`); }
  else { failed++; console.error(`  FAIL ${name} ${detail}`); }
};

const okJson = (tag) => JSON.stringify({
  choices: [{ message: { role: 'assistant', content: `ok-${tag}` }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 1, completion_tokens: 1 },
});

// ModelScope 真实返回的那一段（175 字节），逐字节照抄
const BANNER = JSON.stringify({
  message: 'Welcome to the ModelScope API-Inference! Please refer to documentation at https://www.modelscope.cn/docs/model-service/API-Inference/intro for usage instruction.',
});

const hits = {};
const seenUrls = {};
const mkUp = (name, handler) => {
  hits[name] = 0;
  seenUrls[name] = [];
  return http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      hits[name]++;
      seenUrls[name].push(req.url);
      handler(req, res, hits[name]);
    });
  });
};

/** 200 + 站点欢迎语（JSON） */
const upBanner = mkUp('banner', (req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(BANNER);
});

/** 200 + 站点欢迎语（SSE 形态：有些网关会包成事件流） */
const upBannerSse = mkUp('bannerSse', (req, res) => {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' });
  res.write(`data: ${BANNER}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
});

/** 200 里带 error（部分中转站用 2xx 表达失败） */
const upErr200 = mkUp('err200', (req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: { message: 'upstream says no (but 200)' } }));
});

/** 200 + 空体 */
const upEmpty = mkUp('empty', (req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end('');
});

/** 正常 chat JSON */
const upOk = mkUp('ok', (req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(okJson('ok'));
});

/** 正常 chat SSE */
const upOkSse = mkUp('okSse', (req, res) => {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' });
  res.write('data: {"choices":[{"delta":{"content":"ok-sse"},"finish_reason":null}]}\n\n');
  res.write('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n');
  res.write('data: [DONE]\n\n');
  res.end();
});

const listen = srv => new Promise(r => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));

const PORT = 7901 + Math.floor(Math.random() * 90);
let gw;

const SOURCES = [
  ['p-banner', upBanner, 'm-banner'],
  ['p-banner-sse', upBannerSse, 'm-banner-sse'],
  ['p-err200', upErr200, 'm-err200'],
  ['p-empty', upEmpty, 'm-empty'],
  ['p-ok', upOk, 'm-ok'],
  ['p-ok-sse', upOkSse, 'm-ok-sse'],
];

async function startGateway() {
  const routes = {
    port: PORT,
    retry: 0,
    scheduling: 'priority',
    connectTimeoutMs: 5000,
    firstByteTimeoutMs: 8000,
    // 阈值拉高：本测试只看「换没换后端」，不想被组级冷却影响
    scheduler: { groupSize: 100, groupThreshold: 100, cooldownMs: 60_000, cooldownJitter: 0 },
    routes: [
      { alias: 'banner-then-ok', kind: 'chat', backends: [{ profile: 'p-banner', model: 'm-banner' }, { profile: 'p-ok', model: 'm-ok' }] },
      { alias: 'banner-sse-then-ok', kind: 'chat', backends: [{ profile: 'p-banner-sse', model: 'm-banner-sse' }, { profile: 'p-ok-sse', model: 'm-ok-sse' }] },
      { alias: 'err200-then-ok', kind: 'chat', backends: [{ profile: 'p-err200', model: 'm-err200' }, { profile: 'p-ok', model: 'm-ok' }] },
      { alias: 'empty-then-ok', kind: 'chat', backends: [{ profile: 'p-empty', model: 'm-empty' }, { profile: 'p-ok', model: 'm-ok' }] },
      { alias: 'solo-banner', kind: 'chat', backends: [{ profile: 'p-banner', model: 'm-banner' }] },
      { alias: 'solo-banner-stream', kind: 'chat', backends: [{ profile: 'p-banner-sse', model: 'm-banner-sse' }] },
      { alias: 'ok-only', kind: 'chat', backends: [{ profile: 'p-ok', model: 'm-ok' }] },
      // 裸域名：url 只写 http://127.0.0.1:<port>，没有 /v1/chat/completions
      { alias: 'bare-host', kind: 'chat', backends: [{ profile: 'p-bare', model: 'm-bare' }] },
    ],
  };
  fs.mkdirSync(path.join(ROOT, 'gateway'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'gateway', 'routes.json'), JSON.stringify(routes, null, 2));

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
  // 裸域名 profile：url 就是 host:port，一个路径都没有（复用已监听的 ok 上游）
  const barePort = upOk.address().port;
  fs.writeFileSync(path.join(dir, 'p-bare.json'), JSON.stringify({
    name: 'p-bare',
    models: [{
      id: 'm-bare', name: 'm-bare', vendor: 'Custom',
      url: `http://127.0.0.1:${barePort}`,
      apiKey: 'k', supportsToolCall: true,
    }],
  }, null, 2));

  fs.writeFileSync(path.join(ROOT, 'current-target.json'), JSON.stringify({ target: 'workbuddy' }));

  const env = {
    ...process.env,
    WB_CONFIG_DIR: ROOT,
    WB_SWITCH_HOME: ROOT,
    WB_GATEWAY_PORT: String(PORT),
  };
  delete env.NODE_OPTIONS;
  delete env.ELECTRON_RUN_AS_NODE;
  gw = spawn('node', [CLI, 'gateway', 'run'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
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

  // ── 1. 横幅后端 + 正常后端（非流式）：客户端只看到正常回答 ──
  const r1 = await call('banner-then-ok');
  check('横幅后端被跳过，最终 200', r1.status === 200, `${r1.status} ${r1.text.slice(0, 120)}`);
  check('客户端拿到的是正常回答', r1.text.includes('ok-ok'), r1.text.slice(0, 160));
  check('横幅没有被转给客户端', !r1.text.includes('Welcome to the ModelScope'), r1.text.slice(0, 160));
  check('确实换过后端（各命中 1 次）', hits.banner === 1 && hits.ok === 1,
    `banner=${hits.banner} ok=${hits.ok}`);

  // ── 2. 横幅 SSE + 正常 SSE（流式）：首事件体检后再放行 ──
  const r2 = await call('banner-sse-then-ok', true);
  check('流式：横幅首事件被拦，最终拿到正常流', r2.status === 200 && r2.text.includes('ok-sse'),
    `${r2.status} ${r2.text.slice(0, 200)}`);
  check('流式：横幅内容没有漏给客户端', !r2.text.includes('Welcome to the ModelScope'),
    r2.text.slice(0, 200));

  // ── 3. 2xx 里带 error → 同样换后端 ──
  const r3 = await call('err200-then-ok');
  check('200 带 error 被识别为失败', r3.status === 200 && r3.text.includes('ok-ok'),
    `${r3.status} ${r3.text.slice(0, 160)}`);

  // ── 4. 空响应体 → 同样换后端 ──
  const r4 = await call('empty-then-ok');
  check('空响应体被识别为失败', r4.status === 200 && r4.text.includes('ok-ok'),
    `${r4.status} ${r4.text.slice(0, 160)}`);

  // ── 5. 只有横幅后端（非流式）→ 明确报错，不是 200 + 横幅 ──
  const r5 = await call('solo-banner');
  check('全链都是横幅时不再返回 200', r5.status !== 200, `${r5.status}`);
  check('错误信息说清了原因', /非模型响应|invalid/.test(r5.text), r5.text.slice(0, 200));
  check('没有被包装成回答（无 choices）', !/"choices"/.test(r5.text), r5.text.slice(0, 200));
  // 横幅原文只应出现在错误详情里（便于定位是哪台机器在回欢迎语），不能成为回答内容
  check('横幅原文只作诊断信息出现', /wb-gateway:/.test(r5.text) && !/"choices"/.test(r5.text),
    r5.text.slice(0, 200));

  // ── 6. 只有横幅后端（流式）→ SSE error 事件，而不是静默结束 ──
  const r6 = await call('solo-banner-stream', true);
  check('流式全链横幅时下发 error 事件', /"error"/.test(r6.text), r6.text.slice(0, 240));
  check('流式错误没有伪装成内容 chunk（无 choices）', !/"choices"/.test(r6.text), r6.text.slice(0, 240));

  // ── 7. 正常后端零回归 ──
  const r7 = await call('ok-only');
  check('正常后端仍然 200 + 正确内容', r7.status === 200 && r7.text.includes('ok-ok'),
    `${r7.status} ${r7.text.slice(0, 120)}`);

  // ── 8. 裸域名补 /chat/completions ──
  const r8 = await call('bare-host');
  check('裸域名后端可用', r8.status === 200 && r8.text.includes('ok-ok'), `${r8.status} ${r8.text.slice(0, 120)}`);
  const paths = seenUrls.bare ?? seenUrls.ok ?? [];
  check('请求打到了 /chat/completions 而不是站点根', paths.includes('/chat/completions'),
    JSON.stringify(paths.slice(-3)));

  // ── 9. 横幅后端要计入异常（否则每次请求都会先白撞一次）──
  const st = await stats();
  const bad = st.sequence?.backends?.find(b => b.key === 'p-banner/m-banner');
  check('横幅后端累计了连续异常', !!bad && bad.consecutive >= 1, JSON.stringify(bad));
} catch (err) {
  failed++;
  console.error(`  FAIL 测试异常：${err?.stack ?? err}`);
} finally {
  try { gw?.kill('SIGTERM'); } catch { /* ignore */ }
  await new Promise(r => setTimeout(r, 200));
  for (const srv of [upBanner, upBannerSse, upErr200, upEmpty, upOk, upOkSse]) {
    try { srv.close(); } catch { /* ignore */ }
  }
  try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log(`\n${failed === 0 ? 'PASS' : 'FAIL'}  passed=${passed} failed=${failed}`);
process.exit(failed === 0 ? 0 : 1);
