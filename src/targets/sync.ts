/**
 * 「当前配置」读取与同步判定的唯一出口（收口 P1-3 / P1-4）。
 *
 * 收口前有 4 个同步判定变体 + 2 份「读当前目标模型」实现：
 *
 *   同步判定：
 *     cli.targetInSync                          —— 按 id 分支
 *     service.getOverview                       —— 先全量算再打补丁（与 CLI 分叉）
 *     service.getProfile                        —— 内联 if (id !== 'workbuddy')
 *     service.restoreBackup                     —— 内联 find，自己再写一遍
 *
 *   读取当前模型：
 *     cli.readTargetCurrentModels               —— WB 走 models.json，其它走 readModels
 *     service.readCurrentModelsForTarget        —— 同上（逐字重复）
 *
 * 现在两者都委托给适配器：读取用 readModels()，判定用 isInSync()。
 * 适配器接口本身就是边界，这里只提供容错包装（文件损坏不抛）。
 */

import { readCurrentModels } from '../switcher.js';
import { loadProfile, listProfileNames } from '../profiles.js';
import type { ModelEntry } from '../types.js';
import type { TargetAdapter } from './types.js';

/**
 * 读当前目标工具生效配置里的模型。
 *
 * WorkBuddy 走 models.json（保留旧的容错与结构校验），
 * 其它目标走适配器自己的 readModels()（Codex 只还原当前选中的那一个）。
 * 文件不存在 / 解析失败返回 null，不抛。
 */
export function readCurrentModelsFor(target: TargetAdapter, root: string): ModelEntry[] | null {
  if (target.selection === 'multi' && target.id === 'workbuddy') {
    try {
      return readCurrentModels(root);
    } catch {
      return null;
    }
  }
  try {
    return target.readModels();
  } catch {
    return null;
  }
}

/** 该源是否与当前配置同步（委托适配器的语义实现） */
export function isProfileInSync(
  target: TargetAdapter,
  profileModels: ModelEntry[],
  current: ModelEntry[] | null,
): boolean {
  return target.isInSync(profileModels, current);
}

/**
 * 在当前 target 的全部源里，找出「当前选中的模型」所属的那个源。
 *
 * 用于还原备份后回填 state 指针（single 目标只记录一个模型，无法靠内容全等反查）。
 * 多个源都含同一模型时取第一个（按名字排序，结果稳定）。
 */
export function findProfileBySelectedModel(root: string, selectedId: string): string | null {
  const sel = String(selectedId ?? '').trim();
  if (!sel) return null;
  for (const name of listProfileNames(root).sort((a, b) => a.localeCompare(b, 'zh-CN'))) {
    try {
      const p = loadProfile(root, name);
      if (p.models.some((m) => String(m?.id ?? '').trim() === sel)) return name;
    } catch {
      /* 跳过损坏的源 */
    }
  }
  return null;
}
