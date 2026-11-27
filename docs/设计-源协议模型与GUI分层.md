# 源协议模型与 GUI 分层设计

> 结论导向的设计评审。所有判断都标了代码位置，便于核对。
> 覆盖四个问题：①「源」的多协议抽象是否成立、缺什么；②GUI 如何把「全局内容」与「目标工具特有内容」分开；③转换规则该归谁（**修正：应随目标工具**，见 §2.5）；④图片该归谁（**修正：全局**，见 §2.6）。

---

## 一、结论摘要

1. **源必须支持多协议，而且现状已经建模正确。** `Source.protocolSupport: ProtocolMark[]` + 三档可信度 + `effectiveProtocols()` 单一真相 + `judgeSource()` 三态判定 + `deriveProtocolUrl()` 端点改写，这条链是完整的。不要退回单协议——同一个 `baseUrl` 常常同时能说 chat 和 responses，强制单协议会让同一上游被迫建两份源，地址与凭据重复。

2. **但"多协议"没有完全闭环，有 4 个缺口。** 其中 `gemini` 是"能标记、能判定为原生、却投递不到"的口径不一致（已实测：`judgeSource` 返回 `native`／`reason: 源原生支持 gemini`，而端点会回落 `/chat/completions`）。**必须说准：这条路径当前不可达**——网关没有 gemini 入口，三个目标工具也都不说 gemini。所以它不是正在发生的故障，而是 **UI 上的一处假陈述 + 给下一个开发者的陷阱**（谁加 gemini 目标，谁踩）。

3. **目标工具映射的设计意图是对的，实现有三处脱节。** `TargetAdapter` 注释明确写了"不允许上层用 `if (id === 'xxx')` 硬编码"，但 `service.ts` 自己违反了 6 次。这不是设计问题，是**契约没被强制**。

4. **GUI 的核心问题不是框架，是信息架构与命名。** 「源」tab 实际是**快照（profile）**，「上游源」tab 才是**接入源（Source）**——两个 tab 都叫"源"，指的是两个完全不同的实体。这是你感到"GUI 不支持共用源"的**首要原因**：不是功能缺失，是**词被复用了**。功能缺失只占一部分（绑定操作没接，见 §3.5）。

5. **目标差异应该只从"一个出口"出去。** 后端 `TargetUiHints`、前端 `target-hints.js`，其余组件一律不判断 `id`。现在前端 4 处、后端 6 处硬编码，是两类内容混杂的机制性来源。

6. **转换规则应该随目标工具走，不是全局的。** 我上一版把它归到全局是错的。更关键的是：**代码里本来就想这么做**（`RuleScope` 有 `{kind:'client'}`），但这个维度三处都不通——GUI/CLI 建不出来、`canTranslate` 不传 `clientId`、`decide.ruleAllows` 明确注释拒绝。它退化成全局，但不是因为设计上应该全局。详见 §2.5。

7. **图片属于全局，不属于 WorkBuddy。** 我上一版把它放目标区也是错的，而且错得没有依据——文档里写的 `targets/<id>/image.json` 在代码里根本不存在（`grep` 为空），是我臆造的。事实是：路由在 `gateway/routes.json`、网关是全局单例、`/v1/images/*` 与协议和目标无关、MCP 服务是客户端级。唯一把它拽进目标区的是「`api:'images'` 标记写在 Profile 快照里」——**那是实现瑕疵，不是归属依据**，代价是同一个源在 3 个目标下要标 3 次、图片路由切目标后解析靠 `readdir` 顺序猜。连生图落盘都被写进了 `targets/<活动目标>/images`（`dataDir`），这是同一类错误的另一处。详见 §2.6。

---

## 二、「源」的多协议模型

### 2.1 判断：应该支持多协议

**为什么必须多协议**（而不是"一个源一种协议"）：

- 同一个接入点常常同时会多种协议。OpenAI 官方 `/v1` 下 `chat/completions` 与 `responses` 并存；OpenRouter 同时支持 chat 与 anthropic（代码里 `KNOWN_HOSTS` 已按此登记，`sniff.ts:47-55`）。
- 而"客户端要什么协议"是**客户端属性**（WorkBuddy 说 chat，Codex 说 responses，Claude Code 说 anthropic），不是源属性。
- 如果源只能单协议，同一个上游要为每个客户端建一份源 → 凭据、地址、嗅探结果全部重复，改一次 Key 要改 N 处。这正是引入 `Source` 实体要解决的问题（`types.ts:10-13` 的注释写得很清楚）。

所以：**协议能力挂在源上，是正确的一等建模**；协议能力由服务端决定，与客户端无关，这个正交拆分是对的。

### 2.2 现有抽象（分层清晰，可保留）

| 层 | 职责 | 关键实现 |
|---|---|---|
| 类型 | 协议枚举、标记、可信度 | `types.ts:20` `WireProtocol`；`types.ts:33-42` `ProtocolMark` |
| 事实 | 一个源的有效协议集合（唯一真相） | `store.ts:455-468` `effectiveProtocols()` |
| 探测 | 判断源会说什么协议 | `sniff.ts` 四阶梯：指纹 → /models → /responses → /messages → /chat/completions |
| 判定 | 客户端要 P，这个源能不能用 | `select.ts:46-119` `judgeSource()` → native / convertible / blocked |
| 端点 | 协议确定后，实际打到哪个 URL | `server.ts:130-148` `deriveProtocolUrl()` |
| 转换 | 不能原生时怎么改报文 | `translate/registry.ts` + `converters/`；规则表 `rules.ts` |

**四个设计亮点，不要动**：

1. **三档可信度** `observed > declared > sniffed`，且只有 `sniffed` 有 7 天有效期。这个分级很实用——真实转发成功过的事实永不过期，用户手标的也永不过期，只有一次性嗅探会过期（`sniff.ts:322-340` `protocolStatus`）。
2. **"无标记"按 native 放行**（`select.ts:53-64`）。这是旧数据零行为变更的命门，不能改成 blocked。
3. **判定只有三态**，且 blocked 复用既有 fallback 链路，不新增调度逻辑。边界很干净。
4. **规则表只回答"允不允许"，不回答"能不能"**（`rules.ts:71-95`）。"能不能"问转换器注册表，避免两处真相漂移。

### 2.3 四个缺口

#### A. 协议枚举宽于投递能力（gemini）—— 中危，口径不一致 + 潜在陷阱

**证据链**：

- `sniff.ts:182-187`：`gemini` 会真去探 `${baseUrl}/models/probe:generateContent`，形状完整，可以标成 supported。
- `server.ts:140-146`：`deriveProtocolUrl` 的 gemini 分支**直接回落 chat 路径**，注释自己承认"留在 chat 路径上由上游报错，比猜一个错误地址更诚实"。
- `src/translate/converters/` 只有 `anthropic.ts`，**没有 gemini 转换器**。
- 但 `WireProtocol` 含 gemini、`sources-gui.ts:66` `ALL_PROTOCOLS` 含 gemini、`sources-cli.ts:32` 也含 gemini，界面 `app.js:2498` 还会把四协议的判定都渲染成 chips。

