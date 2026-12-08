/**
 * v3 顺序调度器：按组内配置顺序依次请求，配合「连续异常 → 成组 → 组阈值 → 冷却」的状态机。
 *
 * 与 BackendHealthTable（熔断/探测/信号量）并存、职责互补：
 *   - BackendHealthTable：单后端瞬时熔断（threshold 次 → open → half-open 探测恢复）
 *   - 本模块：**组级**的长期冷却管理（10 次连续异常 = 1 组，5 组 → 停用 2–3 小时）
 *
 * 状态机（key = profile/model）：
 *
 *   正常 ──失败──> consecutive++（成功清零，组记录保留）
 *        │           │ 每 10 次（groupSize，可配）→ groups++
 *        │           │ groups ≥ 5（groupThreshold，可配）→ 进入冷却（cooldownMs，可配，默认 2.5h）
 *        │           ▼
 *        │        冷却中（isSkipped = true，调度必须跳过；期间成功也不解禁）
 *        │           │ 到期 → 全部重置（consecutive=0, groups=0）→ 重新纳入
 *        ▼
 *      成功 → consecutive=0（groups 保留）
 *
 * 设计取舍：
 *   - 冷却到期按请求惰性检查（无定时器线程）；状态落盘后可跨重启保留
 *   - 冷却结束不自动「探测」，直接按原顺序归位：组内本来就有多个模型互相兜底，
 *     探测语义与 BackendHealthTable 重复；这里管的是「别反复打已知限流的源」
 *   - 冷却时长按 cooldownJitter 抖动，避免同批后端在同一秒集体解禁造成脉冲
 *   - **同一请求的多轮重试只计一次**（reqKey 去重）：否则 retry=N 会让「10 次异常」
 *     实际变成「10/(N+1) 个请求」，阈值语义被放大
 */

import fs from 'node:fs';
import path from 'node:path';

/** 单个模型的调度状态 */
interface SeqState {
  /** 连续异常次数（成功清零） */
  consecutive: number;
  /** 已累计的异常组数（成功不清零；冷却结束清零） */
  groups: number;
  /** 冷却截止时间戳（0 = 未在冷却） */
  cooldownUntil: number;
  /**
   * 手动停用截止时间戳（0 = 未手动停用）。
   *
   * 与自动冷却刻意分开存：自动冷却背后是「攒够异常证据」，手动停用是运营判断
   * （源欠费、要下线），两者解除条件不同 —— 手动恢复不该顺手抹掉自动冷却的证据，
   * 自动冷却到期也不该把人工停用的模型放回来。
   */
  blockedUntil: number;
  /** 累计进入冷却次数（仅观测，不参与判定） */
  enterCount: number;
  /** 最近一次进入冷却的时间戳（0 = 从未） */
  lastCooldownAt: number;
  /** 最近一次计数的请求 id（同请求多轮重试去重） */
  lastReq: string;
  /**
   * 最近计过数的请求 id 窗口（环形，只保留最近若干个）。
   *
   * 为什么不能只用 lastReq 单槽：并发场景下同一后端会被 A → B → A 这样交错
   * 命中，单槽记录会被 B 覆盖，A 的第二次上报于是被当成新请求再计一次 ——
   * 一条请求能把阈值放大成 N 次。单槽只能挡住「连续同 rid」这种最简单的情形。
   */
  recentReqs: string[];
  /** 最近一次失败时间戳（0 = 从未） */
  lastFailAt: number;
  /** 累计失败次数（仅观测，不参与判定；与 okCount 同口径：rid 去重） */
  failCount: number;
  /** 累计成功次数（仅观测，不参与判定；与 lastFailAt 口径对称） */
  okCount: number;
  /** 最近一次成功时间戳（0 = 从未） */
  lastOkAt: number;
  /** 最近一次成功的请求 id（同请求去重，与 lastReq 对称） */
  lastOkReq: string;
}

/** 调度配置（全部可配，routes.json 顶层 scheduler 字段） */
export interface SeqConfig {
  /** 连续异常多少次记为 1 组（默认 10） */
  groupSize: number;
  /** 异常组达到多少组进入冷却（默认 5） */
  groupThreshold: number;
  /** 冷却基准时长 ms（默认 2.5 小时 = 9000000，需求给 2–3 小时区间） */
  cooldownMs: number;
  /** 冷却抖动比例（0–0.5，默认 0.1 → 2.25–2.75h），0 = 不抖动 */
  cooldownJitter: number;
}

