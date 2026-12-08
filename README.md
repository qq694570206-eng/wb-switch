# wb-switch

**模型源切换器 + 本地网关**：把不同的模型网关配置存成一个个「源」，一键来回切换；再多一层本地网关，做同名模型路由、协议翻译和失败转移。

同一套「源 / 模型组 / 网关」可以同时管理 **WorkBuddy**、**Codex**、**Claude Code** 三个客户端。

![主界面](docs/screenshot-main.png)

<sub>左侧是源列表（`●` 为当前生效的那个），右侧是选中源的模型明细；顶部六个页签分「全局」和「当前目标」两类。</sub>

## 它解决什么问题

三个客户端各有一套配置文件，存的都是「网关地址 + API Key + 模型名」：

| 客户端 | 配置文件 |
| --- | --- |
| WorkBuddy | `~/.workbuddy/models.json` |
| Codex | `~/.codex/config.toml` |
| Claude Code | `~/.claude/settings.json` |

平时换一个中转站就得手工改一遍，改坏了客户端还可能起不来。更麻烦的三件事：

1. **同名冲突**：想「183 和 OpenRouter 都提供 `glm-5.3`，谁活着用谁」，配置文件里名字不能重复，只能整个切源
2. **协议不通**：Codex 只会说 `responses`、Claude Code 只会说 `anthropic`，而你手上的中转站大多只有 `chat/completions`
3. **一个源废一天**：某个站点限流了，得手动切走，过几小时再手动切回来

wb-switch 对应给三层解法：**源**（配置快照）→ **网关**（路由 + 翻译）→ **调度**（自动绕过坏后端）。

## 三层结构

```
┌─ 客户端 ──────────────────────────────────────────────┐
│ WorkBuddy (chat)  Codex (responses)  Claude Code (anthropic) │
└───────────────────┬───────────────────────────────────┘
                    │ 都指向 127.0.0.1:7533
┌───────────────────▼───────────────────────────────────┐
│ wb-gateway                                            │
│  ① 协议翻译：anthropic ⇄ chat ⇄ responses（按需逐跳）    │
│  ② 查路由表：别名 → 有序后端链                          │
│  ③ 调度：熔断（秒级）+ 顺序冷却（小时级）                │
└───────────────────┬───────────────────────────────────┘
                    │
        ┌───────────┼───────────┐
     183 源     OpenRouter    Kimi 源 …
```

**源**是上游配置的快照，**模型组**把多个源的模型凑成一个模型用，**网关**负责把它翻译并转发出去。三者可以只用第一层（纯切换、不开网关），也可以全用上。

## 安装

### 桌面应用

| 平台 | 产物 | 说明 |
| --- | --- | --- |
| macOS | `dist-app/wb-switch-<版本>-arm64.dmg` | Apple Silicon（M 系列）。拖进「应用程序」即可。未签名，首次打开需右键「打开」 |
| macOS | `dist-app/wb-switch-<版本>-x64.dmg` | Intel 芯片。同上 |
| Windows | `dist-app/wb-switch-Setup-<版本>.exe` | 安装向导：选目录、建快捷方式、可在「应用和功能」里卸载 |
| Windows | `dist-app/wb-switch-<版本>-portable.exe` | 免安装，双击即用，不写注册表 |
| Linux | `dist-app/wb-switch-<版本>.AppImage` | 加执行权限后运行 |

> macOS 产物名带架构后缀。不带的话两个架构会写到同一个文件名、互相覆盖，
> 最后那个 DMG 看起来「刚打过」，实际架构取决于谁后跑。

```bash
# macOS 装完后解除隔离标记（否则会被 Gatekeeper 拦住）
xattr -dr com.apple.quarantine /Applications/wb-switch.app
```

> 因为是无签名程序，Windows 首次运行可能弹 SmartScreen：点「更多信息 → 仍要运行」。个别杀软会报「可疑的已修改可执行文件」，把所在目录加入信任即可。

### 命令行

```bash
npm install && npm run build && npm run link   # 全局注册 wb-switch 命令
```

## 界面用法

### 第一次使用（三步）

1. 打开 wb-switch，左侧是空的，主区域提示「还没有任何源」
2. 点 **保存当前配置为源**，输入名字（例如 `work`），确定
3. 之后就能在左下角随时点另一个源 → **切换到此源**

「保存当前配置」= 把磁盘上现有的配置原样存成一份快照，不改动任何东西。

### 页签

顶部从左到右六页，前两个是**全局页**（不随目标工具切换变化），后四个属于**当前目标**：

| 页签 | 归属 | 内容 |
| --- | --- | --- |
| **图片** | 全局 | 图片路由与生图（走网关，与 chat 模型共用调度） |
| **源** | 当前目标 | 源列表与详情、切换、编辑、对比 |
| **备份** | 当前目标 | 手动备份、还原、已删源的保留副本 |
| **模型组** | 当前目标 | 组合成员编排、备用链、调度策略、模型状态 |
| **自检** | 当前目标 | 配置目录、写入权限、文件结构、指针一致性 |
| **导入** | 当前目标 | 旧版 sources.json、CC Switch |

