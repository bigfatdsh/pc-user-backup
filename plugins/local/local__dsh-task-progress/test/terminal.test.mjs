import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createDocument, createStorage, mount, session } from './harness.mjs'

function textOf(value) {
  if (value === null || value === undefined || value === false) return ''
  if (typeof value === 'string' || typeof value === 'number') return String(value)
  if (Array.isArray(value)) return value.map(textOf).join('')
  if (value.props !== undefined) return textOf(value.props.children)
  return ''
}

function labelOf(node) {
  if (node === null || node === undefined) return null
  const children = node.props?.children
  if (!Array.isArray(children)) return textOf(children)
  return textOf(children[children.length - 1])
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
    setTurnProjection(value) { state.turnProjection = value },
  }
}

const projection = (running, endedCount, lastKind) => ({
  running,
  turn: endedCount + 1,
  startedAt: null,
  endedCount,
  lastKind,
  lastEndedAt: null,
})

/** Drive one host-projected turn from start through its end projection. */
function runHostTurn(view, ctx, now, setNow, { duration, lastKind, localError = null }) {
  ctx.setFlags({ running: true })
  view.settle()
  setNow(now() + duration)
  view.fireIntervals()
  view.settle()
  ctx.setTurnProjection(projection(false, 1, lastKind))
  ctx.setFlags({ running: false, lastAgentError: localError })
  return view.settle()
}

test('host aborted outcome is a neutral cancelled flash, never green done or fake 100%', () => {
  withClock(1_000_000, (now, setNow) => {
    const storage = createStorage()
    const ctx = setup()
    const view = mount(ctx.props, createDocument({ lang: 'en-US' }), { storage })
    view.settle()
    // The real slot supplies `t` from the registered dictionaries; use the
    // English dictionary here to verify the new terminal copy and aria text.
    ctx.props.t = (key, params) => {
      const template = view.dictionaries[0].dict.en[key] ?? key
      if (params === undefined) return template
      return template.replace(/\{(\w+)\}/g, (match, name) => (
        params[name] === undefined ? match : String(params[name])
      ))
    }
    assert.equal(view.dictionaries[0].dict.zh['progress.cancelled'], '已取消')
    assert.equal(view.dictionaries[0].dict.en['progress.cancelled'], 'Cancelled')
    ctx.setTurnProjection(projection(true, 0, null))
    const node = runHostTurn(view, ctx, now, setNow, { duration: 2_000, lastKind: 'aborted' })
    assert.equal(node.props.className, 'dsh-rp is-cancelled is-indeterminate')
    assert.equal(labelOf(node), 'Cancelled')
    assert.equal(node.props.title, 'Cancelled')
    assert.equal(node.props['aria-live'], 'polite')
    assert.equal(node.props['aria-valuenow'], undefined)
    assert.equal(node.props['aria-label'], 'Request time estimate')
    assert.equal(node.props.className.includes('is-done'), false)
    assert.deepEqual(view.timeouts().map((timer) => timer.ms), [4_000])
    assert.equal(storage.data.has('dsh-task-progress.eta.v2'), false, 'aborted turn is not learned')
    view.dispose()
  })
})

test('host blocked outcome is a neutral stopped flash, not green', () => {
  withClock(2_000_000, (now, setNow) => {
    const ctx = setup()
    const view = mount(ctx.props)
    view.settle()
    ctx.setTurnProjection(projection(true, 0, null))
    const node = runHostTurn(view, ctx, now, setNow, { duration: 1_000, lastKind: 'blocked' })
    assert.equal(node.props.className, 'dsh-rp is-stopped is-indeterminate')
    assert.equal(labelOf(node), '已停止 · 等待受限')
    assert.equal(node.props['aria-live'], 'polite')
    assert.equal(node.props['aria-valuenow'], undefined)
    assert.equal(node.props.className.includes('is-done'), false)
    assert.equal(node.props.className.includes('is-blocked'), false)
    assert.deepEqual(view.timeouts().map((timer) => timer.ms), [4_000])
    view.dispose()
  })
})

test('host error outcome shows 出错 even when lastAgentError did not change', () => {
  withClock(3_000_000, (now, setNow) => {
    const storage = createStorage()
    const ctx = setup({ running: false, lastAgentError: null })
    const view = mount(ctx.props, createDocument(), { storage })
    view.settle()
    ctx.setTurnProjection(projection(true, 0, null))
    const node = runHostTurn(view, ctx, now, setNow, { duration: 1_500, lastKind: 'error' })
    assert.equal(node.props.className, 'dsh-rp is-failed is-indeterminate')
    assert.equal(labelOf(node), '出错')
    assert.equal(node.props['aria-live'], 'polite')
    assert.equal(node.props['aria-valuenow'], undefined)
    assert.deepEqual(view.timeouts().map((timer) => timer.ms), [5_000])
    assert.equal(storage.data.has('dsh-task-progress.eta.v2'), false)
    view.dispose()
  })
})