export const DEFAULT_SEQ_CONFIG: SeqConfig = {
  groupSize: 10,
  groupThreshold: 5,
  cooldownMs: 2.5 * 60 * 60 * 1000,
  cooldownJitter: 0.1,
};

export interface SeqSnapshot {
  key: string;
  consecutive: number;
  groups: number;
  cooling: boolean;
  cooldownRemainMs: number;
  /** 本模型是否应被调度跳过（自动冷却 或 手动停用） */
  skipped: boolean;
  /** 是否处于手动停用（区别于自动冷却） */
  blocked: boolean;
  /** 手动停用剩余毫秒（0 = 未手动停用） */
  blockedRemainMs: number;
  /** 当前跳过原因：auto = 异常累积冷却，manual = 手动停用 */
  skipReason: 'auto' | 'manual' | '';
  /** 累计进入冷却次数 */
  enterCount: number;
  /** 最近一次进入冷却的时间（ISO，空串 = 从未） */
  lastCooldownAt: string;
  /** 最近一次失败时间（ISO，空串 = 从未） */
  lastFailAt: string;
  /** 累计失败次数（仅观测；与 okCount 同口径，可据此算成功率） */
  failCount: number;
  /** 累计成功次数（仅观测） */
  okCount: number;
  /** 最近一次成功时间（ISO，空串 = 从未） */
  lastOkAt: string;
}

/** 构造函数参数：调度配置 + 可选的状态落盘路径 */
export type SequenceSchedulerOptions = Partial<SeqConfig> & { statePath?: string };

/** 落盘结构（version 用于未来迁移） */
interface PersistedState {
  version: 1;
  savedAt: string;
  states: Record<string, Omit<SeqState, 'lastReq' | 'lastOkReq' | 'recentReqs'>>;
}

/** 一次失败上报后的状态迁移描述 */
export interface SeqTransition {
  consecutive: number;
  groups: number;
  enteredCooldown: boolean;
  /** 本次是否真的计入了计数（冷却中 / 同请求重复上报 → false） */
  counted: boolean;
}

/**
 * 顺序调度器。
 *
 * 用法（调用方 = 网关请求主循环）：
 *   const ordered = seq.order(usable, b => `${b.profile}/${b.model}`);
 *   ...请求失败 → seq.recordFail(key, rid)   // rid 用于「同请求只计一次」
 *   ...请求成功 → seq.recordOk(key)
 */
export class SequenceScheduler {
  private states = new Map<string, SeqState>();
  private cfg: SeqConfig;
  private statePath?: string;
  private saveTimer: NodeJS.Timeout | null = null;

  constructor(opts: SequenceSchedulerOptions = {}) {
    const { statePath, ...cfg } = opts;
    this.cfg = normalizeSeqConfig(cfg);
    this.statePath = statePath;
    this.load();
  }

  /** 热更新配置（routes.json scheduler 段变更时调用；只影响后续判定，不动已有状态） */
  updateConfig(cfg: Partial<SeqConfig>): void {
    this.cfg = normalizeSeqConfig(cfg);
  }

  getConfig(): SeqConfig {
    return { ...this.cfg };
  }

  /** 该模型当前是否必须被跳过（自动冷却 / 手动停用，两者任一未到期即跳过） */
  isSkipped(key: string): boolean {
    const s = this.states.get(key);
    if (!s) return false;
    const t = Date.now();
    let changed = false;
    // 手动停用到期：只清自身，不动异常计数
    if (s.blockedUntil > 0 && t >= s.blockedUntil) {
      s.blockedUntil = 0;
      changed = true;
    }
    if (s.cooldownUntil > 0 && t >= s.cooldownUntil) {
      this.reclaimOne(s); // 到期：重置并重新纳入（惰性回收，无定时器）
      changed = true;
    }
    if (changed) this.scheduleSave();
    return s.blockedUntil > t || s.cooldownUntil > t;
  }

