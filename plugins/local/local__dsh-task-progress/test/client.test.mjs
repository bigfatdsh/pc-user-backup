import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createDocument, createStorage, idle, label, loadModule, mount, pure, session, SOURCE } from './harness.mjs'

/** Flatten a React-ish vnode subtree to its text (the DOM's textContent). */
function textOf(value) {
  if (value === null || value === undefined || value === false) return ''
  if (typeof value === 'string' || typeof value === 'number') return String(value)
  if (Array.isArray(value)) return value.map(textOf).join('')
  if (value.props !== undefined) return textOf(value.props.children)
  return ''
}

/** Label text of the rendered row (`null` when nothing rendered). */
function labelOf(node) {
  if (node === null || node === undefined) return null
  const children = node.props?.children
  if (!Array.isArray(children)) return textOf(children)
  return textOf(children[children.length - 1])
}

function percentOf(node) {
  const match = /(\d+)%/.exec(labelOf(node) ?? '')
  return match === null ? null : Number(match[1])
}

function withClock(start, fn) {
  const realNow = Date.now
  let now = start
  Date.now = () => now
  try {
    return fn(() => now, (next) => { now = next })
  } finally {
    Date.now = realNow
  }
}

function seedHistory(storage, data) {
  storage.setItem('dsh-task-progress.eta.v2', JSON.stringify({
    version: 2,
    global: data.global ?? [],
    sessions: data.sessions ?? {},
  }))
}

/**
 * Session props with mutable projector/status closures. Tests update the
 * returned state objects and call `settle()` to simulate host rerenders.
 */
function setup(flags = { running: false }, options = {}) {
  const state = {
    todos: options.todos ?? null,
    status: options.status ?? new Map(),
    turnProjection: options.turnProjection,
  }
  const props = {
    useSession: session(flags),
    useProjection: (key) => {
      if (key === 'todos') return state.todos
      if (key === 'taskProgressTurn') return state.turnProjection
      return undefined
    },
    useSessionStatus: (selector) => selector(state.status),
    sessionId: options.sessionId ?? 's1',
    t: options.t,
  }
  return {
    props,
    state,
    setFlags(next) { props.useSession = session(next) },
    setTodos(value) { state.todos = value },
    setStatus(value) { state.status = value },
    setTurnProjection(value) { state.turnProjection = value },
  }
}

const todo = (content, status) => ({ content, status })

test('the bundle registers one module with the expected id, inject and exports', () => {
  const entry = loadModule()
  assert.equal(entry.id, '@local/dsh-task-progress')
  const stub = {
    createElement: () => null,
    useEffect: () => {},
    useRef: () => ({}),
    useState: () => [0, () => {}],
  }
  const module = entry.factory((name) => {
    assert.equal(name, 'react')
    return stub
  })
  assert.deepEqual(module.inject, ['slots', 'locale', 'sessions', 'uiSession'])
  assert.equal(typeof module.apply, 'function')
  assert.equal(module.__test.VERSION, '0.6.1')
  assert.equal(typeof module.__test.summarizeTodos, 'function')
  assert.equal(typeof module.__test.predictFromSamples, 'function')
  assert.equal(typeof module.__test.estimateSamples, 'function')
})

test('the slot registration carries the dock name, order and namespace', () => {
  const view = mount(idle)
  assert.equal(view.options.name, 'conversation.input.dock')
  assert.equal(view.options.id, 'request-progress')
  assert.equal(view.options.order, -1, 'above the built-in todo card (order 0)')
  assert.equal(view.options.locale, 'task-progress')
  assert.equal(view.dictionaries.length, 1)
  assert.equal(view.dictionaries[0].ns, 'task-progress')
  const { zh, en } = view.dictionaries[0].dict
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort())
  for (const stale of ['progress.approx', 'progress.eta', 'progress.stalled', 'progress.finishing']) {
    assert.equal(stale in zh, false, `obsolete key ${stale} should be gone`)
  }
  view.dispose()
})

