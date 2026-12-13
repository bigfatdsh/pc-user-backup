#!/usr/bin/env node
/**
 * Offline scorecard for the task-progress bundle.
 *
 * Nine weighted dimensions, 100 points total. Checks are mechanical and the
 * behavioural ones execute the real `client.js` through the same harness the
 * test suite uses — not a rewritten copy and not a grep for a constant.
 *
 *   node tools/evaluate.mjs           # score + findings
 *   node tools/evaluate.mjs --json    # machine-readable report
 *   node tools/evaluate.mjs --record  # also append the run to docs/SCORE.md
 *
 * A failing check never aborts the run: the dimension loses exactly its
 * weight. The process exits non-zero when the total is below 85.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, appendFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createDocument, mount, pure, bootstrap } from '../test/harness.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const json = process.argv.includes('--json')
const record = process.argv.includes('--record')
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8')
const has = (rel) => existsSync(join(ROOT, rel))
const readJson = (rel) => JSON.parse(read(rel))

const PKG = readJson('package.json')
const SOURCE = read('client.js')
const CSS = SOURCE.slice(SOURCE.indexOf('const style = `') + 15, SOURCE.indexOf('`\n\n    const inject'))
const README = read('README.md')
const META = {
  zh: readJson('locale/zh.json'),
  en: readJson('locale/en.json'),
}

const dimensions = []
const dimension = (name, weight) => {
  const box = { name, weight, checks: [] }
  dimensions.push(box)
  return (id, value, run) => box.checks.push({ id, weight: value, run })
}
const ok = (detail) => ({ ok: true, detail })
const bad = (detail) => ({ ok: false, detail })

/* ─────────────────────────── helpers ─────────────────────────── */

const EMPTY_SESSIONS = { byId: {} }
const session = (flags) => (selector) => selector(flags)

function propsFor(flags, extra = {}) {
  return {
    useSession: session(flags),
    useProjection: () => null,
    useSessions: (selector) => selector(EMPTY_SESSIONS),
    sessionId: 's1',
    t: undefined,
    ...extra,
  }
}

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
  const label = Array.isArray(children) ? children[children.length - 1] : null
  return textOf(label?.props?.children)
}

const percentOf = (node) => {
  const match = /(\d+)%/.exec(labelOf(node) ?? '')
  return match === null ? null : Number(match[1])
}

