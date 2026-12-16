# Changelog

## 2.0.0 — 2026-12-14

- Client UI: bundle now ships a `client.js` half and a `dsh.client` manifest. A compact status row in `conversation.composer.dock` shows the current turn's latest verification (passed / failed / not run, counts, source, attempt, time) and expands to list failed and skipped check names.
- Durable result events: each automatic or manual verification appends a `verify-gate/result` session event; the new `verifyGate` session projection folds it and clears on `turn/start`. Host `/verify status` and the Client row read the same result.
- Client localization (zh/en) and theme tokens; projection registration is fiber-owned and disposed with the plugin.
- Tests: 57 unit tests (including a JS-only client test with a stubbed React and real slot registration), 10 real-Cordis checks; live Slots inspection shows `verify-gate-status` active in `conversation.composer.dock`.

## 1.1.0 — 2026-12-14

- Change coverage: subscribe to `session/event` `workspace/changes` summaries so top-level sessions also detect changes made through non-`fs` paths (background bash, plugin direct writes, external processes) through the existing `dsh-workspace-changes` git snapshots and file captures.
- Per-check `files` globs: run a check only when a changed path matches one of its patterns; a manually invoked `/verify` still runs every check.
- Skip re-checking a command the model just ran successfully through the bash tool (same workdir, no edits afterwards).
- Reset per-turn change tracking on `session/event` `turn/start` so the first stop of a turn keeps the turn's recorded paths.
- `/verify status` shows the last automatic or manual verification result (status, counts, time, source).
- Tests: 55 unit tests and 9 real-Cordis checks.

## 1.0.0 — 2026-12-14

First release.

- Automatic verification gate on `agent/turn-stopping`: after a turn that changed workspace files, runs the project's checks and steers the model with bounded diagnostics when a check fails.
- Change tracking via `fs/*-intent` events and a conservative read-only classifier for `bash` tool calls.
- Check resolution: explicit row `checks` > `.dsh-verify.json` (searched upward from the session cwd) > auto-detection (package.json scripts, pytest markers, `Cargo.toml`, `go.mod`).
- Bounded retry loop: `maxAttempts` per turn, final "report to the user" notice when exhausted; no repeated runs without new changes.
- Missing-tool detection (exit 126/127, "command not found", `No module named pytest`, Windows "not recognized") marks checks as SKIPPED instead of failing.
- Desktop bundled Node + pnpm fallback for auto-detected Node checks.
- System prompt guidance section (`verify-gate:guidance`).
- `/verify` human command.
- Standard Schema v1 config validation with strict unknown-field rejection.
- Unit tests and a real-Cordis live verification script.