test('the stylesheet is injected once and removed on dispose', () => {
  const doc = createDocument()
  const first = mount(idle, doc)
  assert.equal(doc.styles.size, 1)
  const node = [...doc.styles][0]
  assert.equal(node.id, 'dsh-task-progress-style')
  const css = node.textContent
  assert.match(css, /\.dsh-rp\.is-indeterminate/)
  assert.match(css, /\.dsh-rp\.is-done/)
  assert.match(css, /\.dsh-rp\.is-failed/)
  assert.match(css, /\.dsh-rp\.is-blocked/)
  assert.match(css, /\.dsh-rp\.is-overrun/)
  assert.match(css, /\.dsh-rp\.is-cancelled/)
  assert.match(css, /\.dsh-rp\.is-stopped/)
  assert.match(css, /\.dsh-rp\.is-ended/)
  assert.match(css, /@media \(forced-colors: active\)/)
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/)

  const second = mount(idle, doc)
  assert.equal(doc.styles.size, 1)
  first.dispose()
  assert.equal(doc.styles.size, 1, 'disposing the old instance must not remove the new sheet')
  second.dispose()
  assert.equal(doc.styles.size, 0, 'dispose removes the style node')
})

test('an idle session renders nothing and arms no timers', () => {
  const view = mount(idle)
  assert.equal(view.settle(), null)
  assert.equal(view.timers.size, 0)
  assert.equal(view.styles.size, 1)
  view.dispose()
})

test('a todo list uses exact completed/total and never the 0.5 in-progress score', () => {
  const { props, setFlags, setTodos } = setup({ running: false })
  const view = mount(props)
  assert.equal(view.settle(), null)
  setFlags({ running: true })
  view.settle()
  setTodos([
    todo('a', 'completed'), todo('b', 'completed'), todo('c', 'in_progress'),
    todo('d', 'pending'), todo('e', 'pending'),
  ])
  const node = view.settle()
  assert.equal(node.props.role, 'progressbar')
  assert.equal(node.props.className, 'dsh-rp is-learning')
  assert.equal(node.props['aria-valuenow'], 40, 'bar percentage is the exact todo ratio')
  assert.match(labelOf(node), /^预计耗时学习中 · 样本 0\/3 · 2\/5 · 进行中 1$/)
  assert.equal(labelOf(node).includes('约'), false)
  assert.equal(node.props['data-dsh-rp'], '0.6.1')
  assert.match(node.props.title, /2\/5/)

  setTodos([
    todo('a', 'in_progress'), todo('b', 'pending'), todo('c', 'pending'),
    todo('d', 'pending'), todo('e', 'pending'),
  ])
  const zero = view.settle()
  assert.equal(zero.props['aria-valuenow'], 0)
  assert.match(labelOf(zero), /0\/5 · 进行中 1/)

  setTodos([
    todo('a', 'completed'), todo('b', 'in_progress'), todo('c', 'in_progress'), todo('d', 'pending'),
  ])
  const parallel = view.settle()
  assert.equal(parallel.props['aria-valuenow'], 25)
  assert.match(labelOf(parallel), /1\/4 · 进行中 2/)

  setTodos([todo('a', 'completed'), todo('b', 'completed'), todo('c', 'pending')])
  const third = view.settle()
  assert.equal(third.props['aria-valuenow'], 66)
  assert.match(labelOf(third), /2\/3/)

  setTodos([todo('a', 'completed'), todo('b', 'completed')])
  const full = view.settle()
  assert.equal(full.props.className, 'dsh-rp is-learning')
  assert.equal(full.props['aria-valuenow'], 100)
  assert.match(labelOf(full), /2\/2/)
  view.dispose()
})

test('without a todo list the row learns ETA instead of showing elapsed time', () => {
  withClock(1_000_000, (now, setNow) => {
    const { props, setFlags } = setup()
    const view = mount(props)
    view.settle()
    setFlags({ running: true })
    let node = view.settle()
    assert.equal(node.props.className, 'dsh-rp is-learning is-indeterminate')
    assert.equal(node.props['aria-valuenow'], undefined)
    assert.equal(labelOf(node), '预计耗时学习中 · 样本 0/3')
    assert.equal(node.props['aria-valuetext'], '预计耗时学习中 · 样本 0/3')
    const intervals = view.intervals()
    assert.equal(intervals.length, 1)
    assert.equal(intervals[0].ms, 1_000)

    setNow(now() + 50 * 60_000)
    view.fireIntervals()
    node = view.settle()
    assert.equal(labelOf(node), '预计耗时学习中 · 样本 0/3')
    assert.equal(labelOf(node).includes('已用时'), false, 'elapsed is not the primary label')
    assert.equal(labelOf(node).includes('处理中'), false)
    assert.equal(/%|约|99%|比预计|收尾/.test(labelOf(node)), false)
    view.dispose()
  })
})