左下角「目标工具」下拉切 WorkBuddy / Codex / Claude Code，切完源列表、组合、备份跟着换成那个工具的视图，**三套数据完全隔离**。

### 主界面

- **左侧栏**：全部源列表，`●` 绿点是当前源；带「同步」标记表示该源内容与磁盘配置完全一致。源多了用搜索框过滤（按源名 + 网关，`Ctrl+F` 聚焦；`glm5` 能命中 `glm-5.2` 这类去掉 `-` `_` `.` 也能对上的写法）
- **当前源卡片**：显示模型数和网关主机
- **右侧详情**：每个模型一张卡片，含接口地址、API Key（默认脱敏，点眼睛显示、点复制图标复制）、能力标签（工具调用 / 图像 / 推理 / 声明的协议）
- **顶部按钮**：切换到此源、编辑、导出、删除

### 新建源

![新建源：从网关获取模型](docs/screenshot-fetch.png)

默认走「**从网关获取**」，三种方式并存：

| 方式 | 用法 | 适合 |
| --- | --- | --- |
| **从网关获取**（默认） | 填接口地址 + API Key → 点「获取模型」→ 搜索 / 勾选 → 创建 | 新网关、只想写入其中几个模型 |
| 从当前配置复制 | 把磁盘上现在的配置原样存一份 | 先把现状存下来 |
| 手工填写 | 自己填 id、地址、Key，可加多个模型 | 网关没有 `/models` 接口 |

「从网关获取」的细节：

1. 打开就会**自动带入当前源的地址与密钥**并立刻拉一次列表（也可以点「带入当前源」或自己改）
2. 地址随便填哪种都行：`https://x/v1/chat/completions`、`https://x/v1`、`https://x`，工具统一换成 `/v1/models` 去取；404 时自动换另一种写法重试
3. 列表支持**搜索**（空格分隔多个关键词，如 `deep reason`）、**全选 / 全不选 / 反选**
4. 每行是一个**开关**：勾上=写入，去掉=不要；右上角实时显示「已选 N / 共 M」
5. **只把勾选的模型写进新源**，其余忽略；新模型统一套用「默认能力」
6. 失败时会说明原因：401 密钥无效、404 没有该接口、域名解析失败、连接被拒绝、超时……

> 不需要的模型不用删——它压根不会被写进配置文件。

### 其它界面能力

| 功能 | 位置 / 用法 |
| --- | --- |
| **从模板创建** | 内置 16 家厂商模板（OpenAI / Claude / Gemini / DeepSeek / 智谱 / 通义 / 百度 / 豆包 / Kimi / MiniMax / 零一万物 / 商汤 / 硅基流动 / OpenRouter / Together / Groq），选厂商 → 预填模型 → 填 Key → 刷新 |
| **源对比** | 详情页点「对比」选另一个源，绿色=新增、红色=删除、黄色=字段不同、灰色=一致 |
| **拖拽排序** | 编辑源时拖 `⣿` 手柄调模型顺序，影响配置文件里的写入顺序 |
| **批量操作** | 侧栏 `Ctrl + 点击` 多选源，可批量删除或批量导出到文件夹 |
| **代理** | 状态栏「代理」按钮，支持 HTTP/HTTPS/SOCKS5；留空则读 `HTTP_PROXY` / `HTTPS_PROXY` |
| **暗色模式** | 状态栏 `☀/☾/◐` 三档：跟随系统 / 强制亮 / 强制暗，选择会记住 |
| **系统托盘** | 关窗口最小化到托盘，双击恢复；右键菜单可直接切换源 |
| **备份默认手动** | 切换不再自动归档。手动点「立即备份」或 `wb-switch backup`；想恢复旧行为开 `wb-switch config autoBackup=on` |

### 快捷键

| 按键 | 作用 |
| --- | --- |
| `Ctrl + N` | 新建源 |
| `Ctrl + S` | 切换到当前选中的源 |
| `Ctrl + E` | 编辑当前源 |
| `Ctrl + I` | 导入 JSON 文件 |
| `Ctrl + R` / `F5` | 刷新 |
| `Ctrl + F` | 聚焦搜索 |
| `Delete` | 删除当前选中的源 |
| `F2` | 重命名当前源 |
| `Esc` | 关闭弹窗 |

## 多目标工具：三个客户端一套数据

| 目标 | 配置文件 | 写入形式 | 协议 |
| --- | --- | --- | --- |
| **WorkBuddy** | `~/.workbuddy/models.json` | JSON 数组，可多模型并存 | chat（也认 responses / anthropic） |
| **Codex** | `~/.codex/config.toml` | TOML，一次一个 `model` | responses |
| **Claude Code** | `~/.claude/settings.json` | `env` 段的 `ANTHROPIC_BASE_URL` / `ANTHROPIC_MODEL` | anthropic（`/v1/messages`） |

