/**
 * GUI 多目标工具回归测试（Service 层，不启动 Electron）。
 *
 * GUI 的 target 切换全靠这几个 service 函数，所以直接测它们：
 *  - getOverview 能按当前目标工具读出正确的配置与模型
 *  - listTargetTools 反映当前项
 *  - switchTargetTool 持久切换，且切换后视图随之变化
 *  - switchProfile 在 Codex 目标下写 TOML（不是 models.json）
 *
 * 用法：WB_SWITCH_HOME=<tmp> node tests/gui-targets.mjs
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-gui-target-'));
process.env.WB_SWITCH_HOME = TMP;
process.env.WB_CONFIG_DIR = path.join(TMP, 'wb');
process.env.CODEX_HOME = path.join(TMP, 'codex');
// Claude 的配置根也指到临时目录：否则 claudeHome() 回落到 ~/.claude，
// 「都标记已安装」在本机（有 ~/.claude）通过、在 CI 干净环境失败 ——
// 测试隐式依赖了开发机的目录，这不是被测代码的问题。
process.env.CLAUDE_CONFIG_DIR = path.join(TMP, 'claude');

let pass = 0;
const fails = [];
function check(label, actual, expected) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) {
    pass++;
    return;
  }
  fails.push(`${label}\n    期望: ${e}\n    实际: ${a}`);
}
function ok(label, cond) {
  if (cond) pass++;
  else fails.push(label);
}

// 造一份 WorkBuddy 配置 + 一个源
//
// 模型条目都带 wireProtocol='chat'：写入层现在会拒绝「协议未知」的模型
// （无法判断该直连还是走网关），而这些测试关心的是目标切换/写入路径，
// 不是协议判定本身。显式声明让它们的走向确定：chat 源对 WorkBuddy 直连、
// 对 Codex 走网关转换 —— 正是改造前的既有行为，测试断言无需改动。
fs.mkdirSync(process.env.WB_CONFIG_DIR, { recursive: true });
fs.mkdirSync(path.join(TMP, 'targets', 'workbuddy', 'profiles'), { recursive: true });
const wbModels = [{ id: 'wb-model-a', url: 'https://a.example/v1', apiKey: 'k', wireProtocol: 'chat' }];
fs.writeFileSync(
  path.join(process.env.WB_CONFIG_DIR, 'models.json'),
  JSON.stringify(wbModels, null, 2),
);
fs.writeFileSync(
  path.join(TMP, 'targets', 'workbuddy', 'profiles', 'srcA.json'),
  JSON.stringify({ name: 'srcA', models: wbModels }),
);

// 造一份 Codex 配置 + 一个源
fs.mkdirSync(process.env.CODEX_HOME, { recursive: true });
// Claude 侧同样造一个最小配置目录，让 installed() 在任何机器上都为 true
fs.mkdirSync(process.env.CLAUDE_CONFIG_DIR, { recursive: true });
fs.writeFileSync(path.join(process.env.CLAUDE_CONFIG_DIR, 'settings.json'), '{}');
fs.writeFileSync(
  path.join(process.env.CODEX_HOME, 'config.toml'),
  'model = "gpt-old"\nmodel_provider = "openai"\n\n[mcp_servers.keep]\ncommand = "x"\n',
);
fs.mkdirSync(path.join(TMP, 'targets', 'codex', 'profiles'), { recursive: true });
fs.writeFileSync(
  path.join(TMP, 'targets', 'codex', 'profiles', 'srcC.json'),
  JSON.stringify({
    name: 'srcC',
    models: [
      { id: 'cx-a', url: 'https://c.example/v1/chat/completions', apiKey: 'k1', wireProtocol: 'chat' },
      { id: 'cx-b', url: 'https://c.example/v1/chat/completions', apiKey: 'k2', wireProtocol: 'chat' },
    ],
  }),
);

const {
  getOverview,
  listTargetTools,
  switchTargetTool,
  switchProfile,
} = await import('../dist/gui/service.js');
const { setActiveTarget, wbSwitchHome } = await import('../dist/paths.js');
const { readCurrentTarget } = await import('../dist/targets/index.js');

// 初始化：让模块级 target 与磁盘一致
setActiveTarget(readCurrentTarget(wbSwitchHome()));

// ───────────── 1. 默认是 WorkBuddy ─────────────
{
  const ov = getOverview('2.2.0');
  check('默认目标 id', ov.target.id, 'workbuddy');
  check('默认目标名', ov.target.name, 'WorkBuddy');
  check('WorkBuddy 配置路径', ov.modelsPath, path.join(process.env.WB_CONFIG_DIR, 'models.json'));
  check('WorkBuddy 源数', ov.profiles.length, 1);
  check('WorkBuddy 当前模型数', ov.currentModels?.length, 1);
  check('WorkBuddy 模型 id', ov.currentModels?.[0]?.id, 'wb-model-a');
}

// ───────────── 2. targets 列表 ─────────────
{
  const tl = listTargetTools();
  check('默认 current', tl.current, 'workbuddy');
  check('目标数量', tl.targets.length, 3);
  check('第一项是 WorkBuddy（优先级）', tl.targets[0].id, 'workbuddy');
  ok('current 标记正确', tl.targets[0].current === true && tl.targets[1].current === false);
  ok('都标记已安装', tl.targets.every((t) => t.installed));
}

// ───────────── 3. 切到 Codex ─────────────
{
  const r = switchTargetTool('codex');
  check('切换返回 current', r.current, 'codex');
  check('切换返回名称', r.name, 'Codex');
  check('落盘 current-target', readCurrentTarget(wbSwitchHome()), 'codex');

  const ov = getOverview('2.2.0');
  check('Codex 目标 id', ov.target.id, 'codex');
  check('Codex 配置路径', ov.modelsPath, path.join(process.env.CODEX_HOME, 'config.toml'));
  // Codex 的 readModels 只回当前生效的那一个模型
  check('Codex 当前模型数', ov.currentModels?.length, 1);
  check('Codex 当前模型 id', ov.currentModels?.[0]?.id, 'gpt-old');
  check('Codex 源库独立（只有 srcC）', ov.profiles.map((p) => p.name), ['srcC']);
}

// ───────────── 4. Codex 下切换源 → 必须写 TOML ─────────────
{
  const rep = switchProfile('srcC');
  check('切换写入 2 个模型', rep.modelCount, 2);
  ok('报告带 notes', Array.isArray(rep.notes) && rep.notes.length > 0);

  const toml = fs.readFileSync(path.join(process.env.CODEX_HOME, 'config.toml'), 'utf8');
  ok('默认模型改成源里第一个', toml.includes('model = "cx-a"'));
  ok('provider 指向 wb-switch', toml.includes('model_provider = "wb-switch"'));
  ok('wire_api=responses', toml.includes('wire_api = "responses"'));
  ok('【关键】用户原有 mcp_servers 保留', toml.includes('[mcp_servers.keep]'));
  ok('生成了 profile 文件', fs.existsSync(path.join(process.env.CODEX_HOME, 'cx-b.config.toml')));

  // 绝不能把 models.json 写到 Codex 目录
  ok('没有误写 models.json 到 Codex 目录', !fs.existsSync(path.join(process.env.CODEX_HOME, 'models.json')));
}

// ───────────── 5. 切回 WorkBuddy，状态独立 ─────────────
{
  switchTargetTool('workbuddy');
  const ov = getOverview('2.2.0');
  check('回到 WorkBuddy', ov.target.id, 'workbuddy');
  check('WorkBuddy 源没被 Codex 影响', ov.profiles.map((p) => p.name), ['srcA']);
  check('WorkBuddy 模型没被改', ov.currentModels?.[0]?.id, 'wb-model-a');

  // Codex 那边也还在
  switchTargetTool('codex');
  const ov2 = getOverview('2.2.0');
  check('Codex 源仍在', ov2.profiles.map((p) => p.name), ['srcC']);
  check('Codex 被切换过的模型持久化', ov2.currentModels?.[0]?.id, 'cx-a');
  switchTargetTool('workbuddy');
}

// ───────────── 6. 未知目标要报错 ─────────────
{
  let threw = false;
  try {
    switchTargetTool('not-a-tool');
  } catch {
    threw = true;
  }
  ok('未知目标被拒绝', threw);
}

// ───────────── 7. Codex 下「从当前配置复制」→ 不得读 WorkBuddy 的 models.json ─────────────
{
  switchTargetTool('codex');
  // 现状：Codex 选中 cx-a（上一节切换过）
  const svc = await import('../dist/gui/service.js');
  const before = fs.readFileSync(path.join(process.env.WB_CONFIG_DIR, 'models.json'), 'utf8');
  const r = svc.createFromCurrent('codex-snap');
  ok('快照源创建成功', r.name === 'codex-snap');
  // 快照里的模型必须是 Codex 当前选中的（cx-a），不是 WorkBuddy 的 wb-model-a
  const snapFile = path.join(TMP, 'targets', 'codex', 'profiles', 'codex-snap.json');
  const snap = JSON.parse(fs.readFileSync(snapFile, 'utf8'));
  ok('快照来自 Codex 配置（cx-a 而非 wb-model-a）', snap.models[0]?.id === 'cx-a');
  // WorkBuddy 的 models.json 不能被碰
  ok('WorkBuddy models.json 未被改动', fs.readFileSync(path.join(process.env.WB_CONFIG_DIR, 'models.json'), 'utf8') === before);
}

// ───────────── 8. Codex 下导入源 → 落在 codex 的 profiles 目录 ─────────────
{
  const svc = await import('../dist/gui/service.js');
  const importFile = path.join(TMP, 'import-me.json');
  fs.writeFileSync(
    importFile,
    JSON.stringify([{ id: 'cx-new', url: 'https://n.example/v1/chat/completions', apiKey: 'k2', wireProtocol: 'chat' }]),
  );
  const r = svc.importProfile(importFile, 'codex-imported');
  ok('导入成功', r.name === 'codex-imported');
  ok('导入落在 codex profiles', fs.existsSync(path.join(TMP, 'targets', 'codex', 'profiles', 'codex-imported.json')));
  ok('没有误写到 workbuddy profiles', !fs.existsSync(path.join(TMP, 'targets', 'workbuddy', 'profiles', 'codex-imported.json')));
}

// ───────────── 9. Codex 下切换普通源 → 网关路由自动补齐（否则 404） ─────────────
{
  const svc = await import('../dist/gui/service.js');
  const rep = svc.switchProfile('codex-imported');
  ok('切换成功', rep.modelCount === 1);
  const toml = fs.readFileSync(path.join(process.env.CODEX_HOME, 'config.toml'), 'utf8');
  ok('默认模型是 cx-new', toml.includes('model = "cx-new"'));
  // routes.json 里必须有 cx-new 的路由（backend 指向它所在的源）
  const routes = JSON.parse(fs.readFileSync(path.join(TMP, 'gateway', 'routes.json'), 'utf8'));
  const hit = routes.routes.find((x) => x.alias === 'cx-new');
  ok('网关路由自动生成（alias=cx-new）', Boolean(hit));
  ok('路由 backend 指向源自身', hit?.backends?.[0]?.profile === 'codex-imported' && hit?.backends?.[0]?.model === 'cx-new');
  // 切回旧源后路由保留（不因切换被删）
  svc.switchProfile('srcC');
  const routes2 = JSON.parse(fs.readFileSync(path.join(TMP, 'gateway', 'routes.json'), 'utf8'));
  ok('切换后旧路由保留', routes2.routes.some((x) => x.alias === 'cx-new'));
}

// ───────────── 10. Codex 下编辑当前源并保存 → 写 config.toml 不写 models.json ─────────────
{
  const svc = await import('../dist/gui/service.js');
  // 让 codex-imported 成为当前源
  svc.switchProfile('codex-imported');
  const before = fs.readFileSync(path.join(process.env.WB_CONFIG_DIR, 'models.json'), 'utf8');
  // wireProtocol 走 extra 透传（ModelView 没有该字段，未知字段统一进 extra）
  const res = svc.saveProfileModels(
    'codex-imported',
    [{
      id: 'cx-new', name: 'cx-new', vendor: 'Custom',
      url: 'https://n.example/v1/chat/completions', apiKey: 'k2',
      supportsToolCall: false, supportsImages: false, supportsReasoning: false,
      useCustomProtocol: false, onlyReasoning: false,
      maxInputTokens: null, maxOutputTokens: null, reasoningEfforts: null,
      extra: { wireProtocol: 'chat' },
    }],
    undefined,
  );
  ok('保存报告 synced', res.synced === true);
  ok('WorkBuddy models.json 未被触碰', fs.readFileSync(path.join(process.env.WB_CONFIG_DIR, 'models.json'), 'utf8') === before);
  const toml = fs.readFileSync(path.join(process.env.CODEX_HOME, 'config.toml'), 'utf8');
  ok('编辑写进了 Codex config.toml', toml.includes('model = "cx-new"'));
}

// ───────────── 11. Codex 下立即备份 → 备份的是 config.toml ─────────────
{
  const svc = await import('../dist/gui/service.js');
  const r = svc.backupNow();
  ok('备份文件是 toml', r.file.endsWith('.toml'));
  ok('备份落在 codex backups', fs.existsSync(path.join(TMP, 'targets', 'codex', 'backups', r.file)));

  // 创建 → 列表 → 还原 必须闭环：旧实现 listBackups 写死 '.json'，
  // Codex 的 .toml 备份备份成功却在列表里永远看不到（也还原不了）。
  const list = svc.listBackups();
  ok('Codex 备份出现在列表里', list.some((b) => b.file === r.file));
  ok('Codex 备份列表扩展名都是 toml', list.every((b) => b.file.endsWith('.toml')));

  // 反向验证：先改坏 config.toml，再还原，必须恢复成备份内容
  const tomlPath = path.join(process.env.CODEX_HOME, 'config.toml');
  const backupBody = fs.readFileSync(path.join(TMP, 'targets', 'codex', 'backups', r.file), 'utf8');
  fs.writeFileSync(tomlPath, 'model = "wrecked"\n', 'utf8');
  svc.restoreBackup(r.file);
  ok('Codex 备份可还原', fs.readFileSync(tomlPath, 'utf8') === backupBody);
}

// ───────────── 11b. WorkBuddy 下不列出 Codex 的 .toml 备份（防串台） ─────────────
{
  switchTargetTool('workbuddy');
  const svc = await import('../dist/gui/service.js');
  const list = svc.listBackups();
  ok('WorkBuddy 备份列表不含 toml', list.every((b) => b.file.endsWith('.json')));
  switchTargetTool('codex');
}

// ───────────── 12. Codex 下协议代理不可启动 ─────────────
{
  const svc = await import('../dist/gui/service.js');
  const r = await svc.startProtocolProxy();
  ok('协议代理对 Codex 返回 null', r === null);
}

// ───────────── 13. 导出 → 导入 round-trip（自家的导出文件必须能导回来） ─────────────
// 界面上有「导出」（单源 / 批量）、「导入导出文件」入口和 Ctrl+I、拖拽。
// 这条链路断了 = 导出的文件自己都读不回来。
{
  const svc = await import('../dist/gui/service.js');
  // 造一个带全字段（extra / reasoning / sourceId）的源
  const srcModels = [
    {
      id: 'rt-a', name: 'rt-a', vendor: 'Custom',
      url: 'https://rt.example.com/v1/chat/completions', apiKey: 'oc_sk_rt-000000000000000000000',
      supportsToolCall: true, supportsImages: false, supportsReasoning: false,
      wireProtocol: 'chat',
    },
    {
      id: 'rt-b', name: 'rt-b', vendor: 'Custom',
      url: 'https://rt.example.com/v1/chat/completions', apiKey: 'oc_sk_rt-000000000000000000000',
      supportsToolCall: true, supportsImages: true, supportsReasoning: true,
      wireProtocol: 'anthropic',
      reasoning: { supportedEfforts: ['low', 'high'] },
    },
  ];
  const { saveProfile } = await import('../dist/profiles.js');
  saveProfile(process.env.WB_CONFIG_DIR, { name: 'rt-src', models: srcModels });

  // 导出（和界面「导出」「批量导出」同一个函数）
  const dest = path.join(TMP, 'rt-src-models.json');
  const ex = svc.exportProfile('rt-src', dest);
  ok('导出成功且计数正确', ex.modelCount === 2 && fs.existsSync(dest), JSON.stringify(ex));

  // 导出的文件就是纯模型数组（models.json 格式），不是 profile 包装
  const raw = JSON.parse(fs.readFileSync(dest, 'utf8'));
  ok('导出文件是模型数组（可被 loadModels 读回）', Array.isArray(raw) && raw.length === 2);

  // 导回来（和「导入导出文件」/ Ctrl+I / 拖拽同一个函数）
  const im = svc.importProfile(dest, 'rt-back');
  ok('导入成功且计数正确', im.name === 'rt-back' && im.modelCount === 2, JSON.stringify(im));

  // 字段一个不丢（导出→导入往返保真）
  const { loadProfile } = await import('../dist/profiles.js');
  const back = loadProfile(process.env.WB_CONFIG_DIR, 'rt-back');
  const norm = (ms) => ms.map((m) => JSON.stringify(m, Object.keys(m).sort()));
  ok('round-trip 后模型字段无损', norm(back.models).join('|') === norm(srcModels).join('|'),
     JSON.stringify(back.models));
  ok('reasoning 档位保留', back.models[1]?.reasoning?.supportedEfforts?.join(',') === 'low,high');

  // 重名导入要报错（不是静默覆盖）
  let dup = '';
  try { svc.importProfile(dest, 'rt-back'); } catch (err) { dup = err.message; }
  ok('重名导入被拒绝', dup.includes('已存在'), dup);
}

// 收尾：切回 workbuddy，避免影响其它测试的模块级状态
switchTargetTool('workbuddy');

fs.rmSync(TMP, { recursive: true, force: true });

console.log(`\nGUI targets: ${pass} 项通过${fails.length ? `，${fails.length} 项失败` : ''}`);
if (fails.length) {
  console.log('\n失败项：');
  for (const f of fails) console.log(`  ✗ ${f}`);
  process.exit(1);
}
