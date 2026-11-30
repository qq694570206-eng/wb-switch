/**
 * GUI：源管理与转换规则（从 service.ts 拆出，阶段⑧）。
 *
 * 为什么拆：service.ts 已 2100+ 行，混着「源快照 CRUD」「网关代理」
 * 「模型组」「图片」「源管理/规则」五类职责。这段是最后加的，边界最清楚：
 * 只依赖 src/sources/* 与 src/translate/*，不碰网关转发与模型组逻辑。
 *
 * 对外契约不变：service.ts 会 re-export 这里的全部符号，
 * 所以 main.ts / preload.ts 的 import 一行都不用改。
 */

import { loadProfile, saveProfile } from '../profiles.js';
import {
  listAllSources,
  findSource,
  upsertSource,
  removeSource,
  setPreferredProtocol,
  sourceSummary,
  effectiveProtocols,
  assertBaseUrlUsable,
} from '../sources/store.js';
import { sniffAndPersist, protocolStatus } from '../sources/sniff.js';
import { judgeSource, judgeAll } from '../sources/select.js';
import { bindModelToSource, derivedSourceUsage } from '../sources/bind.js';
import { adoptDerivedSource, adoptAllDerived } from '../sources/adopt.js';
import { collectAllSnapshots } from '../sources/snapshots.js';
import { readRules, upsertRule, removeRule, setRuleEnabled, isConversionImplemented } from '../translate/rules.js';
import { planProtocolFill, applyProtocolFill } from '../sources/protocol-fill.js';
import type { WireProtocol } from '../sources/types.js';
import { maskKeyGui } from './shared.js';
import { getRoot } from './shared.js';


/** 界面用的源视图（Key 已脱敏） */
export interface SourceView {
  id: string;
  label: string;
  baseUrl: string;
  protocols: WireProtocol[];
  /** 各协议判定：原生 / 可转换（含目标）/ 不可用 */
  modes: Record<WireProtocol, string>;
  maskedKey: string;
  hasKey: boolean;
  /** 由旧数据推导（未落盘），需「固化」才能独立管理 */
  anonymous: boolean;
  /** 最近嗅探时间；stale = 超过 7 天或从未嗅探 */
  sniffedAt?: string;
  stale: boolean;
  preferredProtocol?: WireProtocol;
}

export interface SourcesOverview {
  sources: SourceView[];
  summary: {
    total: number;
    named: number;
    anonymous: number;
    byProtocol: Record<WireProtocol, number>;
  };
  /** 转换规则摘要（界面提示用） */
  rules: { id: string; from: WireProtocol; to: WireProtocol; enabled: boolean; implemented: boolean; scopeText: string; note?: string }[];
}

const ALL_PROTOCOLS: WireProtocol[] = ['chat', 'responses', 'anthropic', 'gemini'];

/** 源列表 + 协议判定 + 规则摘要，一次拿全（界面首屏只需一次 IPC） */
export function getSourcesOverview(): SourcesOverview {
  const all = listAllSources();
  const rules = readRules();

  const sources: SourceView[] = all.map((s) => {
    const protocols = effectiveProtocols(s);
    const modes = {} as Record<WireProtocol, string>;
    for (const need of ALL_PROTOCOLS) {
      const v = judgeSource(s, need);
      modes[need] =
        v.mode === 'native'
          ? protocols.length
            ? '原生'
            : '未标记（直试）'
          : v.mode === 'convertible'
            ? `转换→${v.upstreamProtocol}`
            : '不可用';
    }
    const st = protocolStatus(s);
    return {
      id: s.id,
      label: s.label,
      baseUrl: s.baseUrl,
      protocols,
      modes,
      maskedKey: s.apiKey ? maskKeyGui(s.apiKey) : '',
      hasKey: Boolean(s.apiKey),
      anonymous: s.anonymous,
      ...(st.sniffedAt ? { sniffedAt: st.sniffedAt } : {}),
      stale: st.stale,
      ...(s.preferredProtocol ? { preferredProtocol: s.preferredProtocol } : {}),
    };
  });

  return {
    sources,
    summary: sourceSummary(),
    rules: rules.rules.map((r) => ({
      id: r.id,
      from: r.from,
      to: r.to,
      enabled: r.enabled,
      implemented: isConversionImplemented(r.from, r.to),
      scopeText:
        r.scope.kind === 'global'
          ? '全局'
          : r.scope.kind === 'source'
            ? `仅源 ${r.scope.sourceId}`
            : `仅客户端 ${r.scope.clientId}`,
      ...(r.note ? { note: r.note } : {}),
    })),
  };
}

