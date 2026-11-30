/**
 * 真实端到端验证（**手动运行**，不在 npm test 里）
 *
 * 为什么单独一个文件：它打真实上游、消耗真实额度，还会临时改动 ~/.wb-switch 下的
 * 源声明与路由表（结束自动还原）。自动化测试用假上游覆盖同样的分支
 * （tests/protocol-map.mjs），这里验的是「装好的包 + 真上游能不能真跑通」。
 *
 * 前置：
 *   1. 网关在跑：wb-switch gateway start
 *      注意：若在 WorkBuddy 的 Bash 沙箱里起网关，务必先清 NODE_OPTIONS，
 *      否则 fs 读取被 broker 化、只看到启动快照（表现为改路由不生效）。
 *   2. 源里已配好 key（源 id 见下）
 *
 * 用法：
 *   node tests/e2e-real.mjs
 *   WB_E2E_SOURCE=token-sensenova-cn WB_E2E_MODEL=deepseek-flash node tests/e2e-real.mjs
 *
 * 验证的事：
 *   ① 把该模型声明成「只支持 responses」
 *   ② chat 客户端打网关 → 必须转成 responses 打上游、再把响应转回 chat
 *   ③ responses 客户端打同一后端 → 原生直连，不该被多余转换
 *   ④ 反过来（只支持 chat + responses 客户端）→ 也要能转
 *   ⑤ 流式 → 不能卡死，必须是可解析的 SSE
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.resolve(HERE, '..', 'dist');

const ROOT = process.env.WB_SWITCH_HOME?.trim() || path.join(os.homedir(), '.wb-switch');
const GW = process.env.WB_E2E_GATEWAY || 'http://127.0.0.1:7533';
const SRC_ID = process.env.WB_E2E_SOURCE || 'token-sensenova-cn';
const MODEL = process.env.WB_E2E_MODEL || 'deepseek-flash';
const ALIAS = 'zz-e2e-probe';
const ROUTES_FILE = path.join(ROOT, 'gateway', 'routes.json');
const SOURCES_FILE = path.join(ROOT, 'sources', 'sources.json');

for (const f of [ROUTES_FILE, SOURCES_FILE]) {
  if (!fs.existsSync(f)) {
    console.error(`缺少 ${f}：先用 wb-switch 配好源与路由再跑。`);
    process.exit(2);
  }
}
const routesBackup = fs.readFileSync(ROUTES_FILE, 'utf8');
const sourcesBackup = fs.readFileSync(SOURCES_FILE, 'utf8');

const { readRoutes, writeRoutes } = await import(path.join(DIST, 'gateway', 'routes.js'));
const { setModelProtocols } = await import(path.join(DIST, 'sources', 'store.js'));

const results = [];
const check = (name, ok, extra = '') => {
  results.push({ name, ok, extra });
  console.log(`${ok ? '✓' : '✗'} ${name}${extra ? ' — ' + extra : ''}`);
};

async function postOnce(p, body, timeoutMs) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  const started = Date.now();
  try {
    const res = await fetch(GW + p, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: ac.signal,
    });
    return { status: res.status, text: await res.text(), ms: Date.now() - started };
  } finally {
    clearTimeout(t);
  }
}

/** 真实上游有 TPM/RPM 限制，连续请求会 429 —— 这不是产品问题，等冷却后重试 */
async function post(p, body, timeoutMs = 90000) {
  let r = await postOnce(p, body, timeoutMs);
  for (let i = 0; i < 4 && r.status === 429; i++) {
    console.log(`   … 上游限流 429，等 30s 重试（${i + 1}/4）`);
    await new Promise((res) => setTimeout(res, 30000));
    r = await postOnce(p, body, timeoutMs);
  }
  return r;
}

