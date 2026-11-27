/**
 * 切换逻辑（核心）。
 *
 * 一次切换的完整步骤（与 ccswitch 的 global switch 思路一致）：
 *   1. 校验目标源存在且结构合法
 *   2. 保存当前 models.json 的快照（归档备份 or 临时回滚快照）
 *   3. 原子写入目标源的模型列表
 *   4. 回读校验写入结果
 *   5. 更新 state.json 的 active 指针
 *
 * 备份分两种，别混淆：
 *   · 归档备份：落到 backups/，能在 `backups` / `restore` 里看到。**默认不自动做**，
 *     由 settings.autoBackup 控制，或命令行 `--backup` 单次触发。
 *   · 回滚快照：落到 .rollback/，只在写入失败时救场，成功后立刻删掉，不进历史列表。
 *     这一层无论如何都会做——否则切换失败会留下半截配置。
 */

import path from 'node:path';
import { ConfigError, EnvError, ProfileError } from './errors.js';
import type { ModelEntry, Profile, SwitchState } from './types.js';
import {
  assertWritable,
  backupFile,
  exists,
  isDir,
  readJson,
  removeQuietly,
  writeFileAtomic,
  detectFormat,
  stringifyJson,
} from './fsutil.js';
import { backupsDir, dataDir, modelsFile, resolveConfigRoot, resolveRootArg, rollbackDir } from './paths.js';
import { loadModels, modelsEqual, saveModels, validateModels } from './config.js';
import { findMatchingProfile, loadProfile, resolveProfileName, listProfileNames } from './profiles.js';
import { readSettings } from './settings.js';
import { readState, setActive } from './state.js';
import { createTargets, readCurrentTarget } from './targets/index.js';
import { wbSwitchHome } from './paths.js';
import { materializeModels } from './sources/bind.js';

export interface SwitchOptions {
  /** 只演算不写入 */
  dryRun?: boolean;
  /**
   * 本次是否归档备份到 backups/。
   * 不传则读 settings.autoBackup（默认 false）。`--no-backup` 传 false，`--backup` 传 true。
   */
  backup?: boolean;
  /** 内容已一致时仍然重写文件 */
  force?: boolean;
  /** 自定义配置根目录 */
  configDir?: string;
}

export interface SwitchResult {
  profile: Profile;
  /** 实际写入的文件 */
  target: string;
  /** 备份文件路径（未备份为 null） */
  backup: string | null;
  platform: SwitchState;
  /** 内容是否与切换前一致 */
  identical: boolean;
  /** 切换前是否已有 models.json */
  hadPrevious: boolean;
  previousModelCount: number;
}

/**
 * 校验运行环境：目标工具的配置根存在且可写。
 *
 * 委托给当前 target 适配器的 assertReady()：WorkBuddy 校验 models.json 所在根，
 * Codex 校验 config.toml 所在 home，错误文案按工具名生成（不再一律说
 * 「WorkBuddy 配置目录不存在」）。同时确保本工具自己的数据目录可用。
 */
export function prepareRoot(root: string): void {
  // 顺序重要：必须先校验工具配置根，再准备数据目录。
  // assertWritable 会 mkdir -p 自己的数据目录，若先执行，在
  // WB_CONFIG_DIR === WB_SWITCH_HOME 这类布局下会把「不存在的根」创建出来，
  // 让根目录校验假性通过。
  let adapter: ReturnType<typeof createTargets>[number] | null = null;
  try {
    const id = readCurrentTarget(wbSwitchHome());
    const all = createTargets({ workbuddyRoot: root });
    adapter = all.find((t) => t.id === id) ?? all[0] ?? null;
  } catch {
    adapter = null;
  }
  if (adapter) {
    adapter.assertReady();
  } else if (!isDir(root)) {
    // 适配器解析失败（未知 target / 极端环境）时退化为「根目录必须存在」，
    // 保持旧版的退出码语义：目录不存在 → EnvError(5)
    throw new EnvError(
      `配置目录不存在：${root}`,
      '请确认目标工具已安装并至少运行过一次。',
    );
  }
  assertWritable(dataDir(root));
}

