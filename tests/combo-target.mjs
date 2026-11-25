/**
 * 组合追加的目标分流回归测试（Service 层）。
 *
 * 背景 bug：在 Codex 目标下点模型组页的「追加到当前」，
 * useCombo 写死了 modelsFile(root)，把组合条目写进了 WorkBuddy 的
 * models.json —— 两个目标串写。修复后追加/撤回按 active target 分流：
 *   - WorkBuddy：写 models.json（追加到尾部）
 *   - Codex：写 config.toml（顶层 model + 模型目录 + profile）
 *
 * 用法：WB_SWITCH_HOME=<tmp> node tests/combo-target.mjs
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-combo-target-'));
process.env.WB_SWITCH_HOME = TMP;
process.env.WB_CONFIG_DIR = path.join(TMP, 'wb');
process.env.CODEX_HOME = path.join(TMP, 'codex');

let pass = 0;
const fails = [];
function check(label, actual, expected) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) pass++;
  else fails.push(`${label}\n    期望: ${e}\n    实际: ${a}`);
}
function ok(label, cond) {
  if (cond) pass++;
  else fails.push(label);
}

// ── 场景数据 ──
fs.mkdirSync(process.env.WB_CONFIG_DIR, { recursive: true });
fs.writeFileSync(path.join(process.env.WB_CONFIG_DIR, 'models.json'), '[]\n');
fs.mkdirSync(process.env.CODEX_HOME, { recursive: true });
fs.writeFileSync(
  path.join(process.env.CODEX_HOME, 'config.toml'),
  'model = "gpt-old"\nmodel_provider = "openai"\n\n[mcp_servers.keep]\ncommand = "x"\n',
);

// 两个目标各造一个源 + 一个组合（组合名相同：验证各写各的库）
for (const tid of ['workbuddy', 'codex']) {
  const P = path.join(TMP, 'targets', tid, 'profiles');
  fs.mkdirSync(P, { recursive: true });
  fs.writeFileSync(
    path.join(P, `src-${tid}.json`),
    JSON.stringify({
      name: `src-${tid}`,
      models: [
        { id: tid === 'workbuddy' ? 'wb-a' : 'cx-a', name: 'a', url: 'https://a.example/v1/chat/completions', apiKey: 'k' },
        { id: tid === 'workbuddy' ? 'wb-b' : 'cx-b', name: 'b', url: 'https://b.example/v1/chat/completions', apiKey: 'k' },
      ],
    }),
  );
  fs.writeFileSync(
    path.join(P, `mix-${tid}.json`),
    JSON.stringify({
      name: `mix-${tid}`,
      type: 'combo',
      description: '组合',
      combo: [
        {
          alias: `mix-${tid}-a`,
          sources: [
            { profile: `src-${tid}`, model: tid === 'workbuddy' ? 'wb-a' : 'cx-a' },
            { profile: `src-${tid}`, model: tid === 'workbuddy' ? 'wb-b' : 'cx-b' },
          ],
        },
      ],
      models: [],
    }),
  );
}

const S = await import('../dist/gui/service.js');
const { setActiveTarget, wbSwitchHome } = await import('../dist/paths.js');
const { readCurrentTarget } = await import('../dist/targets/index.js');
setActiveTarget(readCurrentTarget(wbSwitchHome()));

try {
  // ── 1. WorkBuddy 目标下追加组合：写 models.json ──
  {
    const r = S.applyCombo('mix-workbuddy');
    check('WB 追加 added', r.added, 1);
    const models = JSON.parse(fs.readFileSync(path.join(process.env.WB_CONFIG_DIR, 'models.json'), 'utf8'));
    check('WB models.json 有组合条目', models.some((m) => m.id === 'mix-workbuddy'), true);
    check('WB models.json 指向网关', models.find((m) => m.id === 'mix-workbuddy')?.url?.includes('127.0.0.1'), true);
    // Codex 配置不受影响
    const toml = fs.readFileSync(path.join(process.env.CODEX_HOME, 'config.toml'), 'utf8');
    ok('Codex config.toml 未被串写（model 仍是 gpt-old）', toml.includes('model = "gpt-old"'));
  }

  // ── 2. 切到 Codex 目标，追加组合：写 config.toml，绝不碰 WorkBuddy ──
  {
    S.switchTargetTool('codex');
    const wbBefore = fs.readFileSync(path.join(process.env.WB_CONFIG_DIR, 'models.json'), 'utf8');
    const r = S.applyCombo('mix-codex');
    check('Codex 追加 added', r.added, 1);

    // WorkBuddy 的 models.json 一个字节都不能变
    const wbAfter = fs.readFileSync(path.join(process.env.WB_CONFIG_DIR, 'models.json'), 'utf8');
    ok('WorkBuddy models.json 未被串写', wbBefore === wbAfter);

    // Codex 的 config.toml：顶层 model = 组合名，provider = wb-switch
    const toml = fs.readFileSync(path.join(process.env.CODEX_HOME, 'config.toml'), 'utf8');
    ok('Codex 顶层 model = 组合名', /^model = "mix-codex"$/m.test(toml));
    ok('Codex provider 指向网关', toml.includes('base_url = "http://127.0.0.1:7533/v1"'));
    ok('原有 mcp_servers 段保留', toml.includes('[mcp_servers.keep]'));

    // 模型目录也该刷新
    const cat = JSON.parse(fs.readFileSync(path.join(process.env.CODEX_HOME, 'wb-switch-model-catalog.json'), 'utf8'));
    ok('Codex 模型目录含组合', cat.models.some((m) => m.slug === 'mix-codex'));
  }

  // ── 3. Codex 目标下撤回：从 config.toml 移除，路由清理 ──
  {
    const r = S.undoAppendGui('mix-codex');
    check('Codex 撤回 removed', r.removed, ['mix-codex']);
    // 追加记录除名
    const state = JSON.parse(fs.readFileSync(path.join(TMP, 'targets', 'codex', 'state.json'), 'utf8'));
    check('Codex appended 已除名', (state.appended ?? []).includes('mix-codex'), false);
    // 路由清理（共享网关表）
    const { readRoutes } = await import('../dist/gateway/routes.js');
    const routes = readRoutes(TMP);
    check('组合路由已清理', routes.routes.some((x) => x.alias === 'mix-codex'), false);
  }

  // ── 4. 切回 WorkBuddy：撤回 mix-workbuddy 仍正常 ──
  {
    S.switchTargetTool('workbuddy');
    const r = S.undoAppendGui('mix-workbuddy');
    check('WB 撤回 removed', r.removed, ['mix-workbuddy']);
    const models = JSON.parse(fs.readFileSync(path.join(process.env.WB_CONFIG_DIR, 'models.json'), 'utf8'));
    check('WB models.json 组合条目已移除', models.some((m) => m.id === 'mix-workbuddy'), false);
  }
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`\n${pass} 项通过${fails.length ? `，${fails.length} 项失败` : ''}`);
if (fails.length) {
  for (const f of fails) console.log(`  ✗ ${f}`);
  process.exit(1);
}