Codex 和 Claude Code 都是「单选」语义——配置文件里一次只有一个模型名，所以它们只关心「当前选中的那一个」。WorkBuddy 是数组，可以同时挂多个。

```bash
wb-switch targets              # 查看全部目标工具与当前项
wb-switch targets use codex    # 切到 Codex
wb-switch --target claude list # 临时指定（不改全局设置）
```

**数据完全隔离**：每个目标有自己的源库、组合、备份和激活状态。但**上游源是全局共享的**（`~/.wb-switch/sources/sources.json`）——同一个中转站不需要在三个目标里各配一遍。

### Codex 接自定义网关

Codex 只支持 `wire_api = "responses"`，而多数中转站只有 `/v1/chat/completions`。网关做协议翻译，所以任意 chat 上游都能给 Codex 用：

- 请求：`/v1/responses` → 翻译成 `messages` 后打上游 `chat/completions`
- 响应：上游 chat 结果 → 还原成 `output[]`（含正文 / 推理 / 工具调用）
- 流式：chat 的 delta chunk → responses 的 `response.output_text.delta` 等事件
- 工具调用：responses 的扁平 `tools` ↔ chat 的 `tools[].function`、`tool_calls`

切到 Codex 后 `wb-switch use <源或组合>` 会：

1. 把 `model` / `model_provider` 指向 wb-switch 网关
2. 写入 `[model_providers.wb-switch]`（`wire_api = "responses"`）
3. **只定点改这几处**，你原有的 `mcp_servers` / `notify` / 注释全部保留

### Claude Code 接自定义网关

Claude Code 走 `anthropic` 协议。网关的 `/anthropic` 入口接收 `/v1/messages`，上游是 chat 时由转换器接手，是 responses 时也能接：

```json
{
  "env": {
    "ANTHROPIC_BASE_URL": "http://127.0.0.1:7533/anthropic",
    "ANTHROPIC_AUTH_TOKEN": "wb-switch-local",
    "ANTHROPIC_MODEL": "<当前选中的模型名>"
  }
}
```

同样只改 `env` 里这三项，`permissions` / `mcpServers` / 其它设置一律保留。

## 协议映射

上游说哪种协议，由「源」来声明；没声明也能跑（按 URL 猜 + 实际探测）。

**六层取值，取第一个非空、不做合并**：

```
成员级 protocols  >  模型级 modelProtocols  >  wireProtocol  >  源级协议  >  URL 证据  >  未声明（透传）
```

| 概念 | 存在哪 | 说明 |
| --- | --- | --- |
| `Source.modelProtocols[模型]` | 全局源 | 这个模型该用哪种协议（跨目标共享） |
| 成员 `protocols` | 组合 | 强覆盖，成员说啥就是啥 |
| `wireProtocol` | 源 | 整个源的默认协议 |
| URL 证据 | — | `/v1/messages` → anthropic，`/responses` → responses，其余 → chat |

**声明是可选优化**，不写也能切。要补的话：

```bash
wb-switch protocol-fill                                    # 预览：按 URL 端点推断
wb-switch protocol-fill --apply                            # 写回（写前自动备份）
wb-switch protocol-fill --profile 183 --set chat           # 显式声明某源统一用 chat
```

只补**有 URL 证据**的模型（如 `/v1/chat/completions` → chat）；裸域名的源（如 `https://api.moonshot.cn`）推断不出来，会列在「跳过」里让你用 `--set` 显式声明——它宁可不动，也不猜错。

转换在网关里逐跳完成，回程沿调用链**倒序**还原。降级终点必须换协议（不会拿 anthropic 的 body 去打 chat 端点），否则会出现「请求通了但回复是空的」。

## 网关：路由 + 调度

WorkBuddy 的 `models.json` 不允许两条配置叫同一个模型名。想「183 和 OpenRouter 都提供 `glm-5.3`，谁活着用谁」时，只能整个切源。网关把这个问题挪到本地解决：

```
客户端 ──(配置固定指向本地网关)──▶ wb-gateway(127.0.0.1:7533) ──查路由表──▶ 183 / OpenRouter / Kimi ...
```

- 配置里每个模型名只出现一次（指向网关），**同名冲突天然消失**
- 路由表配置每个别名的**有序后端列表**：第一个失败自动落到下一个
- 独立进程常驻（不依赖桌面应用），macOS 可装 launchd 开机自启

```bash
# 1. 配路由：glm-5.3 优先 183，挂了转 OpenRouter
wb-switch gateway route add glm-5.3 --profile 183 --model glm-5.3 --profile2 openrouter --model2 z-ai/glm-5.3

# 2. 后台启动 + 让客户端指向网关
wb-switch gateway start
wb-switch gateway bind            # 生成名为 gateway 的源并切换过去

# 3. 日常
wb-switch gateway status          # 状态面板（含每后端异常计数）
wb-switch gateway routes          # 看路由表
wb-switch gateway logs            # 请求日志（谁慢了、谁挂了一目了然）
wb-switch gateway lint            # 校验路由引用是否有效
wb-switch gateway install         # macOS 开机自启（launchd + KeepAlive）
```

