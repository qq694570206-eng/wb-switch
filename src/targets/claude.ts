/**
 * Claude Code 适配器。
 *
 * 配置位置：$CLAUDE_CONFIG_DIR 或 ~/.claude/settings.json 的 env 段：
 *   {
 *     "env": {
 *       "ANTHROPIC_BASE_URL": "http://127.0.0.1:7533/anthropic",
 *       "ANTHROPIC_AUTH_TOKEN": "wb-switch-local",
 *       "ANTHROPIC_MODEL": "<当前选中的模型名>"
 *     }
 *   }
 *
 * 协议：anthropic（/v1/messages）。所以网关必须能说 anthropic ——
 * 这正是「转换层」存在的理由：上游只支持 chat 时，由 chat→anthropic 转换器接手。
 *
 * 选择语义：single（settings.json 一次只能指定一个 ANTHROPIC_MODEL），
 * 与 Codex 同语义。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ModelEntry } from '../types.js';
import type { ApplyResult, TargetAdapter, TargetInfo } from './types.js';
import { writeFileAtomic } from '../fsutil.js';
import { expandHome } from '../paths.js';
import { assertDirReady } from './ready.js';
import { gatewayBaseV1 } from '../gateway/link.js';

/** Claude 配置根（$CLAUDE_CONFIG_DIR 优先） */
export function claudeHome(): string {
  const fromEnv = process.env.CLAUDE_CONFIG_DIR?.trim();
  if (fromEnv) return path.resolve(expandHome(fromEnv));
  return path.join(os.homedir(), '.claude');
}

/** 网关的 anthropic 兼容入口（与 /v1 并列） */
const ANTHROPIC_BASE = '/anthropic';

export class ClaudeTarget implements TargetAdapter {
  readonly id = 'claude';
  readonly name = 'Claude Code';
  /** settings.json 是对象（不是数组）：env 段里放 base_url/token/model */
  readonly format = 'json-object' as const;
  readonly protocol = 'anthropic' as const;
  /** settings.json 只能指定一个 ANTHROPIC_MODEL */
  readonly selection = 'single' as const;
  /** 模型全指向本地网关：由网关裁决原生 anthropic 还是 chat→anthropic 转换 */
  readonly routesViaGateway = true;
  /** 配置是 settings.json，备份归档同样是 .json */
  readonly backupExt = '.json';

  constructor(
    private gatewayBase = gatewayBaseV1(),
    private overrideHome?: string,
  ) {}

  private home(): string {
    return this.overrideHome ? path.resolve(this.overrideHome) : claudeHome();
  }

  configPath(): string {
    return path.join(this.home(), 'settings.json');
  }

  installed(): boolean {
    return fs.existsSync(this.home());
  }

  /** 就绪校验：Claude 配置目录存在且可写 */
  assertReady(): void {
    assertDirReady(
      this.home(),
      'Claude Code',
      '请确认 Claude Code 已安装并至少运行过一次，或检查 CLAUDE_CONFIG_DIR 环境变量。',
    );
  }

  /**
   * 读当前生效模型。
   *
   * Claude 只有一个 ANTHROPIC_MODEL —— 与 Codex 的「单模型选中」语义一致，
   * 返回 1 条即可让 isInSync 正确判定。
   */
  readModels(): ModelEntry[] | null {
    const file = this.configPath();
    if (!fs.existsSync(file)) return null;
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    } catch {
      return null;
    }
    const env = (data.env ?? {}) as Record<string, unknown>;
    const model = typeof env.ANTHROPIC_MODEL === 'string' ? env.ANTHROPIC_MODEL.trim() : '';
    if (!model) return null;
    const baseUrl = typeof env.ANTHROPIC_BASE_URL === 'string' ? env.ANTHROPIC_BASE_URL : '';
    return [{ id: model, name: model, vendor: 'Custom', url: baseUrl, apiKey: '' }];
  }

  /** 同步判定（single）：config 里选中的那个模型是否属于该源 */
  isInSync(profileModels: ModelEntry[], current: ModelEntry[] | null): boolean {
    if (!current || current.length === 0) return false;
    const selected = String(current[0]?.id ?? '').trim();
    if (!selected) return false;
    return profileModels.some((m) => String(m?.id ?? '').trim() === selected);
  }

  /**
   * 写入 Claude 配置。
   *
   * 只改 env 里的 3 个键，其余字段（permissions/hooks 等用户配置）原样保留 ——
   * settings.json 是用户手写的文件，覆盖式写入会毁掉他的全部设置。
   */
  writeModels(models: ModelEntry[], _options: { merge?: boolean } = {}): ApplyResult {
    if (!models.length) throw new Error('没有可写入的模型。');
    const file = this.configPath();
    const notes: string[] = [];

    let data: Record<string, unknown> = {};
    if (fs.existsSync(file)) {
      try {
        data = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
      } catch {
        notes.push('原 settings.json 不是合法 JSON，已重建（旧内容有备份风险）');
        data = {};
      }
    }

    const env = (data.env && typeof data.env === 'object' ? { ...(data.env as Record<string, unknown>) } : {}) as Record<string, unknown>;
    env.ANTHROPIC_BASE_URL = `${this.anthropicBase()}`;
    env.ANTHROPIC_AUTH_TOKEN = 'wb-switch-local';
    env.ANTHROPIC_MODEL = String(models[0]!.id);
    data.env = env;

    writeFileAtomic(file, `${JSON.stringify(data, null, 2)}\n`);
    notes.push(`默认模型 ${models[0]!.id}`);
    notes.push(`端口 ${env.ANTHROPIC_BASE_URL}`);

    return { file, modelCount: models.length, notes };
  }

  /** 网关的 anthropic 入口 */
  private anthropicBase(): string {
    return `${this.gatewayBase.replace(/\/v1$/, '')}${ANTHROPIC_BASE}`;
  }

  describe(): TargetInfo {
    const home = this.home();
    return {
      id: this.id,
      name: this.name,
      configPath: this.configPath(),
      format: this.format,
      protocol: this.protocol,
      installed: fs.existsSync(home),
      hint: 'Claude Code 的 settings.json env 段',
    };
  }
}