  /** 跳过剩余毫秒（0 = 可调度）：自动冷却与手动停用取较大者 */
  cooldownRemainMs(key: string): number {
    const s = this.states.get(key);
    if (!s) return 0;
    const now = Date.now();
    const auto = s.cooldownUntil > 0 ? Math.max(0, s.cooldownUntil - now) : 0;
    const manual = s.blockedUntil > 0 ? Math.max(0, s.blockedUntil - now) : 0;
    return Math.max(auto, manual);
  }

  /**
   * 手动停用一个后端：运营介入用（某源欠费/要下线，不必等它攒够 50 次失败）。
   * 到期自动解除，不影响自动冷却与异常计数。
   */
  block(key: string, durationMs: number): number {
    const s = this.ensure(key);
    s.blockedUntil = Date.now() + Math.max(1000, Math.floor(durationMs));
    this.scheduleSave();
    return s.blockedUntil;
  }

  /** 解除手动停用（刻意不动自动冷却：那是另一套证据） */
  unblock(key: string): boolean {
    const s = this.states.get(key);
    if (!s || s.blockedUntil === 0) return false;
    s.blockedUntil = 0;
    this.scheduleSave();
    return true;
  }

  /** 恢复单个后端：清手动停用 + 自动冷却 + 异常计数（只保留历史统计） */
  resetKey(key: string): boolean {
    const s = this.states.get(key);
    if (!s) return false;
    this.reclaimOne(s);
    s.blockedUntil = 0;
    this.scheduleSave();
    return true;
  }

  /**
   * 按组内配置顺序返回可调度列表：
   * 冷却中的模型被剔除；全部在冷却时返回空数组（调用方据此快速失败，
   * 不再「明知不可用还逐个打一遍」）。
   */
  order<T>(backends: T[], keyOf: (b: T) => string): T[] {
    // 惰性回收：到期即重置（无定时器，检查时顺手做）
    this.reclaim();
    const out: T[] = [];
    for (const b of backends) {
      if (!this.isSkipped(keyOf(b))) out.push(b);
    }
    return out;
  }

  /**
   * 记一次失败：consecutive++；每 groupSize 次成组；组数达阈值进入冷却。
   *
   * @param reqKey 请求 id（rid）。同一后端在同一请求的多轮重试里只计一次，
   *               避免 retry=N 把「10 次异常」放大成「10/(N+1) 个请求」。
   */
  recordFail(key: string, reqKey = ''): SeqTransition {
    const s = this.ensure(key);
    const t = Date.now();

    // 冷却已到期但尚未被 order()/isSkipped() 回收：先按到期重置，再正常计数
    if (s.cooldownUntil > 0 && t >= s.cooldownUntil) this.reclaimOne(s);

    // 冷却中再失败：不计、不续期（冷却语义是固定时长，避免被无限延长）
    if (s.cooldownUntil > t) {
      return { consecutive: s.consecutive, groups: s.groups, enteredCooldown: false, counted: false };
    }

    // 同一请求的多轮重试：只计第一次
    if (reqKey && this.seenReq(s, reqKey)) {
      return { consecutive: s.consecutive, groups: s.groups, enteredCooldown: false, counted: false };
    }
    if (reqKey) this.rememberReq(s, reqKey);
    s.lastReq = reqKey;
    s.lastFailAt = t;
    // 累计失败次数：只在「真正计入调度判定」的失败上累加
    // （冷却中 / 同请求重复上报不计，与 okCount 的 rid 去重口径对称）
    s.failCount++;

    s.consecutive++;
    let enteredCooldown = false;
    if (s.consecutive >= this.cfg.groupSize) {
      s.consecutive = 0;
      s.groups++;
      if (s.groups >= this.cfg.groupThreshold) {
        s.cooldownUntil = t + this.cooldownSpan();
        s.enterCount++;
        s.lastCooldownAt = t;
        // groups 刻意不清零：留作「因达阈值而冷却」的证据，到期时由 reclaimOne 统一重置
        enteredCooldown = true;
      }
    }
    this.scheduleSave();
    return { consecutive: s.consecutive, groups: s.groups, enteredCooldown, counted: true };
  }

