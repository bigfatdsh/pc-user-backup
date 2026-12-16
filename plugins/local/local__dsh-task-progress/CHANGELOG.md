# Changelog

## 0.6.1 — 2026-12-15

独立复评（0.6.0 得 8.90）后的 P1/P2 修复：终态显示、Host outcome 权威、子代理过滤、
小样本区间校准、真 LRU、coalescing、迁移写入安全与真实 Cordis 探针。

### Fixed

- **终态显示不再把取消/blocked/error 显示成绿色完成**：`RequestProgress` 的终态 Flash
  优先从 Host 投影 `lastKind` + `endedCount` 推导。`completed` → 绿色「完成」；
  `error`（即使 `lastAgentError` 未变化）→ 红色「出错」；`aborted` → 中立「已取消」
  (`is-cancelled`)；`blocked` → 中立「已停止 · 等待受限」(`is-stopped`)；
  `max-tokens`/`interrupted`/`forked`/未知扩展 → 中立「已结束」(`is-ended`)。
  仅投影完全不存在时回退 `lastAgentError`；投影延迟保持中性 `pending`，不闪绿色；
  poll 出来的颜色/百分比与 aria-live 均有测试。新增 locale 键
  `progress.cancelled`/`progress.blockedEnded`/`progress.ended`（zh/en 同步）。
- **Host outcome 为学习权威**：`finalizeLearning` 先判 Host outcome 再决定是否回退本地
  `lastAgentError`；Host `completed` 即使本地 error 变化也学习，Host 非 completed 一律
  不学习。补 completed + 本地 error 测试。
- **子代理过滤**：`observeSessions` 跳过 `origin === 'subagent'` 并清掉其记录；
  当前行 `SessionSnapshot.subagent !== null` 时整行不显示、不追踪、不学习；后台子代理
  7s 轮不再污染 global/sessions。`side`/`rewind` 仍作为用户会话，文档明确。
- **小样本区间覆盖**：`sigma` 加入 log 样本标准差 `s_log`，扩展 `t80` 表到 df 30（并修正
  df 21–30）；名义/近似 80% 区间在多 sigma/样本数/种子分层下由约 73%–78% 提升到约
  80%–85%，围绕 80% 波动，README/DETAIL 明确不是精确 80% 并给出实测数据。
- **真 LRU**：会话历史在新增样本时把对应会话移到末尾；超过 32 个会话淘汰最久未学习会话，
  持久化对象顺序即 LRU 顺序；补淘汰测试。
- **coalescing**：Host `endedCount` 相对本轮基线跳变 >1 时保守丢弃该轮学习样本（含
  pending 晚到 outcome 跳变）；终态仍显示最新 `lastKind` 并在文档说明这是最新轮次而非
  精确归属。
- **v1 迁移写入安全**：仅当 v2 保存成功后才删除旧 `eta.v1` 键；保存失败保留旧键并在下次
  mount 重试，内存预测仍可用；补失败/重试测试。
- **超预计文档与代码一致**：`overrunRemaining` 使用 `Math.ceil(0.25·tail)`，与 README/
  DETAIL 一致；补精确单测。
- **多标签页测试表述**：原“两标签页独立”测试改名/加注释为独立 storage 的模块隔离测试，
  不声称解决同 origin/profile localStorage 的 last-write-wins 冲突；README/DETAIL 明确披露。

### Added

- `test/terminal.test.mjs` 8 项终态 Flash 测试（completed/error/aborted/blocked/其他 kind/
  i18n/延迟 outcome/coalescing）；增强 `test/prediction.test.mjs` 到 18 项（子代理过滤、
  真 LRU、迁移保存失败重试、多种子分层区间校准）。
- `tools/cordis-probe.mjs`：从已安装 DSH `app.asar` 解包真实 `@deepseek-ai/cordis` +
  `dsh-session-projection` 到临时目录，在真实 Cordis Context 与真实
  `SessionProjectionRegistry` 下加载本插件，验证 `summaryKeys()` 注册、通过真实
  registration handle `stateOf` 读取折叠状态、卸载 fiber 后注销；`sessionData` peer 为
  最小 stub。`test/cordis.test.mjs` 与 `tools/evaluate.mjs` 均运行该探针。
