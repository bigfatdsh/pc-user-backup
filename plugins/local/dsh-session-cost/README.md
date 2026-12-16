# dsh-session-cost —— 会话花费

把「这一轮花了多少钱」「本会话花了多少钱」「子代理树 + 附加/后台费用一共花了多少钱」
摆在 token 用量旁边，并能展开逐项对账。

| 位置 | 显示内容 | 插槽 |
| --- | --- | --- |
| 每条回复的动作行，紧挨「用量 N tok」 | **本轮花费**，如 `¥花费 0.42`（含失败估算时标「含估算」） | `conversation.chat.assistant-actions` |
| 输入框下方，紧挨「token 用量 · 缓存命中」 | **展开入口**：仅金额与展开箭头；点开后看本会话/子代理/后台/合计，明细再折叠 | `conversation.composer.dock` |

两个入口都是**纯展示**：主费用由 Host 的会话投影计算，附加/后台由 Host 的
`llm/stream` 账本汇总，客户端只渲染数字，不做计价。

![两个入口的位置示意](docs/preview.svg)

## 数据流与架构（真实 DSH 0.3.0-rc.2 契约）

1. **每会话主费用投影 `sessionCost`**
   - `ctx.sessionProjections.register()` 注册纯 fold；折叠会话事件里的
     `assistant/message`、带 usage 的 `assistant/attempt`、`compaction/summary`。
   - 视图 `wire.summary:false`：完整 turns/messages 只随打开会话的快照下发；
     发布时冻结只读快照、用 state/turns WeakMap 复用引用、`viewSchema` retain 不深拷贝。
   - `stateVersion = 基础版本(6) × 2^48 + 归一化计价配置指纹`；改价格/节假日/币种/
     峰谷/估算开关后旧缓存自动失效重放；修改 fold 状态语义时必须手动递增
     `BASE_STATE_VERSION`。
   - 新增 `unpricedByModel`：未计价请求按模型累计 token（例如未配置价格的
     `qwen3.8-max` / `kimi-k3.1-pro`），界面与端点都会明确列出。

2. **Host 级全量 `llm/stream` 账本（`lib/ledger.js`）**
   - 根作用域 `ctx.on('llm/stream', ..., { global: true, prepend: true })` 监听所有
     经过 `ctx.llm.stream()` 的请求（含子会话/辅助插件）；不订阅 adapter 私有 fetch。
   - 观察者只包装 `next()` 返回的 AsyncIterable：chunk 原样透传、错误/取消不吞，
     在流结束时记录 provider-reported usage、provider、model、时间、sessionId、
     purpose、消息 source.kind；跳过类请求直接返回原流，零包装。
   - 分类规则（见下方覆盖矩阵）：`主 agent-loop`（有 sessionId 无 purpose）跳过；
     `purpose:'compaction'` 先记入待匹配账本，`compaction/summary` 事件到达后按
     usage/provider/model 确认并移除，避免与会话投影重复计；失败/中止且没有
     `compaction/summary` 的压缩 usage 保留为会话附加。带 sessionId 的其它 purpose
     记入会话附加；
     无 sessionId（如 memory-lite）记入后台/未归因桶，按 `plugin:*` 来源标识。
   - 账本有界：最多 1024 个会话桶、512 条最近调用明细、每桶 64 个分类/模型键。
     仅驻留当前 Host 进程内存（重启后历史附加明细不从日志恢复，见边界）。