export interface AddSourceInput {
  baseUrl: string;
  apiKey?: string;
  label?: string;
  /** 添加后是否立即嗅探 */
  sniff?: boolean;
  /** 只跑指纹不请求 */
  fingerprintOnly?: boolean;
}

export interface SniffSummary {
  sourceId: string;
  reachable: boolean;
  modelCount?: number;
  supported: WireProtocol[];
  probes: { protocol: WireProtocol; verdict: string; status: number; detail: string }[];
}

/** 新增源（可选立即嗅探） */
export async function addSourceGui(input: AddSourceInput): Promise<{ source: SourceView; sniff?: SniffSummary }> {
  assertBaseUrlUsable(input.baseUrl);
  const src = upsertSource({
    baseUrl: input.baseUrl,
    ...(input.apiKey ? { apiKey: input.apiKey } : {}),
    ...(input.label ? { label: input.label } : {}),
  });
  let sniff: SniffSummary | undefined;
  if (input.sniff !== false) {
    const res = await sniffAndPersist(
      { ...src, apiKey: input.apiKey ?? findSource(src.id)?.apiKey ?? '' },
      { fingerprintOnly: input.fingerprintOnly === true },
    );
    sniff = toSniffSummary(res);
  }
  const view = getSourcesOverview().sources.find((s) => s.id === src.id);
  return { source: view!, ...(sniff ? { sniff } : {}) };
}

/** 对已有源重新嗅探 */
export async function sniffSourceGui(id: string, opts: { fingerprintOnly?: boolean } = {}): Promise<SniffSummary & { adopted?: string }> {
  let s = findSource(id);
  if (!s) throw new Error(`源不存在：${id}`);
  /**
   * 推导源没有落盘记录，嗅探结果无处可存 —— 原来的做法是提示「结果不保存」，
   * 等于探了白探（用户看到的协议标记刷新后就没了）。
   *
   * 现在直接接管（固化 + 绑定）再嗅探：探到的协议立刻写进源，并且因为模型
   * 已经绑到这个源上，协议是真的会被路由判定读到。用户点一次嗅探就得到结果，
   * 不需要先理解「固化」这个概念。
   */
  let adopted: string | undefined;
  if (s.anonymous) {
    const r = adoptDerivedSource(id);
    adopted = r.sourceId;
    s = findSource(r.sourceId);
    if (!s) throw new Error('接管后读取源失败');
  }
  const res = await sniffAndPersist(s, { fingerprintOnly: opts.fingerprintOnly === true });
  return { ...toSniffSummary(res), ...(adopted ? { adopted } : {}) };
}

function toSniffSummary(res: {
  sourceId: string;
  reachable: boolean;
  modelCount?: number;
  supported: WireProtocol[];
  probes: { protocol: WireProtocol; verdict: string; status: number; detail: string }[];
}): SniffSummary {
  return {
    sourceId: res.sourceId,
    reachable: res.reachable,
    ...(res.modelCount !== undefined ? { modelCount: res.modelCount } : {}),
    supported: res.supported,
    probes: res.probes.map((p) => ({ protocol: p.protocol, verdict: p.verdict, status: p.status, detail: p.detail })),
  };
}

/**
 * 删除源。
 *
 * 还有模型绑着它时默认抛错（界面据此弹出「连同模型一起删」的二选一）。
 * `withModels=true` 表示用户确认过要连这 N 个模型一起删。
 */
export function removeSourceGui(
  id: string,
  opts: { withModels?: boolean } = {},
): { label: string; deletedModels: number } {
  const r = removeSource(id, opts);
  return { label: r.removed.label, deletedModels: r.deletedModels };
}

/**
 * 接管推导源：固化 + 把这个地址下的模型绑到新源。
 *
 * 只固化不绑定是没用的 —— 模型没有 sourceId 时路由判定根本不看源列表，
 * 标了协议也没人读；而且删掉源之后下次刷新推导源又冒出来（用户会认为删除坏了）。
 */
export function adoptSourceGui(id: string): AdoptSummary {
  const r = adoptDerivedSource(id);
  const view = getSourcesOverview().sources.find((s) => s.id === r.sourceId);
  if (!view) throw new Error('接管后读取源失败');
  return { ...view, bound: r.bound, protocols: r.protocols };
}

/**
 * 接管结果 = 可直接渲染的源视图 + 本次接管做了什么。
 *
 * 带完整 SourceView 而不是只回几个计数字段：界面接管后要立刻重绘卡片
 * （匿名标记变无、按钮从「接管」变「删除」），另开一次读取会闪一下。
 */
export interface AdoptSummary extends SourceView {
  bound: number;
  protocols: WireProtocol[];
}

/** 兼容旧入口：等价于接管（不再有「只固化不绑定」这条路） */
export function promoteSourceGui(id: string): AdoptSummary {
  return adoptSourceGui(id);
}

