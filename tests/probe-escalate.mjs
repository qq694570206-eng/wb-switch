/**
 * 熔断探测连败升级回归：真死的源必须能进小时级冷却。
 *
 * 背景（v2.7.6 之前的线上状态）：
 *
 *   workbuddy/131/sensenova-6.8-flash-lite   fail=26  circuit=open  率=0
 *   seq-state:  consec=2  groups=0
 *
 * 挂了 26 次却永远进不了组级冷却。因为熔断是秒级循环
 * （open 30s → half-open → 探测失败 → open 60s → …），
 * 每个周期只产生 1 次「请求级失败」，groupSize=10 攒 10 个独立请求才能成 1 组
 * —— 低流量场景根本凑不齐，死源整天留在轮换里，每轮探测都吃预算。
 *
 * 修法：half-open 探测连败是比「连续失败」强得多的死亡信号（熔断周期都熬过了
 * 还是坏）。连败 probeEscalateAfter（默认 3）轮 → 直接记 1 组，跳过攒组过程。
 *
 * 判定全部走对象级断言（免等 30s 冷却：cooldownMs 压到 1ms）。
 */
import assert from 'node:assert/strict';
import { BackendHealthTable } from '../dist/gateway/health.js';
import { SequenceScheduler, normalizeSeqConfig } from '../dist/gateway/sequence.js';

