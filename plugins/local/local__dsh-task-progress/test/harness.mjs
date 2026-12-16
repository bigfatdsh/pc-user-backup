/**
 * Shared test harness for the task-progress client module.
 *
 * The bundle is not imported: it is a browser module that registers itself on
 * `window.__ModuleLoader__`. We evaluate the real `client.js` inside
 * `new Function`, with a hand-rolled React hook runtime. That keeps the tests
 * offline and fast while still executing the production code — not a copy.
 *
 * `mount()` drives one component from the registered slot, including effects
 * and cleanup, and records every browser resource the bundle touches so tests
 * can assert on timers, listeners and styles. It also emulates the DSH
 * 0.3.0-rc.2 clients: the `sessions.list` snapshot (via `setSessions`) and the
 * `uiSession.pendingInteractions` observable (via `setPending`).
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

export const SOURCE = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

/** Minimal hook runtime: same call order and dependency rules as React. */
export class Hooks {
  constructor() {
    this.slots = []
    this.index = 0
    this.dirty = false
  }

  useState(initial) {
    const i = this.index++
    if (this.slots[i] === undefined) this.slots[i] = { value: initial }
    const slot = this.slots[i]
    return [
      slot.value,
      (next) => {
        const value = typeof next === 'function' ? next(slot.value) : next
        // React bails out when the updater returns the same state object.
        if (Object.is(value, slot.value)) return
        slot.value = value
        this.dirty = true
      },
    ]
  }

  useRef(initial) {
    const i = this.index++
    if (this.slots[i] === undefined) this.slots[i] = { current: initial }
    return this.slots[i]
  }

  useEffect(fn, deps) {
    const i = this.index++
    const previous = this.slots[i]
    const changed = previous === undefined
      || deps === undefined
      || previous.deps === undefined
      || deps.length !== previous.deps.length
      || deps.some((value, k) => !Object.is(value, previous.deps[k]))
    this.slots[i] = { deps, fn, cleanup: previous?.cleanup, run: changed }
  }

  commit() {
    for (const slot of this.slots) {
      if (slot === undefined || slot.run !== true) continue
      slot.run = false
      if (typeof slot.cleanup === 'function') slot.cleanup()
      slot.cleanup = slot.fn()
    }
  }

  unmount() {
    for (const slot of this.slots) {
      if (slot === undefined) continue
      if (typeof slot.cleanup === 'function') {
        const cleanup = slot.cleanup
        slot.cleanup = undefined
        cleanup()
      }
    }
  }
}

/** A fake `document` for style injection and visibility changes. */
export function createDocument({ hidden = false, lang = 'zh-CN' } = {}) {
  const styles = new Set()
  const listeners = new Map()
  const bucket = (type) => {
    let set = listeners.get(type)
    if (set === undefined) {
      set = new Set()
      listeners.set(type, set)
    }
    return set
  }
  const document = {
    hidden,
    styles,
    listeners,
    documentElement: { lang },
    head: {
      append(node) {
        styles.add(node)
      },
    },
    getElementById(id) {
      for (const node of styles) if (node.id === id) return node
      return null
    },
    createElement(tag) {
      const node = {
        tag,
        id: '',
        textContent: '',
        remove() {
          styles.delete(node)
        },
      }
      return node
    },
    addEventListener: (type, fn) => bucket(type).add(fn),
    removeEventListener: (type, fn) => bucket(type).delete(fn),
    dispatch(type, event) {
      for (const fn of [...bucket(type)]) fn(event)
    },
    setHidden(value, notify = true) {
      document.hidden = value
      if (notify) document.dispatch('visibilitychange', {})
    },
  }
  return document
}

/** In-memory `localStorage` fixture for deterministic history tests. */
export function createStorage(initial = undefined) {
  const data = new Map()
  if (initial !== undefined) {
    if (initial instanceof Map) for (const [key, value] of initial) data.set(String(key), String(value))
    else if (typeof initial === 'object' && initial !== null) {
      for (const [key, value] of Object.entries(initial)) data.set(String(key), String(value))
    }
  }
  return {
    data,
    getItem: (key) => (data.has(String(key)) ? data.get(String(key)) : null),
    setItem: (key, value) => { data.set(String(key), String(value)) },
    removeItem: (key) => { data.delete(String(key)) },
    clear: () => { data.clear() },
  }
}