3. **子代理树聚合与端点（`lib/summary.js` + `webServer` 路由）**
   - 通过公开 `ctx.subagents.listDescendants(rootSessionId, signal)` 递归列出后代
     （按 catalog 去重，不会把无关会话计入）；每个会话主费用通过 live
     `ctx.sessionProjections.getProjections(session, ['sessionCost','title'])` 或冷会话
     `ctx.sessionQuery.observeSession()` 的 prepared 投影读取。
   - 新增 Host JSON 端点：`GET /dsh-session-cost/summary?sessionId=<id>`
     （HTTP 路由注册在可选 `webServer` 服务上；未安装时 UI 自动降级为旧投影胶囊）。
     `401` 遵循 webServer 默认鉴权；handler 只接受本机 owner peer，非 owner 返回
     `403 owner-required`（不使用在普通 HTTP handler 中恒为 true 的
     `remoteAccess.allows`）。响应包含 `root` / `subagents`（count、逐个子代理明细、诊断与
     `degraded`）/ `background` / `totals`（含 `incomplete` 与未计价模型榜单）。
   - 去重口径：根会话 = 根投影主费用 + 根附加；每个后代 = 该会话投影主费用 +
      该会话附加；后台桶只含无 sessionId 调用；**合计 = 三者相加，互不重叠**。
      后台/未归因桶是全 Host 共享的：多会话同时打开时它会出现在每个会话的合计中，
      这是有意展示“本机其它 LLM 费用”，对账时不要把它当作各会话专属费用重复相加。
      拿不到子会话投影或目录时返回 `available:false` / `degraded:true` 并置
      `incomplete:true`，不假装费用为 0。
    - `subagent_fork` 子会话会继承父会话事件前缀：投影 `init` 保存
      `inheritedEventCount`，fold 跳过 `seq < inheritedEventCount` 的继承事件，
      只计子代理自己产生的后缀，避免父子重复计费。

4. **浏览器半边（`client.js`）**
   - 保持两个 slot：`conversation.chat.assistant-actions`（本轮花费）与
     `conversation.composer.dock`（本会话费用树）。会话作用域注入 `sessionId`，
     组件通过同源 fetch 拉取端点；每 15 秒、窗口重新聚焦、当前会话主金额变化时刷新。
   - 端点返回后，输入框胶囊变为原生 `<details>`：收起时只显示**金额 + 展开箭头**，
     子代理数量/含附加/含估算等说明不再挤在输入区；展开后先显示四行核心汇总
     （本会话 / 子代理 / 后台 / 合计），其余长明细进入默认收起的嵌套 `<details>`：
     - **子代理明细（数量）**（逐个 path/label、嵌套缩进、主日志/附加/估算/未计价、
       不可用标记与降级警告）；
     - **附加 / 后台 / 估算明细**（主日志/附加及 purpose、后台来源拆分、估算说明）；
     - **未计价模型**（模型名 + token 数，明确提醒这些模型未配置价格）。
     面板使用当前 DSH 主题 token（`--dsw-alias-bg-layer-2`、
     `--dsw-alias-label-primary`、`--dsw-alias-border-l1`、`--dsw-alias-state-warn-primary`、
     `--dsw-elevation-prominent`），不再回退到写死的白底。
   - 端点未返回/失败时回退到旧的 `useProjection('sessionCost', selector, eq)` 胶囊
     并显示「完整对账暂不可用」提示；本轮 pill 仍使用 selector/eq 按字段订阅。
   - 注入的 `<style id="dsh-session-cost-style">` 在插件卸载时清理。

## 它怎么算钱

一次模型请求就是一次计费。折叠与账本的口径是：

1. **请求与 usage 一一对应**：每条带 usage 的 `assistant/message`、每条带 usage 的
   `assistant/attempt` 各计价一次；attempt 账本记录每次尝试是否已经有 usage。
2. **失败重试只估「无 usage 且通常已计费」的失败**（`estimateFailedAttempts`，默认开）：
   - `llm/retry` 只有在**这次 attempt 没有 usage**、且 `failure.code` 是
     `TRANSPORT` / `TIMEOUT` / `EMPTY_RESPONSE` 时才挂一条待估记录；
     RATE_LIMIT / SERVER 这类多半未被受理的失败不估。同一 step 可有多条失败记录。
   - 估算公式（保守口径）：
     `round(0.5 × (参考请求的未命中输入 × 未命中价 + 参考请求的缓存命中输入 × 命中价))`
     按失败 attempt 自己的路由与时刻计价；缓存写入与输出记 0。界面标「估算」而不是
     「下限」，实际账单以服务端为准。
3. **每次请求用自己的路由与时刻定价**：优先 `request/context` 或
   `assistant/message.source`，再回落 `lastRoute`；峰谷按 attempt 发起时刻判定
   （`step/start` / `llm/retry-started`）。
