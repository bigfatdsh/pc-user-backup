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
 * can assert on timers, listeners and styles.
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
      if (typeof slot?.cleanup === 'function') slot.cleanup()
    }
  }
}

/** A fake `document` for style injection and visibility changes. */
export function createDocument({ hidden = false } = {}) {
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
    head: {
      append(node) {
        styles.add(node)
      },
    },
    getElementById(id) {
      for (const node of styles) if (node.id === id) return node
      return null
    },
    createElement() {
      return {
        id: '',
        textContent: '',
        remove() {
          styles.delete(this)
        },
      }
    },
    addEventListener: (type, fn) => bucket(type).add(fn),
    removeEventListener: (type, fn) => bucket(type).delete(fn),
    dispatch(type, event) {
      for (const fn of [...bucket(type)]) fn(event)
    },
    setHidden(value) {
      document.hidden = value
    },
  }
  return { document, styles, listeners }
}

/** One fake browser window; records intervals and listeners instead of firing. */export function createWindow() {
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
    setInterval: (fn, ms) => {
      const id = ++nextId
      timers.set(id, { fn, ms })
      return id
    },
    clearInterval: (id) => {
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
export function bootstrap(doc) {
  const runtime = createWindow()
  new Function('window', 'document', SOURCE)(runtime.window, doc)
  assert.equal(runtime.entries.length, 1, 'client.js must register exactly one module')
  return { entry: runtime.entries[0], ...runtime }
}

/** Same as bootstrap, but returns only the module entry. */
export function loadModule(doc = undefined) {
  return bootstrap(doc).entry
}

/** Load the module with inert hooks and return its `__test` table. */
export function pure() {
  const stub = {
    createElement: () => null,
    useEffect: () => {},
    useRef: () => ({ current: undefined }),
    useState: () => [0, () => {}],
  }
  return loadModule().factory((name) => {
    assert.equal(name, 'react', 'the bundle may only require react')
    return stub
  }).__test
}

/**
 * Mount the registered slot component.
 *
 * @param props - Slot props; keep a reference and mutate it between settles to
 *   simulate a host that re-renders the same row with new session state.
 * @param doc - Optional `document` stub (visibility events, `hidden`).
 */
export function mount(props, doc) {
  const boot = bootstrap(doc)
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
  const sessions = {
    byId: {},
    listeners: new Set(),
    list: {
      getSnapshot: () => ({ byId: sessions.byId }),
      subscribe: (listener) => {
        sessions.listeners.add(listener)
        return () => sessions.listeners.delete(listener)
      },
    },
  }
  const ctx = {
    effect: (fn) => {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
    locale: { register: (ns, dict) => void dictionaries.push({ ns, dict }) },
    slots: {
      inject: (name, fn) => fn(),
      register: (options, component) => void registered.push({ options, component }),
    },
    sessions,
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
    hooks,
    window: boot.window,
    timers: boot.timers,
    cleared: boot.cleared,
    listeners: boot.listeners,
    settle(limit = 4) {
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
    /** Run every live interval callback once. */
    fireTimers() {
      for (const [, timer] of [...boot.timers]) timer.fn()
    },
    unmount() {
      hooks.unmount()
    },
  }
}

export const idle = { useSession: () => false, useProjection: () => undefined, sessionId: 's1' }
export const label = (key, params) => (params === undefined ? key : `${key}(${Object.values(params).join(',')})`)
export const session = (flags) => (selector) => selector(flags)