**实测结果**（构造一个只标了 gemini 的源）：

```
judgeSource(src, 'gemini') → mode = native
                             reason = 源原生支持 gemini
实际会打到  https://generativelanguage.googleapis.com/v1beta/chat/completions
应该打到    https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent
```

**但必须说清可达性**：这条路径**今天走不到**。

- 网关只认 `/chat/completions`、`/responses`、`/messages` 三种入口（`server.ts:295-303`），没有 gemini 入口；
- 三个目标工具分别是 chat / responses / anthropic（`workbuddy.ts:32`、`codex.ts:47`、`claude.ts:45`），没有一个说 gemini。

**所以它的真实危害是两条，都不是"正在报错"**：

1. **界面上的一句假话**：每个源都会显示 gemini 这一列判定，Google 源显示"native"，而实际上这条路送不到。用户会据此做错误决策。
2. **给下一个人的陷阱**：将来谁要接一个 gemini 目标（Gemini CLI 之类），按现有状态会以为"源已经支持了，只要加个适配器就行"，结果在转发层撞墙，而且报错信息来自上游、看不出根因。

**方案（推荐，成本一个常量+一个分支）**：引入"可投递性"作为独立维度，与"可标记性"分开。

```ts
// src/sources/protocol.ts（新增）
/** 协议能否真正投递到上游（端点可推导 + 有转换器或原生） */
export const DELIVERABLE: Record<WireProtocol, boolean> = {
  chat: true, responses: true, anthropic: true,
  gemini: false, // 端点含 model 段，deriveProtocolUrl 无法推导；且无转换器
};
```

`judgeSource` 开头加一条：

```ts
if (!DELIVERABLE[need]) return { mode: 'blocked', /* reason: 'gemini 暂不支持直投，请用该源的 chat 兼容端点' */ };
```

**关键取舍**：不要动 `sniff`。嗅探继续如实标记 gemini —— 这是**未来补齐的依据**（"这个源确实会说 gemini，只是我们还送不进去"），而不是错误。把"事实"与"能力"分开记录，正是这套模型本来的优点。

> 不推荐的替代方案：临时拼一个 gemini 转换器。gemini 端点路径含 model 段（`/models/{model}:generateContent`），需要独立设计"按模型的端点模板"，不是加个 converter 能解决的。

#### B. `preferredProtocol` 名为"偏好"，实为"锁定"

`store.ts:455-457`：

```ts
export function effectiveProtocols(s: Source): WireProtocol[] {
  if (s.preferredProtocol) return [s.preferredProtocol];   // ← 塌缩成单一
```

名字暗示"我优先用这个，其它也行"，行为是"只准用这个"。这会误导后续开发者，也让用户无法表达"偏好 anthropic，但接受 chat"。

**方案（二选一，需要你定）**：

| 选项 | 做法 | trade-off |
|---|---|---|
| **B1 改语义为真偏好** | `effectiveProtocols` 把 pinned 协议提到首位，其余保留；新增 `strictProtocol` 表示"只准用这个" | 语义最干净，但**改变现有行为**：已设置 preferred 的用户会突然"解锁"其它协议 |
| **B2 保留行为，只改名/改文案** | 字段改名 `pinnedProtocol`（带一次性迁移），UI 文案改为"锁定为单一协议"，并提供"恢复自动" | 零行为变化，风险最低；但少了一个"真偏好"能力 |

**建议 B2**。理由：目前没有用户诉求表达"偏好但可降级"；而"锁定"是有真实用途的（某些源走 chat 稳定、走 responses 有坑，用户想强制）。先把名字改对，真偏好等有诉求再加。

#### C. `baseUrl` 是 chat 中心的，缺"按协议的端点覆盖"

`types.ts:51-53` 明确定义 `baseUrl` 是"到 chat 端点之前"，`store.ts:183` 硬拼 `chatUrl = baseUrl + '/chat/completions'`，`deriveProtocolUrl` 再从 chatUrl 反推。

**这个推导默认了"所有协议的 base 路径相同"**。对 OpenAI 兼容网关和 anthropic 官方（`/v1/messages`）成立；但对：

- 非标准路径网关：anthropic 挂在 `/anthropic/v1/messages` 而非 `/v1/messages`；
- gemini：`/v1beta/models/{model}:generateContent`，路径结构都不同。

**方案**：加一个可选覆盖，缺省时走现有推导（零行为变化）：

```ts
// Source 新增
/** 按协议的端点模板覆盖；缺省走 deriveProtocolUrl 推导。支持 {model} 占位 */
endpointOverrides?: Partial<Record<WireProtocol, string>>;
```

这是**最小扩展点**：不重构、不改存储版本、不影响现有源。等到真遇到非标准网关时再填。

#### D. 协议粒度在源级，模型级差异无法表达

现实中同一个网关下，`gpt-4o` 支持 responses 而 `deepseek-chat` 只有 chat 是可能的。

**判断：现在不做，是对的。** 理由：

- 绝大多数网关的协议能力是**网关级**的，模型级差异通常体现在"能力标志"（工具调用 / 推理 / 图像），而非报文协议。
- 做成模型级会让 `judgeSource` 的签名从 `(source, need)` 变成 `(source, model, need)`，波及选路、诊断、绑定全部调用点——为一个尚未观测到的场景付出全局复杂度，不划算。

**预留位**（写进文档，不写代码）：`ModelEntry.protocolOverride?: WireProtocol[]`，语义为"覆盖源级判定"。等出现真实需求再落地。

### 2.4 扩展点清单

| 扩展点 | 位置 | 状态 |
|---|---|---|
| 新协议 | `WireProtocol` + `DELIVERABLE` + `deriveProtocolUrl` + 转换器 + `sniff` 探针 | 五处齐改才算支持，缺一不可 |
| 按协议端点覆盖 | `Source.endpointOverrides` | **待加**（§2.3-C） |
| 协议受限的源 | `Source.preferredProtocol` → 改名 `pinnedProtocol` | **待改名**（§2.3-B） |
| 模型级协议覆盖 | `ModelEntry.protocolOverride` | 预留，不做 |
| 按源启用规则 | `RuleEntry.scope = { kind: 'source', sourceId }` | 已实现 |
| 可信度分级 | `MarkSource` | 已实现，扩展新来源时按 `observed > declared > sniffed` 排序 |

---

## 二·五、转换规则的归属：应随目标工具（修正上一版）

### 2.5.1 判断

**你对，我上一版写错了。** 我把转换规则归到全局区，理由是"规则表全局唯一"。但那个理由是**从现状倒推的**，不是从语义推的。

正确的拆分是把规则表的两件事分开：

| 问题 | 性质 | 归属 |
|---|---|---|
| 从 A 协议转到 B 协议，**技术上做得到吗** | 技术事实（转换器是否注册） | **全局唯一**。`chat→anthropic` 要么实现了要么没有，跟谁用无关 |
| 从 A 转到 B，**允许吗** | 策略（用户偏好） | **随目标工具**。"Codex 可以走转换，但 WorkBuddy 必须原生"是合理偏好 |