4. **压缩摘要（compaction）已覆盖**：`compaction/summary` 的 `provider` / `model` /
   `usage` 按对应 `compaction/start` 时刻与该次压缩自己的路由计价；`turn` 非空计入
   回合，`turn=null` 只计会话总额；无 usage 不计；查不到单价记未计价。
   `compaction/end` 清理按 `compactionId` 记录的状态（未闭合最多 64 条）。
   `llm/stream` 里 `purpose:'compaction'` 的调用会被跳过，避免重复计。
5. token 分三个互不重叠的桶计价：
   `未命中输入 + 缓存写入` × 未命中价 ＋ `缓存命中输入` × 命中价 ＋ `输出` × 输出价。
6. 查不到单价的模型**不猜价**：token 计入「未计价」并记录到 `unpricedByModel` /
   后台 `unpricedModels`；输入框胶囊金额显示 `+`，展开面板列出模型与 token 数。

金额全程以**微元**（1 元 = 1,000,000 微元）整数累加。价格是「元 / 百万 token」，
所以 `微元 = token × 单价`。

### 价目表与自定义模型价格

内置 DeepSeek 官方价目（元 / 百万 token，`[空闲, 高峰]`）：

| 模型 | 缓存命中 | 缓存未命中 | 输出 |
| --- | --- | --- | --- |
| `deepseek-flash`（含旧名 `deepseek-v4-flash`、`deepseek-v4-flash-vision-exp`） | 0.02 / 0.04 | 1 / 2 | 4 / 8 |
| `deepseek-v4-pro` | 0.15 / 0.30 | 4.5 / 9.0 | 13.5 / 27.0 |

来源：<https://api-docs.deepseek.com/zh-cn/quick_start/pricing>（价目核对日期：2026-10-01）。

第三方/百炼等模型**不内置、不猜价**；请按你核实的实际价格配置 `prices`（单位元/百万
token，必须是有限非负 number 或 `[空闲, 高峰]` 二元组）。例如本机 profile 里的
`qwen3.8-max`、`qwen3.8-flash`、`kimi-k3.1-pro`、`MiniMax/M4` 若未配置，
界面会明确显示「未计价模型」及 token 数，而不是编造价格：

```yaml
- id: session-cost
  config:
    currency: CNY
    peakPricing: true
    estimateFailedAttempts: true
    prices:
      # ⚠️ 下面只是结构示例：<...> 不是合法 YAML 数值（直接运行会校验失败），
      # 请替换成你核实的数字；
      # 插件不会猜测任何第三方模型的价格。
      - match: qwen3.8-max
        hit: <实际缓存命中价>
        miss: <实际未命中价>
        out: <实际输出价>
      - match: kimi-k3.1-pro
        hit: <实际缓存命中价>
        miss: <实际未命中价>
        out: <实际输出价>
    # defaultPrice:        # 可选兜底价；不配置则未知模型记为「未计价」
    #   hit: <实际命中价>
    #   miss: <实际未命中价>
    #   out: <实际输出价>
    holidays: ['2028-01-03']  # 追加到内置 2026/2027 表（不丢内置日期）
```

> **本机 profile 需要你补充的配置**：目前 `dsh-session-cost` 只用了默认 CNY 和内置
> DeepSeek 表；请把 `qwen3.8-max`、`qwen3.8-flash`、`kimi-k3.1-pro`、`MiniMax/M4`
> 的真实价格补进 profile 的 `cordis.patch.yml`（或独立 patch 层）的 `prices`，
> 未补前这些调用会出现在「未计价模型」里，金额显示 `+`。

`prices` 的 `match` 按**最长关键字优先**匹配，所以 `pro` 这样的短关键字不会抢走
更长模型的匹配。

`currency` 只改变显示符号，内置价目表以 **CNY** 录入。因此配置非 CNY 时：

- 校验要求必须同时配置 `prices` 或 `defaultPrice`（否则插件配置会报错）；
- 内置人民币价目表在该币种下自动停用，只使用自定义 `prices` 与 `defaultPrice`；
- 界面提示会注明「非 CNY 币种：按自定义价目计价，不使用内置人民币价目表」。