test('awaitingFirstTurn shows preparing while the host still has running=false', () => {
  const { props, setFlags, setTodos } = setup({ running: false })
  const view = mount(props)
  view.settle()
  setFlags({ running: false, awaitingFirstTurn: true })
  const node = view.settle()
  assert.equal(node.props.className, 'dsh-rp is-preparing is-indeterminate')
  assert.equal(labelOf(node), '准备中')
  assert.equal(node.props['aria-valuenow'], undefined)
  view.settle()
  setFlags({ running: true, awaitingFirstTurn: false })
  view.settle()
  setTodos([todo('a', 'pending')])
  const live = view.settle()
  assert.equal(live.props.className, 'dsh-rp is-learning')
  assert.equal(live.props['aria-valuenow'], 0)
  assert.match(labelOf(live), /0\/1/)
  view.dispose()
})

test('finish and failure flashes use distinct holds and never report 100 on failure', () => {
  withClock(2_000_000, () => {
    const { props, setFlags } = setup()
    const view = mount(props)
    view.settle()
    setFlags({ running: true })
    view.settle()
    setFlags({ running: false })
    const done = view.settle()
    assert.equal(done.props.className, 'dsh-rp is-done')
    assert.equal(labelOf(done), '完成')
    assert.equal(done.props['aria-valuenow'], 100)
    assert.equal(done.props['aria-live'], 'polite')
    assert.match(done.props.title, /实际 0:00/)
    assert.deepEqual(view.timeouts().map((timer) => timer.ms), [3_000])
    view.fireTimeouts()
    assert.equal(view.settle(), null, 'the done flash disappears after its hold')

    setFlags({ running: true })
    view.settle()
    setFlags({ running: false, lastAgentError: 'boom' })
    const failed = view.settle()
    assert.equal(failed.props.className, 'dsh-rp is-failed is-indeterminate')
    assert.equal(labelOf(failed), '出错')
    assert.equal(failed.props['aria-valuenow'], undefined)
    assert.deepEqual(view.timeouts().map((timer) => timer.ms), [5_000])
    view.fireTimeouts()
    assert.equal(view.settle(), null)
    view.dispose()
  })
})

test('a late lastAgentError recomputes an existing done hold into a failure', () => {
  withClock(2_500_000, () => {
    const { props, setFlags } = setup()
    const view = mount(props)
    view.settle()
    setFlags({ running: true })
    view.settle()
    setFlags({ running: false })
    assert.equal(labelOf(view.settle()), '完成')
    setFlags({ running: false, lastAgentError: 'late boom' })
    const failed = view.settle()
    assert.equal(failed.props.className, 'dsh-rp is-failed is-indeterminate')
    assert.equal(labelOf(failed), '出错')
    assert.deepEqual(view.timeouts().map((timer) => timer.ms), [5_000])
    view.dispose()
  })
})

test('a lastAgentError arriving after the done flash also surfaces the failure', () => {
  withClock(2_700_000, () => {
    const { props, setFlags } = setup()
    const view = mount(props)
    view.settle()
    setFlags({ running: true })
    view.settle()
    setFlags({ running: false })
    view.settle()
    view.fireTimeouts()
    assert.equal(view.settle(), null, 'the done flash timed out')
    setFlags({ running: false, lastAgentError: 'very late' })
    const late = view.settle()
    assert.equal(late.props.className, 'dsh-rp is-failed is-indeterminate')
    assert.equal(labelOf(late), '出错')
    assert.deepEqual(view.timeouts().map((timer) => timer.ms), [5_000])
    view.dispose()
  })
})

