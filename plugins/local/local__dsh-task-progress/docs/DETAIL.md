# 请求耗时预测

输入框上方一条按「一次用户请求 / 一个 turn」预测耗时的细行：

```
预计 2:30 · 剩余 1:10 · 常见 1:50–3:20 · 本会话 8 样本 · 2/5
预计耗时学习中 · 样本 1/3
```

模型空闲时不显示；运行中主标签是**预计总时长 + 预计剩余时间**（active time，不含等待审批/
回答的时间），不再以「已运行多久」为主显示。模型等你确认时冻结剩余时间并显示原因。
终态优先由 Host 投影的 `lastKind` + `endedCount` 推导：`completed` → 绿色「完成」（tooltip
给出实际 active 耗时）；`error` → 红色「出错」；`aborted` → 中立「已取消」；
`blocked` → 中立「已停止 · 等待受限」；`max-tokens` / `interrupted` / `forked` / 未知扩展 →
中立「已结束」。**取消、blocked、error、未知终态永不显示绿色完成或 100%**。只有投影完全
不存在时才回退本地 `lastAgentError` 判断完成/出错；投影延迟未推进时保持中性 `pending`，
不猜颜色也不闪绿色。

![示意](preview.svg)

## 预测怎么来

1. **学习样本**：只在页内观察到「空闲→运行」的轮次计时；`active = 运行墙钟 − 等待审批/
   问题/计划确认时间`。宿主半边注册 `taskProgressTurn` 投影（`turn/start` / `turn/end`），
   只有 `turn/end reason.kind === 'completed'` 的轮次成为样本；`aborted`（取消）、`error`、
   `blocked`、`max-tokens`、`interrupted`、`forked` 和其他扩展 kind 排除。后台轮次通过
   summary 投影值同样判定；有 Host outcome 时它就是**学习与终态的权威**：本地
   `lastAgentError` 变化不能否决 Host `completed`，也不能把非 completed 变成成功。
   没有宿主投影时，挂载行退回 `lastAgentError` 基线判断（新错误排除，成功学习），
   后台轮次不学习。**只观察 `origin !== 'subagent'` 的会话**；当前行
   `SessionSnapshot.subagent !== null` 时不显示、不学习。`side`/`rewind` 仍是用户会话。
   连续快速结束多轮导致 `endedCount` 相对本轮基线跳变 >1 时，**保守不学习该轮样本**；
   终态仍按最新 `lastKind` 显示（明确不是精确归属本轮）。
2. **存储**：`localStorage['dsh-task-progress.eta.v2']` 仅保存
   `{ version: 2, global: number[], sessions: { [sessionId]: number[] } }`：全局最多 120 个、
   每会话最多 30 个、最多 32 个会话（按最近学习样本排序的真 LRU，使用时移到末尾）；
   只存毫秒数字，不存消息/待办内容。旧 `dsh-task-progress.eta.v1` 的 `avg` 迁移成各池
   1 个初始样本后升级为 v2；**仅 v2 保存成功后删除旧键**，保存失败则保留旧键并在下次
   加载重试。
3. **估计**：本会话样本 ≥3 用本会话，否则全局样本 ≥3 用全局，否则显示「预计耗时学习中」
   和样本进度。点估计为 active 时长**中位数**；名义/近似 80% 预测区间用 log 空间离散度
   `sigma = max(1.4826·MAD, IQR/1.349, s_log, 0.15)`（`s_log` 纠正小样本下 MAD/IQR 的
   低估；0.15 是 log 离散度下限，不是时长下限）、扩展 Student-t 小样本因子
   `t80(n−1)` 和观测项 `sqrt(1+1/n)`：`center ± half`，其中
   `half = t80(n−1) · sigma · sqrt(1 + 1/n)`。
4. **运行中**：`剩余 = max(0, center − active)`，每秒更新；等待确认时冻结且不重绘。
   `active > center` 显示「比预计更久」，更新范围：
   `tail = max(high−center, 0.25·center, 15s)`，`预计还需 [ceil(0.25·tail), tail]`，
   更新总范围 `[active+low, active+high]`；`low` 使用 `ceil` 与文档一致。完成后 tooltip
   给实际 active 耗时。