路由表在 `~/.wb-switch/gateway/routes.json`；换后端 = 改路由表（热加载，即时生效），客户端配置从此不动。

### 失败分类处理

| 失败类型 | 判定 | 处理 |
|---|---|---|
| 瞬时（网络/超时/5xx/408） | 重试 `retry` 次（默认 10，指数退避 500ms 起、jitter ±30%），仍失败切下一个 |
| 速率 429 | 带 `Retry-After` ≤60s → 不重试，冷却该后端至到期 |
| 配额 429 | body 含 quota/balance/余额 等，或 `Retry-After` >60s → 冷却 30min |
| 鉴权 401/403 | 不重试，冷却 60min |
| 客户端 4xx（400/404…） | 不重试，切下一个（不同源模型名不同，可能就对了） |
| **响应无效** | 2xx 但首包是横幅/欢迎语（字节极少）→ 判失败，换后端 |
| 全链耗尽 | 502 + `x-wb-gateway` 诊断头（request_id + 每后端尝试摘要） |

> **2xx 不等于成功**：站点挂着「余额不足」的横幅时也返回 200，早期版本会把它当回答透传给客户端，客户端于是显示「no valid response」，界面上看着像**「用户已取消」**。现在网关做首包体检（`response-shape.ts`），判定无效就按失败处理、换后端、照常记账。

**并发治理**：熔断器（连续 5 次瞬时失败 → open 冷却 30s → half-open 探测 → 恢复；探测失败冷却翻倍封顶 5min）；per-backend inflight 上限 6（超限排队 30s）；全链 60s 预算（`budgetMs` 可调）；客户端取消传播（断开即中止重试与上游请求）。

### 顺序调度（异常分组 + 长冷却）

不进行意图识别时，**严格按 `backends` 数组顺序**依次请求；冷却中的模型直接跳过，避免反复命中已知限流的源。

| 概念 | 语义 |
| --- | --- |
| 连续异常 | 每个**失败请求** `+1`（429 / 限流 / 5xx / 超时）；**成功清零** |
| 异常组 | 连续异常累计满 `groupSize`（默认 10）→ 记 1 组，连续计数归零 |
| 冷却 | 异常组达到 `groupThreshold`（默认 5）→ 该模型暂停 `cooldownMs`（默认 2.5 小时），期间调度跳过 |
| 恢复 | 冷却到期自动重置「连续异常 + 异常组」并重新纳入，按原顺序参与调度 |

- **成功不清组记录、也不解冷却**：只清连续异常；冷却必须走完时长（并发窗口里的个别成功不能洗白 3 组证据）
- **冷却不续期**：冷却期内即使再失败也不延长，固定时长到期即恢复
- **按请求计数**：同一请求的多轮重试只记 1 次，避免阈值被放大 `retry+1` 倍
- **单后端 / 末位后端同样受保护**：错误直接透传客户端，但**照样记账**
- **组内全部冷却**：`503` + `Retry-After`（最短剩余秒），不再逐个打一遍
- **不计入的场景**：400/404（模型名错配）与客户端主动取消不计异常
- 与熔断器**并存**：熔断管秒级/分钟级瞬时抖动，本机制管小时级「这个源今天废了」
- **熔断探测连败升级**：真死的源在熔断循环里打转（open→half-open→失败→open），每个周期只产生 1 次请求级失败，低流量场景永远攒不满组。half-open 探测**连败 3 轮**是强得多的死亡信号（熔断周期都熬过了还是坏）——达到即直接记 1 组，跳过攒组过程进入小时级冷却；探测成功则连败清零
- **状态跨重启保留**：落盘在 `~/.wb-switch/gateway/seq-state.json`（原子写）

调度顺序上，熔断后端是**队尾兜底**而不是被整批剔除——健康的后端排前面，熔断的排最后，全都不可用时才报错。

```json
// routes.json 可选配置（全部有默认值，旧 retry=N 仍兼容）
{
  "retry": 10,                     // 每后端瞬时类重试次数（默认 10）
  "scheduling": "priority",        // priority（严格按序，默认）| round-robin（轮转分摊）
  "budgetMs": 60000,               // 全链时间预算
  "scheduler": {
    "groupSize": 10,               // 连续异常多少次记 1 组
    "groupThreshold": 5,           // 异常组达到多少组进入冷却
    "cooldownMs": 9000000,         // 冷却基准时长（2.5 小时）
    "cooldownJitter": 0.1          // 冷却抖动比例（0.1 → 2.25–2.75h，0 = 关闭）
  }
}
```

状态查看：`wb-switch gateway status`，或 `GET /wb-gateway/stats` 的 `sequence` 与 `backends` 字段。

### 在界面上怎么操作（模型组页）

打开「模型组」页签，从上到下就是完整操作链：

