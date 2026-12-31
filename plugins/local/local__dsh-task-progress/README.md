# dsh-task-progress —— 请求耗时预测

给 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 网页端加一条耗时预测：
你发一个请求，输入框上方预测**这次请求预计要多久、还剩多久**。

```
预计 2:30 · 剩余 1:10 · 常见 1:50–3:20 · 本会话 8 样本 · 2/5
预计耗时学习中 · 样本 1/3
```

![输入框上方的预测条](docs/preview.svg)

默认任务单位是**一次用户请求 / 一个 turn**。行只在运行中、等待确认或结束时出现；请求正常
结束显示绿色「完成」（tooltip 给出实际 active 耗时），以本轮错误结束显示红色「出错」停留
5 秒；等待审批/提问/计划确认时显示「等待你确认」并冻结剩余时间。**运行中主标签是预测总时长
和预计剩余时间，不显示“已经运行了多久”**。

版本 **0.6.1**，支持 **DeepSeek Harness 0.3.0-rc.2+ / 0.4.0-rc.1+**，当前在 **0.4.0-rc.2** 客户端/宿主契约上核对。

## 显示什么

| 状态 | 主标签 | 副文案 / 说明 |
| --- | --- | --- |
| 冷启动 / 样本不足（<3） | `预计耗时学习中` | `样本 n/3`；有当前轮清单时附 `x/y` |
| 运行中（有预测） | `预计 总时长 · 剩余 剩余时间` | `常见 low–high · 本会话/全局 N 样本` + 当前轮 `x/y · 进行中 N` |
| 等待确认（有预测） | `等待你确认 · 预计 总时长 · 剩余 剩余时间`（冻结） | 原因；超预计时为 `等待你确认 · 比预计更久` + 更新范围 |
| 超过预计 | `比预计更久 · 预计还需 low–high` | `预计总 low–high` + 样本来源 + 当前轮清单 |
| 刷新后轮次已运行（无本页起点） | `预计 总时长 · 剩余未知` | 仍给范围/样本；若有清单给次要进度；本轮不学习样本 |
| 准备中（`awaitingFirstTurn=true`、`running=false`） | `准备中` | 首条 prompt 已接受、`turn/start` 尚未到达 |
| 完成（Host `completed`） | `完成` | tooltip：`实际 m:ss`；绿色；停留 3 秒 |
| 出错（Host `error`，或投影缺失时回退新 `lastAgentError`） | `出错` | 红色；无百分比；停留 5 秒 |
| 已取消（Host `aborted`） | `已取消` | 中立色 `is-cancelled`；无百分比；停留 4 秒 |
| 等待受限（Host `blocked`） | `已停止 · 等待受限` | 中立色 `is-stopped`；无百分比；停留 4 秒 |
| 其他终态（`max-tokens` / `interrupted` / `forked` / 未知扩展） | `已结束` | 中立色 `is-ended`；无百分比；停留 4 秒 |

终态显示**优先由 Host 投影的 `lastKind` + `endedCount` 推导**；只有投影完全不存在时，
才回退 `lastAgentError` 判断「出错/完成」。取消、blocked、其他终态永远不会显示绿色
「完成」或 100%；投影尚未推进到本轮结束时保持无终态闪条（`pending`），不猜测颜色。

- 有当前轮 `todos` 清单时，**百分比只作次要辅助**：严格 `floor(completed / total)`，只统计
  `completed`，`in_progress` 不加分、只显示「进行中 N」，副文案显示 `x/y`，进度条
  `aria-valuenow` 也是这个精确清单比例。无清单时进度条是不确定扫光，不编造百分比。
- 旧清单不采信：新一轮从空闲进入运行时记录可得 `todos` 指纹（行内 `useProjection` 或全局
  快照 `projectionsBySession[...].values.todos`）；直到宿主 `turn/start` 清成 `null` 或模型
  写入不同清单才采用。后台启动但启动时拿不到投影时，按 `turn/start` 已清空投影的契约采信
  之后看到的新清单。页面加载即已在运行的轮次采信当前投影，但起点未知。
- 当前行 `running` 以 `useSession` 为准，全局 `sessions.list` 只驱动后台会话；列表摘要短暂
  滞后不会打断当前行或卡在「准备中」。
- 无障碍/视觉：`role="progressbar"`、`aria-valuetext` 与可见文案一致、确定态才有
  `aria-valuenow`、所有终态与等待 `aria-live="polite"`；主题令牌、`forced-colors`、
  `prefers-reduced-motion`、`prefers-contrast`、RTL、窄屏保留主标签；槽位仍是
  `conversation.input.dock`（`id: request-progress`, `order: -1`），宽度与内置 Todo 卡对齐。