我上一版把「允不允许」也当成了全局事实，这是错的。而 §2.2 我自己写着"规则表只回答允不允许"——**既然它是策略，就该随工具**，两处自相矛盾。

### 2.5.2 现状：设计意图本来是对的，但没接完

这段值得单独看，因为它解释了为什么"看起来是全局的"：

| 环节 | 现状 | 结论 |
|---|---|---|
| 存储 | `paths.ts:135` `translateRulesFile()` → `~/.wb-switch/translate/rules.json`，**不在任何 `targets/<id>/` 下** | 全局 |
| 类型 | `rules.ts:32` `RuleScope = {kind:'global'} \| {kind:'source', sourceId} \| {kind:'client', clientId}` | **已有客户端维度** |
| 判定 A | `rules.ts:231` `canTranslate` 的 rank 里 client=2，`source > client > global` | 支持 |
| 判定 A 的调用 | 全项目唯一调用点 `select.ts:93`，**不传 clientId** → rank 恒 -1 → `continue` 跳过 | **死路** |
| 判定 B | `decide.ts:122` `ruleAllows`（实际转发用）的 rank 里 client → `-1`，注释写「client 级规则在本层不考虑（无客户端上下文）」 | **明确拒绝** |
| 创建入口 | `sources-gui.ts:236` `upsertRuleGui` 只接受 `sourceId`；`sources-cli.ts` 同理 | **建不出来** |
| 展示 | `sources-gui.ts:117` 会显示「仅客户端 xxx」；CLI 也会显示「客户端:xxx」 | **能显示** |

**结论：`client` 这个维度是纯死代码。** 类型有、展示有、创建没有、两处判定都不认。所以它不是"设计上不需要客户端维度"，而是**想按客户端分，但只做了一半，最后退化成全局**。

### 2.5.3 更危险的问题：规则判定有两份实现

| 实现 | 服务对象 | 是否认 client |
|---|---|---|
| `rules.ts:214` `canTranslate` | `select.ts` 候选判定、界面诊断 | 认（但拿不到 clientId） |
| `decide.ts:122` `ruleAllows` | **实际转发路径**（`server.ts:393`） | 明确不认 |

`decide.ts:116` 的注释说"判定语义保持一致"，但两处是**各自独立维护**的。改一处忘另一处，结果是 **界面说"能用"、转发说"不行"**——这类不一致最难排查，因为两边都不报错。

**这条必须先收口，否则加任何新维度（包括 target）都会埋第二个坑。**

### 2.5.4 方案

**存储：规则下沉到目标目录**

```
~/.wb-switch/targets/<id>/rules.json     ← 用户规则（只存差异）
BUILTIN_RULES                            ← 内置规则仍是代码常量，不重复存
```

`readRules(targetId)` = 内置规则 + 该 target 的用户覆盖。

**为什么不把内置规则也复制进三份文件**：内置规则是代码，升级时会变（比如新增一条 `chat→gemini`）。复制进用户的三个文件后，老文件会固化成旧版本，出现「升级了但 Codex 那边还是老规则」。用户文件只存差异，这个坑就不存在。

**判定所需的 target 上下文，不能靠 `ResolvedBackend.target`**

上一轮为了修状态键串台给 `ResolvedBackend` 加了 `target`，看起来正好可用，但**不能用**：那个字段是"这个后端属于哪个 target 的路由"，而**一个接入源可以被多个 target 共享**。共享源的场景下它是最后写入者的值，不代表"这次请求来自谁"。

**可靠的来源是入口协议**：网关只在 `/chat/completions`、`/responses`、`/messages` 三个入口接流量，而目标工具与原生协议今天是 1:1：

| 入口 | 客户端协议 | 目标工具 |
|---|---|---|
| `/chat/completions` | chat | WorkBuddy |
| `/responses` | responses | Codex |
| `/messages` | anthropic | Claude Code |

所以 `need`（客户端协议）→ targetId 反查即可，**不需要在路由表里传 target**。这也顺带解释了为什么死代码的 `clientId` 一直拿不到——判定层从来没有"入口"这个概念，只有 `need`。用 `need` 反查是最小改动。

> 前提要说清：这个 1:1 映射今天成立，但**不是永久真理**。将来若出现两个都说 responses 的工具，就需要在请求里带显式标识（自定义头），那是另一次改动。现在按协议域实现，等于"用协议隔离工具"，零额外成本。

**收口两份判定**

抽出纯函数，两处都调它：

```ts
// translate/rules.ts
export function pickRule(
  rules: TranslateRule[],
  from: WireProtocol, to: WireProtocol,
  ctx: { sourceId?: string },     // 去掉 clientId：文件已 per-target，该维度冗余
): TranslateRule | null;
```

- `canTranslate` = `pickRule(...)?.enabled ?? false`（并保留 `hasTranslator` 前置检查）
- `decide.ruleAllows` 直接删掉，改调 `pickRule`
- `scope.kind='client'` 从类型里移除（避免继续误导）

**签名影响面**（必须承认）

| 调用点 | 改动 |
|---|---|
| `select.ts:93` `canTranslate(rules, a, b, sourceId)` | 不变（rules 由 `readRules(targetId)` 传入） |
| `judgeSource(s, need)` | 内部 `readRules()` → `readRules(targetOf(need))`，**签名不变** |
| `supportMatrix()` | 需要 target 参数（它是"某工具视角下的支持矩阵"） |
| `server.ts:393` `decide({..., rules})` | `rules: readRuleTable(targetOf(clientProtocol)).rules` |
| `explainNoTranslation` | 加 target 上下文，否则解释文案会漏掉"本工具被禁用" |

**代价（要说清，别藏着）**

1. **多跳共用边要配两份**：`chat→anthropic` 可能是 Codex 两跳路径的第二跳（`responses→chat→anthropic`），同时又是 WorkBuddy 的单跳。按 target 存后两边各有一份，改要改两处。
   → 缓解：规则卡片加「同步到其它工具」，一键复制。
2. **迁移**：现有 `translate/rules.json` 要拆到各 target。旧文件里若有 client scope 规则，按其 `clientId` 落到对应 target；global 规则复制到所有 target（保守：保持行为不变）。
3. **GUI「转换规则」从全局区移到目标区**，导航分组要跟着改。

**这个代价值不值？** 值。因为「允不允许转换」本质是"我信不信这个客户端的转换质量"，这是 per-客户端 的判断；而共用边的重复只在用户真的要差异化配置时才发生，不是常态。

---

## 二·六、图片能力的归属：全局（修正上一版）

### 2.6.1 判断：你说得对，是全局

我上一版把「图片」列进目标区，依据只有一行字：

> 图片：`targets/<id>/image.json` → 目标区

**这行是臆造的。** 项目里没有这个文件：

```
$ grep -rn "image.json" src/          # 无输出
$ grep -rn "image-gui\|kind === 'image'" src/   # 命中的全是全局文件
```

真实的读写路径一条条摆出来，没有一条落在 `targets/<id>/` 下：