/** 一键接管全部推导源 */
export function adoptAllSourcesGui(): {
  adopted: number;
  bound: number;
  failed: { id: string; reason: string }[];
  remaining: number;
} {
  const r = adoptAllDerived();
  return {
    adopted: r.adopted.length,
    bound: r.bound,
    failed: r.failed,
    remaining: getSourcesOverview().summary.anonymous,
  };
}

/** 手动强制/清除某源的协议（推导源先自动接管） */
export function setSourceProtocolGui(id: string, protocol: WireProtocol | null): SourceView {
  let target = findSource(id);
  if (!target) throw new Error(`源不存在：${id}`);
  if (target.anonymous) {
    const adopted = adoptDerivedSource(id);
    target = findSource(adopted.sourceId);
    if (!target) throw new Error('接管后读取源失败');
  }
  setPreferredProtocol(target.id, protocol);
  const v = getSourcesOverview().sources.find((s) => s.id === target!.id);
  if (!v) throw new Error(`源不存在：${target.id}`);
  return v;
}

/**
 * 补全模型的协议声明（GUI）。
 *
 * `apply=false` 只返回计划（界面先给用户看要改哪些），
 * `apply=true` 才落盘，并且**写前自动备份**。
 *
 * 这是可选优化而非修复：协议声明只用于告诉网关「把什么协议转成什么协议」，
 * 不转换的请求本来就走直连透传，未声明的模型照样能切换。
 * 但没绑源的旧模型在源管理里没有可标记的对象，只有「模型编辑 → 协议」
 * 一条小路，模型一多就没法用——所以界面上需要一个批量入口。
 */
export function fillProtocolsGui(apply: boolean): {
  applied: boolean;
  candidates: ReturnType<typeof planProtocolFill>['candidates'];
  skipped: ReturnType<typeof planProtocolFill>['skipped'];
  result: ReturnType<typeof applyProtocolFill> | null;
} {
  const plan = planProtocolFill();
  if (!apply) {
    return { applied: false, candidates: plan.candidates, skipped: plan.skipped, result: null };
  }
  const result = applyProtocolFill(plan);
  return { applied: true, candidates: plan.candidates, skipped: plan.skipped, result };
}

/** 更新源的名称/地址/Key（Key 留空表示不改） */
export function updateSourceGui(
  id: string,
  patch: { label?: string; baseUrl?: string; apiKey?: string },
): SourceView {
  const cur = findSource(id);
  if (!cur) throw new Error(`源不存在：${id}`);
  /**
   * 推导源（anonymous）没有落盘记录，改它等于新建一个实名源。
   *
   * 注意这里原本写的是 `cur.anonymous && !cur.id.startsWith('anon-') === false`：
   * 靠运算符优先级凑出正确结果（实际等价于 startsWith('anon-')），
   * 但极难读懂，且与旁边的注释相矛盾。改成直白写法，行为完全一致。
   */
  if (cur.anonymous && cur.id.startsWith('anon-')) {
    // 推导源没有落盘记录，改它等于新建一个实名源
    const created = upsertSource({
      baseUrl: patch.baseUrl ?? cur.baseUrl,
      ...(patch.apiKey ? { apiKey: patch.apiKey } : { apiKey: cur.apiKey }),
      ...(patch.label ? { label: patch.label } : { label: cur.label }),
    });
    const v = getSourcesOverview().sources.find((s) => s.id === created.id);
    if (!v) throw new Error('创建源失败');
    return v;
  }
  upsertSource({
    id,
    baseUrl: patch.baseUrl ?? cur.baseUrl,
    ...(patch.label ? { label: patch.label } : {}),
    ...(patch.apiKey ? { apiKey: patch.apiKey } : {}),
  });
  const v = getSourcesOverview().sources.find((s) => s.id === id);
  if (!v) throw new Error('更新后读取源失败');
  return v;
}

/** 新增/更新转换规则 */
export function upsertRuleGui(input: {
  from: WireProtocol;
  to: WireProtocol;
  enabled: boolean;
  sourceId?: string;
  note?: string;
}): { id: string } {
  const r = upsertRule({
    from: input.from,
    to: input.to,
    enabled: input.enabled,
    ...(input.sourceId ? { scope: { kind: 'source', sourceId: input.sourceId } } : {}),
    ...(input.note ? { note: input.note } : {}),
  });
  return { id: r.id };
}

/** 启用/禁用规则 */
export function setRuleEnabledGui(id: string, enabled: boolean): { id: string; enabled: boolean } {
  const r = setRuleEnabled(id, enabled);
  return { id: r.id, enabled: r.enabled };
}

