/**
 * wb-switch - 类型定义
 *
 * WorkBuddy 的模型配置文件 models.json 是一个模型条目数组，每个条目描述
 * 一个可用的模型源（自定义网关 / 官方 / 第三方中转等）。
 * 本工具以「源（profile）」为单位管理整份 models.json 的快照。
 */

/** models.json 中的单个模型条目（已知字段 + 允许保留未知字段） */
export interface ModelEntry {
  id: string;
  name?: string;
  vendor?: string;
  url?: string;
  apiKey?: string;
  supportsToolCall?: boolean;
  supportsImages?: boolean;
  supportsReasoning?: boolean;
  /** 仅推理模型（纯思考，不产出可见回答） */
  onlyReasoning?: boolean;
  useCustomProtocol?: boolean;
  /** 最大输入 token 数（上下文窗口） */
  maxInputTokens?: number;
  /** 最大输出 token 数 */
  maxOutputTokens?: number;
  /** 思考强度（reasoning effort）配置：是否支持 + 可选档位 */
  reasoning?: {
    /** 支持的思考强度档位，如 ['low','medium','high'] */
    supportedEfforts?: string[];
    [key: string]: unknown;
  };
  /**
   * 上游原生协议声明（协议原生优先策略）。
   *
   * 'auto'（缺省，字段不出现即此语义）= 由网关按上游档案/指纹/嗅探判定；
   * 显式声明则直接使用该协议，不做探测。
   * 字段不出现时行为与旧版完全一致——这是向后兼容的关键。
   */
  wireProtocol?: 'chat' | 'responses' | 'anthropic' | 'gemini' | 'auto';
  /**
   * 绑定的上游源 id（源管理层）。
   *
   * 给了它：写入目标工具前会用该源的 baseUrl/apiKey 覆盖本条的 url/apiKey，
   * 这样同一个上游的多个模型共享一份凭据，改 Key 只改一处。
   * 不给（缺省）：本条自带 url/apiKey，行为与旧版逐字一致。
   *
   * 注意：这个字段不会写给被管理的客户端（它们不认识它），
   * 只在 wb-switch 自己的源快照里存在。
   */
  sourceId?: string;
  /** 保留未知字段，切换时原样写回，避免丢失新版客户端的配置项 */
  [key: string]: unknown;
}

/** 一个源：即一份完整的 models.json 快照 */
export interface Profile {
  /** 源名称，同时是文件名（经安全化处理） */
  name: string;
  /** 可选描述 */
  description?: string;
  /**
   * 源类型：
   *   - 普通（缺省）：models = 完整 models.json 快照，切换 = 整体替换
   *   - combo 组合：models 为聚合产物，切换 = 追加模式（不覆盖当前已选源）
   *   - gateway 网关源：bind 生成的网关别名条目
   */
  type?: 'normal' | 'combo' | 'gateway';
  /** 记录来源，便于追溯 */
  origin?: {
    /** current = 从当前 models.json 快照；file = 从外部文件导入；manual = 手工添加 */
    type: 'current' | 'file' | 'manual';
    /** 导入时的原始路径 */
    path?: string;
    /** 创建时间 ISO 字符串 */
    createdAt: string;
  };
  /** 模型条目列表，与 models.json 结构完全一致 */
  models: ModelEntry[];
  /**
   * 仅 combo：组合的成员定义（每个条目可引用不同源的模型，别名不要求同名）。
   * 生成 models 时按序展开为 ModelEntry。
   */
  combo?: ComboMember[];
  /**
   * 仅 combo：组合策略（v2.7）。
   *
   * 把「模型选择规则 + 调用配置」从全局下沉到组合维度 —— 同一个源里的两个组合
   * 可以是完全不同的性格：A 组严格按序省钱，B 组走智能分类按任务挑模型。
   * 字段不出现 = 旧的顺序调度语义，零行为变更。
   */
  strategy?: ComboStrategy;
}

/**
 * 组合策略：一个组合怎么选模型、怎么调用。
 *
 * 与「成员链」的分工：
 *   - 成员链（combo.members）回答「有哪些后端可以用」
 *   - 策略回答「这一次先用哪个、按什么规则选、失败了回哪去」
 */
export interface ComboStrategy {
  /** sequential（缺省）= 按成员顺序；smart = 先分类再路由 */
  mode: ComboMode;
  /** 智能模式配置（mode=smart 时必填） */
  smart?: SmartConfig;
  /**
   * 本组合的调用参数覆盖（缺省继承 routes.json 顶层）。
   * 只写想改的项 —— 未写的仍走全局，避免组合之间互相"抄配置"。
   */
  policy?: ComboPolicy;
}

export type ComboMode = 'sequential' | 'smart';

/** 组合级调用参数覆盖（全部可选，缺省继承全局） */
export interface ComboPolicy {
  scheduling?: 'priority' | 'round-robin';
  /** 单后端瞬时类重试次数 */
  retry?: number;
  rateRetry?: number;
  rateRetryMaxWaitMs?: number;
  budgetMs?: number;
  connectTimeoutMs?: number;
  firstByteTimeoutMs?: number;
  scheduler?: { groupSize?: number; groupThreshold?: number; cooldownMs?: number };
}

