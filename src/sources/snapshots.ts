/**
 * 跨 target 读取「源快照」（每个 target 下的 profiles/*.json）。
 *
 * 为什么需要单独一个模块：源管理层要看到用户**全部**已配置的上游，
 * 而不只是当前生效的那个 target——用户在 Codex 里配过的源，
 * 在 WorkBuddy 的源列表里也该看得见，否则「源」就退化成了
 * 「当前工具的模型清单」。
 *
 * 读的是磁盘上的 profile 文件而不是某个 target 的当前配置：
 * 切换只影响生效的那一份，源清单必须覆盖全部。
 *
 * 之前这段逻辑在 store / sources-gui 各写了一份（形状还不一样），
 * 收口到这里，避免「一个地方改了、另一个地方没改」。
 */

import fs from 'node:fs';
import path from 'node:path';
import { targetsDataRoot } from '../paths.js';
import type { ModelEntry } from '../types.js';

export interface ProfileSnapshot {
  /** target 目录名，如 workbuddy / codex / claude */
  target: string;
  /** profile 名（文件名去掉 .json） */
  profile: string;
  models: ModelEntry[];
}

/** 读所有 target 下所有 profile 的模型条目（跳过损坏文件） */
export function collectAllSnapshots(): ProfileSnapshot[] {
  const out: ProfileSnapshot[] = [];
  const root = targetsDataRoot();
  let dirs: string[] = [];
  try {
    dirs = fs.readdirSync(root);
  } catch {
    return out;
  }
  for (const t of dirs) {
    const pdir = path.join(root, t, 'profiles');
    let files: string[] = [];
    try {
      files = fs.readdirSync(pdir).filter((f) => f.endsWith('.json'));
    } catch {
      continue;
    }
    for (const f of files) {
      try {
        const raw = JSON.parse(fs.readFileSync(path.join(pdir, f), 'utf8')) as { models?: ModelEntry[] };
        if (Array.isArray(raw.models)) out.push({ target: t, profile: f.replace(/\.json$/, ''), models: raw.models });
      } catch {
        /* 跳过损坏快照：一个坏文件不该让整个源列表打不开 */
      }
    }
  }
  return out;
}