/** 读取当前 models.json；不存在返回 null（不报错） */
export function readCurrentModels(root: string): ModelEntry[] | null {
  const file = modelsFile(root);
  if (!exists(file)) return null;
  return loadModels(file);
}

/** 执行切换 */
export function switchTo(nameOrQuery: string, options: SwitchOptions = {}): SwitchResult {
  const root = resolveRootArg(options.configDir);
  prepareRoot(root);

  const names = listProfileNames(root);
  if (names.length === 0) {
    throw new ProfileError(
      '还没有任何源可供切换。',
      '先执行 wb-switch init（把当前配置保存为首个源），或 wb-switch add <名称>。',
    );
  }

  const realName = resolveProfileName(root, nameOrQuery);
  const profile = loadProfile(root, realName);
  if (profile.models.length === 0) {
    throw new ProfileError(
      `源「${realName}」是空的（没有任何模型条目），切换后 WorkBuddy 将无可用的自定义模型。`,
      `请先编辑该源：wb-switch show ${realName}，或删除后重建。`,
    );
  }

  const target = modelsFile(root);
  const current = readCurrentModels(root);
  const identical = current !== null && modelsEqual(current, profile.models);

  if (identical && !options.force) {
    // 内容一致时仍更新指针，保证 state 与实际一致
    const state = setActive(root, realName, readState(root).lastBackup ?? null);
    return {
      profile,
      target,
      backup: null,
      platform: state,
      identical: true,
      hadPrevious: true,
      previousModelCount: current?.length ?? 0,
    };
  }

  if (options.dryRun) {
    return {
      profile,
      target,
      backup: null,
      platform: readState(root),
      identical,
      hadPrevious: current !== null,
      previousModelCount: current?.length ?? 0,
    };
  }

  // 归档备份（可选，进 backups/ 历史）/ 回滚快照（总是，成功后删除）
  const wantArchive = options.backup ?? readSettings(root).autoBackup;
  let backup: string | null = null;
  let rollback: string | null = null;
  if (wantArchive) {
    backup = backupFile(target, backupsDir(root), `models-${safeLabel(realName)}`);
  } else {
    rollback = backupFile(target, rollbackDir(root), `rollback-${safeLabel(realName)}`);
  }
  const rescue = backup ?? rollback;

  // 写入目标配置
  // 物化：把 sourceId 解析成真实 url/apiKey，并剥掉 sourceId（客户端不认识它）。
  // 放在这里而不是 applyProfileToTarget：WorkBuddy 走 switchTo 这条独立路径，
  // 若只在 apply 里做，WB 的 models.json 就会漏进 sourceId 这个私有字段。
  const materialized = materializeModels(profile.models);
  for (const w of materialized.warnings) {
    console.warn(`[wb-switch] 模型 ${w.modelId} 的源绑定失效：${w.reason}`);
  }
  const writeModels = materialized.models;

  try {
    if (current === null) {
      // 之前没有 models.json，直接按标准格式创建
      writeFileAtomic(target, stringifyJson(writeModels, detectFormat(target)));
    } else {
      saveModels(target, writeModels);
    }
  } catch (err) {
    throw new ConfigError(
      `写入失败，已保留快照：${rescue ?? '(无)'}\n原因：${(err as Error).message}`,
      rescue ? `可执行 wb-switch restore "${rescue}" 还原。` : undefined,
    );
  }

  // 回读校验，确保落盘内容正确
  let written: ModelEntry[] | null = null;
  try {
    written = loadModels(target);
  } catch (err) {
    if (rescue) restoreFromBackup(root, rescue, false);
    throw new ConfigError(
      `写入后校验失败，已${rescue ? '自动还原' : '中止'}：${(err as Error).message}`,
      rescue ? `还原自：${rescue}` : undefined,
    );
  }

  // 校验对象必须是**实际写入的**物化结果，而不是源快照本身
  // （快照含 sourceId、url 为占位值，与写盘内容天然不同）
  if (written === null || !modelsEqual(written, writeModels)) {
    if (rescue) restoreFromBackup(root, rescue, false);
    throw new ConfigError(
      `写入后内容与源不一致，已${rescue ? '自动还原' : '中止'}。`,
      '可能是磁盘写入异常或文件被其它程序占用，请重试。',
    );
  }

  // 写入确认无误，临时回滚快照用完即弃（归档备份则保留）
  if (rollback) removeQuietly(rollback);

  // 没有归档备份时保留原有 lastBackup 指针，不要清空
  const state = setActive(root, realName, backup ? path.basename(backup) : undefined);

  return {
    profile,
    target,
    backup,
    platform: state,
    identical: false,
    hadPrevious: current !== null,
    previousModelCount: current?.length ?? 0,
  };
}

