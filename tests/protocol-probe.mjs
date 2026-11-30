/**
 * 协议探测 / 上游模型清单 / 批量写盘 的测试。
 *
 * 这三块解决的是同一类问题：**声明是人工标的，人一定会标错或没得标**。
 *   1. 探测：不用猜，直接问上游「你会说什么」；
 *   2. 拉清单：新源还没被任何客户端引用时，也能先把协议标好；
 *   3. 批量写盘：一次「保存」= 一次落盘，不留半新半旧的中间态。
 *
 * 用法：node tests/protocol-probe.mjs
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

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-probe-'));
const HOME = path.join(TMP, 'home');
const WB = path.join(TMP, 'wb');
process.env.WB_SWITCH_HOME = HOME;
process.env.WB_CONFIG_DIR = WB;
fs.mkdirSync(WB, { recursive: true });
fs.mkdirSync(path.join(HOME, 'targets', 'workbuddy', 'profiles'), { recursive: true });
fs.writeFileSync(path.join(WB, 'models.json'), '[]\n');

const svc = await import(path.join(HERE, '..', 'dist', 'gui', 'service.js'));
const store = await import(path.join(HERE, '..', 'dist', 'sources', 'store.js'));
const ml = await import(path.join(HERE, '..', 'dist', 'sources', 'model-list.js'));

function upstream(handler) {
  return new Promise((resolve) => {
    const s = http.createServer(handler);
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
}
function readBody(rq, cb) {
  const chunks = [];
  rq.on('data', (c) => chunks.push(c));
  rq.on('end', () => cb(Buffer.concat(chunks).toString('utf8')));
}

let up;
let upBad;
try {
  // 三协议端点：chat 有、anthropic 有、responses 没有（404）
  up = await upstream((rq, rs) => {
    if (rq.method === 'GET' && (rq.url || '').endsWith('/models')) {
      rs.writeHead(200, { 'content-type': 'application/json' });
      rs.end(JSON.stringify({ object: 'list', data: [{ id: 'm-a' }, { id: 'm-b' }, { id: 'm-a' }] }));
      return;
    }
    readBody(rq, () => {
      if ((rq.url || '').includes('/chat/completions')) {
        rs.writeHead(200, { 'content-type': 'application/json' });
        rs.end(
          JSON.stringify({
            id: 'c1',
            object: 'chat.completion',
            choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          }),
        );
        return;
      }
      if ((rq.url || '').includes('/messages')) {
        rs.writeHead(200, { 'content-type': 'application/json' });
        rs.end(
          JSON.stringify({
            id: 'msg_1',
            type: 'message',
            role: 'assistant',
            content: [{ type: 'text', text: 'ok' }],
          }),
        );
        return;
      }
      rs.writeHead(404, { 'content-type': 'application/json' });
      rs.end(JSON.stringify({ error: { message: 'not found' } }));
    });
  });

  upBad = await upstream((rq, rs) => {
    rs.writeHead(401, { 'content-type': 'application/json' });
    rs.end(JSON.stringify({ error: { message: 'invalid api key' } }));
  });

  const port = up.address().port;
  const badPort = upBad.address().port;

  // ── 1. 拉取上游模型清单 ──
  const src = store.upsertSource({ baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'k', label: 'probe-src' });
  {
    const r = await svc.fetchSourceModelsGui(src.id);
    ok('拉取返回去重后的模型数', r.fetched === 2, `实际 ${r.fetched}`);
    // normalizeSource 是字段白名单：漏了 models 就会「写盘成功、读回为空」
    const saved = store.findSource(src.id);
    ok('清单真的落盘（没被白名单吞掉）', Array.isArray(saved.models) && saved.models.length === 2, JSON.stringify(saved.models));
    ok('记录了拉取时间', Boolean(saved.modelsFetchedAt));
    ok('未绑定的模型进入 listed', (r.listed || []).length === 2, JSON.stringify(r.listed));
    ok('已绑定列表仍为空', (r.models || []).length === 0);
  }

  // ── 2. 批量写盘：一次保存 = 一次落盘 ──
  {
    const after = svc.setModelProtocolsBatchGui(src.id, [
      { model: 'm-a', protocols: ['chat'] },
      { model: 'm-b', protocols: ['responses', 'chat'] },
    ]);
    const a = (after.listed || []).find((x) => x.modelId === 'm-a');
    const b = (after.listed || []).find((x) => x.modelId === 'm-b');
    ok('批量写入第一条', JSON.stringify(a?.declared) === '["chat"]', JSON.stringify(a));
    ok('批量写入第二条（保留顺序）', JSON.stringify(b?.declared) === '["responses","chat"]', JSON.stringify(b));

    const saved = store.findSource(src.id);
    ok(
      '两条声明在同一次写盘后都可见',
      JSON.stringify(saved.modelProtocols?.['m-a']) === '["chat"]' && JSON.stringify(saved.modelProtocols?.['m-b']) === '["responses","chat"]',
      JSON.stringify(saved.modelProtocols),
    );

    // 清空其中一条：字段应整条消失，而不是留下空数组
    svc.setModelProtocolsBatchGui(src.id, [{ model: 'm-a', protocols: [] }]);
    const saved2 = store.findSource(src.id);
    ok('批量清空后该键消失', !('m-a' in (saved2.modelProtocols || {})), JSON.stringify(saved2.modelProtocols));
    ok('另一条不受影响', JSON.stringify(saved2.modelProtocols?.['m-b']) === '["responses","chat"]');
  }

  // ── 3. 探测：直接问上游会说什么协议 ──
  {
    const rep = await svc.probeSourceProtocolsGui(src.id, 'm-a');
    ok('探测到 chat 支持', rep.supported.includes('chat'), JSON.stringify(rep.results));
    ok('探测到 anthropic 支持', rep.supported.includes('anthropic'), JSON.stringify(rep.results));
    const resp = (rep.results || []).find((x) => x.protocol === 'responses');
    ok('不存在的端点判为 absent（不是「不支持」）', resp?.verdict === 'absent', JSON.stringify(resp));
    ok('结论写成一句人话', /确认支持/.test(rep.hint), rep.hint);
    ok('每个协议都带耗时', (rep.results || []).every((x) => typeof x.ms === 'number'));
    // 探测只读：不能把结果偷偷写进声明
    const saved = store.findSource(src.id);
    ok('探测没有改动已有声明', JSON.stringify(saved.modelProtocols?.['m-b']) === '["responses","chat"]');
  }

  // ── 4. 拉取失败要说清原因（401 不能只说「失败」） ──
  {
    const bad = store.upsertSource({ baseUrl: `http://127.0.0.1:${badPort}/v1`, apiKey: 'k', label: 'bad-key' });
    let msg = '';
    try {
      await svc.fetchSourceModelsGui(bad.id);
    } catch (err) {
      msg = String(err?.message || err);
    }
    ok('401 报错含状态码', /401/.test(msg), msg);
    ok('401 报错提示是 Key 问题', /Key/.test(msg), msg);
  }

  // ── 5. 上游回了 200 但没有模型：把原文带回来，便于判断格式 ──
  {
    const weird = await upstream((rq, rs) => {
      rs.writeHead(200, { 'content-type': 'application/json' });
      rs.end(JSON.stringify({ hello: 'world' }));
    });
    try {
      const r = await ml.fetchUpstreamModels({ baseUrl: `http://127.0.0.1:${weird.address().port}/v1`, apiKey: 'k' });
      ok('解析不出模型时返回空清单而不是抛错', r.models.length === 0);
      ok('带回原始响应片段', /hello/.test(r.note || ''), r.note);
    } finally {
      weird.close();
    }
  }

  // ── 6. 只认 2xx：别的状态码一律不下「支持」结论 ──
  {
    const flaky = await upstream((rq, rs) => {
      rs.writeHead(500, { 'content-type': 'application/json' });
      rs.end(JSON.stringify({ error: { message: 'boom' } }));
    });
    try {
      const r = await ml.fetchUpstreamModels({ baseUrl: `http://127.0.0.1:${flaky.address().port}/v1`, apiKey: 'k' }).catch((e) => e);
      ok('5xx 抛错且带状态码', r instanceof Error && /500/.test(r.message), String(r));
    } finally {
      flaky.close();
    }
  }
} finally {
  up?.close();
  upBad?.close();
  fs.rmSync(TMP, { recursive: true, force: true });
}

if (fails.length) {
  console.error(fails.map((f) => `✗ ${f}`).join('\n'));
  process.exitCode = 1;
}
console.log(`protocol-probe: ${pass} 项通过${process.exitCode ? '（有失败）' : ''}`);