/** 智能模式：前置分类 + 规则路由 */
export interface SmartConfig {
  /**
   * 前置分类模型：填一个**已存在的路由 alias**（普通模型，或只有单个成员的组合）。
   *
   * 为什么要求 alias 而不是（源,模型）对：分类请求由网关发给自己，
   * 走完整的路由/协议/重试/熔断链路，不需要在智能层再实现一套转发。
   */
  classifier: string;
  /** 追加到内置分类提示词后面的自定义约束（可选） */
  prompt?: string;
  /** 分类超时（ms，默认 2000）。超时按 onError 处理，不拖住主请求 */
  timeoutMs?: number;
  /** 分类失败/输出不可解析时的兜底 */
  onError?: 'default' | 'first' | 'fail';
  /** 未命中任何规则时的默认目标（成员别名，或外部路由 alias） */
  defaultTarget: string;
  /**
   * 规则表：按 priority 升序，**第一个命中生效**。
   *
   * 每条规则同时承担两件事：
   *   1. when 能判定时，不用调分类模型（省钱省延迟）
   *   2. when 判不了时，intent 参与分类提示词，让模型在这些标签里选
   */
  rules: SmartRule[];
}

/** 一条智能路由规则 */
export interface SmartRule {
  /** 意图标签（分类模型就从这些标签里选） */
  intent: string;
  /** 目标：组内成员别名优先；找不到再按路由表 alias 解析 */
  target: string;
  /** 目标类型；缺省按目标路由的 kind 推断 */
  kind?: 'chat' | 'image';
  /** 优先级，数字小的先匹配（默认 100） */
  priority?: number;
  /** 显式触发条件：任一条命中即直接采用，不调分类模型 */
  when?: SmartWhen;
  /** 说明文字（GUI 展示，不参与决策） */
  note?: string;
}

/**
 * 显式触发条件。多条同时给出时按 AND 组合（都是必要条件）；
 * 想表达「或」，拆成两条规则。
 */
export interface SmartWhen {
  /** 关键词（大小写不敏感的子串匹配） */
  keywords?: string[];
  /** 正则（字符串形式，落盘友好；编译失败则该条条件被忽略） */
  pattern?: string;
  /** 请求里是否带图片输入（messages 里有 image_url） */
  hasImage?: boolean;
  /** 请求里是否显式带了图片参数（size / n / quality / style 等） */
  imageParams?: boolean;
  /** 消息总字符数下限 */
  minChars?: number;
  /** 消息总字符数上限（短问答适合小模型） */
  maxChars?: number;
  /** 消息条数上限 */
  maxMessages?: number;
}

/**
 * 组合成员：一个别名 + 按序尝试的多个（源,模型）后端
 *
 * 协议语义（v2.6）：
 *   成员/后端本身**不携带** wireProtocol —— 协议能力是上游属性，权威在源层
 *   （Source.modelProtocols）。成员上只保留一个可选的 `protocols` 做**强覆盖**，
 *   用于「同一个源里两个模型协议不同，但在本组里我要显式钉死」的场景。
 */
export interface ComboMember {
  /** WorkBuddy 里显示的模型名（组合内唯一） */
  alias: string;
  /** 按序尝试的后端；失败（重试 10 次后）切下一个 */
  sources: ComboMemberBackend[];
}

/** 组合成员里的一个后端（源快照 + 模型 id，可选协议强覆盖） */
export interface ComboMemberBackend {
  profile: string;
  model: string;
  /**
   * 该后端只支持这些协议（有序 = 偏好序）。
   * 缺省 = 继承 源 modelProtocols → ModelEntry.wireProtocol → 源级标记 → URL 证据。
   * 显式给出时**压过**上面所有推断，不与其合并。
   */
  protocols?: import('./sources/types.js').WireProtocol[];
}

/** 当前激活源指针（state.json） */
export interface SwitchState {
  /** 当前激活的源名称；null 表示未通过本工具切换过 */
  active: string | null;
  /** 上次切换时间 ISO 字符串 */
  updatedAt: string | null;
  /** 上次切换前的备份文件名 */
  lastBackup?: string | null;
  /**
   * 追加模式：选中组合或追加普通源时记录追加顺序（不覆盖 active）。
   * active 保持首个被选中的源；appendended 记录其后按序追加的组合/源。
   */
  appended?: string[];
}

/** 备份记录 */
export interface BackupRecord {
  file: string;
  path: string;
  createdAt: Date;
  size: number;
}

/** 源列表条目（用于展示，附带是否为当前激活） */
export interface ProfileSummary {
  name: string;
  description?: string;
  modelCount: number;
  vendors: string[];
  hosts: string[];
  active: boolean;
  createdAt?: string;
  /** 与当前 models.json 内容是否一致 */
  inSync: boolean;
}
