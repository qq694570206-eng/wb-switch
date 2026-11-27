/**
 * WorkBuddy 适配器。
 *
 * 配置：<root>/models.json —— 一个模型条目数组。
 * 这是 wb-switch 的原生目标，行为与旧版完全一致（整体替换 / 追加）。
 */

import fs from 'node:fs';
import path from 'node:path';
import type { ModelEntry } from '../types.js';
import type { ApplyResult, TargetAdapter, TargetInfo, ModelRoutingDirective } from './types.js';
import { assertDirReady } from './ready.js';
import { modelsEqual } from '../config.js';
import { writeFileAtomic } from '../fsutil.js';
import { resolveConfigRoot } from '../paths.js';
import { DEFAULT_GATEWAY_PORT, readRoutes } from '../gateway/routes.js';
import { gatewayChatUrl, VENDOR_GATEWAY, GATEWAY_API_KEY } from '../gateway/link.js';
import { materializeProfile } from '../sources/bind.js';
import { planRouting } from './routing.js';
import { projectEndpoint } from '../gateway/endpoint.js';
import { readRules } from '../translate/rules.js';

/**
 * WorkBuddy 配置根目录。
 *
 * 直接复用 paths.resolveConfigRoot：两者环境变量优先级（WB_CONFIG_DIR >
 * WORKBUDDY_HOME > WORKBUDDY_CONFIG_DIR > ~/.workbuddy）逐字相同，
 * 历史上这里是第二份同义实现，容易一处改了另一处没改。
 */
export function workbuddyRoot(): string {
  return resolveConfigRoot();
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
  /** 配置是 models.json，备份归档同样是 .json */
  readonly backupExt = '.json';

  constructor(private overrideRoot?: string) {}

  /** 配置根目录（GUI/CLI 的 --config-dir 可覆盖） */
  root(): string {
    return this.overrideRoot ? path.resolve(this.overrideRoot) : workbuddyRoot();
  }

  configPath(): string {
    return path.join(this.root(), 'models.json');
  }

  /**
   * 网关端口：从共享路由表读，读不到回落默认值。
   *
   * 不在此硬编码端口——改端口时只有 routes.json 一处来源。
   * 与 targets/index.ts 的 gatewayBaseFromRoutes 同源同策略。
   */
  private gatewayPort(): number {
    try {
      return readRoutes(this.root()).port;
    } catch {
      return DEFAULT_GATEWAY_PORT;
    }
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
   * 同步判定（multi 语义）：当前 models.json 与该源**应有的写入结果**逐条一致。
   *
   * 注意「应有」不等于「源快照原样」：走网关的模型写入时 url/apiKey/vendor
   * 会被换成网关别名（见 writeModels），直连的模型端点会按目标协议投影
   * （见 apply.buildRoutingDirective）。若这里直接拿源快照全量比对，
   * 任何一次带网关走向的写入都会让界面永久停在「待同步」——写入成功、
   * 判定却说没同步，是比不写入更难排查的故障。
   *
   * 所以判定必须「先投影再比对」：投影规则与写入路径共用
   * planRouting / materializeProfile / projectEndpoint，不另写一套。
   *
   * 未知字段也参与比较——WB 的配置文件是保真快照，任何字段差异都算不同步。
   */
  isInSync(profileModels: ModelEntry[], current: ModelEntry[] | null): boolean {
    if (current === null) return false;
    return modelsEqual(this.projected(profileModels), current);
  }

  /**
   * 把源快照投影成「写入 models.json 后的样子」。
   *
   * 步骤与 applyProfileToTarget + writeModels 完全对应：
   *   1) 物化（sourceId → 真实 url/apiKey，并剥掉 sourceId）
   *   2) 规划（逐源判定协议是否匹配 → 直连还是走网关）
   *   3) 施加：走网关的换成网关别名；直连的端点按目标协议投影
   */
  private projected(models: ModelEntry[]): ModelEntry[] {
    const mat = materializeProfile({ name: '', models }).profile.models;
    const plan = planRouting({ name: '', models }, this.protocol, readRules().rules);
    const viaGateway = new Set(plan.gatewayModelIds);
    const gwUrl = gatewayChatUrl(this.gatewayPort());

    return mat.map((m) => {
      const id = String(m.id ?? '');
      if (viaGateway.has(id)) {
        return { ...m, url: gwUrl, apiKey: GATEWAY_API_KEY, vendor: VENDOR_GATEWAY };
      }
      const url = typeof m.url === 'string' ? m.url : '';
      return url ? { ...m, url: projectEndpoint(url, this.protocol) } : m;
    });
  }

  /**
   * 写入 WorkBuddy 的 models.json。
   *
   * options.routing 给出**逐模型的走向**：
   *   - 直连（协议匹配）→ 条目保持源的原生 url/apiKey，原样写（WorkBuddy 自己拼端点，
   *     它也支持用 useCustomProtocol 走非 chat 协议）
   *   - 走网关（需转换）→ 条目改为指向本地网关的别名（替 url/apiKey/vendor）
   *
   * 改造前这里完全不看 routing：一律原样写。后果是「需要转换」的模型被直连
   * 写进 WorkBuddy，请求直接打到只支持 responses/anthropic 的上游 —— 必然失败。
   * 现在按规划分流，与 Codex/Claude 的语义一致。
   */
  writeModels(
    models: ModelEntry[],
    options: { merge?: boolean; routing?: ModelRoutingDirective } = {},
  ): ApplyResult {
    const file = this.configPath();
    const routing = options.routing;
    const notes: string[] = [];

    /**
     * 施加走向：
     *   走网关 → 替换成网关别名条目的地址
     *   直连   → 端点按目标协议投影（WorkBuddy 是 chat，通常为 no-op；
     *            但如果源里存的是 /responses 这类端点，直连写进去必然 404）
     *
     * 只改 url/apiKey/vendor 三个字段（其余能力标记保留）：
     * 模型名（id）必须不变，否则源快照与 writeModels 结果对不上，
     * isInSync 会永远为假、界面永远显示「待同步」。
     */
    const applyRouting = (m: ModelEntry): ModelEntry => {
      if (!routing) return m;
      const id = String(m.id ?? '');
      if (routing.gatewayModelIds.includes(id)) {
        return { ...m, url: gatewayChatUrl(this.gatewayPort()), apiKey: GATEWAY_API_KEY, vendor: VENDOR_GATEWAY };
      }
      const url = typeof m.url === 'string' ? m.url : '';
      return url ? { ...m, url: projectEndpoint(url, this.protocol) } : m;
    };

    let out = models.map(applyRouting);
    const routed = routing ? models.filter((m) => routing.gatewayModelIds.includes(String(m.id ?? ''))).length : 0;
    if (routed > 0) {
      notes.push(`${routed} 个模型经网关（需协议转换）`);
    }
    if (routing && routing.directModelIds.length) {
      notes.push(`${routing.directModelIds.length} 个模型直连上游（协议匹配，不经网关）`);
    }

    if (options.merge) {
      const current = this.readModels() ?? [];
      const byId = new Map(current.map((m) => [m.id, m]));
      let added = 0;
      for (const m of out) {
        if (!byId.has(m.id)) {
          byId.set(m.id, m);
          added++;
        }
      }
      out = [...byId.values()];
      notes.push(`追加 ${added} 个模型（共 ${out.length} 个）`);
    }

    writeFileAtomic(file, JSON.stringify(out, null, 2) + '\n');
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
