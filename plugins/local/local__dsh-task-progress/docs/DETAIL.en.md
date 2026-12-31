# Request time estimate

A slim row above the composer that predicts time for **one user request / one turn**:

```
预计 2:30 · 剩余 1:10 · 常见 1:50–3:20 · 本会话 8 样本 · 2/5
预计耗时学习中 · 样本 1/3
```

While idle nothing is shown. While running, the primary label is the **estimated total plus
estimated remaining active time** (approval/question/plan waiting excluded) — not "how long
it has already run." Waiting for you freezes the remaining time and shows the reason. Terminal
copy is derived from the Host projection's `lastKind` + `endedCount`: `completed` → green
"完成" (tooltip actual active duration); `error` → red "出错"; `aborted` → neutral "已取消";
`blocked` → neutral "已停止 · 等待受限"; `max-tokens` / `interrupted` / `forked` / unknown
extension → neutral "已结束". **Cancelled, blocked, error and unknown outcomes never show green
done or 100%.** Only a completely absent projection falls back to local `lastAgentError` for
done/error; a delayed projection stays neutral `pending` and never guesses a color.

![Preview](preview.svg)

## How the prediction is built

1. **Samples**: only turns observed going idle→running on this page are timed; `active =
   wall running time − pending approval/question/plan waiting`. The Host half registers the
   `taskProgressTurn` projection over `turn/start` / `turn/end`; only
   `turn/end reason.kind === 'completed'` becomes a sample — `aborted` (cancel), `error`,
   `blocked`, `max-tokens`, `interrupted`, `forked` and unknown extensions are excluded.
   Background turns use summary projection values. When a Host outcome exists it is the
   **authority for learning and terminal display**: a local `lastAgentError` change cannot veto
   Host `completed`, and a non-completed outcome is never learned. Without the host projection
   the mounted row falls back to the `lastAgentError` baseline and background turns are not
   learned. **Only `origin !== 'subagent'` sessions are observed**; a row with
   `SessionSnapshot.subagent !== null` renders nothing and never learns. `side`/`rewind` remain
   user sessions. If several turns end between observations (`endedCount` jumps by >1), the
   sample is conservatively dropped (terminal copy still shows the latest `lastKind`).
2. **Storage**: `localStorage['dsh-task-progress.eta.v2']` stores only
   `{ version: 2, global: number[], sessions: { [sessionId]: number[] } }` — global max 120,
   per-session max 30, max 32 sessions (true LRU: a new sample moves the Session to the end),
   numeric milliseconds only (no message/todo content). Legacy `dsh-task-progress.eta.v1` `avg`
   values migrate as one initial sample per pool; **the old key is removed only after v2 saves
   successfully** and is retried on the next mount otherwise.
3. **Estimator**: session history if ≥3 samples, else global history if ≥3, else "预计耗时学习中"
   with sample progress. Point estimate = median active duration. The nominal/approximate 80%
   prediction interval uses log-space dispersion
   `sigma = max(1.4826·MAD, IQR/1.349, s_log, 0.15)` (`s_log` corrects small-sample MAD/IQR
   underestimation; 0.15 is a log-dispersion floor, not a duration floor), the expanded Student-t
   small-sample factor `t80(n−1)` and the observation term `sqrt(1 + 1/n)`:
   `center ± half`, `half = t80(n−1) · sigma · sqrt(1 + 1/n)`.
4. **Running**: `remaining = max(0, center − active)` updates every second; waiting freezes it
   without repainting. Once `active > center`, the row shows "比预计更久" with
   `tail = max(high−center, 0.25·center, 15s)`, remaining range `[ceil(0.25·tail), tail]` and
   updated total range `[active+low, active+high]` (`low` uses `ceil` as documented). Completion
   puts the actual active duration in the tooltip.
5. **Todos** are secondary: exact `floor(completed/total)` percentage (`aria-valuenow`), count
   and in-progress number; stale lists are still rejected until `turn/start` clears them or the
   content changes. No reliable calibration exists yet, so todo count does not adjust time.

