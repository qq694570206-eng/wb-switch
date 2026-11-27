/**
 * Codex (OpenAI Codex CLI) 适配器。
 *
 * 配置：~/.codex/config.toml（或 $CODEX_HOME/config.toml）
 *   model = "<默认模型>"
 *   model_provider = "wb-switch"
 *   [model_providers.wb-switch]
 *   name = "wb-switch"
 *   base_url = "http://127.0.0.1:7533/v1"
 *   wire_api = "responses"          ← Codex 只支持 responses 协议
 *
 * 关键约束与对策：
 *  1. Codex 只认 responses 协议，而用户的上游多是 chat/completions
 *     → 一律指向本地网关，由网关把 responses 翻译成 chat（见 gateway/server）
 *  2. config.toml 只有单个 `model`，但要支持多模型切换
 *     → 为每个模型额外生成 profile 文件 ~/.codex/<alias>.config.toml，
 *       用 `codex --profile <alias>` 选择
 *  3. 用户的 config.toml 里有 mcp_servers / notify 等大量配置
 *     → 只定点改 model / model_provider 与 providers 表，其余原样保留
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ModelEntry } from '../types.js';
import type { ApplyResult, TargetAdapter, TargetInfo, ModelRoutingDirective } from './types.js';
import { writeFileAtomic } from '../fsutil.js';
import { expandHome } from '../paths.js';
import { assertDirReady } from './ready.js';
import { gatewayBaseV1 } from '../gateway/link.js';
import { readTopLevel, setTopLevel, setTable } from '../toml.js';

/**
 * 直连模型的 provider id。
 *
 * 用模型 id 派生稳定 id（不用序号）：同一模型多次写入得到同一个 provider，
 * 避免 config.toml 里堆出一串 model_providers.direct-1/2/3 的垃圾。
 */
function directProviderId(modelId: string): string {
  const safe = modelId
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return `${CODEX_DIRECT_PREFIX}${safe || 'model'}`;
}

/**
 * 去掉 chat 端点后缀，得到 Codex 需要的 base_url。
 *
 * Codex 自己拼 /responses，所以 base_url 必须是「到端点之前为止」。
 * 源里存的是完整 chat url（…/v1/chat/completions），这里只剥端点。
 */
function stripChatSuffix(url: string): string {
  return url
    .replace(/\/+$/, '')
    .replace(/\/chat\/completions$/, '')
    .replace(/\/completions$/, '')
    .replace(/\/responses$/, '');
}

/** Codex 配置根（$CODEX_HOME 优先） */
export function codexHome(): string {
  const fromEnv = process.env.CODEX_HOME?.trim();
  if (fromEnv) return path.resolve(expandHome(fromEnv));
  return path.join(os.homedir(), '.codex');
}

/** 网关 provider 在 Codex 里的 id */
export const CODEX_PROVIDER_ID = 'wb-switch';

/** 直连 provider 的 id 前缀（与网关 provider 区分，便于诊断与清理） */
export const CODEX_DIRECT_PREFIX = 'wb-direct-';

export class CodexTarget implements TargetAdapter {
  readonly id = 'codex';
  readonly name = 'Codex';
  readonly format = 'toml' as const;
  readonly protocol = 'responses' as const;
  /** config.toml 只有顶层单个 model：同一时刻只生效一个 */
  readonly selection = 'single' as const;
  /** 所有模型都指向本地网关（wire_api=responses，由网关转 chat） */
  readonly routesViaGateway = true;
  /** 配置是 config.toml，备份归档同样是 .toml */
  readonly backupExt = '.toml';

  /**
   * 网关地址（由 registry 从 routes.json 的端口注入）。
   * 默认值也走 link.ts，不在此处硬编码端口——改端口时只有路由表一处来源。
   */
  constructor(
    private gatewayBase = gatewayBaseV1(),
    private overrideHome?: string,
  ) {}

  home(): string {
    return this.overrideHome ? path.resolve(this.overrideHome) : codexHome();
  }

