/**
 * 接管推导源：把「模型的投影」变成「真正被管理的源」。
 *
 * ## 为什么需要这一步
 *
 * 推导源（anon-*）不在 sources.json 里 —— 它是从每个模型的 `url` + `apiKey`
 * 现场反推出来的。于是：
 *
 *   模型（url/key 内联） ──反推──▶ 推导源（只读，无记录）
 *                                        │
 *                                        └─ 不能标协议、不能删除、嗅探结果无处存
 *
 * 更关键的是：模型没绑源时，路由判定**根本不查源列表**（协议直接从模型自身推）。
 * 所以哪怕强行给推导源写一条协议，也没有任何代码会读它 —— 白标。
 *
 * 要让它真正生效，必须把这条链路接上：
 *
 *   源记录 ──sourceId──▶ 模型 ──▶ 路由判定读源的协议 ──▶ 直连 / 走网关
 *
 * ## 接管做三件事（顺序不能换）
 *
 * 1. **读协议**：从模型原始 url 里读出确定结论（`/chat/completions` → chat…）。
 *    必须在绑定**之前**读 —— 绑定会把模型 url 规范成 chat 端点，
 *    之后再看 url 只能得到 chat，把 responses 源判错。
 * 2. **固化**：用相同 baseUrl + Key 建实名源，并把读到的协议写进源。
 * 3. **绑定**：把指纹命中的模型逐个绑到新源。
 *
 * 第 3 步是「接管」和原先「固化」的全部区别：只固化不绑定，
 * 模型仍然没有 sourceId，删掉源之后下次刷新推导源又冒出来——
 * 用户会认为删除坏了。绑定之后源才真的被引用，删除才有明确语义
 * （还被引用就拒绝，并说清有几个模型）。
 */

import { loadProfileInTarget, saveProfileInTarget } from '../profiles.js';
import {
  addProtocolMarks,
  deriveSourceFromModel,
  effectiveProtocols,
  listAllSources,
  promoteSource,
} from './store.js';
import { inferProtocolFromUrl } from './protocol-infer.js';
import { collectAllSnapshots } from './snapshots.js';
import { bindModelToSource } from './bind.js';
import type { ModelEntry } from '../types.js';
import type { Source, WireProtocol } from './types.js';

/** 一次接管的结果 */
export interface AdoptOutcome {
  /** 新源 id（实名） */
  sourceId: string;
  label: string;
  /** 绑定的模型数 */
  bound: number;
  /** 绑定明细（界面展示「接管了哪些」） */
  profiles: { target: string; profile: string; modelIds: string[] }[];
  /** 接管时记下的协议 */
  protocols: WireProtocol[];
}

/** 命中某推导源指纹的模型（跨全部 target） */
function hitsOf(anonId: string): { target: string; profile: string; model: ModelEntry }[] {
  const out: { target: string; profile: string; model: ModelEntry }[] = [];
  for (const snap of collectAllSnapshots()) {
    for (const m of snap.models) {
      if (deriveSourceFromModel(m)?.id === anonId) out.push({ target: snap.target, profile: snap.profile, model: m });
    }
  }
  return out;
}

/**
 * 从模型的原始 url 里读出协议（模型级 `wireProtocol` 优先）。
 *
 * 只认确定证据，读不出就留空 —— 空等于「不知道」，写入层会透传，
 * 与 `protocol-infer` 的取舍一致：不猜。
 */
function protocolsFromModels(models: ModelEntry[]): WireProtocol[] {
  const out: WireProtocol[] = [];
  const push = (p: WireProtocol | null | undefined) => {
    if (p && !out.includes(p)) out.push(p);
  };
  for (const m of models) {
    const declared = typeof m.wireProtocol === 'string' ? m.wireProtocol : '';
    if (declared && declared !== 'auto') {
      push(declared as WireProtocol);
      continue;
    }
    push(inferProtocolFromUrl(String(m.url ?? ''))?.protocol ?? null);
  }
  return out;
}

