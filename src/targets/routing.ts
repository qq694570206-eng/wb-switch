/**
 * 逐模型的路由走向规划：直连 还是 经网关。
 *
 * 这是「协议是否匹配 → 要不要网关」这条规则在**写入层**的落地点。
 *
 * 现状问题（改造前）：
 *   `TargetAdapter.routesViaGateway` 是一个**目标级布尔**——
 *     WorkBuddy=false（全直连）、Codex=true（全网关）、Claude=true（全网关）。
 *   等价于「按工具一刀切」，而不是按协议判断。两个后果：
 *
 *   1. WorkBuddy + 只支持 responses 的源 → 直连写入，url 还是
 *      `/chat/completions`，请求必然打不通（**功能性错误**）。
 *   2. Codex + 只支持 responses 的源 → 明明原生匹配，却白绕一层网关
 *      （多一跳有损转换，纯浪费）。
 *
 * 改造后：以 `needsGatewayFor()` 为唯一判据，逐源判定。
 *   判定粒度是**源**（供应商），不是模型——协议是供应商的能力，
 *   同源下所有模型结论一致；多协议供应商只要命中目标协议就直连。
 */

import type { ModelEntry, Profile } from '../types.js';
import type { WireProtocol } from '../sources/types.js';
import type { TranslateRule } from '../translate/rules.js';
import { needsGatewayFor } from '../translate/gateway-need.js';
import { effectiveProtocols, findSource } from '../sources/store.js';
import { deriveSourceFromModel } from '../sources/store.js';

/** 单个模型的走向 */
export type RouteMode = 'direct' | 'gateway' | 'blocked';

/**
 * 协议未标记的模型怎么处理（**写入层策略**）。
 *
 *   'native'  —— 当成协议匹配，直连（旧行为）
 *   'reject'  —— 拒绝写入，要求用户先标记源协议
 *
 * 为什么写入层要与转发层分开：
 *   转发层（gateway/server）遇到未标记源必须「直试」——那是运行时，
 *   请求已经进来了，判 blocked 等于让所有旧源立刻不可用。
 *   写入层则有机会**提前**要求用户补数据，而且写错了要等到发消息才暴露。
 *   所以同一件事在两个层次上有不同的正确做法，不能共用一个开关。
 */
export type UnknownProtocolPolicy = 'native' | 'reject';

export interface ModelRoute {
  modelId: string;
  mode: RouteMode;
  /** 决策依据（写日志/界面解释用） */
  reason: string;
  /** 该模型所属源的协议清单（空 = 未标记） */
  sourceProtocols: WireProtocol[];
  /** 直连时使用的目标协议端点 */
  directProtocol?: WireProtocol;
}

export interface RoutingPlan {
  /** 每个模型的走向 */
  routes: ModelRoute[];
  /** 至少一个模型要走网关 → 需要补路由 */
  needsRoutes: boolean;
  /** 走网关的模型 id */
  gatewayModelIds: string[];
  /** 直连的模型 id */
  directModelIds: string[];
  /** 被判 blocked 的模型（协议不匹配且无路可转） */
  blockedModelIds: string[];
  /**
   * 协议未标记、且写入策略为 reject 的模型。
   *
   * 单独一类而不并入 blocked：blocked 是「确实转不了」，这个是
   * 「不知道能不能转，请先告诉我」。两者的补救办法完全不同
   * （前者要开规则或换模型，后者只要标协议），提示不能混在一起。
   */
  unknownModelIds: string[];
  /** 需要提示用户的告警 */
  warnings: string[];
}

/**
 * 计算一个模型「实际可用的协议清单」，按可信度分层：
 *
 *   1. 模型级 wireProtocol（`ModelEntry.wireProtocol`，显式声明，最具体）
 *   2. 所属源的有效协议（sourceId → 实名源 / url+key → 匿名源）
 *
 * 为什么需要第 1 层：旧数据（以及没走源管理导入的模型）没有 sourceId，
 * 只能落到匿名源推导，而匿名源的 protocolSupport 恒为空——若不允许
 * 模型级声明，这类模型就**永远无法**被判定协议，只能一律拒绝写入。
 * 那等于把用户现有的模型全部锁死，且没有任何界面入口能解锁。
 *
 * 模型级声明也是网关本身认可的写法（egress.negotiateProtocol 的 L1
 * 显式配置会直接短路），所以这里与运行时的判定来源是一致的，
 * 不会出现「写入层说 A、转发层说 B」。
 */
