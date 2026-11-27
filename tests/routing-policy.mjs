/**
 * 协议路由策略的端到端验证：**三目标 × 各协议源的完整走向矩阵**。
 *
 * 被验证的业务规则（用户明确定义）：
 *   工具请求的协议 与 模型源原生协议 一致 → 直接调用，不经网关、不转换
 *   两者不一致 且可转换                  → 经网关转换
 *   两者不一致 且不可转换                → 拒绝写入（诚实失败）
 *   协议未知                            → 直连透传（不需要转换就不转换）
 *   协议未声明但 URL 有端点证据          → 按证据判（强证据，只在本次决策里用）
 *
 * 为什么单独成文件：
 *   1. 其它测试都只关心「切到某目标后文件写成什么样」，不覆盖跨目标矩阵。
 *      按工具一刀切（旧行为：WB 永远直连、Codex/Claude 永远走网关）在
 *      单目标测试里看起来完全正常，只有横着比才能发现。
 *   2. 这里同时钉住「判定粒度是源」：多协议源命中即直连。
 *
 * 用法：node tests/routing-policy.mjs
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-routing-'));

// 关键：所有点号变量必须在 import dist 之前设好，模块加载时会读取它们
process.env.WB_SWITCH_HOME = path.join(TMP, 'wbs');
process.env.WB_CONFIG_DIR = path.join(TMP, 'wb');
process.env.CODEX_HOME = path.join(TMP, 'codex');
process.env.CLAUDE_CONFIG_DIR = path.join(TMP, 'claude');

for (const d of [
  process.env.WB_CONFIG_DIR,
  process.env.CODEX_HOME,
  process.env.CLAUDE_CONFIG_DIR,
  process.env.WB_SWITCH_HOME,
]) {
  fs.mkdirSync(d, { recursive: true });
}
// Claude 适配器的 installed() 看目录是否存在
fs.writeFileSync(path.join(process.env.CLAUDE_CONFIG_DIR, 'settings.json'), '{}\n');
fs.writeFileSync(path.join(process.env.WB_CONFIG_DIR, 'models.json'), '[]\n');

let pass = 0;
const fails = [];
function ok(label, cond, detail = '') {
  if (cond) pass++;
  else fails.push(`${label}${detail ? ` — ${detail}` : ''}`);
}
function eq(label, actual, expected) {
  ok(label, JSON.stringify(actual) === JSON.stringify(expected), `期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
}

const D = (p) => path.join(HERE, '..', 'dist', p);
const { upsertSource, readSources, writeSources } = await import(D('sources/store.js'));
const { applyProfileToTarget } = await import(D('targets/apply.js'));
const { WorkBuddyTarget } = await import(D('targets/workbuddy.js'));
const { CodexTarget } = await import(D('targets/codex.js'));
const { ClaudeTarget } = await import(D('targets/claude.js'));
const { planRouting } = await import(D('targets/routing.js'));
const { readRules, setRuleEnabled } = await import(D('translate/rules.js'));
const { projectEndpoint } = await import(D('gateway/endpoint.js'));
const { materializeModels } = await import(D('sources/bind.js'));

/** 建一个带协议标记的源 */
function mkSource(label, protocols) {
  const s = upsertSource({ baseUrl: `https://${label}.example.com/v1`, apiKey: `sk-${label}`, label });
  if (protocols.length) {
    const data = readSources();
    const hit = data.sources.find((x) => x.id === s.id);
    hit.protocolSupport = protocols.map((p) => ({ protocol: p, source: 'declared' }));
    writeSources(data);
  }
  return s;
}

