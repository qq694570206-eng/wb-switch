/**
 * 源（Source）—— 上游接入点的一等实体。
 *
 * 与 Profile 的区别（别混淆）：
 *   - Profile（源快照）= 「一份 clients 配置的完整副本」，按 target 分目录存放，
 *     是切换的单位。一个 Profile 里可能含多个上游、多个 Key。
 *   - Source（接入源）= 「一个上游地址 + 一份凭据 + 一组协议能力」，
 *     按 baseUrl+apiKey 归并，跨 target 共享（上游与客户端无关）。
 *
 * 为什么要把 Source 抽出来：
 *   现状 url/apiKey 内嵌在每个 ModelEntry 里，同一个上游在 5 个模型里重复 5 份，
 *   改 Key 要改 5 处；协议能力也只能挂在模型上，没法表达「这个接入点会说什么协议」。
 *   Source 让「接入点」有独立身份，协议嗅探结果、凭据轮换、协议声明都能挂在它身上。
 *
 * 兼容原则：字段全部可选/可缺省。没有 sourceId 的旧数据走 derive 出的匿名源，
 * 行为与旧版逐字一致。
 */

/** 网关能说 / 能转的协议 */
export type WireProtocol = 'chat' | 'responses' | 'anthropic' | 'gemini';

/** 协议标记的可信度来源 */
export type MarkSource = 'declared' | 'sniffed' | 'observed';

/**
 * 一条协议能力标记。
 *
 * 可信度：observed > declared > sniffed
 *   - observed：真实转发成功过（最可信，不过期）
 *   - declared：用户手动声明（可强制覆盖嗅探结果）
 *   - sniffed：一次性嗅探（TTL 7 天）
 */
export interface ProtocolMark {
  protocol: WireProtocol;
  source: MarkSource;
  /** 标记时间 ISO */
  at: string;
  /** observed 时累计的成功次数 */
  ok?: number;
  /** observed 时累计的失败次数 */
  fail?: number;
}

/** 一个上游接入源 */
export interface Source {
  /** 稳定标识：用户命名的（如 openai-official）或推导的（anon-<hash>） */
  id: string;
  /** 展示名 */
  label: string;
  /**
   * 上游 base url，**到 chat 端点之前为止**。
   * 例如 https://api.example.com/v1（chatUrl 即 baseUrl + '/chat/completions'）
   */
  baseUrl: string;
  /**
   * 凭据键名，指向 credentials.json。
   * 源实体本身**不存明文 Key**，避免源列表导出/分享时泄露。
   */
  apiKeyRef?: string;
  /**
   * 内联凭据（仅当未启用凭据分离时）。
   * 兼容旧数据：从模型条目推导出的匿名源会把 key 放这里。
   */
  apiKeyInline?: string;
  /** 支持的协议（有序 = 偏好序） */
  protocolSupport: ProtocolMark[];
  /** 最近一次嗅探时间 */
  sniffedAt?: string;
  /** 用户强制指定的协议（压过嗅探与观测） */
  preferredProtocol?: WireProtocol;
  /** 是否由旧数据自动推导（匿名源）；用户可在界面「固化」成实名源 */
  derived?: boolean;
  /**
   * 模型级协议覆盖：modelId → 该模型实际支持的协议（有序 = 偏好序）。
   *
   * 为什么要放到源层而不是 ModelEntry：
   *   1. 协议能力是**上游**的属性，与「当前切到哪个工具」无关，跨 target 共享才对；
   *   2. ModelEntry 会被原样写进客户端配置，客户端不认识该字段（虽被忽略但污染快照）；
   *   3. 与 imageModels 的既有设计保持一致：权威在源，入口在界面。
   *
   * 为什么必须支持「多值」：同一供应商内部协议并不统一（有的模型只会 chat，
   * 有的只会 responses），源级单一清单表达不了，只能落到模型粒度。
   *
   * 缺省（字段不出现 / 该模型不在键里）= 回落到 protocolSupport（源级兜底）。
   */
  modelProtocols?: Record<string, WireProtocol[]>;
  /**
   * 该源里被标记为「图片模型」的模型 id。
   *
   * 权威副本在这里，不在 Profile 快照里。
   *
   * 为什么必须上移：图片能力是**源/上游**的属性，与「当前切到哪个目标工具」
   * 无关。旧实现把 `api:'images'` 写进 Profile 快照，导致同一个上游
   * 在 WorkBuddy 下标一次、切到 Codex 又要再标一次，标记状态随目标漂移。
   *
   * 与旧字段的关系：Profile 里模型条目上的 `api:'images'` **仍然会读**
   * （向后兼容 + 未做迁移的旧数据），但**不再写**。读取时以本字段为准，
   * 本字段为空才回退看 Profile 标记。迁移见 sources/migrate-image-marks.ts。
   */
  imageModels?: string[];
  /**
   * 上游 `GET /models` 拉回来的模型清单快照（缓存）。
   *
   * 为什么要有：源本身不持有「有哪些模型」——模型清单原先只存在于各 target 的
   * profile 快照里，于是**新建的源在「模型协议」里是空的**，用户想先把协议标好
   * 再去绑定模型时无处可标。这个字段补上「源知道自己有哪些模型」。
   *
   * 只作展示与预配置用：真正决定请求走哪条的是 profile 里的模型条目。
   * 未绑定的模型即使标了协议也不会有流量（绑定后自动生效）。
   */
  models?: string[];
  /** 最近一次拉取模型清单的时间 */
  modelsFetchedAt?: string;
  createdAt?: string;
}

/** sources.json 落盘结构 */
export interface SourcesFile {
  version: 1;
  sources: Source[];
}

/** 凭据库（与源分离存放，可单独加密/迁移） */
export interface CredentialsFile {
  /** key → 明文凭据（键名即 Source.apiKeyRef） */
  keys: Record<string, string>;
}

/** 模型条目上的源引用（可选，缺省 = 从 url 推导匿名源） */
export interface SourceRef {
  /** 引用的源 id */
  sourceId: string;
}
