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
}

/** ISO 时间戳（日志与 stats 共用同一格式） */
export function now(): string {
  return new Date().toISOString();
}

/** 退避等待 */
export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