  /**
   * 熔断探测连败升级：直接记 1 组（跳过连续异常的攒组过程）。
   *
   * 背景：一个真死的源在熔断循环里打转（open 30s→half-open→失败→open…），
   * 每个熔断周期只产生 1 次「请求级失败」，groupSize=10 要 10 个独立请求
   * 才成 1 组 —— 低流量场景下组级冷却永远攒不满，死源整天留在轮换里。
   *
   * 探测连败 N 轮是比「连续失败」强得多的死亡信号（熔断周期都熬过了还是坏），
   * 所以每触发一次升级直接记 1 组，让小时级轨道尽快接手。
   *
   * 与 recordFail 的关系：升级组与常规组共用同一套 groups/cooldownUntil 状态，
   * 混在同一轨道里（都指向「这个源今天废了」），不另立炉灶。
   */
  recordEscalation(key: string): void {
    const s = this.ensure(key);
    const t = Date.now();
    if (s.cooldownUntil > 0 && t >= s.cooldownUntil) this.reclaimOne(s);
    // 冷却中：升级信号不需要处理，冷却本身就是更强的状态
    if (s.cooldownUntil > t) return;
    s.groups++;
    if (s.groups >= this.cfg.groupThreshold) {
      s.cooldownUntil = t + this.cooldownSpan();
      s.enterCount++;
      s.lastCooldownAt = t;
    }
    this.scheduleSave();
  }

  /**
   * 记一次成功：清连续异常，保留组记录（需求原文）。
   * **不解冷却**——需求要求「冷却期内持续跳过」；并发窗口里漏出去的成功请求
   * 不能把刚判定的问题源立刻放回来（否则 5 组证据白攒）。
   *
   * 观测统计：成功次数与最近成功时间与失败侧对称记录（同 key、同触发点），
   * rid 去重口径与 recordFail 一致——同一请求的多轮重试只计第一次成功，
   * 避免「重试到成功」被记成 N 次成功，与失败计数口径不对称。
   */
  recordOk(key: string, reqKey = ''): void {
    // 成功也要建条目：纯成功的后端（从没失败过）同样需要成功统计，
    // 否则界面只能看到「出过事」的后端，健康后端反而无数据。
    const s = this.ensure(key);
    const t = Date.now();
    // 成功统计：同请求去重（与 recordFail 的 lastReq 机制对称）
    if (reqKey && s.lastOkReq === reqKey) {
      // 同请求重复上报：不重复计数
    } else {
      s.lastOkReq = reqKey;
      s.okCount++;
      s.lastOkAt = t;
    }
    if (s.consecutive === 0) {
      this.scheduleSave();
      return;
    }
    s.consecutive = 0;
    this.scheduleSave();
  }

  /** 冷却到期的惰性回收：重置状态并重新纳入调度 */
  private reclaim(): void {
    const now = Date.now();
    let changed = false;
    for (const s of this.states.values()) {
      if (s.cooldownUntil > 0 && now >= s.cooldownUntil) {
        this.reclaimOne(s);
        changed = true;
      }
    }
    if (changed) this.scheduleSave();
  }

  /** 重置单个到期状态（需求原文：冷却结束后重置异常次数与异常记录并重新纳入） */
  private reclaimOne(s: SeqState): void {
    s.cooldownUntil = 0;
    s.consecutive = 0;
    s.groups = 0;
    // enterCount / lastCooldownAt / lastFailAt 保留：它们是历史证据，不参与判定
  }

  /** 该请求 id 是否已在去重窗口里（即本次失败已经计过数） */
  private seenReq(s: SeqState, reqKey: string): boolean {
    return reqKey === s.lastReq || s.recentReqs.includes(reqKey);
  }

  /**
   * 把请求 id 记进去重窗口。
   *
   * 窗口上限 32：并发在途请求数远小于这个数（per-backend inflight 上限 6），
   * 留这么多足够覆盖「同一条 fallback 链里反复回来」的情形，内存也可忽略。
   */
  private rememberReq(s: SeqState, reqKey: string): void {
    if (s.recentReqs.includes(reqKey)) return;
    s.recentReqs.push(reqKey);
    if (s.recentReqs.length > 32) s.recentReqs.shift();
  }

