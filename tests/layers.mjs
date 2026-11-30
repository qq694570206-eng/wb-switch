/**
 * 分层边界测试（源管理层 + 转换层）。
 *
 * 这不是「行为测试」，而是**架构约束测试**：把几个不能破坏的边界写成断言，
 * 防止后续改动悄悄把层次搅在一起。比写在文档里可靠得多。
 *
 * 钉死的边界：
 *   1. 转换层（translate/）不得 import 模型组（combo/routes/appender/sequence）
 *   2. 源管理层（sources/store、sources/types）不得 import 模型组与网关
 *   3. 模型组层不得 import 转换层（它不该感知协议）
 *   4. 旧数据（无协议标记）必须判为 native 放行 —— 零行为变更的命门
 *   5. 有协议的源 + 不匹配 + 无规则 → blocked（而不是静默直试）
 *   6. 规则 scope 的优先级与显式禁用
 *
 * 用法：node tests/layers.mjs
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, '..', 'src');

let pass = 0;
const fails = [];
function ok(label, cond, detail = '') {
  if (cond) {
    pass++;
    return;
  }
  fails.push(detail ? `${label}\n    ${detail}` : label);
}

// ─────────── 1. 静态依赖检查（读源码，不执行）───────────
function importsOf(relPath) {
  const text = fs.readFileSync(path.join(SRC, relPath), 'utf8');
  const out = [];
  const re = /(?:import|export)[\s\S]*?from\s+['"]([^'"]+)['"]/g;
  let m;
  while ((m = re.exec(text))) out.push(m[1]);
  return out;
}

const MODEL_GROUP = ['combo.js', 'appender.js', 'gateway/routes.js', 'gateway/sequence.js', 'switcher.js'];

for (const f of ['translate/rules.ts']) {
  const imps = importsOf(f);
  const bad = imps.filter((i) => MODEL_GROUP.some((g) => i.endsWith(g)));
  ok(`转换层 ${f} 不 import 模型组`, bad.length === 0, `违规：${bad.join(', ')}`);
}

for (const f of ['sources/store.ts', 'sources/types.ts']) {
  const imps = importsOf(f);
  const bad = imps.filter((i) => MODEL_GROUP.some((g) => i.endsWith(g)) || i.includes('gateway/server'));
  ok(`源管理层 ${f} 不 import 模型组/网关服务`, bad.length === 0, `违规：${bad.join(', ')}`);
}

for (const f of ['combo.ts', 'appender.ts', 'gateway/routes.ts']) {
  const imps = importsOf(f);
  const bad = imps.filter((i) => i.includes('translate/') || i.includes('sources/select') || i.includes('sources/sniff'));
  ok(`模型组 ${f} 不 import 转换层/选源（不该感知协议）`, bad.length === 0, `违规：${bad.join(', ')}`);
}

// 模型组允许 import sources/store（只做数据解析），但不许 import 决策模块
{
  const imps = importsOf('gateway/routes.ts');
  const usesStore = imps.some((i) => i.includes('sources/store'));
  ok('模型组只通过 sources/store 取数据（不做协议决策）', usesStore, '未使用 store');
}

// ─────────── 2. 运行时行为 ───────────
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-layers-'));
const HOME = path.join(TMP, 'home');
const WB = path.join(TMP, 'wb');
process.env.WB_SWITCH_HOME = HOME;
process.env.WB_CONFIG_DIR = WB;
fs.mkdirSync(WB, { recursive: true });
fs.mkdirSync(path.join(HOME, 'targets', 'workbuddy', 'profiles'), { recursive: true });
fs.writeFileSync(path.join(WB, 'models.json'), '[]\n');

const store = await import(path.join(HERE, '..', 'dist', 'sources', 'store.js'));
const select = await import(path.join(HERE, '..', 'dist', 'sources', 'select.js'));
const rules = await import(path.join(HERE, '..', 'dist', 'translate', 'rules.js'));

try {
  // ── 3. 旧数据兼容：无任何协议标记 → native 放行 ──
  {
    // 造一个老式 profile（只有 url/apiKey，没有 sourceId、没有任何协议标记）
    fs.writeFileSync(
      path.join(HOME, 'targets', 'workbuddy', 'profiles', 'legacy.json'),
      JSON.stringify({
        name: 'legacy',
        models: [
          { id: 'old-model', url: 'https://legacy.example.com/v1/chat/completions', apiKey: 'sk-old' },
          { id: 'old-model-2', url: 'https://legacy.example.com/v1/chat/completions', apiKey: 'sk-old' },
        ],
      }),
    );
    const all = store.listAllSources();
    const legacy = all.find((s) => s.baseUrl === 'https://legacy.example.com/v1');
    ok('旧数据能推导出匿名源', Boolean(legacy), JSON.stringify(all.map((s) => s.baseUrl)));
    ok('同一 url+key 的多个模型归并成一个源', all.filter((s) => s.baseUrl === 'https://legacy.example.com/v1').length === 1);
    ok('匿名源标记 derived', legacy?.anonymous === true);

    const v = select.judgeSource(legacy, 'responses');
    ok('旧源（无标记）+ responses → native 放行（零行为变更命门）', v.mode === 'native', JSON.stringify(v));
    ok('旧源判定理由是「未标记协议」', v.reason.includes('未标记'), v.reason);
  }

  // ── 4. 有标记且不匹配、无规则 → blocked ──
  {
    const src = store.upsertSource({
      id: undefined,
      baseUrl: 'https://chatonly.example.com/v1',
      apiKey: 'sk-c',
      label: 'chat-only',
    });
    // 手动写一个只有 chat 的标记
    const data = store.readSources();
    const rec = data.sources.find((s) => s.id === src.id);
    rec.protocolSupport = [{ protocol: 'chat', source: 'sniffed', at: new Date().toISOString() }];
    store.writeSources(data);

    const s = store.findSource(src.id);
    // responses→chat 是内置规则，所以应为 convertible
    const v1 = select.judgeSource(s, 'responses');
    ok('chat-only 源 + responses → convertible（内置规则）', v1.mode === 'convertible', JSON.stringify(v1));
    ok('convertible 时 upstreamProtocol 是 chat', v1.upstreamProtocol === 'chat', JSON.stringify(v1));

    // anthropic 现在有内置规则 + 已实现的转换器 → convertible
    const v2 = select.judgeSource(s, 'anthropic');
    ok('chat-only 源 + anthropic → convertible（chat→anthropic 已实现）', v2.mode === 'convertible', JSON.stringify(v2));

    // gemini 既无规则也无转换器 → blocked
    const v2b = select.judgeSource(s, 'gemini');
    ok('chat-only 源 + gemini → blocked（无规则且无转换器）', v2b.mode === 'blocked', JSON.stringify(v2b));

    // strict 模式：即使有内置规则也不许转
    const v3 = select.judgeSource(s, 'responses', { strict: true });
    ok('strict 模式下 convertible 变 blocked', v3.mode === 'blocked', JSON.stringify(v3));
  }

  // ── 5. 规则表：锁定为内置，只读 ──
  {
    const style = rules.readRules();
    ok('内置规则可读', style.rules.some((r) => r.id === 'builtin-responses-chat'));
    ok(
      '规则表只有内置 4 条',
      style.rules.length === 4 && style.rules.every((r) => r.id.startsWith('builtin-')),
      `${style.rules.length} 条`,
    );
    // 「转换规则整块去掉」后不应再有任何运行时写入口
    ok('没有 upsertRule 写入口', typeof rules.upsertRule === 'undefined');
    ok('没有 setRuleEnabled 写入口', typeof rules.setRuleEnabled === 'undefined');
    ok('没有 removeRule 写入口', typeof rules.removeRule === 'undefined');
    ok('没有 writeRules 写入口', typeof rules.writeRules === 'undefined');

    ok('内置 chat→anthropic 允许', rules.canTranslate(style, 'chat', 'anthropic') === true);
    ok('内置 responses→chat 允许', rules.canTranslate(style, 'responses', 'chat') === true);
    ok('responses→anthropic 无内置规则 → 拒绝', rules.canTranslate(style, 'responses', 'anthropic') === false);

    // 分级判定仍是 allow.pickRule 的纯函数能力（不经文件、也无用户入口）
    const src = store.upsertSource({ baseUrl: 'https://r1.example.com/v1', apiKey: 'k1' });
    const denyRules = [
      { id: 'g', from: 'chat', to: 'anthropic', enabled: true, scope: { kind: 'global' } },
      { id: 's', from: 'chat', to: 'anthropic', enabled: false, scope: { kind: 'source', sourceId: src.id } },
    ];
    const withDeny = rules.readRules();
    withDeny.rules = denyRules;
    ok('源级禁用覆盖全局允许', rules.canTranslate(withDeny, 'chat', 'anthropic', src.id) === false);
    ok('其它源不受该禁用影响', rules.canTranslate(withDeny, 'chat', 'anthropic', 'other-id') === true);
  }

  // ── 6. 凭据分离：源实体不存明文 ──
  {
    const src = store.upsertSource({ baseUrl: 'https://secret.example.com/v1', apiKey: 'sk-super-secret' });
    const file = JSON.parse(fs.readFileSync(path.join(HOME, 'sources', 'sources.json'), 'utf8'));
    const rec = file.sources.find((s) => s.id === src.id);
    ok('sources.json 里不出现明文 Key', !JSON.stringify(file).includes('sk-super-secret'), '明文泄露');
    ok('源实体用 apiKeyRef 指向凭据库', typeof rec.apiKeyRef === 'string' && rec.apiKeyRef.length > 0);
    const solved = store.materialize(rec);
    ok('凭据库能解出正确 Key', solved.apiKey === 'sk-super-secret', solved.apiKey);
  }

  // ── 7. 有引用的源拒绝删除 ──
  {
    const src = store.upsertSource({ baseUrl: 'https://used.example.com/v1', apiKey: 'k2' });
    fs.writeFileSync(
      path.join(HOME, 'targets', 'workbuddy', 'profiles', 'uses-src.json'),
      JSON.stringify({
        name: 'uses-src',
        models: [{ id: 'm1', sourceId: src.id, url: 'https://used.example.com/v1/chat/completions', apiKey: 'k2' }],
      }),
    );
    let msg = '';
    try {
      store.removeSource(src.id);
    } catch (err) {
      msg = err.message;
    }
    ok('被引用的源拒绝删除', msg.includes('引用'), msg);
  }
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}

// ─────────── 6. 阶段⑧ 拆分后的结构断言 ───────────
// 拆文件不是为了好看，是为了「改一处不会误伤另一处」。
// 这几条把结构钉住，防止后续又把逻辑揉回去。
{
  const exists = (rel) => fs.existsSync(path.join(SRC, rel));

  // service.ts 只做 re-export，不再自己实现
  const svcImports = importsOf('gui/service.ts');
  ok('service.ts re-export 源管理模块', svcImports.includes('./sources-gui.js'), svcImports.join(','));
  ok('service.ts re-export 图片模块', svcImports.includes('./image-gui.js'), svcImports.join(','));

  const imgImports = importsOf('gui/image-gui.ts');
  const srcImports = importsOf('gui/sources-gui.ts');

  // 子模块不得反向 import service 的**运行时**导出（type-only 会在编译期擦除，
  // 不产生循环；但仍要求运行时零回指，避免初始化顺序问题）
  const imgText = fs.readFileSync(path.join(SRC, 'gui/image-gui.ts'), 'utf8');
  const srcText = fs.readFileSync(path.join(SRC, 'gui/sources-gui.ts'), 'utf8');
  const runtimeImportOfService = (text) => {
    // 只匹配非 type-only 的 import { ... } from './service.js'
    const re = /^import\s+(?!type\b)\{([^}]*)\}\s+from\s+'\.\/service\.js'/m;
    return re.test(text);
  };
  ok('image-gui 无运行时依赖 service（type-only 允许）', !runtimeImportOfService(imgText));
  ok('sources-gui 无运行时依赖 service（type-only 允许）', !runtimeImportOfService(srcText));
  ok('两者都从 shared 取公共工具', imgImports.includes('./shared.js') && srcImports.includes('./shared.js'));

  // shared 是叶子：不得反向依赖
  const sharedImports = importsOf('gui/shared.ts');
  ok('shared 不依赖 service', !sharedImports.includes('./service.js'));
  ok('shared 不依赖子模块', !sharedImports.some((m) => m.includes('image-gui') || m.includes('sources-gui')));

  // cli 拆分
  ok('cli/args.ts 存在', exists('cli/args.ts'));
  ok('cli/help.ts 存在', exists('cli/help.ts'));
  ok('cli/common.ts 存在', exists('cli/common.ts'));
  const cliText = fs.readFileSync(path.join(SRC, 'cli.ts'), 'utf8');
  ok('cli.ts 不再自己定义 parseArgs', !/^function parseArgs/m.test(cliText));
  ok('cli.ts 从 cli/args 引入 parseArgs', /from '\.\/cli\/args\.js'/.test(cliText));

  // gateway 拆分
  ok('gateway/control.ts 存在', exists('gateway/control.ts'));
  ok('gateway/util.ts 存在', exists('gateway/util.ts'));
  const srvText = fs.readFileSync(path.join(SRC, 'gateway/server.ts'), 'utf8');
  ok('server.ts 不再自己处理 /healthz', !srvText.includes("url === '/healthz'"));
  ok('server.ts 委托给 tryHandleControl', srvText.includes('tryHandleControl('));
  ok('server.ts 不再定义 now()', !/^function now\(\)/m.test(srvText));
  ok('server.ts 不再定义 RuntimeConfig', !/^interface RuntimeConfig/m.test(srvText));
}

if (fails.length) {
  console.error(fails.map((f) => `✗ ${f}`).join('\n'));
  process.exitCode = 1;
}
console.log(`layers: ${pass} 项通过${process.exitCode ? '（有失败）' : ''}`);
