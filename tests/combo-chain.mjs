/**
 * 组合成员「备用链」回归测试（Service 层，不启动 Electron）。
 *
 * 一个模型名挂多个后端，顺序就是网关顺序调度的 fallback 顺序：
 *  - addComboBackend 追加到链尾
 *  - moveComboBackend 调整优先顺序
 *  - removeComboBackend 移除单个后端，最后一个不允许删
 *  - updateComboGui 保存整组时不能把多后端链压扁（界面「修改」走这条路）
 *  - 重复挂同一个 源/模型 要报错
 *
 * 用法：node tests/combo-chain.mjs
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-combo-chain-'));
process.env.WB_SWITCH_HOME = TMP;
process.env.WB_CONFIG_DIR = path.join(TMP, 'wb');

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
async function failsWith(label, fn, re) {
  try {
    await fn();
    fails.push(`${label}（没有抛错）`);
  } catch (err) {
    if (re.test(String(err.message))) pass++;
    else fails.push(`${label}（报错信息不符：${err.message}）`);
  }
}

const PROFILES = path.join(TMP, 'targets', 'workbuddy', 'profiles');
fs.mkdirSync(PROFILES, { recursive: true });
// 「追加到当前」要求目标配置目录存在（里面可以还没有模型）
fs.mkdirSync(process.env.WB_CONFIG_DIR, { recursive: true });
fs.writeFileSync(path.join(process.env.WB_CONFIG_DIR, 'models.json'), '[]\n');
for (const [name, modelId] of [
  ['srcA', 'a1'],
  ['srcB', 'b1'],
  ['srcC', 'c1'],
]) {
  fs.writeFileSync(
    path.join(PROFILES, `${name}.json`),
    JSON.stringify({
      name,
      models: [{ id: modelId, name: modelId, url: `https://${name}.example/v1/chat/completions`, apiKey: 'k' }],
    }),
  );
}

const S = await import('../dist/gui/service.js');

try {
  // 1. 建组合：一个成员一个后端
  S.createComboGui('mix', [{ alias: 'mix-a1', profile: 'srcA', model: 'a1' }]);
  let combo = S.listCombos().find((c) => c.name === 'mix');
  check('初始链长', combo.members[0].sources.length, 1);

  // 2. 追加备用后端
  S.addComboBackend('mix', 'mix-a1', { profile: 'srcB', model: 'b1' });
  S.addComboBackend('mix', 'mix-a1', { profile: 'srcC', model: 'c1' });
  combo = S.listCombos().find((c) => c.name === 'mix');
  check('链上后端顺序', combo.members[0].sources.map((s) => s.profile), ['srcA', 'srcB', 'srcC']);

  // 3. 重复挂同一个后端要报错
  await failsWith(
    '重复后端被拒',
    async () => S.addComboBackend('mix', 'mix-a1', { profile: 'srcB', model: 'b1' }),
    /已经挂了/,
  );

  // 4. 调整顺序：把 srcC 提前到第 1
  S.moveComboBackend('mix', 'mix-a1', 2, 0);
  combo = S.listCombos().find((c) => c.name === 'mix');
  check('上移后的顺序', combo.members[0].sources.map((s) => s.profile), ['srcC', 'srcA', 'srcB']);

  // 5. 整体保存不能压扁多后端链（界面「修改」按钮）
  S.updateComboGui('mix', [
    {
      alias: 'mix-a1',
      profile: 'srcC',
      model: 'c1',
      sources: [
        { profile: 'srcC', model: 'c1' },
        { profile: 'srcB', model: 'b1' },
      ],
    },
  ]);
  combo = S.listCombos().find((c) => c.name === 'mix');
  check('保存后链保留', combo.members[0].sources.map((s) => s.profile), ['srcC', 'srcB']);

  // 6. 移除单个后端
  S.removeComboBackend('mix', 'mix-a1', 0);
  combo = S.listCombos().find((c) => c.name === 'mix');
  check('移除后还剩', combo.members[0].sources.map((s) => s.profile), ['srcB']);

  // 7. 最后一个后端不能删
  await failsWith(
    '最后一个后端不能删',
    async () => S.removeComboBackend('mix', 'mix-a1', 0),
    /至少/,
  );

  // 8. 越界序号要报错
  await failsWith('越界序号', async () => S.removeComboBackend('mix', 'mix-a1', 9), /越界/);

  // 9. 合并进路由表后，路由是组合级的：alias=组合名，backends 顺序 = 全体成员链扁平化
  check('追加到当前成功', (await S.applyCombo('mix')).added >= 1, true);
  const { readRoutes } = await import('../dist/gateway/routes.js');
  const file = readRoutes(TMP);
  const route = file.routes.find((r) => r.alias === 'mix');
  ok('组合级路由已生成（alias=组合名）', Boolean(route));
  check('路由后端顺序', route.backends.map((b) => `${b.profile}/${b.model}`), ['srcB/b1']);
  check('旧版成员 alias 路由已清理', !file.routes.some((r) => r.alias === 'mix-a1'), true);
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`\n${pass} 项通过${fails.length ? `，${fails.length} 项失败` : ''}`);
if (fails.length) {
  for (const f of fails) console.log(`  ✗ ${f}`);
  process.exit(1);
}
