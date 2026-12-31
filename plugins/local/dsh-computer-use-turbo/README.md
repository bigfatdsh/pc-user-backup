# Computer Use 加速 · dsh-computer-use-turbo

给 DeepSeek Harness 的 Computer Use 模式省 token、减少重复截图与无效点击的 Host 插件。
它不新增预设、不改系统提示或官方策略、不改模型与 `reasoningEffort`，只处理工具结果侧：

```bash
node --test lib/index.test.js   # 136 项，全部通过（自包含，不读用户会话日志）
```

- 适用版本：`engines.dsh` = `^0.3.0-rc.2 || ^0.4.0-rc.1`（0.3.0-rc.2 契约基线，已在 DSH 0.4.0-rc.2 + dsh-orb 0.4.0 上完成兼容核对）。
- 零第三方依赖：`lib/config.js` 直接实现 Cordis 使用的 Standard Schema 配置校验。

---

## 1. 插件做什么

### 1.1 批处理中间帧去冗余（保留最后一张）

dsh-orb 每个 GUI 动作都会附带一张动作后截图，官方策略要求模型
“after the step, use the last image”。本插件利用**当前步的 assistant tool-call
顺序**判断哪些观察结果后面还有会返回截图的 GUI 调用：

- 只有当前调用之后、同一步里还有观察类工具调用（click / input_text / scroll /
  hotkey / wait / long_wait / screenshot / long_press / drag / open_in_browser /
  open_in_finder / list_apps / open_app）时，才把当前观察结果的图片去掉，并在原位
  保留前台应用信封文本与一句 `[turbo]` 说明；
- 当前调用本身也必须是观察类 GUI 工具：`remote_fs_read` 之类会返回图片的非 GUI
  工具即使后面跟着 GUI 调用，也不会被当成批处理中间帧丢掉；其结果保持原内容，
  不进入 GUI 图片去重，也不更新 `lastObservationKeys` / `retainedImages` /
  clickFeedback 状态；
- **本步最后一条观察结果的截图保留**；多屏观察同样只在被覆盖的中间帧里去图；
- 步号、`assistant/message` 的 tool-call 顺序或当前 `call_id` 任一读不到/不在列表里，
  一张截图都不丢（宁可少省，不可丢画面）；
- 步号与调用顺序由增量跟踪器维护：监听 `session/event`，并只增量扫描
  `session.log` 的新尾部事件，不再每次 O(n) 全量扫描；`agentStepOf(agent, cache)`
  也支持复用增量缓存。
- 边界说明：判断依据是调用顺序，不预知后续调用是否成功；若后面的观察调用失败
  没有截图，前面已被省略的中间帧不会回填（失败结果本身仍原样保留给模型）；
  中间帧说明文本也会提醒「最后一条动作失败/没有新截图时以之前最近一张有效截图
  为准，需要时重新观察」。

`dedupeImages: false` 只会关闭图片去重（同样保留批处理中间帧去图，并把点击反馈以
追加文本的方式保留，不删图）。

### 1.2 逐字节去重（图片 / 文本，限定当前 turn）

- **图片**默认要求 `strictImageDedupe: true`：用附件字节的 SHA-256 逐字节比较，
  单独一个 `attachmentId` 不足以命中；取不到字节就放弃本次去重。关闭严格模式后才
  退到内容寻址的 `attachmentId`。
- **文本**只对单块纯文本、长度 >= `textDedupeMinChars` 的非观察结果去重（多块结果
  的块边界是信息，不碰）。不同工具分表；跨会话隔离。
- **引用安全**：
  - 先去重表按 turn 归属，新 turn、压缩事件（`compaction/*`）或图片 offload
    （`image/offload`）发生时清空；
  - 只有**真正保留在上下文里**的图片才会登记为引用对象；被批处理省略的中间帧不会
    被后续去重引用；画面未变但因为没有可引用旧图而保留当前图时，也会把当前图登记
    为可引用对象；
  - 本来要引用一个已被省略/压缩/offload 掉的旧图时，保留当前图（不丢画面），必要
    时只追加点击反馈文本；
  - 说明里带上来源工具与 `call_id`，模型可以回指仍在上文的内容。
