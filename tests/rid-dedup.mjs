/**
 * rid 去重窗口回归：交错到达的同一请求不能被重复计数。
 *
 * 背景（真实 seq-state.json）：
 *
 *   workbuddy/131/sensenova-6.8-flash-lite   consec=2 groups=0
 *
 * 这个后端连挂了 26 次 attempt 记录，却只被计了 2 次。查日志发现 26 次
 * attempt 实际只来自 4 个独立请求 —— 说明 rid 去重本身是**对的**。
 *
 * 但去重实现只有一个 `lastReq` 单槽：并发场景下同一后端会被 A → B → A
 * 交错命中，B 直接覆盖掉 A 的记录，A 的第二次上报于是被当成全新请求再计
 * 一次。一条请求能把组阈值放大成 N 倍，让「本来该冷却的源」迟迟进不了冷却。
 *
 * 本测试构造交错序列，验证：
 *   1. 同 rid 交错上报只计一次
 *   2. 不同 rid 正常累计（不能因为去重把真失败也吞掉）
 *   3. 去重窗口有上限，不会无限增长
 */
import assert from 'node:assert/strict';
import {
  SequenceScheduler,
  normalizeSeqConfig,
} from '../dist/gateway/sequence.js';

let pass = 0;
const ok = (name, fn) => {
  try { fn(); pass++; console.log(`  ok ${name}`); }
  catch (e) { console.error(`  FAIL ${name}\n    ${e.message}`); process.exitCode = 1; }
};

const mk = (cfg = {}) =>
  new SequenceScheduler(normalizeSeqConfig({ groupSize: 100, groupThreshold: 100, cooldownJitter: 0, ...cfg }));

const KEY = 'workbuddy/131/sensenova-6.8-flash-lite';

// ── 1. 连续同 rid：只计一次（原有行为不能丢） ──────────────
ok('同 rid 连续上报只计一次', () => {
  const s = mk();
  for (let i = 0; i < 10; i++) s.recordFail(KEY, 'rid-a');
  assert.equal(s.snapshot().find(x => x.key === KEY).consecutive, 1);
});

// ── 2. 交错 rid：这才是 bug 所在 ───────────────────────────
ok('交错上报 A→B→A 不会把 A 重复计数', () => {
  const s = mk();
  s.recordFail(KEY, 'rid-a');   // A 第 1 次 → 计 1
  s.recordFail(KEY, 'rid-b');   // B       → 计 2
  s.recordFail(KEY, 'rid-a');   // A 又回来 → 单槽实现会误计成 3
  s.recordFail(KEY, 'rid-a');   // 再回来   → 仍不该计
  const snap = s.snapshot().find(x => x.key === KEY);
  assert.equal(snap.consecutive, 2, `期望 2（A、B 各一次），实际 ${snap.consecutive}`);
});

// 三个请求反复交错的更严苛版本
ok('三请求长时间交错，每个 rid 仍只计一次', () => {
  const s = mk();
  const rids = ['r1', 'r2', 'r3'];
  for (let round = 0; round < 5; round++) for (const r of rids) s.recordFail(KEY, r);
  const snap = s.snapshot().find(x => x.key === KEY);
  assert.equal(snap.consecutive, 3, `期望 3，实际 ${snap.consecutive}`);
});

// ── 3. 不能因为去重把真实失败吞掉 ──────────────────────────
ok('不同 rid 正常累计（去重不能过度）', () => {
  const s = mk();
  for (let i = 0; i < 7; i++) s.recordFail(KEY, `rid-${i}`);
  const snap = s.snapshot().find(x => x.key === KEY);
  assert.equal(snap.consecutive, 7);
});

// ── 4. 窗口有上限 ─────────────────────────────────────────
ok('去重窗口不会无限增长（超过上限后老 rid 被淘汰）', () => {
  const s = mk({ groupSize: 1000, groupThreshold: 1000 });
  // 灌 200 个不同 rid：每个都该计一次
  // 注意用 failCount 断言（consecutive 会随成组归零，那是正常语义）
  for (let i = 0; i < 200; i++) s.recordFail(KEY, `rid-${i}`);
  assert.equal(s.snapshot().find(x => x.key === KEY).failCount, 200, '不同请求必须都计数');
  // 再上报一个很早的 rid（已滑出窗口）：这时允许重新计一次，
  // 因为窗口只保留最近的若干个，老 rid 的「在途」假定不再成立。
  s.recordFail(KEY, 'rid-0');
  assert.equal(s.snapshot().find(x => x.key === KEY).failCount, 201);
});

// ── 5. 真实场景回放：4 个请求各带多轮重试 ──────────────────
ok('回放线上场景：4 个请求 × 多轮重试 = 只计 4 次', () => {
  const s = mk();
  // 131 今天真实发生的 4 个 rid，每个后端内重试多轮
  const real = ['bbd71178', '6032ca94', '12efd129', '958509a8'];
  for (const rid of real) {
    const rounds = rid === '958509a8' ? 2 : 10; // 最后一个只被打到轮 2 就超预算了
    for (let i = 0; i < rounds; i++) s.recordFail(KEY, rid);
  }
  const snap = s.snapshot().find(x => x.key === KEY);
  assert.equal(snap.consecutive, 4, `4 个独立请求应计 4 次，实际 ${snap.consecutive}`);
  assert.equal(snap.failCount, 4, `观测计数也应同口径，实际 ${snap.failCount}`);
});

console.log(`\nrid-dedup: ${pass} 项通过${process.exitCode ? '，有失败' : ''}`);
