/**
 * 模型 → 源 的绑定与「物化」（materialize）。
 *
 * 这是源管理层与模型之间缺失的一环，也是它存在的意义所在：
 *
 *   源（Source）             模型（ModelEntry）
 *   baseUrl  ────────┐
 *   apiKey   ────────┴─→   sourceId  ──→ 写入目标时解析出 url/apiKey
 *
 * 为什么必须物化：被管理的客户端（WorkBuddy / Codex / Claude）**不认识 sourceId**，
 * 它们的配置文件要求 url 与 apiKey 写在每个模型条目上。所以：
 *   - 存储层：模型只记 sourceId（改 Key 只改一处）
 *   - 落盘层：写入前把 sourceId 解析成真实 url/key（客户端零改动）
 *
 * 兼容原则（关键）：没有 sourceId 的模型**原样保留**内联 url/apiKey。
 * 老数据不迁移、不改写、行为逐字不变——只有显式绑定过的模型才走源解析。
 */

import type { ModelEntry, Profile } from '../types.js';
import { findSource, deriveSourceFromModel, type ResolvedSource } from './store.js';

/** 物化结果：解析后的模型 + 物化过程中的提示 */
export interface MaterializeResult {
  models: ModelEntry[];
  /** 绑定解析失败的模型（sourceId 指向不存在的源），会被原样保留并记入告警 */
  warnings: { modelId: string; sourceId: string; reason: string }[];
  /** 真正通过源解析出 url/key 的模型数（用于界面提示「跟随源」） */
  resolvedCount: number;
}

/**
 * 把模型列表里的 sourceId 解析成真实 url / apiKey。
 *
 * 规则：
 *   - 有 sourceId 且源存在 → url = 源.chatUrl，apiKey = 源.apiKey
 *   - 有 sourceId 但源不存在 → **保留模型原样**并告警（不能因为源丢了就让模型消失）
 *   - 无 sourceId → 原样返回（旧数据，零行为变更）
 *
 * 注意：只覆盖 url/apiKey 两个字段，模型的其它属性（supportsToolCall、
 * maxInputTokens、wireProtocol…）一律保留，不会被源覆盖。
 */
export function materializeModels(
  models: ModelEntry[],
  opts: { sourceResolver?: (id: string) => ResolvedSource | null } = {},
): MaterializeResult {
  const resolver = opts.sourceResolver ?? findSource;
  const warnings: MaterializeResult['warnings'] = [];
  let resolvedCount = 0;

  const out = models.map((m) => {
    const sid = typeof m.sourceId === 'string' ? m.sourceId.trim() : '';
    if (!sid) {
      // 未绑定的模型：仍要剥掉可能残留的 sourceId（空串/空白），
      // 否则会把 wb-switch 私有字段写进客户端配置。
      return 'sourceId' in m ? stripSourceId(m) : m;
    }

    const src = resolver(sid);
    if (!src) {
      warnings.push({
        modelId: String(m.id ?? ''),
        sourceId: sid,
        reason: `源 ${sid} 不存在（模型保留原配置，请检查源是否被删除）`,
      });
      return stripSourceId(m);
    }

    resolvedCount++;
    // 关键：sourceId 只存在于 wb-switch 的源快照里，绝不能写给被管理的客户端
    // （WorkBuddy/Codex/Claude 不认识这个字段，写进去就是垃圾配置）。
    return {
      ...stripSourceId(m),
      url: src.chatUrl,
      apiKey: src.apiKey,
      // vendor 保持模型自身的值；没有时用源标签兜底，便于客户端里区分来源
      ...(m.vendor ? {} : { vendor: src.label }),
    };
  });

  return { models: out, warnings, resolvedCount };
}

/** 剥掉 wb-switch 私有字段 sourceId，保证写盘内容对客户端是干净的 */
function stripSourceId<T extends ModelEntry>(m: T): ModelEntry {
  const { sourceId: _drop, ...rest } = m as ModelEntry & { sourceId?: string };
  return rest as ModelEntry;
}

