/**
 * 网关共享类型与小工具（从 server.ts 拆出，阶段⑧）。
 *
 * 抽出的判据：被**多个模块**需要，且不属于任何一个模块的业务。
 *   - RuntimeConfig：控制端点要看 scheduling/budgetMs，转发要看 retries/budget
 *   - now()：日志与 stats 都要时间戳
 *   - sleep()：重试退避
 */

/** 运行时配置（路由表里的可调项，热加载） */
export interface RuntimeConfig {
  transientRetries: number;
  /** 调度算法：priority（按声明顺序）/ round-robin（轮询） */
  scheduling: 'priority' | 'round-robin';
  budgetMs: number;
  connectTimeoutMs: number;
  firstByteTimeoutMs: number;
  /**
   * 429 原地重试次数（默认 1）。**只在没有可切换成员时生效**：
   * 后面还有后端时切换是零延迟的，干等 Retry-After 只是把可用成员浪费掉。
   */
  rateRetries: number;
  /** 429 单次等待上限（ms）。Retry-After 超过它就不等，快速切换/失败 */
  rateMaxWaitMs: number;
}

/** 429 原地重试默认次数（只在「后面没有可切换成员」时才会真的等） */
export const DEFAULT_RATE_RETRIES = 1;
/** 429 单次等待上限（ms）：Retry-After 超过它就不等，宁可快速切换/失败 */
export const DEFAULT_RATE_MAX_WAIT_MS = 5_000;

/** ISO 时间戳（日志与 stats 共用同一格式） */
export function now(): string {
  return new Date().toISOString();
}

/** 退避等待 */
export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