try {
  // ── 0. 网关活着（网关没有 GET 端点，用 TCP 探活）──
  const alive = await new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port: Number(new URL(GW).port || 7533) });
    s.setTimeout(3000);
    s.on('connect', () => { s.destroy(); resolve(true); });
    s.on('error', () => resolve(false));
    s.on('timeout', () => { s.destroy(); resolve(false); });
  });
  check('网关在跑', alive);
  if (!alive) throw new Error('网关未启动');

  // ── 1. 声明：该模型只支持 responses ──
  setModelProtocols(SRC_ID, MODEL, ['responses']);
  const after = JSON.parse(fs.readFileSync(SOURCES_FILE, 'utf8'));
  const mp = after.sources.find((s) => s.id === SRC_ID)?.modelProtocols?.[MODEL];
  check('声明已落盘（模型级 protocols=responses）', JSON.stringify(mp) === '["responses"]', JSON.stringify(mp));

  // ── 2. 临时路由，后端用 sourceId 指向真实源 ──
  const rf = readRoutes(ROOT);
  rf.routes = rf.routes.filter((r) => r.alias !== ALIAS);
  rf.routes.push({ alias: ALIAS, backends: [{ sourceId: SRC_ID, profile: 'e2e', model: MODEL }] });
  writeRoutes(ROOT, rf);
  check('临时路由已写入（验证热加载）', readRoutes(ROOT).routes.some((r) => r.alias === ALIAS));

  // ── 3. chat 客户端 → responses-only 后端 ──
  const chatRes = await post('/v1/chat/completions', {
    model: ALIAS,
    messages: [{ role: 'user', content: 'Reply with exactly: OK' }],
    max_tokens: 32,
    stream: false,
  });
  let chatJson = null;
  try { chatJson = JSON.parse(chatRes.text); } catch { /* 非 JSON */ }
  const isChatShape = Boolean(chatJson?.choices?.[0]?.message);
  check('chat 客户端请求成功', chatRes.status === 200, `HTTP ${chatRes.status} · ${chatRes.ms}ms`);
  check(
    '响应是 chat 格式（回程转过来了）',
    isChatShape,
    isChatShape
      ? `content=${JSON.stringify(String(chatJson.choices[0].message.content ?? '').slice(0, 40))}`
      : chatRes.text.slice(0, 160),
  );
  if (chatRes.status !== 200) console.log('  网关原文:', chatRes.text.slice(0, 400));

  // ── 4. responses 客户端 → 同一后端（原生直连）──
  const respRes = await post('/v1/responses', {
    model: ALIAS,
    input: 'Reply with exactly: OK',
    max_output_tokens: 32,
  });
  let respJson = null;
  try { respJson = JSON.parse(respRes.text); } catch { /* 非 JSON */ }
  const isRespShape = respJson?.object === 'response' || Array.isArray(respJson?.output);
  check('responses 客户端请求成功', respRes.status === 200, `HTTP ${respRes.status} · ${respRes.ms}ms`);
  check('响应是 responses 格式（未被多余转换）', isRespShape, isRespShape ? `object=${respJson.object}` : respRes.text.slice(0, 160));

  // ── 5. 反向：chat-only 后端 + responses 客户端 ──
  setModelProtocols(SRC_ID, MODEL, ['chat']);
  const reversed = await post('/v1/responses', {
    model: ALIAS,
    input: 'Reply with exactly: OK',
    max_output_tokens: 32,
  });
  let revJson = null;
  try { revJson = JSON.parse(reversed.text); } catch { /* 非 JSON */ }
  check(
    'responses 客户端 → chat-only 后端：转换成功且回程是 responses',
    reversed.status === 200 && (revJson?.object === 'response' || Array.isArray(revJson?.output)),
    `HTTP ${reversed.status} · ${reversed.ms}ms`,
  );

  // ── 6. 流式（最容易静默卡死的路径）──
  setModelProtocols(SRC_ID, MODEL, ['responses']);
  const streamRes = await post('/v1/chat/completions', {
    model: ALIAS,
    messages: [{ role: 'user', content: 'Count from 1 to 10, one number per line.' }],
    max_tokens: 64,
    stream: true,
  }, 90000);
  const sse = streamRes.text;
  let chunkCount = 0;
  for (const line of sse.split(/\r?\n/)) {
    const t = line.trim();
    if (!t.startsWith('data:')) continue;
    const p = t.slice(5).trim();
    if (!p || p === '[DONE]') continue;
    try { JSON.parse(p); chunkCount++; } catch { /* 坏 chunk */ }
  }
  check('流式请求正常结束（没卡死）', streamRes.status === 200 && streamRes.ms < 88000, `${streamRes.ms}ms`);
  check('流式响应是 SSE 且逐块可解析', sse.includes('data:') && sse.includes('[DONE]') && chunkCount > 0, `${chunkCount} 个 chunk`);
} finally {
  fs.writeFileSync(ROUTES_FILE, routesBackup);
  fs.writeFileSync(SOURCES_FILE, sourcesBackup);
  console.log('\n已还原 routes.json 与 sources.json');
  const failed = results.filter((r) => !r.ok);
  console.log(`\n=== ${results.length - failed.length}/${results.length} 项通过 ===`);
  process.exit(failed.length ? 1 : 0);
}
