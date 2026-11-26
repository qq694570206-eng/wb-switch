/**
 * 追加模式：选中组合 / 追加普通源时的 models.json 写入策略。
 *
 * 与普通切换（switchTo，整体替换）并存且互不影响：
 *   - 普通源切换逻辑**完全不变**：switchTo 依旧整体替换 models.json 并置 active
 *   - 组合与追加源走 appendTo：保留 models.json 里已有的全部条目，
 *     把新条目按顺序追加在尾部；state.appended 记录追加顺序
 *
 * 重名处理（WorkBuddy 不支持重名）：
 *   - 被追加条目的 id 若已存在于 models.json：
 *       默认报错并中止（--on-conflict error）
 *       --on-conflict skip   跳过该条目
 *       --on-conflict suffix 自动改名（id-2、id-3…）后追加
 */

import path from 'node:path';
import { ConfigError, EnvError, ProfileError } from './errors.js';
import type { ModelEntry, Profile } from './types.js';
import { assertWritable, exists, isDir } from './fsutil.js';
import { dataDir, modelsFile, resolveConfigRoot } from './paths.js';
import { loadModels, saveModels } from './config.js';
import { loadProfile } from './profiles.js';
import { appendToState, readState, removeFromAppended } from './state.js';
import { mergeComboIntoRoutes, readRoutes, removeAliasesFromRoutes, ensureRoutesForModels } from './gateway/routes.js';
import { createTargets, readCurrentTarget } from './targets/index.js';
import { wbSwitchHome } from './paths.js';
import type { TargetAdapter } from './targets/types.js';

export type ConflictPolicy = 'error' | 'skip' | 'suffix';

export interface AppendOptions {
  configDir?: string;
  /** id 冲突处理：error（默认）/ skip / suffix */
  onConflict?: ConflictPolicy;
  /** 追加后把组合成员合入网关路由表（默认 true，保持网关可用） */
  syncRoutes?: boolean;
}

export interface AppendResult {
  /** 追加的源/组合名 */
  name: string;
  /** 本次追加进去的条目 */
  added: ModelEntry[];
  /** 因冲突被跳过的条目 */
  skipped: ModelEntry[];
  /** 自动改名的条目（原名 → 新名） */
  renamed: { from: string; to: string }[];
  /** 追加后的 models.json 总条目数 */
  total: number;
  /** 追加顺序（含本次） */
  appended: string[];
}

function gatewayPort(root: string): number {
  return readRoutes(root).port;
}

/**
 * 当前生效的目标适配器。
 *
 * 关键背景：wb-switch 是「通用模型切换工具」，WorkBuddy 与 Codex 各是一个 target，
 * 每个目标有自己的源库（~/.wb-switch/targets/<id>/profiles）。追加/撤回必须写进
 * **当前选中的目标** 的配置——否则在 Codex 目标下点「追加到当前」会把组合写进
 * WorkBuddy 的 models.json（这正是曾出现过的串写 bug）。
 */
export function activeTargetAdapter(root: string): TargetAdapter {
  const id = readCurrentTarget(wbSwitchHome());
  const found = createTargets({ workbuddyRoot: root }).find(t => t.id === id);
  return found ?? createTargets({ workbuddyRoot: root })[0]!;
}

/** 目标是否为 WorkBuddy（models.json 数组，支持逐条追加/移除） */
export function isWorkBuddyTarget(target: TargetAdapter): boolean {
  return target.id === 'workbuddy';
}

/**
 * 选中组合：把组合作为**一个独立模型**追加到 models.json 尾部。
 *   - 追加条目：id = 组合名，指向本地网关（网关按成员链做顺序调度）
 *   - 组内模型不逐个进入 WorkBuddy；成员链合入路由表（alias = 组合名）
 *   - 旧版按成员 alias 展开写入的 wb-combo 条目视为本组合遗留，一并清除（迁移）
 * 不覆盖、不删除任何其他现有条目。
 */