| 数据 | 实际位置 | 作用域 |
|---|---|---|
| 图片路由（`kind:'image'`） | `~/.wb-switch/gateway/routes.json`（`routes.ts:333`） | 全局 |
| 网关进程 / 端口 / 调度参数 | `~/.wb-switch/gateway/`（`paths.ts:110`） | 全局 |
| 投递端点 `/v1/images/generations\|edits` | 网关 HTTP 入口（`server.ts:298`） | 全局，与客户端协议无关 |
| MCP 服务 `wb-switch-image` | `~/.workbuddy/mcp.json`（`cli-install.ts:122`） | 客户端级，不是目标级 |
| 生图落盘 | **`~/.wb-switch/targets/<活动目标>/images`**（`mcp.ts:152` → `dataDir()` = `paths.ts:101`） | **当前是目标级 —— 这就是错的那一处**，应在 `~/.wb-switch/images` |

更直接的证据在界面里：`index.html` 的图片页同时装着 **MCP 接入**、**网关启停**、**图片路由**——这三块全是全局的。这一页本来就是全局页，只是被摆在了目标区的导航里。

### 2.6.2 为什么"它读了 profile"不能作为归属依据

唯一把图片拽进目标区的，是「图片模型标记」这一个动作：`markImageModel` 往 **Profile 快照** 的模型条目上写 `api: 'images'`（`image-gui.ts:433`、`image-cli.ts:237`），而 Profile 在 `targets/<id>/profiles/`。

这是**实现瑕疵**，不是设计意图。它带来的后果可以直接量出来：

| 后果 | 证据 |
|---|---|
| 同一个接入源在 3 个目标下要标 3 次；只在 WorkBuddy 标过的话，切到 Codex 图片页就是"没有可生图模型" | `getImageOverview` 只扫 `listProfileNames(root)`（当前目标，`image-gui.ts:395`） |
| 图片路由的后端写的是 `{profile, model}`，**既没有 `sourceId` 也没有 `target`** | `image-gui.ts:447`、`image-cli.ts:128` |
| 于是解析退到兼容路径 `loadProfile()`，它的跨目标兜底按 `readdir` 顺序猜 | `profiles.ts:62-92`；`resolveBackends` 兼容分支 `routes.ts:418-423` |
| 同名源存在于多个目标时结果不确定，`lintRoutes` 专门为此报「歧义」 | `routes.ts:458-467` |

**判据要修正一步**：不是"它读写哪个目录"，而是**"权威副本应该在哪"**。图片是网关的一个端点能力，网关全局单例 → 图片全局；标记落在 profile 上是走错了门。

顺带两处假陈述：

- `mcp.ts:118` 的工具描述写默认保存目录是 `~/.workbuddy/wb-switch/images`，实际是 `~/.wb-switch/targets/<活动目标>/images`（`mcp.ts:152`）——文案错，路径也错，而且错的方向正是「绑在当前目标上」。
- 更直白地说：`paths.ts:32` 的模块级默认值是 `let activeTargetId = 'workbuddy'`，而 MCP 进程从不调 `setActiveTarget`（`mcp.ts:21-27` 只 import 了 `dataDir` 和 `resolveRootArg`）→ **`generate_image` 的图恒定落在 `targets/workbuddy/images`**。这不是比喻，是字面意义上「图片属于 WorkBuddy」。

### 2.6.3 正确的分层：定义全局，投递随目标

```
全局：接入源 ──→ 图片路由（sourceId + model）──→ 网关 /v1/images/*
                     │
目标：只是「把这个别名写进配置」这一步随目标
      WorkBuddy：models.json 里一条 supportsImages 条目（buildGatewayModels，routes.ts:518-521）
      Codex / Claude：今天不支持图片，不写；将来支持了由各自 adapter 决定怎么表达
```

这跟「源是全局、怎么投递随目标」完全同构：**能力定义在全局，交付格式由目标适配器决定**。图片不特殊。

### 2.6.4 要改的 6 处

| # | 现状 | 问题 | 改法 |
|---|---|---|---|
| 1 | 标记写在 Profile（`api:'images'`） | 跨目标要标 N 次，且是唯一把图片拖进目标区的东西 | 标记上移到全局 `Source`（`imageModels?: string[]`），GUI/CLI 都改读写 `sources.json` |
| 2 | 路由后端 `{profile, model}` 无 `sourceId` | 切目标后靠 readdir 猜，同名源歧义 | `addImageRoute` 落 `{sourceId, model, profile: src.label}`，走 `resolveBackends` 的源管理层分支（`routes.ts:397-414`），完全不碰 profile |
| 3 | 图片页在目标区导航 | 切目标后 MCP/网关/路由三块"跟着变"，其实没变，误导 | 移到全局区，与「接入源」并列 |
| 4 | 图片探活的健康键加了 `${getActiveTargetId()}/`（`image-cli.ts:151,154`） | 全局端点被记成 per-target 健康，切目标即丢失 | 键改成固定命名空间 `image/<源>/<模型>`（已做）；这是我上一轮修跨目标串台时顺手统加的，对图片来说是错的 |
| 5 | `mcp.ts:118` 描述里的默认目录 | 假陈述 | 改文案为 `~/.wb-switch/images` |
| 6 | 生图落盘用 `dataDir(root)/images`（`mcp.ts:152`），而 `dataDir` = `targets/<活动目标>` | 图片产物被写进某个目标目录，切目标就"换了相册"，且目标未安装时目录语义奇怪 | 改成 `wbSwitchHome()/images`（全局）；已有文件不搬，只换新路径 |

**迁移**（幂等、失败不阻塞，照 `ensureMigration` 的写法）：遍历各 `targets/<id>/profiles/*.json`，把带 `api:'images'` 的条目按 `sourceId`（缺省用 `baseUrl` 归并）写进对应 `Source.imageModels`；`api` 字段留在原地不删（旧版本回退不受影响）。

> **P0 的边界（已实现部分）**：只改了键与落盘路径，**没改探活缓存文件的位置**——它仍是 `targets/<活动目标>/health.json`（`probe.ts:48`）。键稳定后不会出现"同一端点在两个目标下各一个键"，但换目标后首次打开仍是空表。要做到彻底全局，得给 probe 一个跨目标缓存文件，列 P2。

### 2.6.5 一条边界：不要把图片塞进目标适配器

既然投递随目标，很容易顺手把"图片"做成 `TargetAdapter.supportsImages` 再让 service 去分支——**不要**。今天只有 WorkBuddy 写图片条目，是因为只有它读 `models.json`，不是因为"图片是 WorkBuddy 的特性"。写成 `adapter.supportsImages` 会重新把全局能力绑到一个目标上，等于绕一圈回到现在的错误。

正确做法：`buildGatewayModels` 按 `r.kind === 'image'` 产出条目（已有），投递格式由 adapter 的 `writeModels` 统一处理，图片不需要任何特判。