峰谷规则：**北京时间周一至周五（不含中国法定节假日）9:00–12:00 与 14:00–18:00
为高峰，其余时段（含周末与中国法定节假日全天）为空闲**。内置节假日表覆盖
**2026 年与 2027 年**：

- 2026 年依据《国务院办公厅关于 2026 年部分节假日安排的通知》；
- 2027 年依据《国务院办公厅关于 2027 年部分节假日安排的通知》（国办发明电〔2026〕10 号，
  2026-11-05，<https://www.gov.cn/zhengce/zhengceku/202611/content_7085102.htm>）。

配置里的 `holidays` 会**追加合并**到内置表（不是整表替换）。启动时检查北京时间
当前与下一年：只有内置表算完整覆盖，用户补一天不会抑制整年 warning；未覆盖时通过
`ctx.logger.warn` 输出「节假日表未覆盖 YYYY 年」（补了部分日期时提示可能不完整）。
每年 11 月国务院公布次年安排后，请更新 `lib/pricing.js` 并同步测试。

### 费用覆盖矩阵 / 对账表

| 费用来源 | 捕获路径 | 归类 / 是否计入 | 去重与边界 |
| --- | --- | --- | --- |
| 主会话 agent-loop（带 usage 的 message/attempt、失败 attempt、重试估算） | 会话事件 fold（`sessionCost` 投影） | 本会话 / 对应回合（含估算字段） | `llm/stream` 中有 sessionId 无 purpose 的主请求**跳过**，不重复计 |
| 会话内压缩摘要 | `compaction/summary` 事件 | 本会话 / 回合（turn=null 只计会话） | `llm/stream` 中 `purpose:'compaction'` 先待匹配，summary 到达后按 usage/provider/model 确认移除；失败/无 summary 的 usage 保留为附加 |
| 子代理会话（`origin:'subagent'` / `subagentCatalog` 树） | `ctx.subagents.listDescendants` + 每个会话 `sessionCost` 投影（live 或 `sessionQuery` prepared） | 子代理（数量）与逐个会话明细，计入合计 | `listDescendants` 按 id 去重；seeded fork 子会话跳过继承前缀 (`inheritedEventCount`)；读取失败标 `available:false` 并令 `incomplete:true`，不当作 0 隐藏 |
| 标题生成 `purpose:'session-title'` | `llm/stream` 账本 | 对应 sessionId 的附加费用（`byPurpose`） | 不会进入会话日志；端点按 sessionId 归到根/子代理 |
| 自动审查 `purpose:'auto-review'` | `llm/stream` 账本 | 对应 sessionId 的附加费用 | 同上 |
| 时间线报告 `purpose:'timeline-report'` | `llm/stream` 账本 | 对应 sessionId 的附加费用 | 同上 |
| memory-lite 提取（`plugin:dsh-memory-lite`，无 sessionId/purpose） | `llm/stream` 账本 | 后台 / 未归因桶（`bySource`） | 按消息 `source.kind` 标识；仅插件加载后的调用 |
| 其它插件直接 `ctx.llm.stream`（带 sessionId + purpose） | `llm/stream` 账本 | 会话附加费用（按 purpose 拆分） | 未知 purpose 原样显示 purpose；有 sessionId 无 purpose 视作主 loop 跳过 |
| 其它无 sessionId 的直接 LLM 调用 | `llm/stream` 账本 | 后台 / 未归因桶（按 source 或 `purpose:*` / `unattributed`） | 仅当前 Host 进程内存、有界保留 |
| `web_search`（`dsh-web-search-deepseek`，Anthropic Messages 原生搜索） | **未覆盖** | 不计入 | provider 用私有 `fetch` 调独立端点，不经过 `ctx.llm`/`llm/stream`；其响应 usage 未暴露到会话事件；picker 说明“无按次费用但每次搜索消耗一个模型轮次”，该轮 tokens 对插件不可见 |
| `web_search`/`web_fetch`（`dsh-web-deepseek-api`，DeepSeek Search/Fetch API） | **未覆盖** | 不计入 | 直接调用独立付费 API，不消耗辅助模型 token、也没有 per-call 价格/用量事件暴露给会话；计费方式由账号/API Key 决定 |
| 本地 `web_fetch_http` 等工具 | **未覆盖** | 不计入 | 不产生 LLM token 费用；其外部成本不由本插件观测 |
| 同一账号的其它客户端/实例/后台服务 | **未覆盖** | 不计入 | 不在本 Host 进程的会话或 `llm/stream` 中 |