1. **配顺序**：组合卡片里每个模型后面是一条备用链（`源/模型 → 源/模型 …`），链上第 1 个是主用，后面依次兜底
   - 点成员行右侧「＋备用」→ 选源 + 选模型 → 追加到链尾
   - 链上每一段的 `↑` 上移（更优先）、`✕` 移除该后端（至少保留一个）
2. **写进路由**：改完点卡片右侧「追加到当前」，每个成员写成一条网关路由，`backends` 顺序 = 链顺序
3. **调风控参数**：页面顶部「调度策略」卡片直接改「连续异常几次算 1 组 / 几组停用 / 停用多少分钟 / 抖动百分比」，点「保存」写进 `routes.json` 的 `scheduler` 段，**下一个请求即生效**
4. **看谁被停用**：「模型状态」表按源分组，每行显示模型、状态徽章、成功率、最近一次失败原因。
   - 顶部 chips 按状态筛选（正常 / 计数中 / 冷却中 / 熔断 / 已停用 / 无路由），右侧搜索框按模型名或源名过滤
   - 点行展开看详情：连续异常、异常组、剩余冷却、被哪些路由引用、连接/健康计数
   - 行内可直接「恢复」或「停用」
5. **手动解禁**：某个模型想立刻放回调度 →「全部恢复」清空所有异常计数与冷却（网关不在跑时等价于删除 `seq-state.json`）

> 成功率的分母来自健康统计（health），与右侧 `79/95` 是同口径；不要拿它和「连续异常」的计数去凑，那两套计数器各记各的。

## 组合（模型组）

网关解决「同名模型」的路由；**组合**解决「把多个源的模型凑成一个模型用」：

- **组合是一个独立的源**（带 `type: "combo"`），不拆分、不替换现有源
- **组合本身就是一个独立模型**：`use <组合名>` 追加到配置里的只有**一条**条目（id = 组合名，指向本地网关）。客户端里选择、展示、调用的单位都是组合，成员模型**不会**逐个进入客户端
- **成员自由组合，不要求同名**：每个成员 = 一个别名（仅内部标识）+ 按序尝试的多个（源, 模型）后端，例如 `glm-any ← 183/glm-5.3 → Kimi/kimi-k3`
- **失败转移升级**：单后端失败先按 `retry` 重试，仍失败才切下一个源；网关**热加载**路由表，改完即时生效
- **追加模式**：不覆盖当前已选源；后续 `append` 沿用同一规则
- **重名保护**：组合名全局唯一（不能与源/组合重名）；追加时 id 冲突可 `--on-conflict error|skip|suffix`（默认报错，suffix 自动改名为 `id-2`）

```bash
# 1. 创建组合（成员 glm-any：183 优先，失败后转 Kimi）
wb-switch combo create mymix --profile 183 --model glm-5.3 --alias glm-any --profile2 Kimi --model2 kimi-k3

# 2. 再加一个成员（不同名的模型也行）
wb-switch combo add mymix --profile OpenCode --model claude-sonnet-4.5 --alias sonnet

# 3. 选中组合（客户端只多出一个模型「mymix」，当前源条目原样保留）
wb-switch use mymix

# 4. 继续追加别的源（同样不覆盖）
wb-switch append ModelScope --on-conflict skip

# 5. 管理
wb-switch combo list / show mymix / lint
wb-switch combo rm-member mymix sonnet
wb-switch combo remove mymix
```

### 智能路由（可选）

组合默认「严格顺序」：成员链从头试到尾。想按内容自动分流，可以开智能模式：

```bash
# classifier 与 default 都填「别名」：成员 alias，或已存在的路由 alias
wb-switch combo strategy mymix --mode smart --classifier clf --default glm-any --timeout 3000
wb-switch combo strategy mymix --clear      # 恢复严格顺序
```

决策分三段，**越靠前越省钱**：

1. **显式规则**（零成本）：关键词、是否带图、文本长度、是否带工具 → 直接定目标
2. **前置分类模型**：规则判不了时，拿一个小模型问「这条该给谁」，预算 ≤3s（`--classifier` 留空则跳过这层）
3. **兜底**：`defaultTarget` → 第一个成员 → 原顺序链

智能层**只换 `route` 不改 body、不复制执行链**，所以协议翻译、429 处理、熔断照常生效。分类请求是 HTTP 打自己（带 `x-wb-smart-depth:1` 防递归）；图片类请求走 images 端点并包装回 chat 响应。流式请求的分类预算压在开流之前完成，避免首字节空等。

## 图片生成

图片模型与 chat 模型共用同一套源体系（Bearer key、组合、网关调度/熔断/预算全复用），仅端点不同（`/v1/images/generations`、`/v1/images/edits`）。

