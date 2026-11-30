/**
 * 模型级协议声明的归一化与解析。
 *
 * 为什么单独一个文件：同一份「协议清单」有三个消费方——
 *   1. 组合成员校验（combo.ts）：写入前把用户输入收敛成合法数组
 *   2. 路由解析（gateway/routes.ts）：按优先级挑出该后端到底能说什么协议
 *   3. GUI / CLI（sources-gui.ts、sources-cli.ts）：展示与回显
 *
 * 三处若各自实现一遍去重/合法性判断，迟早出现「界面存了、网关不认」的分裂。
 * 归一化只在这里做一次。
 */

import type { Source, WireProtocol } from './types.js';

/** 全部协议（顺序即界面展示顺序） */
export const WIRE_PROTOCOLS: readonly WireProtocol[] = ['chat', 'responses', 'anthropic', 'gemini'] as const;

export function isWireProtocol(v: unknown): v is WireProtocol {
  return typeof v === 'string' && (WIRE_PROTOCOLS as readonly string[]).includes(v);
}

/**
 * 归一化一份协议清单：过滤非法值、去重、保留首次出现顺序。
 *
 * 返回 `undefined` 表示「没有有效声明」——调用方据此回落到下一层优先级。
 * 返回空数组会让 `decide()` 误判成「已标记且不支持任何协议」→ 全 blocked，
 * 所以这里必须用 undefined 表达「未声明」，不能返回 []。
 */
export function normalizeProtocols(input: unknown): WireProtocol[] | undefined {
  if (!Array.isArray(input)) return undefined;
  const out: WireProtocol[] = [];
  for (const v of input) {
    if (isWireProtocol(v) && !out.includes(v)) out.push(v);
  }
  return out.length ? out : undefined;
}

/** 该源里某个模型的协议声明（模型级优先，缺省回落 undefined） */
export function modelProtocolsOf(src: Source | undefined | null, model: string): WireProtocol[] | undefined {
  if (!src || !model) return undefined;
  const map = src.modelProtocols;
  if (!map || typeof map !== 'object') return undefined;
  return normalizeProtocols(map[model]);
}

/**
 * 写回模型级声明：传空数组 = 删除该模型的声明（回到源级兜底）。
 *
 * 就地修改传入的 Source 对象（调用方随后统一 writeSources）。
 */
export function setModelProtocols(src: Source, model: string, protocols: unknown): void {
  const list = normalizeProtocols(protocols);
  const map = { ...(src.modelProtocols ?? {}) };
  if (list) map[model] = list;
  else delete map[model];
  if (Object.keys(map).length) src.modelProtocols = map;
  else delete src.modelProtocols;
}

/** 展示用：把协议清单渲染成 "chat, responses" 或「自动」 */
export function describeProtocols(list: WireProtocol[] | undefined): string {
  return list && list.length ? list.join(', ') : '自动';
}