/** 物化整个源快照（写目标前调用） */
export function materializeProfile(
  profile: Profile,
  opts: { sourceResolver?: (id: string) => ResolvedSource | null } = {},
): { profile: Profile; warnings: MaterializeResult['warnings']; resolvedCount: number } {
  const r = materializeModels(profile.models, opts);
  return { profile: { ...profile, models: r.models }, warnings: r.warnings, resolvedCount: r.resolvedCount };
}

/**
 * 给模型绑定源。
 *
 * 绑定时立刻物化一次 url/apiKey，这样即使后续不用源解析，模型也是可用的
 * （防御：万一把 sourceId 删了，模型手上仍有最后一次解析的好值）。
 */
export function bindModelToSource(model: ModelEntry, sourceId: string | null): ModelEntry {
  if (!sourceId) {
    // 解绑：保留当前 url/apiKey 作为独立配置（不静默清空）
    const { sourceId: _drop, ...rest } = model as ModelEntry & { sourceId?: string };
    return rest as ModelEntry;
  }
  const src = findSource(sourceId);
  if (!src) throw new Error(`源不存在：${sourceId}`);
  return {
    ...model,
    sourceId,
    url: src.chatUrl,
    apiKey: src.apiKey,
    ...(model.vendor ? {} : { vendor: src.label }),
  };
}

/**
 * 统计某源被多少个模型引用（跨所有 target 的源快照）。
 * 已存在的 countModelRefs 在内核 store 里，这里提供带 target 明细的版本供界面展示。
 */
export function sourceUsage(
  sourceId: string,
  snapshots: { target: string; profile: string; models: ModelEntry[] }[],
): { total: number; byProfile: { target: string; profile: string; models: string[] }[] } {
  const byProfile: { target: string; profile: string; models: string[] }[] = [];
  let total = 0;
  for (const s of snapshots) {
    const hit = s.models.filter((m) => String(m.sourceId ?? '') === sourceId).map((m) => String(m.id ?? ''));
    if (!hit.length) continue;
    total += hit.length;
    byProfile.push({ target: s.target, profile: s.profile, models: hit });
  }
  return { total, byProfile };
}

/**
 * 反推出某个**推导源**的模型（按 (baseUrl, Key) 指纹匹配）。
 *
 * 为什么不复用 `sourceUsage`：那个按 `sourceId` 绑定统计，而推导源恰恰是
 * **没有绑定源**的模型（url/key 内联）反推出来的 —— 用绑定表查必然是 0，
 * 界面会显示「没有模型在用」，与事实完全相反。
 */
export function derivedSourceUsage(
  sourceId: string,
  snapshots: { target: string; profile: string; models: ModelEntry[] }[],
): { total: number; byProfile: { target: string; profile: string; models: string[] }[] } {
  const byProfile: { target: string; profile: string; models: string[] }[] = [];
  let total = 0;
  for (const s of snapshots) {
    const hit = s.models.filter((m) => deriveSourceFromModel(m)?.id === sourceId).map((m) => String(m.id ?? ''));
    if (!hit.length) continue;
    total += hit.length;
    byProfile.push({ target: s.target, profile: s.profile, models: hit });
  }
  return { total, byProfile };
}

/**
 * 找出「绑定了源但源已不存在」的模型（界面应提示修复）。
 */
export function findOrphanBindings(
  snapshots: { target: string; profile: string; models: ModelEntry[] }[],
): { target: string; profile: string; modelId: string; sourceId: string }[] {
  const out: { target: string; profile: string; modelId: string; sourceId: string }[] = [];
  for (const s of snapshots) {
    for (const m of s.models) {
      const sid = typeof m.sourceId === 'string' ? m.sourceId.trim() : '';
      if (!sid) continue;
      if (!findSource(sid)) {
        out.push({ target: s.target, profile: s.profile, modelId: String(m.id ?? ''), sourceId: sid });
      }
    }
  }
  return out;
}