- `tools/dsh-contract.mjs` 增加 checks：`SessionSnapshot.subagent`、`SessionOrigin`、
  列表摘要 `origin?`、额外 `TurnEndReason` kind（`max-tokens`/`interrupted`/`forked`）。
- `tools/evaluate.mjs` 增加终态/权威/coalescing/子代理/迁移/LRU/真实 Cordis 行为校验与
  多种子分层区间覆盖检查，共 25 项（旧 17 项 + 新增 8 项）；保持无评分制。
- 版本 0.6.1，`data-dsh-rp`、README/DETAIL/CHANGELOG、locale 元信息同步；`engines.dsh`
  与 `dsh.client.inject` 不变。

### Tests

- 全部 **70 项**测试通过（原 40 项 + 预测 18 项 + 终态 8 项 + Host 投影 3 项 + 真实 Cordis
  1 项）；`node tools/evaluate.mjs` 25/25 checks 通过；`sh ci/verify.sh` 通过。
- 离线确定性基准（240 个合成 log-normal 样本、237 次滚动预测）：MAE 12,396.6ms、
  中位相对误差 31.5%、名义 80% 区间覆盖率 83.1%；多种子分层实测约 80%–85%。

## 0.6.0 — 2026-12-15

按用户纠正把产品目标从「诚实进度/已用时」改回**任务耗时预测**（默认任务 = 一次用户请求 /
一个 turn），保留已修好的状态机、旧清单守卫、后台观察、等待冻结与清理行为。

### Added

- 主显示预计总时长 + 预计剩余时间（active time，不含等待审批/回答）；冷启动显示
  「预计耗时学习中 · 样本 n/3」；等待确认冻结剩余；超过点估计显示「比预计更久」并给出
  更新范围；刷新后未观察起点显示「预计 X · 剩余未知」且不学习该轮。
- 成功轮次 active 时长学习：观察空闲→运行到结束，扣除审批/问题/计划等待；错误/取消/
  blocked 轮次排除。按会话（最多 30 个样本、最多 32 个会话）与全局（最多 120 个样本）
  分别保存到 `localStorage['dsh-task-progress.eta.v2']`，仅数字毫秒，不存内容。
- 旧 `dsh-task-progress.eta.v1`（`avg`/数字）迁移为每池 1 个初始样本后升级为 v2 并移除旧键。
- 稳健统计：层级选择（本会话 ≥3 否则全局 ≥3 否则学习中）、中位数点估计、log 空间
  80% 预测区间（MAD/IQR 稳健离散度 + 最小 log 离散度 0.15 + Student-t 小样本因子 +
  `sqrt(1+1/n)` 观测项）；超预计尾部范围公式。
- 宿主半边注册零依赖 `taskProgressTurn` 会话投影（`turn/start` / `turn/end` 的
  `reason.kind`、`endedCount`、`running`），summary 可见；客户端用它排除 aborted/error/
  blocked、判定后台轮次成功与否并延迟解析晚到 outcome；无投影时退回 `lastAgentError`
  基线的行内回退。
- `test/prediction.test.mjs` 覆盖冷启动、成功/失败/等待扣除、取消 outcome/晚到 outcome、
  后台学习、持久化、旧 key 迁移、隐私/有界存储、存储不可用、超预计、todos 次要、离线
  准确度；`test/host.test.mjs` 覆盖宿主投影折叠/schema/注册。
- `tools/dsh-contract.mjs` 扩展真实 `app.asar` 契约检查：`turn/start`/`turn/end` 事件、
  `TurnEndReason` 四种 kind、`SessionEvent.time`、`ProjectionDefinition.stateSchema`/
  `apply` 与 `stateSchema.parse` / `viewSchema.parse` 运行时契约。

### Changed

- 预计剩余 = 预测总时长 − active 已用，每秒更新；等待确认期间冻结且不重绘；todos 只作次要
  精确进度/计数展示（严格 completed/total、in_progress 不加分），不再作为主标签。
- 版本升至 0.6.0，`data-dsh-rp` 同步；locale 文案、README/DETAIL/示意图重写为耗时预测
  说明；`engines.dsh` 保持 `>=0.3.0-rc.2 <0.4.0`。
- 离线确定性基准（240 个合成 log-normal 样本、237 次滚动预测）：MAE 12,396.6ms、
  中位相对误差 31.5%、80% 区间覆盖率 80.6%。

