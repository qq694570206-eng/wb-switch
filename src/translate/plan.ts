/**
 * 转换路径规划（multi-hop）。
 *
 * 问题：客户端说 A 协议，上游只会说 C 协议，而注册表里只有 A→B 和 B→C。
 * 现状：这种情况直接判 blocked（因为代码里没有「串联」的概念）。
 * 本模块：用 BFS 在注册表里找一条 A→…→C 的路径。
 *
 * 为什么值得做：
 *   `responses → anthropic` 是真实需求（Codex 流量打到 Claude 源）。
 *   它不需要新写一个转换器，只需要把已有的
 *   `responses→chat` 和 `chat→anthropic` 串起来。
 *   之前我把它列为「未实现」，是因为架构里没有串联的落点 —— 现在有了。
 *
 * 边界：本模块只算「怎么转」，不关心「能不能用」（那是规则表的职责）。
 * 规则表负责允许/禁止，这里负责在允许的边里找路。
 */

import type { WireProtocol } from '../sources/types.js';
import { hasTranslator } from './registry.js';

/** 一条转换路径 */
export interface ConversionPath {
  /** 起点协议 */
  from: WireProtocol;
  /** 终点协议 */
  to: WireProtocol;
  /** 中间经过的协议序列，含首尾；单跳时长度为 2 */
  hops: WireProtocol[];
  /** 跳数（1 = 单跳直转） */
  length: number;
}

/**
 * 找最短转换路径。
 *
 * @param from 客户端协议
 * @param to   上游协议
 * @param allowed 判断某条边是否被规则允许；省略则只看转换器是否存在
 *
 * 返回 null 表示无路可走（应判 blocked）。
 *
 * 为什么用 BFS：跳数越少越可靠（每次转换都有信息损失）。
 * 协议只有 4 种，BFS 的成本可以忽略。
 */
export function planPath(
  from: WireProtocol,
  to: WireProtocol,
  allowed: (a: WireProtocol, b: WireProtocol) => boolean = hasTranslator,
): ConversionPath | null {
  if (from === to) return { from, to, hops: [from], length: 0 };

  const ALL: WireProtocol[] = ['chat', 'responses', 'anthropic', 'gemini'];
  // BFS：队列里存路径
  const queue: WireProtocol[][] = [[from]];
  const visited = new Set<WireProtocol>([from]);

  while (queue.length) {
    const path = queue.shift()!;
    const last = path[path.length - 1]!;

    for (const next of ALL) {
      if (next === last) continue;
      if (visited.has(next) && next !== to) continue;
      // 边必须「既有转换器又被允许」
      if (!hasTranslator(last, next)) continue;
      if (!allowed(last, next)) continue;

      const nextPath = [...path, next];
      if (next === to) {
        return { from, to, hops: nextPath, length: nextPath.length - 1 };
      }
      if (!visited.has(next)) {
        visited.add(next);
        queue.push(nextPath);
      }
    }
  }
  return null;
}

/** 把所有可能路径列出来（诊断用：为什么这条不通） */
export function listPaths(
  from: WireProtocol,
  to: WireProtocol,
  allowed: (a: WireProtocol, b: WireProtocol) => boolean = hasTranslator,
): ConversionPath[] {
  if (from === to) return [{ from, to, hops: [from], length: 0 }];
  const ALL: WireProtocol[] = ['chat', 'responses', 'anthropic', 'gemini'];
  const out: ConversionPath[] = [];

  // DFS 全枚举（只有 4 个协议，不会爆）
  const walk = (path: WireProtocol[]): void => {
    const last = path[path.length - 1]!;
    if (last === to) {
      out.push({ from, to, hops: path, length: path.length - 1 });
      return;
    }
    if (path.length > 4) return; // 防环
    for (const next of ALL) {
      if (path.includes(next)) continue;
      if (!hasTranslator(last, next)) continue;
      if (!allowed(last, next)) continue;
      walk([...path, next]);
    }
  };
  walk([from]);
  return out.sort((a, b) => a.length - b.length);
}

/** 路径的可读描述：`responses → chat → anthropic` */
export function describePath(p: ConversionPath): string {
  return p.hops.join(' → ');
}
