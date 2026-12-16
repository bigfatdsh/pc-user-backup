/**
 * Host half of the task-progress bundle.
 *
 * All rendering and time prediction live in the Client module (`client.js`).
 * The Host half registers one small session projection, `taskProgressTurn`,
 * which folds the Host's authoritative `turn/start` / `turn/end` events into:
 *
 *   { running, turn, startedAt, endedCount, lastKind, lastEndedAt }
 *
 * `client.js` reads it to classify a finished turn as completed vs
 * error/aborted/blocked for learning, including turns that ran in the
 * background. The projection is summary-visible (`summary: true`) so the
 * sessions list can carry the tiny outcome state for background Sessions.
 * No message content, tool arguments or user text are stored.
 *
 * The projection schema is a zero-dependency validator implementing the
 * `parse(value)` runtime contract used by `ctx.sessionProjections.register`
 * (the same pattern as the first-party `dsh-session-cost` plugin, because
 * profile-installed plugins cannot reliably resolve `zod`).
 */

export const name = 'task-progress'
export const inject = ['sessionProjections']
export const PROJECTION_KEY = 'taskProgressTurn'
export const PROJECTION_STATE_VERSION = 1

const STATE_KEYS = ['running', 'turn', 'startedAt', 'endedCount', 'lastKind', 'lastEndedAt']

function invalid(path, expected, value) {
  const actual = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value
  return new TypeError(`task-progress schema: ${path} must be ${expected}, received ${actual}`)
}

function checkInt(value, path, nullable) {
  if (value === null) {
    if (nullable) return
    throw invalid(path, 'a non-negative safe integer', value)
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw invalid(path, nullable ? 'a non-negative safe integer or null' : 'a non-negative safe integer', value)
  }
}

function makeSchema(clone) {
  return {
    parse(value, path = '$') {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw invalid(path, 'an object', value)
      }
      for (const key of Object.keys(value)) {
        if (!STATE_KEYS.includes(key)) throw invalid(`${path}.${key}`, 'a declared field', key)
      }
      for (const key of STATE_KEYS) {
        if (!Object.prototype.hasOwnProperty.call(value, key)) {
          throw invalid(`${path}.${key}`, 'present', undefined)
        }
      }
      if (typeof value.running !== 'boolean') throw invalid(`${path}.running`, 'a boolean', value.running)
      checkInt(value.turn, `${path}.turn`, true)
      checkInt(value.startedAt, `${path}.startedAt`, true)
      if (typeof value.endedCount !== 'number' || !Number.isSafeInteger(value.endedCount) || value.endedCount < 0) {
        throw invalid(`${path}.endedCount`, 'a non-negative safe integer', value.endedCount)
      }
      if (value.lastKind !== null && typeof value.lastKind !== 'string') {
        throw invalid(`${path}.lastKind`, 'a string or null', value.lastKind)
      }
      checkInt(value.lastEndedAt, `${path}.lastEndedAt`, true)
      if (!clone) return value
      return {
        running: value.running,
        turn: value.turn,
        startedAt: value.startedAt,
        endedCount: value.endedCount,
        lastKind: value.lastKind,
        lastEndedAt: value.lastEndedAt,
      }
    },
  }
}

const stateSchema = makeSchema(true)
const viewSchema = makeSchema(false)

function safeTime(value) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : null
}

function safeTurn(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}

export function initialState() {
  return {
    running: false,
    turn: null,
    startedAt: null,
    endedCount: 0,
    lastKind: null,
    lastEndedAt: null,
  }
}

/** Pure fold of one session event into the turn-outcome state. */
export function foldTaskProgressTurn(state, event) {
  if (event === null || event === undefined || typeof event !== 'object') return state
  if (event.type === 'turn/start') {
    return {
      running: true,
      turn: safeTurn(event.data?.turn),
      startedAt: safeTime(event.time),
      endedCount: state.endedCount,
      lastKind: state.lastKind,
      lastEndedAt: state.lastEndedAt,
    }
  }
  if (event.type === 'turn/end') {
    const kind = event.data?.reason?.kind
    return {
      running: false,
      turn: safeTurn(event.data?.turn),
      startedAt: null,
      endedCount: state.endedCount + 1,
      lastKind: typeof kind === 'string' ? kind : null,
      lastEndedAt: safeTime(event.time),
    }
  }
  return state
}

/** Build the projection definition registered on `ctx.sessionProjections`. */
export function createTaskProgressProjection() {
  return {
    key: PROJECTION_KEY,
    stateVersion: PROJECTION_STATE_VERSION,
    stateSchema,
    init: () => initialState(),
    apply: (state, event) => foldTaskProgressTurn(state, event),
    wire: {
      viewSchema,
      view: (state) => state,
      summary: true,
    },
  }
}

/**
 * Register the `taskProgressTurn` projection.
 * @param ctx - Host Cordis context.
 */
export async function apply(ctx) {
  await ctx.sessionProjections.register(createTaskProgressProjection())
}
