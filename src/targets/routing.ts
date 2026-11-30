/**
 * 逐模型的路由走向规划：直连透传 还是 经网关转换。
 *
 * 规则（用户定义）：
 *   工具请求的协议 与 模型源原生协议 **一致** → 直接调用，不经网关、不做转换
 *   两者**不一致** → 经网关转换
 *
 * 协议声明的作用是「告诉网关把什么协议转成什么协议」，**不是写入前的
 * 资格校验**：不需要转换的请求本来就是透传，与有没有声明无关。
 *
 * 因此判定顺序按证据强度递减，拿不到证据就透传，而不是拒绝：
 *   1. 模型级 `wireProtocol`（最具体，网关 egress 的 L1 也认它）
 *   2. 源级 `protocolSupport`（协议是供应商能力，同源所有模型一致）
 *   3. URL 端点证据（`/chat/completions` 只可能是 chat…，不写盘，只用于本次决策）
 *   4. 都没有 → 直连透传（不做转换，也不假装知道协议）
 *
 * 改造前的做法是用 `TargetAdapter.routesViaGateway` 这个**目标级布尔**
 * （WB=false、Codex/Claude=true）决定全目标走向，等价于「按工具一刀切」。
 * 两个后果：WorkBuddy + responses-only 源会直连写 chat 端点（必然打不通），
 * Codex + responses 源明明原生匹配却白绕一层有损转换。
 *
 * 判定粒度是**源**（供应商），不是模型——现实里大量供应商同时支持
 * chat + anthropic，同源下所有模型结论一致。
 */

import type { ModelEntry, Profile } from '../types.js';
import type { WireProtocol } from '../sources/types.js';
import type { TranslateRule } from '../translate/rules.js';
import { needsGatewayFor } from '../translate/gateway-need.js';
import { effectiveProtocols, findSource } from '../sources/store.js';
import { modelProtocolsOf } from '../sources/model-protocols.js';
import { deriveSourceFromModel } from '../sources/store.js';
import { inferProtocolFromUrl } from '../sources/protocol-infer.js';

/** 单个模型的走向 */
export type RouteMode = 'direct' | 'gateway' | 'blocked';

/**
 * 协议结论来自哪里（写日志 / 界面解释用）。
 *
 *   declared —— 模型或源显式声明（可信，会同时告诉网关该转什么）
 *   url      —— 从端点路径读出（强证据，但只在本次写入决策里用，不落盘）
 *   unknown  —— 没有证据，按透传处理
 */
export type ProtocolEvidence = 'declared' | 'url' | 'unknown';

export interface ModelRoute {
  modelId: string;
  mode: RouteMode;
  /** 决策依据（写日志/界面解释用） */
  reason: string;
  /** 该模型已确定的源协议清单（空 = 未确定） */
  sourceProtocols: WireProtocol[];
  /** 直连时使用的目标协议端点 */
  directProtocol?: WireProtocol;
  /** 协议结论的来源 */
  evidence: ProtocolEvidence;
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
  /**
   * 需要转换但确实无路可转的模型。
   *
   * 这类模型在该目标下**必然不可用**：写成直连端点运行时 100% 失败，
   * 写成网关别名网关也会判 blocked。写入层应拒绝而不是放行
   * （与 registry「缺转换器就判 blocked，不假装能转」同一原则）。
   *
   * 注意：协议**未知**不在此列——那只是没有证据，按透传处理即可。
   */
  blockedModelIds: string[];
  /** 需要提示用户的告警 */
  warnings: string[];
}

/** 合法的 wireProtocol 取值（'auto' 已在调用处排除，它等同未声明） */
const VALID_WIRE_PROTOCOLS: WireProtocol[] = ['chat', 'responses', 'anthropic', 'gemini'];

/**
 * 显式声明能确定的协议（模型级优先，其次源级）。
 *
 * 只返回**声明**得出的结论，不含 URL 推断——补全工具用这个判断
 * 「还有哪些模型没声明」，若把 URL 推断也算进来，它就永远无事可做。
 */