**残差说明**：Host 账本只记录插件加载之后、且在线的 `llm/stream` 调用；插件重启前
的 title/auto-review/memory 等附加记录不会被恢复（会话主费用与 compaction 来自
持久化投影/事件日志，可恢复）。`catalog` 未收录的 side/fork 会话不会被错误计入
当前子代理树；它们作为独立会话被打开时仍显示自己的费用。

## 安装

### 打包成 tgz 安装（推荐）

打包产物按本机约定交付到**桌面的插件文件夹** `~/Desktop/插件/`，profile 则从工作区
里那份同名 tgz 安装（`file:` 依赖在安装时要能读到源文件，所以两份都得在）：

```bash
cd dsh-session-cost
pnpm pack --pack-destination ..                                  # 产物：../dsh-session-cost-<version>.tgz
cp -f ../dsh-session-cost-<version>.tgz ~/Desktop/插件/           # 交付副本

dsh plugin --profile desktop add file:$PWD/../dsh-session-cost-<version>.tgz
```

装好后 `~/.dsh/profiles/desktop/node_modules/dsh-session-cost/` 是一份**真实目录**
（不是符号链接），插件不再依赖工作区路径，`npm test` 在装好的那份里也能直接跑。

> ⚠️ 这样装之后，**改工作区里的源码不会再影响已装的插件**。要更新得改工作区 → 重新
> `pnpm pack` → 再 `dsh plugin … add file:…tgz` 一次。
>
> ⚠️ 重装时记得**同时改 `version`**。pnpm 是按「路径 + 版本」缓存 `file:` 依赖的：
> 版本号不变时，它会认为已装的包就是最新的，新 tgz 解包了却不会重新链接，
> `node_modules/dsh-session-cost/` 里还是旧内容。锁文件里记着 tgz 的 integrity，
> 所以**装好之后不要再原地重新打包**同一个版本号，否则下次 `pnpm install` 会撞哈希。

### 目录链接安装（改代码即时生效）

```bash
dsh plugin --profile desktop add link:/绝对路径/dsh-session-cost
```

或手工写进 `~/.dsh/profiles/<profile>/package.json`：

```jsonc
{
  "dependencies": { "dsh-session-cost": "link:/绝对路径/dsh-session-cost" },
  "dsh": { "profile": { "bundles": [/* … */, "dsh-session-cost"] } }
}
```

两种装法装好后**刷新页面**即可。Host 半边注册投影、`llm/stream` 账本与可选
`webServer` 费用树端点，浏览器半边注册两个 slot 入口；插件卸载时投影键、监听器、
路由与 `<style id="dsh-session-cost-style">` 都由各自 fiber/effect 清理。

> 改动 Host 半边的源码后需要**重启应用**才生效（模块被 Node 的 ESM 缓存持有，
> 停用再启用同一条目不会重新求值）；只改 `client.js` 则刷新页面即可。

## 设计要点

**为什么是会话投影 + Host 账本。** 会话投影是 DSH 读取会话派生状态的正规通道，
适合主会话与 compaction 这类有持久化事件的数据；但 title/auto-review/memory-lite
等调用不产生会话 usage 事件，必须有 Host 级 `llm/stream` 观察者。两者组合后，
客户端通过 `sessionId` 请求 `webServer` 费用树端点，把子代理与附加/后台统一对账。

