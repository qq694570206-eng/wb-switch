/**
 * GUI 共享小工具（从 service.ts 拆出，阶段⑧）。
 *
 * 存在的理由：service.ts 拆出 image-gui / sources-gui 后，子模块需要
 * getRoot / maskKeyGui。如果它们继续从 service.ts 导入，而 service.ts
 * 又 re-export 子模块，就形成**循环依赖** —— ESM 能靠提升勉强跑通，
 * 但初始化顺序一旦变化就会拿到 undefined，属于定时炸弹。
 *
 * 把这两个「叶子级」函数提到独立模块后，依赖方向变成单向：
 *     image-gui ─┐
 *   sources-gui ─┼→ shared.ts（无反向依赖）
 *      service ──┘
 */

import { resolveConfigRoot } from '../paths.js';

/** 当前配置根目录（界面所有读写都以此为基准） */
export function getRoot(): string {
  return resolveConfigRoot();
}

/**
 * API Key 脱敏（界面展示用）。
 *
 * 规则：短 Key 少露、长 Key 留头尾。与 CLI 的 maskKey 保持一致的观感，
 * 但这里是渲染进程可见的版本，绝不能返回明文。
 */
export function maskKeyGui(key: string): string {
  if (!key) return '';
  if (key.length <= 8) return `${key.slice(0, 2)}${'*'.repeat(Math.max(key.length - 2, 1))}`;
  if (key.length < 12) return `${key.slice(0, 3)}${'*'.repeat(key.length - 5)}${key.slice(-2)}`;
  return `${key.slice(0, 6)}…${key.slice(-4)}`;
}