- 失败结果（`isError`）、富内容块、空内容、其它预设会话一律不改写。

### 1.3 点击反馈（clickFeedback）

会改变界面的动作（click / input_text / hotkey / drag / scroll / long_press /
open_app / open_in_browser / open_in_finder）之后，如果画面与上一条观察结果逐字节
相同：

- 反馈点名动作、坐标、该坐标第几次无效果、连续多少次无效果；
- 连续次数达到 `noEffectEscalateAfter`（默认 3）时升级为“停止逐点尝试、改用键盘”；
- 只要画面发生变化（包括变化后命中了旧图去重），连续无效果计数就归零；只读动作
  （screenshot / wait 等）不会触发点击归因；
- **无基线不误记成功**：首条观察没有可比基线、或当前/上一帧的图键不可用（例如严格
  模式下读不到字节）时，不把这次点击记成成功，也不清零连续无效果计数；
- **作用域清理**：turn 切换、`compaction/*`、`image/offload`、坐标口径变化或
  preset 切换都会清空 `noEffectAt` / `clickHistory` / 连续计数，避免跨轮累积
  “第 N 次没效果”或旧坐标口径参与 `hitAreaHint`；
- **坐标口径适配**：定时从观察信封的 `<coordinate_space>`（`0-1000` 或 `pixels`）
  以及 orb 的坐标模式会话事件（`computer-use/coordinate-mode` /
  `plugin:computer-use/coordinate-mode`）自动识别，识别不到按 orb 默认
  `millifraction`（0–1000）；也可用 `coordinateSpace` 显式固定。
  - 命中区推断阈值按口径分别换算：像素 `80 / 40 / 600`，0–1000 `100 / 31 / 470`；
  - 偏移建议措辞随口径使用“10–20 像素”或“0–1000 坐标空间里偏移 10–20 个单位”。
- **drag 参数**：orb 0.3.3 的 drag 使用 `start_position` / `end_position`；反馈保留
  起终点（`drag [x, y] → [x, y]`），命中区推断与点击记录以起点为准。单点工具使用
  `position`，同时兼容旧的 `from_position` / `to_position`。

### 1.4 可选的保守功能

- `textCapHeadChars` / `textCapTailChars`：对非观察纯文本结果做**有损**留头留尾，
  默认都为 0（关闭）。截断会留下明确的 `characters trimmed` 说明。
- `denyTools`：从 Computer Use 会话工具表里逐个摘掉指定名字的工具，默认空数组。
  DSH 0.3.0-rc.2 的 `tools.restrict({ deny })` 接受任意名字（未知/暂不存在的工具名
  也合法，静默接受，不抛错也不 warn）；会抛错的情形是非 agent 作用域的 context、
  空 filter，或 deny 中包含保留的 PTC 程序入口 `run_code`——逐个提交时只影响该
  工具并写 `warn`。每个 agent 的 restrict disposer 分别保存，在 `agent/disposed`、
  preset 切出 Computer Use 与插件卸载时释放，并在切回 Computer Use 时重新安装；
  不再用跨 agent 的强引用集合拖延到插件卸载。插件无条件监听 `agent/disposed`
  （清理 `sessionAgents` / `states` 与该 agent 的限制），配置 `denyTools` 时额外
  监听 `agent/created` 与 `agent-preset/selected`。代价是工具表变化会让本会话 KV
  缓存前缀一次性失效，收益主要是防止模型误调无关工具。
