/**
 * GUI 源管理接口测试。
 *
 * IPC 背后就是这些函数，所以测它们等价于测了「界面点了按钮会发生什么」。
 * 重点：
 *   1. 概览一次返回全部所需数据（源 + 协议判定），界面首屏只需一次调用
 *   2. Key 在界面上永远是脱敏的（不能把明文喷到渲染进程）
 *   3. 添加源 → 判定变化 → 删源 的完整链路
 *   4. 转换规则已下线：概览不带规则，也没有写入口
 *   5. 匿名源（旧数据）在界面上的呈现，以及「改名即固化」的语义
 *
 * 用法：node tests/gui-sources.mjs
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

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-gui-src-'));
const HOME = path.join(TMP, 'home');
const WB = path.join(TMP, 'wb');
process.env.WB_SWITCH_HOME = HOME;
process.env.WB_CONFIG_DIR = WB;
fs.mkdirSync(WB, { recursive: true });
fs.mkdirSync(path.join(HOME, 'targets', 'workbuddy', 'profiles'), { recursive: true });
fs.writeFileSync(path.join(WB, 'models.json'), '[]\n');

const svc = await import(path.join(HERE, '..', 'dist', 'gui', 'service.js'));
const store = await import(path.join(HERE, '..', 'dist', 'sources', 'store.js'));

try {
  // ── 1. 空状态：概览结构完整，界面不会崩 ──
  {
    const ov = svc.getSourcesOverview();
    ok('空状态返回 sources 数组', Array.isArray(ov.sources));
    ok('空状态返回 summary', Boolean(ov.summary));
    ok('概览不再携带规则表（页已下线）', ov.rules === undefined);
  }

  // ── 2. 添加源（跳过嗅探），Key 必须脱敏 ──
  let chatSrc;
  {
    const r = await svc.addSourceGui({
      baseUrl: 'https://chatonly.example.com/v1',
      apiKey: 'sk-verysecretkey12345',
      label: 'chat 专用',
      sniff: false,
    });
    chatSrc = r.source;
    ok('添加源返回完整视图', Boolean(chatSrc.id && chatSrc.label), JSON.stringify(chatSrc));
    ok('返回的 Key 已脱敏', chatSrc.maskedKey && !chatSrc.maskedKey.includes('verysecretkey'), chatSrc.maskedKey);
    ok('标记为有 Key', chatSrc.hasKey === true);

    // 明文绝不能出现在概览里（渲染进程拿不到原始 Key）
    const ov = svc.getSourcesOverview();
    const dump = JSON.stringify(ov);
    ok('概览 JSON 里不含明文 Key', !dump.includes('verysecretkey12345'), '明文泄露到渲染进程');
  }

  // ── 3. 标记协议后，判定矩阵正确 ──
  {
    const d = store.readSources();
    d.sources.find((s) => s.id === chatSrc.id).protocolSupport = [
      { protocol: 'chat', source: 'declared', at: new Date().toISOString() },
    ];
    store.writeSources(d);

    const ov = svc.getSourcesOverview();
    const v = ov.sources.find((s) => s.id === chatSrc.id);
    ok('协议标记反映到界面', v.protocols.join('/') === 'chat', JSON.stringify(v.protocols));
    ok('chat 判定为原生', v.modes.chat === '原生', v.modes.chat);
    ok('responses 判定为可转换', v.modes.responses.startsWith('转换'), v.modes.responses);
    ok('gemini 判定为不可用（无规则无转换器）', v.modes.gemini === '不可用', v.modes.gemini);
    ok('协议已标记时不再是 stale', v.stale === false, String(v.stale));
  }

  // ── 4. 诊断接口：解释「为什么用不了」 ──
  {
    const diag = svc.protocolDiagnostics('gemini');
    const row = diag.rows.find((r) => r.id === chatSrc.id);
    ok('诊断返回该源', Boolean(row), JSON.stringify(diag.rows));
    ok('诊断说明为 blocked', row.mode === 'blocked', row.mode);
    ok('诊断给出可读原因', typeof row.reason === 'string' && row.reason.length > 0, row.reason);
  }

  // ── 5. 转换规则已整块移除：概览不带规则、GUI 无写入口 ──
  {
    const ov = svc.getSourcesOverview();
    ok('概览不再返回转换规则', ov.rules === undefined, JSON.stringify(Object.keys(ov)));
    ok('GUI 无 upsertRuleGui', typeof svc.upsertRuleGui === 'undefined');
    ok('GUI 无 setRuleEnabledGui', typeof svc.setRuleEnabledGui === 'undefined');
    ok('GUI 无 removeRuleGui', typeof svc.removeRuleGui === 'undefined');
    // 判定仍按内置规则：chat→gemini 没有转换器 → 不可用
    const v = ov.sources.find((s) => s.id === chatSrc.id);
    ok('chat→gemini 判不可用（无内置转换）', v.modes.gemini === '不可用', v.modes.gemini);
  }

  // ── 6. 强制协议：压过嗅探结果 ──
  {
    svc.setSourceProtocolGui(chatSrc.id, 'responses');
    const ov = svc.getSourcesOverview();
    const v = ov.sources.find((s) => s.id === chatSrc.id);
    ok('强制协议生效', v.protocols.join('/') === 'responses', JSON.stringify(v.protocols));
    ok('界面显示强制标记', v.preferredProtocol === 'responses', String(v.preferredProtocol));
    ok('强制后 responses 判为原生', v.modes.responses === '原生', v.modes.responses);

    // 恢复自动
    svc.setSourceProtocolGui(chatSrc.id, null);
    const v2 = svc.getSourcesOverview().sources.find((s) => s.id === chatSrc.id);
    ok('清除强制后回到标记值', v2.protocols.join('/') === 'chat', JSON.stringify(v2.protocols));
  }

  // ── 7. 匿名源（旧数据）的界面呈现 ──
  {
    fs.writeFileSync(
      path.join(HOME, 'targets', 'workbuddy', 'profiles', 'legacy.json'),
      JSON.stringify({
        name: 'legacy',
        models: [{ id: 'old-m', url: 'https://legacy.example.com/v1/chat/completions', apiKey: 'sk-legacy' }],
      }),
    );
    const ov = svc.getSourcesOverview();
    const anon = ov.sources.find((s) => s.baseUrl === 'https://legacy.example.com/v1');
    ok('旧数据的匿名源出现在界面', Boolean(anon), JSON.stringify(ov.sources.map((s) => s.baseUrl)));
    ok('标记为推导源（界面显示「推导」标签）', anon?.anonymous === true);
    ok('未标记协议时所有协议显示「未标记（直试）」', anon?.modes.chat === '未标记（直试）', anon?.modes.chat);

    // 编辑匿名源 = 固化（生成实名源）
    const fixed = svc.updateSourceGui(anon.id, { label: '固化后的源' });
    ok('编辑匿名源后变成实名源', fixed.anonymous === false, JSON.stringify({ id: fixed.id, anon: fixed.anonymous }));
    ok('固化后名称生效', fixed.label === '固化后的源', fixed.label);
  }

  // ── 8. 删除保护：被模型引用的源不可删 ──
  {
    const src = store.upsertSource({ baseUrl: 'https://inuse.example.com/v1', apiKey: 'k' });
    fs.writeFileSync(
      path.join(HOME, 'targets', 'workbuddy', 'profiles', 'uses.json'),
      JSON.stringify({
        name: 'uses',
        models: [{ id: 'm1', sourceId: src.id, url: 'https://inuse.example.com/v1/chat/completions', apiKey: 'k' }],
      }),
    );
    let msg = '';
    try {
      svc.removeSourceGui(src.id);
    } catch (err) {
      msg = err.message;
    }
    ok('被引用的源删除被拒', msg.includes('引用'), msg);

    // 未被引用的可正常删除
    const free = store.upsertSource({ baseUrl: 'https://free.example.com/v1', apiKey: 'k2' });
    const r = svc.removeSourceGui(free.id);
    ok('未被引用的源可删除', typeof r.label === 'string', JSON.stringify(r));
    ok('删除后不在概览里', !svc.getSourcesOverview().sources.some((s) => s.id === free.id));
  }

  // ── 9. 非法输入的处理（界面表单校验的兜底） ──
  {
    let threw = false;
    try {
      await svc.addSourceGui({ baseUrl: '', apiKey: 'k', sniff: false });
    } catch {
      threw = true;
    }
    ok('空地址被拒绝', threw);

    threw = false;
    try {
      await svc.addSourceGui({ baseUrl: 'not-a-url', apiKey: 'k', sniff: false });
    } catch {
      threw = true;
    }
    ok('非 http(s) 地址被拒绝', threw);
  }

  // ── 10. 模型 ↔ 源 绑定（界面上的「跟随源」标签与引用查询）──
  {
    const { saveProfile, loadProfile } = await import(path.join(HERE, '..', 'dist', 'profiles.js'));
    const srcBind = store.upsertSource({ baseUrl: 'https://bind.example.com/v1', apiKey: 'sk-bind-key', label: '绑定测试源' });

    saveProfile(WB, {
      name: 'bindprof',
      models: [
        { id: 'b1', name: 'b1', url: 'https://old/v1', apiKey: 'sk-old' },
        { id: 'b2', name: 'b2', url: 'https://old2/v1', apiKey: 'sk-old2' },
      ],
    });

    // 只绑定 b1
    const r = svc.bindModelsGui('bindprof', ['b1'], srcBind.id);
    ok('绑定计数正确', r.bound === 1, JSON.stringify(r));

    const prof = loadProfile(WB, 'bindprof');
    ok('b1 已带 sourceId', prof.models[0].sourceId === srcBind.id, JSON.stringify(prof.models[0].sourceId));
    ok('b1 的 url 已物化为源地址', prof.models[0].url === 'https://bind.example.com/v1/chat/completions', prof.models[0].url);
    ok('b1 的 Key 已物化为源 Key', prof.models[0].apiKey === 'sk-bind-key', prof.models[0].apiKey);
    ok('b2 未受影响', !prof.models[1].sourceId && prof.models[1].apiKey === 'sk-old2', JSON.stringify(prof.models[1]));

    // ModelView 要能显示「跟随源」
    const detail = svc.getProfile('bindprof');
    const v1 = detail.models.find((m) => m.id === 'b1');
    ok('ModelView 带 sourceId', v1.sourceId === srcBind.id);
    ok('ModelView 带源名（界面显示「跟随源 X」）', v1.sourceLabel === '绑定测试源', String(v1.sourceLabel));
    ok('ModelView 未标失效', !v1.sourceMissing);
    const v2 = detail.models.find((m) => m.id === 'b2');
    ok('未绑定模型没有 sourceId', !v2.sourceId);

    // 引用查询
    const b = svc.getBindingsGui();
    const mine = b.bindings.filter((x) => x.sourceId === srcBind.id);
    ok('引用列表包含 b1', mine.some((x) => x.modelId === 'b1'), JSON.stringify(mine));
    ok('引用列表不含 b2', !mine.some((x) => x.modelId === 'b2'));

    // 解绑：sourceId 消失但 url/key 保留
    const r2 = svc.bindModelsGui('bindprof', ['b1'], null);
    ok('解绑计数正确', r2.unbound === 1, JSON.stringify(r2));
    const prof2 = loadProfile(WB, 'bindprof');
    ok('解绑后 sourceId 消失', !prof2.models[0].sourceId, JSON.stringify(prof2.models[0]));
    ok('解绑后 Key 仍保留（不静默清空）', Boolean(prof2.models[0].apiKey), JSON.stringify(prof2.models[0]));

    // 失效绑定：源删掉后 ModelView 应标出来。
    // 注意：不能直接 removeSource —— 有引用时会被拒绝（这本身是正确行为）。
    // 真实场景是「快照里留了旧 sourceId，但源早已被删」，这里直接构造该状态。
    svc.bindModelsGui('bindprof', ['b1'], srcBind.id);    {
      const p = loadProfile(WB, 'bindprof');
      // 先把引用摘掉（模拟用户在某处手工清掉了引用），再删源
      const cleared = p.models.map((m) => ({ ...m, sourceId: 'ghost-source-id' }));
      saveProfile(WB, { ...p, models: cleared });
      // 现在源可以删了（已无引用）
      store.removeSource(srcBind.id);
    }
    const detail2 = svc.getProfile('bindprof');
    const vv = detail2.models.find((m) => m.id === 'b1');
    ok('源删除后 ModelView 标记失效', vv.sourceMissing === true, JSON.stringify({ id: vv.sourceId, missing: vv.sourceMissing }));
    ok('失效绑定出现在绑定总览', svc.getBindingsGui().orphanCount >= 1, String(svc.getBindingsGui().orphanCount));
  }

  // ── 11. 绑定必须校验源真实存在（防止写进永远解析不到的 sourceId）──
  {
    const { loadProfile } = await import(path.join(HERE, '..', 'dist', 'profiles.js'));
    // 先确保 b2 处于干净状态（前面的用例给它写过 ghost-source-id）
    const before = loadProfile(WB, 'bindprof');
    const snapshotBefore = JSON.stringify(before.models);

    let msg = '';
    try {
      svc.bindModelsGui('bindprof', ['b2'], 'not-exist-source');
    } catch (err) {
      msg = err.message;
    }
    ok('绑定不存在的源被拒绝', msg.includes('不存在'), msg);

    // 关键：抛错时不应留下任何改动（不是"改了再回滚"，而是根本没写）
    const after = loadProfile(WB, 'bindprof');
    ok('拒绝后快照完全未变', JSON.stringify(after.models) === snapshotBefore, JSON.stringify(after.models));
  }

  // ── 12. 推导源（anon-*）不可作为绑定目标 ──
  // 它由模型自身的 url+key 反推而来，绑上去等于"引用自己"：
  // 模型 url 一变该源就消失，绑定立刻失效。
  {
    const { loadProfile, saveProfile } = await import(path.join(HERE, '..', 'dist', 'profiles.js'));
    saveProfile(WB, {
      name: 'anonprof',
      models: [{ id: 'am', name: 'am', url: 'https://anon-target.example.com/v1/chat/completions', apiKey: 'AK' }],
    });
    const anon = store.listAllSources().find((s) => s.anonymous);
    ok('存在推导源可测', Boolean(anon), '未找到匿名源');

    let msg = '';
    try {
      svc.bindModelsGui('anonprof', ['am'], anon.id);
    } catch (err) {
      msg = err.message;
    }
    ok('绑定推导源被拒绝', msg.includes('推导'), msg);

    const p = loadProfile(WB, 'anonprof');
    ok('拒绝后未写入 sourceId', !p.models[0].sourceId, JSON.stringify(p.models[0]));
  }

  // ── 13. suggestConnection 取「多数派」凭据，不是第一条 ──
  // 真实事故：OpenCode 源 81 个模型里 79 个是新 key，头两个还是旧 key。
  // 取第一条 → 把已失效的旧 key 填进「从网关追加模型」面板 → 401「密钥无效」，
  // 而界面上显示的 key 与用户以为的完全不是同一个，极难自查。
  {
    const { loadProfile, saveProfile } = await import(path.join(HERE, '..', 'dist', 'profiles.js'));
    const URL_ = 'https://mix.example.com/v1/chat/completions';
    const OLD = 'sk-OLDkey0000000000000000000000000000000000000000000000';
    const NEW = 'oc_sk_NEWkey1111111111111111111111111111111';
    saveProfile(WB, {
      name: 'mixkey',
      models: [
        // 头部两条是旧 key
        { id: 'a', name: 'a', url: URL_, apiKey: OLD },
        { id: 'b', name: 'b', url: URL_, apiKey: OLD },
        // 尾部五条是新 key（多数派）
        ...['c', 'd', 'e', 'f', 'g'].map((id) => ({ id, name: id, url: URL_, apiKey: NEW })),
      ],
    });

    const s = svc.suggestConnection('mixkey');
    ok('带入的是多数派 key（新），不是第一条（旧）', s?.apiKey === NEW, `拿到：${s?.apiKey?.slice(0, 10)}…`);
    ok('带入的 url 正确', s?.url === URL_, s?.url);

    // 全一致时应保持原样（不能因为加了计数就改坏正常情况）
    saveProfile(WB, {
      name: 'samekey',
      models: ['x', 'y', 'z'].map((id) => ({ id, name: id, url: URL_, apiKey: NEW })),
    });
    const s2 = svc.suggestConnection('samekey');
    ok('key 全一致时结果不变', s2?.apiKey === NEW && s2?.url === URL_, JSON.stringify(s2));

    // 单条也能取到（退化为原行为）
    saveProfile(WB, {
      name: 'onekey',
      models: [{ id: 'only', name: 'only', url: URL_, apiKey: OLD }],
    });
    const s3 = svc.suggestConnection('onekey');
    ok('只有一个模型时照常带入', s3?.apiKey === OLD, JSON.stringify(s3));

    // 没有 url+key 的源返回 null，界面走「手工填写」分支
    saveProfile(WB, { name: 'nokey', models: [{ id: 'n', name: 'n', url: URL_, apiKey: '' }] });
    const s4 = svc.suggestConnection('nokey');
    ok('无可用凭据时返回 null（界面提示手工填写）', s4 === null, JSON.stringify(s4));

    // 不同 url 各自计数：不能把 url A 的 key 配到 url B 上
    saveProfile(WB, {
      name: 'twourl',
      models: [
        { id: 'p', name: 'p', url: 'https://a.example.com/v1/chat/completions', apiKey: NEW },
        { id: 'q', name: 'q', url: 'https://b.example.com/v1/chat/completions', apiKey: OLD },
        { id: 'r', name: 'r', url: 'https://b.example.com/v1/chat/completions', apiKey: OLD },
      ],
    });
    const s5 = svc.suggestConnection('twourl');
    ok(
      '按 url+key 成对计数，不混搭',
      s5?.url === 'https://b.example.com/v1/chat/completions' && s5?.apiKey === OLD,
      JSON.stringify(s5),
    );
  }
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}

if (fails.length) {
  console.error(fails.map((f) => `✗ ${f}`).join('\n'));
  process.exitCode = 1;
}
console.log(`gui-sources: ${pass} 项通过${process.exitCode ? '（有失败）' : ''}`);
