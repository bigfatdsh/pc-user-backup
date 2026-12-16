# Changelog

## 2.0.0 — 2026-12-15

兼容 DSH 0.3.0-rc.2 + dsh-orb 0.3.3；`engines.dsh = ">=0.3.0-rc.2 <0.4.0"`。

### Breaking changes

- **移除 `pinReasoningEffort` 与 `agent/request` 监听器**。DSH 0.3.0-rc.2 在
  `dsh-agent-loop` 的 `prepareRequest` 对 provider/model/reasoningEffort 做硬等值
  校验，改写请求配置会让整回合失败；该字段不再保留隐式兼容，从 Config、
  `cordis.patch.yml`、locale、测试与文档中删除。
- **移除系统提示改写**：删除 `policy` / `discipline` / `trimPrompt`、
  `lib/policy.js`、`system-prompt/assemble` 监听器及相关 fixtures/tests。不再压缩
  官方策略（会截断 orb 0.3.3 新增规则）、不再追加纪律、不再摘系统提示段，也不再把
  `no extra verification` 注入验收。`inject` 从 `['tools', 'systemPrompt']` 缩为
  `['tools']`。
- **移除 `imageRetentionWindow`**：旧实现只能转换当前结果、无法裁剪历史图片，语义
  不成立且会误删新帧。
- **配置校验改为零依赖 Standard Schema**：删除 `zod` / `createRequire` 动态加载；
  `Config` 始终可用，默认值、类型/范围校验生效；未知字段（含 1.x 遗留字段）报
  `ValidationError`。
- **版本与元数据**：版本升至 `2.0.0`，新增 `engines.dsh`；导出移除 `./policy`，
  新增 `./config`；删除 `policy` 相关 fixtures。

### Fixed

- **批处理截图策略**：不再对同一步第 2 条及之后观察结果无脑去图；按当前步
  `assistant/message` tool-call 顺序判断后续是否还有观察类调用，只去掉会被覆盖的
  中间帧，**保留本步最后一张观察截图**。步号/调用顺序/当前 call id 不可靠时一张
  都不丢。新增多动作、多屏、非观察后续调用、未知工具、缺少顺序、12 步 × 2 动作
  回放等回归测试。
- **`noEffectEscalateAfter`**：此前硬编码 3，现按配置阈值升级（>= 2）。
- **`noEffectRun` 清零**：画面变化（包括变化后命中旧图去重）或成功时正确归零；
  连续无效果升级逻辑与显示次数一致。
- **点击反馈坐标口径**：orb 0.3.3 默认 millifraction（0–1000），`hitAreaHint`
  阈值按口径换算（像素 80/40/600，0–1000 100/31/470）；从观察信封
  `<coordinate_space>` 与 orb 坐标模式事件自动识别，支持 `coordinateSpace`
  显式覆盖（auto / millifraction / pixel），偏移措辞随口径切换。
- **`observeUsage` 只统计 Computer Use 会话**：通过 `modeFor` 过滤其它预设，避免
  全局缓存指标被污染；清空日志不再宣称已移除的 reasoningEffort 归因。
- **`agentStepOf` 增量缓存**：插件内部用 `session/event` + 增量日志尾部扫描维护
  步号与当前步 tool-call 顺序；导出 `agentStepOf(agent, cache)` 支持复用缓存，
  不再每次全量扫描。
- **去重引用安全**：图片/文本去重范围限定当前 turn，新 turn 或 `compaction/*`
  清空；只有真正保留在上下文里的图片才可作为引用对象，被批处理省略或压缩掉的
  历史结果不会被引用；多屏观察逐图判定，不再只看第一张图；引用失效时保留当前图。
- **异常处理**：内部转换/事件跟踪/工具摘除异常吞掉并写 `warn`，不改变成功结果。
- **保留 post-execute 决策字段**：转换返回改为 `{ ...decision, content }`，
  `additionalContexts` 等字段不再丢失；下游已用 `value` 替换成功结果时直接原样
  返回（`value` 与 `content` 互斥，不覆盖 value）。
- **`image/offload` 清空去重引用**：把 `image/offload` 纳入上下文重置事件，旧图
  被投影成占位符后不再作为去重引用；保留当前图并重新登记引用。
- **当前 preset 判定统一**：优先读公开 `agentPresets.presetForSession(session)` /
  `composedPreset(agent.ctx)`，其次跟踪 `agent-preset/selected` 事件，最后回退
  `session.header.agentPreset`；post-execute、observeUsage、denyTools 补装与
  `agent/created` 共用同一判定，覆盖空白会话切到/切走 Computer Use。
