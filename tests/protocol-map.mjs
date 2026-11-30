/**
 * 模型协议映射（v2.6）测试。
 *
 * 被验证的业务规则：
 *   1. 协议能力的权威落在「源 × 模型」粒度（Source.modelProtocols），
 *      组合成员上可以再强覆盖一次（ComboMemberBackend.protocols）。
 *   2. 解析优先级**取第一个非空、不合并**：
 *        ① 成员 protocols → ② 源 modelProtocols → ③ ModelEntry.wireProtocol
 *        → ④ 源级 protocolSupport → ⑤ URL 端点证据
 *      「不合并」是关键：合并会让「只支持 responses」的模型因为源级标了 chat
 *      而被判成原生支持 chat，请求打到 /chat/completions 拿 404。
 *   3. 空清单 = 未声明（旧数据），必须回落下一层，绝不能变成「什么都不支持」。
 *   4. chat 客户端也参与协商：上游只支持 responses 时，请求转成 responses，
 *      响应再转回 chat —— 这是本次放开的最大行为变更，必须端到端钉住。
 *   5. 实在转不了 → 400 + `protocol_mismatch`，带上每个后端各自支持的协议。
 *
 * 用法：node tests/protocol-map.mjs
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
function eq(label, actual, expected) {
  ok(label, JSON.stringify(actual) === JSON.stringify(expected), `实际 ${JSON.stringify(actual)} / 期望 ${JSON.stringify(expected)}`);
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-protomap-'));
const HOME = path.join(TMP, 'home');
const WB = path.join(TMP, 'wb');
process.env.WB_SWITCH_HOME = HOME;
process.env.WB_CONFIG_DIR = WB;
fs.mkdirSync(WB, { recursive: true });
fs.mkdirSync(path.join(HOME, 'gateway'), { recursive: true });
fs.mkdirSync(path.join(HOME, 'targets', 'workbuddy', 'profiles'), { recursive: true });
fs.writeFileSync(path.join(WB, 'models.json'), '[]\n');

const mp = await import(path.join(HERE, '..', 'dist', 'sources', 'model-protocols.js'));
const store = await import(path.join(HERE, '..', 'dist', 'sources', 'store.js'));
const routes = await import(path.join(HERE, '..', 'dist', 'gateway', 'routes.js'));
const { startGatewayServer } = await import(path.join(HERE, '..', 'dist', 'gateway', 'server.js'));

// ───────────────────────── 1. 归一化 ─────────────────────────

eq('合法清单原样保留', mp.normalizeProtocols(['chat', 'responses']), ['chat', 'responses']);
eq('去重且保留首现顺序', mp.normalizeProtocols(['responses', 'chat', 'responses']), ['responses', 'chat']);
eq('非法值被过滤', mp.normalizeProtocols(['chat', 'nope', 42, null]), ['chat']);
eq('全非法 → undefined（不是 []）', mp.normalizeProtocols(['nope']), undefined);
eq('空数组 → undefined（不是 []）', mp.normalizeProtocols([]), undefined);
eq('非数组 → undefined', mp.normalizeProtocols('chat'), undefined);
ok('isWireProtocol 认识四个协议', ['chat', 'responses', 'anthropic', 'gemini'].every((p) => mp.isWireProtocol(p)));
ok('isWireProtocol 拒绝未知值', !mp.isWireProtocol('images'));
eq('describeProtocols 空显示自动', mp.describeProtocols(undefined), '自动');

{
  const obj = { modelProtocols: { a: ['chat'], b: ['responses'] } };
  mp.setModelProtocols(obj, 'a', []);
  eq('置空后该键被删除', Object.keys(obj.modelProtocols), ['b']);
  mp.setModelProtocols(obj, 'b', ['responses', 'anthropic']);
  eq('写入保留顺序', obj.modelProtocols.b, ['responses', 'anthropic']);
  mp.setModelProtocols(obj, 'c', ['gemini']);
  mp.setModelProtocols(obj, 'c', null);
  ok('清空到空表时字段整体消失', obj.modelProtocols && !('c' in obj.modelProtocols));
}

// ───────────────────────── 2. 落盘（源 × 模型）─────────────────────────

const srcA = store.upsertSource({ baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'k1', label: 'multi-proto' });
store.setModelProtocols(srcA.id, 'chat-only-m', ['chat']);
store.setModelProtocols(srcA.id, 'resp-only-m', ['responses', 'chat']);

{
  const s = store.findSource(srcA.id);
  eq('模型级声明已落盘', s.modelProtocols['chat-only-m'], ['chat']);
  eq('modelProtocolsOf 读到模型级', mp.modelProtocolsOf(s, 'resp-only-m'), ['responses', 'chat']);
  eq('未声明的模型返回 undefined', mp.modelProtocolsOf(s, 'other-m'), undefined);
}
{
  // 清空一张模型级声明 → 字段应整条消失（不留下空对象）
  store.setModelProtocols(srcA.id, 'chat-only-m', []);
  const s = store.findSource(srcA.id);
  ok('清空声明后不再有该键', !('chat-only-m' in (s.modelProtocols || {})));
  ok('另一条声明不受影响', Array.isArray(s.modelProtocols?.['resp-only-m']));
}

// ───────────────────────── 3. 优先级（逐层验证）─────────────────────────

// 源级标记：chat
{
  const data = store.readSources();
  data.sources.find((s) => s.id === srcA.id).protocolSupport = [
    { protocol: 'chat', source: 'declared', at: new Date().toISOString() },
  ];
  store.writeSources(data);
}

const root = WB;
function one(backend) {
  return routes.resolveBackends(root, [{ profile: 'p', model: 'm', ...backend }])[0];
}

// ① 成员强覆盖 > ② 模型级 > ④ 源级
eq(
  '① 成员 protocols 压过模型级与源级',
  one({ sourceId: srcA.id, model: 'resp-only-m', protocols: ['anthropic'] }).sourceProtocols,
  ['anthropic'],
);
eq(
  '② 无成员覆盖时用模型级',
  one({ sourceId: srcA.id, model: 'resp-only-m' }).sourceProtocols,
  ['responses', 'chat'],
);
eq(
  '④ 模型无声明时回落源级',
  one({ sourceId: srcA.id, model: 'unknown-m' }).sourceProtocols,
  ['chat'],
);
eq('成员 protocols 传空数组不算声明（继续回落）', one({ sourceId: srcA.id, model: 'unknown-m', protocols: [] }).sourceProtocols, ['chat']);

// ③ ModelEntry.wireProtocol（旧式 profile 路径，没有 sourceId）
function writeLegacyProfile(name, models) {
  fs.writeFileSync(path.join(HOME, 'targets', 'workbuddy', 'profiles', `${name}.json`), JSON.stringify({ name, models }));
}
writeLegacyProfile('legacy-decl', [
  { id: 'm', url: 'http://127.0.0.1:9/v1/chat/completions', apiKey: 'k', wireProtocol: 'responses' },
]);
eq(
  '③ 模型条目 wireProtocol 生效',
  routes.resolveBackends(root, [{ profile: 'legacy-decl', model: 'm' }])[0].sourceProtocols,
  ['responses'],
);

writeLegacyProfile('legacy-auto', [
  { id: 'm', url: 'http://127.0.0.1:9/v1/responses', apiKey: 'k', wireProtocol: 'auto' },
]);
eq(
  "③ 'auto' 视同未声明 → 落到 ⑤ URL 证据",
  routes.resolveBackends(root, [{ profile: 'legacy-auto', model: 'm' }])[0].sourceProtocols,
  ['responses'],
);

writeLegacyProfile('legacy-plain', [{ id: 'm', url: 'http://127.0.0.1:9/v1/chat/completions', apiKey: 'k' }]);
eq(
  '⑤ URL 证据（/chat/completions）',
  routes.resolveBackends(root, [{ profile: 'legacy-plain', model: 'm' }])[0].sourceProtocols,
  ['chat'],
);

writeLegacyProfile('legacy-bare', [{ id: 'm', url: 'http://127.0.0.1:9/v1', apiKey: 'k' }]);
eq(
  '无任何证据 → 旧口径空数组（未知，直试）',
  routes.resolveBackends(root, [{ profile: 'legacy-bare', model: 'm' }])[0].sourceProtocols,
  undefined,
);

// ───────────────────────── 4. 组合 → 路由透传 ─────────────────────────

{
  routes.writeRoutes(WB, { port: 0, retry: 0, routes: [] });
  routes.mergeComboIntoRoutes(root, {
    name: 'mixA',
    models: [],
    combo: [
      { alias: 'mixA-a', sources: [{ profile: 'pa', model: 'ma', protocols: ['responses'] }] },
      { alias: 'mixA-b', sources: [{ profile: 'pb', model: 'mb' }] },
    ],
  });
  const r = routes.readRoutes(root).routes.find((x) => x.alias === 'mixA');
  ok('组合整体成一条路由', Boolean(r), JSON.stringify(routes.readRoutes(root).routes));
  eq('成员协议透传到路由后端', r.backends[0].protocols, ['responses']);
  ok('未声明的成员不带 protocols 字段（旧数据零变更）', !('protocols' in r.backends[1]), JSON.stringify(r.backends[1]));
}

// ───────────────────────── 5. 端到端 ─────────────────────────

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
function shapeOf(body) {
  if ('input' in body && !('messages' in body)) return 'responses';
  if ('messages' in body) return 'chat';
  return 'other';
}
function json(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

let respUp;
let chatUp;
let anthUp;
let chatStrictUp;
try {
  const seen = [];
  // 只认 /responses 的上游（模拟「只会说 responses」的推理模型）
  respUp = await upstream((rq, rs) => {
    const chunks = [];
    rq.on('data', (c) => chunks.push(c));
    rq.on('end', () => {
      const b = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      seen.push({ who: 'resp', shape: shapeOf(b), path: rq.url });
      if (!rq.url?.includes('/responses')) {
        rs.writeHead(404, { 'content-type': 'application/json' });
        rs.end(JSON.stringify({ error: { message: 'not found' } }));
        return;
      }
      rs.writeHead(200, { 'content-type': 'application/json' });
      rs.end(
        JSON.stringify({
          id: 'r1',
          object: 'response',
          status: 'completed',
          output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'from-resp' }] }],
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
          model: b.model,
        }),
      );
    });
  });
  // 普通 chat 上游
  chatUp = await upstream((rq, rs) => {
    const chunks = [];
    rq.on('data', (c) => chunks.push(c));
    rq.on('end', () => {
      const b = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      seen.push({ who: 'chat', shape: shapeOf(b), path: rq.url });
      rs.writeHead(200, { 'content-type': 'application/json' });
      rs.end(
        JSON.stringify({
          id: 'c1',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: 'from-chat' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          model: b.model,
        }),
      );
    });
  });

  // 只认 /messages 的上游（模拟只会说 anthropic 的源）
  anthUp = await upstream((rq, rs) => {
    const chunks = [];
    rq.on('data', (c) => chunks.push(c));
    rq.on('end', () => {
      const b = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      seen.push({ who: 'anth', shape: 'messages' in b ? 'anthropic' : 'other', path: rq.url });
      rs.writeHead(200, { 'content-type': 'application/json' });
      rs.end(
        JSON.stringify({
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          content: [{ type: 'text', text: 'from-anthropic' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 1, output_tokens: 1 },
          model: b.model,
        }),
      );
    });
  });

  /**
   * 严格 chat 上游：除 /chat/completions 一律 404。
   *
   * 用于验证「未声明协议 + 非 chat 客户端」的自动降级 —— 真实上游也是这样：
   * 不存在的端点回 404，而不是回一个形状不同的 200。
   */
  chatStrictUp = await upstream((rq, rs) => {
    const chunks = [];
    rq.on('data', (c) => chunks.push(c));
    rq.on('end', () => {
      const b = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      seen.push({ who: 'chat-strict', shape: shapeOf(b), path: rq.url });
      if (!rq.url?.includes('/chat/completions')) {
        rs.writeHead(404, { 'content-type': 'application/json' });
        rs.end(JSON.stringify({ error: { message: 'not found' } }));
        return;
      }
      rs.writeHead(200, { 'content-type': 'application/json' });
      rs.end(
        JSON.stringify({
          id: 'cs1',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: 'from-chat-strict' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          model: b.model,
        }),
      );
    });
  });

  const respPort = respUp.address().port;
  const chatPort = chatUp.address().port;
  const anthPort = anthUp.address().port;
  const srcRespOnly = store.upsertSource({ baseUrl: `http://127.0.0.1:${respPort}/v1`, apiKey: 'k', label: 'resp-only' });
  store.setModelProtocols(srcRespOnly.id, 'reason-m', ['responses']);

  const srcChatOk = store.upsertSource({ baseUrl: `http://127.0.0.1:${chatPort}/v1`, apiKey: 'k', label: 'chat-ok' });
  store.setModelProtocols(srcChatOk.id, 'plain-m', ['chat']);

  // 只有 gemini 声明、网关又没有 gemini 转换器 → 必然 blocked
  const srcGem = store.upsertSource({ baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'k', label: 'gem-only' });
  store.setModelProtocols(srcGem.id, 'g-m', ['gemini']);

  const srcAnth = store.upsertSource({ baseUrl: `http://127.0.0.1:${anthPort}/v1`, apiKey: 'k', label: 'anth-only' });
  store.setModelProtocols(srcAnth.id, 'claude-m', ['anthropic']);

  // 两个**完全不声明**协议的源（旧数据形态）：不设 modelProtocols，也不设 protocolSupport
  const srcUndeclResp = store.upsertSource({
    baseUrl: `http://127.0.0.1:${respPort}/v1`,
    apiKey: 'k',
    label: 'undeclared-resp',
  });
  const srcUndeclChat = store.upsertSource({
    baseUrl: `http://127.0.0.1:${chatStrictUp.address().port}/v1`,
    apiKey: 'k',
    label: 'undeclared-chat',
  });

  routes.writeRoutes(WB, {
    port: 0,
    retry: 0,
    routes: [
      { alias: 'resp-model', backends: [{ sourceId: srcRespOnly.id, profile: 'resp-only', model: 'reason-m' }] },
      { alias: 'chat-model', backends: [{ sourceId: srcChatOk.id, profile: 'chat-ok', model: 'plain-m' }] },
      { alias: 'gem-model', backends: [{ sourceId: srcGem.id, profile: 'gem-only', model: 'g-m' }] },
      {
        alias: 'pinned-chat',
        // 成员强覆盖：源里这个模型只声明了 anthropic，但组内钉死为 chat
        backends: [{ sourceId: srcChatOk.id, profile: 'chat-ok', model: 'plain-m', protocols: ['chat'] }],
      },
      { alias: 'anth-model', backends: [{ sourceId: srcAnth.id, profile: 'anth-only', model: 'claude-m' }] },
      // 未声明协议 → 客户端按自己的协议直试，失败了靠降级自救
      { alias: 'auto-resp', backends: [{ sourceId: srcUndeclResp.id, profile: 'undeclared-resp', model: 'auto-m' }] },
      { alias: 'auto-chat', backends: [{ sourceId: srcUndeclChat.id, profile: 'undeclared-chat', model: 'auto-m' }] },
    ],
  });

  const srv = await startGatewayServer({ root: WB, port: 0, host: '127.0.0.1' });
  const gport = srv.address().port;
  const base = `http://127.0.0.1:${gport}`;

  // ── 5.1 chat 客户端 × responses-only 模型：请求转 responses，响应转回 chat ──
  {
    seen.length = 0;
    const r = await post(`${base}/v1/chat/completions`, { model: 'resp-model', messages: [{ role: 'user', content: 'hi' }] });
    ok('chat 客户端打 responses-only 模型能成功', r.status === 200, `${r.status} ${r.text.slice(0, 300)}`);
    const s = seen[0];
    ok('上游收到 responses 形状', s?.shape === 'responses', JSON.stringify(seen));
    ok('上游端点是 /responses', s?.path?.includes('/responses'), JSON.stringify(seen));
    const body = json(r.text);
    ok(
      '响应已被还原成 chat 形状（choices/message）',
      Boolean(body?.choices?.[0]?.message) && !('output' in (body || {})),
      r.text.slice(0, 300),
    );
    eq('响应正文内容正确', body?.choices?.[0]?.message?.content, 'from-resp');
  }

  // ── 5.2 chat 客户端 × chat 模型：原生直连，不转换 ──
  {
    seen.length = 0;
    const r = await post(`${base}/v1/chat/completions`, { model: 'chat-model', messages: [{ role: 'user', content: 'hi' }] });
    ok('chat 客户端打 chat 模型直接成功', r.status === 200, `${r.status} ${r.text.slice(0, 200)}`);
    ok('上游收到 chat 形状', seen[0]?.shape === 'chat', JSON.stringify(seen));
    ok('打到 /chat/completions 端点', seen[0]?.path?.includes('/chat/completions'), JSON.stringify(seen));
  }

  // ── 5.3 chat 客户端 × 只声明 gemini：明确报协议不匹配 ──
  {
    seen.length = 0;
    const r = await post(`${base}/v1/chat/completions`, { model: 'gem-model', messages: [{ role: 'user', content: 'hi' }] });
    eq('协议不匹配返回 400', r.status, 400);
    const body = json(r.text);
    eq('错误类型是 protocol_mismatch', body?.error?.type, 'protocol_mismatch');
    eq('错误里带上客户端协议', body?.error?.details?.clientProtocol, 'chat');
    eq('错误里带上每个后端支持的协议', body?.error?.details?.backends?.[0]?.protocols, ['gemini']);
    ok('错误文案点明是协议问题', String(body?.error?.message || '').includes('只支持'), r.text.slice(0, 300));
    ok('blocked 后端没有被真正请求', seen.length === 0, JSON.stringify(seen));
  }

  // ── 5.4 组合内钉死协议：成员 protocols 压过源/模型级声明 ──
  {
    seen.length = 0;
    const r = await post(`${base}/v1/chat/completions`, { model: 'pinned-chat', messages: [{ role: 'user', content: 'hi' }] });
    ok('钉死为 chat 后直接走 chat 上游', r.status === 200, `${r.status} ${r.text.slice(0, 300)}`);
    ok('上游收到 chat 形状', seen[0]?.shape === 'chat', JSON.stringify(seen));
  }

  // ── 5.5 流式：chat 客户端 stream=true × responses-only 模型 ──
  {
    seen.length = 0;
    const r = await post(`${base}/v1/chat/completions`, {
      model: 'resp-model',
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
    });
    ok('流式 chat 客户端能成功', r.status === 200, `${r.status} ${r.text.slice(0, 300)}`);
    ok('流式回程是 chat SSE（带 choices/delta）', r.text.includes('chat.completion.chunk'), r.text.slice(0, 300));
    ok('流式回程以 [DONE] 收尾', r.text.trim().endsWith('[DONE]'), r.text.slice(-120));
    ok('流式内容不丢', r.text.includes('from-resp'), r.text.slice(0, 400));
  }

  // ── 5.6 chat 客户端 × anthropic-only 模型：双向都要转 ──
  {
    seen.length = 0;
    const r = await post(`${base}/v1/chat/completions`, { model: 'anth-model', messages: [{ role: 'user', content: 'hi' }] });
    ok('chat 客户端打 anthropic-only 模型能成功', r.status === 200, `${r.status} ${r.text.slice(0, 300)}`);
    ok('上游端点是 /messages', seen[0]?.path?.includes('/messages'), JSON.stringify(seen));
    ok('上游收到 anthropic 形状', seen[0]?.shape === 'anthropic', JSON.stringify(seen));
    const body = json(r.text);
    ok(
      '响应已还原成 chat 形状',
      Boolean(body?.choices?.[0]?.message) && !('content' in (body || {}) && Array.isArray(body?.content)),
      r.text.slice(0, 300),
    );
    eq('响应正文内容正确', body?.choices?.[0]?.message?.content, 'from-anthropic');
  }

  // ── 5.7 responses 客户端 × anthropic-only 模型（多跳：responses→chat→anthropic）──
  {
    seen.length = 0;
    const r = await post(`${base}/v1/responses`, { model: 'anth-model', input: 'hi' });
    ok('responses 客户端打 anthropic-only 模型能成功', r.status === 200, `${r.status} ${r.text.slice(0, 300)}`);
    ok('上游收到的仍是 anthropic 形状（多跳终点）', seen[0]?.shape === 'anthropic', JSON.stringify(seen));
    const body = json(r.text);
    eq('回程是 responses 形状', body?.object, 'response');
    ok('回程正文非空', String(body?.output_text || '') === 'from-anthropic', r.text.slice(0, 300));
  }

  // ── 5.8 未声明 + chat 客户端 + 上游只说 responses：透传 404 后自动换协议救回 ──
  //
  // 这是最容易被漏掉、也最影响体感的一条：WorkBuddy 发 chat，源没标协议，
  // 上游其实只有 /responses。以前直打 404 就直接失败（降级终点被写死成 chat，
  // 等于原地重发）。现在必须在同一次请求内换成 chat→responses 拿回结果。
  {
    seen.length = 0;
    const r = await post(`${base}/v1/chat/completions`, {
      model: 'auto-resp',
      messages: [{ role: 'user', content: 'hi' }],
    });
    ok(
      '未声明 + chat 客户端 + responses-only 上游：最终成功',
      r.status === 200,
      `${r.status} ${r.text.slice(0, 300)}`,
    );
    ok(
      '先按客户端协议直试（有一次 /chat/completions）',
      seen.some((s) => s.path?.includes('/chat/completions')),
      JSON.stringify(seen),
    );
    ok(
      '随后自动改打 /responses',
      seen.some((s) => s.path?.includes('/responses') && s.shape === 'responses'),
      JSON.stringify(seen),
    );
    const body = json(r.text);
    eq('降级后响应已转回 chat 形状', body?.choices?.[0]?.message?.content, 'from-resp');
  }

  // ── 5.9 未声明 + anthropic 客户端 + 上游只说 chat：同样能救回 ──
  {
    seen.length = 0;
    const r = await post(`${base}/anthropic/v1/messages`, {
      model: 'auto-chat',
      max_tokens: 8,
      messages: [{ role: 'user', content: 'hi' }],
    });
    ok(
      '未声明 + anthropic 客户端 + chat-only 上游：最终成功',
      r.status === 200,
      `${r.status} ${r.text.slice(0, 300)}`,
    );
    ok(
      '先按客户端协议直试（有一次 /messages）',
      seen.some((s) => s.path?.includes('/messages')),
      JSON.stringify(seen),
    );
    ok(
      '随后自动改打 /chat/completions',
      seen.some((s) => s.path?.includes('/chat/completions')),
      JSON.stringify(seen),
    );
    const body = json(r.text);
    eq('降级后响应已转回 anthropic 形状', body?.content?.[0]?.text, 'from-chat-strict');
  }

  // ── 5.10 旧数据（无任何声明）→ chat 客户端直连零变更 ──
  {
    const srcLegacy = store.upsertSource({ baseUrl: `http://127.0.0.1:${chatPort}/v1`, apiKey: 'k', label: 'legacy-none' });
    routes.writeRoutes(WB, {
      port: 0,
      retry: 0,
      routes: [{ alias: 'legacy-none', backends: [{ sourceId: srcLegacy.id, profile: 'legacy-none', model: 'x-m' }] }],
    });
    seen.length = 0;
    const r = await post(`${base}/v1/chat/completions`, { model: 'legacy-none', messages: [{ role: 'user', content: 'hi' }] });
    ok('未声明协议的旧数据仍能成功', r.status === 200, `${r.status} ${r.text.slice(0, 200)}`);
    ok('未声明时不触发转换（上游收到 chat）', seen[0]?.shape === 'chat', JSON.stringify(seen));
  }

  srv.close();
} finally {
  respUp?.close();
  chatUp?.close();
  anthUp?.close();
  chatStrictUp?.close();
  fs.rmSync(TMP, { recursive: true, force: true });
}

if (fails.length) {
  console.error(fails.map((f) => `✗ ${f}`).join('\n'));
  process.exitCode = 1;
}
console.log(`protocol-map: ${pass} 项通过${process.exitCode ? '（有失败）' : ''}`);