- `data-dsh-rp="0.6.1"` 与 `package.json` 版本一致。

## 预测模型

### 1. 测量样本（active time）

- 只在本页**亲眼看到空闲→运行**的轮次计时：`active = 运行墙钟 − 等待审批/问题/计划确认的
  时间`；切换会话在页内保留起点；后台会话由全局 `sessions.list` 快照观察；墙钟与
  `performance.now()` 偏差 >5s 或回退时本轮 active 视为未知（不学习）。
- 等待确认期间冻结 active；恢复后扣除等待时间。
- 成功判定：宿主半边注册的 `taskProgressTurn` 投影折叠 `turn/start` / `turn/end` 事件，
  提供 `{ running, endedCount, lastKind }`（`completed | aborted | error | blocked`）。
  只有 `lastKind === 'completed'` 的轮次才成为样本；`aborted`（用户取消）、`error`、
  `blocked`、`max-tokens`、`interrupted`、`forked` 及其他扩展终态全部排除。后台轮次通过
  summary 投影值同样判定。**有 Host outcome 时它就是学习与终态显示的权威**：即使本地
  `lastAgentError` 变化，Host `completed` 仍学习并显示完成；Host 非 completed 一律不学习。
- 连续快速结束多轮时 Host 只给出累计 `endedCount` 与最新 `lastKind`：若
  `endedCount` 相对本轮基线跳变 > 1，**样本保守丢弃不学习**（终态仍按最新 `lastKind`
  显示，并明确这是最新轮次而非精确归属本轮的说明）；补 pending 晚到 outcome 跳变测试。
- 宿主投影不可用时（例如宿主半边未加载），挂载中的行退回 `lastAgentError` 基线判断：
  本轮出现新错误则排除，成功则学习；**后台轮次此时不学习**（不猜测）。
- 样本门槛：`500ms ≤ active ≤ 24h`，小于 500ms 视为噪声/瞬时中止忽略。起点未知的轮次
  （刷新后已在运行、页面加载首见 running）不学习，也不显示编造起点。
- 历史存储：`localStorage['dsh-task-progress.eta.v2']`，格式仅
  `{ version: 2, global: number[], sessions: { [sessionId]: number[] } }`。上限：全局 120
  个样本、每会话 30 个、最多 32 个会话（**按最近学习样本排序的真 LRU：再次学习会把
  会话移到末尾，超过 32 个移除最久未学习者**；每会话旧样本先丢弃）。不存消息、待办内容、
  工具参数或结果文本；只有会话 ID 键和毫秒数字。**只观察 `origin === 'subagent'` 以外
  的会话**：子代理后台轮次不进入全局/会话历史；当前行 `SessionSnapshot.subagent !== null`
  时整行不显示、不学习。`side`/`rewind` 属于用户发起的会话，保留资格。
- 旧版 `dsh-task-progress.eta.v1`（`{ avg, slow }` 或纯数字）在首次加载时迁移：每个会话的
  `avg` 作为该会话 1 个初始样本，全局 `*` 的 `avg` 作为全局 1 个初始样本；随后写 v2 并
  删除旧键。**只有 v2 保存成功才删除 v1**；保存失败（配额/被阻止）时保留旧键并在下次
  加载重试，内存预测仍可用。旧数据不伪造 `slow`/15 分钟预算；样本数不足 3 时仍显示学习中。
- `localStorage` 不可用/配额失败时退回模块内存历史，不抛错；多标签页共享同一 origin 的
  localStorage 时保存为最后写入者生效（并发新样本可能互相覆盖，见残余风险；测试中的
  “两标签页”只验证模块隔离/独立 storage，不声称解决同源写冲突）。

### 2. 稳健统计与分层选择

- 层级：本会话样本数 ≥ 3 → 用本会话；否则全局样本数 ≥ 3 → 用全局；否则冷启动显示
  `预计耗时学习中 · 样本 n/3`（`n = max(本会话样本数, 全局样本数)`）。副文案始终显示所用
  来源的样本数，tooltip 同时给出本会话/全局样本数。
