/**
 * WorkBuddy 适配器。
 *
 * 配置：<root>/models.json —— 一个模型条目数组。
 * 这是 wb-switch 的原生目标，行为与旧版完全一致（整体替换 / 追加）。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ModelEntry } from '../types.js';
import type { ApplyResult, TargetAdapter, TargetInfo } from './types.js';
import { expandPath, writeFileAtomicSafe } from './types.js';
import { assertDirReady } from './ready.js';
import { modelsEqual } from '../config.js';

/** WorkBuddy 配置根目录（可用环境变量覆盖，兼容旧行为） */
export function workbuddyRoot(): string {
  const fromEnv =
    process.env.WB_CONFIG_DIR?.trim() ||
    process.env.WORKBUDDY_HOME?.trim() ||
    process.env.WORKBUDDY_CONFIG_DIR?.trim();
  if (fromEnv) return path.resolve(expandPath(fromEnv));
  return path.join(os.homedir(), '.workbuddy');
}

export class WorkBuddyTarget implements TargetAdapter {
  readonly id = 'workbuddy';
  readonly name = 'WorkBuddy';
  readonly format = 'json-array' as const;
  readonly protocol = 'chat' as const;
  /** 数组格式：所有条目并存，切换 = 整体替换，追加 = 尾部增量 */
  readonly selection = 'multi' as const;
  /** 普通源直连上游，不经网关转发；组合条目自带网关地址 */
  readonly routesViaGateway = false;

  constructor(private overrideRoot?: string) {}

  /** 配置根目录（GUI/CLI 的 --config-dir 可覆盖） */
  root(): string {
    return this.overrideRoot ? path.resolve(this.overrideRoot) : workbuddyRoot();
  }

  configPath(): string {
    return path.join(this.root(), 'models.json');
  }

  installed(): boolean {
    const root = this.root();
    if (!fs.existsSync(root)) return false;
    // 有 models.json 就算装过；否则有其它 WorkBuddy 特征目录也算
    if (fs.existsSync(this.configPath())) return true;
    return fs.existsSync(path.join(root, 'config'));
  }

  /** 就绪校验：WorkBuddy 配置根存在且可写，文案只提 WorkBuddy */
  assertReady(): void {
    assertDirReady(
      this.root(),
      'WorkBuddy',
      '请确认路径正确；Windows 默认路径为 C:\\Users\\<用户名>\\.workbuddy。',
    );
  }

  readModels(): ModelEntry[] | null {
    const file = this.configPath();
    if (!fs.existsSync(file)) return null;
    try {
      const text = fs.readFileSync(file, 'utf8').trim();
      if (!text) return [];
      const data = JSON.parse(text) as unknown;
      if (Array.isArray(data)) return data as ModelEntry[];
      // 少数版本可能包一层 { models: [...] }
      if (data && typeof data === 'object' && Array.isArray((data as { models?: unknown }).models)) {
        return (data as { models: ModelEntry[] }).models;
      }
      return [];
    } catch {
      return null;
    }
  }

  /**
   * 同步判定（multi 语义）：当前 models.json 与该源的内容逐条一致。
   * 未知字段也参与比较——WB 的配置文件是保真快照，任何字段差异都算不同步。
   */
  isInSync(profileModels: ModelEntry[], current: ModelEntry[] | null): boolean {
    if (current === null) return false;
    return modelsEqual(profileModels, current);
  }

  writeModels(models: ModelEntry[], options: { merge?: boolean } = {}): ApplyResult {
    const file = this.configPath();
    let out = models;
    const notes: string[] = [];

    if (options.merge) {
      const current = this.readModels() ?? [];
      const byId = new Map(current.map((m) => [m.id, m]));
      let added = 0;
      for (const m of models) {
        if (!byId.has(m.id)) {
          byId.set(m.id, m);
          added++;
        }
      }
      out = [...byId.values()];
      notes.push(`追加 ${added} 个模型（共 ${out.length} 个）`);
    }

    writeFileAtomicSafe(file, JSON.stringify(out, null, 2) + '\n');
    return { file, modelCount: out.length, notes };
  }

  describe(): TargetInfo {
    return {
      id: this.id,
      name: this.name,
      configPath: this.configPath(),
      format: this.format,
      protocol: this.protocol,
      installed: this.installed(),
      hint: 'WorkBuddy 桌面/CLI，models.json 为模型条目数组',
    };
  }
}
