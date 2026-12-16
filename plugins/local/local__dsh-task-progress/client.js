/**
 * Client half of the task-progress bundle (DeepSeek Harness Web UI).
 *
 * One slim row above the composer while the agent works on your request. The
 * default task unit is one user request / one turn, and the row predicts time:
 *
 *   预计 2:30 · 剩余 1:10     (learned active-time estimate)
 *   预计耗时学习中             (cold start / insufficient samples)
 *
 * 1. History: every successfully completed turn contributes one active-time
 *    sample (wall time from idle→running minus pending approval/question/plan
 *    waiting). Failed, aborted and blocked turns are excluded. Samples are
 *    stored separately per Session and globally in localStorage, bounded and
 *    numeric-only (no message or todo content).
 * 2. Prediction: session history (>= 3 samples) wins; otherwise global history
 *    (>= 3) is used; otherwise the row says it is still learning and shows the
 *    sample count. The estimate is the median active duration and the range is
 *    an 80% robust interval derived from log-duration dispersion with a
 *    small-sample Student-t factor. No hidden 15-minute floor, no time curve
 *    and no 99% fake progress.
 * 3. Running: remaining = predicted total − active elapsed. Pending user
 *    interaction freezes active time; taking longer than the point estimate
 *    switches to "比预计更久" with an updated range. The todo list (if trusted
 *    and current-turn) is secondary: exact completed/total percentage/bar and
 *    count, and stale lists are still rejected via the host's `turn/start`
 *    projection reset.
 * 4. Host outcome: the host half registers the `taskProgressTurn` projection
 *    (turn/start, turn/end reason.kind, endedCount). When available it decides
 *    completed vs error/aborted/blocked for learning, including background
 *    turns; without it the mounted row falls back to the lastAgentError
 *    baseline.
 *
 * Elapsed time is never the primary label — it is only an input to remaining
 * time and learning; completion can mention the actual duration in the
 * tooltip.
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
    const VERSION = '0.6.1'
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
    /** A cancelled/blocked/neutral terminal state is informative but not a prompt to act. */
    const STOP_HOLD_MS = 4_000
    /** Repaint cadence for the elapsed-time text only. */
    const TICK_MS = 1_000
    /** Bound on remembered session records (listed/running records are never evicted). */
    const MAX_SESSIONS = 64
    /**
     * The wall clock and the monotonic clock should advance together. A larger
     * disagreement means the wall clock jumped or the machine slept: the
     * elapsed time can no longer be trusted for this turn.
     */
    const CLOCK_SKEW_MS = 5_000
    /** Bounded, numeric-only learned active-time history. */
    const HISTORY_KEY = 'dsh-task-progress.eta.v2'
    const LEGACY_HISTORY_KEY = 'dsh-task-progress.eta.v1'
    const HISTORY_VERSION = 2
    const MIN_SAMPLES = 3
    const SESSION_SAMPLE_LIMIT = 30
    const GLOBAL_SAMPLE_LIMIT = 120
    const SESSION_HISTORY_LIMIT = 32
    const MIN_SAMPLE_MS = 500
    const MAX_SAMPLE_MS = 86_400_000
    /** Host projection key carrying per-session turn outcome state. */
    const PROJECTION_KEY = 'taskProgressTurn'

    const zh = {
      'progress.count': '{done}/{total}',
      'progress.active': '进行中 {count}',
      'progress.time': '预计 {total} · 剩余 {remaining}',
      'progress.timeUnknown': '预计 {total} · 剩余未知',
      'progress.learning': '预计耗时学习中',
      'progress.overrun': '比预计更久 · 预计还需 {low}–{high}',
      'progress.overrunTotal': '预计总 {low}–{high}',
      'progress.range': '常见 {low}–{high}',
      'progress.samplesSession': '本会话 {count} 样本',
      'progress.samplesGlobal': '全局 {count} 样本',
      'progress.samplesProgress': '样本 {count}/{needed}',
      'progress.actual': '实际 {time}',
      'progress.preparing': '准备中',
      'progress.done': '完成',
      'progress.failed': '出错',
      'progress.cancelled': '已取消',
      'progress.blockedEnded': '已停止 · 等待受限',
      'progress.ended': '已结束',
      'progress.blocked': '等待你确认',
      'progress.blockedTime': '等待你确认 · 预计 {total} · 剩余 {remaining}',
      'progress.blockedUnknown': '等待你确认 · 预计 {total}',
      'progress.blockedOverrun': '等待你确认 · 比预计更久',
      'progress.blockedApproval': '需要你确认操作',
      'progress.blockedQuestion': '需要你回答问题',
      'progress.blockedPlan': '需要你确认计划',
      'progress.blockedGeneric': '请查看会话中的请求',
      'progress.title': '本次请求',
      'progress.aria': '请求耗时预测',
    }
    const en = {
      'progress.count': '{done}/{total}',
      'progress.active': '{count} in progress',
      'progress.time': 'Est. {total} · {remaining} left',
      'progress.timeUnknown': 'Est. {total} · remaining unknown',
      'progress.learning': 'Learning ETA',
      'progress.overrun': 'Taking longer · about {low}–{high} left',
      'progress.overrunTotal': 'Total {low}–{high}',
      'progress.range': 'Usually {low}–{high}',
      'progress.samplesSession': '{count} session samples',
      'progress.samplesGlobal': '{count} global samples',
      'progress.samplesProgress': 'Samples {count}/{needed}',
      'progress.actual': 'Actual {time}',
      'progress.preparing': 'Starting',
      'progress.done': 'Done',
      'progress.failed': 'Failed',
      'progress.cancelled': 'Cancelled',
      'progress.blockedEnded': 'Stopped · blocked',
      'progress.ended': 'Ended',
      'progress.blocked': 'Waiting for you',
      'progress.blockedTime': 'Waiting · est. {total} · {remaining} left',
      'progress.blockedUnknown': 'Waiting · est. {total}',
      'progress.blockedOverrun': 'Waiting · taking longer',
      'progress.blockedApproval': 'Confirmation needed',
      'progress.blockedQuestion': 'Your answer is needed',
      'progress.blockedPlan': 'Plan confirmation needed',
      'progress.blockedGeneric': 'Check the request in this conversation',
      'progress.title': 'This request',
      'progress.aria': 'Request time estimate',
    }

    /* ------------------------------------------------------------------ *
     * Pure helpers
     * ------------------------------------------------------------------ */

    /** Locale-neutral `m:ss` or `h:mm:ss` duration clock. */
    function clock(ms) {
      const total = Number.isFinite(ms) ? Math.max(0, Math.floor(ms / 1000)) : 0
      const hours = Math.floor(total / 3600)
      const minutes = Math.floor((total % 3600) / 60)
      const seconds = total % 60
      if (hours > 0) {
        return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
      }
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

    /**
     * Exact progress from the current turn's todo list.
     *
     * Only completed rows count. In-progress rows are reported separately and
     * never inflate the percentage. Percentage is floored so the number never
     * claims more than the completed fraction.
     *
     * @param todos - `todos` projection value (`null` before the first write).
     * @returns `{ percent, done, active, total }`, or `null` without a list.
     */
    function summarizeTodos(todos) {
      if (!Array.isArray(todos) || todos.length === 0) return null
      let done = 0
      let active = 0
      for (const item of todos) {
        if (item === null || typeof item !== 'object') continue
        if (item.status === 'completed') done += 1
        else if (item.status === 'in_progress') active += 1
      }
      const total = todos.length
      return { percent: Math.floor((done / total) * 100), done, active, total }
    }

    /** Stable content fingerprint for stale-list detection across projection rebuilds. */
    function fingerprintTodos(list) {
      if (!Array.isArray(list) || list.length === 0) return ''
      return list.map((item) => `${item?.status ?? '?'}:${String(item?.content ?? '')}`).join('\u0001')
    }

    /** Languages the page prefers, most specific first. */
    function pageLanguages() {
      const languages = []
      try {
        if (typeof document !== 'undefined' && document.documentElement !== undefined
          && typeof document.documentElement.lang === 'string' && document.documentElement.lang !== '') {
          languages.push(document.documentElement.lang)
        }
      } catch {
        // A host without documentElement simply falls through to navigator.
      }
      try {
        if (typeof navigator !== 'undefined') {
          if (typeof navigator.language === 'string' && navigator.language !== '') languages.push(navigator.language)
          if (Array.isArray(navigator.languages)) {
            for (const value of navigator.languages) if (typeof value === 'string' && value !== '') languages.push(value)
          }
        }
      } catch {
        // Ignore hostile navigator getters.
      }
      return languages.map((value) => value.toLowerCase())
    }

    /**
     * Pick one localized string from a value that is either a string or a
     * `{ en, [locale] }` display map (DeepSeek Harness 0.3.0-rc.2 approval
     * `displayReason` shape).
     */
    function pickLocalized(value, languages = pageLanguages()) {
      if (typeof value === 'string') return value.trim()
      if (value === null || typeof value !== 'object') return ''
      const keys = Object.keys(value).filter((key) => typeof value[key] === 'string' && value[key].trim() !== '')
      if (keys.length === 0) return ''
      const lower = new Map(keys.map((key) => [key.toLowerCase(), key]))
      for (const raw of languages) {
        const language = String(raw).toLowerCase()
        if (lower.has(language)) return value[lower.get(language)].trim()
        const base = language.split(/[-_]/)[0]
        if (lower.has(base)) return value[lower.get(base)].trim()
        for (const key of keys) {
          if (key.toLowerCase().split(/[-_]/)[0] === base) return value[key].trim()
        }
      }
      if (lower.has('en')) return value[lower.get('en')].trim()
      return value[keys[0]].trim()
    }

    /** Active locale id from the injected DSH locale service, or ''. */
    function hostLocaleId(locale) {
      try {
        if (locale === null || locale === undefined) return ''
        const snapshot = typeof locale.getSnapshot === 'function' ? locale.getSnapshot() : undefined
        const active = snapshot !== null && snapshot !== undefined && typeof snapshot.active === 'string'
          ? snapshot.active
          : (typeof locale.active === 'string' ? locale.active : '')
        return active.trim() === '' ? '' : active
      } catch {
        return ''
      }
    }

    /**
     * Resolve a `displayReason` map through the injected DSH locale service
     * (`ctx.locale.resolveText`, which follows the registered fallback chain)
     * before falling back to page languages. Zero runtime imports: the
     * service is optional and every call is guarded.
     */
    function displayText(value, locale) {
      if (typeof value === 'string') return value.trim()
      if (value === null || typeof value !== 'object') return ''
      const active = hostLocaleId(locale)
      if (active !== '' && typeof locale?.resolveText === 'function') {
        try {
          const resolved = locale.resolveText(value)
          if (typeof resolved === 'string' && resolved.trim() !== '') return resolved.trim()
        } catch {
          // Fall through to page languages below.
        }
      }
      return pickLocalized(value, active === '' ? pageLanguages() : [active, ...pageLanguages()])
    }

    /**
     * Human-readable reason for a pending interaction. Approvals carry
     * `displayReason: { en, [locale] }` (and an optional raw `reason`);
     * questions and plan reviews carry no reason at all, so they get a
     * generic domain copy instead of leaking an object into the UI.
     */
    function resolveReason(pending, tFn = fallbackT, locale = undefined) {
      if (pending === null || pending === undefined || typeof pending !== 'object') return ''
      const display = displayText(pending.displayReason, locale)
      if (display !== '') return display
      if (typeof pending.reason === 'string' && pending.reason.trim() !== '') return pending.reason.trim()
      const translate = typeof tFn === 'function' ? tFn : fallbackT
      switch (pending.kind) {
        case 'approval': return translate('progress.blockedApproval')
        case 'question': return translate('progress.blockedQuestion')
        case 'plan-review': return translate('progress.blockedPlan')
        default: return translate('progress.blockedGeneric')
      }
    }

    /* ------------------------------------------------------------------ *
     * Time-prediction model and bounded local history
     * ------------------------------------------------------------------ */

    // Student-t one-sided 90% factor (two-sided 80% interval) by degrees of freedom.
    const T80_BY_DF = [
      0, 3.078, 1.886, 1.638, 1.533, 1.476, 1.440, 1.415, 1.397, 1.383, 1.372,
      1.363, 1.356, 1.350, 1.345, 1.341, 1.337, 1.334, 1.331, 1.328, 1.325,
      1.323, 1.321, 1.319, 1.318, 1.316, 1.315, 1.314, 1.313, 1.311, 1.310,
    ]

    function quantileSorted(sorted, p) {
      if (!Array.isArray(sorted) || sorted.length === 0) return NaN
      if (sorted.length === 1) return sorted[0]
      const position = (sorted.length - 1) * p
      const low = Math.floor(position)
      const high = Math.ceil(position)
      if (low === high) return sorted[low]
      const weight = position - low
      return sorted[low] + (sorted[high] - sorted[low]) * weight
    }

    function t80Factor(count) {
      const df = Math.max(1, count - 1)
      if (df < T80_BY_DF.length) return T80_BY_DF[df]
      if (df <= 40) return 1.303
      if (df <= 60) return 1.296
      if (df <= 120) return 1.289
      return 1.282
    }

    function cleanSamples(samples) {
      if (!Array.isArray(samples)) return []
      const out = []
      for (const value of samples) {
        if (typeof value !== 'number' || !Number.isFinite(value)) continue
        if (value < MIN_SAMPLE_MS || value > MAX_SAMPLE_MS) continue
        out.push(value)
      }
      return out.sort((left, right) => left - right)
    }

    /**
     * Robust median + 80% prediction interval from one sample pool.
     *
     * Point estimate: median active duration. Interval: log-space robust
     * dispersion (MAD, IQR and the sample standard deviation of log durations,
     * with a documented 0.15 minimum log-dispersion uncertainty), Student-t
     * small-sample factor, and the extra observation term sqrt(1 + 1/n). The
     * sample-stdev term corrects the downward bias of MAD/IQR at small n so the
     * interval stays near its nominal 80% coverage; no duration floor is
     * applied besides the minimum learned sample length.
     */
    function estimateSamples(samples, source = 'session') {
      const values = cleanSamples(samples)
      if (values.length === 0) return null
      const n = values.length
      const center = quantileSorted(values, 0.5)
      const logs = values.map((value) => Math.log(value))
      const medLog = Math.log(center)
      const q25 = quantileSorted(logs, 0.25)
      const q75 = quantileSorted(logs, 0.75)
      const deviations = logs.map((value) => Math.abs(value - medLog)).sort((left, right) => left - right)
      const mad = 1.4826 * quantileSorted(deviations, 0.5)
      const meanLog = logs.reduce((sum, value) => sum + value, 0) / n
      const sdLog = n > 1
        ? Math.sqrt(logs.reduce((sum, value) => sum + (value - meanLog) ** 2, 0) / (n - 1))
        : 0
      const sigma = Math.max(mad, (q75 - q25) / 1.349, sdLog, 0.15)
      const half = t80Factor(n) * sigma * Math.sqrt(1 + 1 / n)
      const centerMs = Math.max(1, Math.round(center))
      const low = Math.max(MIN_SAMPLE_MS, Math.min(centerMs, Math.round(Math.exp(medLog - half))))
      const high = Math.max(centerMs, Math.round(Math.exp(medLog + half)))
      return { count: n, center: centerMs, low, high, sigma, source }
    }

    /**
     * Hierarchical prediction: per-Session history first (>= MIN_SAMPLES),
     * then global history (>= MIN_SAMPLES), otherwise cold-start learning.
     */
    function predictFromSamples(sessionSamples, globalSamples) {
      const session = cleanSamples(sessionSamples)
      const global = cleanSamples(globalSamples)
      if (session.length >= MIN_SAMPLES) {
        return {
          available: true,
          ...estimateSamples(session, 'session'),
          sessionCount: session.length,
          globalCount: global.length,
          needed: MIN_SAMPLES,
        }
      }
      if (global.length >= MIN_SAMPLES) {
        return {
          available: true,
          ...estimateSamples(global, 'global'),
          sessionCount: session.length,
          globalCount: global.length,
          needed: MIN_SAMPLES,
        }
      }
      return {
        available: false,
        sessionCount: session.length,
        globalCount: global.length,
        needed: MIN_SAMPLES,
        sampleCount: Math.max(session.length, global.length),
      }
    }

    /** Updated remaining-time range once the point estimate has been exceeded. */
    function overrunRemaining(prediction) {
      const spread = Math.max(0, prediction.high - prediction.center)
      const tail = Math.max(Math.round(spread), Math.round(prediction.center * 0.25), 15_000)
      const low = Math.max(1_000, Math.min(tail, Math.ceil(tail * 0.25)))
      return { low, high: tail }
    }

    let history = null
    let historyLoaded = false

    function storage() {
      try {
        if (typeof window !== 'undefined' && window.localStorage !== undefined && window.localStorage !== null) {
          return window.localStorage
        }
      } catch {
        // Storage access can be blocked by the host.
      }
      try {
        if (typeof localStorage !== 'undefined' && localStorage !== null) return localStorage
      } catch {
        // Ignore blocked global storage.
      }
      return undefined
    }

    function sanitizeSampleList(value, limit) {
      if (!Array.isArray(value)) return []
      const out = []
      for (const item of value) {
        if (typeof item !== 'number' || !Number.isFinite(item)) continue
        if (item < MIN_SAMPLE_MS || item > MAX_SAMPLE_MS) continue
        out.push(Math.round(item))
      }
      return out.length > limit ? out.slice(out.length - limit) : out
    }

    function trimHistory() {
      history.global = sanitizeSampleList(history.global, GLOBAL_SAMPLE_LIMIT)
      const entries = Object.entries(history.sessions)
      const next = {}
      for (const [key, list] of entries.slice(-SESSION_HISTORY_LIMIT)) {
        if (key === '' || key === '*') continue
        const clean = sanitizeSampleList(list, SESSION_SAMPLE_LIMIT)
        if (clean.length > 0) next[key] = clean
      }
      history.sessions = next
    }

    function saveHistory() {
      const store = storage()
      if (store === undefined) return false
      try {
        trimHistory()
        store.setItem(HISTORY_KEY, JSON.stringify({
          version: HISTORY_VERSION,
          global: history.global,
          sessions: history.sessions,
        }))
        return true
      } catch {
        return false
      }
    }

    function loadHistory() {
      if (historyLoaded) return history
      historyLoaded = true
      history = { version: HISTORY_VERSION, global: [], sessions: {} }
      const store = storage()
      if (store === undefined) return history
      try {
        const raw = store.getItem(HISTORY_KEY)
        if (raw !== null && raw !== '') {
          const parsed = JSON.parse(raw)
          if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
            history.global = sanitizeSampleList(parsed.global, GLOBAL_SAMPLE_LIMIT)
            const rawSessions = parsed.sessions
            if (rawSessions !== null && typeof rawSessions === 'object' && !Array.isArray(rawSessions)) {
              for (const [key, list] of Object.entries(rawSessions)) {
                if (key === '' || key === '*') continue
                const clean = sanitizeSampleList(list, SESSION_SAMPLE_LIMIT)
                if (clean.length > 0) history.sessions[key] = clean
              }
            }
            trimHistory()
          }
        }
      } catch {
        // Corrupt/cached data: restart from empty history.
      }
      // Migrate the old v1 learned averages as one initial sample per pool.
      try {
        const legacyRaw = store.getItem(LEGACY_HISTORY_KEY)
        if (legacyRaw !== null && legacyRaw !== '') {
          const parsed = JSON.parse(legacyRaw)
          let migrated = false
          if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
            for (const [key, value] of Object.entries(parsed)) {
              const avg = typeof value === 'number'
                ? value
                : (value !== null && typeof value === 'object' && Number.isFinite(value?.avg) ? value.avg : NaN)
              if (!Number.isFinite(avg)) continue
              const sample = Math.round(avg)
              if (sample < MIN_SAMPLE_MS || sample > MAX_SAMPLE_MS) continue
              if (key === '*') {
                if (history.global.length === 0) {
                  history.global.push(sample)
                  migrated = true
                }
              } else if (key !== '' && history.sessions[key] === undefined) {
                history.sessions[key] = [sample]
                migrated = true
              }
            }
          }
          if (migrated) {
            trimHistory()
            // Keep the legacy key until v2 has actually been persisted. A
            // blocked/quota-failing write must be retryable on the next mount.
            if (!saveHistory()) return history
          }
          store.removeItem(LEGACY_HISTORY_KEY)
        }
      } catch {
        // A corrupt legacy entry is left untouched and does not break the row.
      }
      return history
    }

    function addSample(sessionId, durationMs) {
      const value = Number(durationMs)
      if (!Number.isFinite(value) || value < MIN_SAMPLE_MS || value > MAX_SAMPLE_MS) return false
      const hist = loadHistory()
      const ms = Math.round(value)
      hist.global.push(ms)
      if (hist.global.length > GLOBAL_SAMPLE_LIMIT) hist.global.splice(0, hist.global.length - GLOBAL_SAMPLE_LIMIT)
      const key = keyOf(sessionId)
      if (key !== undefined) {
        const existing = hist.sessions[key]
        const list = existing === undefined ? [] : existing
        if (existing !== undefined) {
          // True LRU: a new sample moves this Session to the most-recent end
          // of the persisted object order.
          delete hist.sessions[key]
        }
        hist.sessions[key] = list
        list.push(ms)
        if (list.length > SESSION_SAMPLE_LIMIT) list.splice(0, list.length - SESSION_SAMPLE_LIMIT)
        const keys = Object.keys(hist.sessions)
        if (keys.length > SESSION_HISTORY_LIMIT) {
          for (const stale of keys.slice(0, keys.length - SESSION_HISTORY_LIMIT)) delete hist.sessions[stale]
        }
      }
      saveHistory()
      notify()
      return true
    }

    function predictDuration(sessionId) {
      const hist = loadHistory()
      const key = keyOf(sessionId)
      const sessionSamples = key !== undefined && hist.sessions[key] !== undefined ? hist.sessions[key] : []
      return predictFromSamples(sessionSamples, hist.global)
    }

    function inspectHistory() {
      const hist = loadHistory()
      const sessions = {}
      for (const [key, list] of Object.entries(hist.sessions)) sessions[key] = [...list]
      return { global: [...hist.global], sessions }
    }

    function resetHistoryCache() {
      history = null
      historyLoaded = false
    }

    /** Normalize the host `taskProgressTurn` projection value; undefined when absent. */
    function normalizeOutcome(value) {
      if (value === null || value === undefined || typeof value !== 'object') return undefined
      if (typeof value.running !== 'boolean') return undefined
      if (typeof value.endedCount !== 'number' || !Number.isSafeInteger(value.endedCount) || value.endedCount < 0) {
        return undefined
      }
      return {
        running: value.running,
        endedCount: value.endedCount,
        lastKind: typeof value.lastKind === 'string' ? value.lastKind : null,
      }
    }

    /** Map a Host turn-end reason to the terminal flash phase. */
    function outcomeTerminalKind(lastKind) {
      switch (lastKind) {
        case 'completed': return 'done'
        case 'error': return 'failed'
        case 'aborted': return 'cancelled'
        case 'blocked': return 'blocked'
        default: return 'ended'
      }
    }

    /**
     * Interpret the Host projection for a turn boundary / terminal display.
     * `pending` means the projection exists but has not advanced past the
     * baseline captured at turn start, so the outcome must not be guessed.
     * `advanced` reports how many turn/end markers were skipped since the
     * baseline; >1 means multiple turns coalesced and must not be learned.
     */
    function interpretOutcome(rec, outcome) {
      if (outcome === undefined) return null
      const baseline = rec === null || rec === undefined ? undefined : rec.outcomeBaseline
      if (baseline === undefined) {
        if (outcome.running === true) return { pending: true, baseline: outcome.endedCount, advanced: null }
        return { pending: false, kind: outcomeTerminalKind(outcome.lastKind), advanced: null }
      }
      if (outcome.endedCount > baseline) {
        return {
          pending: false,
          kind: outcomeTerminalKind(outcome.lastKind),
          advanced: outcome.endedCount - baseline,
        }
      }
      return { pending: true, advanced: 0 }
    }

    /**
     * Terminal flash phase for the current ended turn. Host projection wins
     * whenever it is available; only a completely absent projection falls
     * back to the local lastAgentError baseline.
     */
    function terminalPhaseFor(rec, explicitError, outcome) {
      const interpretation = interpretOutcome(rec, outcome)
      if (interpretation !== null) {
        if (interpretation.pending) return 'pending'
        return interpretation.kind
      }
      if (rec !== null && rec !== undefined && rec.outcomeSeen === true) return 'pending'
      if (rec !== null && rec !== undefined && explicitError !== undefined && turnFailed(rec, explicitError)) {
        return 'failed'
      }
      return 'done'
    }

    /* ------------------------------------------------------------------ *
     * Unified turn tracker
     *
     * ONE module-level tracker owns every session's turn identity, start clock,
     * waiting intervals and stale-todo guards. The global `sessions` snapshot
     * and the mounted row both feed the same idempotent `observeRunning`
     * transition function; no work is performed twice.
     * ------------------------------------------------------------------ */

    const sessions = new Map()
    /**
     * Lightweight membership of Sessions last seen idle in the global list.
     * Listed idle Sessions do NOT get a heavy record until they start running
     * or the row observes them; this set only preserves idle→running detection.
     */
    let knownIdle = new Set()
    const listeners = new Set()
    const pendingGlobal = new Set()
    const pendingRow = new Map()
    /** Set by `apply`: the injected DSH locale service for reason localization. */
    let localeService = undefined
    /** Session currently mounted in the row; never evicted by record pruning. */
    let currentSessionKey = undefined
    let touchCounter = 0

    function keyOf(sessionId) {
      if (sessionId === undefined || sessionId === null) return undefined
      return String(sessionId)
    }

    /** Monotonic clock, or null when the host has no usable `performance.now`. */
    function monoNow() {
      try {
        if (typeof window !== 'undefined' && window.performance !== undefined
          && typeof window.performance.now === 'function') {
          const value = window.performance.now()
          if (Number.isFinite(value)) return value
        }
      } catch {
        // Broken clock: fall back to wall time only.
      }
      return null
    }

    function notify() {
      for (const listener of [...listeners]) {
        try {
          listener()
        } catch {
          // A UI subscriber must never break tracking.
        }
      }
    }

    function subscribe(listener) {
      if (typeof listener !== 'function') return () => {}
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    }

    function createRecord(sessionKey) {
      return {
        sessionKey,
        running: false,
        turnId: 0,
        turnKey: null,
        observedStart: false,
        startWall: 0,
        startMono: null,
        blockedOpen: false,
        blockedOpenWall: 0,
        blockedOpenMono: null,
        blockedWall: 0,
        blockedMono: 0,
        clockFault: false,
        lastError: undefined,
        errorBaseline: null,
        lastTodo: undefined,
        todoBaseline: undefined,
        todoReleased: true,
        outcomeSeen: false,
        outcomeBaseline: undefined,
        pendingSample: null,
        lastActiveMs: null,
        terminalKind: null,
        touch: 0,
      }
    }

    function pruneSessions(keepKey) {
      if (sessions.size <= MAX_SESSIONS) return
      const candidates = []
      for (const [key, rec] of sessions) {
        if (key === keepKey || key === currentSessionKey || rec.running === true) continue
        candidates.push([rec.touch, key])
      }
      if (candidates.length === 0) return
      candidates.sort((left, right) => left[0] - right[0])
      let backlog = sessions.size - MAX_SESSIONS
      for (const [, key] of candidates) {
        if (backlog <= 0) break
        sessions.delete(key)
        backlog -= 1
      }
    }

    function effectiveBlocked(key) {
      return pendingGlobal.has(key) || pendingRow.get(key) === true
    }

    /**
     * Start or stop the waiting-interaction clock for one running turn.
     *
     * @returns whether the displayed elapsed time changed.
     */
    function applyBlocked(key, blocked) {
      const rec = sessions.get(key)
      if (rec === undefined || rec.running !== true) return false
      const nowWall = Date.now()
      const nowMono = monoNow()
      if (blocked) {
        if (rec.blockedOpen) return false
        rec.blockedOpen = true
        rec.blockedOpenWall = nowWall
        rec.blockedOpenMono = nowMono
        rec.touch = ++touchCounter
        return true
      }
      if (!rec.blockedOpen) return false
      const wallDelta = nowWall - rec.blockedOpenWall
      if (!Number.isFinite(wallDelta) || wallDelta < 0) rec.clockFault = true
      else rec.blockedWall += wallDelta
      if (rec.blockedOpenMono !== null && nowMono !== null) {
        const monoDelta = nowMono - rec.blockedOpenMono
        if (!Number.isFinite(monoDelta) || monoDelta < 0) rec.clockFault = true
        else rec.blockedMono += monoDelta
      }
      rec.blockedOpen = false
      rec.blockedOpenWall = 0
      rec.blockedOpenMono = null
      rec.touch = ++touchCounter
      return true
    }

    function startTurn(key, rec, observed, nowWall, nowMono, previousError, todo, outcome) {
      if (rec.pendingSample !== null && outcome !== undefined) resolvePendingSample(rec, outcome)
      rec.pendingSample = null
      rec.turnId += 1
      rec.running = true
      rec.observedStart = observed === true
      rec.startWall = nowWall
      rec.startMono = nowMono
      rec.blockedOpen = false
      rec.blockedOpenWall = 0
      rec.blockedOpenMono = null
      rec.blockedWall = 0
      rec.blockedMono = 0
      rec.clockFault = false
      // Only a previously observed error value is a baseline. With no earlier
      // observation the baseline is null; a current snapshot error (for
      // example an error arriving together with the running edge) is never
      // mistaken for the baseline.
      rec.errorBaseline = previousError === undefined ? null : previousError
      const baselineTodo = todo !== undefined ? todo : rec.lastTodo
      rec.todoBaseline = baselineTodo
      rec.todoReleased = observed !== true || baselineTodo === undefined || baselineTodo === ''
      rec.outcomeSeen = outcome !== undefined
      // The first observed endedCount is the baseline: the turn completes only
      // when the count advances. This is conservative if an outcome is already
      // current (the sample is held pending) and correct if it is a stale value
      // from before this turn's turn/start projection update.
      rec.outcomeBaseline = outcome !== undefined ? outcome.endedCount : undefined
      rec.pendingSample = null
      rec.lastActiveMs = null
      rec.terminalKind = null
      // The key carries the turn identity and the observed start (or
      // `unknown`), so a new turn can never inherit the previous hold state.
      rec.turnKey = `${key}|${rec.turnId}|${observed === true ? String(nowWall) : 'unknown'}`
      rec.touch = ++touchCounter
      if (effectiveBlocked(key)) {
        rec.blockedOpen = true
        rec.blockedOpenWall = nowWall
        rec.blockedOpenMono = nowMono
      }
      notify()
    }

    function endTurn(rec) {
      rec.running = false
      rec.blockedOpen = false
      rec.blockedOpenWall = 0
      rec.blockedOpenMono = null
      rec.touch = ++touchCounter
      // `turnKey` stays as the identity of the ended turn for the finish hold.
      notify()
    }

    function normalizeError(value) {
      if (value === undefined) return undefined
      if (value === null) return null
      return String(value)
    }

    /** Release the stale-todo guard on clear or rewrite. */
    function updateTodoGuard(rec, fingerprint) {
      if (fingerprint === undefined) return
      rec.lastTodo = fingerprint
      if (rec.todoReleased) return
      if (fingerprint === '') {
        rec.todoReleased = true
        return
      }
      if (rec.todoBaseline !== undefined && fingerprint !== rec.todoBaseline) {
        rec.todoReleased = true
      }
    }

    /** Resolve a pending completed-turn sample once the host outcome advances. */
    function resolvePendingSample(rec, outcome) {
      const pending = rec.pendingSample
      if (pending === null || pending === undefined) return
      if (outcome.endedCount <= pending.baseline) return
      rec.pendingSample = null
      // If more than one turn ended between observations, the latest kind
      // cannot be attributed to this sample safely: skip it.
      if (outcome.endedCount - pending.baseline > 1) return
      if (outcome.lastKind === 'completed' && rec.observedStart === true) {
        addSample(rec.sessionKey, pending.activeMs)
      }
    }

    /**
     * Decide whether an ended observed turn becomes a learning sample.
     *
     * The host `taskProgressTurn` projection is authoritative when present
     * (completed vs error/aborted/blocked). Without any host outcome the
     * mounted row falls back to the client lastAgentError baseline; background
     * turns without the projection are not learned rather than guessed.
     */
    function finalizeLearning(rec, activeMs, explicitError, outcome) {
      rec.pendingSample = null
      if (rec.observedStart !== true) return
      if (activeMs === null || activeMs < MIN_SAMPLE_MS || activeMs > MAX_SAMPLE_MS) return
      const interpretation = interpretOutcome(rec, outcome)
      if (interpretation !== null) {
        rec.outcomeSeen = true
        if (interpretation.baseline !== undefined) rec.outcomeBaseline = interpretation.baseline
        if (interpretation.pending) {
          if (rec.outcomeBaseline !== undefined) {
            rec.pendingSample = { turnKey: rec.turnKey, activeMs, baseline: rec.outcomeBaseline }
          }
          return
        }
        if (interpretation.advanced !== null && interpretation.advanced !== 1) return
        // The Host outcome is authoritative when present: local error changes
        // do not veto a completed outcome (or turn another outcome into success).
        if (outcome.lastKind === 'completed') addSample(rec.sessionKey, activeMs)
        return
      }
      if (rec.outcomeSeen) {
        if (rec.outcomeBaseline !== undefined) {
          rec.pendingSample = { turnKey: rec.turnKey, activeMs, baseline: rec.outcomeBaseline }
        }
        return
      }
      // Projection absent: fall back to the mounted row's local error baseline.
      if (explicitError === undefined || turnFailed(rec, explicitError)) return
      addSample(rec.sessionKey, activeMs)
    }

    /** Set the terminal flash phase for a just-ended turn. */
    function finalizeTerminal(rec, explicitError, outcome) {
      const interpretation = interpretOutcome(rec, outcome)
      if (interpretation !== null) {
        rec.outcomeSeen = true
        if (interpretation.baseline !== undefined) rec.outcomeBaseline = interpretation.baseline
        rec.terminalKind = interpretation.pending ? 'pending' : interpretation.kind
        return
      }
      if (rec.outcomeSeen) {
        rec.terminalKind = 'pending'
        return
      }
      rec.terminalKind = explicitError !== undefined && turnFailed(rec, explicitError)
        ? 'failed'
        : 'done'
    }

    /**
     * Idempotent running-state transition for one session.
     *
     * A turn first seen already running has an unknown start: only a turn this
     * page watched go from idle to running is timed. That makes page reloads
     * and background turns honest without any cross-reload persistence.
     */
    function observeRunning(sessionId, running, errorValue, todoFingerprint, outcomeValue, skipPrune = false) {
      const key = keyOf(sessionId)
      if (key === undefined) return null
      const error = normalizeError(errorValue)
      const todo = typeof todoFingerprint === 'string' ? todoFingerprint : undefined
      const outcome = normalizeOutcome(outcomeValue)
      const nowWall = Date.now()
      const nowMono = monoNow()
      let terminalChanged = false
      let rec = sessions.get(key)
      const existed = rec !== undefined
      // Capture the previously observed error before overwriting lastError.
      const previousError = rec === undefined ? undefined : rec.lastError
      if (rec === undefined) {
        rec = createRecord(key)
        sessions.set(key, rec)
      }
      rec.touch = ++touchCounter
      if (error !== undefined) rec.lastError = error
      if (todo !== undefined) rec.lastTodo = todo
      if (outcome !== undefined) {
        rec.outcomeSeen = true
        if (rec.pendingSample !== null) resolvePendingSample(rec, outcome)
        if (rec.running === true && rec.outcomeBaseline === undefined) {
          rec.outcomeBaseline = outcome.endedCount
        }
        if (rec.running !== true && rec.terminalKind === 'pending') {
          const interpretation = interpretOutcome(rec, outcome)
          if (interpretation !== null) {
            if (interpretation.baseline !== undefined) rec.outcomeBaseline = interpretation.baseline
            if (!interpretation.pending) {
              rec.terminalKind = interpretation.kind
              terminalChanged = true
            }
          }
        }
      }
      if (running === true) {
        if (rec.running !== true) {
          startTurn(key, rec, existed, nowWall, nowMono, previousError, todo, outcome)
          if (!skipPrune) pruneSessions(key)
        } else {
          updateTodoGuard(rec, todo)
        }
      } else if (rec.running === true) {
        const activeMs = activeElapsedFor(rec, nowWall, nowMono)
        rec.lastActiveMs = activeMs
        finalizeLearning(rec, activeMs, error, outcome)
        finalizeTerminal(rec, error, outcome)
        endTurn(rec)
      } else {
        if (!skipPrune) pruneSessions(key)
      }
      if (terminalChanged) notify()
      return rec
    }

    /**
     * Fold one `sessions.list` snapshot into the unified tracker in O(list).
     *
     * Listed idle Sessions stay lightweight (membership only) and are never
     * given a heavy record. The row's `useSession` is the authoritative running
     * source for the current Session; the global snapshot only drives
     * background Sessions. Pruning runs once at the end of the snapshot.
     *
     * @param byId - session summaries keyed by id (`running` is used).
     * @param projectionsBySession - optional full projection snapshot; its
     *   `todos` value seeds the stale-list baseline for background turns.
     */
    function observeSessions(byId, projectionsBySession) {
      if (byId === null || typeof byId !== 'object') return
      const projected = new Map()
      const outcomes = new Map()
      if (projectionsBySession !== null && projectionsBySession !== undefined
        && typeof projectionsBySession === 'object') {
        for (const key of Object.keys(projectionsBySession)) {
          const values = projectionsBySession[key]?.values
          if (values !== null && values !== undefined && typeof values === 'object'
            && Object.prototype.hasOwnProperty.call(values, 'todos')) {
            projected.set(key, fingerprintTodos(values.todos))
          }
          if (values !== null && values !== undefined && typeof values === 'object'
            && Object.prototype.hasOwnProperty.call(values, PROJECTION_KEY)) {
            outcomes.set(key, values[PROJECTION_KEY])
          }
        }
      }
      const outcomeFor = (key, summary) => {
        if (outcomes.has(key)) return outcomes.get(key)
        const fromSummary = summary?.projectionValues?.[PROJECTION_KEY]
        return fromSummary
      }
      const nextIdle = new Set()
      for (const key of Object.keys(byId)) {
        const summary = byId[key]
        if (summary === null || summary === undefined || typeof summary !== 'object') continue
        // Subagent Sessions are nested model work, not a user request/turn:
        // never let their durations enter the user's Session/global history.
        if (summary.origin === 'subagent') {
          sessions.delete(key)
          continue
        }
        const todo = projected.has(key) ? projected.get(key) : undefined
        const outcome = outcomeFor(key, summary)
        if (key === currentSessionKey) {
          // The mounted row owns its current Session's running/error/todo
          // source (useSession + useProjection). Ignore the lagging display
          // summary so the two sources can never fight over the same record.
          if (summary.running !== true) nextIdle.add(key)
          continue
        }
        if (summary.running === true) {
          if (!sessions.has(key) && knownIdle.has(key)) {
            // Previously seen idle in the list: create the record first so the
            // transition is observed (known start) rather than first-seen.
            sessions.set(key, createRecord(key))
          }
          observeRunning(key, true, undefined, todo, outcome, true)
        } else {
          nextIdle.add(key)
          if (sessions.has(key)) observeRunning(key, false, undefined, todo, outcome, true)
        }
      }
      for (const [key, rec] of [...sessions]) {
        if (key === currentSessionKey) continue
        if (rec.running === true && !nextIdle.has(key) && byId[key]?.running !== true) {
          const outcome = outcomes.has(key) ? outcomes.get(key) : undefined
          observeRunning(key, false, undefined, undefined, outcome, true)
        }
      }
      knownIdle = nextIdle
      pruneSessions(undefined)
    }

    function setRowPending(sessionId, blocked) {
      const key = keyOf(sessionId)
      if (key === undefined) return
      const before = effectiveBlocked(key)
      if (blocked === true) pendingRow.set(key, true)
      else pendingRow.delete(key)
      const after = effectiveBlocked(key)
      if (before !== after && applyBlocked(key, after)) notify()
    }

    function setCurrentSession(sessionId) {
      currentSessionKey = keyOf(sessionId)
    }

    function clearCurrentSession(sessionId) {
      const key = keyOf(sessionId)
      if (currentSessionKey === key) currentSessionKey = undefined
    }

    /** Replace the set of sessions with a globally pending interaction. */
    function replaceGlobalPending(keys) {
      const next = new Set()
      if (keys !== null && keys !== undefined) {
        for (const value of keys) {
          const key = keyOf(value)
          if (key !== undefined) next.add(key)
        }
      }
      const all = new Set([...pendingGlobal, ...next])
      let changed = false
      for (const key of all) {
        const before = effectiveBlocked(key)
        if (next.has(key)) pendingGlobal.add(key)
        else pendingGlobal.delete(key)
        const after = effectiveBlocked(key)
        if (before !== after && applyBlocked(key, after)) changed = true
      }
      if (changed) notify()
    }

    /** Active working time for a running turn record, excluding user waits. */
    function activeElapsedFor(rec, nowWall, nowMono) {
      if (rec === undefined || rec.running !== true) return null
      if (rec.observedStart !== true || rec.clockFault) return null
      let blockedWall = rec.blockedWall
      let blockedMono = rec.blockedMono
      if (rec.blockedOpen) {
        const openWall = nowWall - rec.blockedOpenWall
        if (!Number.isFinite(openWall) || openWall < 0) {
          rec.clockFault = true
          return null
        }
        blockedWall += openWall
        if (rec.blockedOpenMono !== null && nowMono !== null) {
          const openMono = nowMono - rec.blockedOpenMono
          if (!Number.isFinite(openMono) || openMono < 0) {
            rec.clockFault = true
            return null
          }
          blockedMono += openMono
        }
      }
      const rawWall = nowWall - rec.startWall - blockedWall
      if (!Number.isFinite(rawWall) || rawWall < 0) {
        rec.clockFault = true
        return null
      }
      let value = rawWall
      if (rec.startMono !== null && nowMono !== null) {
        const rawMono = nowMono - rec.startMono - blockedMono
        if (!Number.isFinite(rawMono) || rawMono < 0) {
          rec.clockFault = true
          return null
        }
        if (Math.abs(rawWall - rawMono) > CLOCK_SKEW_MS) {
          rec.clockFault = true
          return null
        }
        value = rawMono
      }
      return Math.max(0, Math.round(value))
    }

    /**
     * Active elapsed time for a running Session, or `null` when the start was
     * not observed here or the clock jumped. It is an internal input for
     * remaining-time prediction and learning, never the primary label.
     */
    function elapsedOf(sessionId) {
      const key = keyOf(sessionId)
      if (key === undefined) return null
      const rec = sessions.get(key)
      if (rec === undefined || rec.running !== true) return null
      return activeElapsedFor(rec, Date.now(), monoNow())
    }

    function peek(sessionId) {
      const key = keyOf(sessionId)
      if (key === undefined) return null
      return sessions.get(key) ?? null
    }

    function turnKeyOf(sessionId) {
      const rec = peek(sessionId)
      return rec !== null && typeof rec.turnKey === 'string' ? rec.turnKey : null
    }

    /**
     * The todo summary to display, or `null` when no list can be trusted for
     * this turn. A turn first observed while already running trusts the host's
     * projection (the `todos` fold is cleared by `turn/start`). A turn with an
     * unknown start baseline (for example a background turn whose projection
     * was not available at start) trusts the current projection once it is
     * visible; a known non-empty baseline is released only by a clear or a
     * different rewrite.
     */
    function trustedTodos(rec, todos) {
      const summary = summarizeTodos(todos)
      if (summary === null) return null
      if (rec === null || rec === undefined) return null
      if (rec.observedStart !== true) return summary
      if (rec.todoReleased || rec.todoBaseline === undefined) return summary
      const fingerprint = fingerprintTodos(todos)
      if (fingerprint !== rec.todoBaseline) return summary
      return null
    }

    /** Whether the current error value was introduced during this turn. */
    function turnFailed(rec, agentError) {
      if (rec === null || rec === undefined) return false
      if (agentError === null || agentError === undefined) return false
      return agentError !== rec.errorBaseline
    }

    function stats() {
      return { records: sessions.size, knownIdle: knownIdle.size }
    }

    function resetTracker() {
      sessions.clear()
      knownIdle = new Set()
      currentSessionKey = undefined
      pendingGlobal.clear()
      pendingRow.clear()
      listeners.clear()
    }

    function setTimer(fn, ms) {
      if (typeof window !== 'undefined' && typeof window.setTimeout === 'function') {
        return window.setTimeout(fn, ms)
      }
      return setTimeout(fn, ms)
    }

    function clearTimer(id) {
      if (typeof window !== 'undefined' && typeof window.clearTimeout === 'function') {
        window.clearTimeout(id)
      } else {
        clearTimeout(id)
      }
    }

    /* ------------------------------------------------------------------ *
     * Rendering
     * ------------------------------------------------------------------ */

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
          className: `dsh-rp is-${state}${indeterminate ? ' is-indeterminate' : ''}`,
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
          // Two spans, not one string: on a narrow composer the supporting
          // text may be ellipsized, while the main label is never clipped.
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
     *   useSessionStatus, sessionId, t }`. Every one of them is optional in a
     *   degraded host.
     */
    function RequestProgress({ useSession, useProjection, useSessionStatus, sessionId, t }) {
      // Hooks must run unconditionally: a host without a prop gets an inert one.
      const readSession = typeof useSession === 'function' ? useSession : inert
      const readProjection = typeof useProjection === 'function' ? useProjection : noopProjection
      const readStatus = typeof useSessionStatus === 'function' ? useSessionStatus : inert

      const running = readSession((snapshot) => snapshot?.running === true) === true
      const waiting = readSession((snapshot) => snapshot?.awaitingFirstTurn === true) === true
      // A subagent conversation is nested model work, not a user request/turn.
      const subagent = readSession((snapshot) => (
        snapshot?.subagent !== null && snapshot?.subagent !== undefined
      )) === true
      const agentErrorRaw = readSession((snapshot) => {
        const value = snapshot?.lastAgentError
        return value === undefined || value === null ? null : String(value)
      })
      const agentError = typeof agentErrorRaw === 'string' ? agentErrorRaw : null
      const pending = readStatus((snapshot) => {
        if (sessionId === undefined || snapshot === null || snapshot === undefined) return undefined
        if (typeof snapshot.get === 'function') return snapshot.get(sessionId)?.pendingInteraction
        if (typeof snapshot === 'object') return snapshot[sessionId]?.pendingInteraction
        return undefined
      })
      // An approval/question/plan interaction: the agent is blocked on the
      // person, so the clock must not pretend the request is still advancing.
      const blocked = pending !== undefined && pending !== null
      const todos = readProjection('todos') ?? null
      const turnProjection = readProjection(PROJECTION_KEY) ?? null

      const [, setVersion] = useState(0)
      const [, setTick] = useState(0)
      const [flash, setFlash] = useState(null)
      const prevRunningRef = useRef(running)
      const prevSessionRef = useRef(sessionId)
      const endedRef = useRef(null)
      const rec = sessionId !== undefined ? peek(sessionId) : null
      const recRunning = rec === null ? null : rec.running
      const live = running === true && rec !== null && rec.running === true
      const elapsed = running && sessionId !== undefined ? elapsedOf(sessionId) : null
      const outcome = normalizeOutcome(turnProjection)
      const terminalKind = terminalPhaseFor(rec, agentError, outcome)

      // Subscribe first so tracker transitions caused by the effects below
      // trigger a render in the same React commit cycle.
      useEffect(() => subscribe(() => setVersion((value) => value + 1)), [])
      useEffect(() => {
        const locale = localeService
        if (locale === undefined || typeof locale.subscribe !== 'function') return undefined
        return locale.subscribe(() => setVersion((value) => value + 1))
      }, [])

      useEffect(() => {
        setCurrentSession(sessionId)
        return () => { clearCurrentSession(sessionId) }
      }, [sessionId])

      useEffect(() => {
        if (sessionId === undefined || subagent) return
        // `recRunning` reasserts the row's own running source when a background
        // observation or stale record left the record out of sync.
        observeRunning(sessionId, running === true, agentError, fingerprintTodos(todos), turnProjection)
      }, [sessionId, running, agentError, todos, recRunning, turnProjection, subagent])

      useEffect(() => {
        if (sessionId === undefined || subagent) return undefined
        setRowPending(sessionId, blocked === true)
        return () => { setRowPending(sessionId, false) }
      }, [sessionId, blocked, subagent])

      // Turn-end / late-error state machine. The hold is keyed by
      // session + turn identity and only exists while the row is not running,
      // so a new turn starting inside the hold can never flash the old 100% or
      // the old red failure.
      useEffect(() => {
        const previousSession = prevSessionRef.current
        const wasRunning = prevRunningRef.current === true
        const switched = previousSession !== sessionId
        prevSessionRef.current = sessionId
        prevRunningRef.current = running

        if (switched || sessionId === undefined || subagent) {
          endedRef.current = null
          setFlash((previous) => (previous === null ? previous : null))
          return
        }
        if (running || waiting) {
          endedRef.current = null
          setFlash((previous) => (previous === null ? previous : null))
          return
        }
        if (wasRunning) {
          const key = turnKeyOf(sessionId) ?? `${String(sessionId)}|ended|${Date.now()}`
          endedRef.current = { sessionId, turnKey: key }
        }
        const ended = endedRef.current
        if (ended === null || ended === undefined || ended.sessionId !== sessionId) return
        if (terminalKind === 'pending') {
          setFlash((previous) => (previous === null ? previous : null))
          return
        }
        setFlash((previous) => {
          if (previous !== null && previous.sessionId === sessionId && previous.turnKey === ended.turnKey) {
            return previous.phase === terminalKind ? previous : { ...previous, phase: terminalKind }
          }
          return { sessionId, turnKey: ended.turnKey, phase: terminalKind }
        })
      }, [running, sessionId, terminalKind, waiting, subagent])

      // Repaint only while a timed turn is running, visible and not waiting on
      // the user. Hidden tabs keep no interval; coming back catches up once.
      const needsTick = running && sessionId !== undefined && live
        && !subagent && rec.observedStart === true && rec.clockFault !== true && !blocked
      useEffect(() => {
        if (!needsTick) return undefined
        const win = typeof window !== 'undefined' ? window : undefined
        if (win === undefined || typeof win.setInterval !== 'function') return undefined
        const doc = typeof document !== 'undefined' ? document : undefined
        let timer = null
        const start = () => {
          if (timer === null) timer = win.setInterval(() => setTick((value) => value + 1), TICK_MS)
        }
        const stop = () => {
          if (timer !== null) {
            if (typeof win.clearInterval === 'function') win.clearInterval(timer)
            timer = null
          }
        }
        const onVisibility = () => {
          if (doc !== undefined && doc.hidden === true) {
            stop()
          } else {
            setTick((value) => value + 1)
            start()
          }
        }
        if (doc === undefined || doc.hidden !== true) start()
        if (doc !== undefined && typeof doc.addEventListener === 'function') {
          doc.addEventListener('visibilitychange', onVisibility)
        }
        return () => {
          stop()
          if (doc !== undefined && typeof doc.removeEventListener === 'function') {
            doc.removeEventListener('visibilitychange', onVisibility)
          }
        }
      }, [needsTick, sessionId])

      useEffect(() => {
        if (flash === null) return undefined
        const phase = flash.sessionId === sessionId && terminalKind !== 'pending'
          ? terminalKind
          : flash.phase
        const delay = phase === 'failed' ? FAIL_HOLD_MS : phase === 'done' ? HOLD_MS : STOP_HOLD_MS
        const id = setTimer(() => {
          setFlash((previous) => (
            previous !== null
            && previous.sessionId === flash.sessionId
            && previous.turnKey === flash.turnKey
              ? null
              : previous
          ))
        }, delay)
        return () => clearTimer(id)
      }, [flash, sessionId, terminalKind])

      const tFn = typeof t === 'function' ? t : fallbackT

      if (sessionId === undefined || subagent) return null
      // DeepSeek Harness 0.3.0-rc.2 sets `awaitingFirstTurn` on the accepted
      // first prompt (running is still false) until `turn/start` arrives.
      if (waiting) {
        return bar({
          percent: null,
          label: tFn('progress.preparing'),
          title: tFn('progress.title'),
          state: 'preparing',
          ariaLabel: tFn('progress.aria'),
        })
      }
      if (!running) {
        const activeFlash = flash !== null && flash.sessionId === sessionId ? flash : null
        if (activeFlash === null || terminalKind === 'pending') return null
        if (terminalKind === 'failed') {
          return bar({
            percent: null,
            label: tFn('progress.failed'),
            title: tFn('progress.failed'),
            state: 'failed',
            ariaLabel: tFn('progress.aria'),
            live: true,
          })
        }
        if (terminalKind === 'cancelled') {
          return bar({
            percent: null,
            label: tFn('progress.cancelled'),
            title: tFn('progress.cancelled'),
            state: 'cancelled',
            ariaLabel: tFn('progress.aria'),
            live: true,
          })
        }
        if (terminalKind === 'blocked') {
          return bar({
            percent: null,
            label: tFn('progress.blockedEnded'),
            title: tFn('progress.blockedEnded'),
            state: 'stopped',
            ariaLabel: tFn('progress.aria'),
            live: true,
          })
        }
        if (terminalKind === 'ended') {
          return bar({
            percent: null,
            label: tFn('progress.ended'),
            title: tFn('progress.ended'),
            state: 'ended',
            ariaLabel: tFn('progress.aria'),
            live: true,
          })
        }
        return bar({
          percent: 100,
          label: tFn('progress.done'),
          title: rec !== null && Number.isFinite(rec.lastActiveMs)
            ? `${tFn('progress.done')} · ${tFn('progress.actual', { time: clock(rec.lastActiveMs) })}`
            : tFn('progress.done'),
          state: 'done',
          ariaLabel: tFn('progress.aria'),
          live: true,
        })
      }
      const prediction = predictDuration(sessionId)
      const hasPrediction = prediction !== null && prediction.available === true
      const activeMs = elapsed
      const todoState = live ? trustedTodos(rec, todos) : null
      const todoPercent = todoState === null ? null : todoState.percent
      const todoMetaParts = []
      if (todoState !== null) {
        todoMetaParts.push(tFn('progress.count', { done: todoState.done, total: todoState.total }))
        if (todoState.active > 0) todoMetaParts.push(tFn('progress.active', { count: todoState.active }))
      }
      const todoMeta = todoMetaParts.join(' · ')
      const rangeText = hasPrediction
        ? tFn('progress.range', { low: clock(prediction.low), high: clock(prediction.high) })
        : ''
      const sourceText = hasPrediction
        ? (prediction.source === 'session'
          ? tFn('progress.samplesSession', { count: prediction.count })
          : tFn('progress.samplesGlobal', { count: prediction.count }))
        : tFn('progress.samplesProgress', {
          count: prediction === null ? 0 : prediction.sampleCount,
          needed: prediction === null ? MIN_SAMPLES : prediction.needed,
        })
      const sampleDetail = prediction === null
        ? sourceText
        : `${tFn('progress.samplesSession', { count: prediction.sessionCount })} · ${tFn('progress.samplesGlobal', { count: prediction.globalCount })}`

      if (blocked) {
        const reason = resolveReason(pending, tFn, localeService)
        let label = tFn('progress.blocked')
        const metaParts = []
        if (reason !== '') metaParts.push(reason)
        let overrunTotalText = null
        if (hasPrediction) {
          if (activeMs !== null) {
            if (activeMs > prediction.center) {
              label = tFn('progress.blockedOverrun')
              const tail = overrunRemaining(prediction)
              overrunTotalText = tFn('progress.overrunTotal', {
                low: clock(activeMs + tail.low),
                high: clock(activeMs + tail.high),
              })
              metaParts.push(overrunTotalText)
            } else {
              label = tFn('progress.blockedTime', {
                total: clock(prediction.center),
                remaining: clock(Math.max(0, prediction.center - activeMs)),
              })
            }
          } else {
            label = tFn('progress.blockedUnknown', { total: clock(prediction.center) })
          }
        }
        const titleParts = [tFn('progress.title'), label]
        if (reason !== '') titleParts.push(reason)
        if (hasPrediction) {
          titleParts.push(rangeText, sourceText, sampleDetail)
          if (overrunTotalText !== null) titleParts.push(overrunTotalText)
        } else {
          titleParts.push(sampleDetail)
        }
        return bar({
          percent: null,
          label,
          meta: metaParts.join(' · '),
          title: titleParts.join(' · '),
          state: 'blocked',
          ariaLabel: tFn('progress.aria'),
          live: true,
        })
      }
      if (!live) {
        return bar({
          percent: null,
          label: tFn('progress.preparing'),
          title: tFn('progress.title'),
          state: 'preparing',
          ariaLabel: tFn('progress.aria'),
        })
      }

      if (!hasPrediction) {
        const label = tFn('progress.learning')
        const metaParts = [sourceText]
        if (todoMeta !== '') metaParts.push(todoMeta)
        const titleParts = [tFn('progress.title'), label, sampleDetail]
        if (todoMeta !== '') titleParts.push(todoMeta)
        return bar({
          percent: todoPercent,
          label,
          meta: metaParts.join(' · '),
          title: titleParts.join(' · '),
          state: 'learning',
          ariaLabel: tFn('progress.aria'),
        })
      }

      const overrun = activeMs !== null && activeMs > prediction.center
      const metaParts = []
      const titleParts = [tFn('progress.title')]
      let label
      let state
      if (overrun) {
        const tail = overrunRemaining(prediction)
        label = tFn('progress.overrun', { low: clock(tail.low), high: clock(tail.high) })
        state = 'overrun'
        const updatedTotal = tFn('progress.overrunTotal', {
          low: clock(activeMs + tail.low),
          high: clock(activeMs + tail.high),
        })
        metaParts.push(updatedTotal, sourceText)
        if (todoMeta !== '') metaParts.push(todoMeta)
        titleParts.push(label, rangeText, updatedTotal, sourceText, sampleDetail)
      } else {
        state = 'predicting'
        if (activeMs === null) {
          label = tFn('progress.timeUnknown', { total: clock(prediction.center) })
        } else {
          label = tFn('progress.time', {
            total: clock(prediction.center),
            remaining: clock(Math.max(0, prediction.center - activeMs)),
          })
        }
        metaParts.push(rangeText, sourceText)
        if (todoMeta !== '') metaParts.push(todoMeta)
        titleParts.push(label, rangeText, sourceText, sampleDetail)
      }
      if (todoMeta !== '') titleParts.push(todoMeta)
      return bar({
        percent: todoPercent,
        label,
        meta: metaParts.join(' · '),
        title: titleParts.join(' · '),
        state,
        ariaLabel: tFn('progress.aria'),
      })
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
  /* The built-in Todo card owns "card cap minus four insets"; the row shares
     that column so both rows have one left edge. */
  /* The dock sits in the composer seat's fixed fade band, so the row owns an
     opaque surface like the dock cards beside it: a transparent row lets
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
.dsh-rp.is-blocked .dsh-rp-fill { background: var(--dsw-alias-state-warn-primary); }
.dsh-rp.is-overrun .dsh-rp-fill { background: var(--dsw-alias-state-warn-primary); }
.dsh-rp.is-cancelled .dsh-rp-fill,
.dsh-rp.is-stopped .dsh-rp-fill,
.dsh-rp.is-ended .dsh-rp-fill { background: var(--dsw-alias-label-tertiary); }
.dsh-rp.is-indeterminate .dsh-rp-fill {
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
  .dsh-rp.is-blocked .dsh-rp-fill,
  .dsh-rp.is-overrun .dsh-rp-fill,
  .dsh-rp.is-cancelled .dsh-rp-fill,
  .dsh-rp.is-stopped .dsh-rp-fill,
  .dsh-rp.is-ended .dsh-rp-fill,
  .dsh-rp.is-indeterminate .dsh-rp-fill { background: Highlight; }
  .dsh-rp-pct, .dsh-rp-meta { color: CanvasText; }
}
@media (prefers-reduced-motion: reduce) {
  .dsh-rp { animation: none; }
  .dsh-rp-fill { transition: none; }
  .dsh-rp.is-indeterminate .dsh-rp-fill {
    width: 60%;
    transform: none;
    animation: none;
    opacity: .55;
  }
}
[dir="rtl"] .dsh-rp-fill { transform-origin: right center; }
[dir="rtl"] .dsh-rp.is-indeterminate .dsh-rp-fill { animation-name: dsh-rp-sweep-rtl; }
@keyframes dsh-rp-sweep-rtl {
  0% { transform: translateX(110%); }
  100% { transform: translateX(-240%); }
}
`

    const inject = ['slots', 'locale', 'sessions', 'uiSession']

    /** Read the keys of a `Map`-like pending-interaction snapshot. */
    function snapshotKeys(snapshot) {
      const keys = []
      if (snapshot === null || snapshot === undefined) return keys
      try {
        if (typeof snapshot.keys === 'function') {
          for (const key of snapshot.keys()) keys.push(key)
          return keys
        }
        if (typeof snapshot.forEach === 'function') {
          snapshot.forEach((_value, key) => { keys.push(key) })
          return keys
        }
        if (typeof snapshot === 'object') return Object.keys(snapshot)
      } catch {
        // Ignore a hostile snapshot.
      }
      return keys
    }

    /**
     * Register the stylesheet, the dictionaries, the global observers and the
     * dock entry.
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

      ctx.effect(() => {
        localeService = ctx.locale
        const off = ctx.locale.register(NS, { zh, en })
        return () => {
          if (typeof off === 'function') off()
          if (localeService === ctx.locale) localeService = undefined
        }
      }, 'task-progress: dictionaries')

      // Watch every Session from the plugin, not just the row: the dock entry
      // only exists while a Conversation is on screen, but a background turn
      // can start while the user is elsewhere. The row feeds the same
      // idempotent tracker, so nothing is observed or timed twice.
      ctx.effect(() => {
        const list = ctx.sessions?.list
        if (list === undefined || typeof list.getSnapshot !== 'function') {
          return () => { resetTracker() }
        }
        const observe = () => {
          try {
            const snapshot = list.getSnapshot()
            observeSessions(snapshot?.byId, snapshot?.projectionsBySession)
          } catch {
            // A host contract drift must never take the whole UI down.
          }
        }
        observe()
        const off = typeof list.subscribe === 'function' ? list.subscribe(observe) : undefined
        return () => {
          if (typeof off === 'function') off()
          resetTracker()
        }
      }, 'task-progress: session tracking')

      // Global pending interactions keep the waiting clock accurate even while
      // the row for that Session is unmounted (Session switch / background).
      ctx.effect(() => {
        const pending = ctx.uiSession?.pendingInteractions
        if (pending === undefined || typeof pending.getSnapshot !== 'function') return () => {}
        const sync = () => {
          try {
            replaceGlobalPending(snapshotKeys(pending.getSnapshot()))
          } catch {
            // Ignore a host contract drift.
          }
        }
        sync()
        const off = typeof pending.subscribe === 'function' ? pending.subscribe(sync) : undefined
        return () => {
          if (typeof off === 'function') off()
          replaceGlobalPending([])
        }
      }, 'task-progress: pending interactions')

      ctx.slots.inject(SLOT, () => ctx.slots.register(
        { name: SLOT, id: 'request-progress', order: ORDER, locale: NS },
        RequestProgress,
      ))
    }

    // The loader only reads `inject` and `apply`; the extras exist so the
    // contract tests can pin the pure progress semantics without a browser.
    return {
      inject,
      apply,
      __test: {
        VERSION,
        SLOT,
        ORDER,
        HOLD_MS,
        FAIL_HOLD_MS,
        STOP_HOLD_MS,
        TICK_MS,
        MIN_SAMPLES,
        SESSION_SAMPLE_LIMIT,
        GLOBAL_SAMPLE_LIMIT,
        SESSION_HISTORY_LIMIT,
        MIN_SAMPLE_MS,
        MAX_SAMPLE_MS,
        HISTORY_KEY,
        LEGACY_HISTORY_KEY,
        PROJECTION_KEY,
        summarizeTodos,
        fingerprintTodos,
        clock,
        fallbackT,
        pickLocalized,
        displayText,
        resolveReason,
        trustedTodos,
        turnFailed,
        quantileSorted,
        estimateSamples,
        predictFromSamples,
        predictDuration,
        overrunRemaining,
        normalizeOutcome,
        outcomeTerminalKind,
        interpretOutcome,
        terminalPhaseFor,
        t80Factor,
        history: {
          load: loadHistory,
          snapshot: inspectHistory,
          add: addSample,
          reset: resetHistoryCache,
        },
        tracker: {
          observeRunning,
          observeSessions,
          setRowPending,
          replaceGlobalPending,
          elapsed: elapsedOf,
          peek,
          turnKeyOf,
          stats,
          reset: resetTracker,
        },
      },
    }
  },
})
