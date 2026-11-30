/**
 * 推导源（anon-*）的可管理性测试。
 *
 * 背景：用户在源列表里对「推导」源点「删除」，收到的是
 * `源不存在：anon-26b343980c` —— 而那个源明明就在眼前。
 *
 * 根因：推导源不在 `sources.json` 里。它是 `listAllSources()` 从**模型的
 * url + Key 现场反推**出来的「投影」，`removeSource()` 只查源库，自然找不到。
 *
 * 两个层面都要修，缺一个用户还是被卡住：
 *   1. 报错要诚实：区分「真的不存在」与「它在，但不是一条可删的记录」，
 *      并给出真正的出路（改模型 / 固化）。
 *   2. 出路要真的存在：提供「固化」（推导源 → 实名源），固化后才能改名、
 *      标协议、删除。只给提示不给入口等于把用户锁死。
 *
 * 第三面：推导源的「引用」视图不能查绑定表 —— 它恰恰是**没绑定源**的模型
 * 反推出来的，查绑定表会得出「没有模型在用」，与事实完全相反。
 *
 * 覆盖：
 *   1. 模型的 url+Key 会推导出 anon 源，且 anonymous=true
 *   2. removeSource(anon) 报「推导」而非「源不存在」，并带补救 hint
 *   3. 真不存在的 id 仍报「源不存在」（两种错误不能混为一谈）
 *   4. derivedSourceUsageGui 能列出反推出它的模型
 *   5. promoteSource(anon) → 实名源，地址/Key 不变
 *   6. 固化后 anon 源从列表消失（指纹去重），实名源出现
 *   7. 固化后可以正常删除
 *   8. 重复固化不产生第二条记录（upsert 自带判重）
 *
 * 用法：node tests/derived-source.mjs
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

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-derived-'));
const HOME = path.join(TMP, 'home');
const WB = path.join(TMP, 'wb');
process.env.WB_SWITCH_HOME = HOME;
process.env.WB_CONFIG_DIR = WB;
fs.mkdirSync(WB, { recursive: true });
fs.mkdirSync(HOME, { recursive: true });

const base = path.join(HERE, '..', 'dist');
const {
  listAllSources,
  removeSource,
  promoteSource,
  readSources,
  normalizeBaseUrl,
  anonSourceId,
  derivedSourceById,
  setPreferredProtocol,
  findSource,
  effectiveProtocols,
} = await import(path.join(base, 'sources', 'store.js'));
const { derivedSourceUsageGui, promoteSourceGui, adoptSourceGui } = await import(
  path.join(base, 'gui', 'sources-gui.js')
);
const { adoptDerivedSource, adoptAllDerived, listDerivedSourceIds } = await import(
  path.join(base, 'sources', 'adopt.js')
);
const { protocolsOfModel } = await import(path.join(base, 'targets', 'routing.js'));

// ── 造一个「没绑源」的模型：url + Key 内联，这正是推导源的来源 ──
const URL_FULL = 'https://shared.example.com/v1/chat/completions';
const KEY = 'sk-derived-1';
const ANON_ID = anonSourceId(normalizeBaseUrl(URL_FULL), KEY);

const pdir = path.join(HOME, 'targets', 'workbuddy', 'profiles');
fs.mkdirSync(pdir, { recursive: true });
fs.writeFileSync(
  path.join(pdir, 'p1.json'),
  JSON.stringify(
    {
      models: [
        { id: 'm1', url: URL_FULL, apiKey: KEY },
        { id: 'm2', url: URL_FULL, apiKey: KEY }, // 同地址同 Key：共用同一个推导源
      ],
    },
    null,
    2,
  ),
);

// ── 1. 推导源出现在列表里 ──
let all = listAllSources();
const derived = all.find((s) => s.id === ANON_ID);
ok('模型的 url+Key 推导出 anon 源', Boolean(derived), `列表里有：${all.map((s) => s.id).join(', ')}`);
eq('推导源 anonymous=true', derived?.anonymous, true);
eq('推导源地址已归一化到 /v1', derived?.baseUrl, 'https://shared.example.com/v1');
eq('推导源解出 Key', derived?.apiKey, KEY);
eq('推导源未落盘（不在 sources.json）', readSources().sources.length, 0);

// ── 2. 删除推导源：报「推导」而不是「源不存在」 ──
let err = null;
try {
  removeSource(ANON_ID);
} catch (e) {
  err = e;
}
ok('删除推导源会抛错', err !== null);
ok(
  '错误说明它是推导源（而不是「源不存在」）',
  typeof err?.message === 'string' && err.message.includes('推导'),
  `实际：${err?.message}`,
);
ok(
  '错误不再说「源不存在」（那会让用户以为列表骗人）',
  typeof err?.message === 'string' && !err.message.includes('源不存在'),
  `实际：${err?.message}`,
);
ok(
  'hint 给出补救路径（改模型 / 固化）',
  typeof err?.hint === 'string' && err.hint.includes('固化'),
  `实际：${err?.hint ?? '(无 hint)'}`,
);

// ── 3. 真不存在的 id 仍报「源不存在」──
err = null;
try {
  removeSource('anon-0000000000');
} catch (e) {
  err = e;
}
ok(
  '不存在的 id 仍报「源不存在」',
  typeof err?.message === 'string' && err.message.includes('源不存在'),
  `实际：${err?.message}`,
);

// ── 4. 引用视图：能列出反推出它的模型（不能返回空！）──
const usage = derivedSourceUsageGui(ANON_ID);
eq('引用视图列出 2 个模型', usage.rows.length, 2);
ok(
  '引用视图带归属（target/profile）',
  usage.rows.every((r) => r.target === 'workbuddy' && r.profile === 'p1'),
  JSON.stringify(usage.rows),
);
eq('引用视图带 label', usage.label, 'shared.example.com');

// ── 5. 固化：变成实名源，地址与 Key 不变 ──
const promoted = promoteSource(ANON_ID);
ok('固化后 id 不再是 anon-*', !promoted.id.startsWith('anon-'), promoted.id);
eq('固化后地址不变', promoted.baseUrl, 'https://shared.example.com/v1');
eq('固化记录在源库里', readSources().sources.length, 1);

// ── 6. 固化后推导源从列表消失（指纹去重），实名源出现 ──
all = listAllSources();
ok('推导源已从列表消失', !all.some((s) => s.id === ANON_ID), `仍有：${all.map((s) => s.id).join(', ')}`);
const named = all.find((s) => s.id === promoted.id);
ok('实名源出现在列表里', Boolean(named));
eq('实名源不是推导源', named?.anonymous, false);
eq('实名源 Key 与原推导源一致', named?.apiKey, KEY);

// ── 7. 固化后可以正常删除 ──
let removed = null;
err = null;
try {
  removed = removeSource(promoted.id);
} catch (e) {
  err = e;
}
ok('固化后删除成功', removed !== null, err?.message);
eq('删除的是同一个源', removed?.removed.id, promoted.id);
eq('删除后源库为空', readSources().sources.length, 0);

// ── 8. 重复固化不产生第二条记录 ──
// 此时已删除实名源，模型还在 → 推导源又出现。连续固化两次。
const a1 = promoteSource(ANON_ID);
const a2 = promoteSource(ANON_ID);
eq('重复固化返回同一条源', a1.id, a2.id);
eq('重复固化只有一条记录', readSources().sources.length, 1);

// ── 9. GUI 层：固化返回可直接渲染的 SourceView ──
// 界面靠 anonymous 字段决定显示「固化」还是「删除」，这个字段必须跟着变，
// 否则固化完按钮还是「固化」，用户点第二次没反应（只能以为操作失败）。
{
  removeSource(a1.id); // 清掉，回到「只有模型、没有源」的状态
  const view = promoteSourceGui(ANON_ID);
  eq('GUI 固化后 anonymous=false', view.anonymous, false);
  eq('GUI 固化后地址不变', view.baseUrl, 'https://shared.example.com/v1');
  eq('GUI 固化后有 Key 标记', view.hasKey, true);
  ok('GUI 固化后 label 非空', Boolean(view.label) && view.label.length > 0);
  // 固化后列表里不再有那个推导源 id
  ok('GUI 固化后推导源从总览消失', !listAllSources().some((s) => s.id === ANON_ID));
}

// ── 10. 网关自身不是上游源 ──
// `gateway bind` 会把 models.json 全指向网关，那些条目的 url 和普通上游
// 一模一样，于是被反推成「上游源」——源管理里凭空多一个 127.0.0.1:7533。
// 固化它、绑给模型再转发 = 拿网关打网关。
{
  const GW_PORT = 7533;
  const gwUrl = `http://127.0.0.1:${GW_PORT}/v1/chat/completions`;
  const localUpstream = 'http://127.0.0.1:11434/v1/chat/completions'; // 本机 ollama 之类
  fs.writeFileSync(
    path.join(pdir, 'p2.json'),
    JSON.stringify(
      {
        models: [
          { id: 'gw-entry', url: gwUrl, apiKey: 'wb-gateway' },
          { id: 'local-up', url: localUpstream, apiKey: '' },
        ],
      },
      null,
      2,
    ),
  );

  const ids = listAllSources().map((s) => s.id);
  const gwAnonId = anonSourceId(normalizeBaseUrl(gwUrl), 'wb-gateway');
  const localAnonId = anonSourceId(normalizeBaseUrl(localUpstream), '');
  ok('网关自身的地址不出现在源列表', !ids.includes(gwAnonId), `却出现了：${gwAnonId}`);
  ok('本机其它服务仍正常出现（不能一刀切排除 127.0.0.1）', ids.includes(localAnonId), `实际列表：${ids.join(', ')}`);

  // 与列表保持一致：找不到 = 报「源不存在」，而不是「推导源不可删」
  eq('网关源不能通过 derivedSourceById 找到', derivedSourceById(gwAnonId), null);
  err = null;
  try {
    removeSource(gwAnonId);
  } catch (e) {
    err = e;
  }
  ok(
    '删除网关源报「源不存在」（列表里根本没有它）',
    typeof err?.message === 'string' && err.message.includes('源不存在'),
    `实际：${err?.message}`,
  );

  // 端口以网关实际路由表为准：路由表说网关在 19999，就不该再排除 7533
  const gwDir = path.join(HOME, 'gateway');
  fs.mkdirSync(gwDir, { recursive: true });
  fs.writeFileSync(path.join(gwDir, 'routes.json'), JSON.stringify({ version: 1, port: 19999, routes: [] }));
  const ids2 = listAllSources().map((s) => s.id);
  ok('路由表换端口后，7533 不再被当作网关', ids2.includes(gwAnonId), '端口判定没跟着路由表走');

  // 而新端口上的条目要被排除
  fs.writeFileSync(
    path.join(pdir, 'p3.json'),
    JSON.stringify({
      models: [{ id: 'gw2', url: 'http://127.0.0.1:19999/v1/chat/completions', apiKey: 'wb-gateway' }],
    }),
  );
  const ids3 = listAllSources().map((s) => s.id);
  ok(
    '新网关端口上的条目被排除',
    !ids3.includes(anonSourceId('http://127.0.0.1:19999/v1', 'wb-gateway')),
    `实际列表：${ids3.join(', ')}`,
  );
}

// ── 11. 推导源不能标协议（与删除同一个根因）──
// 协议标记存在 Source.protocolSupport 里，推导源没有记录可写。
// 界面上已隐藏「协议」按钮，但 CLI 和旧入口仍会走到这里，必须给出可操作说明。
{
  const anonForProtocol = anonSourceId('http://127.0.0.1:11434/v1', '');
  err = null;
  try {
    setPreferredProtocol(anonForProtocol, 'chat');
  } catch (e) {
    err = e;
  }
  ok('推导源标协议会抛错', err !== null);
  ok(
    '错误说「无法标记协议」而非「源不存在」',
    typeof err?.message === 'string' && err.message.includes('无法标记协议'),
    `实际：${err?.message}`,
  );
  ok(
    'hint 指向固化',
    typeof err?.hint === 'string' && err.hint.includes('固化'),
    `实际：${err?.hint ?? '(无 hint)'}`,
  );

  // 真不存在的 id 行为不变
  err = null;
  try {
    setPreferredProtocol('anon-0000000000', 'chat');
  } catch (e) {
    err = e;
  }
  ok(
    '不存在的 id 仍报「源不存在」',
    typeof err?.message === 'string' && err.message.includes('源不存在'),
    `实际：${err?.message}`,
  );
}

// ── 12. 固化时的命名清理 ──
// 无 Key 的推导源 label 是「host（无 Key）」，那是列表里的一次性提示。
// 写进源库后会变成永久名字，补上 Key 之后自相矛盾。
{
  const noKeyId = anonSourceId('http://127.0.0.1:11434/v1', '');
  const v = promoteSourceGui(noKeyId);
  ok('无 Key 源固化后名字不带「（无 Key）」', !v.label.includes('（无 Key）'), `实际：${v.label}`);
  ok('无 Key 源固化后仍标为无 Key 状态', v.hasKey === false, `实际 hasKey=${v.hasKey}`);
}

// ── 13. 接管：固化 + 绑定 + 写协议（这才是让源「能用」的完整动作）──
// 只固化不绑定是没用的：模型没有 sourceId 时路由判定根本不读源，
// 标了协议也没人用；删掉源之后下次刷新推导源又冒出来。
{
  const URL2 = 'https://adopt.example.com/v1/chat/completions';
  const KEY2 = 'sk-adopt';
  const ANON2 = anonSourceId('https://adopt.example.com/v1', KEY2);
  fs.writeFileSync(
    path.join(pdir, 'p4.json'),
    JSON.stringify(
      {
        models: [
          { id: 'a1', url: URL2, apiKey: KEY2 },
          { id: 'a2', url: URL2, apiKey: KEY2 },
        ],
      },
      null,
      2,
    ),
  );

  const r = adoptDerivedSource(ANON2);
  ok('接管后 id 不再是 anon-*', !r.sourceId.startsWith('anon-'), r.sourceId);
  eq('接管绑定了 2 个模型', r.bound, 2);
  eq('接管从模型地址读出协议', r.protocols.join(','), 'chat');
  ok('源库里出现接管后的记录', readSources().sources.some((x) => x.id === r.sourceId));

  // 模型真的被绑上了（这是「接管」与「固化」的全部区别）
  const prof = JSON.parse(fs.readFileSync(path.join(pdir, 'p4.json'), 'utf8'));
  eq('两个模型都写入了 sourceId', prof.models.every((m) => m.sourceId === r.sourceId), true);
  eq('模型地址不被改写', prof.models[0].url, URL2);
  eq('模型 Key 不被改写', prof.models[0].apiKey, KEY2);

  // 协议真的写进了源，并且能通过 sourceId 被路由判定读到（闭环验证）
  const src = findSource(r.sourceId);
  eq('源上记录了 chat 协议', effectiveProtocols(src).join(','), 'chat');
  eq('路由能通过 sourceId 读到源的协议', protocolsOfModel({ id: 'a1', sourceId: r.sourceId }).join(','), 'chat');

  ok('接管后 anon 源从列表消失', !listAllSources().some((x) => x.id === ANON2));

  // 重复接管：幂等。绑定后模型的 url/key 没变，指纹算出来还是同一个 anon id，
  // 所以不能靠「指纹存在」判断是否已接管 —— 必须显式看源是不是已实名。
  const again = adoptDerivedSource(ANON2);
  eq('重复接管返回同一条源', again.sourceId, r.sourceId);
  eq('重复接管不再绑定模型', again.bound, 0);
  eq('重复接管不产生第二条记录', readSources().sources.filter((x) => x.id === r.sourceId).length, 1);
}

// ── 14. GUI 接管返回可直接渲染的视图（按钮要立刻从「接管」变「删除」）──
{
  const URL3 = 'https://gui-adopt.example.com/v1/chat/completions';
  const KEY3 = 'sk-gui-adopt';
  const ANON3 = anonSourceId('https://gui-adopt.example.com/v1', KEY3);
  fs.writeFileSync(
    path.join(pdir, 'p5.json'),
    JSON.stringify({ models: [{ id: 'g1', url: URL3, apiKey: KEY3 }] }, null, 2),
  );

  const v = adoptSourceGui(ANON3);
  eq('GUI 接管后 anonymous=false', v.anonymous, false);
  eq('GUI 接管返回绑定数', v.bound, 1);
  eq('GUI 接管返回协议', (v.protocols || []).join(','), 'chat');
  ok('GUI 接管返回的 id 可用于查询', Boolean(findSource(v.id)));
}

// ── 15. 批量接管：一次清空推导源 ──
{
  const URL4 = 'https://bulk.example.com/v1/chat/completions';
  fs.writeFileSync(
    path.join(pdir, 'p6.json'),
    JSON.stringify({ models: [{ id: 'b1', url: URL4, apiKey: 'sk-bulk' }] }, null, 2),
  );
  const before = listDerivedSourceIds().length;
  ok('批量接管前确实还有推导源', before > 0, `实际 ${before}`);

  const r = adoptAllDerived();
  eq('批量接管无失败', r.failed.length, 0);
  ok('批量接管至少接管了 1 个', r.adopted.length > 0);
  eq('批量接管后不再有推导源', listAllSources().filter((x) => x.anonymous).length, 0);

  // 批量接管后，被绑模型的 sourceId 指向的源都存在（不能绑到空气上）
  const prof = JSON.parse(fs.readFileSync(path.join(pdir, 'p6.json'), 'utf8'));
  ok('批量接管写入了 sourceId', Boolean(prof.models[0].sourceId));
  ok('批量接管的 sourceId 可解析', Boolean(findSource(prof.models[0].sourceId)));
}

// ── 16. 删除被引用的源：默认拒绝，--with-models 连模型一起删 ──
// 「源还在、模型也还在用它的地址」时，只删源等于只删了个索引 ——
// 下次刷新它会以推导源的形式回来。所以删除必须能连模型一起删，
// 否则界面上的「删除」对用户永远是假的。
{
  const URL5 = 'https://rm.example.com/v1/chat/completions';
  const KEY5 = 'sk-rm';
  const ANON5 = anonSourceId('https://rm.example.com/v1', KEY5);
  fs.writeFileSync(
    path.join(pdir, 'p7.json'),
    JSON.stringify(
      {
        models: [
          { id: 'r1', url: URL5, apiKey: KEY5 },
          { id: 'r2', url: URL5, apiKey: KEY5 },
          { id: 'keep', url: 'https://keep.example.com/v1/chat/completions', apiKey: 'sk-keep' },
        ],
      },
      null,
      2,
    ),
  );
  const r = adoptDerivedSource(ANON5);
  eq('接管后绑定 2 个模型（第 3 个地址不同，不该被绑）', r.bound, 2);

  // 默认删除：被引用 → 拒绝，并说清有几个
  err = null;
  try {
    removeSource(r.sourceId);
  } catch (e) {
    err = e;
  }
  ok('有模型绑定时默认拒绝删除', err !== null, '静默删除会让模型无源可依');
  ok(
    '拒绝理由包含引用数',
    typeof err?.message === 'string' && /2 个模型/.test(err.message),
    `实际：${err?.message}`,
  );
  ok(
    'hint 指出两条出路（一起删 / 改绑）',
    typeof err?.hint === 'string' && err.hint.includes('一起删除') && err.hint.includes('改绑'),
    `实际：${err?.hint ?? '(无 hint)'}`,
  );

  // 连模型一起删
  const del = removeSource(r.sourceId, { withModels: true });
  eq('连模型一起删：删掉 2 个', del.deletedModels, 2);
  ok('源记录已删除', !readSources().sources.some((x) => x.id === r.sourceId));

  const after = JSON.parse(fs.readFileSync(path.join(pdir, 'p7.json'), 'utf8'));
  eq('同地址的两个模型被删除', after.models.filter((m) => m.id === 'r1' || m.id === 'r2').length, 0);
  eq('其它地址的模型被保留', after.models.filter((m) => m.id === 'keep').length, 1);
  ok('删除后该地址不再以推导源出现（模型也没了）', !listAllSources().some((x) => x.id === ANON5));
}

// ── 17. 同域名不同路径：接管后不能重名 ──
// 推导源的 label 只取 host，而 /v1 与裸域名是两个不同的源。
// 批量接管后列表里出现两个一模一样的名字，用户没法分辨谁是谁。
{
  const U1 = 'https://dup.example.com/v1/chat/completions';
  const U2 = 'https://dup.example.com/chat/completions';
  fs.writeFileSync(
    path.join(pdir, 'p8.json'),
    JSON.stringify(
      {
        models: [
          { id: 'd1', url: U1, apiKey: 'sk-dup-1' },
          { id: 'd2', url: U2, apiKey: 'sk-dup-2' },
        ],
      },
      null,
      2,
    ),
  );

  const r1 = adoptDerivedSource(anonSourceId('https://dup.example.com/v1', 'sk-dup-1'));
  const r2 = adoptDerivedSource(anonSourceId('https://dup.example.com', 'sk-dup-2'));
  ok('两个源都接管成功', Boolean(r1.sourceId) && Boolean(r2.sourceId));
  ok(
    '同域名不同路径的源标签不重复',
    r1.label !== r2.label,
    `两个都叫「${r1.label}」→ 列表里分不清`,
  );
  ok(
    '去重后的标签仍能看出是同一主机',
    r1.label.includes('dup.example.com') && r2.label.includes('dup.example.com'),
    `${r1.label} / ${r2.label}`,
  );
}

// ── 收尾 ──
fs.rmSync(TMP, { recursive: true, force: true });

if (fails.length) {
  console.log(`\n✗ derived-source：${pass} 项通过，${fails.length} 项失败\n`);
  for (const f of fails) console.log(`  ✗ ${f}`);
  process.exit(1);
}
console.log(`✓ derived-source：${pass} 项通过`);
