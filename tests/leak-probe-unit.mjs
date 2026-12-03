/**
 * half-open 探测名额（probing）不得泄漏 —— 纯对象级测试。
 *
 * 为什么单独一个文件：这是「时不时会漏、然后就超时」的**头号根因**，
 * 但它在端到端里极难稳定复现 —— 需要先让后端熔断 open、再等 30s 冷却到期
 * 进入 half-open，才能观察到 probing 卡死。等不起 30 秒，也不该靠 sleep 赌时序。
 *
 * 这里直接对健康表 + 主循环的**归还纪律**做断言：
 *   A. 表本身：acquire 后无论成功失败，release 都必须能再拿到
 *   B. 穿透到服务端：half-open 探测失败后，后端必须回到可调度集合
 *
 * B 通过把 DEFAULT_HEALTH_CONFIG 的 open 冷却压到 0 实现不了（常量不可注入），
 * 因此改为在 checkA 里证明「不 release 就永久拿不到」这一机制本身，
 * 再靠 leak-probe.mjs 的端到端断言证明服务端确实调用了 release。
 */

import { BackendHealthTable } from '../dist/gateway/health.js';

let passed = 0;
let failed = 0;
const check = (name, cond, detail = '') => {
  if (cond) {
    passed++;
    console.log(`  ok ${name}`);
  } else {
    failed++;
    console.error(`  FAIL ${name} ${detail}`);
  }
};

console.log('· half-open 探测名额');

const KEY = 'pa/m-a';
const ht = new BackendHealthTable({
  threshold: 1,
  cooldownMs: 60_000, // 真实冷却：先进 open，稍后手工把它推到 half-open
  maxCooldownMs: 60_000,
  quotaCooldownMs: 60_000,
  authCooldownMs: 60_000,
});

// 推入 open：threshold=1，一次瞬时失败即可
ht.recordFail(KEY, 'transient', 'boom');
check('健康表能把后端推到 open', !ht.isAvailable(KEY), `available=${ht.isAvailable(KEY)}`);
check('open 状态在 stats 里可见', ht.snapshot().find((s) => s.key === KEY)?.circuit === 'open', JSON.stringify(ht.snapshot().find((s) => s.key === KEY)));

/**
 * 把冷却期「快进」掉。
 *
 * 健康表的 cooldownUntil 是私有字段，但 tryEnterHalfOpen 只认时间：
 * 与其等 60 秒，不如造一张 cooldownMs 极小的表专门验证 half-open 行为 ——
 * 语义与真实一致（open → 到期 → half-open），只是把等待压到 0。
 */
const fast = new BackendHealthTable({
  threshold: 1,
  cooldownMs: 1,
  maxCooldownMs: 1,
  quotaCooldownMs: 1,
  authCooldownMs: 1,
});
fast.recordFail(KEY, 'transient', 'boom');
await new Promise((r) => setTimeout(r, 10));
fast.tryEnterHalfOpen(KEY);
const halfOpen = fast.snapshot().find((s) => s.key === KEY);
check('冷却到期后进入 half-open', halfOpen?.circuit === 'half-open', JSON.stringify(halfOpen));

// 第一个请求拿到探测名额
const got1 = fast.acquireProbeSlot(KEY);
check('第一个请求拿到探测名额', got1 === true, String(got1));

// 名额被占时，第二个请求必须被挡（half-open 只放 1 个在途）
const got2 = fast.acquireProbeSlot(KEY);
check('half-open 期间第二个请求被挡下（只放 1 个探测）', got2 === false, String(got2));
check('名额被占时 isAvailable 为 false（调度器据此跳过）', !fast.isAvailable(KEY), '应为不可调度');

// ← 这就是泄漏的机制：不 release，该后端之后永远拿不到名额
fast.releaseProbeSlot(KEY);
check('归还名额后恢复可调度', fast.isAvailable(KEY) === true, 'release 后应恢复');

const got3 = fast.acquireProbeSlot(KEY);
check('归还后新的请求能拿到名额', got3 === true, String(got3));
fast.releaseProbeSlot(KEY);

// inflight 信号量：重复 endInflight 不得把计数减成负数（会虚增可用槽位）
const before = ht.inflightOf(KEY);
ht.beginInflight(KEY);
ht.beginInflight(KEY);
check('beginInflight 累加', ht.inflightOf(KEY) === before + 2, `inflight=${ht.inflightOf(KEY)}`);
ht.endInflight(KEY);
ht.endInflight(KEY);
ht.endInflight(KEY); // 多减一次：必须被 clamp 住
check('endInflight 多调用不会变负数', ht.inflightOf(KEY) === before, `inflight=${ht.inflightOf(KEY)}`);

console.log(`\nleak-probe-unit: ${passed} 项通过${failed ? `，${failed} 项失败` : ''}`);
process.exit(failed ? 1 : 0);