- 缓存用量观测：通过 `session/event` 读取 `assistant/message.usage`，**只统计**
  当前生效 preset 属于本插件启用范围（默认 `computer-use`）的会话，用于卸载日志里
  的命中率与整段前缀清空提示。插件不改写请求配置，因此无法再对请求头变化做归因。
  - **当前 preset 判定**：优先读公开的 `agentPresets.presetForSession(session)`，
    其次 `composedPreset(agent.ctx)`，服务不可用时跟踪 `agent-preset/selected` 事件，
    最后回退 `session.header.agentPreset`；post-execute、observeUsage、denyTools
    补装与 `agent/created` 共用同一判定。空白会话（尚未开始 turn）可通过
    `agent-preset/selected` 切换 preset：切到 `computer-use` 立即生效，从它切走后
    不再改写，并即时安装/释放该 agent 的 denyTools 限制；turn 开始后 preset 固定。

### 1.5 明确不做的事

| 不做 | 原因 |
|---|---|
| 改写策略 / 系统提示 | 上游策略会随 orb 升级变化，截断/改写会删掉新规则并削弱验收；本插件不注册 `system-prompt/assemble` |
| 回钉 `reasoningEffort` 或监听 `agent/request` | DSH 0.3.0-rc.2 的 step preparation 对 provider/model/reasoningEffort 做硬等值校验，改写会让整回合失败 |
| 删除历史截图窗口 | 插件只能转换当前结果，无法回改历史消息；旧“观察窗口”会误删新图，已在 2.0.0 移除 |
| 改失败结果 / 富内容 / 其它预设 | 保持模型纠错依据与结构化输出完整 |

---

## 2. 配置

所有字段都有默认值；未知字段会被 Cordis 配置校验拒绝（`ValidationError`），用于让
拼写错误和 1.x 遗留字段当场暴露。

| 字段 | 默认值 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关；关闭后不注册任何监听器 |
| `presets` | `['computer-use']` | 生效的预设 id；空数组表示所有会话 |
| `dedupeImages` | `true` | 同 turn 逐字节相同截图替换为等价说明 |
| `strictImageDedupe` | `true` | 必须 SHA-256 字节相等才去重；否则放弃 |
| `dedupeText` | `true` | 同 turn 逐字相同纯文本结果去重 |
| `textDedupeMinChars` | `512` | 文本去重最小码点数（整数 >= 1） |
| `textCapHeadChars` | `0` | 文本留头码点数（整数 >= 0；有损，默认关闭） |
| `textCapTailChars` | `0` | 文本留尾码点数（整数 >= 0） |
| `denyTools` | `[]` | 要摘掉的工具名（字符串数组） |
| `clickFeedback` | `true` | 无效果点击反馈 |
| `noEffectEscalateAfter` | `3` | 连续多少次无效果升级（整数 >= 2） |
| `coordinateSpace` | `'auto'` | `auto` / `millifraction` / `pixel` |
| `logSavings` | `true` | 卸载时写省量汇总日志 |
| `verboseMetrics` | `false` | 日志附分项统计 |

配置校验实现约定（`lib/config.js`）：

- `Config` 导出 `~standard`（version 1, vendor, validate），同步返回 `{ value }` 或
  `{ issues }`，正好符合 Cordis `resolveConfig` 的调用契约；
- `validateConfig` 支持 `undefined` / `null` 视为空配置，其他非对象报 issue；
- 所有默认值在每次校验时重新生成，数组字段不共享；
- 已移除字段（`pinReasoningEffort`、`policy`、`discipline`、`trimPrompt`、
  `imageRetentionWindow`）不再兼容，出现在配置里会得到明确的未知字段报错。

---

## 3. 2.0.0 破坏性变更（从 1.x 升级）

1. **移除 `pinReasoningEffort` 与 `agent/request` 监听器**：不再改写
   `reasoningEffort` / 请求配置；从 Config、`cordis.patch.yml`、locale、测试与文档
   中彻底删除。请删掉配置里的该字段（其它任意未知字段也会被拒绝）。
2. **移除系统提示改写**：删除 `policy` / `discipline` / `trimPrompt` 及
   `lib/policy.js`、`system-prompt/assemble` 监听器；不再压缩官方策略、不追加纪律、
   不摘提示段。