export function useCombo(name: string, options: AppendOptions = {}): AppendResult {
  const root = options.configDir ? path.resolve(options.configDir) : resolveConfigRoot();
  prepareAppendRoot(root);

  const profile = loadProfile(root, name);
  if (profile.type !== 'combo' || !Array.isArray(profile.combo)) {
    throw new ProfileError(
      `「${profile.name}」不是组合，不能按组合选中。`,
      `普通源请用 wb-switch use ${name}（整体替换模式）。`,
    );
  }

  const port = gatewayPort(root);
  const targetTool = activeTargetAdapter(root);
  const isWb = isWorkBuddyTarget(targetTool);

  // 组合唯一条目：指向网关
  const wanted: ModelEntry = {
    id: profile.name,
    name: profile.name,
    vendor: 'wb-combo',
    url: `http://127.0.0.1:${port}/v1/chat/completions`,
    apiKey: 'wb-gateway',
    supportsToolCall: true,
    supportsImages: false,
    supportsReasoning: false,
    useCustomProtocol: false,
  };

  let added: ModelEntry[] = [];
  let skipped: ModelEntry[] = [];
  let renamed: { from: string; to: string }[] = [];
  let total: number;

  if (isWb) {
    const target = modelsFile(root);
    const current = exists(target) ? loadModels(target) : [];

    // 本组合「拥有」的 id：组合名 + 成员 alias（含冲突改名后缀），用于清除旧版展开条目
    const memberAliases = new Set(profile.combo.map(m => m.alias));
    const ownedByThis = (id: string): boolean => {
      if (id === profile.name || memberAliases.has(id)) return true;
      for (const base of [profile.name, ...memberAliases]) {
        if (id.startsWith(`${base}-`) && /^-\d+$/.test(id.slice(base.length))) return true;
      }
      return false;
    };

    // 迁移：旧版把成员逐个写成 wb-combo 条目；现在组合是单模型，遗留条目清掉
    const purgedLegacy = current.filter(m => m.vendor === 'wb-combo' && ownedByThis(m.id));
    const kept = current.filter(m => !(m.vendor === 'wb-combo' && ownedByThis(m.id)));

    const mergedResult = mergeEntries(kept, [wanted], options.onConflict ?? 'error');
    added = mergedResult.added;
    skipped = [...mergedResult.skipped, ...purgedLegacy];
    renamed = mergedResult.renamed;

    saveModels(target, mergedResult.merged);
    total = mergedResult.merged.length;
  } else {
    // 非 WorkBuddy 目标（如 Codex）：按该目标自己的格式写入（merge 模式保留已有条目）。
    // Codex 的语义是「顶层 model = 当前选中」，追加组合 = 把组合设为当前选中模型
    //（readModels 只还原当前那一个，所以清单由 [组合] + 历史条目组成，以组合为首选）。
    const existing = (() => {
      try { return targetTool.readModels() ?? []; } catch { return []; }
    })();
    const already = existing.some(m => m.id === wanted.id);
    if (already) {
      skipped = [wanted];
      // 已存在也把「选中」切到组合上（追加 = 生效）
      total = targetTool.writeModels([wanted, ...existing.filter(m => m.id !== wanted.id)]).modelCount;
    } else {
      added = [wanted];
      total = targetTool.writeModels([wanted, ...existing]).modelCount;
    }
  }

  // 成员链合入路由表（alias = 组合名；旧版成员 alias 路由一并清理）
  if (options.syncRoutes !== false) {
    mergeComboIntoRoutes(root, profile);
  }

  // state：追加而非替换 active
  const state = appendToState(root, profile.name);

  return {
    name: profile.name,
    added,
    skipped,
    renamed,
    total,
    appended: state.appended ?? [profile.name],
  };
}

/**
 * 追加一个普通源：保留现有条目，把该源的模型按序追加在尾部。
 * 与 use <名>（整体替换）并存：append 是纯增量。
 */