真正需要"随目标"的是另一件事：**MCP 服务的安装位置**。现在 `mcpJsonPath()` 硬编码 `~/.workbuddy/mcp.json`（`cli-install.ts:139-141`），这等于"图片工具只装给 WorkBuddy"。如果将来 Codex/Claude 也吃 MCP，该改的是这里——按客户端各写一份 MCP 配置——而不是给图片加能力位。这条列进 P2，不阻塞今天。

---

## 三、源 → 目标工具的映射

### 3.1 映射链（清晰，保留）

```
客户端协议 (TargetAdapter.protocol)
      ↓
decide()  ← 源协议集 + 规则表
      ↓
native      → 直连，body 原样
convertible → 按 planPath 逐跳改 body
blocked     → 当后端失败，走既有 fallback
      ↓
deriveProtocolUrl()  端点改写
      ↓
上游
```

关键设计：**模型组 / 路由 / 顺序调度完全不感知协议**，只看到"用这个源"（`select.ts:4-5` 注释）。这个分层是对的——协议是"怎么说话"，调度是"用谁说"，两件事不该耦合。

### 3.2 类型面不一致

`TargetAdapter.protocol` 是 `'chat' | 'responses' | 'anthropic'`（`targets/types.ts:55`），**排除了 gemini**；而 `WireProtocol` 是四值。

这其实**间接证明了 gemini 没打通**——连目标工具侧都不认为客户端会说 gemini。但两个类型各写一遍，新增协议时编译器不会提醒。

**方案**：`TargetAdapter.protocol: Exclude<WireProtocol, 'gemini'>`（或将来加协议时自动收窄）。让"哪个协议能给客户端用"只在一处声明。

### 3.3 架构意图 vs 实现脱节

`targets/types.ts:56-63` 的注释：

> 决定「追加」的语义与「是否同步」的判定方式——这是工具间的本质差异，**不允许上层用 `if (id === 'xxx')` 硬编码**。

但 `gui/service.ts` 里有 6 处：

| 行 | 判断 | 本该由谁承担 |
|---|---|---|
| 325 | `isWorkbuddy` → 配置文件路径与存在性 | `adapter.configPath()` / `installed()` |
| 500 | `target.id === 'workbuddy'` → 从哪取快照 | `adapter.readCurrent()` |
| 786 | 备份哪个文件 | `adapter.configPath()` |
| 812 | 还原到哪个文件 | `adapter.configPath()` |
| 866 | 自检读哪个配置 | `adapter.readState()` |
| 984 | 协议代理是否可用 | `adapter.supports.protocolProxy` |

**根因**：`TargetAdapter` 缺两个能力——① "读当前配置状态（存在/为空/内容）"的统一入口，② "我支持哪些 GUI 功能"的标志位。缺了，上层只能自己按 id 猜。

`sync.ts:33` 的 `target.selection === 'multi' && target.id === 'workbuddy'` 是同一个信号：**multi 语义自己就能表达"读全量"**，不需要再叠一个 id 判断。

**方案**：

```ts
// TargetAdapter 新增
/** 读当前生效配置的统一入口（区分"文件不存在"与"空配置"） */
readState(): { exists: boolean; models: ModelEntry[] } | null;

/** GUI 能力标志：替代上层 id 判断 */
readonly ui: TargetUiHints;
```

```ts
// TargetInfo 新增（随 overview 传给渲染层）
export interface TargetUiHints {
  configFileLabel: string;        // 'models.json' | 'config.toml'
  multiModel: boolean;            // = selection === 'multi'
  supports: {
    protocolProxy: boolean;       // 仅 WorkBuddy
    reasoningEffort: boolean;     // 仅 Codex
  };
  /** 空状态文案（"保存当前配置为快照" vs "把某个模型设为当前"） */
  emptyStateText: string;
  /** 切换动作的措辞 */
  switchVerb: string;
}
```

这样前端不再需要知道"谁是 WorkBuddy"。

---

## 四、GUI 重设计

### 4.1 问题诊断（按根因排序）

#### ① 命名碰撞：「源」指两个实体 —— 最高优先级，零代码风险

| 导航 | 实体 | 数据位置 | 语义 |
|---|---|---|---|
| **源**（`index.html:88`，`view-sources`） | **Profile 快照** | `~/.wb-switch/targets/<id>/profiles/*.json` | 一份完整的模型配置副本，切换单位 |
| **上游源**（`index.html:93`，`view-upstream`） | **Source 接入源** | `~/.wb-switch/.../sources.json`（全局唯一） | 地址 + 凭据 + 协议能力，跨目标共享 |

空状态文案已经把矛盾暴露到台面上（`index.html:112`）：

> 「源 = 一份完整的 models.json 快照」

**这就是你困惑的直接来源**：你去"源"tab 里找"共用源"的操作，但那个 tab 管的是快照；真正管接入源的是另一个 tab，而它叫"上游源"。两个 tab 都自称"源"，用户无法建立正确的心理模型。

#### ② 导航扁平，作用域不可见

8 个 tab 平铺在同一行（`index.html:87-97`），但它们的**数据作用域完全不同**：

| tab | 作用域 |
|---|---|
| 源（快照）、备份、自检、**转换规则** | **当前目标** |
| 上游源、图片 | **全局**（图片被错放在目标区，见 §2.6） |
| 模型组、导入 | 当前目标（但含全局引用） |

用户看到的是 8 个平级按钮，**没有任何视觉线索说明"切目标后哪些会变"**。这是"两类内容混杂"的结构性来源。

#### ③ 目标差异泄漏到渲染层

`app.js` 4 处：

- `504-506`：`isWb` → 协议转换代理按钮显隐
- `605`：`target?.id === 'workbuddy' ? 'models.json' : ...`
- `607`、`622`：模型计数与描述文案

#### ④ 后端目标差异泄漏（见 §3.3）

#### ⑤ 功能缺口：绑定操作没接

上一轮已确认：`bindModelsGui` → `wb:bindModels` → `api.bindModels` 全链路通，**渲染层从未调用**。`getBindingsGui()` 只读展示，形成了"能看到跨目标绑定、但改不了"的尴尬。

### 4.2 设计原则：**按权威副本决定位置**

一条判据，适用于任何新功能：

> **这个功能的权威副本应该在哪？**
> - 该目标自己的一份完整配置（快照/规则/组合/备份）→ `targets/<id>/` → 目标区
> - 上游的事实、共享的运行时（接入源/网关/图片路由）→ 全局区

注意措辞：是**应该在哪**，不是**现在碰巧读写哪**。这两者会不一致，图片就是反例（§2.6.2）——标记写在 profile 里，但它的权威副本应该在全局源上。照"当前读写哪"去判断，会把一个实现瑕疵固化成架构结论。

举例：

- 模型组：配置存 `targets/<id>/combos.json` → **目标区**（虽然成员引用全局接入源）
- 转换规则：应下沉到 `targets/<id>/rules.json` → **目标区**（现状是全局文件，属待迁移项，见 §2.5）
- 图片：路由存 `gateway/routes.json`、标记应存全局源 → **全局区**（上一版写成 `targets/<id>/image.json` 是错的，代码里没有这个文件，见 §2.6）