  configPath(): string {
    return path.join(this.home(), 'config.toml');
  }

  installed(): boolean {
    return fs.existsSync(this.home());
  }

  /** 就绪校验：Codex home 存在且可写，文案只提 Codex（不再串台 WorkBuddy） */
  assertReady(): void {
    assertDirReady(
      this.home(),
      'Codex',
      '请确认 Codex 已安装并至少运行过一次，或检查 CODEX_HOME 环境变量。',
    );
  }

  /** Codex 的模型是在 provider 后面，读回来只有「当前选中的那一个」 */
  readModels(): ModelEntry[] | null {
    const file = this.configPath();
    if (!fs.existsSync(file)) return null;
    const text = fs.readFileSync(file, 'utf8');
    const top = readTopLevel(text);
    const model = typeof top.model === 'string' ? top.model : '';
    if (!model) return [];
    // provider 定义了 base_url / env_key，模型条目从这里还原
    const providers = text.match(/^\[model_providers\.([^\]]+)\]/gm) ?? [];
    const providerId = typeof top.model_provider === 'string' ? top.model_provider : '';
    const idx = providers.findIndex((p) => p.includes(`.${providerId}]`));
    const baseUrl = idx >= 0 ? extractProviderValue(text, providerId, 'base_url') : '';
    return [
      {
        id: model,
        name: model,
        vendor: 'Custom',
        url: baseUrl ? `${String(baseUrl).replace(/\/+$/, '')}/chat/completions` : '',
        apiKey: '',
        supportsToolCall: true,
      },
    ];
  }

  /**
   * 同步判定（single 语义）：顶层 model（即 current[0]）是否属于该源。
   *
   * Codex 的 config.toml 只记录当前选中的一个模型，readModels 永远只回 1 条，
   * 与一份含 8 个模型的源做全量比对必然不等——若不按这个语义判定，
   * 界面会永远显示「待确认」。
   */
  isInSync(profileModels: ModelEntry[], current: ModelEntry[] | null): boolean {
    if (!current || current.length === 0) return false;
    const selected = String(current[0]?.id ?? '').trim();
    if (!selected) return false;
    return profileModels.some((m) => String(m?.id ?? '').trim() === selected);
  }

  /**
   * 写入 Codex 配置。
   *  - 第一个模型作为 config.toml 的默认 model
   *  - 每个模型都生成 profile 文件，便于 `codex --profile <alias>` 切换
   */
  writeModels(models: ModelEntry[], options: { merge?: boolean; routing?: ModelRoutingDirective } = {}): ApplyResult {
    models = dedupeModels(models);
    if (!models.length) throw new Error('没有可写入的模型。');
    const file = this.configPath();
    const notes: string[] = [];
    const routing = options.routing;

    const isDirect = (id: string): boolean =>
      routing ? routing.directModelIds.includes(id) : false;

    let text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';

    // 1) provider 指向本地网关（responses 协议）
    text = setTable(text, `model_providers.${CODEX_PROVIDER_ID}`, {
      name: 'wb-switch gateway',
      base_url: this.gatewayBase,
      wire_api: 'responses',
      // 网关本身不校验鉴权；内联一个占位 token 免去用户配环境变量
      experimental_bearer_token: 'wb-switch-local',
    });

    // 1.5) 直连模型：为每个直连模型建一个指向**上游**的 provider。
    //
    // 判据是「协议是否匹配」（由调用方的 routing 传入），不是「Codex 一律走网关」。
    // Codex 说 responses，源原生支持 responses 时没有任何转换需求，
    // 再绕网关纯属多一跳有损转换。
    //
    // 每个直连模型单独一个 provider（而非共用一个）：
    // 不同模型可能来自不同供应商，base_url/apiKey 各不相同。
    const directProviders = new Map<string, string>(); // modelId → providerId
    if (routing) {
      for (const id of routing.directModelIds) {
        const ep = routing.directEndpointOf(id);
        if (!ep || !ep.url) continue;
        const providerId = directProviderId(id);
        const base = stripChatSuffix(ep.url);
        text = setTable(text, `model_providers.${providerId}`, {
          name: `wb-switch direct: ${id}`,
          base_url: base,
          wire_api: 'responses',
          ...(ep.apiKey ? { experimental_bearer_token: ep.apiKey } : {}),
        });
        directProviders.set(id, providerId);
      }
    }

    // 2) 默认模型 = 第一个
    const primary = models[0]!;
    text = setTopLevel(text, 'model', primary.id);
    text = setTopLevel(text, 'model_provider', directProviders.get(primary.id) ?? CODEX_PROVIDER_ID);

    // 2.5) 模型目录：Codex 桌面端的模型选择器读的是 model_catalog_json，
    //      不维护这份文件就只会显示别的工具（如 cc-switch）留下的旧列表
    const catalog = this.writeCatalog(models);
    text = setTopLevel(text, 'model_catalog_json', catalog);
    notes.push(`模型目录 ${models.length} 个`);

    writeFileAtomic(file, text);
    notes.push(`默认模型 ${primary.id}`);
    if (directProviders.size) {
      notes.push(`${directProviders.size} 个模型直连上游（协议匹配，不经网关）`);
    }
    if (routing && routing.gatewayModelIds.length) {
      notes.push(`${routing.gatewayModelIds.length} 个模型经网关（需协议转换）`);
    }

    // 3) 为每个模型生成 profile（多模型切换）
    const profilesDir = this.home();
    const written: string[] = [];
    for (const m of models) {
      const pFile = path.join(profilesDir, `${safeProfileName(m.id)}.config.toml`);
      const pId = directProviders.get(String(m.id)) ?? CODEX_PROVIDER_ID;
      const pIsDirect = pId !== CODEX_PROVIDER_ID;
      const ep = pIsDirect ? routing?.directEndpointOf(String(m.id)) : null;
      const pBody = pIsDirect && ep
        ? [
            `model = ${JSON.stringify(m.id)}`,
            `model_provider = ${JSON.stringify(pId)}`,
            '',
            `[model_providers.${pId}]`,
            `name = ${JSON.stringify(`wb-switch direct: ${m.id}`)}`,
            `base_url = ${JSON.stringify(stripChatSuffix(ep.url))}`,
            `wire_api = "responses"`,
            ...(ep.apiKey ? [`experimental_bearer_token = ${JSON.stringify(ep.apiKey)}`] : []),
            '',
          ].join('\n')
        : [
            `model = ${JSON.stringify(m.id)}`,
            `model_provider = ${JSON.stringify(CODEX_PROVIDER_ID)}`,
            '',
            `[model_providers.${CODEX_PROVIDER_ID}]`,
            `name = "wb-switch gateway"`,
            `base_url = ${JSON.stringify(this.gatewayBase)}`,
            `wire_api = "responses"`,
            `experimental_bearer_token = "wb-switch-local"`,
            '',
          ].join('\n');
      writeFileAtomic(pFile, pBody);
      written.push(path.basename(pFile, '.config.toml'));
    }
    if (written.length > 1) {
      notes.push(`已生成 ${written.length} 个 profile：codex --profile <名称> 切换`);
    }

    return { file, modelCount: models.length, notes };
  }

  /** Codex 桌面端模型选择器读取的模型目录文件 */
  catalogPath(): string {
    return path.join(this.home(), 'wb-switch-model-catalog.json');
  }

  /**
   * 写模型目录。
   * Codex 桌面端的「选择模型」弹窗只认 model_catalog_json 里的条目，
   * 因此把当前源的全部模型都翻译进去，避免出现「列表还是旧的那几个 / 重复项」。
   */
  private writeCatalog(models: ModelEntry[]): string {
    const file = this.catalogPath();
    const body = { models: models.map((m) => buildCatalogEntry(m)) };
    writeFileAtomic(file, `${JSON.stringify(body, null, 2)}\n`);
    return file;
  }

  describe(): TargetInfo {
    return {
      id: this.id,
      name: this.name,
      configPath: this.configPath(),
      format: this.format,
      protocol: this.protocol,
      installed: this.installed(),
      hint: 'OpenAI Codex CLI，config.toml 需 wire_api=responses，经本地网关转换',
    };
  }
}

