/**
 * Target（目标工具）适配器。
 *
 * wb-switch 从「WorkBuddy 专用」升级为「通用模型切换工具」：
 * 每个被支持的工具（WorkBuddy / Codex / …）都是一个 Target，
 * 由适配器负责：
 *   - 定位配置文件
 *   - 读取当前生效的模型列表（统一成 ModelEntry[]）
 *   - 写出选中的源/组合
 *   - 备份/还原
 *
 * 上层（switcher / combo / GUI）只跟 ModelEntry[] 打交道，
 * 不关心目标工具的具体格式（JSON 数组 / TOML / env 变量…）。
 */

import type { ModelEntry } from '../types.js';
export type { ModelEntry };

/**
 * 逐模型的写盘走向指令。
 *
 * 本质只有一句话：协议匹配就直连，不匹配才走网关。
 * 适配器据此决定「这条模型用哪个 base_url / provider」。
 */
export interface ModelRoutingDirective {
  /** 走网关的模型 id（需要补网关别名路由） */
  gatewayModelIds: string[];
  /** 直连的模型 id（写源的原生端点，不经网关） */
  directModelIds: string[];
  /**
   * 直连模型的上游地址与凭据（modelId → 解析后的 url/apiKey）。
   *
   * 由调用方在物化后提供：适配器自己不去查源，避免把源管理逻辑
   * 塞进适配器（那是 R4 领域层的职责）。
   */
  directEndpointOf: (modelId: string) => { url: string; apiKey: string } | null;
}

/** 目标工具描述 */
export interface TargetInfo {
  /** 内部 id，用于 CLI --target 与数据目录名 */
  id: string;
  /** 展示名 */
  name: string;
  /** 配置文件路径 */
  configPath: string;
  /** 配置文件格式 */
  format: 'json-array' | 'json-object' | 'toml';
  /** 该工具使用的协议 */
  protocol: 'chat' | 'responses' | 'anthropic';
  /** 是否检测到已安装 */
  installed: boolean;
  /** 简短说明 */
  hint?: string;
}

/** 切换结果 */
export interface ApplyResult {
  /** 写入的文件 */
  file: string;
  /** 写入的模型数 */
  modelCount: number;
  /** 额外提示（如需要重启） */
  notes: string[];
}

/** 一个目标工具的适配器 */
export interface TargetAdapter {
  readonly id: string;
  /** 展示名 */
  readonly name: string;
  /** 配置格式 */
  readonly format: TargetInfo['format'];
  /** 原生协议 */
  readonly protocol: 'chat' | 'responses' | 'anthropic';
  /**
   * 模型选择语义：
   *   - multi：全量并存（WorkBuddy 的 models.json 是数组，所有条目同时可用）
   *   - single：单选（Codex 的 config.toml 只有顶层 model，同一时刻只生效一个）
   *
   * 决定「追加」的语义与「是否同步」的判定方式——这是工具间的本质差异，
   * 不允许上层用 if (id === 'xxx') 硬编码。
   */
  readonly selection: 'multi' | 'single';
  /**
   * 投影后的模型是否指向本地网关。
   * true 时 applyProfileToTarget 必须补路由，否则网关 404「未知模型」。
   * WorkBuddy 的普通源直连上游 → false；Codex 全部经网关 → true。
   */
  readonly routesViaGateway: boolean;

  /**
   * 备份文件扩展名（含点号）。
   *
   * 备份归档是「该目标配置文件的副本」，扩展名必须跟配置文件一致：
   * WorkBuddy/Claude 是 .json，Codex 是 .toml。GUI 列表此前写死 '.json'，
   * 导致 Codex 备份能创建却不出现在列表里（L1 断链）。
   * 这是与目标强相关的事实，只能由 adapter 声明。
   */
  readonly backupExt: string;

  /** 配置文件路径（按环境变量解析） */
  configPath(): string;

  /** 是否已安装/有配置 */
  installed(): boolean;

  /**
   * 校验该工具的运行环境（目录存在 + 可写），不满足则抛出带工具名的错误。
   *
   * 收口前 CLI/GUI/appender 各有 4 份 prepareRoot 拷贝且文案写死
   * 「WorkBuddy 配置目录不存在」，Codex 目标下报错串台。现在每个适配器
   * 只对自己负责：WB 校验 models.json 所在根，Codex 校验 config.toml 所在 home。
   */
  assertReady(): void;

  /** 读取当前配置里的模型列表；文件不存在返回 null */
  readModels(): ModelEntry[] | null;

  /**
   * 「当前配置是否与该源一致」的判定——**唯一实现**。
   *
   * 这是工具间的本质差异，收口前被复制成 4 个变体：
   *   cli.targetInSync / service.getOverview 后置补丁 / service.getProfile / service.restoreBackup 内联查找
   * 其中 GUI 的 getOverview 是「先全量算再打补丁」，与 CLI 语义分叉。
   *
   *   - multi（WB）：全量逐条比对（modelsEqual）
   *   - single（Codex）：当前选中的那个模型是否属于该源
   */
  isInSync(profileModels: ModelEntry[], current: ModelEntry[] | null): boolean;

  /**
   * 把一份源/组合写成该工具的「当前配置」。
   * options.merge=true 表示追加模式（保留已有条目）。
   */
  /**
   * 把一份源/组合写成该工具的「当前配置」。
   * options.merge=true 表示追加模式（保留已有条目）。
   *
   * options.routing 给出**逐模型的走向**（直连 / 网关）：
   *   给了它 → 适配器必须按走向写：直连的模型写源的原生端点（base_url 指上游、
   *            用自己的 apiKey），走网关的模型写网关别名端点。
   *   不给   → 退回「该目标一律走网关」的旧行为（兼容 CLI/测试的直接调用）。
   *
   * 为什么必须由适配器执行而不是调用方改 url：
   *   各工具表达「用哪个上游」的字段完全不同（Codex 是 model_providers 表、
   *   Claude 是 env.ANTHROPIC_BASE_URL、WB 是条目自带 url），只有适配器知道怎么写。
   *   调用方改条目 url 会在 Codex/Claude 上完全无效。
   */
  writeModels(
    models: ModelEntry[],
    options?: {
      merge?: boolean;
      /** 逐模型走向；缺省 = 全部走网关（旧行为） */
      routing?: ModelRoutingDirective;
    },
  ): ApplyResult;

  /** 补充信息（界面展示用） */
  describe(): TargetInfo;
}