  /** 全部模型当前是否都不可用（调度层快速失败用） */
  allCooling(keys: string[]): boolean {
    this.reclaim();
    return keys.length > 0 && keys.every(k => this.isSkipped(k));
  }

  snapshot(): SeqSnapshot[] {
    this.reclaim();
    const out: SeqSnapshot[] = [];
    const t = Date.now();
    for (const [key, s] of this.states) {
      const manual = s.blockedUntil > t;
      const auto = s.cooldownUntil > t;
      out.push({
        key,
        consecutive: s.consecutive,
        groups: s.groups,
        cooling: s.cooldownUntil > Date.now(),
        cooldownRemainMs: this.cooldownRemainMs(key),
        skipped: this.isSkipped(key),
        blocked: manual,
        blockedRemainMs: manual ? s.blockedUntil - t : 0,
        skipReason: manual ? 'manual' : auto ? 'auto' : '',
        enterCount: s.enterCount,
        lastCooldownAt: s.lastCooldownAt ? new Date(s.lastCooldownAt).toISOString() : '',
        lastFailAt: s.lastFailAt ? new Date(s.lastFailAt).toISOString() : '',
        failCount: s.failCount,
        okCount: s.okCount,
        lastOkAt: s.lastOkAt ? new Date(s.lastOkAt).toISOString() : '',
      });
    }
    return out.sort((a, b) => a.key.localeCompare(b.key));
  }

  /** 清空状态（测试 / 手动解禁用） */
  reset(): void {
    this.states.clear();
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    this.flush();
  }

  private ensure(key: string): SeqState {
    let s = this.states.get(key);
    if (!s) {
      s = {
        consecutive: 0,
        groups: 0,
        cooldownUntil: 0,
        blockedUntil: 0,
        enterCount: 0,
        lastCooldownAt: 0,
        lastReq: '',
        recentReqs: [],
        lastFailAt: 0,
        failCount: 0,
        okCount: 0,
        lastOkAt: 0,
        lastOkReq: '',
      };
      this.states.set(key, s);
    }
    return s;
  }

  /** 实际冷却时长：基准 ×(1±jitter)，避免同批后端同时解禁造成脉冲 */
  private cooldownSpan(): number {
    const j = this.cfg.cooldownJitter;
    if (!j) return this.cfg.cooldownMs;
    const factor = 1 + (Math.random() * 2 - 1) * j;
    return Math.max(1000, Math.round(this.cfg.cooldownMs * factor));
  }

  // ── 持久化 ────────────────────────────────────────────────
  // 冷却动辄 2.5 小时，而网关会因装新版 / 切源 / gateway restart 频繁重启；
  // 纯内存会让冷却永远活不过一次重启，所以状态落盘（原子写 + 去抖）。