```bash
# 1. 把源里的某个模型标记为图片模型（写入 api=images）
wb-switch image mark 183 sensenova-u1.5-lite
wb-switch image unmark 183 sensenova-u1.5-lite     # 取消标记
wb-switch image models                             # 列出全部图片模型

# 2. 配置图片路由（多源 fallback 与 chat 路由一致）
wb-switch image route add u1.5-lite --profile 183 --model sensenova-u1.5-lite --profile2 131 --model2 sensenova-u1.5-lite

# 3. 生成 / 编辑（结果含 CDN URL 或落盘路径）
wb-switch image gen u1.5-lite "一只白色海豹宝宝" --size 1024x1024 --format png
wb-switch image edit u1.5-lite "换成夜景" --images /path/to/img.png
```

**三个调用入口**：

| 入口 | 说明 |
|---|---|
| **OpenAI Images API** | `POST http://127.0.0.1:7533/v1/images/generations`（model 填路由别名），`/v1/images/edits` 同理 |
| **chat 兼容入口** | 普通 `/v1/chat/completions` 请求发给图片路由也可——网关自动提取 prompt/图片、包装回 chat 响应（markdown 图链），客户端无需改动 |
| **MCP 接口** | `wb-switch mcp`（stdio JSON-RPC），工具：`generate_image` / `edit_image` / `list_models`，图片自动下载落盘 |

**接入任何支持 MCP 的 agent**（如 `~/.workbuddy/mcp.json`）：

```json
{
  "mcpServers": {
    "wb-switch-image": {
      "command": "wb-switch",
      "args": ["mcp"]
    }
  }
}
```

图片默认落在 `~/.wb-switch/images/`（全局，不随目标工具变化）；URL 仅 24h 有效，所以 `image gen` 默认自动下载落盘。

**SenseNova 适配要点**：图片生成是长任务（U1.5 实测 ~100s），图片路由首字节超时放宽到 150s、预算 ≥180s；配额型 429（`token plan exhausted`）零重试、冷却 30min 后切下一源。

## 它改了哪些文件

只改写目标工具的模型配置，其它配置一概不碰。**本工具的所有数据都在自己的目录 `~/.wb-switch/` 下**（`WB_SWITCH_HOME` 可覆盖）：

```
~/.wb-switch/                        ← 工具的家
├── current-target.json              # 当前目标工具
├── settings.json                    # 全局设置
├── images/                          # MCP/CLI 生成的图片（全局）
├── sources/                         # 上游源（全局，三个目标共享）
│   ├── sources.json
│   └── credentials.json             # API Key 单独存（权限 600）
├── translate/
│   └── rules.json                   # 协议翻译规则覆盖（可选）
├── targets/
│   ├── workbuddy/                   # 当前目标的数据
│   │   ├── profiles/<源名>.json     # 每个源一份快照
│   │   ├── backups/                 # 手动备份 / 还原前 / 已删除的源
│   │   ├── images/                  # 旧版图片目录（已迁到 ~/.wb-switch/images）
│   │   ├── health.json              # 各后端健康度缓存
│   │   └── state.json               # 当前源指针
│   ├── codex/                       # 同上，独立一套
│   └── claude/                      # 同上，独立一套
├── backups/                         # 跨目标的导入前快照
└── gateway/                         # 网关（跨目标共享）
    ├── routes.json                  # 路由表
    ├── seq-state.json               # 顺序调度的异常计数与冷却（落盘）
    ├── health.json                  # 后端健康度
    ├── egress-registry.json         # 各出口的协议负缓存
    ├── gateway.pid                  # 进程号
    └── logs/gateway.log             # 请求日志
```

**从旧版升级自动迁移**：首次运行会把旧目录里的源、备份、设置、网关路由搬到上面这套结构。规则是**只补缺失、绝不覆盖**，重复运行也不会重复追加日志。搬完之后旧目录就没用了，可以放心删掉。

文件夹本身就是纯文本 JSON/TOML，可以手工备份、迁移、进 git。

> **切换后需要重启客户端（或新开一个对话）才会用上新配置**——客户端启动时会缓存模型列表。

## 命令行

命令与桌面版操作的是同一份数据：

```bash
wb-switch                      # 交互式方向键选择
wb-switch init work            # 把当前配置存为源
wb-switch list                 # 源列表，● 标当前
wb-switch use backup           # 切换
wb-switch diff backup          # 与磁盘对比
wb-switch backup               # 手动备份当前配置
wb-switch backups              # 备份列表
wb-switch restore 1            # 按序号还原
wb-switch use work --backup    # 本次切换顺带归档一份
wb-switch config               # 查看设置（autoBackup 等）
wb-switch doctor               # 环境自检
wb-switch migrate              # 把旧 sources.json 拆成多个源
wb-switch ccs                  # 只读列出 CC Switch 里的 provider
wb-switch import-ccswitch --app claude   # 从 CC Switch 导入（可按 app_type 筛）
```

`migrate` / `import-ccswitch` 默认跳过同名源，加 `--overwrite` 才覆盖；加 `--dry-run` 只列出不写入。

退出码：`0` 成功 / `2` 用法 / `3` 配置 / `4` 源 / `5` 环境。

## 从源码构建

