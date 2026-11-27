/**
 * 协议补全工具测试。
 *
 * 这个工具存在的唯一理由：写入层对「协议未知」的模型**拒绝写入**，
 * 而旧数据没有任何可用的标记入口（匿名源的 protocolSupport 恒空、
 * 嗅探对 derived 源不落盘）。没有补全工具，严格策略就等于把用户
 * 现有模型全部锁死。
 *
 * 覆盖：
 *   1. URL 推断规则：只认明确端点路径，base 地址一律不猜
 *   2. 已有协议声明的模型不进候选（不多改用户数据）
 *   3. 推断不出来的进 skipped 并带原因（不能让用户以为工具漏了）
 *   4. 落盘只加 wireProtocol，其它字段一个字节不改
 *   5. 幂等：补完再跑一次没有候选
 *   6. 端到端：补全后写入层不再拒绝（这才是工具的意义）
 *
 * 用法：node tests/protocol-fill.mjs
 */

import fs from 'node:fs';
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
  ok(label, Object.is(actual, expected), `期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-fill-'));
const HOME = path.join(TMP, 'home');
const WB = path.join(TMP, 'wb');
process.env.WB_SWITCH_HOME = HOME;
process.env.WB_CONFIG_DIR = WB;
fs.mkdirSync(WB, { recursive: true });
fs.mkdirSync(HOME, { recursive: true });

const { inferProtocolFromUrl, planProtocolFill, applyProtocolFill } = await import(
  path.join(HERE, '..', 'dist', 'sources', 'protocol-fill.js')
);
const { applyProfileToTarget } = await import(path.join(HERE, '..', 'dist', 'targets', 'apply.js'));
const { WorkBuddyTarget } = await import(path.join(HERE, '..', 'dist', 'targets', 'workbuddy.js'));

// ── 1. 推断规则 ──
{
  const table = [
    ['https://a.com/v1/chat/completions', 'chat'],
    ['https://a.com/v1/completions', 'chat'],
    ['https://a.com/api/v1/chat/completions', 'chat'],
    ['https://a.com/v1/responses', 'responses'],
    ['https://api.anthropic.com/v1/messages', 'anthropic'],
    ['https://api.anthropic.com', 'anthropic'],
    ['https://generativelanguage.googleapis.com/v1beta/models/x:generateContent', 'gemini'],
    // 以下都不该推断：没有端点证据
    ['https://a.com/v1', null],
    ['https://a.com', null],
    ['https://token.sensenova.cn', null],
    ['', null],
    ['不是 URL', null],
  ];
  for (const [url, want] of table) {
    const got = inferProtocolFromUrl(url);
    eq(`推断 ${url || '(空)'}`, got?.protocol ?? null, want);
  }
  // 大小写与尾斜杠不应影响判定
  eq('大写的路径也能认', inferProtocolFromUrl('https://A.com/v1/Chat/Completions')?.protocol, 'chat');
  eq('尾部斜杠也能认', inferProtocolFromUrl('https://a.com/v1/responses/')?.protocol, 'responses');
}

// ── 造数据 ──
const pdir = path.join(HOME, 'targets', 'workbuddy', 'profiles');
fs.mkdirSync(pdir, { recursive: true });
const profileFile = path.join(pdir, 'mixed.json');
const original = {
  name: 'mixed',
  models: [
    // 可推断
    { id: 'chat-m', name: 'chat-m', vendor: 'Custom', url: 'https://a.com/v1/chat/completions', apiKey: 'k1', supportsImages: true },
    { id: 'resp-m', name: 'resp-m', url: 'https://b.com/v1/responses', apiKey: 'k2' },
    // 不可推断
    { id: 'base-m', name: 'base-m', url: 'https://c.com/v1', apiKey: 'k3' },
    // 已有声明：不该被改动
    { id: 'declared-m', name: 'declared-m', url: 'https://d.com/v1/chat/completions', apiKey: 'k4', wireProtocol: 'anthropic' },
    // 反例：url 看着像 chat，但用户显式声明了 responses → 尊重声明
    { id: 'override-m', name: 'override-m', url: 'https://e.com/v1/chat/completions', apiKey: 'k5', wireProtocol: 'responses' },
  ],
};
fs.writeFileSync(profileFile, JSON.stringify(original, null, 2));

// ── 2. 计划：只把真正需要的放进候选 ──
const plan = planProtocolFill();
const candIds = plan.candidates.map((c) => c.modelId).sort();
eq('候选只有可推断的两个', candIds.join(','), 'chat-m,resp-m');
ok('已有 wireProtocol 的不进候选', !candIds.includes('declared-m'));
ok('显式声明优先于 URL 推断', !candIds.includes('override-m'), 'override-m 声明 responses，不该被 URL 改成 chat');
const skipIds = plan.skipped.map((s) => s.modelId);
ok('base 地址进 skipped', skipIds.includes('base-m'));
const baseSkip = plan.skipped.find((s) => s.modelId === 'base-m');
ok('skipped 带可读原因', Boolean(baseSkip?.reason && baseSkip.reason.length > 4), baseSkip?.reason);
ok('候选带推断依据', plan.candidates.every((c) => c.basis && c.basis.length > 3));

// ── 4(前置). 预览不落盘 ──
eq('预览阶段文件未被修改', fs.readFileSync(profileFile, 'utf8'), JSON.stringify(original, null, 2));

// ── 4. 落盘 ──
const applied = applyProtocolFill(plan);
eq('写入模型数', applied.models, 2);
eq('写入文件数', applied.files, 1);
eq('写前备份了 1 个文件', applied.backups.length, 1);
ok('备份文件真实存在', fs.existsSync(applied.backups[0]), applied.backups[0]);
ok(
  '备份内容 = 改前原文',
  fs.readFileSync(applied.backups[0], 'utf8') === JSON.stringify(original, null, 2),
  '备份必须能在误判时还原',
);
ok('备份名带目标与源名便于定位', /workbuddy-mixed/.test(path.basename(applied.backups[0])), path.basename(applied.backups[0]));

const after = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
const byId = new Map(after.models.map((m) => [m.id, m]));
eq('chat-m 补成 chat', byId.get('chat-m').wireProtocol, 'chat');
eq('resp-m 补成 responses', byId.get('resp-m').wireProtocol, 'responses');
eq('base-m 未被猜', byId.get('base-m').wireProtocol, undefined);
eq('已声明的没被覆盖', byId.get('declared-m').wireProtocol, 'anthropic');
eq('显式声明不被 URL 推翻', byId.get('override-m').wireProtocol, 'responses');
// 其它字段必须原样
eq('其他字段保留（vendor）', byId.get('chat-m').vendor, 'Custom');
eq('其他字段保留（apiKey）', byId.get('chat-m').apiKey, 'k1');
eq('其他字段保留（supportsImages）', byId.get('chat-m').supportsImages, true);
eq('模型数量不变', after.models.length, original.models.length);

// ── 5. 幂等 ──
const plan2 = planProtocolFill();
eq('二次运行无新增候选', plan2.candidates.length, 0);
const applied2 = applyProtocolFill(plan2);
eq('二次运行不写文件', applied2.files, 0);

// ── 6. 端到端：补全前被拒，补全后能写 ──
{
  const t = new WorkBuddyTarget(WB);
  const filled = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
  const chatM = filled.models.find((m) => m.id === 'chat-m');

  // 用磁盘上补全后的真实条目写盘
  const r = applyProfileToTarget({ target: t, root: WB, profile: { name: 'after-fill', models: [chatM] }, mode: 'switch', updateState: false });
  ok('补全后可以正常写入', typeof r.modelCount === 'number', JSON.stringify(r));
  const written = t.readModels();
  eq('写盘后仍是模型自己的 id', written?.[0]?.id, 'chat-m');
  eq('直连（chat 源 + WorkBuddy）时 url 不被替换', written?.[0]?.url, 'https://a.com/v1/chat/completions');

  // 反向：把声明去掉就应该被拒
  const { wireProtocol: _drop, ...noDecl } = chatM;
  let rejected = false;
  let msg = '';
  try {
    applyProfileToTarget({ target: t, root: WB, profile: { name: 'no-decl', models: [noDecl] }, mode: 'switch', updateState: false });
  } catch (e) {
    msg = String(e?.message ?? '');
    rejected = /未标记协议/.test(msg);
  }
  ok('未声明协议的模型仍被拒绝写入', rejected, '严格策略不能被补全工具悄悄放宽');
  ok('拒绝时给出补全命令的指引', /protocol-fill/.test(msg), '没绑源的旧数据在源管理里找不到入口，必须指对路');
}
{
  // 带 wireProtocol 才能写：证明补全结果确实被写入层认
  const t = new WorkBuddyTarget(WB);
  const p = { name: 'decl', models: [{ id: 'resp-m', url: 'https://b.com/v1/responses', apiKey: 'k2', wireProtocol: 'responses' }] };
  const r = applyProfileToTarget({ target: t, root: WB, profile: p, mode: 'switch', updateState: false });
  ok('带 wireProtocol 的 responses 源在 WorkBuddy 下走网关', r.notes.some((n) => /网关/.test(n)), JSON.stringify(r.notes));
}

// ── 7. 显式批量声明（URL 无端点证据时的唯一出路）──
{
  const { fillProfilesWithProtocol } = await import(path.join(HERE, '..', 'dist', 'sources', 'protocol-fill.js'));

  // Codex 的 base_url 形态：只有域名，按端点永远推不出来
  const cdir = path.join(HOME, 'targets', 'codex', 'profiles');
  fs.mkdirSync(cdir, { recursive: true });
  const cfile = path.join(cdir, 'sensenova.json');
  fs.writeFileSync(cfile, JSON.stringify({
    name: '商汤日日新',
    models: [
      { id: 'kimi-k3', url: 'https://token.sensenova.cn' },
      { id: 'glm-5.2', url: 'https://token.sensenova.cn' },
      { id: 'keep-m', url: 'https://x.com/v1/responses', wireProtocol: 'responses' },
    ],
  }, null, 2));

  // 先确认 base_url 形态确实进不到候选
  const p2 = planProtocolFill();
  ok('base_url 形态不会被自动推断', !p2.candidates.some((c) => c.modelId === 'kimi-k3'));

  const r = fillProfilesWithProtocol(['商汤日日新'], 'chat');
  eq('批量声明匹配到源', r.matched.length, 1);
  eq('批量声明写入模型数（不含已声明的）', r.models, 2);
  ok('批量声明也备份', r.backups.length === 1 && fs.existsSync(r.backups[0]));

  const after2 = JSON.parse(fs.readFileSync(cfile, 'utf8'));
  const map2 = new Map(after2.models.map((m) => [m.id, m.wireProtocol]));
  eq('批量声明生效', map2.get('kimi-k3'), 'chat');
  eq('批量声明不覆盖已有声明', map2.get('keep-m'), 'responses');

  // 大小写不敏感（源名按用户输入习惯匹配）
  const r2 = fillProfilesWithProtocol(['SENSENOVA'], 'chat');
  eq('按文件名（不含扩展名）也能匹配', r2.matched.length, 1);
  eq('已全都声明过则不改', r2.models, 0);

  const r3 = fillProfilesWithProtocol(['压根不存在的源'], 'chat');
  eq('未匹配的源如实返回', r3.unmatched.length, 1);
  eq('未匹配时不写文件', r3.files, 0);

  // 声明后写入层应该放行（Codex 目标 + chat 源 → 走网关转换）
  const { CodexTarget } = await import(path.join(HERE, '..', 'dist', 'targets', 'codex.js'));
  const cxHome = path.join(TMP, 'codex-home');
  fs.mkdirSync(cxHome, { recursive: true });
  const cx = new CodexTarget('http://127.0.0.1:7533/v1', cxHome);
  const filledM = JSON.parse(fs.readFileSync(cfile, 'utf8')).models.find((m) => m.id === 'kimi-k3');
  const rr = applyProfileToTarget({ target: cx, root: WB, profile: { name: 'cx', models: [filledM] }, mode: 'switch', updateState: false });
  ok('批量声明后 Codex 能写入', typeof rr.modelCount === 'number', JSON.stringify(rr));
  ok('chat 源在 Codex 下走网关', rr.notes.some((n) => /网关/.test(n)), JSON.stringify(rr.notes));
}

fs.rmSync(TMP, { recursive: true, force: true });

if (fails.length) {
  console.error(fails.map((f) => `✗ ${f}`).join('\n'));
  console.error(`\n${fails.length} 项失败，${pass} 项通过`);
  process.exit(1);
}
console.log(`✓ protocol-fill：${pass} 项通过`);