test('waiting on a displayReason object localizes, freezes and subtracts wait time', () => {
  withClock(3_000_000, (now, setNow) => {
    const doc = createDocument({ lang: 'zh-CN' })
    const { props, setFlags, setStatus } = setup({ running: false })
    const view = mount(props, doc)
    view.settle()
    setFlags({ running: true })
    view.settle()
    setNow(now() + 10_000)
    view.fireIntervals()
    view.settle()

    setStatus(new Map([['s1', {
      pendingInteraction: {
        kind: 'approval',
        key: 'approval:1',
        displayReason: { en: 'Run the command?', zh: '运行命令？' },
        reason: 'raw reason',
      },
    }]]))
    let node = view.settle()
    assert.equal(node.props.className, 'dsh-rp is-blocked is-indeterminate')
    assert.equal(node.props['aria-valuenow'], undefined)
    assert.equal(labelOf(node), '等待你确认 · 运行命令？')
    assert.match(node.props.title, /运行命令？/)
    assert.equal(node.props.title.includes('[object Object]'), false)
    assert.equal(view.intervals().length, 0, 'no repaint while waiting on the user')

    setNow(now() + 40_000)
    node = view.settle()
    assert.equal(labelOf(node), '等待你确认 · 运行命令？')

    setStatus(new Map())
    node = view.settle()
    assert.equal(labelOf(node), '预计耗时学习中 · 样本 0/3')
    setNow(now() + 5_000)
    view.fireIntervals()
    view.settle()
    setFlags({ running: false })
    view.settle()
    // Active time: 10s before the approval + 5s after = 15s (the 40s wait is excluded).
    const stored = JSON.parse(view.storage.data.get('dsh-task-progress.eta.v2'))
    assert.deepEqual(stored.global, [15_000])
    assert.deepEqual(stored.sessions.s1, [15_000])
    view.dispose()
  })
})

test('question and plan-review interactions have graceful generic copy', () => {
  const { props, setFlags, setStatus } = setup({ running: false })
  const view = mount(props)
  view.settle()
  setFlags({ running: true })
  view.settle()
  setStatus(new Map([['s1', {
    pendingInteraction: { kind: 'question', key: 'question:1', sessionId: 's1', questions: [] },
  }]]))
  let node = view.settle()
  assert.equal(node.props.className, 'dsh-rp is-blocked is-indeterminate')
  assert.equal(labelOf(node), '等待你确认 · 需要你回答问题')
  assert.equal(node.props.title.includes('undefined'), false)

  setStatus(new Map([['s1', {
    pendingInteraction: { kind: 'approval', key: 'approval:2', sessionId: 's1' },
  }]]))
  node = view.settle()
  assert.equal(labelOf(node), '等待你确认 · 需要你确认操作')

  setStatus(new Map([['s1', {
    pendingInteraction: { kind: 'plan-review', key: 'question:2', sessionId: 's1' },
  }]]))
  node = view.settle()
  assert.equal(labelOf(node), '等待你确认 · 需要你确认计划')
  view.dispose()
})

test('clock jumps and system sleep degrade remaining time to unknown', () => {
  withClock(4_000_000, (now, setNow) => {
    const storage = createStorage()
    seedHistory(storage, { global: [20_000, 20_000, 20_000], sessions: { s1: [20_000, 20_000, 20_000] } })
    const { props, setFlags } = setup()
    const view = mount(props, createDocument(), { storage })
    view.settle()
    let mono = 6_000
    view.window.performance.now = () => mono
    setFlags({ running: true })
    view.settle()
    setNow(now() + 10_000)
    mono += 10_000
    view.fireIntervals()
    let node = view.settle()
    assert.equal(labelOf(node), '预计 0:20 · 剩余 0:10 · 常见 0:14–0:27 · 本会话 3 样本')

    setNow(now() + 3_600_000)
    mono += 1_000
    view.fireIntervals()
    node = view.settle()
    assert.match(labelOf(node), /^预计 0:20 · 剩余未知/)
    assert.equal(node.props['aria-valuenow'], undefined)
    assert.equal(/[1-9]\d*:/.test(labelOf(node).split(' · ')[0].replace('0:20', '')), false)
    assert.equal(view.intervals().length, 0, 'repainting stops once active time is unknown')
    view.dispose()
  })
})