**为什么端点放在 `webServer` 而不是只靠客户端 sessions 列表。** 客户端
`ctx.sessions` 的行只带 summary 投影；而本插件的 `sessionCost` view 含完整
turns/messages（`summary:false` 以避免每条会话列表变重）。Host 端点在需要时才用
`subagents.listDescendants` + `sessionQuery` 读取子会话投影并合并账本，支持冷会话
（prepared observation）、缺失降级与逐子代理明细，不把大对象塞进列表 summary。

**订阅粒度与性能。** 客户端两个入口都使用带 selector 与自定义 eq 的
`useProjection`：本会话胶囊只订阅金额/估算/币种/峰谷/定价来源字段，本轮胶囊只订阅
当前 `messageId` 对应轮次的字段。Host 侧：

- `wire.summary:false`；view 与复用的 turns/messages/unpricedByModel 映射冻结为
  只读快照；
- 回合条目在 fold 里创建时就冻结，view 只在遇到来自缓存/旧数据的未冻结 map 时
  做一次 O(turns) 扫描，稳定路径不再重复扫描；
- `viewSchema` retain 只校验不深拷贝；
- `apply` 是 `async` 并 `await ctx.sessionProjections.register(...)`；注册失败成为
  apply rejection，由 Cordis 处理而不是未处理 Promise rejection；
- 费用树刷新有界：挂载/聚焦/主金额变化/每 15 秒拉一次轻量 JSON 端点。

**为什么「本轮花费」要靠 flex order 摆位。** 回复动作行只开放了一个扩展点
（`conversation.chat.assistant-actions`），其 DOM 顺序是
`复制 → extraActions → 反馈 → 分支 → 用量`；插件用 `order: 8` 与
`[data-turn-tail] [class*='_endInfo'] { display: contents }` + 时间 `order: 9`
把它排成 **用量(0) → 花费(8) → 时间(9)**。选择器只用 CSS Modules 类名的稳定
半边，上游改名时只是退化位置、不会错乱。

**为什么输入框胶囊要自己写死字号。** dock 行不设 `font-size`，内置 `StatsPills`
把字号降到 `secondary - 1px`；`.dsh-cost-pill` 逐字照抄内置字号、行高与
`tabular-nums`，避免比旁边大一号。

**为什么金额按 messageId 反查轮次。** 动作行插槽只给 `messageId`，投影同时带
`messages`（messageId → turn）索引。

**为什么 Host 半边零第三方依赖。** profile 侧插件通过符号链接加载，Node 按真实
路径解析依赖，`@deepseek-ai/*` 与 `zod` 可能解析不到。Host 只 import 相对模块：
计价纯函数（`pricing.js`）、自带 schema 校验器（`schema.js`）、token 归一化
（`usage.js`）、Host 账本（`ledger.js`）、费用树（`summary.js`），配置校验直接实现
**Standard Schema**（`config.js`）。`Config` 必须导出 `~standard`，否则 Cordis 带配置
加载会抛错；配置面板会显示 `unsupported`，但校验与默认值照常生效。

**为什么浏览器半边是手写的。** DSH 客户端插件按 `exports["./client"]` 取文件，
必须是 `window.__ModuleLoader__.load({ id, factory })`；手写包裹保持零依赖、零构建，
只 `require('react')`（启动期种子模块）。

**与内置口径的差异**：

1. attempt 缺路由时内置界面不展示模型行；本插件优先 `request/context` 或
   `assistant/message.source`，再回落 `lastRoute`。
2. 内置 fold 遇到生命周期不自洽会整轮不展示用量；本插件累加可见的
   `assistant/message` 与带 usage 的 `assistant/attempt`。
3. 本插件额外计入 compaction 摘要、子代理树、title/auto-review/timeline 附加调用
   与可识别的无会话后台调用。

## 验证

```bash
node --test lib/index.test.js client.test.js
```