/**
 * 备份文件名的标签安全化。
 *
 * **故意不并入 paths.safeFileName**：这里是白名单（保留 \w、中文、`.`、`-`），
 * 且截断到 32 字符；safeFileName 是黑名单替换。两者规则方向相反，统一会改变
 * 备份文件名形态（例如失去截断）。收益只有几行，不值得引入文件名变化。
 */
function safeLabel(name: string): string {
  return name.replace(/[^\w\u4e00-\u9fa5.-]+/g, '_').slice(0, 32);
}

/**
 * 从备份文件还原 models.json；若内容命中某个源，则回填当前源指针。
 *
 * @param recordBackup 是否把该文件记为 state.lastBackup。
 *   自动回滚用的临时快照传 false——它随后会被删除，记进去就成了悬空引用。
 */
export function restoreFromBackup(
  root: string,
  backupPath: string,
  recordBackup = true,
): { active: string | null } {
  if (!exists(backupPath)) {
    throw new ConfigError(`备份文件不存在：${backupPath}`);
  }
  const data = readJson<unknown>(backupPath);
  const models = validateModels(data, path.basename(backupPath));
  saveModels(modelsFile(root), models);
  const matched = findMatchingProfile(root, models);
  // 传 undefined 表示「保持原有 lastBackup」，避免回滚把指针清成 null
  setActive(root, matched, recordBackup ? path.basename(backupPath) : undefined);
  return { active: matched };
}

/** 把当前生效配置保存为源（WorkBuddy 读 models.json；其它目标由注入的 reader 决定） */
export function snapshotCurrent(
  root: string,
  name: string,
  description?: string,
  reader?: () => { models: ModelEntry[]; file: string } | null,
): Profile {
  prepareRoot(root);
  // 目标感知：非 WorkBuddy 目标（如 Codex）由调用方传入读取器，
  // 从该目标自己的配置（config.toml 等）还原当前生效的模型。
  if (reader) {
    const hit = reader();
    if (!hit || hit.models.length === 0) {
      throw new ConfigError(
        `当前目标工具没有可保存的模型。`,
        '请先在该目标里选择/配置一个模型，或用「手工填写 / 从模板创建」新建源。',
      );
    }
    return {
      name,
      description,
      origin: { type: 'current', path: hit.file, createdAt: new Date().toISOString() },
      models: hit.models,
    };
  }
  const file = modelsFile(root);
  if (!exists(file)) {
    throw new ConfigError(
      `当前没有 models.json：${file}`,
      '请先在 WorkBuddy 中添加至少一个模型，或使用 wb-switch add 手工创建源。',
    );
  }
  const models = loadModels(file);
  return {
    name,
    description,
    origin: { type: 'current', path: file, createdAt: new Date().toISOString() },
    models,
  };
}