function sourceProtocolsOf(model: ModelEntry): WireProtocol[] {
  // 1) 模型级显式声明（'auto' 与缺省同义：等于没声明）
  const declared = typeof model.wireProtocol === 'string' ? model.wireProtocol : '';
  if (declared && declared !== 'auto' && VALID_WIRE_PROTOCOLS.includes(declared as WireProtocol)) {
    return [declared as WireProtocol];
  }

  // 2) 源级声明
  const sid = typeof model.sourceId === 'string' ? model.sourceId.trim() : '';
  if (sid) {
    const s = findSource(sid);
    if (s) return effectiveProtocols(s);
  }
  // 旧数据：没有 sourceId，按 url+key 推导匿名源，再取它的协议标记
  const derived = deriveSourceFromModel(model);
  if (!derived) return [];
  return effectiveProtocols(derived);
}

/** 合法的 wireProtocol 取值（'auto' 已在调用处排除，它等同未声明） */
const VALID_WIRE_PROTOCOLS: WireProtocol[] = ['chat', 'responses', 'anthropic', 'gemini'];

/**
 * 对外暴露「这个模型当前能确定哪些协议」。
 *
 * 协议补全工具（sources/protocol-fill）要用它判断哪些模型还需要补——
 * 两边必须用同一套判定，否则会出现「补全工具认为已经补了、写入层仍判未知」
 * 这种自相矛盾的状态。
 */
export function protocolsOfModel(model: ModelEntry): WireProtocol[] {
  return sourceProtocolsOf(model);
}


/**
 * 规划整份源里每个模型的走向。
 *
 * @param targetProtocol 目标工具的原生协议
 * @param rules 规则表（判断「不一致时能不能转」）
 * @param options.unknownProtocols 未标记协议的模型怎么处理，默认 'reject'
 *
 * 默认 reject 的理由：写入层的一次错误决策会变成一个「看起来切换成功、
 * 实际一发消息就失败」的配置，且用户很难把它和切换联系起来。
 * 用户机器上绝大多数源没标协议，宁可让他在切换时报错并补标记，
 * 也不要静默写进一个必然失败的地址。
 */
export function planRouting(
  profile: Profile,
  targetProtocol: WireProtocol,
  rules: TranslateRule[],
  options: { unknownProtocols?: UnknownProtocolPolicy } = {},
): RoutingPlan {
  const unknownPolicy = options.unknownProtocols ?? 'reject';
  const routes: ModelRoute[] = [];
  const warnings: string[] = [];

  for (const m of profile.models) {
    const id = String(m?.id ?? '').trim();
    if (!id) continue;

    const protocols = sourceProtocolsOf(m);

    // 协议未标记 + 拒绝策略 → 单独归类，不进入 needsGatewayFor
    // （那里按转发层语义会判 native 直连，写入层不接受这个结论）
    if (protocols.length === 0 && unknownPolicy === 'reject') {
      routes.push({
        modelId: id,
        mode: 'blocked',
        reason: '所在源未标记协议',
        sourceProtocols: protocols,
      });
      warnings.push(
        `模型 ${id}：所在源未标记协议，无法判断该直连还是走网关` +
          `（在「接入源」标源协议，或给模型加 wireProtocol；旧数据可跑 wb-switch protocol-fill）`,
      );
      continue;
    }

    const r = needsGatewayFor({
      targetProtocol,
      sourceProtocols: protocols,
      rules,
      ...(typeof m.sourceId === 'string' && m.sourceId ? { sourceId: m.sourceId } : {}),
    });

    if (r.kind === 'native') {
      routes.push({
        modelId: id,
        mode: 'direct',
        reason: r.reason,
        sourceProtocols: protocols,
        directProtocol: targetProtocol,
      });
    } else if (r.kind === 'convert') {
      routes.push({ modelId: id, mode: 'gateway', reason: r.reason, sourceProtocols: protocols });
    } else {
      routes.push({ modelId: id, mode: 'blocked', reason: r.reason, sourceProtocols: protocols });
      warnings.push(`模型 ${id}：${r.reason}`);
    }
  }

  const unknown = routes.filter((r) => r.mode === 'blocked' && r.sourceProtocols.length === 0);
  return {
    routes,
    needsRoutes: routes.some((r) => r.mode === 'gateway'),
    gatewayModelIds: routes.filter((r) => r.mode === 'gateway').map((r) => r.modelId),
    directModelIds: routes.filter((r) => r.mode === 'direct').map((r) => r.modelId),
    blockedModelIds: routes.filter((r) => r.mode === 'blocked').map((r) => r.modelId),
    unknownModelIds: unknown.map((r) => r.modelId),
    warnings,
  };
}

/** 取某个模型的规划结果 */
export function routeOf(plan: RoutingPlan, modelId: string): ModelRoute | undefined {
  return plan.routes.find((r) => r.modelId === modelId);
}