当前测试共 116 项：114 项通过，2 项真实日志重放在默认设置下跳过（不读取用户日志）。
覆盖计价内核、配置校验、峰谷/节假日 warning、attempt 账本与失败估算、
compaction 摘要（含无 start 回退、峰谷、回合内/外、多次/并发、end 清理、有界）、
Host `llm/stream` 账本（分类/透传/错误/自定义价格/未计价模型）、费用树
（live 与冷 sessionQuery、子代理读取失败降级）、投影契约（stateVersion 基础版本 6、
旧状态拒绝、view 引用稳定与冻结、JSON/structuredClone 兼容、viewSchema retain）、
**真实 Cordis 探针**（从已安装 DSH app.asar 临时解出真实 Cordis，用假的
subagents/sessionQuery/webServer/llm-stream 验证根 scope 跨过滤收到子会话调用、
title/auto-review 归因、memory-lite 未归因、main/compaction 不重复计、端点
GET/HEAD/405/400、合计 = 本会话 + 子代理 + 附加 + 后台），以及客户端
selector/eq、费用树展开、含估算标注、Host 端点拉取与样式卸载清理。

真实日志重放默认**不**运行，也不会默认读取 `~/.dsh/sessions`；需要显式开启：

```bash
# 读取本机 ~/.dsh/sessions
DSH_SESSION_COST_REPLAY=1 node --test lib/index.test.js client.test.js

# 或指定一个显式语料目录
DSH_SESSION_COST_CORPUS=/path/to/session/files node --test lib/index.test.js client.test.js
```

测试只写 `/tmp`（真实 Cordis 探针临时解包也在 `/tmp` 并在结束后清理），不写真实
会话目录或仓库文件。

## 装上之后

1. **刷新页面**（⌘R）。Host 半边在插件插入运行时就已生效，但浏览器要重新拿一次
   启动清单才会加载新的客户端 bundle。
2. 打开任意一个已有用量的会话：输入框下方应出现可展开的合计胶囊；点击可看
   本会话 / 子代理（数量）/ 附加 / 后台 / 合计 / 未计价模型；每条回复动作行仍有
   「¥ 花费 x.xx」（鼠标悬停有口径说明）。若当前 profile 未配置第三方模型价格，
   展开面板会直接列出「未计价模型：qwen3.8-max … tok」等。
3. 改代码后需要**重启应用**才生效：插件模块由 Node 的 ESM 缓存持有，停用再启用
   同一条目不会重新求值模块。

## 已知边界

- **子代理覆盖范围**：按 `ctx.subagents.listDescendants` 的 catalog 递归汇总；
  `side`/`rewind`/普通 fork 不在子代理树内，不会被错误合并（打开它们时各自显示
  自己的费用）。目录或冷会话读取失败时标 `degraded`/`incomplete`，不会静默当作 0。
- **附加/后台数据生命周期**：`llm/stream` 账本只在当前 Host 进程内存中有界保存，
  重启前的 title/auto-review/memory 明细不可恢复；主会话/compaction/子代理主费用
  来自持久化投影或日志，重启后仍可重放。
- **未覆盖项**见上方覆盖矩阵：`dsh-web-search-deepseek` 的私有 fetch（usage 被
  provider 丢弃）、`dsh-web-deepseek-api` 的付费 Search/Fetch API、本机其它实例。
- 会话中途换模型时，若某次请求既没有 `request/context`/message source、此前也没有
  任何已知路由：配置了 `defaultPrice` 时按兜底价；未配置时记「未计价」。
- `compaction/summary` 无 usage 不计；查不到单价记未计价；`turn=null` 只计会话总额；
  缺少 `provider`/`model` 视为无路由（有 `defaultPrice` 时走兜底价）。
- 峰谷按请求发起时刻判定（`step/start` / `llm/retry-started`）；一次跨峰谷切换点的
  长流式响应按发起时刻计费。
- 失败重试估算只用同 step 后续 usage 请求的输入桶 × 50%；无后续 usage 或跨模型
  tokenizer 差异时不精确或为 0，不凭空补价。
- 内置节假日表当前覆盖 2026、2027；未覆盖年份启动 warning，用户补部分日期不抑制
  warning；跨年前需更新内置表或补全 `holidays`。
- 非 DeepSeek/第三方模型需自行配置 `prices`/`defaultPrice`（不猜价）；非 CNY 币种
  不使用内置人民币表。
- 客户端费用树依赖同源 `webServer` 端点；端点不可用时回退旧投影胶囊并显示提示。

## 许可

MIT
