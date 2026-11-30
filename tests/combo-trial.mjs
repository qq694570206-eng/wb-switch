/**
 * 组合「试跑」与「调度策略」（GUI 服务层）。
 *
 * 这两件事都是模型组的日常动作：
 *   1. 试跑：经网关发一次最小请求，回答「现在切过去会不会挂」。
 *      要验证的是它真的走了网关调度（而不是直连某个成员），以及失败时
 *      能把逐后端原因带回来。
 *   2. 调度策略：priority / round-robin 写进 routes.json，非法值要拒绝。
 *
 * 用法：node tests/combo-trial.mjs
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

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-combo-trial-'));
const HOME = path.join(TMP, 'home');
const WB = path.join(TMP, 'wb');
process.env.WB_SWITCH_HOME = HOME;
process.env.WB_CONFIG_DIR = WB;
fs.mkdirSync(WB, { recursive: true });
fs.mkdirSync(path.join(HOME, 'gateway'), { recursive: true });
fs.mkdirSync(path.join(HOME, 'targets', 'workbuddy', 'profiles'), { recursive: true });
fs.writeFileSync(path.join(WB, 'models.json'), '[]\n');

const { startGatewayServer } = await import(path.join(HERE, '..', 'dist', 'gateway', 'server.js'));
const { readRoutes, writeRoutes } = await import(path.join(HERE, '..', 'dist', 'gateway', 'routes.js'));
const { pidFile } = await import(path.join(HERE, '..', 'dist', 'gateway', 'daemon.js'));
const { saveProfile } = await import(path.join(HERE, '..', 'dist', 'profiles.js'));
const { createCombo } = await import(path.join(HERE, '..', 'dist', 'combo.js'));
const svc = await import(path.join(HERE, '..', 'dist', 'gui', 'service.js'));

/** 假上游：状态码可切，200 时返回最小 chat 响应 */
let upstreamStatus = 200;
const seen = [];
function upstream() {
  return new Promise((res) => {
    const srv = http.createServer((rq, rs) => {
      const chunks = [];
      rq.on('data', (c) => chunks.push(c));
      rq.on('end', () => {
        seen.push({ path: rq.url, body: Buffer.concat(chunks).toString('utf8') });
        if (upstreamStatus !== 200) {
          rs.writeHead(upstreamStatus, { 'content-type': 'application/json' });
          rs.end(JSON.stringify({ error: { message: 'upstream says no' } }));
          return;
        }
        rs.writeHead(200, { 'content-type': 'application/json' });
        rs.end(
          JSON.stringify({
            id: 'x1',
            object: 'chat.completion',
            choices: [{ index: 0, message: { role: 'assistant', content: 'ok' } }],
            model: 'm1',
          }),
        );
      });
    });
    srv.listen(0, '127.0.0.1', () => res(srv));
  });
}

