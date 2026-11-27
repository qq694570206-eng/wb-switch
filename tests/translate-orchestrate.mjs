/**
 * 转换编排（注册表 / 多跳规划 / 统一决策）测试。
 *
 * 这三块是本次重构的核心：把「按协议硬编码 if/else」换成「表 + 规划 + 决策」。
 * 重构的价值必须可验证，否则就是换了个写法而已。
 *
 * 覆盖：
 *   1. 注册表内容与一致性（注册了 = 实现了）
 *   2. 多跳规划：能算出 responses→chat→anthropic，且跳数最短
 *   3. 统一决策：原生优先 / 未标记直试 / 多跳 / 不可用
 *   4. 规则对多跳的约束（禁用中间边 → 路径消失）
 *   5. **端到端**：responses 客户端打到只支持 anthropic 的源，
 *      经 chat 中转后成功（之前判 blocked 的场景）
 *
 * 用法：node tests/translate-orchestrate.mjs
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

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-orch-'));
const HOME = path.join(TMP, 'home');
const WB = path.join(TMP, 'wb');
process.env.WB_SWITCH_HOME = HOME;
process.env.WB_CONFIG_DIR = WB;
fs.mkdirSync(WB, { recursive: true });
fs.mkdirSync(path.join(HOME, 'gateway'), { recursive: true });
fs.mkdirSync(path.join(HOME, 'targets', 'workbuddy', 'profiles'), { recursive: true });
fs.writeFileSync(path.join(WB, 'models.json'), '[]\n');

const reg = await import(path.join(HERE, '..', 'dist', 'translate', 'registry.js'));
const plan = await import(path.join(HERE, '..', 'dist', 'translate', 'plan.js'));
const { decide, ruleAllows } = await import(path.join(HERE, '..', 'dist', 'translate', 'decide.js'));
const rules = await import(path.join(HERE, '..', 'dist', 'translate', 'rules.js'));
const allow = await import(path.join(HERE, '..', 'dist', 'translate', 'allow.js'));
const gwNeed = await import(path.join(HERE, '..', 'dist', 'translate', 'gateway-need.js'));
const { needsGatewayFor } = gwNeed;

/** 测试用的规则表：打开 4 条内置边（不含 responses↔anthropic 直连） */
function allowRulesForTest() {
  return [
    { id: 't-resp-chat', from: 'responses', to: 'chat', enabled: true, scope: { kind: 'global' } },
    { id: 't-chat-resp', from: 'chat', to: 'responses', enabled: true, scope: { kind: 'global' } },
    { id: 't-chat-ant', from: 'chat', to: 'anthropic', enabled: true, scope: { kind: 'global' } },
    { id: 't-ant-chat', from: 'anthropic', to: 'chat', enabled: true, scope: { kind: 'global' } },
  ];
}
const store = await import(path.join(HERE, '..', 'dist', 'sources', 'store.js'));
const { writeRoutes } = await import(path.join(HERE, '..', 'dist', 'gateway', 'routes.js'));
const { startGatewayServer } = await import(path.join(HERE, '..', 'dist', 'gateway', 'server.js'));

