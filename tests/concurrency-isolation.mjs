/**
 * 并发与隔离测试。
 *
 * 覆盖两类真实存在的故障模式（都不是理论风险，是实测发现后修的老 bug）：
 *
 *   A. **多进程 lost update**：源库的「读 → 改 → 写」没有跨进程互斥。
 *      GUI 开着 + 终端跑 CLI 就会丢数据，且双方退出码都是 0。
 *      实测修复前：5 进程并发 sources add → 只存下 2 个源。
 *
 *   B. **原子写临时文件名冲突**：临时名用 pid+毫秒，同毫秒内两次写撞名，
 *      后写者覆盖前写者的临时文件，rename 时带走对方内容。
 *
 *   C. **网关请求隔离**：并发请求不得互相污染响应（模型/内容串台）。
 *
 * 用法：node tests/concurrency-isolation.mjs
 */

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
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

function makeEnv() {
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-conc-'));
  const env = {
    ...process.env,
    WB_SWITCH_HOME: path.join(TMP, 'home'),
    WB_CONFIG_DIR: path.join(TMP, 'wb'),
  };
  fs.mkdirSync(env.WB_CONFIG_DIR, { recursive: true });
  fs.writeFileSync(path.join(env.WB_CONFIG_DIR, 'models.json'), '[]\n');
  /**
   * 关键：**同一个进程**里跑的模块（store/routes/server）读的是 process.env，
   * 不是我们构造的 env 对象。只把 env 传给子进程，本进程仍会落到
   * 真实的 ~/.wb-switch —— 测试就会污染用户数据（日志、路由表）。
   * 所以这里必须同时设置到当前进程。
   */
  process.env.WB_SWITCH_HOME = env.WB_SWITCH_HOME;
  process.env.WB_CONFIG_DIR = env.WB_CONFIG_DIR;
  return { TMP, env };
}

// ── A. 多进程并发写源库 ──
{
  const { TMP, env } = makeEnv();
  const N = 5;
  const jobs = [];
  for (let i = 0; i < N; i++) {
    jobs.push(
      new Promise((resolve) => {
        const p = spawn(
          'node',
          [
            path.join(HERE, '..', 'dist', 'cli.js'),
            'sources', 'add',
            '--url', `https://proc${i}.example.com/v1`,
            '--key', `KEY${i}`,
            '--label', `proc${i}`,
            '--no-sniff',
          ],
          { env },
        );
        let err = '';
        p.stderr.on('data', (d) => (err += d));
        p.on('close', (code) => resolve({ i, code, err }));
      }),
    );
  }
  const results = await Promise.all(jobs);

  ok('并发进程全部正常退出', results.every((r) => r.code === 0), JSON.stringify(results.filter((r) => r.code !== 0)));

  const srcFile = path.join(env.WB_SWITCH_HOME, 'sources', 'sources.json');
  let parsed = null;
  try {
    parsed = JSON.parse(fs.readFileSync(srcFile, 'utf8'));
  } catch (e) {
    ok('源库文件未损坏', false, String(e.message));
  }
  ok('源库文件合法 JSON', parsed !== null);

  // 核心断言：并发新建不得丢数据
  const count = parsed?.sources?.length ?? 0;
  ok(`${N} 个并发源全部保留（无 lost update）`, count === N, `实际存下 ${count} / ${N}`);

  // 每个源的凭据也要在
  const credFile = path.join(env.WB_SWITCH_HOME, 'sources', 'credentials.json');
  let creds = null;
  try {
    creds = JSON.parse(fs.readFileSync(credFile, 'utf8'));
  } catch {
    /* 可能不存在 */
  }
  ok('凭据库未被覆盖丢失', Boolean(creds && Object.keys(creds.keys ?? {}).length >= 1), JSON.stringify(creds));

  // 不留临时文件/锁文件
  const dir = path.join(env.WB_SWITCH_HOME, 'sources');
  const leftovers = fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.endsWith('.tmp') || n.endsWith('.lock')) : [];
  ok('无残留 tmp / lock 文件', leftovers.length === 0, JSON.stringify(leftovers));

  fs.rmSync(TMP, { recursive: true, force: true });
}