- **点击基线安全**：只有当前图键与上一帧图键都可用且确认变化时才清零
  `noEffectRun` 并写 `clickHistory` 成功；首条观察/读不到字节时不误记成功。画面
  未变但保留当前图的路径也会登记 `retainedImages`，后续可安全引用去重。
- **drag 参数**：识别 orb 0.3.3 的 `start_position` / `end_position`，反馈保留
  起终点坐标，命中区推断以起点为准。
- **denyTools disposer 与真实语义**：按 agent 保存 `tools.restrict()` 返回的
  disposer，在 `agent/disposed`、preset 切出 Computer Use 与插件卸载时释放（含热挂载
  补装与 `agent/created`），并用 WeakRef 兜底避免强引用集合；监听
  `agent-preset/selected`（全局事件真实形状 `(sessionId, agentPreset)` 与
  `session/event`）幂等安装/释放限制。修正说明——DSH 的 `deny` 接受任意工具名
  （未知名字静默保留，不抛错不 warn）；非作用域 context、空 filter 或保留的 PTC
  程序入口 `run_code` 仍会让 `restrict()` 抛错并只 warn 跳过该工具。
- **事件去重与私有日志边界**：用事件对象 WeakSet + seq 去重，避免日志扫描与
  `session/event` 对同一事件（尤其 `compaction/end`）重复计数；`session.log` 仅作
  热挂载回填与测试桩兼容，并在注释中明确过渡属性边界。
- **清理死代码与文档**：移除未使用的 `clip` / `imagesOf` / `replaceImages` /
  `stableStringify` / `looksLikeComputerUseTools` 与不可达工具面兜底；README /
  WINDOWS / DISTRIBUTION 同步 drag、denyTools、`image/offload`、当前 preset 与
  批处理失败边界说明；中间帧说明提示最后调用失败时可能无新截图。
- **批处理门控与多屏反馈**：批处理去图前要求当前调用本身在
  `OBSERVATION_TOOLS`（`remote_fs_read` 等非 GUI 图像工具不再被误丢）；旧图未保留
  时 unchanged 的批处理说明改用中间帧提示而非“沿用上面那张”；多屏 + unchanged +
  clickFeedback 在 refsValid 时用一条反馈替换全部图片并保留信封文本。
- **观察作用域清理**：turn / compaction / `image/offload` / 坐标口径 / preset
  变化时清空 `noEffectAt`、`clickHistory`、`noEffectRun` 与去重引用，避免跨轮累积
  “第 N 次没效果”或旧口径参与 hitAreaHint。
- **`image/offload` 真实负载与哈希按需**：回归测试使用真实
  `{ targets: [{ seq, imageIndexes }] }` 覆盖 session/event 与 log 扫描两条路径；
  批处理要丢且无需反馈基线/去重判定的中间帧跳过读取字节与 SHA-256。
- **按需哈希回归修复**：`[screenshot, click]` 等当前帧为只读观察、但同一步后续
  还有 mutating 调用时仍计算中间帧指纹，保证后续 click 的 clickFeedback 基线与
  `noEffectRun` 正常累计；无 clickFeedback 且无需去重判定时仍跳过读取字节。
- **非 GUI 图像隔离**：`isObservation(content) && OBSERVATION_TOOLS.has(exec.name)`
  才进入 GUI observation 路径；`remote_fs_read` 等返回图片的非 GUI 结果保持原内容，
  不更新 `lastObservationKeys` / `retainedImages` / noEffect / clickHistory，也不被
  GUI 旧图去重替换。
- **agent/disposed 无条件清理**：`agent/disposed` 监听不再依赖 `denyTools` 配置，
  总是清理 `sessionAgents`（`sessionAgents.delete(agent.session)`）、`states` 与
  该 agent 的限制；`denyTools` 配置时额外监听 `agent/created` 与
  `agent-preset/selected`。
- 修复 `readBytes` 失败/附件服务缺失时的回退路径；保留失败结果、富内容块、空内容
  与其它预设的零侵入语义。

### Retained

- `dedupeImages` / `dedupeText`（含严格 SHA-256 模式、最小长度、按工具分表）
- `clickFeedback` / `noEffectEscalateAfter`
- 可选有损 `textCapHeadChars` / `textCapTailChars`（默认 0 关闭）
- 可选 `denyTools`（默认空；未知名字按 DSH deny 语义静默接受，限制随
  `agent/disposed`、preset 切出与插件卸载释放）
- 缓存用量观测（仅 Computer Use，卸载汇总日志）
- 自包含测试 136 项全绿（真实点击序列与用量序列回放）