try {
  // ─────────── 1. 判定粒度是「源」而不是「模型」───────────
  //
  // 多协议供应商：Chat+Anthropic 都支持。Codex（responses）不匹配 → 走网关；
  // Claude（anthropic）匹配 → 直连；WorkBuddy（chat）匹配 → 直连。
  // 同源下的所有模型结论必须一致（协议是供应商能力，不是模型属性）。
  {
    const multi = mkSource('multi', ['chat', 'anthropic']);
    const profile = {
      name: 'multi-p',
      models: [
        { id: 'mm-1', sourceId: multi.id },
        { id: 'mm-2', sourceId: multi.id },
      ],
    };
    const rules = readRules().rules;

    const wb = planRouting(profile, 'chat', rules);
    eq('多协议源 × WorkBuddy → 全直连', wb.directModelIds, ['mm-1', 'mm-2']);

    const cl = planRouting(profile, 'anthropic', rules);
    eq('多协议源 × Claude → 全直连（命中 anthropic）', cl.directModelIds, ['mm-1', 'mm-2']);

    const cx = planRouting(profile, 'responses', rules);
    eq('多协议源 × Codex → 全走网关（未命中 responses）', cx.gatewayModelIds, ['mm-1', 'mm-2']);
    ok('多协议源 × Codex → 无直连', cx.directModelIds.length === 0);

    // 同源下所有模型结论一致（判定粒度是源）
    const modes = new Set(cx.routes.map((r) => r.mode));
    eq('同源下所有模型结论一致', [...modes], ['gateway']);
  }

  // ─────────── 2. 单协议源的完整矩阵 ───────────
  {
    const chatSrc = mkSource('chatonly', ['chat']);
    const respSrc = mkSource('responly', ['responses']);
    const anthSrc = mkSource('anthonly', ['anthropic']);
    const rules = readRules().rules;

    const of = (sid, target) =>
      planRouting({ name: 'p', models: [{ id: 'm', sourceId: sid }] }, target, rules).routes[0].mode;

    // chat 源
    eq('chat 源 × WorkBuddy(chat) → 直连', of(chatSrc.id, 'chat'), 'direct');
    eq('chat 源 × Codex(responses) → 网关', of(chatSrc.id, 'responses'), 'gateway');
    eq('chat 源 × Claude(anthropic) → 网关', of(chatSrc.id, 'anthropic'), 'gateway');

    // responses 源 —— 改造前这里是「WorkBuddy 直连写 chat 端点」的功能性错误
    eq('responses 源 × WorkBuddy(chat) → 网关', of(respSrc.id, 'chat'), 'gateway');
    eq('responses 源 × Codex(responses) → 直连', of(respSrc.id, 'responses'), 'direct');
    eq('responses 源 × Claude(anthropic) → 网关', of(respSrc.id, 'anthropic'), 'gateway');

    // anthropic 源
    eq('anthropic 源 × WorkBuddy(chat) → 网关', of(anthSrc.id, 'chat'), 'gateway');
    eq('anthropic 源 × Codex(responses) → 网关', of(anthSrc.id, 'responses'), 'gateway');
    eq('anthropic 源 × Claude(anthropic) → 直连', of(anthSrc.id, 'anthropic'), 'direct');
  }

  // ─────────── 3. 协议未知：直连透传，不拒绝 ───────────
  //
  // 协议声明的作用只是「告诉网关该把什么协议转成什么协议」，
  // 不是写入前的资格校验。没有声明 = 没有证据说明需要转换 → 透传。
  {
    const unknown = mkSource('unknown', []);
    const target = new WorkBuddyTarget(process.env.WB_CONFIG_DIR);
    const r = applyProfileToTarget({
      target,
      root: process.env.WB_CONFIG_DIR,
      profile: { name: 'u', models: [{ id: 'u-1', sourceId: unknown.id }] },
      mode: 'switch',
      updateState: false,
    });
    ok('协议未知 → 正常写入（不拒绝）', r.modelCount === 1, JSON.stringify(r));
    ok('未知协议不产生「待补协议」告警噪音', !r.notes.some((n) => /未标记协议/.test(n)), JSON.stringify(r.notes));

    // 未知 + URL 有端点证据 → 按证据判：Codex 下 chat 端点需要转换
    const cxHome = path.join(TMP, 'cx-unknown');
    fs.mkdirSync(cxHome, { recursive: true });
    const cx = new CodexTarget('http://127.0.0.1:7533/v1', cxHome);
    const r2 = applyProfileToTarget({
      target: cx,
      root: process.env.WB_CONFIG_DIR,
      profile: { name: 'u3', models: [{ id: 'u-3', url: 'https://x.example.com/v1/chat/completions', apiKey: 'k' }] },
      mode: 'switch',
      updateState: false,
    });
    ok('未声明但 URL 是 chat 端点 → Codex 下走网关转换', r2.notes.some((n) => /网关/.test(n)), JSON.stringify(r2.notes));

    // 模型级 wireProtocol 依然是最高优先级证据
    const r3 = applyProfileToTarget({
      target,
      root: process.env.WB_CONFIG_DIR,
      profile: { name: 'u2', models: [{ id: 'u-2', url: 'https://x.example.com/v1/chat/completions', apiKey: 'k', wireProtocol: 'chat' }] },
      mode: 'switch',
      updateState: false,
    });
    ok('模型级 wireProtocol 可直接使用', r3.modelCount === 1, JSON.stringify(r3));
  }

  // ─────────── 4. 协议不匹配且无路可转 → 拒绝写入 ───────────
  {
    const resp = mkSource('blocked-resp', ['responses']);
    setRuleEnabled('builtin-chat-responses', false); // 断掉 chat → responses
    let threw = null;
    try {
      applyProfileToTarget({
        target: new WorkBuddyTarget(process.env.WB_CONFIG_DIR),
        root: process.env.WB_CONFIG_DIR,
        profile: { name: 'b', models: [{ id: 'b-1', sourceId: resp.id }] },
        mode: 'switch',
        updateState: false,
      });
    } catch (e) {
      threw = e;
    }
    ok('无转换路径 → 拒绝写入', Boolean(threw), '竟然写成功了');
    ok('拒绝信息提到转换规则', Boolean(threw && /转换/.test(threw.message)), threw?.message);
    setRuleEnabled('builtin-chat-responses', true); // 还原，避免污染后续断言
  }

  // ─────────── 5. 端点投影：直连的 url 必须是目标协议的端点 ───────────
  {
    // 源里存的一律是 chat 端点；直连到 responses 目标时必须改成 /responses
    eq('chat 端点 → responses', projectEndpoint('https://a.com/v1/chat/completions', 'responses'), 'https://a.com/v1/responses');
    eq('chat 端点 → anthropic', projectEndpoint('https://a.com/v1/chat/completions', 'anthropic'), 'https://a.com/v1/messages');
    eq('responses 端点 → chat', projectEndpoint('https://a.com/v1/responses', 'chat'), 'https://a.com/v1/chat/completions');
    eq('不带端点的裸 base 原样保留', projectEndpoint('https://a.com/v1', 'responses'), 'https://a.com/v1');
    eq('幂等：已是目标端点', projectEndpoint(projectEndpoint('https://a.com/v1/chat/completions', 'responses'), 'responses'), 'https://a.com/v1/responses');
  }

  // ─────────── 6. 三目标真实写盘：直连指向上游、转换指向网关 ───────────
  {
    const resp = mkSource('e2e-resp', ['responses']);
    const chat = mkSource('e2e-chat', ['chat']);

    // Codex + responses 源 → 直连（provider 指上游、key 内联）
    {
      const t = new CodexTarget('http://127.0.0.1:7533/v1', path.join(TMP, 'cx'));
      fs.mkdirSync(path.join(TMP, 'cx'), { recursive: true });
      applyProfileToTarget({
        target: t, root: process.env.WB_CONFIG_DIR,
        profile: { name: 'p', models: [{ id: 'cx-resp', sourceId: resp.id }] },
        mode: 'switch', updateState: false,
      });
      const toml = fs.readFileSync(t.configPath(), 'utf8');
      ok('Codex + responses 源 → provider 是直连的', /model_provider\s*=\s*"wb-direct-/.test(toml), toml.split('\n').find((l) => l.startsWith('model_provider')));
      ok('Codex 直连 → base_url 指上游且无 /responses 尾巴', toml.includes('https://e2e-resp.example.com/v1'), toml.match(/base_url\s*=\s*"[^"]*"/)?.[0]);
      ok('Codex 直连 → 上游 key 已内联', toml.includes('sk-e2e-resp'));
    }

    // Codex + chat 源 → 走网关
    {
      const t = new CodexTarget('http://127.0.0.1:7533/v1', path.join(TMP, 'cx2'));
      fs.mkdirSync(path.join(TMP, 'cx2'), { recursive: true });
      applyProfileToTarget({
        target: t, root: process.env.WB_CONFIG_DIR,
        profile: { name: 'p', models: [{ id: 'cx-chat', sourceId: chat.id }] },
        mode: 'switch', updateState: false,
      });
      const toml = fs.readFileSync(t.configPath(), 'utf8');
      ok('Codex + chat 源 → provider 是网关', /model_provider\s*=\s*"wb-switch"/.test(toml));
    }

    // WorkBuddy + responses 源 → 走网关（改造前错误地直连写 chat 端点）
    {
      const t = new WorkBuddyTarget(process.env.WB_CONFIG_DIR);
      const r = applyProfileToTarget({
        target: t, root: process.env.WB_CONFIG_DIR,
        profile: { name: 'p', models: [{ id: 'wb-resp', sourceId: resp.id }] },
        mode: 'switch', updateState: false,
      });
      const written = t.readModels();
      ok('WorkBuddy + responses 源 → 条目改指网关', written[0].url.includes('127.0.0.1'), written[0].url);
      ok('WorkBuddy 走网关 → vendor 标记为 wb-gateway', written[0].vendor === 'wb-gateway', String(written[0].vendor));
      ok('WorkBuddy 走网关 → 提示说明原因', r.notes.some((n) => n.includes('网关')), JSON.stringify(r.notes));
    }

    // WorkBuddy + chat 源 → 直连（保持源的原生地址）
    {
      const t = new WorkBuddyTarget(process.env.WB_CONFIG_DIR);
      applyProfileToTarget({
        target: t, root: process.env.WB_CONFIG_DIR,
        profile: { name: 'p', models: [{ id: 'wb-chat', sourceId: chat.id }] },
        mode: 'switch', updateState: false,
      });
      const written = t.readModels();
      ok('WorkBuddy + chat 源 → 直连上游', written[0].url === 'https://e2e-chat.example.com/v1/chat/completions', written[0].url);
    }

    // Claude + anthropic 源 → 直连；+ chat 源 → 网关
    {
      const anth = mkSource('e2e-anth', ['anthropic']);
      const t1 = new ClaudeTarget('http://127.0.0.1:7533/v1', path.join(TMP, 'cl1'));
      fs.mkdirSync(path.join(TMP, 'cl1'), { recursive: true });
      applyProfileToTarget({
        target: t1, root: process.env.WB_CONFIG_DIR,
        profile: { name: 'p', models: [{ id: 'cl-a', sourceId: anth.id }] },
        mode: 'switch', updateState: false,
      });
      const s1 = JSON.parse(fs.readFileSync(t1.configPath(), 'utf8'));
      ok('Claude + anthropic 源 → base_url 指上游', s1.env.ANTHROPIC_BASE_URL === 'https://e2e-anth.example.com/v1', s1.env.ANTHROPIC_BASE_URL);
      ok('Claude 直连 → 上游 key 已写入', s1.env.ANTHROPIC_AUTH_TOKEN === 'sk-e2e-anth', s1.env.ANTHROPIC_AUTH_TOKEN);

      const t2 = new ClaudeTarget('http://127.0.0.1:7533/v1', path.join(TMP, 'cl2'));
      fs.mkdirSync(path.join(TMP, 'cl2'), { recursive: true });
      applyProfileToTarget({
        target: t2, root: process.env.WB_CONFIG_DIR,
        profile: { name: 'p', models: [{ id: 'cl-c', sourceId: chat.id }] },
        mode: 'switch', updateState: false,
      });
      const s2 = JSON.parse(fs.readFileSync(t2.configPath(), 'utf8'));
      ok('Claude + chat 源 → base_url 指网关', s2.env.ANTHROPIC_BASE_URL.includes('/anthropic'), s2.env.ANTHROPIC_BASE_URL);
    }
  }

  // ─────────── 8. 结论要传给网关：写入层判「要转换」，网关不能还在猜 ───────────
  //
  // 协议声明的用途就是「告诉网关把什么协议转成什么协议」。写入层若只凭
  // URL 证据决定走网关、却不让网关拿到同一结论，网关只能按 host 指纹
  // 或「按客户端协议直试」去猜——对只支持 chat 的上游，猜错就是 404。
  {
    const { resolveBackends } = await import(D('gateway/routes.js'));
    const { saveProfile } = await import(D('profiles.js'));

    saveProfile(process.env.WB_CONFIG_DIR, {
      name: 'evidence',
      models: [
        { id: 'chat-url', url: 'https://ev.example.com/v1/chat/completions', apiKey: 'k' },
        { id: 'bare-url', url: 'https://bare.example.com/v1', apiKey: 'k' },
      ],
    });

    const [withEvidence] = resolveBackends(process.env.WB_CONFIG_DIR, [
      { profile: 'evidence', model: 'chat-url' },
    ]);
    eq('URL 端点证据被传给网关', withEvidence.sourceProtocols, ['chat']);

    const [noEvidence] = resolveBackends(process.env.WB_CONFIG_DIR, [
      { profile: 'evidence', model: 'bare-url' },
    ]);
    eq('base 地址不传结论（不猜）', noEvidence.sourceProtocols, undefined);
  }

  // ─────────── 7. 回归钉子：规划必须在物化之前 ───────────
  //
  // 物化会剥掉 sourceId（wb-switch 私有字段，不能写给客户端）。
  // 若先物化再规划，结论只能退回 URL 证据或「未知 → 直连」，
  // 而源上声明的协议（供应商的多协议能力）彻底丢失，判据静默失效。
  {
    const resp = mkSource('order-resp', ['responses']);
    const profile = { name: 'o', models: [{ id: 'o-1', sourceId: resp.id }] };
    const rules = readRules().rules;

    const before = planRouting(profile, 'chat', rules);
    eq('物化前规划：responses 源 × chat 目标 → 网关', before.routes[0].mode, 'gateway');
    eq('物化前结论来自声明', before.routes[0].evidence, 'declared');

    // 模拟「先物化再规划」的错误顺序
    const mat = materializeModels(profile.models);
    ok('物化确实剥掉了 sourceId', !('sourceId' in mat.models[0]));
    const after = planRouting({ name: 'o', models: mat.models }, 'chat', rules);
    ok(
      '物化后已拿不到「声明」这个证据（故规划必须前置）',
      after.routes[0].evidence !== 'declared',
      `实际 ${JSON.stringify(after.routes[0])}`,
    );
    ok(
      '物化后的结论不再是 gateway（原判定已被抹平）',
      after.routes[0].mode !== 'gateway',
      `实际 ${after.routes[0].mode}`,
    );

    // base 地址（无端点证据）更容易看清：没有声明也没有证据 → 未知 → 透传
    const bareAfter = planRouting(
      { name: 'o2', models: [{ id: 'o-2', url: 'https://bare.example.com/v1' }] },
      'chat',
      rules,
    );
    eq('无声明 + 无 URL 证据 → 未知', bareAfter.routes[0].evidence, 'unknown');
    eq('未知按直连透传（不再拒绝写入）', bareAfter.routes[0].mode, 'direct');
  }
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}

if (fails.length) {
  console.error(fails.map((f) => `✗ ${f}`).join('\n'));
  process.exitCode = 1;
}
console.log(`routing-policy: ${pass} 项通过${fails.length ? `，${fails.length} 项失败` : ''}`);