/** 从 provider 段落里取一个值 */
function extractProviderValue(text: string, providerId: string, key: string): string {
  const lines = text.split(/\r?\n/);
  const header = `[model_providers.${providerId}]`;
  let inSection = false;
  const re = new RegExp(`^\\s*${key}\\s*=\\s*"([^"]*)"`);
  for (const line of lines) {
    if (/^\s*\[/.test(line)) {
      inSection = line.trim() === header;
      continue;
    }
    if (inSection) {
      const m = re.exec(line);
      if (m) return m[1]!;
    }
  }
  return '';
}

/**
 * Codex profile 文件名安全化（不能带路径分隔符）。
 *
 * **故意不并入 paths.safeFileName**：这个名字必须与 `codex --profile <名称>`
 * 严格对应，且空格转 `-` 而非 `_`。更关键的是文件名已经落盘——改规则会让
 * 用户已有的 `xxx.config.toml` 对不上，`codex --profile` 直接找不到。
 */
function safeProfileName(id: string): string {
  return id.replace(/[/\\:*?"<>|]/g, '_').replace(/\s+/g, '-');
}

/** 按模型 id 去重（同名只保留第一个），避免选择器里出现重复项 */
function dedupeModels(models: ModelEntry[]): ModelEntry[] {
  const seen = new Set<string>();
  const out: ModelEntry[] = [];
  for (const m of models) {
    const id = String(m?.id ?? '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ ...m, id });
  }
  return out;
}

/**
 * 把 wb-switch 的模型条目翻译成 Codex 模型目录条目。
 * 字段对齐 Codex 桌面端自带的 catalog 结构，缺字段用它给的默认值兜底。
 */
function buildCatalogEntry(m: ModelEntry): Record<string, unknown> {
  const slug = String(m.id);
  const ctx =
    typeof m.maxInputTokens === 'number' && m.maxInputTokens > 0 ? m.maxInputTokens : 128000;
  const supportsReasoning = m.supportsReasoning !== false;
  const rawEfforts = Array.isArray(m.reasoning?.supportedEfforts)
    ? m.reasoning!.supportedEfforts!.map(String)
    : [];
  const efforts = rawEfforts.length ? rawEfforts : ['low', 'medium', 'high'];
  const levels = supportsReasoning
    ? [
        { description: 'Disable Thinking', effort: 'none' },
        ...efforts.map((e) => ({ description: `${e} reasoning`, effort: e })),
      ]
    : [{ description: 'Disable Thinking', effort: 'none' }];

  return {
    additional_speed_tiers: [],
    availability_nux: null,
    base_instructions:
      "You are Codex, a coding agent. You and the user share the same workspace and collaborate to achieve the user's goals.",
    context_window: ctx,
    default_reasoning_level: supportsReasoning
      ? efforts.includes('high')
        ? 'high'
        : efforts[efforts.length - 1]!
      : 'none',
    default_reasoning_summary: 'none',
    description: m.name || slug,
    display_name: m.name || slug,
    effective_context_window_percent: 95,
    experimental_supported_tools: [],
    input_modalities: m.supportsImages === false ? ['text'] : ['text', 'image'],
    max_context_window: ctx,
    priority: 1000,
    service_tiers: [],
    shell_type: 'shell_command',
    slug,
    support_verbosity: false,
    supported_in_api: true,
    supported_reasoning_levels: levels,
    supports_image_detail_original: false,
    supports_parallel_tool_calls: m.supportsToolCall !== false,
    supports_reasoning_summaries: supportsReasoning,
    supports_search_tool: false,
    truncation_policy: { limit: 10000, mode: 'bytes' },
    upgrade: null,
    visibility: 'list',
  };
}
