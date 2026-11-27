/**
 * 「把源应用到目标工具」的唯一实现（收口 P1-1 / P1-2）。
 *
 * 收口前这段流程被复制了 4 份：
 *   cli.cmdUse            （--target codex 分支）
 *   gui/service.switchProfile（非 WB 分支）
 *   appender.useCombo / appendProfile（非 WB 分支）
 *   gui/service.resaveProfile（非 WB 分支）
 *
 * 每份都是「组合合路由 / 普通源补路由 → writeModels → setActive」这 20 行，
 * 差别只在 mode。z-st 404 就是其中一份漏了合路由导致的——收敛后
 * 「漏改」在结构上不再可能发生。
 *
 * 副作用（路由补齐）只允许存在于本模块：非 WorkBuddy 目标的模型全部指向网关，
 * 没有路由网关就 404「未知模型」；WorkBuddy 的普通源直连上游，不需要。
 */

import type { ModelEntry, Profile } from '../types.js';
import { readState, setActive } from '../state.js';
import type { TargetAdapter } from './types.js';
import { ensureRoutesForModels, mergeComboIntoRoutes } from '../gateway/routes.js';
import { materializeProfile } from '../sources/bind.js';

/** 应用模式 */
export type ApplyMode =
  /** 整体替换：目标工具的当前配置 = 该源（普通源切换） */
  | 'switch'
  /**
   * 增量追加：保留目标现有条目，把该源的新条目追加在尾部。
   * WorkBuddy 下由 appender 做（按 id 去重 + 冲突策略）；
   * 非 WB 目标下等价于 switch（单选语义，追加 = 设为当前）。
   */
  | 'append'
  /** 重存：源内容被编辑后，把新内容同步到目标（仅当源正是当前生效的） */
  | 'resave';

export interface ApplyResult {
  /** 实际写入的文件 */
  file: string;
  /** 写入后的模型数 */
  modelCount: number;
  /** 追加模式下新增的条目（switch/resave 为空） */
  added: ModelEntry[];
  /** 追加模式下因冲突跳过的条目 */
  skipped: ModelEntry[];
  /** 适配器带来的额外提示 */
  notes: string[];
}

/**
 * 把源的路由引用合入共享路由表。
 *
 * - 组合：合并组合级路由（alias = 组合名，成员链扁平化为后端列表）
 * - 普通源：为「路由表里还没有」的模型补一条自路由（已有路由不动，
 *   用户手工配的转发链不被覆盖）
 *
 * 只在目标指向网关时需要（target.routesViaGateway）。WorkBuddy 直连上游，
 * 组合也要补——组合条目本身就指向网关。
 */
export function routesForProfile(root: string, profile: Profile): void {
  if (profile.type === 'combo' && Array.isArray(profile.combo)) {
    mergeComboIntoRoutes(root, profile);
    return;
  }
  ensureRoutesForModels(root, modelToProfileMap(profile));
}

/** 构造 model → 所在源 的映射（一个模型可能出现在多个源里，这里取本源的） */
export function modelToProfileMap(profile: Profile): Map<string, { profile: string; model: string }[]> {
  const map = new Map<string, { profile: string; model: string }[]>();
  for (const m of profile.models) {
    const id = String(m?.id ?? '').trim();
    if (!id || map.has(id)) continue;
    map.set(id, [{ profile: profile.name, model: id }]);
  }
  return map;
}

export interface ApplyOptions {
  /** 目标工具适配器（决定落盘格式与是否补路由） */
  target: TargetAdapter;
  /** 配置根（WorkBuddy 的 --config-dir；其它目标仅用于数据目录定位） */
  root: string;
  /** 要应用的源 */
  profile: Profile;
  /** 应用模式 */
  mode: ApplyMode;
  /**
   * 是否在目标指向网关时补齐路由（默认 true）。
   * 传 false 用于「路由由别处负责」的特殊场景（如 appender 已自行处理）。
   */
  syncRoutes?: boolean;
  /**
   * 非 WorkBuddy 目标在 append 模式下的现有条目（调用方已读出）。
   * 省略时由本函数 readModels() 自取。
   */
  existing?: ModelEntry[] | null;
  /** 是否更新 state.json 的 active 指针（默认 true） */
  updateState?: boolean;
}

/**
 * 把源应用到目标工具——**源 → 工具配置的唯一写入口**。
 *
 * 调用方（CLI / GUI / appender）只负责决定 profile 与 mode，
 * 不关心目标格式、是否需要补路由、state 指针怎么写。
 */
export function applyProfileToTarget(options: ApplyOptions): ApplyResult {
  const { target, root } = options;
  let { profile, mode } = options;

  // 0) 源绑定物化：把 sourceId 解析成真实 url/apiKey（唯一解析点）
  //    没有 sourceId 的模型原样保留 —— 旧数据零行为变更。
  //    必须在补路由之前做：路由要用物化后的 url 判断 host。
  const mat = materializeProfile(profile);
  profile = mat.profile;
  if (mat.warnings.length) {
    for (const w of mat.warnings) {
      console.warn(`[wb-switch] 模型 ${w.modelId} 的源绑定失效：${w.reason}`);
    }
  }

  if (!profile.models.length) {
    throw new Error(`源「${profile.name}」是空的，切换后目标工具将没有可用模型。`);
  }

  // 1) 路由补齐（投影到网关前的必要前置）——只在这里做一次
  const needsRoutes = options.syncRoutes !== false && (target.routesViaGateway || profile.type === 'combo');
  if (needsRoutes) {
    routesForProfile(root, profile);
  }

  // 2) 写目标配置
  let res: { file: string; modelCount: number; notes: string[] };
  let added: ModelEntry[] = [];
  let skipped: ModelEntry[] = [];

  if (mode === 'append' && target.selection === 'multi') {
    // WorkBuddy 的追加由 appender 的冲突策略负责（见 appender.ts），
    // 这里只处理「适配器层」的合并语义（按 id 去重）。
    const existing = options.existing ?? target.readModels() ?? [];
    const byId = new Map(existing.map((m) => [m.id, m]));
    for (const m of profile.models) {
      if (!byId.has(m.id)) {
        byId.set(m.id, m);
        added.push(m);
      } else {
        skipped.push(m);
      }
    }
    res = target.writeModels([...byId.values()]);
  } else if (mode === 'append' && target.selection === 'single') {
    // 单选语义：追加 = 把该源设为当前选中（保留历史条目以便还原）
    const existing = options.existing ?? target.readModels() ?? [];
    const existingIds = new Set(existing.map((m) => m.id));
    added = profile.models.filter((m) => !existingIds.has(m.id));
    skipped = profile.models.filter((m) => existingIds.has(m.id));
    res = target.writeModels([...added, ...existing]);
  } else {
    // switch / resave：整体替换
    res = target.writeModels(profile.models);
  }

  // 3) state 指针
  if (options.updateState !== false) {
    setActive(root, profile.name, readState(root).lastBackup ?? null);
  }

  return {
    file: res.file,
    modelCount: res.modelCount,
    added,
    skipped,
    notes: res.notes,
  };
}