/**
 * 把命中的模型绑到源上。
 *
 * 按 (target, profile) 分组，每个文件只读一次写一次 —— 逐模型读写会在
 * 几十个模型时把同一份文件反复覆盖几十遍，且中途失败会留下半绑状态。
 *
 * `root` 参数在 profiles 模块的 *InTarget 函数里并未使用（路径由 targetId
 * 自己拼），这里传空串，避免造成「root 会影响写盘位置」的误解。
 */
function bindModels(
  source: Source,
  anonId: string,
  hits: { target: string; profile: string; model: ModelEntry }[],
): AdoptOutcome['profiles'] {
  const groups = new Map<string, { target: string; profile: string }>();
  for (const h of hits) groups.set(`${h.target}\u0000${h.profile}`, { target: h.target, profile: h.profile });

  const out: AdoptOutcome['profiles'] = [];
  for (const { target, profile } of groups.values()) {
    const prof = loadProfileInTarget('', target, profile);
    const modelIds: string[] = [];
    const models = prof.models.map((m) => {
      if (deriveSourceFromModel(m)?.id !== anonId) return m;
      modelIds.push(String(m.id ?? ''));
      return bindModelToSource(m, source.id);
    });
    if (!modelIds.length) continue;
    saveProfileInTarget('', target, { ...prof, models });
    out.push({ target, profile, modelIds });
  }
  return out;
}

/**
 * 接管一个推导源。
 *
 * 幂等：同一地址重复接管不会产生第二条记录（`upsert` 自带判重）；
 * 但已经是实名源时这里会抛错 —— 调用方应先判断 `anonymous`。
 */
export function adoptDerivedSource(anonId: string): AdoptOutcome {
  const hits = hitsOf(anonId);
  if (!hits.length) {
    throw new Error(
      `找不到可接管的源：${anonId}。它可能已经被接管，或对应模型已删除。刷新列表后重试。`,
    );
  }

  const derived = deriveSourceFromModel(hits[0]!.model)!;
  /**
   * 幂等：同指纹（baseUrl + Key）的实名源已存在时直接返回，不重复绑定。
   *
   * 为什么不能用 anonId 去找：固化后源拿到的是新 id（不是 anon-*），
   * 而绑定后的模型 url/key 没变，`deriveSourceFromModel` 仍算出同一个 anon 指纹。
   * 所以「已接管」这件事只能靠**指纹相同且不是匿名**来判断。
   */
  const named = listAllSources().find(
    (s) => !s.anonymous && s.baseUrl === derived.baseUrl && s.apiKey === (derived.apiKeyInline ?? ''),
  );
  if (named) {
    return {
      sourceId: named.id,
      label: named.label,
      bound: 0,
      profiles: [],
      protocols: effectiveProtocols(named),
    };
  }

  // 1. 先读协议（绑定会改写 url，之后再读就只剩 chat）
  const protocols = protocolsFromModels(hits.map((h) => h.model));

  // 2. 固化
  const created = promoteSource(anonId);

  // 3. 协议写进源（空则不动，保持「未知 → 透传」）
  if (protocols.length) addProtocolMarks(created.id, protocols, 'declared');

  // 4. 绑定
  const profiles = bindModels(created, anonId, hits);
  const bound = profiles.reduce((n, p) => n + p.modelIds.length, 0);

  return { sourceId: created.id, label: created.label, bound, profiles, protocols };
}

/** 当前全部推导源的 id（复用 listAllSources，网关自身已被排除） */
export function listDerivedSourceIds(): string[] {
  return listAllSources()
    .filter((s) => s.anonymous)
    .map((s) => s.id);
}

/** 批量接管：逐个接管，单个失败不影响其它 */
export function adoptAllDerived(): {
  adopted: AdoptOutcome[];
  failed: { id: string; reason: string }[];
  bound: number;
} {
  const adopted: AdoptOutcome[] = [];
  const failed: { id: string; reason: string }[] = [];
  for (const id of listDerivedSourceIds()) {
    try {
      adopted.push(adoptDerivedSource(id));
    } catch (e) {
      failed.push({ id, reason: e instanceof Error ? e.message : String(e) });
    }
  }
  return { adopted, failed, bound: adopted.reduce((n, a) => n + a.bound, 0) };
}