```bash
npm install
npm run gui            # 开发模式直接开窗口
npm run build:app      # 只构建 app 目录（build/app）
npm run build:mac      # macOS → 只出本机架构
npm run build:mac:x64  # macOS Intel 版（需先 prep:electron-x64）
npm run build:mac:arm64 # macOS Apple Silicon 版
npm run prep:electron-x64  # 准备 Intel 运行时（下载 119MB 到 build/electron-x64）
npm run build:win      # Windows → dist-app/*.exe（安装版 + 免安装）
npm run build:linux    # Linux → dist-app/*.AppImage + deb
npm run build:exe      # 命令行单文件（SEA，按需）
npm test               # 52 个测试文件
npm run typecheck      # tsc --noEmit
```

打包链路：

```
src/gui/*.ts ──esbuild──▶ build/app/main.cjs ─┐
src/gui/renderer/*  ───────拷贝─────────────▶├─▶ electron-builder ─▶ dist-app/
本机 Electron 运行时（node_modules/electron/dist）
```

- 国内网络装 Electron 时若下载失败，加镜像：`ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ node node_modules/electron/install.js`
- 打包 NSIS 资源同理：`ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/`
- **从 Electron 宿主程序的终端里启动开发模式**时需要先清掉宿主注入的 `ELECTRON_RUN_AS_NODE=1`（否则会把 Electron 当 Node 跑，报 `Cannot read properties of undefined (reading 'getVersion')`）：
  `env -u ELECTRON_RUN_AS_NODE npx electron build/app`
- 界面截图回归：设置 `WB_GUI_SHOT=<png 路径>` 启动，会自动截图并退出；配合 `WB_GUI_SCRIPT="<点击脚本>"` 可以截取任意弹窗或页面状态

> **交叉架构打包**：`electronDist` 默认指向 `node_modules/electron/dist`，里面只有
> 本机架构的运行时。直接 `--x64` 会把本机二进制塞进 x64 包里 —— 那种 DMG 体积正常、
> 能挂载、能拖进「应用程序」，但一启动就报 `Bad CPU type in executable`。
>
> 所以出另一架构要先备运行时（版本自动对齐 `node_modules/electron`）：
>
> ```bash
> npm run prep:electron-x64      # → build/electron-x64（校验二进制架构后才算成功）
> npm run build:mac:x64          # → dist-app/wb-switch-<版本>-x64.dmg
> ```
>
> 构建脚本会对非本机架构强制检查这个目录，缺了直接报错并给出下载命令，不会静默出错包。

## 项目结构

```
src/
├── targets/             # 目标工具适配层（每个客户端一个 adapter）
│   ├── index.ts         # 注册表：workbuddy | codex | claude
│   ├── workbuddy.ts     # models.json（JSON 数组，multi）
│   ├── codex.ts         # config.toml（TOML，single，wire_api=responses）
│   ├── claude.ts        # settings.json 的 env 段（single，anthropic）
│   ├── sync.ts          # 双向同步与 inSync 判定
│   ├── routing.ts       # 模型 → 路由指令
│   └── apply.ts / ready.ts / types.ts
├── sources/             # 上游源（全局，跨目标共享）
│   ├── store.ts         # sources.json + credentials.json 读写
│   ├── model-list.ts    # 模型清单拉取与合并
│   ├── model-protocols.ts  # 模型级协议声明的唯一归一化入口
│   ├── protocol-infer.ts / protocol-fill.ts  # 按 URL 推断、写回
│   ├── sniff.ts / probe.ts / select.ts / bind.ts
│   ├── adopt.ts         # 把某目标配置「提升」为全局源
│   └── snapshots.ts / types.ts
├── translate/           # 协议翻译
│   ├── registry.ts      # getTranslator(from=客户端, to=上游)
│   ├── decide.ts        # 逐跳决定要翻译成什么
│   ├── plan.ts / rules.ts / allow.ts / install.ts / gateway-need.ts
│   └── converters/      # anthropic.ts（chat ⇄ anthropic）
├── gateway/
│   ├── server.ts        # 网关服务器：路由、转发、流式、热加载、日志
│   ├── routes.ts        # 路由表（别名 → 有序后端 + 成员边界 + 策略）
│   ├── sequence.ts      # 顺序调度：异常分组、冷却、落盘
│   ├── health.ts        # 单后端熔断器（open/half-open/closed）
│   ├── smart.ts         # 智能路由决策（规则 → 分类器 → 兜底）
│   ├── responses.ts     # responses 协议形状与流式事件
│   ├── response-shape.ts # 首包体检（2xx 不等于成功）
│   ├── response-chain.ts / egress.ts / probe.ts / endpoint.ts
│   ├── daemon.ts        # pid 文件、launchd 开机自启
│   └── control.ts / link.ts / echo.ts / util.ts / cli.ts / cli-bridge.ts
├── gui/
│   ├── main.ts          # Electron 主进程：窗口 + IPC（薄壳）
│   ├── preload.ts       # contextBridge 暴露受限 API
│   ├── service.ts       # 业务服务层（不依赖 Electron，可单独测试）
│   ├── sources-gui.ts   # 源页数据层
│   ├── image-gui.ts     # 模型组 / 状态面板数据层
│   ├── templates.ts     # 16 家厂商模板
│   ├── abilities.ts / proxy.ts / modelFetch.ts / shared.ts / cli-install.ts
│   └── renderer/        # 界面：index.html / styles.css / app.js（无框架）
├── cli/                 # 命令行：args 解析 / help / 公共工具
├── combo.ts             # 组合存储：成员定义、重名校验、lint
├── combo-strategy.ts    # 策略归一化（mode/smart/policy）
├── combo-suggest.ts     # 组合推荐
├── combo-cli.ts         # combo 子命令组
├── image-cli.ts         # image 子命令组
├── sources-cli.ts       # sources 子命令组
├── mcp.ts               # MCP stdio 服务（图片工具）
├── appender.ts          # 追加模式：useCombo / appendProfile
├── switcher.ts          # 切换核心：快照 → 原子写 → 回读校验 → 回滚
├── profiles.ts          # 源存储、前缀解析、删除保留副本
├── migrate.ts / migration.ts  # 外部数据导入与目录迁移
├── config.ts            # 配置解析校验、缩进/换行保真
├── toml.ts              # TOML 读写（Codex 用）
├── fsutil.ts            # 原子写（Windows rename 重试）、备份、格式探测
├── settings.ts / state.ts / paths.ts / errors.ts / types.ts
└── cli.ts               # 命令分派入口
assets/                  # 图标（512² PNG + 多尺寸 ICO）
scripts/                 # 构建：build-gui / build-portable / build-exe / make-icon / clean …
tests/                   # 52 个 .mjs 测试文件
```

