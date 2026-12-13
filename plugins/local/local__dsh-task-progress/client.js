/**
 * Client half of the task-progress bundle (DeepSeek Harness Web UI).
 *
 * One slim row above the composer while the agent works on your request:
 *
 *   ▓▓▓▓▓▓░░░░  约 62% · 3/7
 *
 * The percentage is an estimate, not a measurement — an agent turn has no known
 * total amount of work. Two independent signals are folded into one number:
 *
 *   1. the Session's own `todos` projection (what the model planned to do and
 *      how many items it has finished), and
 *   2. elapsed time against the session's average turn duration, which the row
 *      re-learns after every turn.
 *
 * With a todo list the bar tracks real work and the count is shown; without one
 * it degrades to the time curve. Progress never walks backwards inside a turn,
 * nothing is rendered while the agent is idle, and the row shows "完成" for a
 * moment when the turn ends.
 *
 * Deliberately independent of the built-in Todo card: no checklist, no item
 * names, no per-item status — just how far this request has got.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-task-progress',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useRef, useState } = React

    /** Dictionary namespace; also the `locale` field of the slot registration. */
    const NS = 'task-progress'
    /** Reported on the row (`data-dsh-rp`) so a live page can be identified. */
    const VERSION = '0.4.1'
    /**
     * Slot that stacks full-width rows above the composer card, shared with the
     * built-in Todo card (`order: 0`) and the queue dock (`order: 20`). Running
     * before both keeps this meter on top of the stack.
     */
    const SLOT = 'conversation.input.dock'
    const ORDER = -1
    /** How long the finished state stays on screen after a turn ends. */
    const HOLD_MS = 3_000
    /** An agent error needs longer on screen than a success: it asks to act. */
    const FAIL_HOLD_MS = 5_000
    /** Repaint cadence: the bar is an estimate, one step per second is plenty. */
    const TICK_MS = 1_000
    /**
     * Conservative floor for every turn: the full blocking-tool windows.
     *
     * Sum of the shipped blocking-tool windows a turn can sit in: persistent
     * bash 5 minutes + `jobs.wait` 10 minutes = 15 minutes. A turn is never
     * assumed shorter than all of them maxed out, so a long tool cannot freeze
     * the bar near "done" while the turn is still alive. This deliberately
     * over-estimates instead of under-estimating.
     */
    const TOOL_TIMEOUT_BUDGET_MS = 900_000
    const ETA_DEFAULT = TOOL_TIMEOUT_BUDGET_MS
    const ETA_MIN = 6_000
    /** A truly long autonomous turn can exceed an hour; the bar must keep room. */
    const ETA_MAX = 10_800_000
    /** The measured average is padded: over-run is cheaper than a false finish. */
    const ETA_AVG_FACTOR = 1.5
    /** A slow observed turn is padded a little more. */
    const ETA_SLOW_FACTOR = 1.1
    /** Per-turn decay of the slow high-water mark, so one outlier is not forever. */
    const ETA_SLOW_DECAY = 0.8
    /** Persisted per-session averages: enough to keep the first bar honest. */
    const ETA_STORE_KEY = 'dsh-task-progress.eta.v1'
    const ETA_STORE_MAX = 24
    /**
     * Cross-session fallback key. A Session created in this browser has no
     * history, but the person using it does: starting from their own measured
     * pace beats a hard-coded 45 seconds.
     */
    const ETA_GLOBAL_KEY = '*'
    /** In-memory bound; a long-lived page must not accumulate sessions forever. */
    const ETA_MEMORY_MAX = 64
    /** Running turns approach this ceiling and never claim completion. */
    const RUNNING_CAP = 99
    /** Curve sharpness: ~39% at half the budget, ~63% at the budget, ~86% at two. */
    const CURVE_K = 1.0
    /** Only a turn that overruns its conservative budget this hard is stalling. */
    const STALL_FACTOR = 4
    /**
     * The running turn's start is parked in `sessionStorage` so a page reload
     * mid-turn resumes the clock instead of restarting it at 1%. The record
     * carries a heartbeat: a reload after a crash (record older than the
     * heartbeat) starts fresh rather than trusting a dead turn.
     */
    const TURN_STORE_KEY = 'dsh-task-progress.turn.v2'
    const TURN_HEARTBEAT_MS = 30_000
    /** How many Sessions' parked turns survive at once. */
    const TURN_STORE_MAX = 16
    /** Random per page load: a record from this page needs no heartbeat. */
    const PAGE_ID = Math.random().toString(36).slice(2, 10)

    const zh = {
      'progress.approx': '约 {percent}%',
      'progress.count': '{done}/{total}',
      'progress.done': '完成',
      'progress.preparing': '准备中',
      'progress.finishing': '收尾中',
      'progress.stalled': '比预计更久',
      'progress.failed': '出错',
      'progress.blocked': '等待你确认',
      'progress.title': '本次请求',
      'progress.eta': '预计',
      'progress.aria': '请求进度',
    }
    const en = {
      'progress.approx': '~{percent}%',
      'progress.count': '{done}/{total}',
      'progress.done': 'Done',
      'progress.preparing': 'Starting',
      'progress.finishing': 'Finishing',
      'progress.stalled': 'Longer than expected',
      'progress.failed': 'Failed',
      'progress.blocked': 'Waiting for you',
      'progress.title': 'This request',
      'progress.eta': 'eta',
      'progress.aria': 'Request progress',
    }

    /**
     * Per-session average turn duration in ms. Module memory survives turns and
     * Session switches; `localStorage` carries it across page reloads so a long
     * turn is not re-estimated from scratch after a refresh.
     */
    const etas = new Map()
    let storeLoaded = false

    /** Read one value without letting a broken/hostile storage break the row. */
    function storage() {
      try {
        if (typeof localStorage === 'undefined') return undefined
        return localStorage
      } catch {
        return undefined
      }
    }

    /** `sessionStorage`, or undefined when the host has none (or blocks it). */
    function turnStorage() {
      try {
        if (typeof sessionStorage === 'undefined') return undefined
        return sessionStorage
      } catch {
        return undefined
      }
    }

    /** Parked turns, keyed by Session: several can run at the same time. */
    function readTurnMap() {
      const store = turnStorage()
      if (store === undefined) return {}
      try {
        const raw = store.getItem(TURN_STORE_KEY)
        if (raw === null || raw === '') return {}
        const parsed = JSON.parse(raw)
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
        return parsed
      } catch {
        return {}
      }
    }

    function writeTurnMap(map) {
      const store = turnStorage()
      if (store === undefined) return
      try {
        store.setItem(TURN_STORE_KEY, JSON.stringify(map))
      } catch {
        // Private mode or quota: the clock simply restarts after a reload.
      }
    }

    /** Keep only the most recently touched sessions. */
    function pruneTurnMap(map) {
      const keys = Object.keys(map)
      if (keys.length <= TURN_STORE_MAX) return
      keys.sort((a, b) => (map[a]?.updatedAt ?? 0) - (map[b]?.updatedAt ?? 0))
      for (const key of keys.slice(0, keys.length - TURN_STORE_MAX)) delete map[key]
    }

    /**
     * Start time of a still-running turn parked by this tab, or 0 to start fresh.
     *
     * A record written by *this* page load is trusted without a heartbeat: the
     * page never died, the turn just was not on screen. A record from a previous
     * page load only counts while its heartbeat is fresh, so a reload resumes
     * and a crash does not.
     *
     * @param sessionId - session the row belongs to.
     */
    function readTurnRecord(sessionId) {
      if (sessionId === undefined) return null
      const saved = readTurnMap()[String(sessionId)]
      if (saved === null || saved === undefined || typeof saved !== 'object') return null
      if (!Number.isFinite(saved.startedAt) || !Number.isFinite(saved.updatedAt)) return null
      const now = Date.now()
      // A record written by this page load is ours; a record from an earlier
      // page load is only trusted while its heartbeat is fresh.
      if (saved.pageId !== PAGE_ID && now - saved.updatedAt > TURN_HEARTBEAT_MS) return null
      return { startedAt: saved.startedAt, exact: saved.exact === true }
    }

    function readTurn(sessionId) {
      const record = readTurnRecord(sessionId)
      return record === null ? 0 : record.startedAt
    }

    /**
     * Park (or refresh) one running turn.
     *
     * @param sessionId - session the row belongs to.
     * @param startedAt - wall-clock start of the turn.
     * @param exact - whether the start is known rather than guessed.
     */
    function saveTurn(sessionId, startedAt, exact = true) {
      if (sessionId === undefined) return
      const map = readTurnMap()
      map[String(sessionId)] = {
        startedAt,
        updatedAt: Date.now(),
        pageId: PAGE_ID,
        exact,
      }
      pruneTurnMap(map)
      writeTurnMap(map)
    }

    /**
     * Forget one parked turn, or every parked turn when called without a key.
     *
     * @param sessionId - session whose turn ended.
     */
    function clearTurn(sessionId) {
      const map = readTurnMap()
      if (sessionId === undefined) {
        writeTurnMap({})
        return
      }
      const key = String(sessionId)
      if (map[key] === undefined) return
      delete map[key]
      writeTurnMap(map)
    }

    /**
     * Turns this page has seen running — whatever Session is on screen.
     *
     * This is what keeps the clock alive across a Session switch: the row
     * unmounts, the tracker does not. `exact` is false when the start had to be
     * guessed (a turn already running when this page first looked), so a guess
     * never teaches the average.
     */
    const runningSince = new Map()
    /** `true` once this page has seen at least one sessions snapshot. */
    let hasLooked = false
    /** Turns already folded into the average, so neither observer learns twice. */
    const learnedTurns = new Set()
    /**
     * Turns that spent time waiting for a human (approval, plan, question).
     * Their wall clock includes the person's thinking time, so it is not a
     * sample of how long the agent takes.
     */
    const blockedTurns = new Set()
    /** One 30s park-refresh timer, alive only while a tracked turn runs. */
    let heartbeat = 0

    /**
     * Refresh the parked start of every running turn.
     *
     * Without this, a turn that starts in a background Session and is later
     * resumed in a fresh page load would be older than the heartbeat window and
     * silently restart the clock.
     */
    function beatTurns() {
      for (const [key, turn] of runningSince) {
        saveTurn(key, turn.startedAt, turn.exact)
      }
    }

    function armHeartbeat() {
      if (heartbeat !== 0) return
      if (typeof window === 'undefined' || typeof window.setInterval !== 'function') return
      heartbeat = window.setInterval(() => {
        if (runningSince.size === 0) {
          stopHeartbeat()
          return
        }
        beatTurns()
      }, TURN_HEARTBEAT_MS)
    }

    function stopHeartbeat() {
      if (heartbeat === 0) return
      if (typeof window !== 'undefined' && typeof window.clearInterval === 'function') {
        window.clearInterval(heartbeat)
      }
      heartbeat = 0
    }

    /**
     * Mark a turn whose wall clock includes time spent waiting on the user.
     *
     * @param sessionId - session the turn belongs to.
     * @param startedAt - wall-clock start of that turn (0 before it is known).
     */
    function noteBlockedTurn(sessionId, startedAt) {
      if (sessionId === undefined || startedAt === 0) return
      const key = `${String(sessionId)}|${startedAt}`
      if (blockedTurns.has(key)) return
      blockedTurns.add(key)
      while (blockedTurns.size > 64) blockedTurns.delete(blockedTurns.values().next().value)
    }

    /**
     * Teach the average exactly once per turn.
     *
     * @param sessionId - session the turn belonged to.
     * @param startedAt - wall-clock start of that turn.
     */
    function learnTurn(sessionId, startedAt) {
      const key = `${String(sessionId)}|${startedAt}`
      if (blockedTurns.delete(key)) return
      if (learnedTurns.has(key)) return
      learnedTurns.add(key)
      while (learnedTurns.size > 64) learnedTurns.delete(learnedTurns.values().next().value)
      learn(sessionId, Date.now() - startedAt)
    }

    /**
     * Fold one `sessions` snapshot into the tracker: a Session that is running
     * gains a start (resumed from a parked record when one is fresh), a Session
     * that stopped loses one and teaches the average.
     *
     * @param byId - `sessions` snapshot `byId`: `{ [sessionId]: { running } }`.
     */
    function observeSessions(byId) {
      if (byId === null || typeof byId !== 'object') return
      const now = Date.now()
      const seen = new Set()
      for (const key of Object.keys(byId)) {
        const summary = byId[key]
        if (summary === null || summary === undefined || summary.running !== true) continue
        seen.add(key)
        if (runningSince.has(key)) continue
        const parked = readTurnRecord(key)
        const startedAt = parked === null ? now : parked.startedAt
        // A transition watched live is exact; a turn already running on the
        // first look is only exact when a parked record vouches for it.
        const exact = parked === null ? hasLooked : parked.exact
        runningSince.set(key, { startedAt, exact, high: 0 })
        saveTurn(key, startedAt, exact)
      }
      if (runningSince.size > 0) armHeartbeat()
      for (const [key, turn] of [...runningSince]) {
        if (seen.has(key)) continue
        runningSince.delete(key)
        clearTurn(key)
        if (turn.exact) learnTurn(key, turn.startedAt)
      }
      if (runningSince.size === 0) stopHeartbeat()
      hasLooked = true
    }

    /**
     * Start of the turn running in this Session, registering one when the
     * tracker has not seen it yet.
     *
     * @param sessionId - session the row belongs to.
     */
    function startOf(sessionId) {
      const key = String(sessionId)
      const tracked = runningSince.get(key)
      if (tracked !== undefined) return tracked
      const parked = readTurnRecord(sessionId)
      const turn = parked === null
        ? { startedAt: Date.now(), exact: false, high: 0 }
        : { startedAt: parked.startedAt, exact: parked.exact, high: 0 }
      runningSince.set(key, turn)
      saveTurn(key, turn.startedAt, turn.exact)
      armHeartbeat()
      return turn
    }

    function loadStore() {
      if (storeLoaded) return
      storeLoaded = true
      const store = storage()
      if (store === undefined) return
      try {
        const raw = store.getItem(ETA_STORE_KEY)
        if (raw === null || raw === '') return
        const parsed = JSON.parse(raw)
        if (parsed === null || typeof parsed !== 'object') return
        for (const [key, value] of Object.entries(parsed)) {
          // v1 stored a bare number; v2 stores { avg, slow }. Read both.
          const record = typeof value === 'number' ? { avg: value, slow: value } : value
          const avg = Number.isFinite(record?.avg) ? clampEta(record.avg) : NaN
          if (!Number.isFinite(avg)) continue
          const slow = Number.isFinite(record?.slow) ? clampEta(record.slow) : avg
          etas.set(key, { avg, slow })
        }
      } catch {
        // A corrupt entry is not worth a console error: the next turn re-learns.
      }
    }

    function saveStore() {
      const store = storage()
      if (store === undefined) return
      try {
        const entries = [...etas.entries()].slice(-ETA_STORE_MAX)
        store.setItem(ETA_STORE_KEY, JSON.stringify(Object.fromEntries(entries)))
      } catch {
        // Quota or private mode: the in-memory average still works.
      }
    }

    /**
     * Clamp an average into the range a human turn can plausibly take.
     *
     * @param value - candidate average in ms.
     */
    function clampEta(value) {
      return Math.min(ETA_MAX, Math.max(ETA_MIN, value))
    }

    /**
     * Store one average, keeping the map bounded and newest-last (LRU order):
     * a session that is learned again moves to the tail and survives pruning.
     *
     * @param sessionId - session key.
     * @param value - `{ avg, slow }` in ms.
     */
    function remember(sessionId, value) {
      etas.delete(sessionId)
      etas.set(sessionId, value)
      while (etas.size > ETA_MEMORY_MAX) etas.delete(etas.keys().next().value)
    }

    /**
     * Fold one finished turn into the session's average.
     *
     * @param sessionId - session the turn belonged to.
     * @param durationMs - measured wall-clock duration.
     */
    function learn(sessionId, durationMs) {
      if (!Number.isFinite(durationMs) || durationMs < 500) return
      loadStore()
      const previous = etas.get(sessionId)
      // 0.5/0.5: a long stall must move the average within one or two turns.
      const avg = previous === undefined ? durationMs : previous.avg * 0.5 + durationMs * 0.5
      // High-water mark with a slow decay: one long tool-heavy turn raises the
      // budget for a while, but a run of normal turns lets it settle back.
      const slow = Math.max(durationMs, (previous?.slow ?? 0) * ETA_SLOW_DECAY)
      remember(sessionId, { avg: clampEta(avg), slow: clampEta(slow) })
      // The global fold is slower (0.7/0.3): it seeds fresh Sessions with the
      // user's own pace without letting one unusual turn redefine it.
      const global = etas.get(ETA_GLOBAL_KEY)
      const nextGlobal = global === undefined ? durationMs : global.avg * 0.7 + durationMs * 0.3
      const globalSlow = Math.max(durationMs, (global?.slow ?? 0) * ETA_SLOW_DECAY)
      remember(ETA_GLOBAL_KEY, { avg: clampEta(nextGlobal), slow: clampEta(globalSlow) })
      saveStore()
    }

    /**
     * Average turn duration for a session, or the first guess.
     *
     * @param sessionId - session key.
     */
    function etaOf(sessionId) {
      loadStore()
      const record = etas.get(sessionId) ?? etas.get(ETA_GLOBAL_KEY)
      if (record === undefined) return ETA_DEFAULT
      // Conservative in both directions: the average is padded, the slow
      // high-water is padded, and no turn is assumed faster than one full
      // blocking-tool window. Over-estimating the budget is the safe failure.
      const budget = Math.max(
        record.avg * ETA_AVG_FACTOR,
        (record.slow ?? record.avg) * ETA_SLOW_FACTOR,
        TOOL_TIMEOUT_BUDGET_MS,
      )
      return Number.isFinite(budget) ? Math.round(clampEta(budget)) : ETA_DEFAULT
    }

    /**
     * Estimated completion of a running turn from elapsed time alone.
     *
     * A pure exponential approach: ~39% at half the budget, ~63% at the full
     * budget, ~86% at twice it, ~95% at three times. Strictly increasing, never
     * reaching 100 —
     * "done" belongs to the real turn end, not to arithmetic.
     *
     * @param elapsedMs - time since the turn started.
     * @param etaMs - expected total duration.
     */
    function estimate(elapsedMs, etaMs) {
      const eta = Math.max(1000, Number.isFinite(etaMs) ? etaMs : ETA_DEFAULT)
      const ratio = Math.max(0, Number.isFinite(elapsedMs) ? elapsedMs : 0) / eta
      const percent = RUNNING_CAP * (1 - Math.exp(-CURVE_K * ratio))
      // Ceil, not round: the estimate is allowed to over-count progress.
      return Math.min(RUNNING_CAP, Math.max(1, Math.ceil(percent)))
    }

    /**
     * Real progress read off the session's `todos` projection.
     *
     * Completed items count fully, the in-progress one counts half: a five-item
     * list with two done and one running reads as 50%, not 40%, because the
     * running item is being worked on right now.
     *
     * @param todos - `todos` projection value (`null` before the first write).
     * @returns `{ percent, done, active, total }`, or `null` without a list.
     */
    function todoProgress(todos) {
      if (!Array.isArray(todos) || todos.length === 0) return null
      let score = 0
      let done = 0
      let active = 0
      for (const item of todos) {
        if (item === null || typeof item !== 'object') continue
        if (item.status === 'completed') {
          score += 1
          done += 1
        } else if (item.status === 'in_progress') {
          score += 0.5
          active += 1
        }
      }
      const total = todos.length
      return { percent: Math.round((score / total) * 100), done, active, total }
    }

    /**
     * Merge the two signals into one number.
     *
     * The todo list knows *what* is left, the clock knows *how long* the rest
     * tends to take. Weighting the list higher keeps the bar honest, keeping a
     * quarter of the clock keeps it moving while one item takes a while.
     *
     * @param timePercent - estimate from elapsed time.
     * @param state - `todoProgress` result or `null`.
     */
    function blend(timePercent, state) {
      const time = Number.isFinite(timePercent) ? timePercent : 0
      if (state === null) return Math.min(RUNNING_CAP, Math.max(1, Math.ceil(time)))
      const list = Number.isFinite(state?.percent) ? state.percent : 0
      return Math.min(RUNNING_CAP, Math.max(1, Math.ceil(list * 0.75 + time * 0.25)))
    }

    /**
     * Locale-neutral `m:ss` clock for the tooltip.
     *
     * @param ms - duration in ms.
     */
    function clock(ms) {
      const total = Number.isFinite(ms) ? Math.max(0, Math.round(ms / 1000)) : 0
      const minutes = Math.floor(total / 60)
      const seconds = total % 60
      return `${minutes}:${String(seconds).padStart(2, '0')}`
    }

    /**
     * Fallback for a host that did not hand the entry a `t`.
     *
     * It uses the built-in Chinese dictionary (the bundle's source language)
     * and the same `{name}` interpolation as the host, so a degraded host shows
     * readable copy instead of raw `progress.*` keys.
     */
    function fallbackT(key, params) {
      const template = zh[key] !== undefined ? zh[key] : (en[key] !== undefined ? en[key] : String(key))
      if (params === undefined) return template
      return template.replace(/\{(\w+)\}/g, (match, name) => (
        params[name] === undefined ? match : String(params[name])
      ))
    }

    /** Stable content fingerprint for stale-list detection across projection rebuilds. */
    function printTodos(list) {
      if (!Array.isArray(list)) return ''
      return list.map((item) => `${item?.status ?? '?'}:${String(item?.content ?? '')}`).join('\u0001')
    }

    /**
     * One bar + label row.
     *
     * @param props - render inputs.
     */
    function bar({ percent, label, meta, title, state, ariaLabel, live = false }) {
      const indeterminate = percent === null
      const spoken = meta === undefined || meta === null || meta === '' ? label : `${label} · ${meta}`
      return h(
        'div',
        {
          className: `dsh-rp is-${state}`,
          'data-dsh-rp': VERSION,
          role: 'progressbar',
          'aria-label': ariaLabel ?? label,
          'aria-live': live ? 'polite' : undefined,
          'aria-atomic': live ? 'true' : undefined,
          'aria-valuemin': 0,
          'aria-valuemax': 100,
          'aria-valuenow': indeterminate ? undefined : percent,
          'aria-valuetext': spoken,
          title,
        },
        h(
          'span',
          { className: 'dsh-rp-track', 'aria-hidden': true },
          h('span', {
            className: 'dsh-rp-fill',
            // Compositor-only animation: no layout on every tick.
            style: indeterminate ? undefined : { transform: `scaleX(${percent / 100})` },
          }),
        ),
        h(
          'span',
          { className: 'dsh-rp-label' },
          // Two spans, not one string: on a narrow composer the count may be
          // ellipsized, while the percentage must never be clipped.
          h('span', { className: 'dsh-rp-pct' }, label),
          spoken === label
            ? null
            : h('span', { className: 'dsh-rp-meta' }, ` · ${meta}`),
        ),
      )
    }

    /**
     * The dock entry: one row while the agent works, nothing otherwise.
     *
     * @param props - session-scoped slot props: `{ useSession, useProjection,
     *   sessionId, t }`. Every one of them is optional in a degraded host.
     */
    function RequestProgress({ useSession, useProjection, useSessions, useSessionStatus, sessionId, t }) {
      // Hooks must run unconditionally: a host without a prop gets an inert one.
      const readSession = typeof useSession === 'function' ? useSession : inert
      const readProjection = typeof useProjection === 'function' ? useProjection : noopProjection
      const readSessions = typeof useSessions === 'function' ? useSessions : inert
      const readStatus = typeof useSessionStatus === 'function' ? useSessionStatus : inert

      const running = readSession((snapshot) => snapshot.running === true) === true
      const waiting = readSession((snapshot) => snapshot.awaitingFirstTurn === true) === true
      const failed = readSession((snapshot) => snapshot.lastAgentError !== undefined && snapshot.lastAgentError !== null) === true
      const pending = readStatus((snapshot) => (
        sessionId === undefined || typeof snapshot?.get !== 'function'
          ? undefined
          : snapshot.get(sessionId)?.pendingInteraction
      ))
      // An approval/question/plan interaction: the agent is blocked on the
      // person, so the clock must not pretend the request is still advancing.
      const blocked = pending !== undefined && pending !== null
      const todos = readProjection('todos') ?? null
      // Every Session's summary, not just this one: a turn that starts while you
      // are looking at another Session still gets its clock.
      const sessionsById = readSessions((snapshot) => snapshot.byId)

      const [view, setView] = useState({ percent: 0, phase: 'idle', done: null, total: null, session: undefined })
      const startRef = useRef(0)
      const exactRef = useRef(false)
      // Seeded with the first render's value: a turn already running when the
      // row mounts is not a transition, so its start stays unverified.
      const prevRunningRef = useRef(running)
      const highRef = useRef(0)
      const sessionRef = useRef(sessionId)
      const todosRef = useRef(todos)
      const startPrintRef = useRef('')
      const etaRef = useRef(ETA_DEFAULT)
      // Time spent waiting on the person: subtracted from the displayed clock
      // and recorded so the turn never becomes a duration sample.
      const blockedAtRef = useRef(0)
      const blockedMsRef = useRef(0)
      const blockedRef = useRef(blocked)
      blockedRef.current = blocked
      todosRef.current = todos

      // Keep the tracker fed before the clock reads it.
      useEffect(() => {
        observeSessions(sessionsById)
      }, [sessionsById])

      // A turn that ever waited on the person is excluded from the average.
      // The same effect freezes the displayed clock the moment the block
      // starts, instead of waiting for the next one-second tick.
      useEffect(() => {
        if (blocked) {
          noteBlockedTurn(sessionId, startRef.current)
          if (blockedAtRef.current === 0) blockedAtRef.current = Date.now()
        } else if (blockedAtRef.current !== 0) {
          blockedMsRef.current += Date.now() - blockedAtRef.current
          blockedAtRef.current = 0
        }
      }, [blocked, sessionId])

      useEffect(() => {
        const wasRunning = prevRunningRef.current
        prevRunningRef.current = running
        // A different Session means a different clock. `switched` also keeps a
        // pre-existing turn's guess from being promoted to an exact start.
        const switched = sessionRef.current !== sessionId
        if (switched) {
          sessionRef.current = sessionId
          startRef.current = 0
          highRef.current = 0
        }

        if (running && sessionId === undefined) return undefined

        if (running) {
          if (startRef.current === 0) {
            const turn = startOf(sessionId)
            startRef.current = turn.startedAt
            // A transition this row watched on the same Session (idle →
            // running) is exact even when the tracker had to guess.
            exactRef.current = turn.exact || (!switched && wasRunning === false)
            blockedAtRef.current = 0
            blockedMsRef.current = 0
            if (blockedRef.current) noteBlockedTurn(sessionId, startRef.current)
          }
          let lastBeat = Date.now()
          const runningTurn = runningSince.get(String(sessionId))
          highRef.current = runningTurn === undefined ? 0 : runningTurn.high ?? 0
          etaRef.current = etaOf(sessionId)
          // A list left over from the previous turn reads "5/5 done" the moment
          // this one starts. Trust it only once its content changes.
          startPrintRef.current = printTodos(todosRef.current)

          let timer = 0
          const step = () => {
            const now = Date.now()
            if (now - lastBeat > TURN_HEARTBEAT_MS) {
              lastBeat = now
              saveTurn(sessionId, startRef.current, exactRef.current)
            }
            if (blockedRef.current) {
              if (blockedAtRef.current === 0) blockedAtRef.current = now
            } else if (blockedAtRef.current !== 0) {
              blockedMsRef.current += now - blockedAtRef.current
              blockedAtRef.current = 0
            }
            const waited = blockedMsRef.current
              + (blockedAtRef.current === 0 ? 0 : now - blockedAtRef.current)
            const elapsed = Math.max(0, now - startRef.current - waited)
            const eta = etaRef.current
            const list = todosRef.current
            const raw = todoProgress(list)
            const stale = raw !== null && raw.done === raw.total && printTodos(list) === startPrintRef.current
            const state = stale ? null : raw
            const timePercent = estimate(elapsed, eta)
            const percent = Math.max(highRef.current, blend(timePercent, state))
            highRef.current = percent
            const trackedTurn = runningSince.get(String(sessionId))
            if (trackedTurn !== undefined) trackedTurn.high = percent
            const phase = state === null && elapsed > eta * STALL_FACTOR
              ? 'stalled'
              : percent >= RUNNING_CAP ? 'finishing' : 'running'
            const done = state === null ? null : state.done
            const total = state === null ? null : state.total
            setView((previous) => (
              previous.percent === percent
              && previous.phase === phase
              && previous.done === done
              && previous.total === total
              && previous.session === sessionId
                ? previous
                : { percent, phase, done, total, session: sessionId }
            ))
          }
          const startTick = () => {
            if (timer === 0 && typeof window !== 'undefined' && typeof window.setInterval === 'function') {
              timer = window.setInterval(step, TICK_MS)
            }
          }
          const stopTick = () => {
            if (timer !== 0) {
              if (typeof window !== 'undefined' && typeof window.clearInterval === 'function') {
                window.clearInterval(timer)
              }
              timer = 0
            }
          }
          // A hidden tab has no observer: stop the clock's repaints, then catch
          // up in one step when the page comes back.
          const onVisibility = () => {
            if (typeof document !== 'undefined' && document.hidden) {
              stopTick()
              if (startRef.current !== 0) saveTurn(sessionId, startRef.current, exactRef.current)
            } else {
              step()
              startTick()
            }
          }
          // A reload fires `pagehide`, not `unmount`: refresh the park here so
          // the next page load still sees a fresh record.
          const onPageHide = () => {
            if (startRef.current !== 0) saveTurn(sessionId, startRef.current, exactRef.current)
          }

          // A background tab gets one snapshot, not a 1Hz wake-up.
          step()
          if (typeof document === 'undefined' || !document.hidden) startTick()
          if (typeof document !== 'undefined') {
            document.addEventListener('visibilitychange', onVisibility)
          }
          if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
            window.addEventListener('pagehide', onPageHide)
          }
          return () => {
            stopTick()
            if (typeof document !== 'undefined') {
              document.removeEventListener('visibilitychange', onVisibility)
            }
            if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
              window.removeEventListener('pagehide', onPageHide)
            }
            // Switching Sessions unmounts this row: park the turn so coming back
            // resumes the clock instead of starting over.
            if (startRef.current !== 0) saveTurn(sessionId, startRef.current, exactRef.current)
          }
        }

        // Turn ended: learn its duration, flash the outcome, get out of the way.
        const startedAt = startRef.current
        if (startedAt === 0) {
          // A flash belongs to the Session that produced it. Without this a
          // Session switch during the hold would leave "完成" on screen.
          setView((previous) => (
            previous.phase === 'done' || previous.phase === 'failed'
              ? { percent: 0, phase: 'idle', done: null, total: null, session: undefined }
              : previous
          ))
          return undefined
        }
        startRef.current = 0
        if (sessionId !== undefined) clearTurn(sessionId)
        // `learnTurn` dedupes, so the tracker may also fold this same turn.
        // A turn that ended with an agent error taught us nothing about how
        // long a successful turn takes, so it must not move the average.
        if (exactRef.current && !failed) learnTurn(sessionId, startedAt)
        highRef.current = 0
        if (failed) {
          // Never report 100% for a turn that ended in an error: the number
          // says "this is as far as it got" and the red state asks to look.
          setView((previous) => ({
            percent: Math.min(RUNNING_CAP, previous.session === sessionId ? Math.max(1, previous.percent) : 1),
            phase: 'failed',
            done: null,
            total: null,
            session: sessionId,
          }))
          const failedHold = setTimeout(
            () => setView({ percent: 0, phase: 'idle', done: null, total: null, session: undefined }),
            FAIL_HOLD_MS,
          )
          return () => clearTimeout(failedHold)
        }
        setView({ percent: 100, phase: 'done', done: null, total: null, session: sessionId })
        const hold = setTimeout(() => setView({ percent: 0, phase: 'idle', done: null, total: null, session: undefined }), HOLD_MS)
        return () => clearTimeout(hold)
      }, [running, sessionId])

      const tFn = typeof t === 'function' ? t : fallbackT

      if (!running && view.phase === 'done' && view.session === sessionId) {
        return bar({
          percent: 100,
          label: tFn('progress.done'),
          title: tFn('progress.done'),
          state: 'done',
          ariaLabel: tFn('progress.aria'),
          live: true,
        })
      }
      if (!running && view.phase === 'failed' && view.session === sessionId) {
        return bar({
          percent: Math.min(RUNNING_CAP, Math.max(1, view.percent)),
          label: tFn('progress.failed'),
          title: tFn('progress.failed'),
          state: 'failed',
          ariaLabel: tFn('progress.aria'),
          live: true,
        })
      }
      if (!running) return null
      if (blocked) {
        const reason = typeof pending.displayReason === 'string' && pending.displayReason !== ''
          ? pending.displayReason
          : (typeof pending.reason === 'string' ? pending.reason : '')
        return bar({
          percent: Math.min(RUNNING_CAP, Math.max(1, view.session === sessionId ? view.percent : 1)),
          label: tFn('progress.blocked'),
          meta: reason,
          title: reason === '' ? tFn('progress.blocked') : `${tFn('progress.blocked')} · ${reason}`,
          state: 'blocked',
          ariaLabel: tFn('progress.aria'),
          live: true,
        })
      }
      // The first frame of a turn, and the first frame after a Session switch,
      // have no number yet. Show the honest indeterminate state instead of a
      // stale percentage from the previous turn.
      if (waiting || view.phase === 'idle' || view.session !== sessionId) {
        return bar({
          percent: null,
          label: tFn('progress.preparing'),
          title: tFn('progress.title'),
          state: 'waiting',
          ariaLabel: tFn('progress.aria'),
        })
      }

      const elapsed = startRef.current === 0 ? 0 : Date.now() - startRef.current
      const eta = etaRef.current
      const approx = tFn('progress.approx', { percent: view.percent })
      // Percentage first, supporting detail second: when the row is narrow the
      // meta may be ellipsized, but the number is what the reader came for.
      const parts = []
      if (view.total !== null) {
        parts.push(tFn('progress.count', { done: view.done, total: view.total }))
      }
      if (view.phase === 'stalled') parts.push(tFn('progress.stalled'))
      else if (view.phase === 'finishing') parts.push(tFn('progress.finishing'))
      const meta = parts.join(' · ')
      // With a todo list the number comes from the list, so an ETA next to it
      // would describe a different estimate: show the count instead.
      const title = view.total === null
        ? `${tFn('progress.title')} · ${clock(elapsed)} / ${tFn('progress.eta')} ${clock(eta)}`
        : `${tFn('progress.title')} · ${clock(elapsed)} · ${tFn('progress.count', { done: view.done, total: view.total })}`

      return bar({ percent: view.percent, label: approx, meta, title, state: view.phase, ariaLabel: tFn('progress.aria') })
    }

    /** No Session binding in this host: never running. */
    function inert() {
      return undefined
    }

    /** No projection registry in this host: no todo list. */
    function noopProjection() {
      return undefined
    }

    /**
     * Colors come from theme tokens only: no literal palette, so light/dark and
     * every host accent switch with the app instead of against it. Width mirrors
     * the built-in Todo card's geometry so both rows share one left edge.
     */
    const style = `
.dsh-rp {
  box-sizing: border-box;
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
  width: calc(
    100% -
    var(--dsh-composer-side-clearance, 16px) -
    var(--dsh-composer-side-clearance, 16px) -
    var(--dsh-composer-dock-inset, 8px) -
    var(--dsh-composer-dock-inset, 8px) -
    var(--dsh-composer-dock-inset, 8px) -
    var(--dsh-composer-dock-inset, 8px)
  );
  max-width: calc(
    var(--dsh-composer-card-max-width, 720px) -
    var(--dsh-composer-dock-inset, 8px) -
    var(--dsh-composer-dock-inset, 8px) -
    var(--dsh-composer-dock-inset, 8px) -
    var(--dsh-composer-dock-inset, 8px)
  );
  margin: 0 auto;
  /* rc.5's built-in Todo card owns "card cap minus four insets"; the row shares
     that column so both rows have one left edge. */
  /* The dock sits in the composer seat's fixed 36px fade band, so the row owns
     an opaque surface like the dock cards beside it: a transparent row lets
     transcript text show through the track and the label. */
  padding: 5px 12px;
  border-radius: var(--dsw-radius-lg);
  background: var(--dsw-specific-menu);
  color: var(--dsw-alias-label-tertiary);
  /* The composer's secondary type scale: follows the appearance font setting
     instead of pinning a pixel size the user cannot change. */
  font-family: inherit;
  font-size: var(--dsh-content-font-size-secondary, 13px);
  line-height: calc(18px + var(--dsh-content-font-delta-secondary, 0px));
  white-space: nowrap;
  user-select: none;
  animation: dsh-rp-in .18s ease-out;
}
.dsh-rp-track {
  position: relative;
  flex: none;
  width: clamp(72px, 16vw, 120px);
  height: 4px;
  border-radius: 2px;
  background: var(--dsw-alias-border-l1);
  overflow: hidden;
}
.dsh-rp-fill {
  position: absolute;
  inset: 0;
  display: block;
  border-radius: 2px;
  background: var(--dsw-alias-brand-primary);
  transform: scaleX(0);
  transform-origin: left center;
  transition: transform .45s cubic-bezier(.22, .61, .36, 1);
}
.dsh-rp.is-done .dsh-rp-fill { background: var(--dsw-alias-state-success-primary); }
.dsh-rp.is-failed .dsh-rp-fill { background: var(--dsw-alias-state-error-primary); }
.dsh-rp.is-stalled .dsh-rp-fill { background: var(--dsw-alias-state-warn-primary); }
.dsh-rp.is-blocked .dsh-rp-fill { background: var(--dsw-alias-state-warn-primary); }
.dsh-rp.is-waiting .dsh-rp-fill {
  width: 45%;
  transform: none;
  animation: dsh-rp-sweep 1.6s ease-in-out infinite;
}
.dsh-rp-label {
  display: flex;
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
  letter-spacing: .01em;
}
.dsh-rp-pct {
  flex: none;
  color: var(--dsw-alias-label-secondary);
}
.dsh-rp-meta {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  color: var(--dsw-alias-label-tertiary);
}
@keyframes dsh-rp-in {
  from { opacity: 0; transform: translateY(2px); }
  to { opacity: 1; transform: none; }
}
@keyframes dsh-rp-sweep {
  0% { transform: translateX(-110%); }
  100% { transform: translateX(240%); }
}
@media (max-width: 380px) {
  .dsh-rp { gap: 6px; }
  .dsh-rp-meta { display: none; }
  .dsh-rp-track { width: 56px; }
}
/* Contrast preferences: the track and the number both need to survive a
   washed-out display. */
@media (prefers-contrast: more) {
  .dsh-rp-track { height: 6px; border-radius: 3px; background: var(--dsw-alias-border-l2); }
  .dsh-rp-fill { border-radius: 3px; }
  .dsh-rp-pct { color: var(--dsw-alias-label-primary); }
}
/* Windows High Contrast / forced colors ignore custom backgrounds. */
@media (forced-colors: active) {
  .dsh-rp-track { border: 1px solid CanvasText; background: Canvas; }
  .dsh-rp-fill,
  .dsh-rp.is-done .dsh-rp-fill,
  .dsh-rp.is-failed .dsh-rp-fill,
  .dsh-rp.is-stalled .dsh-rp-fill,
  .dsh-rp.is-blocked .dsh-rp-fill { background: Highlight; }
  .dsh-rp-pct, .dsh-rp-meta { color: CanvasText; }
}
@media (prefers-reduced-motion: reduce) {
  .dsh-rp { animation: none; }
  .dsh-rp-fill { transition: none; }
  .dsh-rp.is-waiting .dsh-rp-fill {
    width: 60%;
    transform: none;
    animation: none;
    opacity: .55;
  }
}
[dir="rtl"] .dsh-rp-fill { transform-origin: right center; }
[dir="rtl"] .dsh-rp.is-waiting .dsh-rp-fill { animation-name: dsh-rp-sweep-rtl; }
@keyframes dsh-rp-sweep-rtl {
  0% { transform: translateX(110%); }
  100% { transform: translateX(-240%); }
}
`

    const inject = ['slots', 'locale', 'sessions']

    /**
     * Register the stylesheet, the dictionaries and the dock entry.
     *
     * @param ctx - Client root context.
     */
    function apply(ctx) {
      ctx.effect(() => {
        if (typeof document === 'undefined') return () => {}
        // A reload of the bundle (HMR, re-apply) replaces the old sheet instead
        // of stacking a second copy of the same rules.
        document.getElementById('dsh-task-progress-style')?.remove()
        const node = document.createElement('style')
        node.id = 'dsh-task-progress-style'
        node.textContent = style
        document.head.append(node)
        return () => {
          node.remove()
        }
      }, 'task-progress: stylesheet')

      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'task-progress: dictionaries')

      // Watch every Session from the plugin, not from the row: the dock entry
      // only exists while a Conversation is on screen, but a background turn
      // can start and finish while the user is elsewhere. Without this the
      // tracker would miss a turn boundary and inherit the previous start.
      ctx.effect(() => {
        const list = ctx.sessions?.list
        if (list === undefined || typeof list.getSnapshot !== 'function') return () => {}
        const observe = () => {
          try {
            observeSessions(list.getSnapshot()?.byId)
          } catch {
            // A host contract drift must never take the whole UI down.
          }
        }
        observe()
        const off = typeof list.subscribe === 'function' ? list.subscribe(observe) : undefined
        return () => {
          if (typeof off === 'function') off()
          stopHeartbeat()
        }
      }, 'task-progress: session tracking')

      ctx.slots.inject(SLOT, () => ctx.slots.register(
        { name: SLOT, id: 'request-progress', order: ORDER, locale: NS },
        RequestProgress,
      ))
    }

    // The loader only reads `inject` and `apply`; the extras exist so the
    // contract test can pin the estimation math without a browser.
    return {
      inject,
      apply,
      __test: {
        estimate,
        learn,
        etaOf,
        todoProgress,
        blend,
        clock,
        readTurn,
        readTurnRecord,
        saveTurn,
        clearTurn,
        observeSessions,
        startOf,
        learnTurn,
        noteBlockedTurn,
        printTodos,
        fallbackT,
        stopHeartbeat,
        runningSince,
        blockedTurns,
        etas,
        VERSION,
      },
    }
  },
})