### Removed

- 删除以「处理中 · 已用时」为主标签的 0.5.0 展示口径（active 仅用于剩余计算/学习/完成
  tooltip）；删除 `progress.percent`/`working`/`elapsed`/`elapsedUnknown` 词典键。

### Tests

- 保留原有 40 项状态机/契约测试并更新到预测行为，另增 14 项预测/准确度测试 + 3 项宿主
  投影测试，共 57 项全部通过；`tools/evaluate.mjs` 无分数校验全过。

## 0.5.0 — 2026-12-15

围绕「诚实进度」重写进度模型，并修复状态机与 DSH 0.3.0-rc.2 契约问题。

### Changed

- 有当前轮任务清单时：百分比严格为 `floor(completedRows / totalRows × 100%)`，
  只显示 `x/y` 与「进行中 N」；`in_progress` 不再加 0.5 分，也不再与耗时加权混合。
- 没有可采信清单时：进度条改为不确定扫光，文案为「处理中 · 已用时 `m:ss`」或
  「处理中 · 已用时未知」；不再按时间外推百分比、不封顶 99%、不显示「比预计更久」
  「收尾中」「约 xx%」。
- 旧轮清单不采信：新一轮从空闲进入运行时记录当时可得的 `todos` 投影指纹
  （行内 `useProjection` 或全局快照 `projectionsBySession`），只有宿主在
  `turn/start` 清成 `null` 或模型写入不同清单后才采用；后台启动但未取得启动投影时，
  按宿主已清空投影的语义采信之后看到的新清单，不再把新清单误判成 stale；页面加载即
  已在运行的轮次采信当前投影但起点记为未知。
- 已用时只对页面亲眼看到起点（空闲→运行）的轮次计时；等待确认期间冻结并扣除等待
  时间；墙钟与单调时钟偏差/回退（休眠、改系统时间）降级为「已用时未知」。
- 引擎范围改为 `>=0.3.0-rc.2 <0.4.0`；`dsh.client.inject` 补齐直接依赖的客户端包
  （conversation / session / session-status / session-controller / renderer / locale），
  客户端模块 `inject` 增加 `uiSession`。
- 样式改用统一不确定态类 `is-indeterminate`，保留 `is-preparing`/`is-working`/
  `is-blocked`/`is-running`/`is-done`/`is-failed`，维持既有槽位、宽度几何、主题令牌、
  强制配色与减少动态效果支持。

### Removed

- 删除 ETA 学习模型、`localStorage` 均值/慢轮次高水位、15 分钟工具预算、
  时间百分比曲线、99% 封顶、`progress.approx`/`progress.eta`/`progress.stalled`/
  `progress.finishing` 词典项。
- 删除 `sessionStorage` 起点恢复、30 秒心跳与 `pagehide` 落盘（不再有信任窗相等、
  多标签写冲突）；删除重复学习路径及 blocked 标记被消费后仍学习的问题。
- 删除误导性的 100 分自评 `docs/SCORE.md`；`tools/evaluate.mjs` 改为只输出逐项
  通过/失败的契约校验脚本。

### Fixed

- 新一轮在完成 3 秒 / 出错 5 秒停留期内开始时，不再闪一帧旧轮的 100% 或红色失败；
  停留状态按「会话 + 轮次 + 起点/unknown」键立即重置。
- `lastAgentError` 晚到（含完成停留超时之后）会重算为红色「出错」，且永不显示 100%。
- 等待审批时 `PendingApproval.displayReason` 按 `{ en, [locale] }` 对象本地化取值；
  优先使用注入的 `ctx.locale` 服务（`resolveText` + 活动语言并订阅切换），回退页面
  语言；question / plan-review 无 reason 时显示通用文案，不再把对象塞进文案。
- `lastAgentError` 改为每轮记录基线：只有本轮新增/变化的错误才判定 failed，队列自动
  续轮沿用上一轮旧错误时不再被误报「出错」；本轮晚到错误仍显示失败（重复同一文本的
  错误受快照无轮次字段限制）。
- 修正错误基线捕获顺序：先保存此前已观察的 `lastError`，新轮基线只取此前观察值
  （无此前观察则 `null`，绝不取当前快照 error 作基线），删除运行中把首个 error 补作
  基线的路径；后台错误切回、运行沿与错误同批合并、显式 prompt 清空后快速失败均显示
  「出错」，队列成功续轮仍不误报（无此前观察/重复同文本限制已写入 README）。