test('host completed outcome wins over a local error change for display and learning', () => {
  withClock(4_000_000, (now, setNow) => {
    const storage = createStorage()
    const ctx = setup({ running: false, lastAgentError: null })
    const view = mount(ctx.props, createDocument(), { storage })
    view.settle()
    ctx.setTurnProjection(projection(true, 0, null))
    const node = runHostTurn(view, ctx, now, setNow, {
      duration: 5_000,
      lastKind: 'completed',
      localError: 'a local error change during completion',
    })
    assert.equal(node.props.className, 'dsh-rp is-done')
    assert.equal(labelOf(node), '完成')
    assert.equal(node.props['aria-valuenow'], 100)
    assert.equal(node.props['aria-live'], 'polite')
    assert.deepEqual(view.timeouts().map((timer) => timer.ms), [3_000])
    const stored = JSON.parse(storage.data.get('dsh-task-progress.eta.v2'))
    assert.deepEqual(stored.global, [5_000], 'host completed is authoritative for learning')
    assert.deepEqual(stored.sessions.s1, [5_000])
    view.dispose()
  })
})

test('host max-tokens / interrupted / forked outcomes are neutral ended, never green done', () => {
  withClock(5_000_000, (now, setNow) => {
    for (const lastKind of ['max-tokens', 'interrupted', 'forked', 'future-extension']) {
      const storage = createStorage()
      const ctx = setup()
      const view = mount(ctx.props, createDocument(), { storage })
      view.settle()
      ctx.setTurnProjection(projection(true, 0, null))
      const node = runHostTurn(view, ctx, now, setNow, { duration: 1_000, lastKind })
      assert.equal(node.props.className, 'dsh-rp is-ended is-indeterminate', lastKind)
      assert.equal(labelOf(node), '已结束', lastKind)
      assert.equal(node.props['aria-live'], 'polite')
      assert.equal(node.props['aria-valuenow'], undefined)
      assert.deepEqual(view.timeouts().map((timer) => timer.ms), [4_000], lastKind)
      assert.equal(storage.data.has('dsh-task-progress.eta.v2'), false, lastKind)
      view.dispose()
    }
  })
})

test('a delayed host outcome shows no green done until the reason arrives', () => {
  withClock(6_000_000, (now, setNow) => {
    const storage = createStorage()
    const ctx = setup()
    const view = mount(ctx.props, createDocument(), { storage })
    view.settle()
    ctx.setTurnProjection(projection(true, 0, null))
    ctx.setFlags({ running: true })
    view.settle()
    setNow(now() + 2_000)
    view.fireIntervals()
    ctx.setFlags({ running: false })
    const pending = view.settle()
    assert.equal(pending, null, 'no terminal flash is fabricated while the outcome is pending')
    assert.equal(view.timeouts().length, 0)
    ctx.setTurnProjection(projection(false, 1, 'completed'))
    const done = view.settle()
    assert.equal(done.props.className, 'dsh-rp is-done')
    assert.equal(labelOf(done), '完成')
    assert.deepEqual(view.timeouts().map((timer) => timer.ms), [3_000])
    const stored = JSON.parse(storage.data.get('dsh-task-progress.eta.v2'))
    assert.deepEqual(stored.global, [2_000], 'the delayed outcome resolves the pending sample')
    view.dispose()
  })
})

test('coalesced completions (endedCount jump > 1) show the latest kind but do not learn', () => {
  withClock(7_000_000, (now, setNow) => {
    const storage = createStorage()
    const ctx = setup()
    const view = mount(ctx.props, createDocument(), { storage })
    view.settle()
    ctx.setTurnProjection(projection(true, 0, null))
    ctx.setFlags({ running: true })
    view.settle()
    setNow(now() + 7_000)
    view.fireIntervals()
    ctx.setTurnProjection(projection(false, 3, 'completed'))
    ctx.setFlags({ running: false })
    const node = view.settle()
    assert.equal(node.props.className, 'dsh-rp is-done')
    assert.equal(labelOf(node), '完成')
    assert.equal(storage.data.has('dsh-task-progress.eta.v2'), false,
      'a jump of three turn endings cannot be attributed to this one sample')
    view.dispose()
  })
})

test('a pending sample is dropped when the delayed outcome skips multiple turns', () => {
  withClock(8_000_000, (now, setNow) => {
    const storage = createStorage()
    const ctx = setup()
    const view = mount(ctx.props, createDocument(), { storage })
    view.settle()
    ctx.setTurnProjection(projection(true, 0, null))
    ctx.setFlags({ running: true })
    view.settle()
    setNow(now() + 3_000)
    ctx.setFlags({ running: false })
    assert.equal(view.settle(), null)
    ctx.setTurnProjection(projection(false, 2, 'completed'))
    const node = view.settle()
    assert.equal(node.props.className, 'dsh-rp is-done')
    assert.equal(labelOf(node), '完成')
    assert.equal(storage.data.has('dsh-task-progress.eta.v2'), false)
    view.dispose()
  })
})