3. **移除 `imageRetentionWindow`**：旧实现只能在当前结果上替换图片、无法裁剪历史，
   语义不成立；长会话上下文请交给 DSH 自身的压缩机制。
4. **修复批处理截图策略**：不再“保留第一条、丢弃其余”，改为按当前步 assistant
   tool-call 顺序只丢弃会被后续观察覆盖的中间帧，保留最后一张；并补充回放/边界测试。
5. **修复配置校验**：移除 `zod` 动态加载，改为零依赖 Standard Schema；默认值、
   类型/范围校验、未知字段行为在无第三方依赖时也始终生效。
6. 版本号 `2.0.0`，增加 `engines.dsh >=0.3.0-rc.2 <0.4.0`；详见
   [CHANGELOG.md](CHANGELOG.md)。

---

## 4. 测试与验证

```bash
# 使用 DSH 自带 Node 或任意 Node >= 20
node --test lib/index.test.js
```

136 项测试覆盖：

- `content.js` 纯函数与 `config.js` Standard Schema / 去重 / 截断；
- 插件装配：默认注册 `tools/post-execute`（prepend）、`session/event` 与
  `agent/disposed`（清理 `sessionAgents` / `states` / denyTools），配置
  `denyTools` 时额外注册 `agent/created`、`agent-preset/selected`；不注册
  `agent/request` / `system-prompt/assemble`；失败/富内容/其它预设原样放行；
  内部异常吞掉并 `warn`；
- 批处理：同一步 3 动作前两条去图/最后一条保留、多屏、后续非观察/未知工具保留、
  缺少调用顺序保留、12 步 × 2 动作回放每步保留最后一张；
- 去重引用安全：同 turn 跨步去重、新 turn/压缩清空、被批处理省略的旧帧不被引用、
  多屏部分变化只替换相同帧、严格/非严格字节比较、跨 Agent 隔离；
- 点击反馈：0–1000 与像素口径、命中区阈值换算、`noEffectEscalateAfter` 配置、
  画面变化/回到旧屏时连续计数清零、真实点击序列回放；
- 用量观测：只统计 Computer Use 会话、清空识别、真实用量序列回放；
- `denyTools`（含 disposer 在 `agent/disposed` / 切出 / 卸载释放、未知名字静默、
  `run_code` 等真实错误 warn）与卸载汇总日志；
- 评审回归：`decision.additionalContexts`/`value` 保留、`image/offload` 清空引用、
  当前 preset 切换两个方向、drag 起终点、首帧/不可比较不记成功、未变保留图登记
  `retainedImages`、真实事件顺序不重复折叠、坐标口径与回归回放。
- 三轮评审补充：非 GUI 图像工具不被批处理去图、旧图被省略后 unchanged 说明检查
  refsValid、多屏 unchanged + clickFeedback 一次替换全部图片、turn/compaction/
  coordinateMode/preset 变化清空 noEffectAt/clickHistory、`image/offload` 真实
  payload（session/event 与 log 扫描双路径）、denyTools 的 `agent-preset/selected`
  切换与 `agent/disposed` 释放、批处理中间帧按需哈希。
- 最终回归修复：`[screenshot, click]` 中 screenshot 中间帧在后续存在 mutating
  调用时保留 clickFeedback 基线、非 GUI 图像不污染 GUI 基线与参考表、无
  denyTools 配置时 `agent/disposed` 也清理 `sessionAgents` 与 `states`。

测试夹具 `lib/__fixtures__/click-sequence.js` 与 `usage.js` 内嵌真实点击/用量数据，
不读取用户会话日志。

---

## 5. 安装与分发

- 给别人用：见 [DISTRIBUTION.md](DISTRIBUTION.md)（打包、安装、验证、卸载）。
- Windows 说明：见 [WINDOWS.md](WINDOWS.md)。
- 本插件**不新增预设**：装完后预设选择器里没有新名字是正常的，打开 Computer Use
  模式即生效，其它预设完全不受影响。

## 6. 许可

MIT。