// ── B. 原子写：高频连续写不损坏 ──
{
  const { TMP } = makeEnv();
  const { writeFileAtomic } = await import(path.join(HERE, '..', 'dist', 'fsutil.js'));
  const file = path.join(TMP, 'x.json');
  for (let i = 0; i < 100; i++) writeFileAtomic(file, JSON.stringify({ seq: i, pad: 'y'.repeat(2000) }));

  const final = JSON.parse(fs.readFileSync(file, 'utf8'));
  ok('连续 100 次原子写，最终内容完整', final.seq === 99 && final.pad.length === 2000, JSON.stringify({ seq: final.seq, len: final.pad?.length }));
  const left = fs.readdirSync(TMP).filter((n) => n.endsWith('.tmp'));
  ok('原子写不留临时文件', left.length === 0, JSON.stringify(left));

  fs.rmSync(TMP, { recursive: true, force: true });
}

// ── C. 网关并发请求隔离 ──
{
  const { TMP, env } = makeEnv();
  fs.mkdirSync(path.join(env.WB_SWITCH_HOME, 'gateway'), { recursive: true });

  const store = await import(path.join(HERE, '..', 'dist', 'sources', 'store.js'));
  const { writeRoutes } = await import(path.join(HERE, '..', 'dist', 'gateway', 'routes.js'));
  const { startGatewayServer } = await import(path.join(HERE, '..', 'dist', 'gateway', 'server.js'));

  const names = ['alpha', 'beta', 'gamma'];
  const servers = [];
  const ports = {};
  for (const name of names) {
    const srv = await new Promise((res) => {
      const s = http.createServer((rq, rs) => {
        const chunks = [];
        rq.on('data', (c) => chunks.push(c));
        rq.on('end', () => {
          const b = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          // 随机延迟，制造并发交错
          setTimeout(() => {
            rs.writeHead(200, { 'content-type': 'application/json' });
            rs.end(
              JSON.stringify({
                id: `chatcmpl-${name}`,
                object: 'chat.completion',
                model: b.model,
                choices: [
                  { index: 0, message: { role: 'assistant', content: `answer-from-${name}` }, finish_reason: 'stop' },
                ],
              }),
            );
          }, 5 + Math.random() * 30);
        });
      });
      s.listen(0, '127.0.0.1', () => res(s));
    });
    servers.push(srv);
    ports[name] = srv.address().port;
  }

  const srcIds = {};
  for (const name of names) {
    const s = store.upsertSource({ baseUrl: `http://127.0.0.1:${ports[name]}/v1`, apiKey: `KEY_${name}`, label: name });
    srcIds[name] = s.id;
  }
  writeRoutes(env.WB_CONFIG_DIR, {
    port: 0,
    routes: names.map((n) => ({
      alias: `model-${n}`,
      backends: [{ sourceId: srcIds[n], profile: n, model: `model-${n}` }],
    })),
  });

  const gw = await startGatewayServer({ root: env.WB_CONFIG_DIR, port: 0, host: '127.0.0.1' });
  const gport = gw.address().port;

  const ask = (name) =>
    new Promise((resolve) => {
      const payload = Buffer.from(JSON.stringify({ model: `model-${name}`, messages: [{ role: 'user', content: 'hi' }] }));
      const r = http.request(
        {
          hostname: '127.0.0.1',
          port: gport,
          path: '/v1/chat/completions',
          method: 'POST',
          headers: { 'content-type': 'application/json', 'content-length': payload.length },
        },
        (res) => {
          const cs = [];
          res.on('data', (c) => cs.push(c));
          res.on('end', () => resolve({ name, body: Buffer.concat(cs).toString('utf8') }));
        },
      );
      r.on('error', () => resolve({ name, body: '' }));
      r.write(payload);
      r.end();
    });

  const jobs = [];
  for (let i = 0; i < 24; i++) jobs.push(names[i % names.length]);
  const results = await Promise.all(jobs.map((n) => ask(n)));

  const wrong = results.filter((r) => !r.body.includes(`answer-from-${r.name}`));
  ok('24 个并发请求零串台', wrong.length === 0, JSON.stringify(wrong.map((w) => ({ want: w.name, got: w.body.slice(0, 80) }))));

  gw.close();
  servers.forEach((s) => s.close());
  fs.rmSync(TMP, { recursive: true, force: true });
}

if (fails.length) {
  console.error(fails.map((f) => `✗ ${f}`).join('\n'));
  process.exitCode = 1;
}
console.log(`concurrency-isolation: ${pass} 项通过${process.exitCode ? '（有失败）' : ''}`);
