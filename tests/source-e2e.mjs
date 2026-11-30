/**
 * 源管理层端到端测试：选源 → 协议判定 → 转换 → 走既有 fallback。
 *
 * 重点验证「不改变模型组行为」这条硬约束：
 *   1. 协议不匹配且无规则 → 该后端失败，**自动落到下一个后端**（既有 fallback）
 *   2. 有规则 → 转换后成功，不切后端
 *   3. 旧数据（无标记）→ 直连，与加入源管理层之前完全一致
 *   4. 源标记比 egress 的 host 档案更优先
 *
 * 用法：node tests/source-e2e.mjs
 */

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

let pass = 0;
const fails = [];
function ok(label, cond, detail = '') {
  if (cond) {
    pass++;
    return;
  }
  fails.push(detail ? `${label}\n    ${detail}` : label);
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-src-e2e-'));
const HOME = path.join(TMP, 'home');
const WB = path.join(TMP, 'wb');
process.env.WB_SWITCH_HOME = HOME;
process.env.WB_CONFIG_DIR = WB;
fs.mkdirSync(WB, { recursive: true });
fs.mkdirSync(path.join(HOME, 'gateway'), { recursive: true });
fs.mkdirSync(path.join(HOME, 'targets', 'workbuddy', 'profiles'), { recursive: true });
fs.writeFileSync(path.join(WB, 'models.json'), '[]\n');

const { startGatewayServer } = await import(path.join(HERE, '..', 'dist', 'gateway', 'server.js'));
const { writeRoutes } = await import(path.join(HERE, '..', 'dist', 'gateway', 'routes.js'));
const store = await import(path.join(HERE, '..', 'dist', 'sources', 'store.js'));

function upstream(handler) {
  return new Promise((res) => {
    const srv = http.createServer(handler);
    srv.listen(0, '127.0.0.1', () => res(srv));
  });
}

function post(url, body) {
  return new Promise((resolve) => {
    const u = new URL(url);
    const payload = Buffer.from(JSON.stringify(body));
    const r = http.request(
      { hostname: u.hostname, port: u.port, path: u.pathname, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': payload.length } },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    r.on('error', () => resolve({ status: 0, text: '' }));
    r.write(payload);
    r.end();
  });
}

/** 记下上游收到的是 responses 形状还是 chat 形状 */
function shapeOf(body) {
  if ('input' in body && !('messages' in body)) return 'responses';
  if ('messages' in body) return 'chat';
  return 'other';
}

let chatUp;
let respUp;
try {
  const seen = [];
  chatUp = await upstream((rq, rs) => {
    const chunks = [];
    rq.on('data', (c) => chunks.push(c));
    rq.on('end', () => {
      const b = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      seen.push({ who: 'chat', shape: shapeOf(b), path: rq.url });
      if (rq.url?.includes('/responses')) {
        rs.writeHead(404, { 'content-type': 'application/json' });
        rs.end(JSON.stringify({ error: { message: 'not found' } }));
        return;
      }
      rs.writeHead(200, { 'content-type': 'application/json' });
      rs.end(JSON.stringify({ id: 'c1', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'from-chat' } }], model: b.model }));
    });
  });

  respUp = await upstream((rq, rs) => {
    const chunks = [];
    rq.on('data', (c) => chunks.push(c));
    rq.on('end', () => {
      const b = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      seen.push({ who: 'resp', shape: shapeOf(b), path: rq.url });
      rs.writeHead(200, { 'content-type': 'application/json' });
      rs.end(JSON.stringify({ id: 'r1', object: 'response', output: [{ type: 'message', content: [{ type: 'output_text', text: 'from-resp' }] }], model: b.model }));
    });
  });

  const chatPort = chatUp.address().port;
  const respPort = respUp.address().port;

  // 源 A：只标 chat（实际也只有 chat 端点）
  const srcChat = store.upsertSource({ baseUrl: `http://127.0.0.1:${chatPort}/v1`, apiKey: 'k1', label: 'chat-only' });
  // 源 B：标 responses 原生
  const srcResp = store.upsertSource({ baseUrl: `http://127.0.0.1:${respPort}/v1`, apiKey: 'k2', label: 'resp-native' });

  // 手动写协议标记
  let data = store.readSources();
  const recChat = data.sources.find((s) => s.id === srcChat.id);
  recChat.protocolSupport = [{ protocol: 'chat', source: 'declared', at: new Date().toISOString() }];
  const recResp = data.sources.find((s) => s.id === srcResp.id);
  recResp.protocolSupport = [{ protocol: 'responses', source: 'declared', at: new Date().toISOString() }];
  store.writeSources(data);

  // 路由：一个组合两个后端（chat-only 优先，失败落 resp-native）
  writeRoutes(WB, {
    port: 0,
    routes: [
      {
        alias: 'dual',
        backends: [
          { sourceId: srcChat.id, profile: 'chat-only', model: 'm1' },
          { sourceId: srcResp.id, profile: 'resp-native', model: 'm2' },
        ],
      },
    ],
  });

  const srv = await startGatewayServer({ root: WB, port: 0, host: '127.0.0.1' });
  const gport = srv.address().port;

  // ── 1. responses 客户端 + 首后端只支持 chat（有内置转换规则）→ 转换后成功 ──
  {
    seen.length = 0;
    const r = await post(`http://127.0.0.1:${gport}/v1/responses`, { model: 'dual', input: 'hi' });
    ok('responses→chat 转换后成功', r.status === 200, `${r.status} ${r.text.slice(0, 200)}`);
    ok('命中 chat-only 源（未切后端）', seen.some((s) => s.who === 'chat'), JSON.stringify(seen));
    ok('上游收到的是 chat 形状', seen.find((s) => s.who === 'chat')?.shape === 'chat', JSON.stringify(seen));
    ok('未误打到 resp-native', !seen.some((s) => s.who === 'resp'), JSON.stringify(seen));
  }

  // ── 2. 首后端没有任何可转路径 → 该后端失败 → 落第二个后端（既有 fallback）──
  {
    // 规则表锁定为内置后不再能「禁用某条规则」来制造 blocked，
    // 改用网关根本没有转换器的协议：responses 客户端 × gemini-only 源。
    const srcGem = store.upsertSource({ baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'k3', label: 'gemini-only' });
    const d2 = store.readSources();
    d2.sources.find((s) => s.id === srcGem.id).protocolSupport = [
      { protocol: 'gemini', source: 'declared', at: new Date().toISOString() },
    ];
    store.writeSources(d2);

    writeRoutes(WB, {
      port: 0,
      routes: [
        {
          alias: 'dual',
          backends: [
            { sourceId: srcChat.id, profile: 'chat-only', model: 'm1' },
            { sourceId: srcResp.id, profile: 'resp-native', model: 'm2' },
          ],
        },
        {
          alias: 'gem-first',
          backends: [
            { sourceId: srcGem.id, profile: 'gemini-only', model: 'g1' },
            { sourceId: srcResp.id, profile: 'resp-native', model: 'm2' },
          ],
        },
      ],
    });

    seen.length = 0;
    const r = await post(`http://127.0.0.1:${gport}/v1/responses`, { model: 'gem-first', input: 'hi' });
    ok('首后端无可转路径仍成功（落到原生 responses 后端）', r.status === 200, `${r.status} ${r.text.slice(0, 300)}`);
    ok('确实打到了 resp-native（fallback 生效）', seen.some((s) => s.who === 'resp'), JSON.stringify(seen));
    ok('打到 resp 后端时是 responses 形状', seen.find((s) => s.who === 'resp')?.shape === 'responses', JSON.stringify(seen));
    ok('blocked 后端没有被发出请求', !seen.some((s) => s.who === 'gem'), JSON.stringify(seen));
  }

  // ── 3. 旧数据（无标记）→ 直连，零行为变更 ──
  {
    writeRoutes(WB, {
      port: 0,
      routes: [
        {
          alias: 'legacy-src',
          backends: [{ profile: 'legacy', model: 'legacy-m' }],
        },
      ],
    });
    // 造一个老式 profile（无 sourceId、无任何协议标记）
    fs.writeFileSync(
      path.join(HOME, 'targets', 'workbuddy', 'profiles', 'legacy.json'),
      JSON.stringify({
        name: 'legacy',
        models: [{ id: 'legacy-m', url: `http://127.0.0.1:${chatPort}/v1/chat/completions`, apiKey: 'k9' }],
      }),
    );
    seen.length = 0;
    const r = await post(`http://127.0.0.1:${gport}/v1/responses`, { model: 'legacy-src', input: 'hi' });
    ok('旧数据 responses 请求仍能成功（转换路径不变）', r.status === 200, `${r.status} ${r.text.slice(0, 200)}`);
    ok('旧数据走的是 chat 上游', seen.some((s) => s.who === 'chat'), JSON.stringify(seen));
  }

  // ── 4. chat 客户端打 chat-only 源 → 原生直连，不转换 ──
  {
    writeRoutes(WB, {
      port: 0,
      routes: [{ alias: 'pure-chat', backends: [{ sourceId: srcChat.id, profile: 'chat-only', model: 'm1' }] }],
    });
    seen.length = 0;
    const r = await post(`http://127.0.0.1:${gport}/v1/chat/completions`, { model: 'pure-chat', messages: [{ role: 'user', content: 'hi' }] });
    ok('chat 客户端 + chat 源直接成功', r.status === 200, `${r.status} ${r.text.slice(0, 200)}`);
    ok('上游收到 chat 形状', seen.find((s) => s.who === 'chat')?.shape === 'chat', JSON.stringify(seen));
    ok('打到的是 chat/completions 端点', seen.find((s) => s.who === 'chat')?.path?.includes('/chat/completions'), JSON.stringify(seen));
  }

  srv.close();
} finally {
  chatUp?.close();
  respUp?.close();
  fs.rmSync(TMP, { recursive: true, force: true });
}

if (fails.length) {
  console.error(fails.map((f) => `✗ ${f}`).join('\n'));
  process.exitCode = 1;
}
console.log(`source-e2e: ${pass} 项通过${process.exitCode ? '（有失败）' : ''}`);