const aria = (node, name) => {
  const props = node?.props ?? {}
  return props[name]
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

function withHold(fn) {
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

function storage(initial = {}) {
  const data = new Map(Object.entries(initial))
  return {
    data,
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => void data.set(key, String(value)),
    removeItem: (key) => void data.delete(key),
  }
}

function runTests() {
  const files = readdirSync(join(ROOT, 'test')).filter((name) => name.endsWith('.test.mjs')).map((name) => join('test', name))
  const result = spawnSync(process.execPath, ['--test', '--test-reporter=tap', ...files], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 120_000,
  })
  const out = `${result.stdout ?? ''}\n${result.stderr ?? ''}`
  const num = (key) => {
    const match = new RegExp(`# ${key} (\\d+)`).exec(out)
    return match === null ? null : Number(match[1])
  }
  return { tests: num('tests'), pass: num('pass'), fail: num('fail'), status: result.status, out }
}

/* ─────────────────────────── packaging ─────────────────────────── */

const packaging = dimension('packaging', 15)

packaging('manifest identity', 3, () => {
  if (PKG.name !== '@local/dsh-task-progress') return bad(`package name is ${PKG.name}`)
  if (!/^\d+\.\d+\.\d+$/.test(PKG.version ?? '')) return bad(`version "${PKG.version}" is not semver`)
  if (PKG.private !== true) return bad('a link-installed bundle must stay private')
  const patch = read('cordis.patch.yml')
  if (!patch.includes(PKG.name)) return bad('cordis.patch.yml does not name the package')
  if (!SOURCE.includes(`id: '${PKG.name}'`)) return bad('client module id does not equal the package name')
  if (!/\.js$/.test(PKG.exports?.['.'] ?? '')) return bad('missing "." host export')
  return ok(`${PKG.name}@${PKG.version}`)
})

packaging('exports surface', 3, () => {
  const exports = PKG.exports ?? {}
  for (const key of ['.', './client', './cordis.patch.yml', './icon']) {
    if (typeof exports[key] !== 'string') return bad(`missing export ${key}`)
    if (!has(exports[key])) return bad(`export ${key} points at a missing file`)
  }
  if (exports['./locale/*.json'] !== './locale/*.json') return bad('locale exports are not wildcarded')
  return ok(Object.keys(exports).join(', '))
})

packaging('client wiring', 2, () => {
  const client = PKG.dsh?.client
  if (client?.platform !== 'web') return bad('dsh.client.platform must be web')
  if (client?.immediately !== true) return bad('dsh.client.immediately must be true')
  if (!Array.isArray(client?.inject) || !client.inject.includes('@deepseek-ai/dsh-client-ui-conversation')) {
    return bad('dsh.client.inject must include the conversation UI package')
  }
  if (PKG.dsh?.bundle?.patch !== './cordis.patch.yml') return bad('dsh.bundle.patch is not the cordis patch')
  return ok('web / immediately / conversation inject')
})

packaging('published file set', 2, () => {
  const files = PKG.files
  if (!Array.isArray(files)) return bad('files is not an array')
  for (const entry of ['index.js', 'client.js', 'cordis.patch.yml', 'icon.svg', 'README.md', 'LICENSE']) {
    if (!files.includes(entry)) return bad(`files omits ${entry}`)
  }
  if (!files.includes('test')) return bad('files omits test while package.json exposes a test script')
  return ok(`${files.length} entries`)
})

packaging('dsh version floor', 2, () => {
  const range = PKG.engines?.dsh
  if (typeof range !== 'string') return bad('engines.dsh is missing')
  const match = /^>=\s*(\d+)\.(\d+)\.(\d+)(?:-rc\.(\d+))?$/.exec(range.trim())
  if (match === null) return bad(`unparseable engines.dsh: ${range}`)
  const [, major, minor, patch, rc] = match.map((value) => (value === undefined ? undefined : Number(value)))
  const atLeast = major > 0
    || minor > 2
    || (minor === 2 && patch > 2)
    || (minor === 2 && patch === 2 && (rc ?? 0) >= 1)
  if (!atLeast) return bad(`floor ${range} predates the verified rc.1`)
  return ok(`floor ${range}`)
})

packaging('test suite green', 3, () => {
  const result = runTests()
  if (result.tests === null) return bad('the TAP summary was not parseable')
  if (result.fail !== 0 || result.pass !== result.tests) {
    return bad(`${result.pass}/${result.tests} passed, ${result.fail} failed`)
  }
  if (result.tests < 28) return bad(`only ${result.tests} tests: deleting coverage must cost points`)
  return ok(`${result.pass}/${result.tests} tests pass`)
})

/* ─────────────────────────── behavior ─────────────────────────── */

const behavior = dimension('behavior', 20)

behavior('slot registration', 2, () => {
  const view = mount(propsFor({ running: false }))
  const options = view.options
  if (options?.name !== 'conversation.input.dock') return bad(`slot is ${options?.name}`)
  if (options?.id !== 'request-progress') return bad(`slot id is ${options?.id}`)
  if (options?.order !== -1) return bad(`slot order is ${options?.order}`)
  if (options?.locale !== 'task-progress') return bad(`slot locale is ${options?.locale}`)
  return ok('conversation.input.dock / request-progress / -1')
})

behavior('idle renders nothing', 1, () => {
  const view = mount(propsFor({ running: false }))
  if (view.settle() !== null) return bad('an idle Session must not render a row')
  return ok('null while idle')
})

behavior('running is determinate and bounded', 1, () => {
  const view = mount(propsFor({ running: true }))
  const node = view.settle()
  if (node === null) return bad('a running turn rendered nothing')
  if (aria(node, 'role') !== 'progressbar') return bad('missing progressbar role')
  const value = aria(node, 'aria-valuenow')
  if (!(value >= 1 && value <= 99)) return bad(`aria-valuenow is ${value}`)
  if (aria(node, 'aria-valuetext') !== labelOf(node)) return bad('aria-valuetext is not the visible label')
  return ok(`约 ${value}%`)
})

behavior('a long turn never freezes at the old cap', 1, () => {
  return withClock(1_000_000, (now, setNow) => {
    const view = mount(propsFor({ running: true }))
    view.settle()
    // Twice the conservative 15 minute tool budget: still clearly running.
    setNow(now() + 30 * 60_000)
    view.fireTimers()
    const node = view.settle()
    const value = aria(node, 'aria-valuenow')
    if (!(value >= 80 && value <= 98)) return bad(`two budget windows read ${value}%`)
    if (String(node.props.className).includes('stalled')) return bad('a 30 minute turn is already labelled stalled')
    if (value === 97) return bad('the old hard 97 cap is back')
    // Three windows is still inside the overrun allowance.
    setNow(now() + 15 * 60_000)
    view.fireTimers()
    const later = view.settle()
    if (String(later.props.className).includes('stalled')) return bad('a 45 minute turn is already labelled stalled')
    return ok(`${value}% after two budget windows, still moving`)
  })
})

behavior('waiting is indeterminate', 2, () => {
  const view = mount(propsFor({ running: true, awaitingFirstTurn: true }))
  const node = view.settle()
  if (node === null) return bad('a waiting turn rendered nothing')
  if (aria(node, 'aria-valuenow') !== undefined) return bad('an indeterminate bar must omit aria-valuenow')
  if (!String(labelOf(node)).includes('准备中')) return bad(`label is ${labelOf(node)}`)
  return ok('preparing, no valuenow')
})

behavior('todos drive the number and the count', 2, () => {
  const todos = [
    { content: 'a', status: 'completed' },
    { content: 'b', status: 'completed' },
    { content: 'c', status: 'in_progress' },
  ]
  const view = mount(propsFor({ running: true }, { useProjection: () => todos }))
  const node = view.settle()
  const label = String(labelOf(node))
  const percent = percentOf(node)
  if (!label.includes('2/3')) return bad(`count is missing from "${label}"`)
  if (!(percent >= 50 && percent <= 90)) return bad(`blend produced ${percent}% for 2/3 + 1 in progress`)
  return ok(`${label}`)
})

behavior('a rebuilt all-done list stays stale', 2, () => {
  return withClock(1_000_000, (now) => {
    const list = [{ content: 'a', status: 'completed' }, { content: 'b', status: 'completed' }]
    const props = propsFor({ running: true }, { useProjection: () => list })
    const view = mount(props)
    const first = view.settle()
    if (!(percentOf(first) < 30)) return bad('a leftover 2/2 list was accepted as near-complete')

    // Same content, fresh array identity (a normal projection rebuild).
    props.useProjection = () => list.map((item) => ({ ...item }))
    now(1_000_000)
    view.settle()
    view.fireTimers()
    const second = view.settle()
    if (!(percentOf(second) < 30)) return bad('array identity, not content, decided staleness')

    props.useProjection = () => [{ content: 'a', status: 'completed' }, { content: 'b', status: 'in_progress' }]
    view.settle()
    view.fireTimers()
    const third = view.settle()
    if (!String(labelOf(third)).includes('1/2')) return bad('a genuinely rewritten list was not trusted')
    return ok('stale by content, trusted after rewrite')
  })
})

behavior('done flashes then clears', 2, () => {
  return withHold((pending) => {
    const props = propsFor({ running: true })
    const view = mount(props)
    view.settle()
    props.useSession = session({ running: false })
    const done = view.settle()
    if (labelOf(done) !== '完成') return bad(`done label is ${labelOf(done)}`)
    if (aria(done, 'aria-valuenow') !== 100) return bad('the flash must be exactly 100')
    if (pending.length !== 1) return bad('exactly one hold timer expected')
    pending[0]()
    if (view.settle() !== null) return bad('the flash did not clear after the hold')
    return ok('完成 for 3s, then null')
  })
})

behavior('done never leaks across Sessions', 2, () => {
  return withHold(() => {
    const props = propsFor({ running: true })
    const view = mount(props)
    view.settle()
    props.useSession = session({ running: false })
    view.settle()
    props.sessionId = 's2'
    if (view.settle() !== null) return bad('switching Sessions kept the previous completion flash')
    return ok('per-Session completion')
  })
})

behavior('reload resume honours the heartbeat', 1, () => {
  const store = storage()
  globalThis.sessionStorage = store
  try {
    const { saveTurn, readTurnRecord, readTurn } = pure()
    return withClock(9_000_000, (now, setNow) => {
      saveTurn('s1', 8_000_000, true)
      if (readTurnRecord('s1')?.startedAt !== 8_000_000) return bad('a fresh record did not resume')
      saveTurn('s3', 7_000_000, false)
      if (readTurnRecord('s3')?.exact !== false) return bad('the exact flag was not persisted')
      // A record from an earlier page load needs a heartbeat within 30s.
      store.setItem('dsh-task-progress.turn.v2', JSON.stringify({
        s2: { startedAt: 1_000_000, updatedAt: now() - 60_000, pageId: 'other', exact: true },
      }))
      if (readTurn('s2') !== 0) return bad('a stale cross-page record was trusted')
      return ok('fresh resumes, stale restarts')
    })
  } finally {
    delete globalThis.sessionStorage
  }
})

behavior('switching Sessions keeps the clock', 2, () => {
  return withClock(2_000_000, (now, setNow) => {
    const props = propsFor({ running: true })
    const view = mount(props)
    const first = percentOf(view.settle())
    setNow(now() + 240_000)
    view.fireTimers()
    const second = percentOf(view.settle())
    if (!(second > first)) return bad('time did not move the number')

    props.useSession = session({ running: false })
    props.sessionId = 's2'
    view.settle()
    props.sessionId = 's1'
    props.useSession = session({ running: true })
    view.fireTimers()
    const back = percentOf(view.settle())
    if (!(back >= second)) return bad(`coming back went backwards: ${second} -> ${back}`)
    return ok(`${first}% -> ${second}% -> ${back}%`)
  })
})

behavior('the learned average is not poisoned', 2, () => {
  return withClock(5_000_000, (now, setNow) => {
    const guessed = propsFor({ running: true })
    const viewA = mount(guessed)
    viewA.settle()
    setNow(now() + 2_000)
    guessed.useSession = session({ running: false })
    viewA.settle()
    if (viewA.module.__test.etas.size !== 0) return bad('a guessed start taught the average')
    if (viewA.module.__test.etaOf('fresh') < 900_000) return bad('the tool-timeout budget is below one full tool window')
    viewA.module.__test.learn('__slow__', 600_000)
    viewA.module.__test.learn('__slow__', 3_000_000)
    if (viewA.module.__test.etaOf('__slow__') !== 3_300_000) {
      return bad('the slow-turn high-water is not padded (one fast, one 50 minute turn)')
    }

    const live = propsFor({ running: false })
    const viewB = mount(live)
    viewB.settle()
    live.useSession = session({ running: true })
    viewB.settle()
    setNow(now() + 2_000)
    live.useSession = session({ running: false })
    viewB.settle()
    if (viewB.module.__test.etas.size !== 2) return bad('a live transition was not learned with its cross-session pace')
    if (!viewB.module.__test.etas.has('s1')) return bad('the Session average was not recorded')

    const failed = propsFor({ running: false })
    const viewC = mount(failed)
    viewC.settle()
    failed.useSession = session({ running: true })
    viewC.settle()
    setNow(now() + 2_000)
    failed.useSession = session({ running: false, lastAgentError: { message: 'boom' } })
    viewC.settle()
    if (viewC.module.__test.etas.size !== 0) return bad('an errored turn moved the average')

    let pending = null
    const blocked = propsFor({ running: false }, {
      useSessionStatus: (selector) => selector({ get: () => ({ pendingInteraction: pending }) }),
    })
    const viewD = mount(blocked)
    viewD.settle()
    blocked.useSession = session({ running: true })
    viewD.settle()
    setNow(now() + 2_000)
    pending = { kind: 'approval' }
    viewD.settle()
    setNow(now() + 30_000)
    viewD.fireTimers()
    blocked.useSession = session({ running: false })
    viewD.settle()
    if (viewD.module.__test.etas.size !== 0) return bad('a turn blocked on the person moved the average')
    return ok('guessed/errored/blocked ignored, live learned')
  })
})

/* ─────────────────────────── robustness ─────────────────────────── */

const robustness = dimension('robustness', 15)

robustness('hostile todo payloads', 4, () => {
  const { todoProgress } = pure()
  const cases = [
    [undefined, null],
    [[], null],
    [[null, 1, {}, { status: 'completed' }], 25],
    [[{ status: 'completed' }, { status: 'completed' }], 100],
    [[{ status: 'in_progress' }], 50],
  ]
  for (const [input, expected] of cases) {
    let actual
    try {
      actual = todoProgress(input)
    } catch (error) {
      return bad(`threw on ${JSON.stringify(input)}: ${error.message}`)
    }
    const percent = actual === null ? null : actual.percent
    if (percent !== expected) return bad(`${JSON.stringify(input)} -> ${percent}, expected ${expected}`)
  }
  return ok('garbage, empty, partial and full lists')
})

robustness('non-finite inputs', 4, () => {
  const { estimate, blend, clock, learn, etaOf } = pure()
  for (const value of [NaN, Infinity, -Infinity, undefined, -1]) {
    const percent = estimate(value, value)
    if (!(percent >= 1 && percent <= 99)) return bad(`estimate(${value}) = ${percent}`)
    if (clock(value) !== '0:00') return bad(`clock(${value}) = ${clock(value)}`)
  }
  const merged = blend(NaN, { percent: NaN, done: 0, total: 1 })
  if (!Number.isFinite(merged)) return bad('blend produced a non-finite number')
  if (estimate(90 * 60_000, 900_000) !== 99) return bad('a long turn does not approach 99')
  learn('s1', Number.NaN)
  if (!Number.isFinite(etaOf('s1'))) return bad('learn accepted NaN')
  return ok('NaN/Infinity/negative clamped')
})

robustness('a degraded host still renders', 2, () => {
  const view = mount({ useSession: session({ running: true }) })
  let node
  try {
    node = view.settle()
  } catch (error) {
    return bad(`threw without host props: ${error.message}`)
  }
  if (node === null) return bad('nothing rendered without host props')
  if (String(labelOf(node)).includes('progress.')) return bad('raw i18n keys leaked')
  return ok('no crash, readable copy')
})

robustness('double apply is idempotent', 2, () => {
  const { document, styles } = createDocument()
  const disposers = []
  let registrations = 0
  const ctx = {
    effect: (fn) => {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
    locale: { register: () => () => {} },
    slots: { inject: (name, fn) => fn(), register: () => { registrations += 1 } },
    sessions: { list: { getSnapshot: () => ({ byId: {} }), subscribe: () => () => {} } },
  }
  const react = { createElement: () => null, useEffect: () => {}, useRef: () => ({}), useState: () => [0, () => {}] }
  const module = bootstrap(document).entry.factory(() => react)
  module.apply(ctx)
  module.apply(ctx)
  if (styles.size !== 1) return bad(`double apply left ${styles.size} stylesheets`)
  if (registrations !== 2) return bad(`double apply registered ${registrations} slots`)
  for (const dispose of disposers.reverse()) dispose()
  if (styles.size !== 0) return bad('dispose did not remove the stylesheet')
  return ok('one sheet, one slot per apply, full dispose')
})

robustness('bounded memory and hostile storage', 3, () => {
  const store = storage()
  globalThis.sessionStorage = store
  try {
    const { saveTurn } = pure()
    for (let i = 0; i < 40; i += 1) saveTurn(`s${i}`, 1000 + i)
    const map = JSON.parse(store.data.get('dsh-task-progress.turn.v2'))
    if (Object.keys(map).length > 16) return bad(`turn map grew to ${Object.keys(map).length}`)
    store.setItem('dsh-task-progress.turn.v2', '{broken')
    let threw = false
    try {
      pure().readTurn('s1')
    } catch {
      threw = true
    }
    if (threw) return bad('corrupt JSON escaped as an exception')
  } finally {
    delete globalThis.sessionStorage
  }
  return ok('<=16 parked turns, corrupt JSON tolerated')
})

/* ─────────────────────────── performance ─────────────────────────── */

const performance = dimension('performance', 15)

performance('idle costs no timers', 3, () => {
  const view = mount(propsFor({ running: false }))
  view.settle()
  if (view.timers.size !== 0) return bad(`${view.timers.size} timers while idle`)
  return ok('zero timers while idle')
})

performance('tick cadence', 3, () => {
  const view = mount(propsFor({ running: true }))
  view.settle()
  const intervals = [...view.timers.values()].map((timer) => timer.ms).sort((a, b) => a - b)
  if (!intervals.includes(1000)) return bad(`no 1s repaint interval: ${intervals}`)
  if (!intervals.includes(30_000)) return bad(`no 30s heartbeat interval: ${intervals}`)
  if (intervals.length !== 2) return bad(`unexpected timers: ${intervals}`)
  return ok('1s repaint + 30s heartbeat')
})

performance('hidden tab does not repaint', 3, () => {
  const { document } = createDocument({ hidden: true })
  const view = mount(propsFor({ running: true }), document)
  view.settle()
  const ticks = [...view.timers.values()].filter((timer) => timer.ms < 30_000)
  if (ticks.length !== 0) return bad('a hidden tab still runs the 1s repaint timer')
  return ok('repaint paused while hidden')
})

performance('compositor-only animation', 2, () => {
  if (!/\.dsh-rp-fill\s*\{[^}]*transform: scaleX/s.test(CSS)) return bad('the fill does not use transform')
  if (!/\.dsh-rp-fill\s*\{[^}]*transform-origin/s.test(CSS)) return bad('the fill has no transform-origin')
  const transition = /\.dsh-rp-fill\s*\{[^}]*transition:([^;]+);/s.exec(CSS)
  if (transition === null) return bad('the fill has no transition')
  if (!/transform/.test(transition[1])) return bad('the transition does not animate transform')
  if (/(^|[^-])width\s*:/.test(transition[1])) return bad('the transition animates width')
  return ok('transform-only transitions')
})

performance('no redundant state updates', 2, () => {
  return withClock(7_000_000, () => {
    const view = mount(propsFor({ running: true }))
    view.settle()
    view.hooks.dirty = false
    view.fireTimers()
    if (view.hooks.dirty) return bad('a tick with an unchanged clock still called setState')
    return ok('same number -> same state object')
  })
})

performance('unmount releases everything', 2, () => {
  const { document, listeners } = createDocument()
  const view = mount(propsFor({ running: true }), document)
  view.settle()
  const listenersBefore = listeners.get('visibilitychange')?.size ?? 0
  view.unmount()
  for (const dispose of [...view.disposers].reverse()) dispose()
  if (view.timers.size !== 0) return bad(`${view.timers.size} intervals survived unmount`)
  if (listenersBefore === 0) return bad('no visibilitychange listener was registered')
  if ((listeners.get('visibilitychange')?.size ?? 0) !== 0) return bad('visibilitychange listener survived unmount')
  return ok('timers and listeners removed')
})

/* ─────────────────────────── a11y ─────────────────────────── */

const a11y = dimension('a11y', 10)

a11y('determinate semantics', 4, () => {
  const view = mount(propsFor({ running: true }))
  const node = view.settle()
  if (aria(node, 'role') !== 'progressbar') return bad('no progressbar role')
  if (aria(node, 'aria-label') !== '请求进度') return bad('progressbar has no accessible name')
  if (!(aria(node, 'aria-valuemin') === 0 && aria(node, 'aria-valuemax') === 100)) return bad('range is not 0..100')
  if (aria(node, 'aria-valuenow') === undefined) return bad('determinate bar omits aria-valuenow')
  if (aria(node, 'aria-valuetext') !== labelOf(node)) return bad('valuetext does not repeat the visible copy')
  return ok('role, name, range, valuenow, valuetext')
})

a11y('indeterminate semantics', 3, () => {
  const view = mount(propsFor({ running: true, awaitingFirstTurn: true }))
  const node = view.settle()
  if (aria(node, 'aria-valuenow') !== undefined) return bad('indeterminate bar has aria-valuenow')
  if (aria(node, 'aria-valuetext') !== '准备中') return bad('indeterminate copy is not exposed')
  return ok('no valuenow, spoken preparing state')
})

a11y('reduced motion and completion announcement', 3, () => {
  if (!/@media \(prefers-reduced-motion: reduce\)/.test(CSS)) return bad('no reduced-motion override')
  if (!/\.dsh-rp\.is-waiting \.dsh-rp-fill\s*\{\s*width: 60%/s.test(CSS)) return bad('the sweep is not replaced when motion is reduced')
  return withHold(() => {
    const props = propsFor({ running: true })
    const view = mount(props)
    view.settle()
    props.useSession = session({ running: false })
    const node = view.settle()
    if (aria(node, 'aria-live') !== 'polite') return bad('completion is not announced')
    return ok('motion preference + polite completion')
  })
})

/* ─────────────────────────── i18n ─────────────────────────── */

const i18n = dimension('i18n', 10)

i18n('key parity', 3, () => {
  const view = mount(propsFor({ running: false }))
  const dictionary = view.dictionaries[0]?.dict
  if (dictionary === undefined) return bad('no dictionary registered')
  const zh = Object.keys(dictionary.zh ?? {}).sort()
  const en = Object.keys(dictionary.en ?? {}).sort()
  if (zh.join('|') !== en.join('|')) return bad('zh and en dictionaries define different keys')
  for (const locale of ['zh', 'en']) {
    const meta = META[locale]?.meta
    if (typeof meta?.title !== 'string' || typeof meta?.description !== 'string') {
      return bad(`${locale}.json is missing meta.title/description`)
    }
  }
  return ok(`${zh.length} keys in both dictionaries`)
})

i18n('every used key is defined', 3, () => {
  const view = mount(propsFor({ running: false }))
  const dictionary = view.dictionaries[0]?.dict ?? {}
  const used = new Set([...SOURCE.matchAll(/tFn\('([^']+)'/g)].map((match) => match[1]))
  for (const key of used) {
    if (dictionary.zh?.[key] === undefined || dictionary.en?.[key] === undefined) {
      return bad(`${key} is used but missing from a dictionary`)
    }
  }
  return ok(`${used.size} keys used, all defined`)
})

i18n('no hardcoded copy', 2, () => {
  const view = mount(propsFor({ running: true }))
  const dictionary = view.dictionaries[0].dict
  const node = view.settle()
  const label = String(labelOf(node))
  const approx = dictionary.zh['progress.approx'].replace('{percent}', String(percentOf(node)))
  if (!label.includes(approx)) return bad(`running copy does not come from the dictionary: "${label}"`)
  return ok('visible copy comes from the dictionary')
})

i18n('fallback without t', 2, () => {
  const view = mount(propsFor({ running: true }))
  const node = view.settle()
  const label = String(labelOf(node))
  if (label.includes('progress.')) return bad('raw keys leaked without a t function')
  if (!/约 \d+%/.test(label)) return bad(`fallback copy is not readable: "${label}"`)
  return ok(label)
})

/* ─────────────────────────── style ─────────────────────────── */

const style = dimension('style', 5)

style('theme tokens only', 3, () => {
  if (/#[0-9a-f]{3,8}\b/i.test(CSS)) return bad('a hex colour is hardcoded')
  if (/\b(rgb|hsl)a?\(/.test(CSS)) return bad('a literal colour is hardcoded')
  const tokens = [...CSS.matchAll(/var\((--dsw-alias-[a-z0-9-]+)/g)].map((match) => match[1])
  if (new Set(tokens).size < 3) return bad('fewer than three theme tokens are used')
  return ok(`${new Set(tokens).size} theme tokens`)
})

style('geometry matches the built-in dock card', 2, () => {
  const width = /\.dsh-rp\s*\{[^}]*?width: calc\(([^;]+)\);/s.exec(CSS)
  if (width === null) return bad('no width formula')
  const dockInsets = (width[1].match(/--dsh-composer-dock-inset/g) ?? []).length
  // This host is 0.2.2-rc.5, whose Todo / Goal cards own "card cap minus four insets";
  // 0.2.2-rc.1 (the upstream author's host) used two.
  if (dockInsets !== 4) return bad(`width subtracts dock-inset ${dockInsets}x, rc.5's host card uses 4x`)
  const maxWidth = /\.dsh-rp\s*\{[^}]*?max-width: calc\(([^;]+)\);/s.exec(CSS)
  if (maxWidth === null) return bad('no max-width formula')
  const maxInsets = (maxWidth[1].match(/--dsh-composer-dock-inset/g) ?? []).length
  if (maxInsets !== 4) return bad(`max-width subtracts dock-inset ${maxInsets}x, rc.5's host card uses 4x`)
  // The dock lives in the composer seat's 36px fade band; the built-in cards are
  // opaque there, so this row must be too.
  if (!/\.dsh-rp\s*\{[^}]*?background:\s*var\(--dsw-specific-menu\)/s.test(CSS)) {
    return bad('row has no opaque surface for the composer fade band')
  }
  return ok('four-inset dock column and an opaque surface')
})

/* ─────────────────────────── docs ─────────────────────────── */

const docs = dimension('docs', 5)

docs('readme structure', 2, () => {
  for (const heading of ['## 它怎么估这个百分比', '## 性能', '## 装 / 卸', '## 自测与测评']) {
    if (!README.includes(heading)) return bad(`README misses ${heading}`)
  }
  if (!README.includes('docs/preview.svg')) return bad('README does not reference the preview')
  return ok('four sections + preview')
})

docs('docs match the code', 2, () => {
  const hold = Number(/(\d+) 秒后自动收起/.exec(README)?.[1])
  if (hold !== 3) return bad('README does not state the 3s hold')
  if (!/每秒一次/.test(README)) return bad('README does not state the 1s cadence')
  if (!/15 分钟/.test(README)) return bad('README does not state the 15 minute tool-timeout budget')
  if (!/99%/.test(README)) return bad('README does not state the 99% running cap')
  if (!/29 项/.test(README)) return bad('README does not state the current test count')
  if (!/出错/.test(README)) return bad('README does not state the failed-turn state')
  if (!/等待你确认/.test(README)) return bad('README does not state the blocked-on-you state')
  if (!/forced-colors/.test(README)) return bad('README does not state the forced-colors adaptation')
  return ok('3s hold, 1s tick, 15min budget, 99% cap, 29 tests, error/blocked/contrast')
})

docs('version consistency', 1, () => {
  if (!README.includes(PKG.version)) return bad(`README does not mention ${PKG.version}`)
  if (!read('docs/SCORE.md').includes(PKG.version)) return bad(`docs/SCORE.md does not mention ${PKG.version}`)
  return ok(PKG.version)
})

/* ─────────────────────────── integration ─────────────────────────── */

const integration = dimension('integration', 5)

integration('bundle identity', 2, () => {
  if (!SOURCE.includes(`id: '${PKG.name}'`)) return bad('module id and package name differ')
  const patch = read('cordis.patch.yml')
  const rows = (patch.match(/id:\s*\S+/g) ?? []).length
  if (rows !== 1) return bad(`the patch inserts ${rows} rows`)
  const version = /const VERSION = '([^']+)'/.exec(SOURCE)
  if (version === null) return bad('the client carries no live version marker')
  if (version[1] !== PKG.version) return bad(`client VERSION ${version[1]} != package ${PKG.version}`)
  return ok('one row, id equals package name, live version matches')
})

integration('portable manifest', 1, () => {
  const text = JSON.stringify(PKG)
  if (text.includes('/Users/') || text.includes('C:\\\\')) return bad('an absolute machine path is in package.json')
  return ok('no absolute paths')
})

integration('exports resolve', 1, () => {
  for (const [key, target] of Object.entries(PKG.exports ?? {})) {
    if (typeof target !== 'string' || target.includes('*')) continue
    if (!has(target)) return bad(`${key} -> ${target} is missing`)
  }
  return ok('all literal exports resolve')
})

integration('profile install target', 1, () => {
  const patch = read('cordis.patch.yml')
  if (!/insert:/.test(patch)) return bad('the patch has no insert block')
  if (!patch.includes(PKG.name)) return bad('the patch does not name the package')
  return ok('insert block names the bundle')
})

/* ─────────────────────────── run ─────────────────────────── */

let total = 0
let earned = 0
const rows = []
for (const box of dimensions) {
  let boxEarned = 0
  for (const check of box.checks) {
    total += check.weight
    let outcome
    try {
      outcome = check.run()
    } catch (error) {
      outcome = bad(`threw: ${String(error.message ?? error).split('\n')[0]}`)
    }
    if (outcome.ok) {
      boxEarned += check.weight
      earned += check.weight
    }
    rows.push({ dimension: box.name, id: check.id, weight: check.weight, ok: outcome.ok, detail: outcome.detail })
  }
  if (boxEarned > box.weight) throw new Error(`dimension ${box.name} over-earned`)
  box.earned = boxEarned
}
for (const box of dimensions) {
  const sum = box.checks.reduce((acc, check) => acc + check.weight, 0)
  if (sum !== box.weight) throw new Error(`dimension ${box.name} weighs ${sum}, expected ${box.weight}`)
}
const score = Math.round((earned / total) * 100)

const report = {
  name: PKG.name,
  version: PKG.version,
  score,
  earned,
  total,
  passed: rows.filter((row) => row.ok).length,
  checks: rows.length,
  dimensions: dimensions.map((box) => ({ name: box.name, earned: box.earned, weight: box.weight })),
  findings: rows.filter((row) => !row.ok),
}

if (json) {
  console.log(JSON.stringify(report, null, 2))
} else {
  console.log(`\n  ${PKG.name} · scorecard  ${score}/100  (${earned}/${total} points)\n`)
  for (const box of dimensions) {
    const mark = box.earned === box.weight ? '✔' : '✖'
    console.log(`  ${mark} ${box.name.padEnd(12)} ${String(box.earned).padStart(2)}/${String(box.weight).padEnd(2)}`)
    for (const row of rows) {
      if (row.dimension === box.name && !row.ok) console.log(`      ✖ ${row.id} (−${row.weight}) — ${row.detail}`)
    }
  }
  console.log(`\n  ${report.passed}/${report.checks} checks passed\n`)
}

if (record) {
  const target = join(ROOT, 'docs/SCORE.md')
  const body = readFileSync(target, 'utf8')
  if (!body.includes('## 运行记录')) {
    appendFileSync(target, '\n## 运行记录\n\n| 时间 · 版本 | 分数 | 失败项 | 检查 |\n| --- | --- | --- | --- |\n')
  }
  const date = new Date().toISOString().slice(0, 16).replace('T', ' ')
  const failed = report.findings.length === 0
    ? '—'
    : report.findings.map((row) => `${row.dimension}/${row.id}`).join('、')
  appendFileSync(
    target,
    `| ${date} · ${PKG.version} | **${score}/100** | ${failed} | ${report.passed}/${report.checks} checks |\n`,
  )
}

process.exitCode = score >= 85 ? 0 : 1
