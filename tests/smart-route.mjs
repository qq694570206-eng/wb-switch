/**
 * 组合策略 + 智能路由端到端测试（真实网关 + 真实组合配置 + mock 上游）。
 *
 * 覆盖的决策路径：
 *   ① 显式关键词直判（不调分类模型）
 *   ② 分类模型决策
 *   ③ 分类返回未知名 / 超时 → 兜底
 *   ④ 规则优先级
 *   ⑤ 图片任务路由到图片端点并包装成 chat 回复
 *   ⑥ 递归保护（分类请求不再触发智能决策）
 *   ⑦ 无策略组合的顺序调度回归
 *   ⑧ 组合策略写进 routes.json（成员边界 + strategy）
 *
 * 这里刻意用 CLI 建组合，而不是手写 routes.json：要验证的正是
 * 「组合编辑 → 路由同步 → 网关执行」这条完整链路，跳过前半段等于自欺。
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-smart-'));
const CLI = path.resolve('dist/cli.js');
const PORT = 7900 + Math.floor(Math.random() * 90);

let passed = 0;
let failed = 0;
const check = (name, cond, detail = '') => {
  if (cond) {
    passed++;
    console.log(`  ok ${name}`);
  } else {
    failed++;
    console.error(`  FAIL ${name} ${detail}`);
  }
};

// ── mock 上游：chat + images 两个端点 ──
/** 分类器行为开关（用例之间切换） */
let clfMode = 'reasoning';
let clfDelayMs = 0;
const hits = { clf: 0, fast: 0, strong: 0, img: 0, images: 0 };

const chatBody = (content) =>
  JSON.stringify({
    id: 'chatcmpl-test',
    object: 'chat.completion',
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  });

const upstream = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (d) => (raw += d));
  req.on('end', () => {
    let body = {};
    try {
      body = JSON.parse(raw || '{}');
    } catch {
      /* 保持空对象 */
    }
    const url = req.url || '';

    if (url.endsWith('/images/generations') || url.endsWith('/images/edits')) {
      hits.images++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          created: Math.floor(Date.now() / 1000),
          data: [{ url: 'https://example.test/cat.png' }],
          output_format: 'png',
        }),
      );
      return;
    }

    const model = String(body.model || '');
    if (model === 'm-clf') {
      hits.clf++;
      const payload =
        clfMode === 'unknown'
          ? { intent: 'not-a-real-intent', confidence: 0.3, reason: '不确定' }
          : { intent: 'reasoning', confidence: 0.92, reason: '需要推理' };
      const send = () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(chatBody(JSON.stringify(payload)));
      };
      if (clfDelayMs > 0) setTimeout(send, clfDelayMs);
      else send();
      return;
    }

    if (model === 'm-strong') {
      hits.strong++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(chatBody('ok-strong'));
      return;
    }
    if (model === 'm-img') {
      hits.img++;
      // 图片模型被当成 chat 打（不应该发生）时也回可见文本，便于定位
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(chatBody('ok-img-chat'));
      return;
    }
    hits.fast++;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(chatBody('ok-fast'));
  });
});

const env = { ...process.env, WB_CONFIG_DIR: ROOT, WB_SWITCH_HOME: ROOT, WB_GATEWAY_PORT: String(PORT) };
delete env.NODE_OPTIONS;
delete env.ELECTRON_RUN_AS_NODE;

function run(args) {
  return new Promise((resolve) => {
    const p = spawn('node', [CLI, ...args], { env });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    p.on('close', (code) => resolve({ code, out }));
  });
}

function resetHits() {
  for (const k of Object.keys(hits)) hits[k] = 0;
}