/** 删除规则 */
export function removeRuleGui(id: string): { removed: boolean } {
  return { removed: removeRule(id) };
}

/** 某协议下每个源的可用性（排查「某客户端为什么用不了」） */
export function protocolDiagnostics(need: WireProtocol): {
  need: WireProtocol;
  rows: { label: string; id: string; mode: string; reason: string; upstream?: string }[];
} {
  const rows = judgeAll(need).map((v) => ({
    label: v.source.label,
    id: v.source.id,
    mode: v.mode,
    reason: v.reason,
    ...(v.upstreamProtocol ? { upstream: v.upstreamProtocol } : {}),
  }));
  return { need, rows };
}

/**
 * 给某个源快照里的模型绑定/解绑上游源。
 *
 * 只改源快照（不碰目标配置文件）：绑定关系属于 wb-switch 自己的数据，
 * 下次「切换」时才会物化到客户端配置。这样用户在界面上调整绑定时
 * 不会意外改动 WorkBuddy 正在用的模型。
 *
 * @param modelIds 要操作的模型 id；省略 = 全部模型
 * @param sourceId  绑定的源；null = 解绑（保留当前 url/key 作为独立配置）
 */
export function bindModelsGui(
  profileName: string,
  modelIds: string[] | null,
  sourceId: string | null,
): { name: string; bound: number; unbound: number } {
  const root = getRoot();
  const prof = loadProfile(root, profileName);
  const want = modelIds && modelIds.length ? new Set(modelIds) : null;

  // 绑定前必须确认源真实存在。
  // 否则会写进一个永远解析不到的 sourceId —— 模型表面上"跟随源"，
  // 实际物化时只得到一条告警，url/key 仍是旧值（静默失效）。
  if (sourceId) {
    const target = findSource(sourceId);
    if (!target) throw new Error(`源不存在：${sourceId}`);
    // 推导源（anon-*）是从模型自身的 url+key 反推出来的，不在 sources.json 里。
    // 把它绑给模型等于"引用自己"：一旦模型 url 改变，该源就消失、绑定立刻失效。
    // 这种绑定没有意义，直接拒绝并给出可操作的提示。
    if (target.anonymous) {
      throw new Error(
        `「${target.label}」是从模型配置推导出的源，不能作为绑定目标。请先在源管理里创建实名源，再绑定。`,
      );
    }
  }

  let bound = 0;
  let unbound = 0;
  const models = prof.models.map((m) => {
    const id = String(m.id ?? '');
    if (want && !want.has(id)) return m;
    if (sourceId) {
      bound++;
      return bindModelToSource(m, sourceId);
    }
    if (m.sourceId) unbound++;
    return bindModelToSource(m, null);
  });

  saveProfile(root, { ...prof, models });
  return { name: profileName, bound, unbound };
}

/**
 * 推导源背后的模型（哪些模型的地址 + Key 反推出了这个匿名源）。
 *
 * 推导源没有 `sourceId` 绑定关系 —— 恰恰相反，它**正是因为模型没绑定源**
 * （url/key 内联）才被推导出来。所以「引用」视图不能查绑定表，
 * 否则会显示「没有模型在用」，而事实完全相反。
 */
export function derivedSourceUsageGui(id: string): {
  label: string;
  rows: { target: string; profile: string; modelId: string }[];
} {
  const src = findSource(id);
  if (!src) throw new Error(`源不存在：${id}`);
  const u = derivedSourceUsage(id, collectAllSnapshots());
  const rows = u.byProfile.flatMap((p) =>
    p.models.map((modelId) => ({ target: p.target, profile: p.profile, modelId })),
  );
  return { label: src.label, rows };
}

/** 绑定总览：哪些模型绑了源、哪些绑定已失效 */
export function getBindingsGui(): {
  bindings: { target: string; profile: string; modelId: string; sourceId: string; sourceLabel: string; missing: boolean }[];
  orphanCount: number;
} {
  const snaps = collectAllSnapshots();
  const bindings: { target: string; profile: string; modelId: string; sourceId: string; sourceLabel: string; missing: boolean }[] = [];
  for (const s of snaps) {
    for (const m of s.models) {
      const sid = typeof m.sourceId === 'string' ? m.sourceId.trim() : '';
      if (!sid) continue;
      const src = findSource(sid);
      bindings.push({
        target: s.target,
        profile: s.profile,
        modelId: String(m.id ?? ''),
        sourceId: sid,
        sourceLabel: src?.label ?? '(已删除)',
        missing: !src,
      });
    }
  }
  return { bindings, orphanCount: bindings.filter((b) => b.missing).length };
}

/** 读所有 target 的源快照（供绑定总览）—— 实现收口在 sources/snapshots.ts */
