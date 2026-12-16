# Changelog

本项目的显著变更记录在此文件中，格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)。

## [1.4.0] - 2026-12-15

- **修复白底浅色字**：面板背景从已不存在的 `--dsw-alias-bg-elevated` / `--dsw-alias-bg-primary`
  （旧代码回退成 `#fff`）改为当前 DSH 的 `--dsw-alias-bg-layer-2`（与 Modal/Pill 同层的深色可读表面）；边框/圆角/阴影/警告色同步换到
  `--dsw-alias-border-l1`、`--dsw-radius-md`、`--dsw-elevation-prominent`、
  `--dsw-alias-state-warn-primary`；深色主题下可读。
- **缩短并折叠**：输入框胶囊只显示金额 + 展开箭头；展开面板先显示本会话/子代理/后台/合计四行，
  子代理逐项、附加/后台/估算、未计价与计价说明分别放进默认收起的嵌套 `<details>`，长内容按需查看。
- 测试补充 token 断言、紧凑胶囊断言与嵌套折叠默认关闭断言；116 项测试（114 通过、2 项真实日志重放默认跳过）。

## [1.3.1] - 2026-12-15

### 修复

- **seeded fork 子代理重复计费**：`sessionCost` 投影 `init` 保存 `inheritedEventCount`，
  fold 跳过继承父会话前缀，只计子会话自身后缀；`BASE_STATE_VERSION` 5→6，补人工
  继承前缀事件的 seeded fork 回归测试（真实 DSH seeded fork/fork 集成由独立 Cordis 探针复核）。
- **费用端点授权**：`/dsh-session-cost/summary` handler 接收 webServer `peer`，仅允许
  本机 owner（`peer.principal.kind === 'owner'`），非 owner 返回 403 `owner-required`；
  删除在普通 HTTP handler 中恒为 true 的 `remoteAccess.allows` 校验并补测试。
- 压缩调用改由 `llm/stream` 账本先待匹配、`compaction/summary` 确认后移除，补无
  summary 保留、成功 summary 去重的回归测试；后台全局桶/鉴权/继承前缀说明同步
  README；测试 116 项（114 通过、2 项真实日志重放默认跳过）。

## [1.3.0] - 2026-12-15

### 新增

- **Host 级全量 `llm/stream` 账本**（`lib/ledger.js`）：根作用域 global/prepend 监听，
  原样透传 chunk/错误/取消；记录 provider/model/time/sessionId/purpose/source；
  title/auto-review/timeline 等带 sessionId 的 purpose 归入会话附加桶，
  memory-lite 等无 sessionId 调用按 `plugin:*` 来源归入后台/未归因桶；主 agent-loop
  与 compaction 调用跳过避免与会话投影重复计。
- **子代理树费用聚合**（`lib/summary.js`）：通过公开
  `ctx.subagents.listDescendants` 递归列出后代，用 live `sessionProjections` 或
  `sessionQuery.observeSession` prepared 投影读取每个会话（含冷会话）；读取失败
  显式标 `degraded`/`incomplete`。
- **费用树 JSON 端点**：经可选 `webServer` 注册
  `GET /dsh-session-cost/summary?sessionId=...`，返回 root / subagents（逐项）/
  background / totals / 未计价模型；支持 GET/HEAD，405/400 边界与 `Cache-Control:no-store`。
- **可展开费用 UI**：composer dock 胶囊展示合计及子代理/附加后台/估算徽标，展开查看
  本会话、子代理（数量）逐项、后台来源、合计与未计价模型；端点不可用时回退旧投影胶囊。

### 变更 / 修复

- `sessionCost` 投影新增 `unpricedByModel`，未计价模型名与 token 在 view/端点/UI 可见；
  `BASE_STATE_VERSION` 从 4 升到 5。
- 回合条目的只读冻结优化：fold 创建时即冻结新条目，view 仅对未冻结旧数据做一次扫描。
- 修复 pricing.js 自定义价格 JSDoc 与实际 Schema 不一致（移除不支持的 `value` 写法）。
- 补充无 `compaction/start` 回退测试、旧版本状态拒绝测试、view JSON/structuredClone 兼容测试。
- README 增加数据流、费用覆盖矩阵/对账表、第三方模型价格配置说明（百炼/qwen/kimi/
  MiniMax 等不内置、不猜价，未配置时显式显示未计价模型）；更新父会话现已汇总子代理树、
  web_search 未覆盖原因与账本生命周期边界。