- 点估计：样本 active 时长的**中位数** `center`（对长尾/离群稳健）。
- 80% 区间：在 log 时长空间计算 `medLog = ln(median)`、
  `sigma = max(1.4826 × MAD(log), IQR(log) / 1.349, s_log, 0.15)`（`s_log` 是 log 样本
  标准差，用于纠正 MAD/IQR 在小样本上的低估；0.15 是明确记录的 log 离散度下限，不是
  时长下限）、小样本 Student-t 单侧 90% 因子 `t80(n−1)`（df 1–30 查表，31–40 用 1.303，
  41–60 用 1.296，61–120 用 1.289，其后 1.282），再乘
  `sqrt(1 + 1/n)` 观测项：
  `low = max(500ms, exp(medLog − half))`、`high = max(center, exp(medLog + half))`，
  `half = t80(n−1) · sigma · sqrt(1 + 1/n)`。这是对下一轮时长的**名义/近似 80%** 预测
  区间，不是置信区间的假精确百分比；小样本下不是精确 80%（见下方多种子校准数据）。
- 超预计：`active > center` 后显示「比预计更久」，更新剩余范围：
  `tail = max(high − center, 0.25 × center, 15s)`，`预计还需 [ceil(0.25 × tail), tail]`
  （代码使用 `Math.ceil`，与文档一致），
  更新预计总范围 `[active + low, active + high]`（`15s` 是最小尾部窗口，属于明确的 UX
  下限，不是历史样本的虚拟下限）。`tail` 只随历史和当前 active 变化，不写死预算。
- 不按 `todos` 进度修正时间预测：目前没有可靠校准数据表明清单项数与耗时存在稳定映射，
  为避免小样本过拟合，清单只作为次要精确进度/计数展示。
- 主标签不展示已运行多久；active 只用于计算剩余、超预计判断和学习。完成后 tooltip 给出
  实际 active 耗时。

### 3. 离线准确度（确定性合成数据）

测试 `offline rolling accuracy...` 与 `tools/evaluate.mjs` 用固定种子的 240 个 log-normal
active 样本（中位 30s、log 离散度 0.45、下限 1s）做滚动预测（用前 3–30 个样本预测下一个，
共 237 次）：

| 指标 | 结果 |
| --- | --- |
| MAE（点估计 vs 实际） | **12,396.6 ms（约 12.4s）** |
| 中位相对误差 | **31.5%** |
| 80% 区间覆盖率 | **83.1%** |
| 评估次数 | 237 |

名义 80% 区间的多种子/分层校准（`test/prediction.test.mjs` 与 `tools/evaluate.mjs`：
5 个种子 × 每层 240 次，覆盖 σ=0.25/0.45/0.70 与 n=3/5/10/20）实测各层约
**80%–85%**（不同种子/参数约 79.7%–85.3%），围绕 80% 波动。这不是精确 80%，README 与代码注释均按“名义/近似
80%，小样本略保守”表述，不声称 95%/99% 精度。小样本覆盖不足的问题已通过加入 log
样本标准差项与扩展 t 表修正。

这是确定性离线回归基准，不是真实用户日志评测（本插件不读取用户会话日志）。测试同时
用确定性假时钟覆盖：冷启动→3 个成功轮次→中位/区间→剩余倒计时→等待冻结→扣除等待学习
→超预计更新范围→失败/取消/blocked/未知终态→Host outcome 权威→终态显示→
coalescing 跳变→子代理过滤→Host 投影延迟→后台学习→刷新/持久化→旧键迁移保存失败重试→
真 LRU 上限→隐私。

## Host 投影 `taskProgressTurn`

`index.js` 宿主半边用 `inject = ['sessionProjections']` 注册投影（零第三方依赖，自带只实现
`parse` 的严格 schema，与官方 `dsh-session-cost` 同一零依赖做法）：

```
{ running, turn, startedAt, endedCount, lastKind, lastEndedAt }
```

- `turn/start` → `running: true`, 记录 `startedAt`/`turn`；
- `turn/end` → `running: false`, `endedCount + 1`, `lastKind = reason.kind`（
  `completed | aborted | error | blocked`，运行时也接受 `max-tokens` / `interrupted` /
  `forked` 与扩展 kind），记录 `lastEndedAt`；
- 其他事件返回同一 state 引用；`wire.summary: true` 让小状态随会话列表 summary 提供给
  后台轮次；`stateSchema` 严格校验持久化状态，`viewSchema` 保留引用避免无谓发布。

## 与 DSH 0.3.0-rc.2 的契约核对

`tools/dsh-contract.mjs` 直接读取已安装 DSH 的 `app.asar`（可用 `DSH_APP_ASAR` 覆盖路径）
校验真实源码而不是只靠测试桩，覆盖：