let pass = 0;
let failed = 0;
const ok = (name, fn) => {
  try { fn(); pass++; console.log(`  ok ${name}`); }
  catch (e) { failed++; console.error(`  FAIL ${name}\n    ${e.message}`); process.exitCode = 1; }
};
/** 异步版：await 完再计数，抛错才计入失败 */
const okA = async (name, fn) => {
  try { await fn(); pass++; console.log(`  ok ${name}`); }
  catch (e) { failed++; console.error(`  FAIL ${name}\n    ${e.message}`); process.exitCode = 1; }
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** cooldownMs=1：睡 10ms 冷却必过，可快速构造 open→half-open 循环 */
const fastHealth = (escalateAfter = 3) =>
  new BackendHealthTable({
    threshold: 2,
    cooldownMs: 1,
    maxCooldownMs: 5,
    quotaCooldownMs: 1,
    authCooldownMs: 1,
    probeEscalateAfter: escalateAfter,
  });

const KEY = 'pa/dead-model';

/** 走一轮完整的「熔断 → 冷却过期 → half-open → 探测失败」循环 */
async function oneProbeCycle(ht, key = KEY) {
  // 推到 open：threshold=2，两次 transient
  ht.recordFail(key, 'transient', 'x');
  ht.recordFail(key, 'transient', 'x');
  await sleep(10); // 冷却 1ms，必过期
  ht.tryEnterHalfOpen(key); // open → half-open
  assert.equal(ht.snapshot().find((b) => b.key === key)?.circuit, 'half-open');
  // half-open 中再失败：探测失败 → open（这是 bumpCircuit 的 half-open 分支）
  ht.recordFail(key, 'transient', 'probe-fail');
}

// ── 1. latch 行为 ─────────────────────────────────────────
await okA('探测连败 2 轮不触发，第 3 轮置起 latch', async () => {    const ht = fastHealth(3);
    await oneProbeCycle(ht);
    assert.equal(ht.hasEscalation(KEY), false, '第 1 轮不该触发');
    await oneProbeCycle(ht);
    assert.equal(ht.hasEscalation(KEY), false, '第 2 轮不该触发');
    await oneProbeCycle(ht);
    assert.equal(ht.hasEscalation(KEY), true, '第 3 轮必须触发');
    // 消费后清掉
    assert.equal(ht.consumeEscalation(KEY), true);
    assert.equal(ht.hasEscalation(KEY), false, '消费后清零');
    assert.equal(ht.consumeEscalation(KEY), false, '重复消费返回 false');
});

await okA('探测成功清零连败计数（活过来的源不受牵连）', async () => {    const ht = fastHealth(3);
    await oneProbeCycle(ht); // 1 轮
    await oneProbeCycle(ht); // 2 轮
    // 探测成功：连败证据作废
    ht.recordOk(KEY, 100);
    await oneProbeCycle(ht); // 又 1 轮，但从零开始
    assert.equal(ht.hasEscalation(KEY), false, '成功后应重新计数，1 轮不触发');
    await oneProbeCycle(ht);
    await oneProbeCycle(ht);
    assert.equal(ht.hasEscalation(KEY), true, '重新累计到 3 轮该触发');
});

await okA('escalateAfter=0 关闭本机制', async () => {    const ht = fastHealth(0);
    for (let i = 0; i < 8; i++) await oneProbeCycle(ht);
    assert.equal(ht.hasEscalation(KEY), false);
});

await okA('snapshot 暴露 probeFails（界面可见）', async () => {    const ht = fastHealth(99); // 不触发升级，只看计数
    await oneProbeCycle(ht);
    await oneProbeCycle(ht);
    const snap = ht.snapshot().find((b) => b.key === KEY);
    assert.equal(snap.probeFails, 2);
});

// ── 2. recordEscalation 记组 ──────────────────────────────
await okA('升级直接记 1 组，攒满 groupThreshold 进入冷却', async () => {    const seq = new SequenceScheduler(normalizeSeqConfig({
      groupSize: 100, groupThreshold: 3, cooldownMs: 60_000, cooldownJitter: 0,
    }));
    // 三个独立 rid 的常规失败：consecutive 涨，但 groupSize=100 攒不成组
    seq.recordFail('k', 'r1');
    seq.recordFail('k', 'r2');
    seq.recordFail('k', 'r3');
    let snap = seq.snapshot().find((x) => x.key === 'k');
    assert.equal(snap.groups, 0, '常规路径攒不成组');
    assert.equal(snap.skipped, false, '未冷却');

    // 升级 1 次 = 记 1 组
    seq.recordEscalation('k');
    snap = seq.snapshot().find((x) => x.key === 'k');
    assert.equal(snap.groups, 1);

    // 再升 2 次 → 3 组 = 达阈值 → 冷却
    seq.recordEscalation('k');
    seq.recordEscalation('k');
    snap = seq.snapshot().find((x) => x.key === 'k');
    assert.equal(snap.cooling, true, '达 groupThreshold 必须进冷却');
    assert.equal(snap.skipped, true);
});

await okA('冷却中的升级信号被忽略（不续期、不重复记组）', async () => {    const seq = new SequenceScheduler(normalizeSeqConfig({
      groupSize: 1, groupThreshold: 1, cooldownMs: 60_000, cooldownJitter: 0,
    }));
    seq.recordFail('k', 'r1'); // groupSize=1 → 立刻 1 组 → 冷却
    let snap = seq.snapshot().find((x) => x.key === 'k');
    assert.equal(snap.cooling, true);
    const remainBefore = snap.cooldownRemainMs;
    // 冷却中再升级：直接忽略
    seq.recordEscalation('k');
    snap = seq.snapshot().find((x) => x.key === 'k');
    assert.equal(snap.groups, 1, '冷却中不重复记组');
    assert.ok(snap.cooldownRemainMs <= remainBefore, '冷却不因升级延长');
});

// ── 3. 端到端语义：连败 3 轮 + 组阈值 1 = 升级即冷却 ──
await okA('端到端：探测连败 3 轮 → 升级 1 组 → groupThreshold=1 时立即冷却', async () => {    const ht = fastHealth(3);
    const seq = new SequenceScheduler(normalizeSeqConfig({
      groupSize: 100, groupThreshold: 1, cooldownMs: 60_000, cooldownJitter: 0,
    }));
    // 模拟 server 的消费循环：失败记账 → 检查升级 latch → 记组
    for (let round = 0; round < 3; round++) {
      await oneProbeCycle(ht);
      if (ht.consumeEscalation(KEY)) seq.recordEscalation(KEY);
    }
    const snap = seq.snapshot().find((x) => x.key === KEY);
    assert.equal(snap.cooling, true, '连败 3 轮 + 阈值 1 → 必须已进小时级冷却');
    assert.equal(snap.skipped, true, '调度层必须跳过它');
});

console.log(`\nprobe-escalate: ${pass} 项通过${failed ? `，${failed} 项失败` : ''}`);
process.exit(failed ? 1 : 0);