const up = await upstream();
let gw = null;
try {
  const upPort = up.address().port;

  // ── 0. 不存在的组合：必须抛错，不能静默给一个 ok:false ──
  {
    let missing = null;
    try {
      await svc.testCombo('mix-trial');
    } catch (e) {
      missing = e;
    }
    ok('不存在的组合 → 抛错（不静默返回 ok:false）', Boolean(missing), '竟然没抛错');
    ok(
      '抛错信息可读',
      Boolean(missing && /找不到|不存在|not found|no such/i.test(String(missing.message))),
      String(missing?.message),
    );
  }

  // 建源（profile）+ 组合：成员指向假上游
  saveProfile(WB, {
    name: 'trial-up',
    description: '试跑用源',
    origin: { type: 'manual', createdAt: new Date().toISOString() },
    models: [
      {
        id: 'm1',
        url: `http://127.0.0.1:${upPort}/v1/chat/completions`,
        apiKey: 'k1',
        vendor: 'openai',
      },
    ],
  });
  createCombo(WB, 'mix-trial', [{ alias: 'mix-trial-m1', sources: [{ profile: 'trial-up', model: 'm1' }] }], '试跑');

  // ── 1. 网关未运行 ──
  {
    const r = await svc.testCombo('mix-trial');
    ok('网关未运行 → needsGateway', r.needsGateway === true, JSON.stringify(r));
    ok('网关未运行 → 不假装成功', r.ok === false);
    ok('网关未运行 → 说明原因', /网关/.test(r.message), r.message);
  }

  // 起网关（同进程），并把 pid 文件写成自己 → getDaemonStatus 视为在跑。
  // 注意：上面那次 testCombo 已经把组合路由写进路由表了（否则网关拒绝启动）。
  gw = await startGatewayServer({ root: WB, port: 0, host: '127.0.0.1' });
  const gwPort = gw.address().port;
  writeRoutes(WB, { ...readRoutes(WB), port: gwPort });
  fs.writeFileSync(pidFile(WB), String(process.pid));

  // ── 2. 试跑成功：请求真的走了网关 → 假上游收到 chat 形状 ──
  {
    seen.length = 0;
    const r = await svc.testCombo('mix-trial');
    ok('试跑成功', r.ok === true, JSON.stringify(r));
    ok('试跑带回耗时', r.ms >= 0, String(r.ms));
    ok('上游收到了请求（确实走网关转发）', seen.length === 1, JSON.stringify(seen.map((s) => s.path)));
    let body = {};
    try {
      body = JSON.parse(seen[0]?.body ?? '{}');
    } catch {
      body = {};
    }
    ok('上游收到的是 chat 形状', Array.isArray(body.messages), JSON.stringify(body).slice(0, 200));
    ok('试跑请求体很小（max_tokens=1）', body.max_tokens === 1, String(body.max_tokens));
  }

  // ── 3. 试跑失败：401 不重试，逐后端原因要带回来 ──
  {
    upstreamStatus = 401;
    seen.length = 0;
    const r = await svc.testCombo('mix-trial');
    ok('上游 401 → 试跑判失败', r.ok === false, JSON.stringify(r));
    ok('失败带回 HTTP 状态', r.status === 401 || r.status === 502 || r.status === 503, String(r.status));
    // 单后端鉴权失败时网关透传上游原文（不包装 attempts），能看出是鉴权问题就够了
    ok('失败带回可读原因', r.message.length > 0, r.message);
    ok('401 能看出是鉴权问题（原文透传）', /upstream says no|401|鉴权/i.test(r.message), r.message);
    ok('attempts 是数组（没有也不能是 undefined）', Array.isArray(r.attempts), String(typeof r.attempts));
    ok('401 只打一发（不快重试）', seen.length === 1, `实际 ${seen.length} 发`);
    upstreamStatus = 200;
  }

  // ── 4. 调度策略：默认 priority，可切 round-robin，非法值拒绝 ──
  {
    const s0 = svc.getSchedulingGui();
    ok('默认调度为 priority', s0.scheduling === 'priority', s0.scheduling);
    ok('返回网关端口', s0.port === gwPort, `${s0.port} vs ${gwPort}`);

    svc.setSchedulingGui('round-robin');
    ok('切换后落盘为 round-robin', readRoutes(WB).scheduling === 'round-robin');
    ok('读回一致', svc.getSchedulingGui().scheduling === 'round-robin');

    svc.setSchedulingGui('priority');
    ok('可以切回 priority', readRoutes(WB).scheduling === 'priority');

    let threw = false;
    try {
      svc.setSchedulingGui('weighted');
    } catch {
      threw = true;
    }
    ok('非法策略被拒绝', threw);
    ok('拒绝后文件未被写坏', readRoutes(WB).scheduling === 'priority');
  }

  // ── 5. 试跑不改成员、不写 models.json（只读动作）──
  {
    const before = fs.readFileSync(path.join(WB, 'models.json'), 'utf8');
    await svc.testCombo('mix-trial');
    const after = fs.readFileSync(path.join(WB, 'models.json'), 'utf8');
    ok('试跑不碰 models.json', before === after);
  }
} finally {
  if (gw) await new Promise((r) => gw.close(r));
  if (up) await new Promise((r) => up.close(r));
  try {
    fs.rmSync(pidFile(WB), { force: true });
  } catch {
    /* ignore */
  }
  fs.rmSync(TMP, { recursive: true, force: true });
}

if (fails.length) {
  console.error(`\ncombo-trial: ${pass} 项通过, ${fails.length} 项失败`);
  for (const f of fails) console.error(`  ✗ ${f}`);
  process.exit(1);
}
console.log(`combo-trial: ${pass} 项通过`);
