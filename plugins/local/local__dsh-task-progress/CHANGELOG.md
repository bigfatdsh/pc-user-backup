# Changelog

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
