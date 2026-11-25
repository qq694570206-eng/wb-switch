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
 *        │        冷却中（isSkipped = true，调度必须跳过）
 *        │           │ 到期 → 全部重置（consecutive=0, groups=0）→ 重新纳入
 *        ▼
 *      成功 → consecutive=0（groups 保留）
 *
 * 设计取舍：
 *   - 内存态、按请求惰性检查（无定时器线程），进程重启清零——本地网关可接受
 *   - 冷却结束不自动「探测」，直接按原顺序归位：因为组内本来就有多个模型互相兜底，
 *     探测语义与 BackendHealthTable 重复；这里管的是「别反复打已知限流的源」
 */

/** 单个模型的调度状态 */
interface SeqState {
  /** 连续异常次数（成功清零） */
  consecutive: number;
  /** 已累计的异常组数（成功不清零，冷却结束清零） */
  groups: number;
  /** 冷却截止时间戳（0 = 未在冷却） */
  cooldownUntil: number;
}

/** 调度配置（全部可配，routes.json 顶层 scheduler 字段） */
export interface SeqConfig {
  /** 连续异常多少次记为 1 组（默认 10） */
  groupSize: number;
  /** 异常组达到多少组进入冷却（默认 5） */
  groupThreshold: number;
  /** 冷却时长 ms（默认 2.5 小时 = 9000000，需求给 2–3 小时区间） */
  cooldownMs: number;
}

export const DEFAULT_SEQ_CONFIG: SeqConfig = {
  groupSize: 10,
  groupThreshold: 5,
  cooldownMs: 2.5 * 60 * 60 * 1000,
};

export interface SeqSnapshot {
  key: string;
  consecutive: number;
  groups: number;
  cooling: boolean;
  cooldownRemainMs: number;
  /** 本模型是否应被调度跳过 */
  skipped: boolean;
}

/**
 * 顺序调度器。
 *
 * 用法（调用方 = 网关请求主循环）：
 *   const ordered = seq.pick(usable, key => ...);   // 或直接 order(usable)
 *   ...请求失败 → seq.recordFail(key)
 *   ...请求成功 → seq.recordOk(key)
 */
export class SequenceScheduler {
  private states = new Map<string, SeqState>();
  private cfg: SeqConfig;

  constructor(cfg: Partial<SeqConfig> = {}) {
    this.cfg = normalizeSeqConfig(cfg);
  }

  /** 热更新配置（routes.json scheduler 段变更时调用；只影响后续判定，不动已有状态） */
  updateConfig(cfg: Partial<SeqConfig>): void {
    this.cfg = normalizeSeqConfig(cfg);
  }

  getConfig(): SeqConfig {
    return { ...this.cfg };
  }

  /** 该模型当前是否必须被跳过（冷却中 / 已判定限流） */
  isSkipped(key: string): boolean {
    const s = this.states.get(key);
    if (!s || s.cooldownUntil === 0) return false;
    if (Date.now() >= s.cooldownUntil) {
      this.reclaimOne(key, s); // 到期：重置并重新纳入（惰性回收，无定时器）
      return false;
    }
    return true;
  }

  /** 冷却剩余毫秒（0 = 不在冷却） */
  cooldownRemainMs(key: string): number {
    const s = this.states.get(key);
    if (!s || s.cooldownUntil === 0) return 0;
    return Math.max(0, s.cooldownUntil - Date.now());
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
      else if (!out.length) {
        // 首个模型冷却中也继续看后面的（严格顺序：第 1 个被剔除不代表后面全剔），
        // 但要求「一旦有可用就不再掺冷却中的」——由下方全体剔除的兜底保证
      }
    }
    return out;
  }

  /**
   * 记一次失败：consecutive++；每 groupSize 次成组；组数达阈值进入冷却。
   * 返回值描述状态迁移，供调用方写日志 / 响应头。
   */
  recordFail(key: string): { consecutive: number; groups: number; enteredCooldown: boolean } {
    const s = this.ensure(key);
    // 冷却中再失败：不动组计数（冷却期本来就该跳过，打到说明并发窗口），只顺延冷却？
    // 不顺延——避免「冷却被无限续期」；冷却语义是固定时长。
    if (s.cooldownUntil > Date.now()) {
      return { consecutive: s.consecutive, groups: s.groups, enteredCooldown: false };
    }
    s.consecutive++;
    let enteredCooldown = false;
    if (s.consecutive >= this.cfg.groupSize) {
      s.consecutive = 0;
      s.groups++;
      if (s.groups >= this.cfg.groupThreshold) {
        s.cooldownUntil = Date.now() + this.cfg.cooldownMs;
        s.groups = 0; // 冷却后重置：异常次数与异常记录都清零（需求原文）
        enteredCooldown = true;
      }
    }
    return { consecutive: s.consecutive, groups: s.groups, enteredCooldown };
  }

  /** 记一次成功：清连续异常，保留组记录（需求原文：成功清 consecutive，不清 groups） */
  recordOk(key: string): void {
    const s = this.states.get(key);
    if (!s) return;
    s.consecutive = 0;
    // 成功同样结束冷却（万一冷却中被打且成功了，说明源恢复了）
    if (s.cooldownUntil > Date.now()) s.cooldownUntil = 0;
  }

  /** 冷却到期的惰性回收：重置状态并重新纳入调度 */
  private reclaim(): void {
    const now = Date.now();
    for (const [k, s] of this.states) {
      if (s.cooldownUntil > 0 && now >= s.cooldownUntil) this.reclaimOne(k, s);
    }
  }

  /** 重置单个到期状态（需求原文：冷却结束后重置异常次数与异常记录并重新纳入） */
  private reclaimOne(_key: string, s: SeqState): void {
    s.cooldownUntil = 0;
    s.consecutive = 0;
    s.groups = 0;
  }

  /** 全部模型当前是否都不可用（调度层快速失败用） */
  allCooling(keys: string[]): boolean {
    this.reclaim();
    return keys.length > 0 && keys.every(k => this.isSkipped(k));
  }

  snapshot(): SeqSnapshot[] {
    this.reclaim();
    const out: SeqSnapshot[] = [];
    for (const [key, s] of this.states) {
      out.push({
        key,
        consecutive: s.consecutive,
        groups: s.groups,
        cooling: s.cooldownUntil > Date.now(),
        cooldownRemainMs: this.cooldownRemainMs(key),
        skipped: this.isSkipped(key),
      });
    }
    return out.sort((a, b) => a.key.localeCompare(b.key));
  }

  /** 清空状态（测试用） */
  reset(): void {
    this.states.clear();
  }

  private ensure(key: string): SeqState {
    let s = this.states.get(key);
    if (!s) {
      s = { consecutive: 0, groups: 0, cooldownUntil: 0 };
      this.states.set(key, s);
    }
    return s;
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
  };
}

/**
 * 从 routes.json 顶层读 scheduler 段（可选；不存在用默认）。
 * routes.json 里形如：
 *   { "port": 7533, ..., "scheduler": { "groupSize": 10, "groupThreshold": 5, "cooldownMs": 9000000 } }
 */
export function seqConfigFromRoutes(
  file: object,
  defaults: Partial<SeqConfig> = {},
): SeqConfig {
  const raw = (file as { scheduler?: unknown }).scheduler;
  if (!raw || typeof raw !== 'object') return normalizeSeqConfig(defaults);
  const obj = raw as Record<string, unknown>;
  return normalizeSeqConfig({
    groupSize: obj.groupSize as unknown,
    groupThreshold: obj.groupThreshold as unknown,
    cooldownMs: obj.cooldownMs as unknown,
  } as Partial<SeqConfig>);
}