- `@deepseek-ai/*` 相关包版本为 `0.3.0-rc.2`；
- `SessionSnapshot` 的 `running` / `awaitingFirstTurn` / `lastAgentError` / `subagent` 字段；
- `SessionOrigin = 'subagent' | 'side' | 'rewind'` 与列表摘要 `origin?` 字段（用于子代理过滤）；
- `awaitingFirstTurn` 在首条 prompt 后为 true、`running=true` 清空、`Session.prompt()` 清空
  `lastAgentError`；
- `SessionStatusSnapshot = ReadonlyMap<SessionId, SessionStatus>` 与 `pendingInteraction`、
  `useSessionStatus` 注入；
- `ctx.locale.resolveText` / `active` / `subscribe`；
- `todos` 投影 `init: null` 与 `turn/start` 清空；
- `conversation.input.dock` 槽位与内置 Todo `order: 0`；
- approval `displayReason` 本地化 map 形状、question 无 `displayReason`；
- `SessionEvent` 的 `time`、`turn/start`/`turn/end` 结构与 `TurnEndReason`
  `completed/aborted/error/blocked`，以及 `max-tokens` / `interrupted` / `forked`；
- `ProjectionDefinition` 的 `stateSchema: ZodType<S>`、纯 `apply`、运行时
  `stateSchema.parse` / `wire.viewSchema.parse`。

客户端模块 `inject = ['slots', 'locale', 'sessions', 'uiSession']`；`package.json` 的
`dsh.client.inject` 列出 `@deepseek-ai/dsh-api-session-controller`、`dsh-client-locale`、
`dsh-client-ui-conversation`、`dsh-client-ui-renderer`、`dsh-client-ui-session`、
`dsh-client-ui-session-status`；`engines.dsh = ">=0.3.0-rc.2 <0.4.0"`。

## 真实 Cordis 投影生命周期探针

`tools/cordis-probe.mjs` 从已安装 DSH 的 `app.asar` 解出真实 `@deepseek-ai/cordis`
与 `@deepseek-ai/dsh-session-projection` 到临时目录（不写用户目录），在**真实 Cordis
Context** 里加载真实 `SessionProjectionRegistry`，再加载本插件 `index.js`，验证：

- `apply` 后 `summaryKeys()` 出现 `taskProgressTurn`；
- 通过真实 registration handle 的 `stateOf` 读到折叠状态；
- 卸载插件 fiber 后投影键从 registry 消失。

`sessionData` peer 在这个探针里是最小 stub（不创建会话日志），用于证明真实 Cordis
注入/注册/读取/卸载生命周期，而不是替代行为测试。`test/cordis.test.mjs` 和
`tools/evaluate.mjs` 都会运行该探针；可用 `DSH_APP_ASAR` 或参数指定 `app.asar` /
Cordis `node_modules` 目录。

## 生命周期与清理

- 行卸载清理 1 秒重绘定时器、`visibilitychange` 监听、tracker 订阅与 locale 订阅；隐藏页停止
  重绘，切回前台补一拍。
- 全局 `sessions` / `pending` 订阅随插件生命周期保留，插件销毁（`ctx.effect` 清理）时释放，
  同时移除注入的样式节点。
- 历史存储保留在 localStorage 中跨刷新持久化；不会读取用户会话日志或修改会话内容。

## 已知限制（如实）

1. **未观察起点的轮次不学习**：刷新后直接落在运行中的轮次只显示预测/剩余未知，不猜测
   起点，也不把该轮计入历史。
2. **取消判定依赖 Host 投影**：DSH 0.3.0-rc.2 的客户端 `SessionSnapshot` 没有取消信号；
   没有 `taskProgressTurn` 投影时，只能按 `lastAgentError` 基线排除错误轮次，无法区分
   用户取消；后台轮次在无投影时也不学习。
3. **已结束历史回填有限**：宿主投影只提供最新轮次结果状态，不做完整历史回填；旧版
   `eta.v1` 迁移只提供每个池 1 个初始样本，所以老用户仍可能先看到「学习中」。
4. **同文本重复错误**：无投影回退时，若新一轮错误文本与基线相同，客户端快照值不变，
   无法仅凭 `lastAgentError` 识别；有投影时按 `turn/end reason.kind` 可正确排除。
5. **多标签页写冲突**：localStorage 保存为最后写入者生效，并发学习的样本可能互相覆盖；
   丢失的样本只影响后续预测样本数，不会伪造时间或百分比。`test/hardening.test.mjs` 的
   “独立 storage 的隔离”测试使用两个独立 storage 验证模块隔离，**不声称解决同一 origin/profile
   共享 localStorage 的并发写冲突**。