### 4.3 信息架构

```
┌──────────────────────────────────────────────────────────────┐
│  wb-switch            [● WorkBuddy ▾]  ← 目标切换器（强作用域） │
├──────────────────────────────────────────────────────────────┤
│  全局                                                        │
│  ┌──────────┬──────────────┬──────────────┐                  │
│  │ 接入源   │ 图片         │ 网关设置     │  ← 不随目标变化   │
│  └──────────┴──────────────┴──────────────┘                  │
│                                                              │
│  WorkBuddy 配置                              ← 作用域标题     │
│  ┌──────────┬──────────┬──────────┬──────────┬──────────┐   │
│  │ 配置快照 │ 转换规则 │ 模型组   │ 备份 自检│ 导入     │   │
│  └──────────┴──────────┴──────────┴──────────┴──────────┘   │
└──────────────────────────────────────────────────────────────┘
```

> **两处位置调整**（相对上一版）：
> - **转换规则 从全局区 → 目标区**（理由见 §2.5）
> - **图片 从目标区 → 全局区**（理由见 §2.6）
>
> 两者方向相反，但判据是同一条：规则是"这个工具允不允许"，图片是"网关上有没有这个端点"。
> 视觉上要让人一眼看出"这条规则是给 WorkBuddy 的，切到 Codex 就看不到它了；而图片切到哪儿都一样"。

> 图片页现状已经混装了 MCP 接入 + 网关启停 + 图片路由（`index.html:275-330`），搬进全局区几乎不用改内容，只改位置。
> 全局区 3 项还是 2 项（把网关设置并进图片页）可以后定；**作用域判定不受影响**，两项都是全局。

三处关键改动：

1. **改名**（零风险，收益最大）：
   - 「源」→ **「配置快照」**（或「模型配置」，看你想强调"可切换"还是"内容"）
   - 「上游源」→ **「接入源」**
   - 两处副标题互相指认："接入源是上游地址与凭据，可被多份配置快照共用"
2. **分组**：全局区 / 目标区之间加分隔 + 目标区标题带当前目标名。切换目标时标题跟着变，用户立刻理解"这部分变了"。
3. **切换目标只重载目标区**：全局区数据不重载，用"没变"这个事实强化作用域认知。

> 关于改名的反对意见：有认知迁移成本。但当前"两个 tab 都叫源"的成本更高——它让用户建立错误模型，且每次都要重新解释。建议加一期过渡：tab 上加小字副标题，一个版本后去掉。

### 4.4 模块划分与目录组织

**判定边界**：公共 = 只依赖 `ModelEntry[]` / `Source` / `TargetUiHints`；特有 = 依赖"某个目标的具体配置格式或语义"。

```
src/gui/renderer/
  index.html
  app.js                      # 引导 + 视图路由 + 全局事件委托（目标：<800 行）
  core/
    api.js                    # call() 包装、错误横幅、toast、统一错误文案
    state.js                  # overview / target / detail（单一 store，只读导出）
    dom.js                    # esc / qs / html 模板标签等纯函数
    target-hints.js           # ★ 目标差异唯一出口：读 hints，禁止判断 id
    components/
      model-editor.js         # 模型编辑（新建/编辑快照共用，已有，抽取）
      model-picker.js         # 从网关/远端拉模型的面板（已有，抽取）
      empty-state.js
      confirm-dialog.js       # 危险操作二次确认（切换/删除/还原统一走这里）
      protocol-chips.js       # ★ 协议标记展示（native/convertible/blocked + 来源）
  views/
    global/
      sources.js              # 接入源（原 upstream）：列表/详情/嗅探/协议/被引用位置
      image.js                # 图片：MCP 接入 / 网关启停 / 图片路由 / 试一张 / 源内图片模型
      settings.js             # 网关端口、代理、主题
    target/
      profiles.js             # 配置快照（原 sources）：列表/详情/切换/导出
      rules.js                # 转换规则（按当前目标读写）+ 支持矩阵
      combos.js
      backups.js
      doctor.js
      import.js
```

**加载方式**：保持**无构建、无框架**，用 classic script 按顺序引入 + 单一命名空间。

```html
<script src="core/dom.js"></script>
<script src="core/api.js"></script>
<script src="core/state.js"></script>
<script src="core/target-hints.js"></script>
<script src="core/components/model-editor.js"></script>
...
<script src="views/global/sources.js"></script>
<script src="app.js"></script>   <!-- 最后，负责 boot -->
```

```js
window.WB = { core: {}, components: {}, views: {} };
```

**为什么不拆成 ES modules**：渲染层通过 `file://` 加载，`<script type="module">` 会被 CORS 拦（origin 为 `null`），要绕就得关 `webSecurity` 或上自定义协议——为拆分付这个代价不值。而 `scripts/build-gui.mjs:29-35` 的 `copyDir` **已经递归拷贝**，多文件零构建成本。

**为什么不用框架**：无构建是这个项目的资产。`build-gui` 只做"拷贝 + 转译 TS"，引入框架就要引入打包器，工具链复杂度翻倍，而界面只有 8 个视图。

### 4.5 目标差异的唯一出口

**前端规则**：`views/` 与 `components/` 一律不得出现 `target.id ===`／`'workbuddy'` 字面量。需要差异时，只从 `core/target-hints.js` 取。

```js
// core/target-hints.js
export const hints = () => window.WB.state.overview.target.ui;
// 用法
if (hints().supports.protocolProxy) show(protocolBtn); else hide(protocolBtn);
el.textContent = `${hints().configFileLabel} · ${count} 个模型`;
```

可加一条 lint 检查（CI 或 `npm test` 里一个 grep 断言）保证不回退：

```
grep -n "id === 'workbuddy'\|id === 'codex'" src/gui/renderer/views src/gui/renderer/core/components && exit 1
```

**后端规则**：`service.ts` 不得出现 `getActiveTargetId() === 'workbuddy'`。差异进 `TargetAdapter`（§3.3）。

### 4.6 三条关键交互流程

#### 流程 A：让两个工具共用同一接入源

现状：**做不到**（没有绑定入口）。目标形态：

```
接入源详情
  ├─ 基本信息：baseUrl / masked key / 协议 chips / 嗅探时间
  ├─ 被引用的位置  ← 新增
  │    ├─ WorkBuddy › 生产配置 › deepseek-chat     [重新绑定…]
  │    └─ Codex     › 主力     › deepseek-chat     [重新绑定…]
  └─ 操作：编辑 / 嗅探 / 锁定协议 / 删除（有引用时二次确认）
```

- "被引用位置"数据源：`getBindingsGui()`（已实现，遍历所有 target）。
- "重新绑定"调 `bindModelsGui(profileName, [modelId], sourceId)` —— 注意它**只作用于当前目标的快照**，所以要按 `target` 分组，切到对应 target 才能改。这一点必须在 UI 上说清，否则用户点了没反应会困惑。
- 首次绑定的入口：在快照的模型编辑里，模型行加"接入源"下拉，默认"从 URL 推导"。

