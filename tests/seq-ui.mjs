/**
 * 「模型组 → 调度策略」面板的 Service 层回归测试（不启动 Electron / 网关）。
 *
 * 覆盖：
 *  - getSequencePanel 在无路由 / 有路由 / 有落盘状态三种情况下的视图
 *  - saveSequenceConfig 写 routes.json 的 scheduler 段、边界值归一化
 *  - 落盘状态的冷却剩余时间换算（网关没跑时的降级展示）
 *  - resetSequenceState 在网关不可用时删除落盘文件
 *
 * 用法：node tests/seq-ui.mjs
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-seq-ui-'));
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

const GW_DIR = path.join(TMP, 'gateway');
const ROUTES = path.join(GW_DIR, 'routes.json');
const SEQ_STATE = path.join(GW_DIR, 'seq-state.json');

fs.mkdirSync(GW_DIR, { recursive: true });

// 端口用 59999：本机没人监听，fetch 立即被拒 → 走「网关未运行」分支
const routes = {
  port: 59999,
  routes: [
    { alias: 'mix-fast', kind: 'chat', backends: [{ profile: '183', model: 'glm-4.7' }, { profile: '131', model: 'deepseek-flash' }] },
    { alias: 'mix-long', kind: 'chat', backends: [{ profile: '131', model: 'deepseek-flash' }] },
  ],
};
fs.writeFileSync(ROUTES, JSON.stringify(routes, null, 2));

const S = await import('../dist/gui/service.js');
const { DEFAULT_SEQ_CONFIG } = await import('../dist/gateway/sequence.js');

try {
  // ───────────── 1. 初始视图：无状态、默认参数 ─────────────

  let panel = await S.getSequencePanel();
  check('路由条数', panel.routeCount, 2);
  check('去重后端数', panel.backendCount, 2);
  check('状态来源（无落盘）', panel.source, 'none');
  check('网关未运行', panel.gatewayRunning, false);
  check('未显式配置 scheduler', panel.configured, false);
  check('默认参数', panel.config, DEFAULT_SEQ_CONFIG);
  check('后端 KEY 列表', panel.backends.map((b) => b.key), ['131/deepseek-flash', '183/glm-4.7']);
  const shared = panel.backends.find((b) => b.key === '131/deepseek-flash');
  check('同一后端被两条路由引用', shared.aliases, ['mix-fast', 'mix-long']);
  check('初始无异常', shared.consecutive, 0);
  check('调度模式默认按序', panel.scheduling, 'priority');
  // health 快照缺省时不能是 undefined：前端状态徽标要靠它判断「正常/熔断」
  check('未接网关时熔断状态为 unknown', shared.circuit, 'unknown');
  check('未接网关时手动停用为 false', shared.blocked, false);

  // ───────────── 2. 保存配置 ─────────────

  const saved = S.saveSequenceConfig({ groupSize: 3, groupThreshold: 2, cooldownMs: 60_000, cooldownJitter: 0 });
  check('保存后的配置', saved.config, { groupSize: 3, groupThreshold: 2, cooldownMs: 60_000, cooldownJitter: 0 });
  check('改动项', saved.changed.sort(), ['cooldownJitter', 'cooldownMs', 'groupSize', 'groupThreshold']);
  const onDisk = JSON.parse(fs.readFileSync(ROUTES, 'utf8'));
  check('落盘 scheduler', onDisk.scheduler, { groupSize: 3, groupThreshold: 2, cooldownMs: 60_000, cooldownJitter: 0 });
  check('路由没有被改坏', onDisk.routes.length, 2);

  panel = await S.getSequencePanel();
  check('配置已生效', panel.config.groupSize, 3);
  check('configured 变 true', panel.configured, true);

  // ───────────── 3. 边界：非法值归一化 ─────────────

  const bad = S.saveSequenceConfig({ cooldownMs: 500, groupSize: 0, groupThreshold: -3, cooldownJitter: 0.9 });
  check('冷却下限回退默认', bad.config.cooldownMs, DEFAULT_SEQ_CONFIG.cooldownMs);
  check('组大小 0 → 默认', bad.config.groupSize, DEFAULT_SEQ_CONFIG.groupSize);
  check('组阈值负数 → 默认', bad.config.groupThreshold, DEFAULT_SEQ_CONFIG.groupThreshold);
  check('抖动上限截断 0.5', bad.config.cooldownJitter, 0.5);

  // 复原一份可读配置
  S.saveSequenceConfig({ groupSize: 10, groupThreshold: 5, cooldownMs: 2.5 * 3600_000, cooldownJitter: 0.1 });

  // ───────────── 4. 网关不在跑时读落盘状态 ─────────────

  const now = Date.now();
  fs.writeFileSync(
    SEQ_STATE,
    JSON.stringify({
      version: 1,
      savedAt: new Date(now - 60_000).toISOString(),
      states: {
        '183/glm-4.7': {
          consecutive: 4,
          groups: 2,
          cooldownUntil: 0,
          // 手动停用：与自动冷却分开存，界面要能区分
          blockedUntil: now + 10 * 60_000,
          enterCount: 1,
          lastCooldownAt: now - 3600_000,
          lastFailAt: now - 120_000,
        },
        '131/deepseek-flash': {
          consecutive: 0,
          groups: 5,
          cooldownUntil: now + 30 * 60_000,
          enterCount: 2,
          lastCooldownAt: now - 3 * 3600_000,
          lastFailAt: now - 5 * 60_000,
        },
        'old/gone-model': { consecutive: 1, groups: 0, cooldownUntil: 0, enterCount: 0, lastFailAt: now - 10_000 },
      },
    }),
  );

  panel = await S.getSequencePanel();
  check('状态来源 = file', panel.source, 'file');
  check('落盘时间透出', panel.stateSavedAt !== '', true);
  const cooling = panel.backends.find((b) => b.key === '131/deepseek-flash');
  check('冷却中标记', cooling.skipped, true);
  ok('冷却剩余介于 0 和 30 分钟', cooling.cooldownRemainMs > 0 && cooling.cooldownRemainMs <= 30 * 60_000);
  const counting = panel.backends.find((b) => b.key === '183/glm-4.7');
  check('异常组数读到', counting.groups, 2);
  check('连续异常读到', counting.consecutive, 4);
  check('累计停用次数读到', counting.enterCount, 1);
  check('手动停用状态读到', counting.blocked, true);
  ok('手动停用剩余时间 > 0', counting.blockedRemainMs > 0);
  const orphan = panel.backends.find((b) => b.key === 'old/gone-model');
  ok('残留状态也列出', Boolean(orphan));
  check('残留状态标记 inRoutes=false', orphan.inRoutes, false);
  check('有问题的排前面', panel.backends[0].key, '131/deepseek-flash');

  // ───────────── 4.5 跨 target 状态键必须对齐（回归：幽灵行） ─────────────
  //
  // 网关写状态用的是 backendStateKey() → `target/profile/model`，
  // 而面板早先手拼 `${profile}/${model}`。两边永不相等，于是每条状态记录
  // 都新建一行：profile 被拆成 target 名、别名列表为空（界面显示「—」）、
  // inRoutes=false。表现为「有异常的行都不带引用，正规行永远正常」。

  fs.writeFileSync(
    ROUTES,
    JSON.stringify({
      port: 59999,
      routes: [
        {
          alias: 'z-glm-5.3',
          kind: 'chat',
          backends: [{ target: 'workbuddy', profile: '183', model: 'glm-5.3' }],
        },
      ],
    }),
  );
  fs.writeFileSync(
    SEQ_STATE,
    JSON.stringify({
      version: 1,
      savedAt: new Date(now).toISOString(),
      states: {
        'workbuddy/183/glm-5.3': {
          consecutive: 1,
          groups: 0,
          cooldownUntil: now + 20 * 60_000,
          enterCount: 0,
          lastFailAt: now - 5_000,
          okCount: 22,
          failCount: 9,
        },
      },
    }),
  );

  panel = await S.getSequencePanel();
  check('带 target 的键原样透出', panel.backends.map((b) => b.key), ['workbuddy/183/glm-5.3']);
  ok('没有幽灵行（行数 = 去重后端数）', panel.backends.length === panel.backendCount);
  const t = panel.backends[0];
  check('源名不被 target 顶替', t.profile, '183');
  check('模型名不被源名污染', t.model, 'glm-5.3');
  check('target 字段透出', t.target, 'workbuddy');
  check('仍能对上路由别名', t.aliases, ['z-glm-5.3']);
  check('inRoutes 为 true', t.inRoutes, true);
  check('冷却状态读到了', t.skipped, true);
  check('落盘模式没有成功率样本', t.successRate, null);

  // ───────────── 4.55 成功率分子分母必须同口径 ─────────────
  //
  // successRate 来自 health（ok/(ok+fail)），而 okCount/failCount 是 seq 的计数器，
  // 两套各记各的。早先界面显示「83% 88/110」，用户除一下发现是 80%，
  // 属于凭空造出的矛盾数字。界面必须用 healthOk/healthFail 配 successRate。
  check('health 计数缺省为 0', [t.healthOk, t.healthFail], [0, 0]);

  // ───────────── 4.56 冷却已到期不该显示「剩 0 分」 ─────────────
  //
  // 网关 isAvailable 是 Date.now() >= cooldownUntil，到点就放行；
  // circuit 字段要等下一次请求才翻回 closed。面板不能在这段窗口里
  // 继续报「限流冷却 · 剩 0 分」——那是在说它不能用。
  const nowMs = Date.now();
  fs.writeFileSync(
    SEQ_STATE,
    JSON.stringify({
      version: 1,
      savedAt: new Date(nowMs).toISOString(),
      states: {
        // 已过期 5 分钟
        'workbuddy/183/glm-5.3': { consecutive: 0, groups: 0, cooldownUntil: nowMs - 300_000, enterCount: 1 },
      },
    }),
  );
  panel = await S.getSequencePanel();
  const expired = panel.backends.find((b) => b.key === 'workbuddy/183/glm-5.3');
  check('过期冷却的剩余为 0', expired.cooldownRemainMs, 0);
  check('过期冷却不再标记 skipped', expired.skipped, false);
  // 落盘文件里没有 blockedUntil 时不能凭空造出「手动停用」
  check('无 blockedUntil 时不判手动停用', expired.blocked, false);

  // ───────────── 4.6 错误短因归一（界面状态列直显） ─────────────
  const { summarizeBackendError } = await import('../dist/gui/image-gui.js');
  check('429 → 限流', summarizeBackendError('rate limit exceeded 429'), '限流（429）');
  check('quota 优先于 429', summarizeBackendError('quota: 429 quota'), '配额/余额不足');
  check('401 → 密钥', summarizeBackendError('401 Unauthorized'), '密钥无效（401）');
  check('超时', summarizeBackendError('first byte timeout'), '超时（首字节未到）');
  check('不可达', summarizeBackendError('connect ECONNREFUSED'), '连接失败（地址不可达）');
  check('5xx', summarizeBackendError('502 Bad Gateway'), '上游 5xx');
  check('空串不编造', summarizeBackendError(''), '');
  check('认不出就原样', summarizeBackendError('weird thing'), 'weird thing');

  // ───────────── 5. 网关不可用时重置 = 删落盘文件 ─────────────

  const reset = await S.resetSequenceState();
  check('重置走向 file', reset.via, 'file');
  check('落盘文件已删除', fs.existsSync(SEQ_STATE), false);
  const after = await S.getSequencePanel();
  check('重置后回到 none', after.source, 'none');
  check('所有后端计数归零', after.backends.every((b) => b.consecutive === 0 && b.groups === 0 && !b.skipped), true);

  // ───────────── 6. 空路由表不炸 ─────────────

  fs.writeFileSync(ROUTES, JSON.stringify({ port: 59999, routes: [] }));
  const empty = await S.getSequencePanel();
  check('空路由后端数 0', empty.backendCount, 0);
  check('空路由仍返回默认参数', empty.config, DEFAULT_SEQ_CONFIG);
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`\n${pass} 项通过${fails.length ? `，${fails.length} 项失败` : ''}`);
if (fails.length) {
  for (const f of fails) console.log(`  ✗ ${f}`);
  process.exit(1);
}