/** One fake browser window; records intervals/timeouts/listeners and storage. */
export function createWindow(options = {}) {
  const entries = []
  const timers = new Map()
  const cleared = []
  const listeners = new Map()
  let nextId = 0
  const bucket = (type) => {
    let set = listeners.get(type)
    if (set === undefined) {
      set = new Set()
      listeners.set(type, set)
    }
    return set
  }
  const window = {
    __ModuleLoader__: { load: (entry) => entries.push(entry) },
    localStorage: options.storage ?? createStorage(),
    // Default to wall time so tests that only fake Date.now stay aligned; a
    // test can replace `performance.now` to simulate clock skew or sleep.
    performance: { now: () => Date.now() },
    setInterval: (fn, ms) => {
      const id = ++nextId
      timers.set(id, { kind: 'interval', fn, ms })
      return id
    },
    clearInterval: (id) => {
      timers.delete(id)
      cleared.push(id)
    },
    setTimeout: (fn, ms) => {
      const id = ++nextId
      timers.set(id, { kind: 'timeout', fn, ms })
      return id
    },
    clearTimeout: (id) => {
      timers.delete(id)
      cleared.push(id)
    },
    addEventListener: (type, fn) => bucket(type).add(fn),
    removeEventListener: (type, fn) => bucket(type).delete(fn),
  }
  return {
    window,
    entries,
    timers,
    cleared,
    listeners,
    dispatch(type, event) {
      for (const fn of [...bucket(type)]) fn(event)
    },
    listenerCount(type) {
      return bucket(type).size
    },
  }
}

/** Evaluate client.js once and return its module entry plus its window. */
export function bootstrap(doc, options = {}) {
  const runtime = createWindow(options)
  new Function('window', 'document', SOURCE)(runtime.window, doc)
  assert.equal(runtime.entries.length, 1, 'client.js must register exactly one module')
  return { entry: runtime.entries[0], ...runtime }
}

/** Same as bootstrap, but returns only the module entry. */
export function loadModule(doc = undefined, options = {}) {
  return bootstrap(doc, options).entry
}

/** Load the module with inert hooks and return its `__test` table. */
export function pure(doc = createDocument()) {
  const stub = {
    createElement: () => null,
    useEffect: () => {},
    useRef: () => ({ current: undefined }),
    useState: () => [0, () => {}],
  }
  return loadModule(doc).factory((name) => {
    assert.equal(name, 'react', 'the bundle may only require react')
    return stub
  }).__test
}

/**
 * Mount the registered slot component.
 *
 * @param props - Slot props; keep a reference and mutate it between settles to
 *   simulate a host that re-renders the same row with new session state.
 * @param doc - Optional `document` stub (visibility events, `hidden`, lang).
 * @param options - `{ sessionsById, projectionsBySession, pending, hasUiSession, locale }`
 *   host fixtures. `locale` is the active DSH locale id (or null for no host preference).
 */