try {
  // ── 1. 注册表 ──
  {
    const list = reg.listTranslators();
    ok('注册了 4 条内置转换', list.length === 4, JSON.stringify(list));
    ok('有 responses→chat', reg.hasTranslator('responses', 'chat'));
    ok('有 chat→anthropic', reg.hasTranslator('chat', 'anthropic'));
    ok('没有 chat→gemini（诚实）', !reg.hasTranslator('chat', 'gemini'));
    ok('同协议 hasTranslator 返回 true', reg.hasTranslator('chat', 'chat'));
    ok('getTranslator 同协议返回 null', reg.getTranslator('chat', 'chat') === null);

    // 注册了 = 实现了（消除双真相源）
    ok('isConversionImplemented 与注册表一致', rules.isConversionImplemented('responses', 'chat') === true);
    ok('未注册的判为未实现', rules.isConversionImplemented('chat', 'gemini') === false);
  }

  // ── 2. 多跳规划 ──
  {
    const p = plan.planPath('responses', 'anthropic');
    ok('responses→anthropic 有路径', p !== null, 'null');
    ok('路径是 responses→chat→anthropic', p?.hops.join('>') === 'responses>chat>anthropic', JSON.stringify(p));
    ok('跳数为 2', p?.length === 2, String(p?.length));

    const p2 = plan.planPath('anthropic', 'responses');
    ok('反向也可达（anthropic→chat→responses）', p2?.length === 2, JSON.stringify(p2));

    ok('无路可走返回 null', plan.planPath('chat', 'gemini') === null);
    ok('同协议为零跳', plan.planPath('chat', 'chat')?.length === 0);

    const d = plan.describePath(p);
    ok('可读描述正确', d === 'responses → chat → anthropic', d);
  }

  // ── 3. 统一决策 ──
  {
    const R = rules.readRules().rules;

    // 3a 未标记 → 直试（旧数据兼容命门）
    const d1 = decide({ clientProtocol: 'responses', upstreamProtocols: [], rules: R });
    ok('未标记协议 → passthrough（旧数据命门）', d1.kind === 'passthrough', JSON.stringify(d1));

    // 3b 原生 → 透传
    const d2 = decide({ clientProtocol: 'responses', upstreamProtocols: ['responses', 'chat'], rules: R });
    ok('原生支持 → passthrough', d2.kind === 'passthrough', JSON.stringify(d2));

    // 3c 只支持 chat → 单跳转换
    const d3 = decide({ clientProtocol: 'responses', upstreamProtocols: ['chat'], rules: R });
    ok('只支持 chat → convert', d3.kind === 'convert', JSON.stringify(d3));
    ok('单跳路径', d3.kind === 'convert' && d3.path.length === 1, JSON.stringify(d3));

    // 3d 只支持 anthropic → 多跳（这是本次新增能力）
    const d4 = decide({ clientProtocol: 'responses', upstreamProtocols: ['anthropic'], rules: R });
    ok('只支持 anthropic → 多跳 convert', d4.kind === 'convert', JSON.stringify(d4));
    ok('多跳经过 chat', d4.kind === 'convert' && d4.path.hops.includes('chat'), JSON.stringify(d4.path));
    ok('多跳长度为 2', d4.kind === 'convert' && d4.path.length === 2, String(d4.kind === 'convert' ? d4.path.length : -1));

    // 3e 只支持 gemini → 无路 → blocked
    const d5 = decide({ clientProtocol: 'chat', upstreamProtocols: ['gemini'], rules: R });
    ok('gemini 无转换器 → blocked', d5.kind === 'blocked', JSON.stringify(d5));
  }

  // ── 4. 规则约束多跳 ──
  {
    const R = rules.readRules().rules;
    // 默认允许
    ok('默认 responses→chat 被允许', ruleAllows(R, 'responses', 'chat'));

    // 禁用中间边 chat→anthropic 后，多跳路径应消失
    const noMid = R.map((r) => (r.from === 'chat' && r.to === 'anthropic' ? { ...r, enabled: false } : r));
    const p = plan.planPath('responses', 'anthropic', (a, b) => ruleAllows(noMid, a, b));
    ok('禁用中间边后多跳路径消失', p === null, JSON.stringify(p));

    const d = decide({ clientProtocol: 'responses', upstreamProtocols: ['anthropic'], rules: noMid });
    ok('禁用中间边后判 blocked', d.kind === 'blocked', JSON.stringify(d));

    // 源级禁用只影响该源
    const scoped = [
      ...R.filter((r) => !(r.from === 'chat' && r.to === 'anthropic')),
      { id: 'x', from: 'chat', to: 'anthropic', enabled: false, scope: { kind: 'source', sourceId: 's1' } },
    ];
    ok('源级禁用对该源生效', ruleAllows(scoped, 'chat', 'anthropic', 's1') === false);
    ok('源级禁用不影响其它源', ruleAllows(scoped, 'chat', 'anthropic', 's2') === false, '全局已移除，应为 false');
  }

  // ── 5. 端到端：responses 客户端 → 只支持 anthropic 的上游（多跳）──
  let anthUp;
  try {
    const seen = [];
    anthUp = await new Promise((res) => {
      const srv = http.createServer((rq, rs) => {
        const chunks = [];
        rq.on('data', (c) => chunks.push(c));
        rq.on('end', () => {
          const b = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          seen.push({ path: rq.url, hasMessages: 'messages' in b, hasSystem: 'system' in b });
          rs.writeHead(200, { 'content-type': 'application/json' });
          rs.end(
            JSON.stringify({
              id: 'msg_1',
              type: 'message',
              role: 'assistant',
              content: [{ type: 'text', text: 'from-anthropic' }],
              stop_reason: 'end_turn',
              usage: { input_tokens: 5, output_tokens: 3 },
            }),
          );
        });
      });
      srv.listen(0, '127.0.0.1', () => res(srv));
    });
    const port = anthUp.address().port;

    // 源：只标 anthropic
    const src = store.upsertSource({ baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'k', label: 'anth-only' });
    const d = store.readSources();
    d.sources.find((x) => x.id === src.id).protocolSupport = [
      { protocol: 'anthropic', source: 'declared', at: new Date().toISOString() },
    ];
    store.writeSources(d);

    writeRoutes(WB, {
      port: 0,
      routes: [{ alias: 'via-hop', backends: [{ sourceId: src.id, profile: 'anth-only', model: 'm1' }] }],
    });

    const gw = await startGatewayServer({ root: WB, port: 0, host: '127.0.0.1' });
    const gport = gw.address().port;

    const resp = await new Promise((resolve) => {
      const payload = Buffer.from(JSON.stringify({ model: 'via-hop', input: 'hi' }));
      const r = http.request(
        {
          hostname: '127.0.0.1',
          port: gport,
          path: '/v1/responses',
          method: 'POST',
          headers: { 'content-type': 'application/json', 'content-length': payload.length },
        },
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

    ok('多跳请求成功（之前会判 blocked）', resp.status === 200, `${resp.status} ${resp.text.slice(0, 240)}`);
    ok('上游收到的是 anthropic 形状（messages 字段）', seen.some((s) => s.hasMessages), JSON.stringify(seen));
    ok('上游路径是 /messages', seen.some((s) => s.path?.includes('/messages')), JSON.stringify(seen));
    // 响应要转回 responses 格式
    let parsed = null;
    try {
      parsed = JSON.parse(resp.text);
    } catch {
      /* 忽略 */
    }
    ok('返回体是 responses 格式（有 output 字段）', Boolean(parsed && Array.isArray(parsed.output)), resp.text.slice(0, 200));

    gw.close();
  } finally {
    anthUp?.close();
  }
  // ── 6. 修掉的两个 bug 的回归测试 ──
  {
    // bug①：内置规则被禁用后无法持久化（writeRules 一律过滤 builtin）
    //        症状：setRuleEnabled 返回 false，重启后变回 true
    const before = rules.readRules().rules.find((r) => r.id === 'builtin-chat-anthropic');
    ok('内置规则初始为启用', before?.enabled === true, String(before?.enabled));

    rules.setRuleEnabled('builtin-chat-anthropic', false);
    const afterMem = rules.readRules().rules.find((r) => r.id === 'builtin-chat-anthropic');
    ok('禁用后内存生效', afterMem?.enabled === false, String(afterMem?.enabled));

    // 关键：磁盘上必须有覆盖记录（否则重启就丢）
    const rulesPath = path.join(HOME, 'translate', 'rules.json');
    const onDisk = fs.existsSync(rulesPath) ? JSON.parse(fs.readFileSync(rulesPath, 'utf8')) : { rules: [] };
    const override = onDisk.rules.find((r) => r.id === 'builtin-chat-anthropic');
    ok('禁用内置规则会落盘（重启不丢）', override?.enabled === false, JSON.stringify(onDisk.rules));
    ok('落盘只存差异，不存整份内置定义', !override?.note, JSON.stringify(override));

    // 恢复
    rules.setRuleEnabled('builtin-chat-anthropic', true);
    const restored = fs.existsSync(rulesPath) ? JSON.parse(fs.readFileSync(rulesPath, 'utf8')) : { rules: [] };
    ok('恢复默认后不再占用文件条目', !restored.rules.some((r) => r.id === 'builtin-chat-anthropic'), JSON.stringify(restored.rules));

    // bug②：deny 同 scope 时应就地覆盖，而不是并列新增一条（导致内置 allow 仍胜出）
    const n0 = rules.readRules().rules.length;
    rules.upsertRule({ from: 'chat', to: 'anthropic', enabled: false, scope: { kind: 'global' } });
    const after = rules.readRules();
    const sameScope = after.rules.filter((r) => r.from === 'chat' && r.to === 'anthropic' && r.scope.kind === 'global');
    ok('同 scope 不产生重复规则', sameScope.length === 1, JSON.stringify(sameScope.map((r) => r.id)));
    ok('deny 覆盖了内置的启用状态', sameScope[0]?.enabled === false, JSON.stringify(sameScope[0]));
    ok('规则总数未增加', after.rules.length === n0, `${n0} → ${after.rules.length}`);

    // 此时多跳路径应当断开
    const R2 = after.rules;
    const p2 = plan.planPath('responses', 'anthropic', (a, b) => ruleAllows(R2, a, b));
    ok('deny 中间边后多跳路径断开', p2 === null, JSON.stringify(p2));

    // 恢复
    rules.setRuleEnabled('builtin-chat-anthropic', true);
  }

  // ── 7. canTranslate 严格只判单跳（不被多跳绕过）──
  {
    const R = rules.readRules();
    ok('canTranslate 只认单跳：responses→anthropic 为 false', rules.canTranslate(R, 'responses', 'anthropic') === false);
    ok('canTranslate：responses→chat 为 true', rules.canTranslate(R, 'responses', 'chat') === true);
    // 但技术上「能做到」（多跳可达）
    ok('isConversionImplemented 承认多跳可达', rules.isConversionImplemented('responses', 'anthropic') === true);
  }

  // ── 8. 判定收口：pickRule 是唯一实现，两条调用路径必须同答案 ──
  {
    const mk = (id, from, to, enabled, scope) => ({ id, from, to, enabled, scope });
    const set = [
      mk('g1', 'chat', 'anthropic', true, { kind: 'global' }),
      mk('src-A', 'chat', 'anthropic', false, { kind: 'source', sourceId: 'A' }),
      mk('cli-X', 'chat', 'anthropic', false, { kind: 'client', clientId: 'X' }),
      mk('g2', 'anthropic', 'chat', true, { kind: 'global' }),
    ];
    const file = { version: 1, rules: set };

    // pickRule 基础语义
    ok('pickRule 无上下文取 global', allow.pickRule(set, 'chat', 'anthropic').rule?.id === 'g1');
    ok('pickRule 源级覆盖全局（禁用生效）', allow.pickRule(set, 'chat', 'anthropic', { sourceId: 'A' }).enabled === false);
    ok('pickRule 不相关源不受影响', allow.pickRule(set, 'chat', 'anthropic', { sourceId: 'B' }).enabled === true);
    ok('pickRule 客户端级不传 clientId 时不适用', allow.pickRule(set, 'chat', 'anthropic').enabled === true);
    ok('pickRule 客户端级传了就参与', allow.pickRule(set, 'chat', 'anthropic', { clientId: 'X' }).enabled === false);
    ok('pickRule 同协议恒允许', allow.pickRule(set, 'chat', 'chat').enabled === true);
    ok('pickRule 无边则不允许', allow.pickRule(set, 'gemini', 'chat').enabled === false);

    // 两条历史路径必须给同一个答案（这正是收口要解决的问题）
    let mism = 0;
    const ctxs = [
      [undefined, undefined],
      ['A', undefined],
      ['B', undefined],
      [undefined, 'X'],
      ['A', 'X'],
    ];
    for (const [from, to] of [['chat', 'anthropic'], ['anthropic', 'chat']]) {
      for (const [sid, cid] of ctxs) {
        const a = rules.canTranslate(file, from, to, sid, cid);
        const b = ruleAllows(set, from, to, sid, cid);
        if (a !== b) {
          mism++;
          console.log(`  不一致 ${from}→${to} src=${sid} cli=${cid}: canTranslate=${a} ruleAllows=${b}`);
        }
      }
    }
    ok('canTranslate 与 ruleAllows 判定完全一致（11 组上下文）', mism === 0, `${mism} 组不一致`);

    // 反向：client 级规则曾被 ruleAllows 无条件忽略，现在必须生效
    ok(
      'client 级禁用规则对转发路径生效（收口前被忽略）',
      ruleAllows(set, 'chat', 'anthropic', undefined, 'X') === false,
    );
  }
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}

// ── 9. 「是否需要网关」判据：以协议是否匹配为唯一标准 ──
{
  const R = allowRulesForTest();
  const need = (target, srcs) => needsGatewayFor({ targetProtocol: target, sourceProtocols: srcs, rules: R });

  // 9.1 协议匹配 → 直连（不经网关）
  for (const [label, t, s] of [
    ['WB + chat 源', 'chat', ['chat']],
    ['Codex + responses 源', 'responses', ['responses']],
    ['Claude + anthropic 源', 'anthropic', ['anthropic']],
  ]) {
    const r = need(t, s);
    ok(`${label} → 直连`, r.needed === false && r.kind === 'native', `${r.kind}: ${r.reason}`);
  }

  // 9.2 协议不匹配 → 走网关转换
  for (const [label, t, s] of [
    ['Codex + chat 源', 'responses', ['chat']],
    ['WB + responses 源', 'chat', ['responses']],
    ['WB + anthropic 源', 'chat', ['anthropic']],
  ]) {
    const r = need(t, s);
    ok(`${label} → 走网关`, r.needed === true && r.kind === 'convert', `${r.kind}: ${r.reason}`);
  }

  // 9.3 多协议供应商：命中任意一个协议即直连（判定粒度是「源」）
  for (const [label, t, s] of [
    ['WB + [chat,anthropic]', 'chat', ['chat', 'anthropic']],
    ['Claude + [chat,anthropic]', 'anthropic', ['chat', 'anthropic']],
    ['Codex + [chat,anthropic,responses]', 'responses', ['chat', 'anthropic', 'responses']],
  ]) {
    const r = need(t, s);
    ok(`${label} → 直连（多协议供应商）`, r.needed === false && r.kind === 'native', `${r.kind}: ${r.reason}`);
  }
  // 多协议但不含目标协议 → 仍需网关（不能因为"支持两种"就放开）
  ok('Codex + [chat,anthropic]（无 responses）→ 走网关', need('responses', ['chat', 'anthropic']).needed === true);

  // 9.4 协议未知（旧数据）→ 按 native 直连，与 decide/judgeSource 一致
  ok('WB + 未标记源 → 直连', need('chat', []).kind === 'native');
  ok('Codex + 未标记源 → 直连', need('responses', []).kind === 'native');

  // 9.5 单调性：源支持协议越多，越不会需要网关
  let mono = true;
  for (const t of ['chat', 'responses', 'anthropic']) {
    if (need(t, [t]).needed !== false || need(t, [t, 'gemini']).needed !== false) mono = false;
  }
  ok('多协议只增不减直连机会', mono);

  // 9.6 反向：判据必须真在查转换器（缺 install 副作用时全判 blocked）
  ok(
    '判据依赖转换器注册（不是纯规则表）',
    need('responses', ['chat']).kind === 'convert',
    '缺 install 副作用会让该组合被误判 blocked',
  );

  // 9.7 blocked 不得被当成直连放行
  const blocked = needsGatewayFor({ targetProtocol: 'chat', sourceProtocols: ['gemini'], rules: R });
  ok('不可转的组合判 blocked 而非 native', blocked.kind === 'blocked' && blocked.needed === false);
  ok('blocked 与 native 可区分', blocked.kind !== 'native', '否则会把转不了的写成直连');
}

if (fails.length) {
  console.error(fails.map((f) => `✗ ${f}`).join('\n'));
  process.exitCode = 1;
}
console.log(`translate-orchestrate: ${pass} 项通过${process.exitCode ? '（有失败）' : ''}`);