async function call(model, content, extraHeaders = {}) {
  const t0 = Date.now();
  const r = await fetch(`http://127.0.0.1:${PORT}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...extraHeaders },
    body: JSON.stringify({ model, messages: [{ role: 'user', content }], stream: false }),
  });
  const text = await r.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* 非 JSON 保留原文 */
  }
  return { status: r.status, text, json, ms: Date.now() - t0, content: json?.choices?.[0]?.message?.content ?? '' };
}

const RULES = [
  {
    intent: 'image',
    target: 'img',
    kind: 'image',
    priority: 10,
    when: { keywords: ['画图', '生成图片'] },
  },
  // 与上一条都命中关键词时，priority 更小（10）的图片规则应当先赢
  { intent: 'image-cheap', target: 'fast', priority: 50, when: { keywords: ['画图'] } },
  { intent: 'reasoning', target: 'strong', priority: 20 },
  { intent: 'chat', target: 'fast', priority: 30 },
];

async function setup() {
  const profileDir = path.join(ROOT, 'targets', 'workbuddy', 'profiles');
  fs.mkdirSync(profileDir, { recursive: true });
  const upPort = await new Promise((r) => upstream.listen(0, '127.0.0.1', () => r(upstream.address().port)));
  const model = (id) => ({
    id,
    name: id,
    vendor: 'Custom',
    url: `http://127.0.0.1:${upPort}/v1/chat/completions`,
    apiKey: 'k',
    supportsToolCall: true,
  });
  fs.writeFileSync(
    path.join(profileDir, 'p.json'),
    JSON.stringify({ name: 'p', models: [model('m-fast'), model('m-strong'), model('m-img'), model('m-clf')] }, null, 2),
  );
  fs.writeFileSync(path.join(ROOT, 'current-target.json'), JSON.stringify({ target: 'workbuddy' }));

  // 分类器必须是一条独立路由（组合成员之外），先手写进路由表
  fs.mkdirSync(path.join(ROOT, 'gateway'), { recursive: true });
  fs.writeFileSync(
    path.join(ROOT, 'gateway', 'routes.json'),
    JSON.stringify(
      {
        port: PORT,
        retry: 0,
        scheduling: 'priority',
        // 阈值拉高：本测试不关心组级冷却
        scheduler: { groupSize: 100, groupThreshold: 100, cooldownMs: 60_000 },
        routes: [{ alias: 'clf', kind: 'chat', backends: [{ profile: 'p', model: 'm-clf' }] }],
      },
      null,
      2,
    ),
  );

  // 用 CLI 建组合（会顺带同步路由表）
  await run(['combo', 'create', 'smart-router', '--profile', 'p', '--model', 'm-fast', '--alias', 'fast']);
  await run(['combo', 'add', 'smart-router', '--profile', 'p', '--model', 'm-strong', '--alias', 'strong']);
  await run(['combo', 'add', 'smart-router', '--profile', 'p', '--model', 'm-img', '--alias', 'img']);

  // 无策略的对照组合
  await run(['combo', 'create', 'plain', '--profile', 'p', '--model', 'm-fast', '--alias', 'fast']);
  await run(['combo', 'add', 'plain', '--profile', 'p', '--model', 'm-strong', '--alias', 'strong']);

  const set = await run([
    'combo',
    'strategy',
    'smart-router',
    '--mode',
    'smart',
    '--classifier',
    'clf',
    '--default',
    'fast',
    '--timeout',
    '200',
    '--rules',
    JSON.stringify(RULES),
  ]);
  return { set };
}

