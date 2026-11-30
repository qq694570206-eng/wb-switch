/**
 * 选源（source selection）——「客户端需要协议 P，哪些源能用？」
 *
 * 这是**唯一**把「客户端协议需求」与「源协议能力」对上的地方。
 * 模型组层（combo/routes/sequence）完全不感知协议，它只看到「用这个源」。
 *
 * 判定语义（三种，别混淆）：
 *   - native    目标源本身支持该协议 → 直连，零转换
 *   - convertible  源不支持，但转换层有 A→B 规则且启用 → 可转换后使用
 *   - blocked   源不支持且无可用规则 → 该源不可用（等同「后端失败」，走既有 fallback）
 *
 * 未知（源没有任何协议标记）按 native 处理 —— 这是**旧数据零行为变更**的关键：
 * 老数据没有任何标记，若判成 blocked，所有人的源都会突然不可用。
 */

import { listAllSources, effectiveProtocols, findSource, type ResolvedSource } from './store.js';
import { readRules, canTranslate } from '../translate/rules.js';
import { planPath } from '../translate/plan.js';
import type { Source } from './types.js';
import type { WireProtocol } from './types.js';

/** 一个源对某客户端协议的可用性判定 */
export interface SourceVerdict {
  source: ResolvedSource;
  /** 客户端需要的协议 */
  need: WireProtocol;
  /** 判定结果 */
  mode: 'native' | 'convertible' | 'blocked';
  /**
   * 实际会打给上游的协议。
   * native → 等于 need；convertible → 转换后的目标协议；blocked → null
   */
  upstreamProtocol: WireProtocol | null;
  /** 源支持的全部协议（可能为空 = 未知） */
  supported: WireProtocol[];
  /** 判定理由（给界面/日志） */
  reason: string;
}

/**
 * 判定单个源是否可用于某协议。
 *
 * @param need 客户端需要的协议
 * @param opts.strict  true = 不允许转换（只看原生）；false = 允许查规则表
 */
export function judgeSource(
  source: ResolvedSource,
  need: WireProtocol,
  opts: { strict?: boolean } = {},
): SourceVerdict {
  const supported = effectiveProtocols(source);

  // 未知（没有任何标记）→ 按 native 放行。
  // 这是旧数据兼容的命门：不这么判，升级后所有老源都会「不可用」。
  if (supported.length === 0) {
    return {
      source,
      need,
      mode: 'native',
      upstreamProtocol: need,
      supported,
      reason: '源未标记协议（旧数据），按需直试',
    };
  }

  if (supported.includes(need)) {
    return {
      source,
      need,
      mode: 'native',
      upstreamProtocol: need,
      supported,
      reason: `源原生支持 ${need}`,
    };
  }

  if (opts.strict) {
    return {
      source,
      need,
      mode: 'blocked',
      upstreamProtocol: null,
      supported,
      reason: `源不支持 ${need}（严格模式不允许转换）`,
    };
  }

  // 尝试找转换路径：**支持多跳**（responses→chat→anthropic）
  // 规划层负责串联；每条**边**是否允许由单跳规则决定
  // （多跳本身不需要单独一条 responses→anthropic 规则 ——
  //  两条边都允许就足够了，这正是规划的语义）。
  const rules = readRules();
  const allowed = (a: WireProtocol, b: WireProtocol) => canTranslate(rules, a, b, source.id);
  for (const candidate of preferOrder(supported)) {
    const path = planPath(need, candidate, allowed);
    if (path) {
      return {
        source,
        need,
        mode: 'convertible',
        upstreamProtocol: candidate,
        supported,
        reason:
          path.length === 1
            ? `${need} → ${candidate}（网关内置转换）`
            : `${path.hops.join(' → ')}（${path.length} 跳转换）`,
      };
    }
  }

  return {
    source,
    need,
    mode: 'blocked',
    upstreamProtocol: null,
    supported,
    reason: `源不支持 ${need}，网关也没有 ${need}→* 的内置转换`,
  };
}

/**
 * 候选协议排序：chat 优先（最通用），其余按 supported 原序。
 * 目的是让转换尽量落到「兼容性最好」的协议上。
 */
function preferOrder(supported: WireProtocol[]): WireProtocol[] {
  const out: WireProtocol[] = [];
  if (supported.includes('chat')) out.push('chat');
  for (const p of supported) {
    if (p !== 'chat' && !out.includes(p)) out.push(p);
  }
  return out;
}

/** 判定全部源 */
export function judgeAll(need: WireProtocol, opts: { strict?: boolean } = {}): SourceVerdict[] {
  return listAllSources().map((s) => judgeSource(s, need, opts));
}

/** 只取可用的源（native + convertible），按 mode 分组 */
export function selectUsable(
  need: WireProtocol,
  opts: { strict?: boolean } = {},
): { native: SourceVerdict[]; convertible: SourceVerdict[]; blocked: SourceVerdict[] } {
  const all = judgeAll(need, opts);
  return {
    native: all.filter((v) => v.mode === 'native'),
    convertible: all.filter((v) => v.mode === 'convertible'),
    blocked: all.filter((v) => v.mode === 'blocked'),
  };
}

/**
 * 给某个源 + 协议，解析出「实际怎么打」。
 *
 * 供网关转发路径使用：拿到 (upstreamProtocol, chatUrl, apiKey) 就够转发。
 * 返回 blocked 时调用方应把该后端当失败处理（走既有 fallback，不新增调度逻辑）。
 */
export function resolveRoute(
  sourceId: string,
  need: WireProtocol,
  opts: { strict?: boolean } = {},
): (SourceVerdict & { chatUrl: string; apiKey: string }) | null {
  const s = findSource(sourceId);
  if (!s) return null;
  const v = judgeSource(s, need, opts);
  return { ...v, chatUrl: s.chatUrl, apiKey: s.apiKey };
}

/**
 * 某协议下「有原生支持的源数量」——用于界面提示与冒烟测试。
 * 返回 0 表示该协议目前只能靠转换，或完全不可用。
 */
export function nativeCount(need: WireProtocol): number {
  return judgeAll(need).filter((v) => v.mode === 'native').length;
}

/** 列出某源对一组协议的支持矩阵（界面表格用） */
export function supportMatrix(): {
  source: Source;
  protocols: Record<WireProtocol, 'native' | 'convertible' | 'blocked'>;
}[] {
  const needs: WireProtocol[] = ['chat', 'responses', 'anthropic', 'gemini'];
  return listAllSources().map((s) => {
    const row = {} as Record<WireProtocol, 'native' | 'convertible' | 'blocked'>;
    for (const n of needs) row[n] = judgeSource(s, n).mode;
    return { source: s, protocols: row };
  });
}