export function appendProfile(name: string, options: AppendOptions = {}): AppendResult {
  const root = options.configDir ? path.resolve(options.configDir) : resolveConfigRoot();
  prepareAppendRoot(root);

  const profile = loadProfile(root, name);
  if (profile.type === 'combo') {
    // 组合走 useCombo（条目需指向网关）
    return useCombo(profile.name, options);
  }

  const targetTool = activeTargetAdapter(root);
  if (!isWorkBuddyTarget(targetTool)) {
    // 非 WorkBuddy 目标（如 Codex）：普通源的追加 = 该目标当前清单 + 源模型 merge 写入
    const existing = (() => {
      try { return targetTool.readModels() ?? []; } catch { return []; }
    })();
    const existingIds = new Set(existing.map(m => m.id));
    const addedModels = profile.models.filter(m => !existingIds.has(m.id));
    const skippedModels = profile.models.filter(m => existingIds.has(m.id));
    const res = targetTool.writeModels([...existing, ...addedModels]);
    // 追加的模型也指向网关：为「路由表里还没有」的模型补自路由，否则 404
    const map = new Map<string, { profile: string; model: string }[]>();
    for (const m of profile.models) {
      if (!map.has(m.id)) map.set(m.id, [{ profile: profile.name, model: m.id }]);
    }
    ensureRoutesForModels(root, map);
    const state = appendToState(root, profile.name);
    return {
      name: profile.name,
      added: addedModels,
      skipped: skippedModels,
      renamed: [],
      total: res.modelCount,
      appended: state.appended ?? [profile.name],
    };
  }

  const target = modelsFile(root);
  const current = exists(target) ? loadModels(target) : [];
  const { merged, added, skipped, renamed } = mergeEntries(current, profile.models, options.onConflict ?? 'error');
  saveModels(target, merged);

  const state = appendToState(root, profile.name);

  return {
    name: profile.name,
    added,
    skipped,
    renamed,
    total: merged.length,
    appended: state.appended ?? [profile.name],
  };
}

/** 追加多个源/组合（顺序 = 参数顺序） */
export function appendMany(names: string[], options: AppendOptions = {}): AppendResult[] {
  return names.map(n => appendProfile(n, options));
}

// ─────────────────────────── 内部 ───────────────────────────

function mergeEntries(
  current: ModelEntry[],
  wanted: ModelEntry[],
  policy: ConflictPolicy,
): { merged: ModelEntry[]; added: ModelEntry[]; skipped: ModelEntry[]; renamed: { from: string; to: string }[] } {
  const existingIds = new Set(current.map(m => m.id));
  const added: ModelEntry[] = [];
  const skipped: ModelEntry[] = [];
  const renamed: { from: string; to: string }[] = [];
  const merged = [...current];

  for (const entry of wanted) {
    if (!existingIds.has(entry.id)) {
      merged.push(entry);
      existingIds.add(entry.id);
      added.push(entry);
      continue;
    }
    if (policy === 'skip') {
      skipped.push(entry);
      continue;
    }
    if (policy === 'suffix') {
      let i = 2;
      let candidate = `${entry.id}-${i}`;
      while (existingIds.has(candidate)) {
        i++;
        candidate = `${entry.id}-${i}`;
      }
      const next = { ...entry, id: candidate, name: candidate };
      merged.push(next);
      existingIds.add(candidate);
      added.push(next);
      renamed.push({ from: entry.id, to: candidate });
      continue;
    }
    // policy === 'error'
    throw new ConfigError(
      `追加失败：模型 id「${entry.id}」已存在（WorkBuddy 不支持重名）。`,
      '可选：--on-conflict skip 跳过冲突条目，或 --on-conflict suffix 自动改名（如 ' + entry.id + '-2）。',
    );
  }

  return { merged, added, skipped, renamed };
}

function prepareAppendRoot(root: string): void {
  if (!isDir(root)) {
    throw new EnvError(
      `WorkBuddy 配置目录不存在：${root}`,
      '请确认路径正确；Windows 默认路径为 C:\\Users\\<用户名>\\.workbuddy。',
    );
  }
  assertWritable(dataDir(root));
}