test('a backwards wall clock never shows a negative or wrong remaining time', () => {
  withClock(5_000_000, (now, setNow) => {
    const storage = createStorage()
    seedHistory(storage, { global: [20_000, 20_000, 20_000], sessions: { s1: [20_000, 20_000, 20_000] } })
    const { props, setFlags } = setup()
    const view = mount(props, createDocument(), { storage })
    view.settle()
    setFlags({ running: true })
    view.settle()
    setNow(now() + 10_000)
    view.fireIntervals()
    assert.match(labelOf(view.settle()), /^预计 0:20 · 剩余 0:10/)
    setNow(now() - 60_000)
    const node = view.settle()
    assert.match(labelOf(node), /^预计 0:20 · 剩余未知/)
    assert.equal(labelOf(node).includes('-'), false)
    view.dispose()
  })
})

test('the bundle has no obsolete fixed-budget, fake-cap or elapsed-label copy', () => {
  const view = mount(idle)
  const { zh, en } = view.dictionaries[0].dict
  for (const stale of [
    'progress.approx', 'progress.eta', 'progress.stalled', 'progress.finishing',
    'progress.percent', 'progress.working', 'progress.elapsed', 'progress.elapsedUnknown',
  ]) {
    assert.equal(stale in zh, false, `zh still has ${stale}`)
    assert.equal(stale in en, false, `en still has ${stale}`)
  }
  for (const forbidden of ['TOOL_TIMEOUT_BUDGET', 'ETA_SLOW_FACTOR', 'STALL_FACTOR', 'RUNNING_CAP']) {
    assert.equal(SOURCE.includes(forbidden), false, `client.js must not contain ${forbidden}`)
  }
  view.dispose()
})

test('degraded hosts without props or sessionId render nothing and do not throw', () => {
  const view = mount({})
  assert.equal(view.settle(), null)
  const noSession = mount({ useSession: session({ running: true }), sessionId: undefined }, createDocument(), { hasUiSession: false })
  assert.equal(noSession.settle(), null)
  assert.equal(noSession.timeouts().length, 0)
  view.dispose()
  noSession.dispose()
})

test('pure helpers: exact todo summary, localization and clock', () => {
  const api = pure(createDocument({ lang: 'zh-CN' }))
  assert.equal(api.summarizeTodos(null), null)
  assert.equal(api.summarizeTodos([]), null)
  assert.deepEqual(api.summarizeTodos([
    todo('a', 'completed'), todo('b', 'in_progress'), todo('c', 'pending'), todo('d', 'pending'),
  ]), { percent: 25, done: 1, active: 1, total: 4 })
  assert.deepEqual(api.summarizeTodos([
    todo('a', 'completed'), todo('b', 'completed'), todo('c', 'pending'),
  ]), { percent: 66, done: 2, active: 0, total: 3 })
  assert.equal(api.clock(0), '0:00')
  assert.equal(api.clock(61_000), '1:01')
  assert.equal(api.clock(3_661_000), '1:01:01')
  assert.equal(api.clock(Number.NaN), '0:00')
  assert.equal(api.clock(-5_000), '0:00')

  assert.equal(api.pickLocalized('  plain  ', []), 'plain')
  assert.equal(api.pickLocalized({ en: 'Allow?', zh: '允许？' }, ['zh-cn']), '允许？')
  assert.equal(api.pickLocalized({ en: 'Allow?', 'zh-CN': '允许？' }, ['zh-cn']), '允许？')
  assert.equal(api.pickLocalized({ en: 'Allow?', zh: '允许？' }, ['fr']), 'Allow?')
  assert.equal(api.pickLocalized({ de: 'Erlauben?', zh: '允许？' }, ['de-DE']), 'Erlauben?')
  assert.equal(api.pickLocalized(null, []), '')
  assert.deepEqual(api.overrunRemaining({ center: 10_000, high: 25_001 }), { low: 3_751, high: 15_001 })
  assert.equal(api.t80Factor(22), 1.323)
  assert.equal(api.t80Factor(31), 1.310)

  assert.equal(api.resolveReason({ kind: 'approval', displayReason: { en: 'Allow?', zh: '允许？' } }, label),
    '允许？', 'documentElement.lang chooses the matching locale')
  const enApi = pure(createDocument({ lang: 'en-US' }))
  assert.equal(enApi.resolveReason({ kind: 'approval', displayReason: { en: 'Allow?', zh: '允许？' } }, label),
    'Allow?')
  assert.equal(api.resolveReason({ kind: 'approval', displayReason: 'text' }, label), 'text')
  assert.equal(api.resolveReason({ kind: 'approval', reason: ' raw ' }, label), 'raw')
  assert.equal(api.resolveReason({ kind: 'approval' }, label), 'progress.blockedApproval')
  assert.equal(api.resolveReason({ kind: 'question' }, label), 'progress.blockedQuestion')
  assert.equal(api.resolveReason({ kind: 'plan-review' }, label), 'progress.blockedPlan')
  assert.equal(api.resolveReason({ kind: 'other' }, label), 'progress.blockedGeneric')
  assert.equal(api.resolveReason(null, label), '')
  assert.equal(api.displayText({ en: 'Allow?', zh: '允许？' }, {
    getSnapshot: () => ({ active: 'en' }),
    resolveText: () => '',
  }), 'Allow?')
  assert.equal(api.displayText({ en: 'Allow?', zh: '允许？' }, {
    getSnapshot: () => ({ active: 'zh' }),
    resolveText: (text) => text.zh,
  }), '允许？')
  assert.equal(api.displayText({ en: 'Allow?', zh: '允许？' }, null), '允许？')
})