## Offline accuracy

A deterministic fixed-seed benchmark (240 synthetic log-normal active samples, median 30s,
log sigma 0.45, rolling predictions from the previous 3–30 samples, 237 predictions) gives
**MAE ≈ 12.4s**, **median relative error 31.5%**, nominal 80% interval coverage **83.1%**.
A multi-seed stratified calibration (σ=0.25/0.45/0.70, n=3/5/10/20, 5 seeds × 240 predictions
per stratum) measures roughly **80%–85%** (about 79.7%–85.3% across parameterizations); the docs explicitly call this
a nominal/approximate 80% interval, not an exact 80%. This is a synthetic regression benchmark,
not a real user-log evaluation.

## Edges and limitations

- **Unknown start is not invented**: a page loaded mid-turn shows `预计 X · 剩余未知` and the
  turn is not learned.
- **Cancel visibility needs the host projection**: the 0.3.0-rc.2 client snapshot has no
  cancel signal; without `taskProgressTurn` only `lastAgentError` failures are excluded and
  background turns are not learned.
- **Delayed/stalled host projection**: ending while the projection has not advanced stays
  neutral `pending` and never flashes green; if it never advances the row can disappear without
  a terminal flash.
- **Fast multiple turns**: when `endedCount` jumps by >1 the sample is not learned; terminal copy
  only reflects the latest `lastKind`.
- **Subagent filter scope**: only `origin === 'subagent'` and `subagent !== null` rows are
  excluded; `side`/`rewind` still count, and a summary without `origin` is treated as ordinary.
- **Legacy migration is small**: `eta.v1` contributes one `avg` sample per pool, so old users
  may still see the learning state first.
- **Repeated identical error text**: without the projection the unchanged snapshot value
  cannot be distinguished; with the projection `reason.kind` handles it.
- **Clock anomalies**: system sleep, backwards wall time or a >5s wall/monotonic disagreement
  makes this turn's active time unknown (`剩余未知`, not learned).
- **Multi-tab**: same-origin/profile tabs share one localStorage; last-writer-wins means
  concurrent samples may overwrite each other (only affects sample counts). The separate-storage
  test verifies module isolation, not conflict resolution.
- **Real GUI reload**: verified through the real Cordis projection lifecycle probe, real
  app.asar source contract and the offline harness; the final GUI page reload/refresh remains
  for the lead to confirm.
- **Lifecycle**: unmounting the row clears timers, `visibilitychange`, tracker and locale
  subscriptions; global sessions/pending subscriptions live for the plugin lifetime and are
  released on plugin dispose together with the style node. LocalStorage history persists across
  reloads.

## Read and written state

Reads the current Session's `todos` projection, `SessionSnapshot` (`running` /
`awaitingFirstTurn` / `lastAgentError` / `subagent`), `sessionStatus.pendingInteraction`, the
global sessions list (`running` / `origin` / `taskProgressTurn`). Writes its own style node, slot registration and
a numeric-only `localStorage` history. No network, no session mutation, no extra model calls
and no reading of user session logs.

## Compatibility

DeepSeek Harness `^0.3.0-rc.2 || ^0.4.0-rc.1` (verified by `tools/dsh-contract.mjs` reading the
installed `app.asar` sources: slot contract, `todos` projection, `sessionStatus` Map,
`displayReason` object, `useSessionStatus` injection, `awaitingFirstTurn` semantics, locale
`resolveText`, `turn/start` / `turn/end` events, extended `TurnEndReason` kinds,
`SessionSnapshot.subagent`, `SessionOrigin`, the `origin?` summary field and the
`ProjectionDefinition` `stateSchema.parse` runtime contract). Pure browser module + zero-dependency host projection
shared by mobile / Web / desktop; narrow screens keep the primary label, with high-contrast,
forced-colors and reduced-motion support. `tools/cordis-probe.mjs` runs the shipped host half
under the real Cordis Context and real `SessionProjectionRegistry` to verify registration,
reading via `stateOf` and unregistration (with a minimal `sessionData` stub).