**关键判断**：`bindModelsGui` 缺 `target` 参数是**设计选择**（只改源快照，不碰目标配置文件）。如果要支持"跨目标一次绑定"，需要新增一个明确的批量接口（`bindModelsAcrossTargets`），而不是偷偷改签名——因为"改别的目标的快照"应该有独立的心智模型。

#### 流程 B：新增接入源

```
添加接入源
  ├─ baseUrl + apiKey
  ├─ [✓] 自动嗅探协议（默认开）
  └─ 保存 → 嗅探结果以 chips 展示
         chat ✓ 原生 | responses ? 未确认 | anthropic ✗ 不支持 | gemini — 暂不可用
         每个 chip 可点开看依据（指纹 / 探测状态码 / 观测次数）
```

`gemini` 必须显示为"暂不可用"而不是"不支持"——前者是我们没打通，后者是上游没有。这个区分对用户判断很重要。

#### 流程 C：切换目标

```
切换目标
  → 全局区不动（接入源/图片/网关的数据没变；图片路由不跟着换，它本来就跟目标无关）
  → 目标区全部重载（配置快照/转换规则/模型组/备份/自检/导入），标题更新为新目标名
  → 转换规则要跟着换：Codex 下看到的是 Codex 的规则，不是 WorkBuddy 的
  → 若新目标未安装：目标区显示"未检测到 xxx"，并禁用写操作（但全局区照常可用）
```

最后一条尤其重要：**未安装的目标也应该能配置快照**（提前准备好，等装了就能用），只是不能"切换"。现在的 `installed` 已经区分了，但 UI 上没有把这个区分表达出来。

### 4.7 明确不做的

| 不做 | 理由 |
|---|---|
| 引入 React/Vue | 无构建是资产；8 个视图不值得上打包器 |
| 拆 ES modules | `file://` + CORS，代价不匹配收益 |
| 协议粒度下沉到模型级 | 无观测证据，会波及全部选路调用点 |
| 给 gemini 临时拼转换器 | 端点含 model 段，需要独立设计，不是加 converter 能解决 |
| 把「配置快照」概念取消、统一叫源 | 会丢掉"切换单位"这个核心心智模型，且破坏历史数据兼容 |

---

## 五、调整清单

### P0 — 零/低风险，先做

| # | 调整 | 位置 | 风险 |
|---|---|---|---|
| 1 | 导航改名：「源」→「配置快照」，「上游源」→「接入源」；两处副标题互相指认 | `index.html:88,93` + 空状态文案 | 无（纯文案） |
| 2 | `TargetInfo` 加 `ui: TargetUiHints`；前端 4 处 id 判断改读 hints | `targets/types.ts`、`app.js:504-622` | 低 |
| 3 | 新增 `DELIVERABLE` 常量；`judgeSource` 对 gemini 判 blocked + 明确文案；UI chip 显示"暂不可用" | `sources/protocol.ts`、`select.ts`、`protocol-chips` | 低（会改变 gemini 的判定结果，但当前该结果本就是错的） |
| 4 | `TargetAdapter.protocol` 改用 `Exclude<WireProtocol,'gemini'>` | `targets/types.ts:55` | 无（类型收窄） |
| 5 | **收口规则判定**：抽 `pickRule(rules, from, to, ctx)`，`canTranslate` 与 `decide.ruleAllows` 都改为调它 | `translate/rules.ts`、`translate/decide.ts` | 低（纯重构，行为不变；有现成测试兜底） |
| 6 | **删掉 `scope.kind='client'` 死代码**（类型 + 两处展示文案） | `rules.ts:32`、`sources-gui.ts:117`、`sources-cli.ts:253` | 低（它本来就不生效） |
| 7 | **图片页从目标区移到全局区**（纯位移，内容不动）；`mcp.ts:118` 默认目录文案改为 `~/.wb-switch/images`；生图落盘改 `wbSwitchHome()/images`；图片探活健康键去掉 `${getActiveTargetId()}/` 前缀 | `index.html:95`、`mcp.ts:118,152`、`image-cli.ts:151,154` | 低（页面本身已是全局内容，见 §2.6） |

### P1 — 结构性

| # | 调整 | 位置 |
|---|---|---|
| 7 | `TargetAdapter` 加 `readState()` + `ui`；service.ts 6 处 `isWorkbuddy` 下沉 | `targets/types.ts`、`targets/*.ts`、`service.ts:325,500,786,812,866,984` |
| 8 | 修 `sync.ts:33` 的双重判断（`selection === 'multi' && id === 'workbuddy'` → 只靠 `selection`） | `targets/sync.ts` |
| 9 | **规则下沉**：`translateRulesFile()` → `targets/<id>/rules.json`；`readRules(targetId)`；旧全局文件迁移；`server.ts:393` 与 GUI 按入口协议/当前目标取规则；`supportMatrix()` 加 target 参数 | `paths.ts:135`、`translate/rules.ts`、`gateway/server.ts`、`gui/sources-gui.ts` |
| 10 | 渲染层按 `core/` `views/global/` `views/target/` 拆分；classic script + `window.WB` 命名空间 | `src/gui/renderer/` |
| 11 | 导航两级化（全局 3 项 / 目标 5 项）+ 切换目标只重载目标区 | `index.html`、`app.js` boot/poll |
| 12 | **图片全局化**：`Source.imageModels` 承接标记（含迁移）+ `addImageRoute` 落 `sourceId` 而非 `profile` | `sources/types.ts`、`image-gui.ts:433,447`、`image-cli.ts:237,128`、`gateway/routes.ts` |
| 13 | 加回归断言：渲染层与 service 不得出现 target id 字面量 | `tests/` |

### P2 — 功能补全

| # | 调整 | 依赖 |
|---|---|---|
| 14 | `SourceView` 加 `usage`（被哪些 target/profile/model 引用） | 复用 `getBindingsGui` |
| 15 | 接入源详情加"被引用的位置" + "重新绑定…" | 14、`bindModelsGui` |
| 16 | 模型编辑行加"接入源"下拉（默认从 URL 推导） | `bindModelsGui` |
| 17 | 规则卡片加「同步到其它工具」（缓解多跳共用边要配两份） | 9 |
| 18 | `Source.endpointOverrides`（按协议端点覆盖） | 无，但等真实需求 |
| 19 | `preferredProtocol` → `pinnedProtocol` 改名 + 迁移 | 需你决定 B1/B2 |
| 20 | MCP 安装位置按客户端适配（`mcpJsonPath()` 硬编码 `~/.workbuddy/mcp.json`） | 等真的有第二个吃 MCP 的目标 |
| 21 | 探活缓存跨目标（`probe.healthFile` 仍是 `dataDir/health.json`）；键已稳定，文件还没 | 无，等有人真看「自检」里的图片健康 |

---

## 六、落地步骤

### 第 1 步：命名与作用域（半天，可独立发版）