- 全局列表待命会话只保留轻量成员集合，不再为所有待命会话建立重型记录；每次全局快照
  只做一次线性扫描和一次回收（O(n)），空闲重型记录以上限 64 按最近观察时间回收，当前
  行/运行中/新出现 running 会话绝不淘汰（同时运行超过 64 个时可超过 64 条），避免列表
  增长导致内存和快照耗时退化。
- 当前行 `running` 以 `useSession` 为准，全局 `sessions.list` 只驱动后台会话；行 effect
  依赖记录运行态，列表摘要短暂报 `running=false` 不会把当前行卡在「准备中」。
- 新增 `tools/dsh-contract.mjs`：直接读取已安装 DSH 的 `app.asar` 源码校验字段名、
  快照形状、`awaitingFirstTurn` 语义、`todos` 投影清空、locale `resolveText/subscribe`
  与槽位顺序（可由 `DSH_APP_ASAR` 覆盖路径），不再只依赖自行为测试桩。
- 等待交互由行内与全局 `uiSession.pendingInteractions` 两个幂等来源统一喂给 tracker，
  切换会话/卸载行时仍能冻结并扣除等待时间。
- 行卸载清理定时器、`visibilitychange`、tracker 与 locale 订阅；全局 sessions/pending
  订阅随插件生命周期保留并在插件销毁时释放，同时清理样式节点。

### Tests

- 重写 `test/harness.mjs`（假 setTimeout/setInterval、document/sessions/projections/pending 快照、locale 服务）
  与 `test/client.test.mjs`、`test/hardening.test.mjs`。
- 覆盖精确百分比、多 `in_progress`、无清单不确定态、准备中、完成/失败停留与
  `lastAgentError` 晚到、等待 `displayReason` 对象与通用文案、等待冻结/扣时、新一轮在
  hold 内开始、旧部分完成/全完成清单不采信、切换会话、后台全局观察、刷新已用时未知、
  多标签无存储访问、时钟跳变/回退、隐藏页暂停重绘、卸载/销毁清理边界、2000 会话快照
  重型记录有界/线性、当前/运行会话保留、队列续轮旧错误不误报、后台错误切回与合并
  错误仍判失败、显式 prompt 清空后快速失败、无基线首见错误、全局/行 running 不一致
  不卡准备中、后台启动新清单不被判 stale、宿主 locale `resolveText` 优先、
  `awaitingFirstTurn` 真实语义、无伪造 99%。
- `tools/evaluate.mjs` 静态与行为契约校验全过（含读取已安装 app.asar 的 34 项契约检查）；
  `ci/verify.sh` 运行测试 + 校验。

## 0.4.1 — 2026-12-07

在 0.3.1 的保守时间口径上补「等待你确认」。

### Added

- 读取 `useSessionStatus` 的 `pendingInteraction`：审批 / 问题 / 计划确认期间，行切换为
  琥珀色「等待你确认」，副文案带原因（悬停可见全文），百分比冻结、不再朝 99% 爬。
- 等待时间从显示计时中扣除；整轮不进入平均耗时样本，避免一次审批把之后的预算拖长。
- 行根节点带 `data-dsh-rp` 版本标记，评分脚本校验它与 `package.json` 一致。

### Fixed

- 0.4.0 的树覆盖了并行合入的 0.3.1 时间模型。0.4.1 以 0.3.1 为基座重放等待确认逻辑，
  15 分钟工具窗口、99% 封顶、慢轮次高水位全部保留。

### Tests

- 29 项契约测试；45 项评分检查（新增 blocked 轮次与 `VERSION` 一致性）。

## 0.3.1 — 2026-12-07

Merged onto 0.3.0 (rc.1 / narrow-screen / contrast / error state) and replaced the time
model with the conservative “count every tool timeout” budget.

### Changed

- Every turn budget floors at **15 minutes** — persistent bash 5 min + `jobs.wait` 10 min —
  so a long tool can no longer freeze the bar near completion.
- Learned average ×1.5 and a per-Session slow-turn high-water ×1.1 (0.8 decay per turn);
  budget ceiling 3 hours.
