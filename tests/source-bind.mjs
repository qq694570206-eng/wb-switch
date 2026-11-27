/**
 * 源绑定（sourceId）与物化测试。
 *
 * 这是源管理层「真正起作用」的证明：改一处 Key，所有绑定模型跟着变。
 * 同时必须证明旧数据零影响 —— 没绑定的模型一个字节都不该变。
 *
 * 覆盖：
 *   1. 物化：sourceId → 真实 url/apiKey
 *   2. 改 Key 后所有绑定模型自动跟随（源管理层的核心价值）
 *   3. 旧数据（无 sourceId）原样返回，连 url/key 都不重算
 *   4. 源丢失时模型不被清空，只告警（不能因为删源就让模型消失）
 *   5. 解绑保留当前 url/key 作为独立配置（不静默清空）
 *   6. 写入目标前发生物化，且 sourceId 不会泄漏给客户端配置
 *   7. 引用统计与失效绑定检查
 *
 * 用法：node tests/source-bind.mjs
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

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-bind-'));
const HOME = path.join(TMP, 'home');
const WB = path.join(TMP, 'wb');
process.env.WB_SWITCH_HOME = HOME;
process.env.WB_CONFIG_DIR = WB;
fs.mkdirSync(WB, { recursive: true });
fs.mkdirSync(path.join(HOME, 'targets', 'workbuddy', 'profiles'), { recursive: true });
fs.writeFileSync(path.join(WB, 'models.json'), '[]\n');

const store = await import(path.join(HERE, '..', 'dist', 'sources', 'store.js'));
const bind = await import(path.join(HERE, '..', 'dist', 'sources', 'bind.js'));
const { applyProfileToTarget } = await import(path.join(HERE, '..', 'dist', 'targets', 'apply.js'));
const { WorkBuddyTarget } = await import(path.join(HERE, '..', 'dist', 'targets', 'workbuddy.js'));

try {
  // ── 1. 物化：sourceId 解析成真实 url/key ──
  const src = store.upsertSource({ baseUrl: 'https://api.deepseek.com/v1', apiKey: 'sk-real-key', label: '深度求索' });
  // 标记协议 chat：写入层会拒绝「协议未知」的模型（无法判断直连还是转换），
  // 而本测试关心的是「物化后 sourceId 不泄漏 + 用源的地址和 Key」。
  store.setPreferredProtocol(src.id, 'chat');
  {
    const models = [
      { id: 'ds-chat', name: 'ds-chat', sourceId: src.id, url: 'https://stale.example.com/v1/chat/completions', apiKey: 'sk-stale' },
      { id: 'legacy', name: 'legacy', url: 'https://legacy.example.com/v1/chat/completions', apiKey: 'sk-legacy' },
    ];
    const r = bind.materializeModels(models);

    ok('绑定模型被解析成源地址', r.models[0].url === 'https://api.deepseek.com/v1/chat/completions', r.models[0].url);
    ok('绑定模型被解析成源 Key', r.models[0].apiKey === 'sk-real-key', r.models[0].apiKey);
    ok('resolvedCount 正确', r.resolvedCount === 1, String(r.resolvedCount));
    ok('旧数据 url 原样保留', r.models[1].url === 'https://legacy.example.com/v1/chat/completions');
    ok('旧数据 Key 原样保留', r.models[1].apiKey === 'sk-legacy');
    ok('无告警', r.warnings.length === 0, JSON.stringify(r.warnings));
  }

  // ── 2. 核心价值：改 Key 后所有绑定模型跟着变 ──
  {
    store.upsertSource({ id: src.id, baseUrl: 'https://api.deepseek.com/v1', apiKey: 'sk-rotated-key' });
    const models = [
      { id: 'a', sourceId: src.id },
      { id: 'b', sourceId: src.id },
      { id: 'c', sourceId: src.id },
    ];
    const r = bind.materializeModels(models);
    ok('三个模型全部拿到新 Key', r.models.every((m) => m.apiKey === 'sk-rotated-key'), JSON.stringify(r.models.map((m) => m.apiKey)));
    ok('三处 Key 只改了一处（源里那份）', r.resolvedCount === 3, String(r.resolvedCount));
  }

  // ── 3. 源丢失：模型保留原配置 + 告警，不静默清空 ──
  {
    const models = [{ id: 'ghost', url: 'https://keep.example.com/v1/chat/completions', apiKey: 'sk-keep', sourceId: 'deleted-source' }];
    const r = bind.materializeModels(models);
    ok('源丢失时模型仍在', r.models.length === 1);
    ok('源丢失时 url 保留原值（不被清空）', r.models[0].url === 'https://keep.example.com/v1/chat/completions', r.models[0].url);
    ok('源丢失时 Key 保留原值', r.models[0].apiKey === 'sk-keep');
    ok('源丢失时产生告警', r.warnings.length === 1 && r.warnings[0].sourceId === 'deleted-source', JSON.stringify(r.warnings));
  }

  // ── 4. 解绑：保留当前 url/key 作为独立配置 ──
  {
    const bound = bind.bindModelToSource({ id: 'x', name: 'x' }, src.id);
    ok('绑定后带 sourceId', bound.sourceId === src.id);
    const unbound = bind.bindModelToSource(bound, null);
    ok('解绑后 sourceId 消失', !('sourceId' in unbound), JSON.stringify(unbound));
    ok('解绑后 url 仍可用（不静默清空）', Boolean(unbound.url), JSON.stringify(unbound));
    ok('解绑后 Key 仍可用', Boolean(unbound.apiKey));
  }

  // ── 5. 写入目标：发生物化，且 sourceId 不泄漏给客户端 ──
  {
    const target = new WorkBuddyTarget(WB);
    const profile = {
      name: 'bound-profile',
      models: [
        { id: 'm1', name: 'm1', sourceId: src.id, url: 'https://stale/v1', apiKey: 'sk-stale' },
        // m2 刻意不绑源：验证「未绑定条目原样写盘」。带 wireProtocol 是因为
        // 写入层拒绝协议未知的模型（否则它会因缺协议信息而被挡下）。
        { id: 'm2', name: 'm2', url: 'https://plain.example.com/v1/chat/completions', apiKey: 'sk-plain', wireProtocol: 'chat' },
      ],
    };
    applyProfileToTarget({ target, root: WB, profile, mode: 'switch' });

    const written = JSON.parse(fs.readFileSync(path.join(WB, 'models.json'), 'utf8'));
    const m1 = written.find((m) => m.id === 'm1');
    const m2 = written.find((m) => m.id === 'm2');

    ok('写盘后 m1 用的是源地址', m1.url === 'https://api.deepseek.com/v1/chat/completions', m1.url);
    ok('写盘后 m1 用的是源 Key（已轮换）', m1.apiKey === 'sk-rotated-key', m1.apiKey);
    ok('m2（未绑定）原样写盘', m2.url === 'https://plain.example.com/v1/chat/completions' && m2.apiKey === 'sk-plain', JSON.stringify(m2));

    // 关键：客户端配置里不该出现 sourceId（它们不认识这个字段）
    ok(
      'sourceId 未泄漏到客户端配置',
      !JSON.stringify(written).includes('"sourceId"'),
      'sourceId 被写进了 models.json',
    );
  }

  // ── 6. 引用统计 ──
  {
    const snaps = [
      { target: 'workbuddy', profile: 'p1', models: [{ id: 'a', sourceId: src.id }, { id: 'b', sourceId: src.id }] },
      { target: 'codex', profile: 'p2', models: [{ id: 'c', sourceId: src.id }] },
      { target: 'workbuddy', profile: 'p3', models: [{ id: 'd' }] },
    ];
    const u = bind.sourceUsage(src.id, snaps);
    ok('引用总数正确', u.total === 3, String(u.total));
    ok('按快照分组正确', u.byProfile.length === 2, JSON.stringify(u.byProfile));
    ok('分组里带模型名', u.byProfile[0].models.includes('a'), JSON.stringify(u.byProfile[0]));

    const orphans = bind.findOrphanBindings(snaps);
    ok('无失效绑定', orphans.length === 0, JSON.stringify(orphans));

    const withGhost = [...snaps, { target: 'workbuddy', profile: 'p4', models: [{ id: 'e', sourceId: 'gone' }] }];
    const o2 = bind.findOrphanBindings(withGhost);
    ok('能发现失效绑定', o2.length === 1 && o2[0].sourceId === 'gone', JSON.stringify(o2));
  }

  // ── 7. 不是所有字段都被源覆盖（模型自身属性保留）──
  {
    const models = [
      {
        id: 'rich',
        sourceId: src.id,
        supportsToolCall: true,
        maxInputTokens: 128000,
        wireProtocol: 'responses',
        url: 'https://stale/v1',
        apiKey: 'sk-stale',
      },
    ];
    const r = bind.materializeModels(models);
    ok('supportsToolCall 保留', r.models[0].supportsToolCall === true);
    ok('maxInputTokens 保留', r.models[0].maxInputTokens === 128000);
    ok('wireProtocol 保留', r.models[0].wireProtocol === 'responses');
    ok('url 被覆盖', r.models[0].url.includes('deepseek.com'));
  }

  // ── 8. 空 sourceId / 空白字符串按「未绑定」处理 ──
  {
    const models = [
      { id: 'blank', sourceId: '   ', url: 'https://keep/v1', apiKey: 'sk-k' },
      { id: 'empty', sourceId: '', url: 'https://keep2/v1', apiKey: 'sk-k2' },
    ];
    const r = bind.materializeModels(models);
    ok('空白 sourceId 视为未绑定', r.resolvedCount === 0, String(r.resolvedCount));
    ok('空白 sourceId 的 url 不变', r.models[0].url === 'https://keep/v1');
  }
  // ── 9. WorkBuddy 的 switchTo 路径也必须物化（独立的第二条写盘路径）──
  // 这是个真实踩到的坑：applyProfileToTarget 里做了物化，但 WB 走 switchTo，
  // 结果 models.json 里漏进了 sourceId，且回读校验还因为拿快照比对而误报「不一致」。
  {
    const { saveProfile, loadProfile } = await import(path.join(HERE, '..', 'dist', 'profiles.js'));
    const { switchTo } = await import(path.join(HERE, '..', 'dist', 'switcher.js'));

    const snapName = 'wb-path';
    saveProfile(WB, {
      name: snapName,
      models: [{ id: 'wb-m1', name: 'wb-m1', url: 'https://stale/v1', apiKey: 'sk-stale', sourceId: src.id }],
    });

    const r = switchTo(snapName, { configDir: WB, backup: false });
    ok('switchTo 成功（回读校验不再误报）', Boolean(r), 'switchTo 抛错');

    const onDisk = JSON.parse(fs.readFileSync(path.join(WB, 'models.json'), 'utf8'));
    ok('WB 写盘后 url 来自源', onDisk[0].url === 'https://api.deepseek.com/v1/chat/completions', onDisk[0].url);
    ok('WB 写盘后 Key 来自源（已轮换）', onDisk[0].apiKey === 'sk-rotated-key', onDisk[0].apiKey);
    ok('WB 写盘后不含 sourceId', !('sourceId' in onDisk[0]), JSON.stringify(onDisk[0]));

    // 源快照本身必须保留 sourceId，否则绑定关系丢失
    const snap = loadProfile(WB, snapName);
    ok('源快照保留 sourceId（绑定不丢）', snap.models[0].sourceId === src.id, JSON.stringify(snap.models[0]));
  }
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}

if (fails.length) {
  console.error(fails.map((f) => `✗ ${f}`).join('\n'));
  process.exitCode = 1;
}
console.log(`source-bind: ${pass} 项通过${process.exitCode ? '（有失败）' : ''}`);
