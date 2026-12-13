import assert from 'node:assert/strict'
import { test } from 'node:test'
import { idle, label, loadModule, mount, pure, session } from './harness.mjs'
test('the bundle registers one module with the expected id, inject and exports', () => {
  const entry = loadModule()
  assert.equal(entry.id, '@local/dsh-task-progress')
  const module = entry.factory(pureReact())
  assert.deepEqual(module.inject, ['slots', 'locale', 'sessions'])
  assert.equal(typeof module.apply, 'function')
  assert.equal(typeof module.__test.estimate, 'function')
})

function pureReact() {
  return () => ({ createElement: () => null, useEffect: () => {}, useRef: () => ({}), useState: () => [0, () => {}] })
}

test('the slot registration carries the dock name, order and namespace', () => {
  const runtime = mount(idle)
  assert.equal(runtime.options.name, 'conversation.input.dock')
  assert.equal(runtime.options.id, 'request-progress')
  assert.equal(runtime.options.order, -1, 'above the built-in todo card (order 0)')
  assert.equal(runtime.options.locale, 'task-progress')
  assert.equal(runtime.dictionaries.length, 1)
  const { zh, en } = runtime.dictionaries[0].dict
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort(), 'both dictionaries cover the same keys')
  runtime.unmount()
})

test('the stylesheet is injected once and removed on dispose', () => {
  const nodes = []
  const doc = {
    head: { append: (node) => void nodes.push(node) },
    createElement: (tag) => ({
      tag,
      id: '',
      textContent: '',
      remove() {
        const index = nodes.indexOf(this)
        if (index >= 0) nodes.splice(index, 1)
      },
    }),
    getElementById: (id) => nodes.find((node) => node.id === id) ?? null,
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  const runtime = mount(idle, doc)
  assert.equal(nodes.length, 1, 'exactly one <style> element')
  assert.equal(nodes[0].id, 'dsh-task-progress-style')
  assert.match(nodes[0].textContent, /\.dsh-rp\b/)
  for (const dispose of runtime.disposers) dispose()
  assert.equal(nodes.length, 0, 'dispose removes the sheet')
  runtime.unmount()
})

test('the stylesheet adapts to narrow screens and contrast modes', () => {
  const nodes = []
  const doc = {
    head: { append: (node) => void nodes.push(node) },
    createElement: (tag) => ({
      tag,
      id: '',
      textContent: '',
      remove() {
        const index = nodes.indexOf(this)
        if (index >= 0) nodes.splice(index, 1)
      },
    }),
    getElementById: (id) => nodes.find((node) => node.id === id) ?? null,
    hidden: false,
    addEventListener() {},
    removeEventListener() {},
  }
  const runtime = mount(idle, doc)
  const css = nodes[0]?.textContent ?? ''
  assert.match(css, /\.dsh-rp-pct/, 'the percentage has its own unclippable node')
  assert.match(css, /\.dsh-rp-meta/, 'the supporting count may be ellipsized')
  assert.match(css, /clamp\(72px, 16vw, 120px\)/, 'the track scales with the viewport')
  assert.match(css, /@media \(max-width: 380px\)/, 'tiny screens drop the count')
  assert.match(css, /@media \(prefers-contrast: more\)/, 'high contrast is honoured')
  assert.match(css, /@media \(forced-colors: active\)/, 'forced colors are honoured')
  assert.match(css, /\.dsh-rp\.is-failed/, 'an errored turn has its own colour')
  runtime.unmount()
})

test('an idle session renders nothing at all', () => {
  const runtime = mount(idle)
  assert.equal(runtime.settle(), null)
  runtime.unmount()
})

test('a running turn renders one determinate progressbar with a label', () => {
  const runtime = mount({ ...idle, useSession: session({ running: true }), t: label })
  const node = runtime.settle()
  assert.equal(node.props.role, 'progressbar')
  assert.equal(node.props.className, 'dsh-rp is-running')
  assert.equal(typeof node.props['aria-valuenow'], 'number')
  assert.ok(node.props['aria-valuenow'] >= 1 && node.props['aria-valuenow'] <= 99)
  assert.match(node.props['aria-valuetext'], /^progress\.approx\(\d+\)$/)
  runtime.unmount()
})

test('a waiting turn is indeterminate: no aria-valuenow, preparing label', () => {
  const runtime = mount({
    ...idle,
    useSession: session({ running: true, awaitingFirstTurn: true }),
    t: label,
  })
  const node = runtime.settle()
  assert.equal(node.props.className, 'dsh-rp is-waiting')
  assert.equal(node.props['aria-valuenow'], undefined)
  assert.equal(node.props['aria-valuetext'], 'progress.preparing')
  runtime.unmount()
})

test('a todo list drives the number and adds the done/total count', () => {
  const runtime = mount({
    ...idle,
    useSession: session({ running: true }),
    useProjection: (key) => (key === 'todos'
      ? [
        { content: 'a', status: 'completed' },
        { content: 'b', status: 'in_progress' },
        { content: 'c', status: 'pending' },
        { content: 'd', status: 'pending' },
      ]
      : undefined),
    t: (key, params) => (params === undefined ? key : Object.values(params).join('/')),
  })
  const node = runtime.settle()
  assert.match(node.props['aria-valuetext'], /1\/4$/, 'the count reads done/total')
  assert.equal(node.props['aria-valuenow'], 29, '75% list (38%) + 25% clock (1%)')
  runtime.unmount()
})

test('a finished list left over from the last turn is not trusted', () => {
  const stale = [
    { content: 'a', status: 'completed' },
    { content: 'b', status: 'completed' },
  ]
  const runtime = mount({
    ...idle,
    useSession: session({ running: true }),
    useProjection: (key) => (key === 'todos' ? stale : undefined),
    t: (key, params) => (params === undefined ? key : Object.values(params).join('/')),
  })
  const node = runtime.settle()
  assert.equal(node.props['aria-valuenow'], 1, 'falls back to the clock, not 97%')
  assert.doesNotMatch(node.props['aria-valuetext'], /\//, 'no stale 2/2 count')
  runtime.unmount()
})

test('a finished turn flashes 100 and learns its duration', () => {
  const realNow = Date.now
  let now = 1_000_000
  Date.now = () => now
  try {
    // A real turn: idle, then running, then finished.
    const props = { ...idle, useSession: session({ running: false }), t: label }
    const runtime = mount(props)
    assert.equal(runtime.settle(), null, 'idle first')

    runtime.props = { ...props, useSession: session({ running: true }) }
    const running = runtime.settle()
    assert.ok(running.props['aria-valuenow'] >= 1)

    now += 20_000
    runtime.props = { ...props, useSession: session({ running: false }) }
    const node = runtime.settle()
    assert.equal(node.props.className, 'dsh-rp is-done')
    assert.equal(node.props['aria-valuenow'], 100)
    assert.equal(node.props['aria-valuetext'], 'progress.done')
    assert.equal(runtime.module.__test.etas.get('s1').avg, 20_000, 'the turn duration is learned')
    runtime.unmount()
  } finally {
    Date.now = realNow
  }
})

test('switching Sessions keeps the clock of a turn that started elsewhere', () => {
  const realNow = Date.now
  let now = 2_000_000
  Date.now = () => now
  try {
    const sessions = (flags) => (selector) => selector({
      byId: {
        a: { running: flags.a === true },
        b: { running: flags.b === true },
      },
    })
    // Watching Session A, while B is already running in the background.
    const props = {
      ...idle,
      sessionId: 'a',
      useSession: session({ running: true }),
      useSessions: sessions({ a: true, b: true }),
      t: label,
    }
    const runtime = mount(props)
    assert.ok(runtime.settle() !== null)

    now += 240_000
    // Switch to B: the row remaps, but the tracker has been counting B since
    // the first snapshot, so the bar picks up 240s in, not at 1%.
    runtime.props = { ...props, sessionId: 'b' }
    const node = runtime.settle()
    const value = node?.props?.['aria-valuenow'] ?? 0
    assert.ok(value > 15, `B resumed at ${value}% after a 240s switch`)
    runtime.unmount()
  } finally {
    Date.now = realNow
  }
})

test('the time curve rises monotonically and never claims completion', () => {
  const { estimate } = pure()
  let previous = 0
  for (const elapsed of [0, 5_000, 22_500, 45_000, 90_000, 300_000, 3_600_000]) {
    const value = estimate(elapsed, 45_000)
    assert.ok(value >= previous, `monotonic at ${elapsed}`)
    assert.ok(value >= 1 && value <= 99, `bounds at ${elapsed}`)
    previous = value
  }
  assert.ok(estimate(22_500, 45_000) >= 35, 'half the ETA is already past a third')
  assert.ok(estimate(45_000, 45_000) >= 60, 'the ETA reads as most of the way')
})

test('todos count completed fully and the running item half', () => {
  const { todoProgress, blend } = pure()
  assert.equal(todoProgress(null), null)
  assert.equal(todoProgress([]), null)
  const state = todoProgress([
    { status: 'completed' }, { status: 'in_progress' }, { status: 'pending' }, { status: 'pending' },
  ])
  assert.deepEqual(state, { percent: 38, done: 1, active: 1, total: 4 })
  assert.equal(blend(10, null), 10, 'no list, the clock alone decides')
  assert.equal(blend(10, { percent: 100 }), 78, '75% list + 25% clock')
})

test('the clock is locale-neutral m:ss and guards bad input', () => {
  const { clock } = pure()
  assert.equal(clock(0), '0:00')
  assert.equal(clock(9_400), '0:09')
  assert.equal(clock(65_000), '1:05')
  assert.equal(clock(600_000), '10:00')
  for (const value of [NaN, Infinity, -Infinity, -1_000]) {
    assert.match(clock(value), /^\d+:\d{2}$/, `clock(${value}) must stay renderable`)
  }
})

test('the parked turn start survives a switch and a reload, but not a crash', () => {
  const realNow = Date.now
  let now = 30_000_000
  Date.now = () => now
  const store = new Map()
  globalThis.sessionStorage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => void store.set(key, String(value)),
    removeItem: (key) => void store.delete(key),
  }
  const KEY = 'dsh-task-progress.turn.v2'
  try {
    const { saveTurn, readTurn, clearTurn } = pure()
    assert.equal(readTurn('s1'), 0, 'nothing parked yet')

    // Same page load: a parked turn stays trustworthy — this is the Session
    // switch case, where the row may be gone for minutes.
    saveTurn('s1', now)
    assert.equal(readTurn('s1'), now, 'fresh record resumes')
    assert.equal(readTurn('s2'), 0, 'another session does not resume')
    now += 10 * 60_000
    assert.equal(readTurn('s1'), now - 10 * 60_000, 'same page keeps the clock')

    // Another page load: only a fresh heartbeat vouches for the turn.
    const other = (updatedAt) => JSON.stringify({
      s3: { startedAt: now - 60_000, updatedAt, pageId: 'previous-page' },
    })
    store.set(KEY, other(now - 10 * 60_000))
    assert.equal(readTurn('s3'), 0, 'a record without a heartbeat is ignored')
    store.set(KEY, other(now - 5_000))
    assert.equal(readTurn('s3'), now - 60_000, 'a fresh heartbeat resumes the turn')

    saveTurn('s1', now)
    clearTurn('s1')
    assert.equal(readTurn('s1'), 0, 'clearing forgets that session only')
    saveTurn('s1', now)
    saveTurn('s4', now)
    clearTurn()
    assert.equal(readTurn('s1') + readTurn('s4'), 0, 'clearing without a key forgets all')
  } finally {
    Date.now = realNow
    delete globalThis.sessionStorage
  }
})

test('learning clamps averages and ignores noise', () => {
  const { learn, etaOf } = pure()
  assert.equal(etaOf('fresh'), 900_000, 'the tool-timeout budget is the floor')
  learn('a', 20_000)
  learn('a', 40_000)
  assert.equal(etaOf('a'), 900_000, 'a short average never undercuts a full tool window')
  learn('z', 600_000)
  learn('z', 3_000_000)
  assert.equal(etaOf('z'), 3_300_000, 'the slow high-water is padded, not just the average')
  learn('d', 1_000)
  assert.equal(etaOf('d'), 900_000, 'very quick turns do not undercut the floor')
  learn('b', 50)
  assert.equal(etaOf('b'), etaOf('*'), 'too-short turns are ignored; the cross-session pace answers instead')
  assert.notEqual(etaOf('b'), 50, 'the ignored sample never reaches any average')
  learn('c', 99_999_999)
  assert.equal(etaOf('c'), 10_800_000, 'the budget is clamped to three hours')
  assert.equal(etaOf('never-seen'), etaOf('*'), 'a brand-new Session starts from the measured pace')
})
