import assert from 'node:assert/strict'
import { test } from 'node:test'

test('client half registers the composer-dock status row and renders all states', async () => {
  let loaded
  globalThis.window = {
    __ModuleLoader__: {
      load(entry) {
        loaded = entry
      },
    },
  }
  try {
    await import(new URL('../client.js', import.meta.url).href + '?client-test=' + Date.now())
  } finally {
    delete globalThis.window
  }
  assert.ok(loaded)
  assert.equal(loaded.id, 'dsh-verify-gate')

  const dictionaries = []
  const registrations = []
  const ctx = {
    effect(fn) {
      return fn()
    },
    locale: {
      register(namespace, dicts) {
        dictionaries.push({ namespace, dicts })
        return () => {}
      },
    },
    slots: {
      inject(slot, callback) {
        assert.equal(slot, 'conversation.composer.dock')
        return callback()
      },
      register(options, component) {
        registrations.push({ options, component })
        return () => {}
      },
    },
  }
  let open = false
  const React = {
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children: children.flat(Infinity) }
    },
    useState(initial) {
      return [open, (next) => { open = typeof next === 'function' ? next(open) : next }]
    },
  }
  const plugin = loaded.factory((name) => {
    assert.equal(name, 'react')
    return React
  })
  assert.deepEqual(plugin.inject, ['slots', 'locale'])
  plugin.apply(ctx)
  assert.equal(dictionaries.length, 1)
  assert.equal(dictionaries[0].namespace, 'verify-gate')
  assert.deepEqual(
    Object.keys(dictionaries[0].dicts.zh).sort(),
    Object.keys(dictionaries[0].dicts.en).sort(),
  )
  assert.equal(registrations.length, 1)
  const { options, component } = registrations[0]
  assert.equal(options.name, 'conversation.composer.dock')
  assert.equal(options.id, 'verify-gate-status')
  assert.equal(options.locale, 'verify-gate')

  const { zh } = dictionaries[0].dicts
  const t = (key, vars) => {
    let text = zh[key] ?? key
    if (vars) {
      for (const [name, value] of Object.entries(vars)) {
        text = text.split(`{${name}}`).join(String(value))
      }
    }
    return text
  }
  const text = (node) => {
    if (node === null || node === undefined || typeof node === 'boolean') return ''
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(text).join(' ')
    return text(node.children)
  }

  const value = {
    status: 'failed',
    source: 'gate',
    attempt: 2,
    passed: 1,
    failed: ['unit', 'lint'],
    skipped: ['e2e'],
    total: 4,
    at: Date.now(),
    turn: 1,
  }
  const collapsed = text(component({
    t,
    useProjection: (key) => {
      assert.equal(key, 'verifyGate')
      return value
    },
  }))
  assert.match(collapsed, /验收失败/)
  assert.match(collapsed, /1 通过 · 2 失败 · 1 跳过/)
  assert.match(collapsed, /自动验收/)
  assert.match(collapsed, /第 2 次/)
  assert.doesNotMatch(collapsed, /失败检查/)

  open = true
  const expanded = text(component({ t, useProjection: () => value }))
  assert.match(expanded, /失败检查/)
  assert.match(expanded, /unit, lint/)
  assert.match(expanded, /跳过检查/)
  assert.match(expanded, /e2e/)

  open = false
  const passed = text(component({
    t,
    useProjection: () => ({ ...value, status: 'passed', failed: [], skipped: [], passed: 4 }),
  }))
  assert.match(passed, /验收通过/)
  assert.match(passed, /4 通过/)

  const notRun = text(component({
    t,
    useProjection: () => ({ ...value, status: 'not-run', source: 'manual', attempt: null, passed: 0, failed: [], skipped: ['unit'], total: 1 }),
  }))
  assert.match(notRun, /验收未运行/)
  assert.match(notRun, /手动 \/verify/)

  assert.equal(component({ t, useProjection: () => null }), null)
})
