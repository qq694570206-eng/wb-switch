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
import type { WireProtocol } from '../sources/types.js';
import { readState, setActive } from '../state.js';
import type { TargetAdapter, ModelRoutingDirective } from './types.js';
import { ensureRoutesForModels, mergeComboIntoRoutes } from '../gateway/routes.js';
import { materializeProfile } from '../sources/bind.js';
import { planRouting, type RoutingPlan } from './routing.js';
import { readRules } from '../translate/rules.js';
import { projectEndpoint } from '../gateway/endpoint.js';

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

/**
 * 把规划结果翻译成适配器需要的写盘指令。
 *
 * 组合返回 undefined：组合条目本身就是一个网关别名，成员链由网关调度，
 * 与「协议是否匹配」无关。
 *
 * directEndpointOf 用**物化后**的条目取 url/apiKey：此时 sourceId 已解析成
 * 真实凭据，直连拿到的就是可用的上游地址。
 *
 * 端点只在**知道协议**时才按目标协议投影：源里存的多半是 chat 端点
 * （`/chat/completions`），而「直连」意味着双方说同一个协议——一个
 * responses-only 的源被直连写进 Codex 时，端点必须是 `/responses`。
 * 协议未知（既无声明也无 URL 证据）时**不投影**：此时把它改成
 * `…/responses` 等于凭空造一个上游未必存在的端点，保持原样更诚实。
 */