1. `index.html` 改 3 处文案 + 空状态文案。
2. 导航加分组分隔：全局区 **3** 项（接入源、图片、网关设置）/ 目标区 **5** 项（配置快照、转换规则、模型组、备份·自检、导入），目标区标题写当前目标名。
3. **验收**：手动走一遍——新用户能否在不看文档的情况下说出"接入源"和"配置快照"的区别。这是唯一的验收标准，不要用"改完了"代替。

### 第 2 步：hints 收口（1 天）

1. `TargetUiHints` 定义 → 三个适配器各自实现 → `TargetInfo` 带上。
2. `app.js` 4 处改读 hints。
3. **验收**：`grep -c "id === 'workbuddy'" src/gui/renderer/` = 0，且切换三个目标时按钮/文案都正确。

### 第 3 步：gemini 收口（半天）

1. 新增 `DELIVERABLE`，`judgeSource` 加分支。
2. `protocol-chips` 区分"暂不可用"与"不支持"。
3. **验收**：造一个 baseUrl 为 `generativelanguage.googleapis.com` 的源，嗅探后 UI 应显示 gemini 为"暂不可用"，且 `protocolDiagnostics('gemini')` 里它不在 native 组。补一条测试断言。

### 第 3·5 步：图片全局化（1 天，可独立发版）

P0 部分（纯位移 + 文案）可以先做，真正的工作量在把标记从 profile 搬到源：

1. `Source` 加 `imageModels?: string[]`；`markImageModel` 改读写 `sources.json`（`image-gui.ts:433`、`image-cli.ts:237`）。现有断言 `tests/image.mjs:132-145` 直接读 `profiles/183.json` 的 `api` 字段，要同步改成读源文件——**这条断言不改，等于没测**。
2. 迁移：遍历各 target 的 `profiles/*.json`，把 `api:'images'` 的条目按 `sourceId`（缺省按 baseUrl 归并）并入对应源；`api` 字段不删，旧版本回退不受影响。
3. `addImageRoute` 落 `{ sourceId, model, profile: src.label }`（`image-gui.ts:447`、`image-cli.ts:128`），列表展示改读 `sourceId`。
4. **验收（两条，必须都做）**：
   - 在 WorkBuddy 下标好一个图片路由，切到 Codex 再看图片页，路由与标记都还在、`image gen` 仍能出图；
   - 同一接入源被两个目标引用时，标记一次两边都可见。
5. **反向验证**：把 `addImageRoute` 改回写 `{profile, model}`，上面第 1 条应失败（跨目标解析靠 readdir 顺序猜）。

### 第 4 步：规则判定收口（半天，纯重构）

1. 抽 `pickRule(rules, from, to, ctx)`，`canTranslate` 与 `decide.ruleAllows` 都改为调它。
2. 删 `scope.kind='client'`（类型 + 两处展示文案）。
3. **验收**：`grep -c "function ruleAllows" src/` = 0（已并入 `pickRule`）；现有转换/规则测试全绿，且**行为零变化**——这一步只允许重构，不允许改语义。
4. 反向验证：临时把 `pickRule` 的 `source` rank 改成 1，应有用例失败。否则说明测试没覆盖 scope 优先级。

### 第 5 步：规则下沉（2 天，含迁移）

1. `translateRulesFile()` → `targets/<id>/rules.json`；`readRules(targetId?)`，缺省参数走旧全局文件（过渡期兼容）。
2. 迁移：读旧 `translate/rules.json`，按 `from` 域或 `clientId` 落到各 target；global 规则复制到所有 target（保守，保持行为不变）。迁移要幂等、失败不阻塞（照 `ensureMigration` 的写法）。
3. `gateway/server.ts:393` 改为 `readRuleTable(targetOf(clientProtocol))`；`supportMatrix()` 加 target 参数。
4. **验收**：给 Codex 禁用 `responses→chat`，WorkBuddy 的同名规则不受影响；两边各跑一次真实转发确认。
5. **反向验证**：把 `readRuleTable` 硬编码回全局，上面这条断言应失败。

### 第 6 步：service 下沉（1-2 天）

1. adapter 加 `readState()`。
2. 6 处 `isWorkbuddy` 逐个替换，每改一处跑一次 `npm test`。
3. **验收**：`grep -c "=== 'workbuddy'" src/gui/service.ts` = 0；三个目标的备份/还原/自检/快照创建行为不变（现有测试覆盖）。

### 第 7 步：渲染层拆分（2-3 天，纯搬运）

1. 先建 `window.WB` 命名空间与 `core/dom|api|state`，把纯函数搬过去。
2. 再按 view 逐个搬，**每搬一个跑一次 GUI 冒烟**（用上一轮那套 Electron 探针：`show:false` + 真实 preload + `dist/gui/service.js` 注册 handler）。
3. **验收**：拆分前后对同一份数据，`document.body.innerText` 的关键片段完全一致。以文本比对代替截图，可靠且可自动化。

### 第 8 步：绑定入口（2 天）

1. `SourceView.usage`（复用 `collectAllSnapshots`）。
2. 接入源详情"被引用的位置"（只读）。
3. 接 `bindModelsGui`：先在模型编辑行加下拉（单目标），再考虑跨目标批量。
4. **验收**：让 WorkBuddy 和 Codex 各有一份快照引用同一个接入源，改 Key 后两边都生效——这就是"共用源"的端到端证明。

---

## 附：四个问题的直答

**源应支持多协议吗？** 应该，且已经支持得不错；但 `gemini` 是"能标记、判为原生、送不到"的假支持——虽然当前不可达（网关无入口、无目标说 gemini），但 UI 在说假话，必须收口。协议能力的可信度分级与"无标记按 native 放行"这两个设计要保留。

**GUI 为什么会让人觉得"不支持共用源"？** 主因是**命名**——「源」tab 管的是配置快照，「上游源」tab 才管接入源，两个都叫源。次因是**绑定操作没接线**（后端全通，前端没调用）。再次是导航扁平导致作用域不可见。三者都不是架构缺陷。

**转换规则该全局还是随工具？** **随工具。** "能不能转"是技术事实，全局唯一；"允不允许转"是策略，属于每个目标自己的判断。现状是全局的，但那是**做了一半的产物**——`scope.kind='client'` 这个维度存在却没接线（建不出、两处判定都不认），不是"设计上应该全局"。改法是把规则文件下沉到 `targets/<id>/`，判定时用入口协议反查 target（今天 1:1），并先把两份规则判定收口成一份。

**图片该归谁？** **全局。** 路由在 `gateway/routes.json`、网关全局单例、`/v1/images/*` 与客户端协议无关、MCP 服务是客户端级。连唯一的例外都是错的：标记写在 Profile 里（要按目标重复标）、路由后端没有 `sourceId`（靠 readdir 猜）、生图落在 `targets/<活动目标>/images`（切目标换相册）。改法是把标记上移到 `Source.imageModels`、路由后端落 `sourceId`、落盘改 `~/.wb-switch/images`、页面搬进全局区；**投递**仍随目标（WorkBuddy 写成 `supportsImages` 条目，其它目标不支持就不写），但不要把"图片"做成 `TargetAdapter` 的能力位——那等于绕一圈又把它绑回某个目标。
