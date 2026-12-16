import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  PROJECTION_KEY,
  PROJECTION_STATE_VERSION,
  apply,
  createTaskProgressProjection,
  foldTaskProgressTurn,
  initialState,
} from '../index.js'

test('host projection folds turn/start and turn/end reasons into outcome state', () => {
  let state = initialState()
  assert.deepEqual(state, {
    running: false,
    turn: null,
    startedAt: null,
    endedCount: 0,
    lastKind: null,
    lastEndedAt: null,
  })
  const start1 = foldTaskProgressTurn(state, { type: 'turn/start', time: 1000, data: { turn: 1 } })
  assert.equal(start1.running, true)
  assert.equal(start1.turn, 1)
  assert.equal(start1.startedAt, 1000)
  assert.equal(start1.endedCount, 0)
  const end1 = foldTaskProgressTurn(start1, {
    type: 'turn/end', time: 5000, data: { turn: 1, reason: { kind: 'completed' } },
  })
  assert.equal(end1.running, false)
  assert.equal(end1.startedAt, null)
  assert.equal(end1.endedCount, 1)
  assert.equal(end1.lastKind, 'completed')
  assert.equal(end1.lastEndedAt, 5000)

  const start2 = foldTaskProgressTurn(end1, { type: 'turn/start', time: 6000, data: { turn: 2 } })
  const end2 = foldTaskProgressTurn(start2, {
    type: 'turn/end', time: 7000, data: { turn: 2, reason: { kind: 'aborted', reason: { kind: 'user' } } },
  })
  assert.equal(end2.endedCount, 2)
  assert.equal(end2.lastKind, 'aborted')
  const end3 = foldTaskProgressTurn(
    foldTaskProgressTurn(end2, { type: 'turn/start', time: 8000, data: { turn: 3 } }),
    { type: 'turn/end', time: 9000, data: { turn: 3, reason: { kind: 'error', error: { message: 'x', code: 'UNKNOWN' } } } },
  )
  assert.equal(end3.endedCount, 3)
  assert.equal(end3.lastKind, 'error')

  const unrelated = { type: 'step/start', time: 9500, data: { turn: 4, step: 1 } }
  assert.equal(foldTaskProgressTurn(end3, unrelated), end3, 'unrelated events keep the state reference')
  assert.equal(foldTaskProgressTurn(end3, null), end3)
})

test('projection schema is strict, clone-safe for state and retained for the wire view', () => {
  const definition = createTaskProgressProjection()
  assert.equal(definition.key, PROJECTION_KEY)
  assert.equal(definition.stateVersion, PROJECTION_STATE_VERSION)
  assert.equal(definition.wire.summary, true)
  assert.deepEqual(definition.init(), initialState())

  const initial = initialState()
  const parsed = definition.stateSchema.parse(initial)
  assert.deepEqual(parsed, initial)
  assert.notEqual(parsed, initial, 'stateSchema must clone external cached state')
  assert.throws(() => definition.stateSchema.parse(null), /an object/)
  assert.throws(() => definition.stateSchema.parse({ ...initial, extra: 1 }), /declared field|must be/)
  assert.throws(() => definition.stateSchema.parse({ ...initial, endedCount: -1 }), /non-negative/)
  assert.throws(() => definition.stateSchema.parse({ ...initial, running: 'yes' }), /boolean/)
  assert.throws(() => definition.stateSchema.parse({ ...initial, lastKind: 7 }), /string or null/)

  const view = { ...initial, running: true, turn: 2 }
  assert.equal(definition.wire.viewSchema.parse(view), view, 'wire view retains its reference')
  assert.equal(definition.wire.view(view), view)
})

test('host apply registers the taskProgressTurn projection and awaits readiness', async () => {
  let registered
  const ctx = {
    sessionProjections: {
      register: async (definition) => { registered = definition },
    },
  }
  await apply(ctx)
  assert.equal(registered.key, PROJECTION_KEY)
  assert.equal(registered.stateVersion, PROJECTION_STATE_VERSION)
  assert.equal(registered.wire.summary, true)
  assert.equal(typeof registered.stateSchema.parse, 'function')
  assert.equal(registered.stateSchema.parse(registered.init()).endedCount, 0)
})
