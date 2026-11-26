/**
 * 协议原生优先回归测试（阶段⑥）。
 *
 * 收口前网关对所有 Codex（responses）流量无条件做 responses→chat 转换。
 * 即使上游是 OpenAI 官方（原生支持 /v1/responses），也被降级成 chat——
 * 多了一次无谓的有损转换。
 *
 * 本测试钉死：
 *   1. 上游原生支持 responses → 透传（上游收到的是 responses 格式，不是 chat）
 *   2. 上游只支持 chat → 转换（现有行为不变）
 *   3. 上游声称支持 responses 但实际 404 → 自动降级为转换（同一次请求）
 *   4. 显式 wireProtocol 声明优先于指纹与嗅探
 *   5. 协议档案：成功后记录 observed，连续失败进负缓存
 *
 * 用法：node tests/egress.mjs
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

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-egress-'));
const HOME = path.join(TMP, 'home');
const WB = path.join(TMP, 'wb');

process.env.WB_SWITCH_HOME = HOME;
process.env.WB_CONFIG_DIR = WB;

fs.mkdirSync(path.join(HOME, 'gateway'), { recursive: true });
fs.mkdirSync(WB, { recursive: true });
fs.writeFileSync(path.join(WB, 'models.json'), '[]\n');

const { writeRegistry, readRegistry, negotiateProtocol, recordOutcome, hostKeyOf, isNegativelyCached } =
  await import(path.join(HERE, '..', 'dist', 'gateway', 'egress.js'));

// ─────────── 单元：协商阶梯 ───────────
{
  const empty = { hosts: {} };

  // L1 显式配置优先
  const l1 = negotiateProtocol('https://api.openai.com/v1/chat/completions', 'chat', empty, 'responses');
  ok('L1 显式 wireProtocol=chat 压过指纹（OpenAI 本可 responses）', l1.protocol === 'chat', JSON.stringify(l1));
  ok('L1 命中理由写明是显式配置', l1.reason.includes('显式配置'), l1.reason);

  // L2 指纹：OpenAI 官方支持 responses → 期望 responses 时选 responses
  const l2 = negotiateProtocol('https://api.openai.com/v1/chat/completions', undefined, empty, 'responses');
  ok('L2 指纹：OpenAI 官方 + 期望 responses → responses', l2.protocol === 'responses', JSON.stringify(l2));

  // L2 指纹：Anthropic 只有 anthropic
  const anth = negotiateProtocol('https://api.anthropic.com/v1/messages', undefined, empty, 'chat');
  ok('L2 指纹：Anthropic 不冒充 chat', anth.protocol === 'anthropic', JSON.stringify(anth));

  // L0 兜底：未知 host
  const unknown = negotiateProtocol('https://some-random-proxy.example.com/v1/chat/completions', undefined, empty, 'responses');
  ok('L0 未知上游按客户端协议直试', unknown.protocol === 'responses', JSON.stringify(unknown));

  // L3 档案优先于指纹
  const reg = {
    hosts: {
      'api.openai.com': {
        supported: ['chat'],
        source: 'observed',
        updatedAt: new Date().toISOString(),
      },
    },
  };
  const l3 = negotiateProtocol('https://api.openai.com/v1/chat/completions', undefined, reg, 'responses');
  ok('L3 观测档案优先于 L2 指纹', l3.protocol === 'chat', JSON.stringify(l3));
}

// ─────────── 单元：负缓存 ───────────
{
  const now = new Date().toISOString();
  const rec = { supported: ['responses'], source: 'observed', updatedAt: now, failures: { responses: { count: 3, lastAt: now } } };
  ok('连续失败 3 次 → 进负缓存', isNegativelyCached(rec, 'responses') === true);

  const old = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
  const expired = { supported: ['responses'], source: 'observed', updatedAt: old, failures: { responses: { count: 5, lastAt: old } } };
  ok('负缓存 24h 后过期（重新尝试）', isNegativelyCached(expired, 'responses') === false);

  const reg = { hosts: { 'x.example.com': rec } };
  const neg = negotiateProtocol('https://x.example.com/v1/chat/completions', undefined, reg, 'responses');
  ok('负缓存生效时不再选该协议', neg.protocol === 'responses' && neg.supported.length === 0, JSON.stringify(neg));
}

// ─────────── 单元：记录观测 ───────────
{
  writeRegistry({ hosts: {} });
  recordOutcome('obs.example.com', 'chat', 'ok');
  const reg = readRegistry();
  const rec = reg.hosts['obs.example.com'];
  ok('成功观测写入档案', Boolean(rec), JSON.stringify(reg));
  ok('观测来源标记为 observed', rec?.source === 'observed', JSON.stringify(rec));
  ok('成功的协议进入 supported', rec?.supported?.includes('chat') === true, JSON.stringify(rec));

  recordOutcome('obs.example.com', 'responses', 'protocol-unsupported');
  recordOutcome('obs.example.com', 'responses', 'protocol-unsupported');
  recordOutcome('obs.example.com', 'responses', 'protocol-unsupported');
  const reg2 = readRegistry();
  ok(
    '协议类失败累计到阈值',
    isNegativelyCached(reg2.hosts['obs.example.com'], 'responses') === true,
    JSON.stringify(reg2.hosts['obs.example.com']),
  );
}

// ─────────── E2E：透传 / 转换 / 降级 ───────────
function startUpstream(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(handler);
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

function req(url, body) {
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

try {
  const { startGatewayServer } = await import(path.join(HERE, '..', 'dist', 'gateway', 'server.js'));
  const { writeRoutes } = await import(path.join(HERE, '..', 'dist', 'gateway', 'routes.js'));

  // 上游：原生支持 responses，收到什么回什么格式
  let sawResponsesShape = false;
  const upNative = await startUpstream((rq, rs) => {
    const chunks = [];
    rq.on('data', (c) => chunks.push(c));
    rq.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      // responses 格式的特征：有 input 字段而没有 messages
      sawResponsesShape = 'input' in body && !('messages' in body);
      rs.writeHead(200, { 'content-type': 'application/json' });
      rs.end(JSON.stringify({ id: 'resp_1', object: 'response', output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }], model: body.model }));
    });
  });

  // 上游：只支持 chat
  const upChatOnly = await startUpstream((rq, rs) => {
    const chunks = [];
    rq.on('data', (c) => chunks.push(c));
    rq.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const isChat = 'messages' in body;
      rs.writeHead(200, { 'content-type': 'application/json' });
      rs.end(JSON.stringify({ id: 'chat_1', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: isChat ? 'converted' : 'raw' } }], model: body.model }));
    });
  });

  const portNative = upNative.address().port;
  const portChat = upChatOnly.address().port;

  // 造源：一个声明 responses（走原生上游），一个不声明（走 chat 上游）
  const { saveProfile } = await import(path.join(HERE, '..', 'dist', 'profiles.js'));
  saveProfile(WB, {
    name: 'native',
    models: [
      {
        id: 'native-m',
        url: `http://127.0.0.1:${portNative}/v1/chat/completions`,
        apiKey: 'k',
        wireProtocol: 'responses',
      },
    ],
  });
  saveProfile(WB, {
    name: 'chatonly',
    models: [
      { id: 'chat-m', url: `http://127.0.0.1:${portChat}/v1/chat/completions`, apiKey: 'k', wireProtocol: 'chat' },
    ],
  });

  writeRoutes(WB, {
    port: 0,
    routes: [
      { alias: 'native-m', backends: [{ target: 'workbuddy', profile: 'native', model: 'native-m' }] },
      { alias: 'chat-m', backends: [{ target: 'workbuddy', profile: 'chatonly', model: 'chat-m' }] },
    ],
  });

  const srv = await startGatewayServer({ root: WB, port: 0, host: '127.0.0.1' });
  const gport = srv.address().port;

  // 1. 原生支持 responses → 透传
  {
    const r = await req(`http://127.0.0.1:${gport}/v1/responses`, { model: 'native-m', input: 'hi' });
    ok('透传：请求成功', r.status === 200 && r.text.includes('resp_1'), `${r.status} ${r.text.slice(0, 200)}`);
    ok('透传：上游收到的是 responses 格式（有 input、无 messages）', sawResponsesShape === true, `sawResponses=${sawResponsesShape}`);
  }

  // 2. 只支持 chat → 转换
  {
    const r = await req(`http://127.0.0.1:${gport}/v1/responses`, { model: 'chat-m', input: 'hi' });
    ok('转换：请求成功', r.status === 200, `${r.status} ${r.text.slice(0, 200)}`);
    ok(
      '转换：返回体被翻回 responses 格式',
      r.text.includes('response') || r.text.includes('output'),
      r.text.slice(0, 200),
    );
  }

  // 3. 声称支持 responses 但实际 404 → 自动降级为转换
  {
    // 新上游：只有 chat 端点，/v1/responses 返回 404
    const upFake = await startUpstream((rq, rs) => {
      if (rq.url?.includes('/responses')) {
        rs.writeHead(404, { 'content-type': 'application/json' });
        rs.end(JSON.stringify({ error: { message: 'not found' } }));
        return;
      }
      const chunks = [];
      rq.on('data', (c) => chunks.push(c));
      rq.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        rs.writeHead(200, { 'content-type': 'application/json' });
        rs.end(JSON.stringify({ id: 'fallback_ok', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'degraded' } }], model: body.model }));
      });
    });
    const pFake = upFake.address().port;

    saveProfile(WB, {
      name: 'fake',
      models: [{ id: 'fake-m', url: `http://127.0.0.1:${pFake}/v1/chat/completions`, apiKey: 'k', wireProtocol: 'responses' }],
    });
    writeRoutes(WB, {
      port: 0,
      routes: [{ alias: 'fake-m', backends: [{ target: 'workbuddy', profile: 'fake', model: 'fake-m' }] }],
    });

    const r = await req(`http://127.0.0.1:${gport}/v1/responses`, { model: 'fake-m', input: 'hi' });
    ok('降级：最终成功（同一次请求内完成降级）', r.status === 200, `${r.status} ${r.text.slice(0, 300)}`);
    ok(
      '降级：内容来自转换后的 chat 响应',
      r.text.includes('degraded') || r.text.includes('output'),
      r.text.slice(0, 300),
    );
    upFake.close();
  }

  upNative.close();
  upChatOnly.close();
  srv.close();
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}

if (fails.length) {
  console.error(fails.map((f) => `✗ ${f}`).join('\n'));
  process.exitCode = 1;
}
console.log(`egress: ${pass} 项通过${process.exitCode ? '（有失败）' : ''}`);