  private scheduleSave(): void {
    if (!this.statePath || this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flush();
    }, 200);
    this.saveTimer.unref?.();
  }

  /** 立即落盘（进程退出 / 测试断言用） */
  flush(): void {
    if (!this.statePath) return;
    try {
      const states: Record<string, Omit<SeqState, 'lastReq' | 'lastOkReq' | 'recentReqs'>> = {};
      for (const [k, s] of this.states) {
        const { lastReq: _drop, lastOkReq: _drop2, recentReqs: _drop3, ...rest } = s;
        states[k] = rest;
      }
      const payload: PersistedState = {
        version: 1,
        savedAt: new Date().toISOString(),
        states,
      };
      fs.mkdirSync(path.dirname(this.statePath), { recursive: true });
      const tmp = `${this.statePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(payload));
      fs.renameSync(tmp, this.statePath);
    } catch {
      /* 落盘失败不影响调度（内存态仍然正确） */
    }
  }

  private load(): void {
    if (!this.statePath) return;
    let raw: string;
    try {
      raw = fs.readFileSync(this.statePath, 'utf8');
    } catch {
      return; // 首次运行
    }
    try {
      const parsed = JSON.parse(raw) as Partial<PersistedState>;
      if (parsed.version !== 1 || !parsed.states) return;
      const now = Date.now();
      const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? Math.max(0, x) : 0);
      for (const [key, v] of Object.entries(parsed.states)) {
        if (!v || typeof v !== 'object') continue;
        const st: SeqState = {
          consecutive: num(v.consecutive),
          groups: num(v.groups),
          cooldownUntil: num(v.cooldownUntil),
          blockedUntil: num((v as { blockedUntil?: unknown }).blockedUntil),
          enterCount: num(v.enterCount),
          lastCooldownAt: num(v.lastCooldownAt),
          lastReq: '',
          // 去重窗口不落盘：它只对「正在飞的请求」有意义，重启后这些请求已经没了
          recentReqs: [],
          lastFailAt: num(v.lastFailAt),
          failCount: num((v as { failCount?: unknown }).failCount),
          okCount: num((v as { okCount?: unknown }).okCount),
          lastOkAt: num((v as { lastOkAt?: unknown }).lastOkAt),
          lastOkReq: '',
        };
        // 冷却已过期：等同于到期重置，直接丢弃
        if (st.cooldownUntil > 0 && now >= st.cooldownUntil) continue;
        // 手动停用已过期：只清停用，其余状态照常恢复
        if (st.blockedUntil > 0 && now >= st.blockedUntil) st.blockedUntil = 0;
        // 陈旧的非冷却计数（> 24h 没失败）也丢弃，避免重启后带着远古计数
        if (st.cooldownUntil === 0 && st.lastFailAt > 0 && now - st.lastFailAt > 24 * 3600_000) continue;
        // 无异常且无冷却：若还有成功/失败统计则保留（观测数据），否则丢弃空状态
        if (
          st.cooldownUntil === 0 &&
          st.blockedUntil === 0 &&
          st.consecutive === 0 &&
          st.groups === 0 &&
          st.okCount === 0 &&
          st.failCount === 0
        )
          continue;
        this.states.set(key, st);
      }
    } catch {
      /* 损坏的状态文件当空处理，不影响启动 */
    }
  }
}

/** 归一化配置：非法值回退默认 */
export function normalizeSeqConfig(p: Partial<SeqConfig>): SeqConfig {
  const g = (v: unknown, d: number, min = 1) =>
    typeof v === 'number' && Number.isFinite(v) && v >= min ? Math.floor(v) : d;
  return {
    groupSize: g(p.groupSize, DEFAULT_SEQ_CONFIG.groupSize, 1),
    groupThreshold: g(p.groupThreshold, DEFAULT_SEQ_CONFIG.groupThreshold, 1),
    // 下限 1 秒：生产用小时级（默认 2.5h），测试可用秒级；0/负数/NaN 回退默认
    cooldownMs:
      typeof p.cooldownMs === 'number' && Number.isFinite(p.cooldownMs) && p.cooldownMs >= 1000
        ? Math.floor(p.cooldownMs)
        : DEFAULT_SEQ_CONFIG.cooldownMs,
    cooldownJitter:
      typeof p.cooldownJitter === 'number' && Number.isFinite(p.cooldownJitter) && p.cooldownJitter >= 0
        ? Math.min(p.cooldownJitter, 0.5)
        : DEFAULT_SEQ_CONFIG.cooldownJitter,
  };
}

/**
 * 从 routes.json 顶层读 scheduler 段（可选）。
 * routes.json 里形如：
 *   { "port": 7533, ..., "scheduler": { "groupSize": 10, "groupThreshold": 5, "cooldownMs": 9000000 } }
 *
 * `defaults` 传当前生效配置：文件里**只写了部分字段**时，未写的沿用当前值，
 * 而不是回退内置默认（否则热加载会把用户调过的参数悄悄打回 10/5/2.5h）。
 */
export function seqConfigFromRoutes(
  file: object,
  defaults: Partial<SeqConfig> = {},
): SeqConfig {
  const base = normalizeSeqConfig(defaults);
  const raw = (file as { scheduler?: unknown }).scheduler;
  if (!raw || typeof raw !== 'object') return base;
  const obj = raw as Record<string, unknown>;
  const pick = (k: keyof SeqConfig): number => {
    const v = obj[k];
    return typeof v === 'number' && Number.isFinite(v) ? v : base[k];
  };
  return normalizeSeqConfig({
    groupSize: pick('groupSize'),
    groupThreshold: pick('groupThreshold'),
    cooldownMs: pick('cooldownMs'),
    cooldownJitter: pick('cooldownJitter'),
  });
}