async function main() {
  const { set } = await setup();
  check('combo strategy 命令成功', set.code === 0, set.out.slice(0, 300));

  // ── ⑧ 路由表同步 ──
  const routes = JSON.parse(fs.readFileSync(path.join(ROOT, 'gateway', 'routes.json'), 'utf8'));
  const sr = routes.routes.find((r) => r.alias === 'smart-router');
  check('组合写进了路由表', !!sr);
  check('路由带成员边界（3 个）', (sr?.members || []).length === 3, JSON.stringify(sr?.members?.map((m) => m.alias)));
  check('路由带策略 mode=smart', sr?.strategy?.mode === 'smart');
  check('策略规则落盘（4 条）', (sr?.strategy?.smart?.rules || []).length === 4, String(sr?.strategy?.smart?.rules?.length));
  check('规则按优先级排序', (sr?.strategy?.smart?.rules || []).every((r, i, a) => i === 0 || a[i - 1].priority <= r.priority));
  check('扁平 backends 仍在（顺序调度兼容）', (sr?.backends || []).length === 3);

  // ── 启动网关 ──
  const gw = spawn('node', [CLI, 'gateway', 'run'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  gw.stdout.on('data', () => {});
  gw.stderr.on('data', () => {});
  let up = false;
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/wb-gateway/healthz`);
      if (r.ok) {
        up = true;
        break;
      }
    } catch {
      /* 还没起来 */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!up) throw new Error('网关没起来');

  try {
    // ── ① 关键词直判 → 图片，且不调分类器 ──
    resetHits();
    const r1 = await call('smart-router', '帮我画图：一只橘猫坐在窗台上');
    check('关键词命中：返回 200', r1.status === 200, r1.text.slice(0, 200));
    check('关键词命中：走了图片端点', hits.images === 1, `images=${hits.images}`);
    check('关键词命中：没调分类模型', hits.clf === 0, `clf=${hits.clf}`);
    check('图片结果包装成 chat 文本', r1.content.includes('已生成') && r1.content.includes('!['), r1.content.slice(0, 160));

    // ── ④ 规则优先级：两条都命中「画图」，priority=10 的图片规则赢 ──
    check('优先级小的规则先命中（图片而非 fast）', hits.fast === 0 && hits.images === 1, `fast=${hits.fast}`);

    // ── ② 无显式条件 → 分类模型 → strong ──
    resetHits();
    clfMode = 'reasoning';
    const r2 = await call('smart-router', '解释一下量子纠缠是怎么回事');
    check('分类决策：返回 200', r2.status === 200, r2.text.slice(0, 200));
    check('分类决策：调用了分类模型', hits.clf === 1, `clf=${hits.clf}`);
    check('分类决策：路由到 strong', r2.content === 'ok-strong', r2.content);
    check('分类决策：图片端点未被触碰', hits.images === 0, `images=${hits.images}`);

    // ── ③ 分类返回未知名 → 兜底默认目标 fast ──
    resetHits();
    clfMode = 'unknown';
    const r3 = await call('smart-router', '随便聊两句');
    check('未知名：仍返回 200', r3.status === 200, r3.text.slice(0, 200));
    check('未知名：兜底到默认目标 fast', r3.content === 'ok-fast', r3.content);
    check('未知名：确实问了分类模型', hits.clf === 1, `clf=${hits.clf}`);

    // ── ③ 分类超时（策略 timeout=200ms，上游拖 700ms）→ 兜底 ──
    resetHits();
    clfMode = 'reasoning';
    clfDelayMs = 700;
    const r4 = await call('smart-router', '这道题该怎么证明');
    clfDelayMs = 0;
    check('超时依然给出回答（不 5xx）', r4.status === 200, `${r4.status} ${r4.text.slice(0, 160)}`);
    check('超时走了兜底目标', r4.content === 'ok-fast', r4.content);
    check('超时在预算内返回（<1.5s）', r4.ms < 1500, `${r4.ms}ms`);

    // ── ⑥ 递归保护：带 smart-depth 的请求不再做智能决策 ──
    resetHits();
    clfMode = 'reasoning';
    const r5 = await call('smart-router', '解释一下量子纠缠', { 'x-wb-smart-depth': '1' });
    check('递归保护：跳过智能决策', hits.clf === 0, `clf=${hits.clf}`);
    check('递归保护：按顺序走第一个成员', r5.content === 'ok-fast', r5.content);

    // ── ⑦ 无策略组合仍是顺序调度 ──
    resetHits();
    const r6 = await call('plain', '解释一下量子纠缠');
    check('无策略组合：不调分类器', hits.clf === 0, `clf=${hits.clf}`);
    check('无策略组合：走第一个成员', r6.content === 'ok-fast', r6.content);

    // ── ⑤ kind=image 覆盖 chat 成员：把 fast 当图片端点上 ──
    // 换一套规则：关键词「出图」指向 fast，但 kind=image
    await run([
      'combo',
      'strategy',
      'smart-router',
      '--mode',
      'smart',
      '--classifier',
      'clf',
      '--default',
      'fast',
      '--timeout',
      '200',
      '--rules',
      JSON.stringify([
        { intent: 'image', target: 'fast', kind: 'image', priority: 5, when: { keywords: ['出图'] } },
        { intent: 'reasoning', target: 'strong', priority: 20 },
      ]),
    ]);
    resetHits();
    const r7 = await call('smart-router', '帮我出图：赛博朋克城市');
    check('kind 覆盖：走图片端点', hits.images === 1, `images=${hits.images}`);
    check('kind 覆盖：没有打 chat 上游', hits.fast === 0, `fast=${hits.fast}`);
    check('kind 覆盖：仍包装成 chat 文本', r7.content.includes('已生成'), r7.content.slice(0, 120));

    /**
     * ── ⑧ 规则目标指向已不存在的路由（别名改名/删除后的"离线漂移"）──
     *
     * 这是真实踩过的坑：图片规则指向 u1.5，而该别名后来改成了 u1.6。
     * 结果「画图」请求被静默交给兜底的 chat 模型，用户看到的是文字回答，
     * 日志里只有一句"走了兜底"，完全看不出配置已经失效。
     * 现在要求：① 请求不失败（继续兜底）② 日志/决策结果里必须留痕。
     */
    await run([
      'combo', 'strategy', 'smart-router',
      '--mode', 'smart',
      '--classifier', 'clf',
      '--default', 'fast',
      '--timeout', '200',
      '--rules',
      JSON.stringify([
        { intent: 'image', target: 'ghost-model-removed', kind: 'image', priority: 5, when: { keywords: ['出图'] } },
      ]),
    ]);
    resetHits();
    const r8 = await call('smart-router', '帮我出图：赛博朋克城市');
    check('死指针不失败：仍返回正常回答', r8.content.length > 0, JSON.stringify(r8).slice(0, 150));
    check('死指针：没有误打图片端点', hits.images === 0, `images=${hits.images}`);
    /**
     * 留痕要落到**结构化日志**，不能只打 stderr。
     * 排查时通常只看 logs/gateway.log（转发日志），stderr 归 daemon 的
     * err.log，两者分开存放 —— 只写 stderr 等于没留下能搜的痕迹。
     */
    const logLines = fs.readFileSync(path.join(ROOT, 'gateway', 'logs', 'gateway.log'), 'utf8')
      .trim().split('\n').map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    const missLine = logLines.find(l => l.outcome === 'smart_miss');
    check('死指针：结构化日志记了 smart_miss', !!missLine, '没找到 outcome=smart_miss 的日志行');
    check('死指针：日志指出了失效的别名', missLine?.failed?.includes('ghost-model-removed'),
      missLine?.failed ?? '(无)');
    check('死指针：最终落到的后端也被标注 miss',
      logLines.some(l => l.smart?.includes('miss:')), 'smart 字段没带 miss 标注');
  } finally {
    gw.kill('SIGKILL');
    upstream.close();
  }

  console.log(`\nsmart-route: ${passed} 通过, ${failed} 失败`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
