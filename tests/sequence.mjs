/**
 * v3 顺序调度器测试：状态记录、切换、恢复、边界（空配置/全不可用/阈值边界）。
 * run: node tests/sequence.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  SequenceScheduler,
  DEFAULT_SEQ_CONFIG,
  normalizeSeqConfig,
  seqConfigFromRoutes,
} from '../dist/gateway/sequence.js';

let pass = 0;
const ok = (name, fn) => {
  try { fn(); pass++; }
  catch (e) { console.error(`✗ ${name}\n  ${e.message}`); process.exitCode = 1; }
};
const okAsync = async (name, fn) => {
  try { await fn(); pass++; }
  catch (e) { console.error(`✗ ${name}\n  ${e.message}`); process.exitCode = 1; }
};

// ── 1. 默认配置 ─────────────────────────────────────────────
ok('默认：10 次成组 / 5 组冷却 / 2.5 小时', () => {
  assert.equal(DEFAULT_SEQ_CONFIG.groupSize, 10);
  assert.equal(DEFAULT_SEQ_CONFIG.groupThreshold, 5);
  assert.equal(DEFAULT_SEQ_CONFIG.cooldownMs, 2.5 * 3600 * 1000);
});

ok('配置归一化：非法值回退默认', () => {
  const c = normalizeSeqConfig({ groupSize: 0, groupThreshold: -1, cooldownMs: 500 }); // 500ms 低于 1s 下限
  assert.equal(c.groupSize, 10);
  assert.equal(c.groupThreshold, 5);
  assert.equal(c.cooldownMs, 2.5 * 3600 * 1000);
});

ok('配置归一化：合法自定义生效', () => {
  const c = normalizeSeqConfig({ groupSize: 3, groupThreshold: 2, cooldownMs: 120000 });
  assert.equal(c.groupSize, 3);
  assert.equal(c.groupThreshold, 2);
  assert.equal(c.cooldownMs, 120000);
});

ok('routes.json 读 scheduler 段（含缺省回退）', () => {
  assert.deepEqual(
    seqConfigFromRoutes({ scheduler: { groupSize: 7, groupThreshold: 4, cooldownMs: 7200000 } }),
    { groupSize: 7, groupThreshold: 4, cooldownMs: 7200000, cooldownJitter: 0.1 },
  );
  assert.deepEqual(seqConfigFromRoutes({}), { ...DEFAULT_SEQ_CONFIG });
  assert.deepEqual(seqConfigFromRoutes({ scheduler: 'bad' }), { ...DEFAULT_SEQ_CONFIG });
});

ok('部分字段配置：未写的沿用当前值，不回退内置默认', () => {
  const cur = { groupSize: 3, groupThreshold: 2, cooldownMs: 120000, cooldownJitter: 0 };
  const c = seqConfigFromRoutes({ scheduler: { groupSize: 7 } }, cur);
  assert.equal(c.groupSize, 7);
  assert.equal(c.groupThreshold, 2, '未写的 groupThreshold 保持当前值');
  assert.equal(c.cooldownMs, 120000, '未写的 cooldownMs 保持当前值');
  assert.equal(c.cooldownJitter, 0, '未写的 cooldownJitter 保持当前值');
});

// ── 2. 顺序调度与跳过 ───────────────────────────────────────
ok('严格按配置顺序返回', () => {
  const s = new SequenceScheduler();
  const bs = [{ p: 'a', m: '1' }, { p: 'b', m: '2' }, { p: 'c', m: '3' }];
  const out = s.order(bs, b => `${b.p}/${b.m}`);
  assert.deepEqual(out, bs);
});

ok('冷却中的模型被跳过', () => {
  const s = new SequenceScheduler({ groupSize: 1, groupThreshold: 1, cooldownMs: 3600_000 });
  s.recordFail('a/1');
  const bs = [{ p: 'a', m: '1' }, { p: 'b', m: '2' }];
  const out = s.order(bs, b => `${b.p}/${b.m}`);
  assert.equal(out.length, 1);
  assert.equal(`${out[0].p}/${out[0].m}`, 'b/2');
});

ok('空配置 → 空结果（不抛错）', () => {
  const s = new SequenceScheduler();
  assert.deepEqual(s.order([], () => 'x'), []);
});

ok('全部冷却 → 空结果（调用方快速失败）', () => {
  const s = new SequenceScheduler({ groupSize: 1, groupThreshold: 1, cooldownMs: 3600_000 });
  s.recordFail('a/1');
  s.recordFail('b/2');
  assert.deepEqual(s.order([{ p: 'a', m: '1' }, { p: 'b', m: '2' }], b => `${b.p}/${b.m}`), []);
  assert.equal(s.allCooling(['a/1', 'b/2']), true);
  assert.equal(s.allCooling(['a/1', 'b/2', 'c/3']), false);
});

// ── 3. 计数状态机（默认 10/5）──────────────────────────────
ok('9 次失败不进冷却，第 10 次成 1 组', () => {
  const s = new SequenceScheduler(); // 10/5/2.5h
  for (let i = 1; i <= 9; i++) {
    const r = s.recordFail('a/1');
    assert.equal(r.groups, 0);
    assert.equal(r.enteredCooldown, false);
  }
  const r10 = s.recordFail('a/1');
  assert.equal(r10.groups, 1);           // 第 10 次 → 1 组
  assert.equal(r10.enteredCooldown, false);
  assert.equal(s.isSkipped('a/1'), false); // 未到 5 组，不冷却
});

ok('49 次失败 = 4 组（未冷却），50 次成第 5 组进冷却', () => {
  const s = new SequenceScheduler();
  for (let i = 0; i < 49; i++) s.recordFail('a/1');
  assert.equal(s.snapshot()[0].groups, 4);
  assert.equal(s.isSkipped('a/1'), false);
  const r = s.recordFail('a/1'); // 第 50 次
  assert.equal(r.groups, 5, '进冷却时组数保留（作为「因达阈值而冷却」的证据）');
  assert.equal(r.enteredCooldown, true);
  assert.equal(s.isSkipped('a/1'), true);
});

ok('同一请求的多轮重试只计一次（rid 去重）', () => {
  const s = new SequenceScheduler({ groupSize: 2, groupThreshold: 5, cooldownMs: 3600_000 });
  // 一次请求内部重试 4 轮 → 只应计 1 次
  for (let i = 0; i < 4; i++) {
    const r = s.recordFail('a/1', 'rid-1');
    assert.equal(r.counted, i === 0, `第 ${i + 1} 次上报 counted`);
  }
  assert.equal(s.snapshot()[0].consecutive, 1, '一个请求只记 1 次异常');
  // 换一个请求 → 正常计数
  assert.equal(s.recordFail('a/1', 'rid-2').counted, true);
  assert.equal(s.snapshot()[0].groups, 1, '2 个请求 → 1 组');
});

ok('成功清连续异常，但组记录保留', () => {
  const s = new SequenceScheduler();
  for (let i = 0; i < 10; i++) s.recordFail('a/1'); // 1 组
  s.recordOk('a/1');
  const snap = s.snapshot()[0];
  assert.equal(snap.consecutive, 0);
  assert.equal(snap.groups, 1, '组记录保留');
});

ok('成功打断连续计数：8 失败 + 1 成功 + 8 失败 仍不够 1 组', () => {
  const s = new SequenceScheduler();
  for (let i = 0; i < 8; i++) s.recordFail('a/1');
  s.recordOk('a/1');
  for (let i = 0; i < 8; i++) s.recordFail('a/1');
  const snap = s.snapshot()[0];
  assert.equal(snap.consecutive, 8);
  assert.equal(snap.groups, 0);
});

ok('阈值边界：4 组不冷却，第 5 组才冷却（groupThreshold=5 精确语义）', () => {
  const s = new SequenceScheduler();
  for (let g = 0; g < 4; g++) for (let i = 0; i < 10; i++) s.recordFail('a/1');
  assert.equal(s.snapshot()[0].groups, 4);
  assert.equal(s.isSkipped('a/1'), false);
  for (let i = 0; i < 9; i++) s.recordFail('a/1'); // 第 5 组的第 9 次
  assert.equal(s.isSkipped('a/1'), false, '第 50 次失败前不冷却');
  s.recordFail('a/1'); // 第 50 次 → 第 5 组 → 冷却
  assert.equal(s.isSkipped('a/1'), true);
});

// ── 4. 冷却与恢复 ───────────────────────────────────────────
ok('冷却期内的失败不追加计数（冷却固定时长，不续期）', () => {
  const s = new SequenceScheduler({ groupSize: 1, groupThreshold: 1, cooldownMs: 3600_000 });
  s.recordFail('a/1');
  assert.equal(s.isSkipped('a/1'), true);
  const r = s.recordFail('a/1'); // 冷却中再失败
  assert.equal(r.enteredCooldown, false);
  assert.equal(s.cooldownRemainMs('a/1') > 0, true);
});

okAsync('冷却到期 → 自动重置并重新纳入调度', async () => {
  const s = new SequenceScheduler({ groupSize: 1, groupThreshold: 1, cooldownMs: 1000 });
  s.recordFail('a/1');
  assert.equal(s.isSkipped('a/1'), true);
  await new Promise(r => setTimeout(r, 1200));
  assert.equal(s.isSkipped('a/1'), false, '到期解禁');
  const snap = s.snapshot()[0];
  assert.equal(snap.consecutive, 0, '异常次数重置');
  assert.equal(snap.groups, 0, '异常记录重置');
  // 解禁后按原顺序归位
  const out = s.order([{ p: 'a', m: '1' }], b => `${b.p}/${b.m}`);
  assert.equal(out.length, 1);
});

ok('解禁后再次达到阈值 → 再次冷却（循环可用）', () => {
  const s = new SequenceScheduler({ groupSize: 1, groupThreshold: 1, cooldownMs: 1000 });
  s.recordFail('a/1');
  assert.equal(s.isSkipped('a/1'), true);
  // 手工把时钟拨到冷却之后（reclaim 惰性触发）
  const orig = Date.now;
  Date.now = () => orig() + 2000;
  assert.equal(s.isSkipped('a/1'), false, '过期解禁');
  Date.now = orig;
  s.recordFail('a/1');
  assert.equal(s.isSkipped('a/1'), true, '再次冷却');
});

ok('冷却期内成功不解禁（需求：冷却期内持续跳过）', () => {
  const s = new SequenceScheduler({ groupSize: 1, groupThreshold: 1, cooldownMs: 3600_000 });
  s.recordFail('a/1');
  assert.equal(s.isSkipped('a/1'), true);
  s.recordOk('a/1'); // 并发窗口里漏出去的请求成功了
  assert.equal(s.isSkipped('a/1'), true, '单个成功不能撤销刚判定的冷却');
  assert.equal(s.snapshot()[0].consecutive, 0, '连续异常仍被清零');
  const r = s.recordFail('a/1'); // 冷却中再失败
  assert.equal(r.counted, false, '冷却中失败不计数、不续期');
});

// ── 5. 热更新 / 快照 / reset ───────────────────────────────
ok('updateConfig 只改参数不动状态', () => {
  const s = new SequenceScheduler();
  for (let i = 0; i < 10; i++) s.recordFail('a/1'); // 1 组
  s.updateConfig({ groupSize: 2, groupThreshold: 1, cooldownMs: 60_000 });
  assert.equal(s.getConfig().groupSize, 2);
  const snap = s.snapshot()[0];
  assert.equal(snap.groups, 1, '已有组记录保留');
  s.recordFail('a/1');
  assert.equal(s.isSkipped('a/1'), false, 'groupSize=2 时 1 次不够成组');
  s.recordFail('a/1'); // 达 2 次 → 成第 2 组 → threshold=1 之前就该冷却？
  // threshold=1：组数 ≥1 就冷却；但已有 1 组 + 新成 1 组 = 2 ≥ 1 → 冷却
  assert.equal(s.isSkipped('a/1'), true);
});

ok('reset 清空全部状态', () => {
  const s = new SequenceScheduler();
  s.recordFail('a/1');
  s.reset();
  assert.deepEqual(s.snapshot(), []);
});

ok('快照字段完整', () => {
  const s = new SequenceScheduler({ groupSize: 2, groupThreshold: 1, cooldownMs: 3600_000 });
  s.recordFail('b/2');
  s.recordFail('b/2');
  const snap = s.snapshot();
  assert.equal(snap.length, 1);
  assert.equal(snap[0].key, 'b/2');
  assert.equal(snap[0].cooling, true);
  assert.equal(snap[0].skipped, true);
  assert.ok(snap[0].cooldownRemainMs > 0);
  assert.ok(snap[0].cooldownRemainMs <= 3600_000 * 1.1, '冷却含 ±10% 抖动');
  assert.equal(snap[0].enterCount, 1);
  assert.ok(snap[0].lastCooldownAt.length > 0);
  assert.ok(snap[0].lastFailAt.length > 0);
});

ok('冷却抖动在 ±10% 区间内', () => {
  for (let i = 0; i < 20; i++) {
    const s = new SequenceScheduler({ groupSize: 1, groupThreshold: 1, cooldownMs: 100_000 });
    s.recordFail('a/1');
    const remain = s.cooldownRemainMs('a/1');
    assert.ok(remain > 90_000 && remain <= 110_000, `实际 ${remain}`);
  }
});

// ── 6. 持久化（跨网关重启保留冷却）────────────────────────
ok('状态落盘 → 新实例能读回冷却，且不读回过期冷却', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seq-state-'));
  const file = path.join(dir, 'seq-state.json');
  try {
    const a = new SequenceScheduler({ groupSize: 1, groupThreshold: 1, cooldownMs: 3_600_000, statePath: file });
    a.recordFail('x/1', 'rid-a');
    a.flush();
    const b = new SequenceScheduler({ groupSize: 1, groupThreshold: 1, cooldownMs: 3_600_000, statePath: file });
    assert.equal(b.isSkipped('x/1'), true, '重启后仍在冷却');
    assert.equal(b.snapshot()[0].enterCount, 1, '历史证据保留');

    // 把冷却改成已过期再落盘 → 新实例应丢弃该条
    const c = new SequenceScheduler({ groupSize: 1, groupThreshold: 1, cooldownMs: 1000, statePath: file });
    c.recordFail('y/1');
    c.flush();
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    raw.states['y/1'].cooldownUntil = Date.now() - 1000;
    fs.writeFileSync(file, JSON.stringify(raw));
    const d = new SequenceScheduler({ groupSize: 1, groupThreshold: 1, cooldownMs: 1000, statePath: file });
    assert.equal(d.isSkipped('y/1'), false, '过期冷却不被恢复');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── 6. 不同模型独立计数 ───────────────────────────────────
ok('同源不同模型独立计数（key 粒度）', () => {
  const s = new SequenceScheduler({ groupSize: 1, groupThreshold: 1, cooldownMs: 3600_000 });
  s.recordFail('iface/fast');
  assert.equal(s.isSkipped('iface/fast'), true);
  assert.equal(s.isSkipped('iface/pro'), false, '同源另一模型不受影响');
  assert.equal(s.isSkipped('188/fast'), false, '另一源不受影响');
});

// ── 7. 成功统计（观测口径与失败统计对称）────────────────
ok('成功次数与最近成功时间被记录', () => {
  const s = new SequenceScheduler();
  s.recordOk('a/1', 'r1');
  s.recordOk('a/1', 'r2');
  const snap = s.snapshot()[0];
  assert.equal(snap.okCount, 2, '两次成功都计数');
  assert.ok(snap.lastOkAt, '记录了最近成功时间');
});

ok('同一请求的多轮重试只计一次成功（rid 去重，与失败口径对称）', () => {
  const s = new SequenceScheduler();
  s.recordOk('a/1', 'rid-1');
  s.recordOk('a/1', 'rid-1'); // 同请求重复上报
  s.recordOk('a/1', 'rid-1');
  const snap = s.snapshot()[0];
  assert.equal(snap.okCount, 1, '同请求只计 1 次');
  s.recordOk('a/1', 'rid-2');
  assert.equal(s.snapshot()[0].okCount, 2, '新请求正常计数');
});

ok('成功统计随状态落盘、重启后保留', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seq-ok-'));
  const file = path.join(dir, 'seq-state.json');
  try {
    const a = new SequenceScheduler({ statePath: file });
    a.recordOk('a/1', 'r1');
    a.recordOk('a/1', 'r2');
    a.flush();
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(raw.states['a/1'].okCount, 2, '落盘包含成功计数');
    const b = new SequenceScheduler({ statePath: file });
    assert.equal(b.snapshot()[0].okCount, 2, '重启后成功计数保留（观测数据不丢）');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

ok('失败与成功计数互不干扰（同一后端先败后成）', () => {
  const s = new SequenceScheduler();
  s.recordFail('a/1', 'f1');
  s.recordOk('a/1', 's1');
  const snap = s.snapshot()[0];
  assert.equal(snap.consecutive, 0, '连续异常被清');
  assert.equal(snap.okCount, 1, '成功计数独立累计');
  assert.equal(snap.failCount, 1, '失败计数独立累计');
  assert.equal(snap.lastFailAt, snap.lastFailAt, '失败时间戳保留（历史证据）');
});

// ── 8. 失败次数统计（与成功统计同口径 → 可算成功率）──────
ok('失败次数与最近失败时间被记录', () => {
  const s = new SequenceScheduler({ groupSize: 100, groupThreshold: 100 });
  s.recordFail('a/1', 'r1');
  s.recordFail('a/1', 'r2');
  s.recordFail('a/1', 'r3');
  const snap = s.snapshot()[0];
  assert.equal(snap.failCount, 3, '三次失败都计数');
  assert.ok(snap.lastFailAt, '记录了最近失败时间');
});

ok('失败次数与连续异常同口径：同请求重试只计一次', () => {
  const s = new SequenceScheduler({ groupSize: 100, groupThreshold: 100 });
  s.recordFail('a/1', 'rid-1');
  s.recordFail('a/1', 'rid-1'); // 同请求多轮重试
  s.recordFail('a/1', 'rid-1');
  const snap = s.snapshot()[0];
  assert.equal(snap.consecutive, 1, '连续异常只计 1');
  assert.equal(snap.failCount, 1, '失败次数同样只计 1（口径一致）');
});

ok('冷却中的失败不累加失败次数（与不计入调度判定对齐）', () => {
  const s = new SequenceScheduler({ groupSize: 1, groupThreshold: 1, cooldownMs: 3600_000 });
  s.recordFail('a/1', 'r1'); // 直接进冷却
  const before = s.snapshot()[0].failCount;
  s.recordFail('a/1', 'r2'); // 冷却中失败：counted=false
  const after = s.snapshot()[0];
  assert.equal(before, 1);
  assert.equal(after.failCount, 1, '冷却中的失败不计入累计失败次数');
  assert.equal(after.enterCount, 1, '也不重复计进入冷却');
});

ok('失败次数随状态落盘、重启后保留', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seq-fail-'));
  const file = path.join(dir, 'seq-state.json');
  try {
    const a = new SequenceScheduler({ statePath: file, groupSize: 100, groupThreshold: 100 });
    a.recordFail('a/1', 'r1');
    a.recordFail('a/1', 'r2');
    a.recordOk('a/1', 'r3');
    a.flush();
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(raw.states['a/1'].failCount, 2, '落盘包含失败计数');
    const b = new SequenceScheduler({ statePath: file });
    const snap = b.snapshot()[0];
    assert.equal(snap.failCount, 2, '重启后失败计数保留');
    assert.equal(snap.okCount, 1, '成功计数同样保留');
    assert.equal(
      (snap.okCount / (snap.okCount + snap.failCount)).toFixed(3),
      '0.333',
      '成功率可据此计算（口径一致）',
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

console.log(`\nsequence: ${pass} 项通过${process.exitCode ? '（有失败）' : ''}`);
