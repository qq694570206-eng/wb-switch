/**
 * CLI 公共辅助（从 cli.ts 拆出，阶段⑧）。
 *
 * 这些函数被多个命令段共享：
 *   - root / requireRoot / jsonOut        —— 几乎所有命令都用
 *   - getActiveTargetAdapter 及目标感知辅助 —— use/list/current/diff/backup 等
 *   - ago                                   —— list / backups / targets 的表格
 *
 * 抽出的价值：备份、导出、自检等命令段可以独立成文件，
 * 不必各自复制一份 root/jsonOut。
 */

import path from 'node:path';
import { UsageError, ConfigError } from '../errors.js';
import type { ModelEntry, Profile } from '../types.js';
import { modelsFile, resolveRootArg, wbSwitchHome, getActiveTargetId, setActiveTarget } from '../paths.js';
import { prepareRoot } from '../switcher.js';import { readCurrentModelsFor, isProfileInSync } from '../targets/sync.js';
import { listTargets, readCurrentTarget, writeCurrentTarget, type TargetInfo, type TargetId, TARGET_IDS } from '../targets/index.js';
import type { TargetAdapter } from '../targets/types.js';
import { getTarget } from '../targets/index.js';
import { c } from '../ui.js';
import type { Args } from './args.js';

/** 解析配置目录（命令行 > 环境 > 默认） */
export function root(a: Args): string {
  return resolveRootArg(a.configDir);
}

/** 解析配置目录，缺失时报错（需要读写配置的命令用） */
export function requireRoot(a: Args): string {
  const r = root(a);
  // prepareRoot 负责校验目录存在性并确保结构就绪（缺失目录时抛 ConfigError → 退出码 5）
  prepareRoot(r);
  return r;
}

/** 以 JSON 输出（脚本调用） */
export function jsonOut(value: unknown): void {
  process.stdout.write(JSON.stringify(value, null, 2) + '\n');
}

/**
 * 初始化目标（--target 临时覆盖全局设置）。
 * 必须在任何 getTarget 调用之前执行，否则会读到旧的全局设置。
 */
export function initTarget(a: Args): string {
  const r = root(a);
  const id = a.configDir ? undefined : undefined;
  const override = typeof a.flags.get('target') === 'string' ? (a.flags.get('target') as string) : undefined;
  if (override) {
    if (!TARGET_IDS.includes(override as TargetId)) {
      throw new UsageError(`未知目标工具「${override}」。可用：${TARGET_IDS.join('、')}`);
    }
    setActiveTarget(override as TargetId);
  }
  return r;
}

/** 当前目标工具的适配器 */
export function getActiveTargetAdapter(rootDir: string): TargetAdapter {
  return getTarget(getActiveTargetId(), { workbuddyRoot: rootDir });
}

/**
 * 当前目标工具的生效配置文件。
 * WorkBuddy = models.json；其它目标（Codex）= 各自 configPath()（config.toml）。
 */
export function activeConfigPath(rootDir: string): string {
  const t = getActiveTargetAdapter(rootDir);
  return t.id === 'workbuddy' ? modelsFile(rootDir) : t.configPath();
}

/** 当前目标下是否为 WorkBuddy（决定全量 models.json 语义 vs「单模型选中」语义） */
export function isWorkbuddyTarget(rootDir: string): boolean {
  return getActiveTargetAdapter(rootDir).id === 'workbuddy';
}

/**
 * 读取当前目标工具生效配置里的模型。
 * WorkBuddy 走 models.json；其它目标走适配器（Codex 只回当前选中的那一个）。
 * 文件不存在或解析失败返回 null（不抛）。
 */
export function readTargetCurrentModels(rootDir: string): ModelEntry[] | null {
  return readCurrentModelsFor(getActiveTargetAdapter(rootDir), rootDir);
}

/**
 * 「当前配置是否与源一致」的目标感知判定——委托适配器 isInSync（唯一实现）。
 */
export function targetInSync(
  profileModels: ModelEntry[],
  currentModels: ModelEntry[] | null,
  rootDir: string,
): boolean {
  return isProfileInSync(getActiveTargetAdapter(rootDir), profileModels, currentModels);
}

/** 相对时间描述（表格里的「3 分钟前」） */
export function ago(iso?: string | null): string {
  if (!iso) return '—';
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '—';
  const diff = Date.now() - t;
  if (diff < 0) return '刚刚';
  const sec = Math.floor(diff / 1000);
  if (sec < 60) return `${sec} 秒前`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} 分钟前`;
  const hour = Math.floor(min / 60);
  if (hour < 24) return `${hour} 小时前`;
  const day = Math.floor(hour / 24);
  if (day < 30) return `${day} 天前`;
  const month = Math.floor(day / 30);
  if (month < 12) return `${month} 个月前`;
  return `${Math.floor(month / 12)} 年前`;
}

/** 供命令段复用的目标工具信息（避免各处重复调 listTargets） */
export function allTargets(opts: { workbuddyRoot?: string } = {}): { current: TargetId; targets: TargetInfo[] } {
  const home = wbSwitchHome();
  return { current: readCurrentTarget(home), targets: listTargets(opts) };
}

export { readCurrentTarget, writeCurrentTarget, TARGET_IDS, type TargetId, type TargetInfo };
export type { Profile };
export { c, path };