5. **清单**：有当前轮 `todos` 时百分比只作次要辅助（严格 `floor(completed/total)`，
   只计 completed，进行中只显示数量；`aria-valuenow` 也是该精确清单比例）；旧清单仍按
   `turn/start` 清空或内容改写才采信。没有可靠校准前不用清单项数修正时间预测。

## 离线准确度

确定性测试用固定种子生成 240 个 log-normal active 样本（中位 30s、log 离散度 0.45）做
滚动预测（前 3–30 个样本预测下一个，共 237 次）：MAE 约 **12.4s**、中位相对误差
**31.5%**、名义 80% 区间覆盖率 **83.1%**。多种子分层校准（σ=0.25/0.45/0.70，
n=3/5/10/20，每层 5 个种子 × 240 次）实测约 **80%–85%**（不同参数约 79.7%–85.3%）；README/文档明确
这是“名义/近似 80%”而不是精确 80%。这是合成回归基准，不是用户日志评测。

## 边界与限制

- **起点未知不编造**：刷新后已在运行的轮次显示「预计 X · 剩余未知」且不学习该轮。
- **无宿主投影时取消不可见**：DSH 0.3.0-rc.2 客户端快照没有取消信号；没有
  `taskProgressTurn` 投影时只能按 `lastAgentError` 排除错误轮次；后台轮次不学习。
- **Host 投影延迟/停滞**：结束但投影未推进时保持中性 `pending`，不闪绿色；投影长期
  不更新时行可能直接消失而无终态闪条。
- **快速连续多轮**：`endedCount` 跳变 >1 时本轮样本不学习，终态只显示最新 `lastKind`。
- **子代理过滤范围**：只排除 `origin === 'subagent'` 与 `subagent !== null` 的行；
  `side`/`rewind` 仍计入；摘要缺 `origin` 字段时按普通会话处理。
- **旧版迁移样本少**：`eta.v1` 每个池只迁移 1 个 `avg` 样本，因此可能先显示学习中。
- **同文本重复错误**：无投影回退时，错误文本与基线相同无法区分；有投影时按 reason.kind。
- **时钟异常**：系统休眠、墙钟回退或墙钟与单调时钟偏差 >5s 时本轮 active 未知，
  显示「剩余未知」并退出学习。
- **多标签页**：同一 origin/profile 共享 localStorage，最后写入者生效，并发样本可能
  互相覆盖（只影响样本数）；测试中的独立 storage 只验证模块隔离，不解决写冲突。
- **真实 GUI 重载**：插件验证到真实 Cordis 投影生命周期、真实 app.asar 源码契约与离线
  harness；最终 GUI 页面刷新/重载由 lead 执行确认。
- **清理边界**：行卸载清理定时器、`visibilitychange`、tracker 与 locale 订阅；全局
  sessions/pending 订阅随插件生命周期保留，插件销毁（`ctx.effect` 清理）时释放并移除样式
  节点。`localStorage` 历史保留以跨刷新学习。

## 读什么、发什么

读取当前会话 `todos` 投影、`SessionSnapshot`（`running` / `awaitingFirstTurn` /
`lastAgentError` / `subagent`）、`sessionStatus` 的 `pendingInteraction`、全局会话列表的
`running`、`origin` 与
`taskProgressTurn` 投影；写入自身样式、槽位和纯数字耗时的 `localStorage` 历史。不联网、
不改会话内容、不额外请求模型、不读用户会话日志。

## 兼容

DeepSeek Harness `^0.3.0-rc.2 || ^0.4.0-rc.1`（`tools/dsh-contract.mjs` 直接读取已安装
`app.asar` 源码核对槽位、`todos` 投影、`sessionStatus` Map、`displayReason` 对象、
`useSessionStatus` 注入、`awaitingFirstTurn` 语义、locale `resolveText`、`turn/start` /
`turn/end` 事件、`TurnEndReason` 扩展 kind、`SessionSnapshot.subagent`、`SessionOrigin`、
`origin?` 摘要字段与 `ProjectionDefinition` 的 `stateSchema.parse` 契约）。纯浏览器模块 +
零依赖 Host 投影，手机 / Web / 桌面共用；窄屏保留主标签，支持高对比度、强制配色与减少动态
效果。`tools/cordis-probe.mjs` 在真实 Cordis + 真实 `SessionProjectionRegistry` 下验证
注册、读取（`stateOf`）与卸载生命周期（`sessionData` 为最小 stub）。