test('pure helpers: stale-todo guard lives on the record and releases on clear or rewrite', () => {
  const api = pure()
  const tracker = api.tracker
  const oldList = [todo('a', 'completed'), todo('b', 'completed'), todo('c', 'pending'), todo('d', 'pending')]
  const newList = [todo('a', 'in_progress'), todo('b', 'pending')]

  tracker.observeRunning('unknown', true, null, api.fingerprintTodos(oldList))
  assert.deepEqual(api.trustedTodos(tracker.peek('unknown'), oldList), {
    percent: 50, done: 2, active: 0, total: 4,
  })

  tracker.observeRunning('b', false, null, api.fingerprintTodos(oldList))
  tracker.observeRunning('b', true, null, api.fingerprintTodos(oldList))
  assert.equal(api.trustedTodos(tracker.peek('b'), oldList), null)
  assert.equal(api.trustedTodos(tracker.peek('b'), newList).percent, 0)

  tracker.observeRunning('c', false, null, api.fingerprintTodos(oldList))
  tracker.observeRunning('c', true, null, api.fingerprintTodos(oldList))
  assert.equal(api.trustedTodos(tracker.peek('c'), oldList), null)
  tracker.observeRunning('c', true, null, '')
  assert.deepEqual(api.trustedTodos(tracker.peek('c'), oldList), {
    percent: 50, done: 2, active: 0, total: 4,
  })

  tracker.observeRunning('d', true, null, undefined)
  assert.deepEqual(api.trustedTodos(tracker.peek('d'), newList), {
    percent: 0, done: 0, active: 1, total: 2,
  })

  tracker.observeRunning('e', false, 'old error', undefined)
  tracker.observeRunning('e', true, 'old error', undefined)
  assert.equal(api.turnFailed(tracker.peek('e'), 'old error'), false)
  assert.equal(api.turnFailed(tracker.peek('e'), 'new error'), true)
  assert.equal(api.turnFailed(tracker.peek('e'), null), false)
  tracker.observeRunning('e', false, 'old error', undefined)
  tracker.observeRunning('e', true, 'old error', undefined)
  assert.equal(api.turnFailed(tracker.peek('e'), 'old error'), false, 'queued turn keeps the stale error baseline')
  tracker.observeRunning('e', false, 'new error', undefined)
  assert.equal(api.turnFailed(tracker.peek('e'), 'new error'), true)

  tracker.observeRunning('f', true, 'first error', undefined)
  assert.equal(api.turnFailed(tracker.peek('f'), 'first error'), true)
  tracker.observeRunning('g', false, null, undefined)
  tracker.observeRunning('g', true, 'merged error', undefined)
  assert.equal(api.turnFailed(tracker.peek('g'), 'merged error'), true)
  assert.equal(api.fingerprintTodos(oldList), api.fingerprintTodos(oldList.map((item) => ({ ...item }))))
  assert.notEqual(api.fingerprintTodos(oldList), api.fingerprintTodos(newList))
  assert.equal(api.fingerprintTodos(null), '')
})