### 测试

`npm test` 跑全部 52 个测试文件，覆盖：

- **命令行**：`smoke`（端到端）、`cli-targets`、`targets`
- **网关**：`gateway`、`gateway2`、`response-shape`、`responses`、`egress`、`rate-retry`、`heartbeat`、`concurrency-isolation`
- **调度**：`sequence`、`sequence-e2e`、`sched-health`、`seq-ui`、`budget-slice`、`rid-dedup`、`probe-escalate`
- **协议**：`protocol-map`、`protocol-probe`、`protocol-fill`、`translate-orchestrate`、`layers`、`gateway-need-isolated`
- **源与目标**：`source-bind`、`source-e2e`、`derived-source`、`apply-routes`、`target-isolation`、`sync-consistency`、`route-target`、`routing-policy`、`claude`
- **组合**：`combo`、`combo-chain`、`combo-target`、`combo-suggest`、`combo-trial`、`smart-route`
- **界面**：`gui-render`、`gui-sources`、`gui-targets`、`modelfetch`
- **其它**：`abilities`、`image`、`image-source-mark`、`migration`、`model-echo`、`proxy`

`tests/e2e-real.mjs` 是真实上游端到端（真打接口、消耗额度），**不在 `npm test` 里**，手动跑。

## 常见问题

| 现象 | 处理 |
| --- | --- |
| 切换后客户端没变化 | 重启客户端，或新开一个对话（模型列表在启动时缓存） |
| 界面显示「用户已取消」但我没取消 | 上游返回了 2xx 但内容是横幅/欢迎语。查 `gateway.log` 里 `status=200` 但 `bytes` 很小（如 175）的记录 |
| 网关报「未知模型」 | 路由表改了但网关在用旧快照启动——`gateway restart`；沙箱里要 `env -u NODE_OPTIONS -u ELECTRON_RUN_AS_NODE` |
| 回复是空的但请求成功 | 协议判错了：上游是 anthropic 却被当 chat 打。用 `protocol-fill` 声明该模型协议 |
| 某个源持续 429 | 看 `gateway status` 的异常计数；到阈值会自动冷却，也可手动「停用」 |
| 成功率算不回去 | 分母来自 health 统计（右侧 `79/95` 同口径），不是顺序调度里的连续异常计数 |
| 提示「配置目录不存在」 | 对应客户端至少启动过一次才会生成配置目录 |
| 源被删了想找回 | 备份页里有 `deleted-*.json`，还原即可 |
| macOS 打开提示已损坏 | `xattr -dr com.apple.quarantine /Applications/wb-switch.app` |
| 装完新版行为没变 | `wb-switch gateway restart`——旧进程还在跑旧代码 |

## 相关文档

`docs/` 下有设计与版本说明：

- `设计-模型协议映射.md` — 六层取值、逐跳翻译、降级规则
- `设计-模型组调度.md` — 顺序调度、熔断、状态面板
- `设计-模型组合与智能路由.md` — 策略模式、分类器、兜底链
- `设计-源协议模型与GUI分层.md` — 全局源 vs 目标副本的权威归属
- `版本介绍-v*.md` — 每个版本改了什么

## 许可

MIT
