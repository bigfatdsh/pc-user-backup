/**
 * Hardening tests for the behavioural edges that are easy to regress:
 * turn boundaries, the completion flash, learned averages, background
 * heartbeats and degraded hosts. Each test drives the real `client.js`
 * through the shared harness.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createDocument, mount, pure, session } from './harness.mjs'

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
  const label = Array.isArray(children) ? children[children.length - 1] : null
  return textOf(label?.props?.children)
}

const percentOf = (node) => {
  const match = /(\d+)%/.exec(labelOf(node) ?? '')
  return match === null ? null : Number(match[1])
}

function storage() {
  const data = new Map()
  return {
    data,
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => void data.set(key, String(value)),
    removeItem: (key) => void data.delete(key),
  }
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

function withHoldTimers(fn) {
  const realSet = globalThis.setTimeout
  const realClear = globalThis.clearTimeout
  const pending = []
  globalThis.setTimeout = (callback) => {
    pending.push(callback)
    return pending.length
  }
  globalThis.clearTimeout = () => {}
  try {
    return fn(pending)
  } finally {
    globalThis.setTimeout = realSet
    globalThis.clearTimeout = realClear
  }
}

const EMPTY_SESSIONS = { byId: {} }

const runningProps = (flags, extra = {}) => ({
  useSession: session(flags),
  useProjection: () => null,
  useSessions: (selector) => selector(EMPTY_SESSIONS),
  sessionId: 's1',
  t: undefined,
  ...extra,
})

test('a completion flash never leaks onto the next Session', () => {
  withHoldTimers(() => {
    const props = runningProps({ running: true })
    const view = mount(props)
    assert.ok(view.settle(), 'a running turn renders a row')

    props.useSession = session({ running: false })
    const done = view.settle()
    assert.equal(labelOf(done), '完成', 'the finished turn flashes 完成')

    // Switch Sessions during the 3s hold: the old flash must not follow.
    props.useSession = session({ running: false })
    props.sessionId = 's2'
    assert.equal(view.settle(), null, 'another Session never inherits the flash')
  })
})

test('a guessed start is never taught to the average, a watched start is', () => {
  withClock(5_000_000, (now, setNow) => {
    const props = runningProps({ running: true })
    const view = mount(props)
    view.settle()
    setNow(now() + 2_000)
    // Already running on the first look: the start was guessed.
    props.useSession = session({ running: false })
    view.settle()
    assert.equal(view.module.__test.etas.size, 0, 'guessed duration must not move the average')

    const props2 = runningProps({ running: false })
    const view2 = mount(props2)
    view2.settle()
    props2.useSession = session({ running: true })
    view2.settle()
    setNow(now() + 2_000)
    props2.useSession = session({ running: false })
    view2.settle()
    assert.equal(view2.module.__test.etas.size, 2, 'the session and the cross-session pace are learned')
    assert.equal(view2.module.__test.etaOf('fresh'), 900_000, 'the tool budget still floors a fresh Session')
    assert.equal(view2.module.__test.etas.get('*').avg, 6_000, 'the cross-session pace is still learned')
  })
})

test('a failed turn does not pollute the learned average', () => {
  const props = runningProps({ running: false })
  const view = mount(props)
  view.settle()
  props.useSession = session({ running: true })
  view.settle()
  props.useSession = session({ running: false, lastAgentError: { message: 'boom' } })
  view.settle()
  assert.equal(view.module.__test.etas.size, 0, 'an errored turn is not a duration sample')
})

test('a failed turn says 出错 and never 完成', () => {
  withHoldTimers((pending) => {
    const props = runningProps({ running: false })
    const view = mount(props)
    view.settle()
    props.useSession = session({ running: true })
    view.settle()
    view.fireTimers()
    props.useSession = session({ running: false, lastAgentError: { message: 'boom' } })
    const node = view.settle()
    assert.notEqual(node, null, 'the failed turn keeps its row briefly')
    assert.equal(labelOf(node), '出错')
    assert.equal(node.props.className.includes('is-failed'), true)
    assert.equal(node.props['aria-live'], 'polite')
    assert.equal(node.props['aria-valuenow'] < 100, true, 'a failure is never reported as complete')
    assert.equal(pending.length, 1, 'the failed hold is the only pending timer')
  })
})

test('waiting on the person freezes the clock and is not learned', () => {
  withClock(10_000_000, (now, setNow) => {
    let pending = null
    const status = (selector) => selector({ get: () => ({ pendingInteraction: pending }) })
    const props = runningProps({ running: false }, { useSessionStatus: status })
    const view = mount(props)
    view.settle()
    props.useSession = session({ running: true })
    view.settle()
    setNow(now() + 3_000)
    view.fireTimers()
    const before = view.settle().props['aria-valuenow']

    // An approval arrives: the agent is now blocked on the person.
    pending = { kind: 'approval', reason: 'run this command?' }
    view.settle()
    setNow(now() + 40_000)
    view.fireTimers()
    const blocked = view.settle()
    assert.match(labelOf(blocked), /^等待你确认/)
    assert.equal(blocked.props.className.includes('is-blocked'), true)
    assert.equal(blocked.props['data-dsh-rp'], view.module.__test.VERSION)
    assert.equal(blocked.props['aria-valuenow'], before, 'human time does not advance the estimate')
    assert.match(blocked.props.title, /run this command\?/, 'the reason is available on hover')

    // The person answers; the turn finishes. It must not become a sample.
    pending = null
    view.settle()
    props.useSession = session({ running: false })
    view.settle()
    assert.equal(view.module.__test.etas.size, 0, 'a blocked turn is not a duration sample')
  })
})

test('the parked start is heartbeated for background Sessions', () => {
  const store = storage()
  globalThis.sessionStorage = store
  try {
    withClock(10_000_000, (now, setNow) => {
      const view = mount(runningProps({ running: false }))
      // The plugin watches the sessions service, not just the mounted row.
      view.sessions.byId = { bg: { running: true } }
      for (const listener of [...view.sessions.listeners]) listener()
      assert.equal(view.timers.size, 1, 'a running Session arms one heartbeat timer')

      const raw = () => JSON.parse(store.data.get('dsh-task-progress.turn.v2') ?? '{}')
      assert.equal(raw().bg?.updatedAt, now(), 'the first beat parks the start')

      setNow(now() + 31_000)
      view.fireTimers()
      assert.equal(raw().bg?.updatedAt, now(), 'the heartbeat refreshes the parked start')
      assert.equal(raw().bg?.startedAt, 10_000_000, 'the start itself never moves')
    })
  } finally {
    delete globalThis.sessionStorage
  }
})

test('a rebuilt all-done todo list is still treated as stale', () => {
  withClock(1_000_000, (now) => {
    const list = [{ content: 'a', status: 'completed' }, { content: 'b', status: 'completed' }]
    const props = runningProps({ running: true }, { useProjection: () => list })
    const view = mount(props)
    const first = view.settle()
    assert.equal(percentOf(first) < 30, true, 'a leftover 2/2 list is not accepted as 97%')

    // Same content, new array identity: the host rebuilt the projection.
    props.useProjection = () => list.map((item) => ({ ...item }))
    now(1_000_000)
    view.settle()
    view.fireTimers()
    const second = view.settle()
    assert.equal(percentOf(second) < 30, true, 'a rebuilt array with the same content stays stale')
    assert.equal(labelOf(second).includes('/2'), false, 'no count is shown for the stale list')

    props.useProjection = () => [{ content: 'a', status: 'completed' }, { content: 'b', status: 'in_progress' }]
    view.settle()
    view.fireTimers()
    const third = view.settle()
    assert.equal(labelOf(third).includes('1/2'), true, 'a genuinely rewritten list is trusted')
  })
})

test('mounting in a hidden tab does not start the 1s tick', () => {
  const { document } = createDocument({ hidden: true })
  const view = mount(runningProps({ running: true }), document)
  view.settle()
  const ticks = [...view.timers.values()].filter((timer) => timer.ms < 30_000)
  assert.equal(ticks.length, 0, 'no 1s repaint interval while the tab is hidden')
})

test('a degraded host without t still shows readable copy', () => {
  const view = mount(runningProps({ running: true }))
  const node = view.settle()
  assert.equal(labelOf(node).includes('progress.'), false, 'raw i18n keys never leak to the UI')
  assert.match(labelOf(node), /约 \d+%/, 'the built-in dictionary is used')
})

test('the high-water mark survives a Session round trip within one turn', () => {
  withClock(2_000_000, (now, setNow) => {
    const props = runningProps({ running: true })
    const view = mount(props)
    const first = percentOf(view.settle())
    setNow(now() + 120_000)
    view.fireTimers()
    const second = percentOf(view.settle())
    assert.ok(second > first, 'time moves the number forward')

    props.useSession = session({ running: false })
    props.sessionId = 's2'
    view.settle()
    props.sessionId = 's1'
    props.useSession = session({ running: true })
    view.fireTimers()
    const back = percentOf(view.settle())
    assert.ok(back >= second, 'coming back never walks the number backwards')
  })
})

test('the parked turn map stays bounded', () => {
  const store = storage()
  globalThis.sessionStorage = store
  try {
    const { saveTurn } = pure()
    for (let i = 0; i < 40; i += 1) saveTurn(`s${i}`, 1000 + i)
    const map = JSON.parse(store.data.get('dsh-task-progress.turn.v2'))
    assert.ok(Object.keys(map).length <= 16, 'at most 16 parked turns')
  } finally {
    delete globalThis.sessionStorage
  }
})

test('an absent sessionId never writes an "undefined" session', () => {
  const store = storage()
  globalThis.sessionStorage = store
  try {
    const view = mount({ useSession: session({ running: true }), sessionId: undefined })
    view.settle()
    const map = JSON.parse(store.data.get('dsh-task-progress.turn.v2') ?? '{}')
    assert.equal('undefined' in map, false, 'no phantom session is parked')
  } finally {
    delete globalThis.sessionStorage
  }
})

test('a long turn keeps moving instead of freezing at 97%', () => {
  withClock(4_000_000, (now, setNow) => {
    const view = mount(runningProps({ running: true }))
    view.settle()
    // Two full 15 minute tool windows: still a normal, unfinished turn.
    setNow(now() + 30 * 60_000)
    view.fireTimers()
    const node = view.settle()
    const value = Number(node.props['aria-valuenow'])
    assert.ok(value > 80 && value < 99, `two budget windows read ${value}%`)
    assert.notEqual(value, 97, 'the old hard 97 cap is gone')
    assert.equal(String(node.props.className).includes('stalled'), false, 'not labelled stalled yet')

    // Three windows is still not an overrun.
    setNow(now() + 15 * 60_000)
    view.fireTimers()
    const later = view.settle()
    assert.equal(String(later.props.className).includes('stalled'), false, 'three windows is not stalled')

    // Four windows is the real overrun threshold.
    setNow(now() + 16 * 60_000)
    view.fireTimers()
    const late = view.settle()
    assert.equal(String(late.props.className).includes('stalled'), true, 'a four-window turn is stalled')
  })
})