- 包版本升到 1.3.0；`files` 增加 `lib/usage.js`、`lib/ledger.js`、`lib/summary.js`。

## [1.2.0] - 2026-12-15

### 修复

- **配置变更导致投影缓存失效**：把归一化后的计价选项（价格、默认价、峰谷开关、
  节假日、币种、失败估算开关）稳定序列化并把指纹并入投影 `stateVersion`；改配置后
  旧会话投影缓存会被丢弃并按新价重放，不再混用新旧价格。
- **节假日表跨年与合并**：内置表新增经官方来源核实的 2027 年放假日期（国办发明电
  〔2026〕10 号）；用户 `holidays` 改为追加合并到内置表而非整表替换；启动时对未覆盖
  年份通过 `ctx.logger.warn` 输出明确 warning，并在 README 写明维护提示。
- **失败重试账本重写**：记录每次 attempt 是否已有 usage；只有无 usage 且失败码为
  `TRANSPORT` / `TIMEOUT` / `EMPTY_RESPONSE` 的失败才挂待估记录，支持同一 step 多次
  失败（数组保存，不再按单键覆盖）；估算使用失败 attempt 自己的发起时刻与真实路由
  （优先 `request/context` 或 message source，其次 `lastRoute`）；带 usage 的失败不会
  被重复估算。
- **估算口径**：公式改为保守的 50% 输入参考（不含缓存写入与输出），按失败 attempt
  自己的单价计算；UI/README 统一改称「估算」，不再声称「下限」。
- **币种语义**：非 CNY 币种现在必须配置 `prices` 或 `defaultPrice`，并停用内置人民币
  价目表；UI 与 README 同步说明。
- **UI 峰谷说明**：标题按 `peakPricing` 实际状态显示峰谷或平价口径；`peakPricing:false`
  不再显示「高峰时段单价翻倍」。
- **客户端样式清理**：注入的 `<style>` 节点挂到 effect 上，插件卸载时移除。
- **测试隐私**：真实会话日志重放改为显式开启（`DSH_SESSION_COST_REPLAY=1` 或
  `DSH_SESSION_COST_CORPUS=/path`），默认不读取 `~/.dsh/sessions`、用例跳过；保留原有
  重放测试能力。

### 优化

- `wire.summary: false`，完整 `turns` / `messages` 不再进入会话列表 summary。
- `wire.view` 按 `state.turns` 做 WeakMap 缓存，内部 state 变化但展示字段未变时复用
  引用，避免多余发布。
- `viewSchema` 改为只递归校验并原样返回（`retain`），去掉每次发布的整份深拷贝。
- 客户端改用 `useProjection('sessionCost', selector, eq)` 按字段订阅，其它轮次/消息
  变化不重绘全部历史花费 pill。

### 复评后补充

- **compaction 摘要计价**：处理 `compaction/start` / `compaction/summary` /
  `compaction/end`，按压缩自己的路由与 start 时刻计价，`turn` 非空计入回合、
  `turn=null` 计入会话总额；多次/并发按 `compactionId` 区分，未闭合记录有界；
  基础投影版本从 3 升到 4。
- **异步注册**：`apply` 改为 `async` 并等待 `sessionProjections.register()`，补
  resolve/reject 测试。
- **回合估算信息**：每回合数据新增 `estimatedMicros` / `estimatedRequests`，UI 对
  含估算的金额标注「（含估算）」并在 title 说明估算构成。
- **节假日 warning**：用户 `holidays` 只补部分日期不再抑制内置表未覆盖年份的
  整年 warning。
- **文案与只读快照**：标题按官方/自定义价目与平价状态选择文案；view 与复用的
  turns/messages 发布时冻结为只读快照，读方误改不污染 state。
- **文档与清理**：修正 README 无路由/defaultPrice 说明，补充 compaction 与漏计
  列表；删除未使用的 schema `num()` / `optional()`。

### 版本与文档

- 版本升级到 `1.2.0`，`package.json` 增加 `engines.dsh`（`>=0.3.0-rc.2 <0.4.0`）。
- README 全面校对价格来源日期、2026/2027 节假日来源、峰谷/估算公式、非 CNY 币种、
  性能/测试说明与已知边界（含父会话不汇总子代理花费）。
- 新增本 CHANGELOG；保留 MIT 许可与 `docs/preview.svg`。