- Running ceiling 97% → **99%**, percentages round up; `100%` only on a real finish.
- Stall threshold 2.5× average → **4× conservative budget**; copy is “比预计更久” /
  “Longer than expected”. Error turns keep their red “出错” state (≤99%).
- A 30-minute turn reads about 86% and keeps moving; it no longer freezes at 97%.
- 28 tests, 45 hermetic checks, mutation-tested (94–96 on each regression).

## 0.3.0 — 2026-12-07

适配回本机实际运行的 DeepSeek Harness 0.2.2-rc.1，并补齐窄屏与可访问性。

### Fixed

- 引擎下限从 rc.5 降到 rc.1。0.2.2 用到的客户端契约（dock 的 `useSessions` /
  `useProjection` / `useSession`、客户端 `sessions` 服务、`--dsw-alias-*` 与
  `--dsh-composer-*` 令牌）在 rc.1 上逐项复核存在；rc.5 的门槛会让插件在这台机器上
  完全装不上。
- 以 agent error 结束的轮次不再显示 100%「完成」，改为红色「出错」停留 5 秒；百分比
  停在真正走到的位置（≤97%），且仍不进入平均耗时样本。
- 百分比与副文案拆成两个节点：窄屏先省略 `3/7`，不再把 `约 62%` 截成 `约 6…`。

### Changed

- 新会话的首次估计优先使用跨会话学习的平均耗时（0.7 旧 + 0.3 新），45 秒只是最后的兜底。
- 轨道宽度改为 `clamp(72px, 16vw, 120px)`；`≤380px` 收起副文案并缩到 56px。
- 新增 `prefers-contrast: more` 与 `forced-colors: active` 配色；长时间无清单且超过
  2.5 倍 ETA 时，进度条改用 warn 色。
- 测试从 25 项增至 27 项；评分脚本同步 rc.1 门槛、全局均值语义与嵌套文本读取。

## 0.2.2 — 2026-12-07

Hardening release after an external review of the 0.2.1 bundle.

### Fixed

- A completion flash no longer follows the user into another Session: the “完成” row is
  bound to the Session that produced it, and a Session switch during the 3 second hold
  clears it.
- A guessed turn start (a turn already running at page load) is no longer promoted to an
  exact sample when the user switches into that Session. `exact` is now persisted and read
  back, so a guess can never teach the average.
- Running Sessions are heartbeated from the plugin instead of from the mounted row, so a
  turn that starts in a background Session can still be resumed after a reload.
- The stale “all done” todo list is detected by content fingerprint, not by array identity;
  projection rebuilds no longer make a leftover list look like this turn's progress.
- Failed turns (an agent error) are no longer learned into the average turn duration.
- First paint no longer shows a stale percentage from the previous Session; it shows the
  honest indeterminate state until the first tick.
- Mounting in a hidden tab no longer starts the one-second repaint timer.
- A missing `t` function now falls back to the built-in dictionary with interpolation
  instead of rendering raw `progress.*` keys.
- The row width and padding now use the same two dock insets as the built-in composer card.
- RTL layouts grow the bar from the right edge and mirror the sweep animation.

### Changed

- `engines.dsh` raised to `>=0.2.2-rc.5`, the version the client contract was verified on.
- `files` now ships `test`; package metadata gained `author`, `repository`, `homepage`,
  `bugs` and a `./package.json` export.
- The scorecard was rewritten as a hermetic, behaviour-driven check suite: it executes the
  real `client.js` through the shared test harness and no longer reads local profile state.
  Mutation testing is recorded in `docs/SCORE.md`.
- Added `ci/verify.sh`, a one-command CI entry that runs the tests and the scorecard.
- Added user-facing detail documents and localized `meta.detail` links.

## 0.2.1 — 2026-12-07

- Fix the cross-Session progress reset: turn accounting is per Session, fed by the global
  `sessions` snapshot, with a 30 second heartbeat and `pagehide` persistence.
- Fix the stale leftover todo list, width alignment, and the 4s/3s preview text.

## 0.2.0 — 2026-12-07

- Rebuild for DeepSeek Harness 0.2.2-rc.5: todo-aware progress, reload resume, session
  average learning, 100-point scorecard.

## 0.1.0 — 2026-12-05

- First release: a time-based progress row above the composer.