export function mount(props, doc = createDocument(), options = {}) {
  const boot = bootstrap(doc, { storage: options.storage })
  const hooks = new Hooks()
  const React = {
    createElement: (type, elementProps, ...children) => ({ type, props: { ...elementProps, children } }),
    useState: (initial) => hooks.useState(initial),
    useRef: (initial) => hooks.useRef(initial),
    useEffect: (fn, deps) => hooks.useEffect(fn, deps),
  }
  const module = boot.entry.factory((name) => {
    assert.equal(name, 'react', 'the bundle may only require react')
    return React
  })

  const registered = []
  const dictionaries = []
  const disposers = []
  let sessionsById = options.sessionsById ?? {}
  let projectionsBySession = options.projectionsBySession ?? {}
  const sessionsListeners = new Set()
  const sessions = {
    get byId() {
      return sessionsById
    },
    list: {
      getSnapshot: () => ({ byId: sessionsById, projectionsBySession }),
      subscribe: (listener) => {
        sessionsListeners.add(listener)
        return () => sessionsListeners.delete(listener)
      },
    },
  }

  let pendingMap = new Map(options.pending ?? [])
  const pendingListeners = new Set()
  const uiSession = options.hasUiSession === false
    ? undefined
    : {
      pendingInteractions: {
        getSnapshot: () => pendingMap,
        subscribe: (listener) => {
          pendingListeners.add(listener)
          return () => pendingListeners.delete(listener)
        },
      },
    }

  let activeLocale = typeof options.locale === 'string' ? options.locale : null
  const localeListeners = new Set()
  const locale = {
    register: (ns, dict) => {
      dictionaries.push({ ns, dict })
      return () => {}
    },
    getSnapshot: () => ({ active: activeLocale, revision: 0 }),
    subscribe: (listener) => {
      localeListeners.add(listener)
      return () => localeListeners.delete(listener)
    },
    resolveText: (text) => {
      if (typeof text === 'string') return text
      if (text === null || typeof text !== 'object') return ''
      if (activeLocale !== null) {
        const active = String(activeLocale).toLowerCase()
        const primary = active.split(/[-_]/)[0]
        const match = Object.keys(text).find((key) => {
          const lower = key.toLowerCase()
          return lower === active || lower.split(/[-_]/)[0] === primary
        })
        if (match !== undefined && typeof text[match] === 'string') return text[match]
      }
      return typeof text.en === 'string' ? text.en : ''
    },
  }

  const ctx = {
    effect: (fn) => {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
    locale,
    slots: {
      inject: (name, fn) => fn(),
      register: (entryOptions, component) => void registered.push({ options: entryOptions, component }),
    },
    sessions,
    ...(uiSession === undefined ? {} : { uiSession }),
  }
  module.apply(ctx)

  return {
    module,
    options: registered[0]?.options,
    component: registered[0]?.component,
    dictionaries,
    disposers,
    props,
    sessions,
    uiSession,
    pendingMap: () => pendingMap,
    hooks,
    window: boot.window,
    storage: boot.window.localStorage,
    document: doc,
    styles: doc?.styles,
    timers: boot.timers,
    cleared: boot.cleared,
    listeners: boot.listeners,
    settle(limit = 12) {
      hooks.dirty = false
      let node
      for (let n = 0; n < limit; n += 1) {
        hooks.index = 0
        node = registered[0].component(this.props)
        hooks.commit()
        if (!hooks.dirty) break
      }
      return node
    },
    /** Replace the global sessions snapshot and notify subscribers. */
    setSessions(nextById) {
      sessionsById = nextById ?? {}
      for (const listener of [...sessionsListeners]) listener()
    },
    /** Replace the full projections snapshot and notify subscribers. */
    setProjections(nextProjections) {
      projectionsBySession = nextProjections ?? {}
      for (const listener of [...sessionsListeners]) listener()
    },
    /** Switch the active DSH locale and notify locale subscribers. */
    setLocale(next) {
      activeLocale = typeof next === 'string' ? next : null
      for (const listener of [...localeListeners]) listener()
    },
    /** Replace the global pending-interaction map and notify subscribers. */
    setPending(input) {
      if (input instanceof Map) pendingMap = new Map(input)
      else if (Array.isArray(input)) pendingMap = new Map(input)
      else pendingMap = new Map(Object.entries(input ?? {}))
      for (const listener of [...pendingListeners]) listener()
    },
    /** Run every live interval callback once. */
    fireIntervals() {
      for (const [, timer] of [...boot.timers]) {
        if (timer.kind === 'interval') timer.fn()
      }
    },
    /** Run every live timeout callback once (deleting each before calling). */
    fireTimeouts() {
      for (const [id, timer] of [...boot.timers]) {
        if (timer.kind !== 'timeout') continue
        boot.timers.delete(id)
        timer.fn()
      }
    },
    intervals() {
      return [...boot.timers.values()].filter((timer) => timer.kind === 'interval')
    },
    timeouts() {
      return [...boot.timers.values()].filter((timer) => timer.kind === 'timeout')
    },
    sessionsListenerCount() {
      return sessionsListeners.size
    },
    pendingListenerCount() {
      return pendingListeners.size
    },
    localeListenerCount() {
      return localeListeners.size
    },
    unmount() {
      hooks.unmount()
    },
    dispose() {
      hooks.unmount()
      for (const dispose of disposers.splice(0)) dispose()
    },
  }
}

export const idle = { useSession: () => false, useProjection: () => undefined, sessionId: 's1' }
export const label = (key, params) => (params === undefined ? key : `${key}(${Object.values(params).join(',')})`)
export const session = (flags) => (selector) => selector(flags)