6. **不读取用户会话日志做准确度训练**：所有准确度数据来自确定性测试/合成基准与本机浏览器
   实际观察的轮次。
7. **快速连续结束多轮**：Host 投影只有累计 `endedCount` 与最新 `lastKind`；当
   `endedCount` 跳变 > 1 时本轮样本不学习，终态只显示最新 `lastKind`（不精确归属本轮）。
8. **Host 投影延迟/停滞**：运行结束但投影未推进时保持中性 `pending`、不闪绿色完成；
   若投影长期不更新，行可能直接消失而没有终态闪条（安全但无提示）。
9. **子代理过滤范围**：只排除 `origin === 'subagent'` 与行内 `subagent !== null` 的会话；
   `side`/`rewind` 仍作为用户会话计入。若列表摘要缺少 `origin` 字段（非 DSH
   0.3.0-rc.2 契约），无法识别子代理，此时按普通会话处理。
10. **小样本区间是名义/近似 80%**：已用 log 样本标准差与扩展 t 表修正，多种子分层实测
   约 80%–85%；不是精确 80%，更不声称 95%/99%。
11. **真实 GUI 重载未由本插件验证**：插件只做契约核对、真实 Cordis 探针、离线
    harness 与真实 `app.asar` 静态源码校验；最终 GUI 页面刷新/重载由 lead 执行确认。

## 文件

| 文件 | 作用 |
| --- | --- |
| `index.js` | Host 半边：注册 `taskProgressTurn` 会话投影（零依赖 schema） |
| `client.js` | Client 半边：tracker/学习存储/预测统计/渲染/槽位/词典/样式 |
| `cordis.patch.yml` | bundle 补丁，启用 Host 入口 |
| `locale/zh.json`, `locale/en.json` | 插件元信息与详情页文案 |
| `docs/DETAIL.md`, `docs/DETAIL.en.md` | 详情页说明（模型、限制、隐私） |
| `docs/preview.svg` | 示意图 |
| `test/harness.mjs` | 离线 React/浏览器桩（假定时器、storage、sessions/projections/pending、locale） |
| `test/client.test.mjs`, `test/hardening.test.mjs` | 原有 40 项状态机/契约测试（按预测行为更新） |
| `test/prediction.test.mjs` | 18 项预测/学习/持久化/迁移/隐私/离线准确度/子代理/LRU/多种子校准测试 |
| `test/terminal.test.mjs` | 8 项终态 Flash（completed/error/aborted/blocked/其他/延迟/coalescing）测试 |
| `test/host.test.mjs` | Host 投影折叠/schema/注册测试 |
| `test/cordis.test.mjs` | 真实 Cordis + 真实 SessionProjectionRegistry 生命周期探针测试 |
| `tools/evaluate.mjs` | 无分数契约校验脚本（静态 + 行为 + Cordis 探针 + 测试套件 + 准确度） |
| `tools/dsh-contract.mjs` | 直接读取已安装 DSH `app.asar` 源码的静态契约校验 |
| `tools/cordis-probe.mjs` | 真实 Cordis 注册/读取/卸载投影探针（从 app.asar 解包运行时） |
| `ci/verify.sh` | 一条命令跑测试 + 校验 |
| `CHANGELOG.md` | 版本变更 |
| `LICENSE` | MIT |

## 自测

```sh
node --test "test/*.test.mjs"   # 全部测试（当前 70 项）
node tools/evaluate.mjs         # 静态 + 行为 + 契约 + 准确度校验，失败退出码非零
sh ci/verify.sh                 # 测试 + 校验
```

`tools/evaluate.mjs` 不使用评分制；它会读取已安装 DSH 的 `app.asar` 做静态契约校验
（路径可用 `DSH_APP_ASAR` 覆盖），不读取用户会话日志、不改 profile 配置。

## 隐私与副作用

只读当前会话 `todos` 投影、会话生命周期（`running`/`awaitingFirstTurn`/`lastAgentError`）、
`sessionStatus` 的 `pendingInteraction`、全局会话列表的 `running` 与 `taskProgressTurn`
投影值；写入只包含毫秒数与版本号的 `localStorage` 历史（按会话 ID 分组）、自身样式节点与
槽位注册。不访问网络、不修改会话内容、不额外请求模型、不读取用户会话日志。如需
profile 默认配置（本插件不需要专门配置行）请仅由用户/lead 修改 profile；本插件未改 profile。

## License

MIT