function buildRoutingDirective(
  plan: RoutingPlan | null,
  profile: Profile,
  isCombo: boolean,
  targetProtocol: WireProtocol,
): { routing?: ModelRoutingDirective } {
  if (isCombo || !plan) return {};
  // 没有任何模型走网关时也要传：适配器需要知道哪些是直连
  if (!plan.directModelIds.length && !plan.gatewayModelIds.length) return {};
  const byId = new Map(profile.models.map((m) => [String(m?.id ?? ''), m]));
  const evidenceOf = new Map(plan.routes.map((r) => [r.modelId, r.evidence]));
  return {
    routing: {
      gatewayModelIds: plan.gatewayModelIds,
      directModelIds: plan.directModelIds,
      directEndpointOf: (id: string) => {
        const m = byId.get(id);
        if (!m) return null;
        const url = typeof m.url === 'string' ? m.url : '';
        if (!url) return null;
        return {
          url: evidenceOf.get(id) === 'unknown' ? url : projectEndpoint(url, targetProtocol),
          apiKey: typeof m.apiKey === 'string' ? m.apiKey : '',
        };
      },
    },
  };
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

  if (!profile.models.length) {
    throw new Error(`源「${profile.name}」是空的，切换后目标工具将没有可用模型。`);
  }

  // 1) 路由走向规划：逐源判断「协议是否匹配 → 要不要网关」
  //
  // 判据是 needsGatewayFor（协议是否匹配），**不是** target.routesViaGateway
  // 这个目标级布尔。后者等价于按工具一刀切，会导致：
  //   - WorkBuddy + responses-only 源：直连写了 chat 端点 → 请求必失败
  //   - Codex + responses 源：原生匹配却白绕网关
  //
  // ⚠️ 顺序关键：必须在**物化之前**规划。
  //   协议信息挂在 sourceId 上（源管理层才有 protocolSupport），而
  //   materializeProfile 会把 sourceId 剥掉（它是 wb-switch 私有字段，
  //   不能写给客户端）。若先物化再规划，sourceProtocolsOf 只能退回
  //   匿名源推导，匿名源永远 protocolSupport=[] → 一切都被判成
  //   「未标记协议，按 native 直连」，整个判据静默失效。
  //
  // 组合（combo）是特例：它的条目本身就是一个指向网关的别名，
  // 由网关做成员链调度，与「协议是否匹配」无关，必须补路由。
  const isCombo = profile.type === 'combo' && Array.isArray(profile.combo);
  let plan: RoutingPlan | null = null;
  if (!isCombo) {
    plan = planRouting(profile, target.protocol, readRules().rules);
    if (plan.warnings.length) {
      for (const w of plan.warnings) console.warn(`[wb-switch] ${w}`);
    }
    /**
     * 「需要转换但确实无路可转」必须**拒绝写入**，不能当成直连放行。
     *
     * 判 blocked 的含义是「目标协议与源协议不一致，且规则不让转」——
     * 这种模型写成直连端点，运行时 100% 失败；写成网关别名，网关也会
     * 在转发时判 blocked。两种写法都是把一个已知不可用的东西塞进用户配置，
     * 而且它「看起来成功了」：写盘返回 ok、界面显示已切换、连 isInSync
     * 都是 true。用户只有在发消息时才会撞上 404/400，且完全看不出是切换导致的。
     *
     * 与 registry「缺转换器就判 blocked，不假装能转」是同一个原则。
     *
     * 注意：**协议未知不在此列**。未知只是「没有证据」，按直连透传处理——
     * 协议声明的作用是告诉网关该转什么，不是写入前的资格校验。
     */
    if (plan.blockedModelIds.length) {
      const detail = plan.routes
        .filter((r) => r.mode === 'blocked')
        .map((r) => `  · ${r.modelId}：${r.reason}`)
        .join('\n');
      throw new Error(
        `无法切换到 ${target.name}：\n\n` +
          `${plan.blockedModelIds.length} 个模型的协议不匹配且没有可用的转换路径：\n` +
          `${detail}\n\n` +
          `网关没有对应的内置协议转换能力。三条出路：\n` +
          `  · 把这些模型从源「${profile.name}」中移除，或换一个支持 ${target.protocol} 的源；\n` +
          `  · 在「源」页把这些模型的协议改成 ${target.protocol}（模型确实支持时才改）；\n` +
          `  · 在模型组里给该成员单独指定协议，用另一个支持 ${target.protocol} 的成员兜底。`,
      );
    }
  }

  // 2) 源绑定物化：把 sourceId 解析成真实 url/apiKey（唯一解析点）
  //    没有 sourceId 的模型原样保留 —— 旧数据零行为变更。
  //    必须在补路由之前做：路由要用物化后的 url 判断 host。
  const mat = materializeProfile(profile);
  profile = mat.profile;
  if (mat.warnings.length) {
    for (const w of mat.warnings) {
      console.warn(`[wb-switch] 模型 ${w.modelId} 的源绑定失效：${w.reason}`);
    }
  }

  // 2) 路由补齐：只要有模型要走网关（或组合），就需要路由表
  const needsRoutes =
    options.syncRoutes !== false && (isCombo || (plan ? plan.needsRoutes : target.routesViaGateway));
  if (needsRoutes) {
    routesForProfile(root, profile);
  }

  // 2) 写目标配置
  let res: { file: string; modelCount: number; notes: string[] };
  let added: ModelEntry[] = [];
  let skipped: ModelEntry[] = [];

  // 逐模型走向指令：直连的模型写源的原生端点，走网关的写网关别名。
  // 组合不适用（它的条目本身就是网关别名，由网关调度成员链）。
  const routingOpts = buildRoutingDirective(plan, profile, isCombo, target.protocol);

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
    res = target.writeModels([...byId.values()], routingOpts);
  } else if (mode === 'append' && target.selection === 'single') {
    // 单选语义：追加 = 把该源设为当前选中（保留历史条目以便还原）
    const existing = options.existing ?? target.readModels() ?? [];
    const existingIds = new Set(existing.map((m) => m.id));
    added = profile.models.filter((m) => !existingIds.has(m.id));
    skipped = profile.models.filter((m) => existingIds.has(m.id));
    res = target.writeModels([...added, ...existing], routingOpts);
  } else {
    // switch / resave：整体替换
    res = target.writeModels(profile.models, routingOpts);
  }

  // 3) state 指针
  if (options.updateState !== false) {
    setActive(root, profile.name, readState(root).lastBackup ?? null);
  }

  /**
   * 地址残缺的模型：照旧写入（协议不该成为写入资格），但要**说一句**。
   *
   * 这类条目在源里 url 就是空的，写进去以后发消息必然失败，而切换界面
   * 显示成功——用户根本不会想到是地址缺了。协议未知可以靠透传兜底，
   * 空地址没有任何兜底路径。
   */
  const emptyUrl = profile.models.filter((m) => !String(m?.url ?? '').trim()).map((m) => String(m?.id ?? ''));
  if (emptyUrl.length) {
    const head = emptyUrl.slice(0, 5).join('、');
    res.notes.push(
      `${emptyUrl.length} 个模型没有 url（已写入，但这些模型发消息会失败）：${head}${emptyUrl.length > 5 ? ' 等' : ''}`,
    );
  }

  return {
    file: res.file,
    modelCount: res.modelCount,
    added,
    skipped,
    notes: res.notes,
  };
}