export interface UndoAppendResult {
  name: string;
  /** 本次从 models.json 移除的条目 id */
  removed: string[];
  /** 移除后 models.json 剩余条目数 */
  total: number;
}

/**
 * 撤回一次追加（组合或普通源）：把该组合/源当时追加进 models.json 的
 * 条目移除、从 state.appended 里除名，并同步清理网关路由里的组合 alias。
 *
 * 与追加对称：
 *   - useCombo 追加 = 写入 alias 条目 + 合入路由 + state.appended
 *   - undoAppend   = 移除 alias 条目 + 清理路由 + removeFromAppended
 * 追加时因冲突被改名（-2/-3）的条目按「原名前缀」一并移除，避免残留。
 * 磁盘上当前生效的 active 源不受影响。
 */
export function undoAppend(name: string, options: AppendOptions = {}): UndoAppendResult {
  const root = options.configDir ? path.resolve(options.configDir) : resolveConfigRoot();
  prepareAppendRoot(root);

  const profile = loadProfile(root, name);
  const state = readState(root);
  const appendedList = state.appended ?? [];
  if (!appendedList.includes(name)) {
    throw new ProfileError(
      `「${name}」不在追加记录里（state.appended），无法撤回。`,
      '只有通过「追加」写入的组合/源能撤回；普通切换请直接切换到其它源。',
    );
  }

  const targetTool = activeTargetAdapter(root);
  const isWb = isWorkBuddyTarget(targetTool);

  // 该组合/源负责的模型 id：组合=组合名 + 成员 alias（兼容旧版展开条目）；普通源=其全部模型 id
  const owned = new Set<string>(
    profile.type === 'combo' && Array.isArray(profile.combo)
      ? [profile.name, ...profile.combo.map(m => m.alias)]
      : profile.models.map(m => m.id),
  );

  // 因冲突被改名的条目（原名 → 原名-2/-3…）按前缀匹配一并移除
  const isOwned = (id: string): boolean => {
    if (owned.has(id)) return true;
    for (const base of owned) {
      if (id.startsWith(`${base}-`) && /^-\d+$/.test(id.slice(base.length))) return true;
    }
    return false;
  };

  let removed: string[] = [];
  let total: number;

  if (isWb) {
    const target = modelsFile(root);
    const current = exists(target) ? loadModels(target) : [];
    const kept = current.filter(m => !isOwned(m.id));
    removed = current.filter(m => isOwned(m.id)).map(m => m.id);
    saveModels(target, kept);
    total = kept.length;
  } else {
    // 非 WorkBuddy 目标：撤回 = 从当前清单里剔除该组合/源的条目。
    // Codex 的 readModels 只还原「当前选中的那一个」：
    //   - 选中正是它 → removed 记下，写回剩余条目（若无剩余则保留原配置仅除名）
    //   - 选中的是别的 → 无条目可删，仅从追加记录除名
    const existing = (() => {
      try { return targetTool.readModels() ?? []; } catch { return []; }
    })();
    const kept = existing.filter(m => !isOwned(m.id));
    removed = existing.filter(m => isOwned(m.id)).map(m => m.id);
    if (kept.length > 0) {
      total = targetTool.writeModels(kept).modelCount;
    } else {
      // 选中项被撤回且无剩余：写不进空清单，保留原配置，仅从追加记录除名
      //（用户可在界面重新选择其它源/组合）
      total = 0;
    }
  }

  // 同步清理网关路由：组合级路由（alias=组合名）+ 旧版成员 alias 路由
  if (profile.type === 'combo' && Array.isArray(profile.combo) && options.syncRoutes !== false) {
    removeAliasesFromRoutes(root, [profile.name, ...profile.combo.map(m => m.alias)]);
  }

  removeFromAppended(root, name);
  return { name: profile.name, removed, total };
}