function declaredProtocolsOf(model: ModelEntry): WireProtocol[] {
  const sid = typeof model.sourceId === 'string' ? model.sourceId.trim() : '';
  const named = sid ? findSource(sid) : undefined;

  // 0) 源层的**模型级**声明（v2.6 权威）
  //
  // 必须在 wireProtocol 之前：同一个供应商内部协议并不统一（有的模型只会 chat、
  // 有的只会 responses），模型级声明比模型条目上的单值声明更精确——后者是写给
  // 某个 target 的、会随 target 漂移，前者跨 target 共享。
  //
  // 顺序必须与网关 resolveBackends 的优先级一致（模型级 > wireProtocol > 源级），
  // 否则会出现「写入层判直连、网关判转换」的分裂：用户看到切换成功，
  // 发消息才发现请求打到了错的端点。
  const fromSource = modelProtocolsOf(named, String(model.id ?? ''));
  if (fromSource) return fromSource;

  // 1) 模型级显式声明（'auto' 与缺省同义：等于没声明）
  const declared = typeof model.wireProtocol === 'string' ? model.wireProtocol : '';
  if (declared && declared !== 'auto' && VALID_WIRE_PROTOCOLS.includes(declared as WireProtocol)) {
    return [declared as WireProtocol];
  }

  // 2) 源级声明
  if (named) return effectiveProtocols(named);
  // 旧数据：没有 sourceId，按 url+key 推导匿名源，再取它的协议标记
  const derived = deriveSourceFromModel(model);
  if (!derived) return [];
  return effectiveProtocols(derived);
}

/**
 * 对外暴露「这个模型已声明了哪些协议」。
 *
 * 协议补全工具用它判断哪些模型还需要补——两边必须用同一套判定，
 * 否则会出现「补全工具认为已经补了、写入层仍判未知」这种自相矛盾。
 */
export function protocolsOfModel(model: ModelEntry): WireProtocol[] {
  return declaredProtocolsOf(model);
}

/**
 * 写入决策用的协议结论：声明优先，其次 URL 端点证据。
 *
 * 第 3 层（URL）只在这里用，不落盘。理由是：`/v1/chat/completions`
 * 这样的地址已经把协议写在明面上，用它判断「Codex 需要转换」比
 * 一律透传更准；但它不该被写成声明——那是推断，不是用户意图，
 * 将来用户改了地址就会变成错误结论。
 */
export function evidenceProtocolsOf(model: ModelEntry): {
  protocols: WireProtocol[];
  evidence: ProtocolEvidence;
  basis?: string;
} {
  const declared = declaredProtocolsOf(model);
  if (declared.length > 0) return { protocols: declared, evidence: 'declared' };

  const url = typeof model.url === 'string' ? model.url : '';
  const guess = inferProtocolFromUrl(url);
  if (guess) return { protocols: [guess.protocol], evidence: 'url', basis: guess.basis };

  return { protocols: [], evidence: 'unknown' };
}

/**
 * 规划整份源里每个模型的走向。
 *
 * @param targetProtocol 目标工具的原生协议
 * @param rules 规则表（判断「不一致时能不能转」）
 */
export function planRouting(
  profile: Profile,
  targetProtocol: WireProtocol,
  rules: TranslateRule[],
): RoutingPlan {
  const routes: ModelRoute[] = [];
  const warnings: string[] = [];

  for (const m of profile.models) {
    const id = String(m?.id ?? '').trim();
    if (!id) continue;

    const { protocols, evidence, basis } = evidenceProtocolsOf(m);

    // 协议未知 → needsGatewayFor 会返回 native（透传）。
    // 这是有意的兜底顺序：不转换的成本远低于「因为不知道而拒绝服务」。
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
        reason: evidence === 'url' && basis ? `直连透传（${basis}，协议一致）` : r.reason,
        sourceProtocols: protocols,
        directProtocol: targetProtocol,
        evidence,
      });
    } else if (r.kind === 'convert') {
      routes.push({
        modelId: id,
        mode: 'gateway',
        reason: evidence === 'url' && basis ? `${r.reason}（依据 ${basis}）` : r.reason,
        sourceProtocols: protocols,
        evidence,
      });
    } else {
      routes.push({ modelId: id, mode: 'blocked', reason: r.reason, sourceProtocols: protocols, evidence });
      warnings.push(`模型 ${id}：${r.reason}`);
    }
  }

  return {
    routes,
    needsRoutes: routes.some((r) => r.mode === 'gateway'),
    gatewayModelIds: routes.filter((r) => r.mode === 'gateway').map((r) => r.modelId),
    directModelIds: routes.filter((r) => r.mode === 'direct').map((r) => r.modelId),
    blockedModelIds: routes.filter((r) => r.mode === 'blocked').map((r) => r.modelId),
    warnings,
  };
}

/** 取某个模型的规划结果 */
export function routeOf(plan: RoutingPlan, modelId: string): ModelRoute | undefined {
  return plan.routes.find((r) => r.modelId === modelId);
}
