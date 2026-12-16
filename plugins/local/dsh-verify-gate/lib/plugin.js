/**
 * Host installation: change tracking, the turn-stopping gate, prompt guidance,
 * and the `/verify` human command.
 *
 * @module dsh-verify-gate/plugin
 */

import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { shellCallMayModify } from './classify.js'
import { GUIDANCE_ORDER, GUIDANCE_SECTION, GUIDANCE_TEXT } from './guidance.js'
import { resolveCheckPlan } from './project.js'
import { buildGateNotice, buildVerifyReport, runChecks, summarizeNotice } from './shell.js'

const MAX_SUMMARY = 120
const RESULT_EVENT = 'verify-gate/result'
const PROJECTION_KEY = 'verifyGate'

/**
 * @param {any} ctx
 * @param {string} name
 */
function getService(ctx, name) {
  try {
    if (typeof ctx.get === 'function') return ctx.get(name)
    return ctx[name]
  } catch {
    return undefined
  }
}

/** @param {any} ctx */
function resolveLogger(ctx) {
  try {
    if (typeof ctx.logger === 'function') return ctx.logger('verify-gate')
    return ctx.logger
  } catch {
    return undefined
  }
}

/** @param {string} file */
function toPosixPath(file) {
  return file.replaceAll('\\', '/')
}

/**
 * Whether one path matches any of a check's `files` globs.
 * Unknown glob support is treated as a match so a check never gets skipped by accident.
 *
 * @param {string} file
 * @param {string[]} patterns
 */
export function matchesFilePatterns(file, patterns) {
  if (typeof path.posix.matchesGlob !== 'function') return true
  const normalizedFile = toPosixPath(file)
  for (const pattern of patterns) {
    try {
      if (path.posix.matchesGlob(normalizedFile, toPosixPath(pattern))) return true
    } catch {
      return true
    }
  }
  return false
}

/** @param {string | undefined} file @param {string | undefined} cwd */
function relativeFilterPath(file, cwd) {
  if (typeof file !== 'string' || file === '') return undefined
  if (path.isAbsolute(file) && typeof cwd === 'string' && cwd !== '') {
    const relative = path.relative(cwd, file)
    if (relative === '') return undefined
    return toPosixPath(relative)
  }
  return toPosixPath(file)
}

/** @param {string | undefined} a @param {string | undefined} b */
function sameWorkdir(a, b) {
  try {
    return typeof a === 'string' && typeof b === 'string' && path.resolve(a) === path.resolve(b)
  } catch {
    return false
  }
}

/**
 * Build the user-role context message that steers the model.
 *
 * @param {string} summary
 * @param {string} text
 */
export function createNotice(summary, text) {
  const bounded = summary.length > MAX_SUMMARY ? `${summary.slice(0, MAX_SUMMARY - 1)}…` : summary
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'verify-gate', form: 'notice', summary: bounded },
  }
}

/**
 * Install the plugin on a validated configuration.
 *
 * @param {any} ctx - Cordis plugin context.
 * @param {Record<string, any>} config - validated config.
 */
export function install(ctx, config) {
  if (!config || config.enabled !== true) return
  const logger = resolveLogger(ctx)
  const warn = (/** @type {string} */ message) => { try { logger?.warn?.(message) } catch {} }
  const debug = (/** @type {string} */ message) => { try { logger?.debug?.(message) } catch {} }

  /** Per-session gate state. */
  const states = new WeakMap()
  /** ToolExecution object -> owning Session, filled at tools/pre-execute. */
  const execSessions = new WeakMap()

  /** @param {any} session */
  const stateOf = (session) => {
    let state = states.get(session)
    if (state === undefined) {
      state = {
        turn: undefined,
        attempts: 0,
        exhausted: false,
        running: false,
        epoch: 0,
        checkedEpoch: 0,
        changedPaths: new Set(),
        changedUnknown: false,
        workspace: undefined,
        lastBashSuccesses: [],
        lastVerification: undefined,
      }
      states.set(session, state)
    }
    return state
  }

  /** @param {any} target @param {any} session */
  const targetPathOf = (target, session) => {
    try {
      const fsService = getService(ctx, 'fs')
      const processed = fsService?.processPath?.(target)
      if (typeof processed === 'string' && processed !== '') return processed
    } catch {}
    const display = target?.displayPath
    if (typeof display !== 'string' || display === '') return undefined
    if (path.isAbsolute(display)) return display
    const cwd = sessionCwd(session)
    return typeof cwd === 'string' && cwd !== '' ? path.resolve(cwd, display) : display
  }

  /** @param {any} state @param {any} session @param {any} target */
  const recordIntentPath = (state, session, target) => {
    const absolute = targetPathOf(target, session)
    const relative = absolute === undefined ? undefined : relativeFilterPath(absolute, sessionCwd(session))
    if (relative === undefined) state.changedUnknown = true
    else state.changedPaths.add(relative)
  }

  /** @param {any} state @param {any} session @param {any} exec @param {any} result */
  const recordBashSuccess = (state, session, exec, result) => {
    try {
      if (!result || result.isError !== false) return
      const value = result.value
      if (!value || value.kind !== 'foreground' || value.exitCode !== 0) return
      const args = exec.arguments
      const command = args && typeof args === 'object' && typeof args.command === 'string'
        ? args.command.trim()
        : ''
      if (command === '') return
      let workdir = typeof value.cwd === 'string' && value.cwd !== '' ? value.cwd : undefined
      if (workdir === undefined) {
        const cwd = sessionCwd(session)
        const raw = args?.workdir
        if (typeof raw === 'string' && raw !== '') {
          if (path.isAbsolute(raw)) workdir = raw
          else if (typeof cwd === 'string' && cwd !== '') workdir = path.resolve(cwd, raw)
        } else if (typeof cwd === 'string' && cwd !== '') {
          workdir = cwd
        }
      }
      if (workdir === undefined) return
      state.lastBashSuccesses.push({ command, workdir, epoch: state.epoch })
      if (state.lastBashSuccesses.length > 8) state.lastBashSuccesses.shift()
    } catch {}
  }

  /** @param {any} actor */
  const sessionOfActor = (actor) => {
    try {
      if (actor !== null && (typeof actor === 'object' || typeof actor === 'function')) {
        const known = execSessions.get(actor)
        if (known !== undefined) return known
        return actor.agent?.session
      }
    } catch {}
    return undefined
  }

  /** @param {any} session */
  const sessionCwd = (session) => {
    const workingDirectory = getService(ctx, 'workingDirectory')
    try {
      if (workingDirectory && typeof workingDirectory.get === 'function') {
        const dir = workingDirectory.get(session)
        if (typeof dir === 'string' && dir !== '') return dir
      }
    } catch {}
    const cwd = session?.header?.cwd
    return typeof cwd === 'string' && cwd !== '' ? cwd : undefined
  }

  /** @param {any} agent @param {string} summary @param {string} text */
  const steerNotice = (agent, summary, text) => {
    if (typeof agent?.steer !== 'function') return false
    try {
      agent.steer(createNotice(summary, text))
      return true
    } catch (error) {
      warn(`agent.steer failed: ${error?.message ?? error}`)
      return false
    }
  }

  /** @param {any} state @param {any} session @param {Array<any>} results @param {{source: string, attempt?: number}} meta */
  const recordLastResult = (state, session, results, meta) => {
    const failed = results.filter(result => !result.ok && !result.unavailable)
    const skipped = results.filter(result => result.unavailable)
    const passed = results.filter(result => result.ok && !result.unavailable)
    state.lastVerification = {
      at: Date.now(),
      source: meta.source,
      ...(meta.attempt === undefined ? {} : { attempt: meta.attempt }),
      status: failed.length > 0 ? 'failed' : (passed.length === 0 && skipped.length > 0 ? 'not-run' : 'passed'),
      passed: passed.length,
      failed: failed.map(result => result.check.name),
      skipped: skipped.map(result => result.check.name),
      total: results.length,
    }
    try {
      if (session && typeof session.append === 'function') {
        session.append(RESULT_EVENT, {
          status: state.lastVerification.status,
          source: meta.source,
          attempt: meta.attempt === undefined ? null : meta.attempt,
          passed: state.lastVerification.passed,
          failed: state.lastVerification.failed,
          skipped: state.lastVerification.skipped,
          total: state.lastVerification.total,
          at: state.lastVerification.at,
          turn: typeof state.turn === 'number' ? state.turn : null,
        })
      }
    } catch (error) {
      debug(`verification result event was not persisted: ${error?.message ?? error}`)
    }
  }

  // ------------------------------------------------------------------
  // Session projection for the Client status row
  // ------------------------------------------------------------------

  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['sessionProjections'], (scope) => {
        scope.effect(() => {
          let closed = false
          let handle
          try {
            const registry = getService(scope, 'sessionProjections')
            if (!registry || typeof registry.register !== 'function') {
              warn('verification projection unavailable: sessionProjections.register is missing')
              return undefined
            }
            const registration = registry.register({
              key: PROJECTION_KEY,
              stateVersion: 1,
              stateSchema: { parse: value => value },
              init: () => null,
              apply: (state, event) => {
                if (event.type === 'turn/start') return null
                if (event.type === RESULT_EVENT) return event.data
                return state
              },
              wire: {
                viewSchema: { parse: value => value },
                view: state => state,
                summary: false,
              },
            })
            Promise.resolve(registration).then(
              ready => {
                handle = ready
                if (closed) void ready.dispose?.()
              },
              error => {
                if (!closed) warn(`verification projection unavailable: ${error?.message ?? error}`)
              },
            )
          } catch (error) {
            warn(`verification projection unavailable: ${error?.message ?? error}`)
          }
          return () => {
            closed = true
            if (handle && typeof handle.dispose === 'function') return handle.dispose()
          }
        }, 'verify-gate: verification result projection')
      })
    } catch (error) {
      warn(`verification projection unavailable: ${error?.message ?? error}`)
    }
  }

  // ------------------------------------------------------------------
  // Change tracking
  // ------------------------------------------------------------------

  ctx.on('tools/pre-execute', async (exec, next) => {
    try {
      const session = exec?.agent?.session
      if (exec !== null && typeof exec === 'object' && session !== undefined) execSessions.set(exec, session)
    } catch {}
    return next()
  }, { prepend: true })

  ctx.on('tools/post-execute', async (exec, result, next) => {
    try {
      if (exec !== null && typeof exec === 'object' && typeof exec.name === 'string'
        && shellCallMayModify(exec.name, exec.arguments)) {
        const session = exec.agent?.session
        if (session !== null && typeof session === 'object') {
          const state = stateOf(session)
          state.epoch += 1
          state.changedUnknown = true
          if (exec.name === 'bash') recordBashSuccess(state, session, exec, result)
        }
      }
    } catch {}
    return next()
  }, { prepend: true })

  const onIntent = async (target, actor, next) => {
    const intent = await next()
    try {
      const session = sessionOfActor(actor)
      if (session !== null && typeof session === 'object') {
        const state = stateOf(session)
        state.epoch += 1
        recordIntentPath(state, session, target)
      }
    } catch {}
    return intent
  }
  ctx.on('fs/write-intent', onIntent, { prepend: true })
  ctx.on('fs/edit-intent', onIntent, { prepend: true })
  ctx.on('fs/delete-intent', onIntent, { prepend: true })

  ctx.on('session/event', (session, event) => {
    try {
      if (session === null || typeof session !== 'object' || !event) return
      const state = stateOf(session)
      if (event.type === 'turn/start') {
        state.turn = event.data?.turn
        state.attempts = 0
        state.exhausted = false
        state.changedPaths = new Set()
        state.changedUnknown = false
        state.lastBashSuccesses = []
      } else if (event.type === 'workspace/changes') {
        state.workspace = { seq: event.seq, turn: event.data?.turn, consumed: false }
      }
    } catch {}
  })

  // ------------------------------------------------------------------
  // Automatic gate
  // ------------------------------------------------------------------

  /** @param {{agent: any, turn: number, signal?: AbortSignal}} payload */
  const verifyTurn = async ({ agent, turn, signal }) => {
    if (!agent || typeof agent !== 'object') return
    const session = agent.session
    if (!session || typeof session !== 'object') return
    if (signal?.aborted) return
    if (!config.subagents && Number(session.header?.delegationDepth ?? 0) > 0) return

    const state = stateOf(session)
    if (state.turn !== turn) {
      const hadTurn = state.turn !== undefined
      state.turn = turn
      state.attempts = 0
      state.exhausted = false
      if (hadTurn) {
        state.changedPaths = new Set()
        state.changedUnknown = false
        state.lastBashSuccesses = []
      }
    }
    if (state.running) return
    let workspaceSummary
    let workspaceDirty = false
    if (state.workspace && state.workspace.turn === turn && state.workspace.consumed !== true) {
      const workspaceChanges = getService(ctx, 'workspaceChanges')
      try {
        workspaceSummary = workspaceChanges?.summary?.(session.id, state.workspace.seq)
      } catch {}
      workspaceDirty = workspaceSummary === undefined || workspaceSummary.total > 0
      state.workspace.consumed = true
    }
    const epochDirty = state.epoch > state.checkedEpoch
    if (!workspaceDirty && !epochDirty) return
    if (state.exhausted) {
      state.checkedEpoch = state.epoch
      return
    }
    const cwd = sessionCwd(session)
    if (cwd === undefined) {
      state.checkedEpoch = state.epoch
      return
    }
    const plan = resolveCheckPlan(config, cwd, warn)
    if (plan.checks.length === 0) {
      state.checkedEpoch = state.epoch
      return
    }
    const changedPaths = new Set(state.changedPaths)
    let pathsUnknown = state.changedUnknown
    if (workspaceSummary) {
      const files = Array.isArray(workspaceSummary.files) ? workspaceSummary.files : []
      for (const file of files) {
        const relative = relativeFilterPath(file?.path ?? file?.display, cwd)
        if (relative === undefined) pathsUnknown = true
        else changedPaths.add(relative)
      }
      pathsUnknown = Number(workspaceSummary.total ?? 0) > files.length
    }
    const relevant = plan.checks.filter(check => {
      const patterns = Array.isArray(check.files) ? check.files : []
      if (patterns.length === 0) return true
      if (pathsUnknown || changedPaths.size === 0) return true
      for (const file of changedPaths) {
        if (matchesFilePatterns(file, patterns)) return true
      }
      return false
    })
    if (relevant.length === 0) {
      debug(`no checks matched changed files for turn ${turn}`)
      state.checkedEpoch = state.epoch
      return
    }
    const pending = relevant.filter(check => !state.lastBashSuccesses.some(entry =>
      entry.epoch === state.epoch
      && entry.command === check.command.trim()
      && sameWorkdir(entry.workdir, check.workdir)))
    if (pending.length === 0) {
      debug(`all relevant checks were already run successfully in this turn (${relevant.length})`)
      state.checkedEpoch = state.epoch
      return
    }
    const shell = getService(ctx, 'shell')
    if (!shell || typeof shell.resolve !== 'function' || typeof shell.execute !== 'function') {
      warn('shell service is unavailable; skipping verification')
      state.checkedEpoch = state.epoch
      return
    }
    state.running = true
    try {
      const results = await runChecks(pending, {
        shell,
        signal,
        timeoutMs: plan.timeoutMs,
        log: debug,
      })
      if (signal?.aborted) return
      state.attempts += 1
      state.checkedEpoch = state.epoch
      recordLastResult(state, session, results, { source: 'gate', attempt: state.attempts })
      const failed = results.filter(result => !result.ok && !result.unavailable)
      if (failed.length === 0) {
        const ran = results.filter(result => !result.unavailable).length
        debug(ran === 0
          ? `all checks were skipped for turn ${turn}`
          : `verification passed for turn ${turn} (${ran}/${results.length} checks)`)
        return
      }
      const final = state.attempts >= plan.maxAttempts
      const notice = buildGateNotice(results, {
        attempt: state.attempts,
        maxAttempts: plan.maxAttempts,
        final,
        maxOutputChars: plan.maxOutputChars,
        source: plan.source,
        slashCommand: config.slashCommand,
      })
      const summary = summarizeNotice(results, state.attempts, plan.maxAttempts, final)
      if (!steerNotice(agent, summary, notice)) {
        warn('verification failure was not delivered because agent.steer is unavailable')
        return
      }
      if (final) state.exhausted = true
      debug(`steered turn ${turn} (attempt ${state.attempts}/${plan.maxAttempts}): ${failed.map(r => r.check.name).join(', ')}`)
    } finally {
      state.running = false
    }
  }

  ctx.on('agent/turn-stopping', async (payload) => {
    try {
      await verifyTurn(payload ?? {})
    } catch (error) {
      warn(`turn-stopping handler failed: ${error?.stack ?? error}`)
    }
  })

  // ------------------------------------------------------------------
  // Human `/verify` command
  // ------------------------------------------------------------------

  /** @param {any} invocation */
  const runVerify = async (invocation) => {
    const agent = invocation?.agent
    const session = agent?.session
    if (!session || typeof session !== 'object') return { kind: 'error', text: 'verify-gate: no live session.' }
    const rawInput = typeof invocation?.rawInput === 'string' ? invocation.rawInput.trim().toLowerCase() : ''
    if (rawInput === 'status') {
      const last = stateOf(session).lastVerification
      if (last === undefined) return { kind: 'success', text: 'No verification has run for this session yet.' }
      const lines = [
        `Last verification: ${last.status} (${last.passed} passed, ${last.failed.length} failed, ${last.skipped.length} skipped) at ${new Date(last.at).toISOString()} via ${last.source}.`,
      ]
      if (last.failed.length > 0) lines.push(`Failed: ${last.failed.join(', ')}`)
      if (last.skipped.length > 0) lines.push(`Skipped: ${last.skipped.join(', ')}`)
      return { kind: last.status === 'passed' ? 'success' : 'error', text: lines.join('\n') }
    }
    const cwd = sessionCwd(session)
    if (cwd === undefined) return { kind: 'error', text: 'verify-gate: the session has no working directory.' }
    const plan = resolveCheckPlan(config, cwd, warn)
    if (plan.checks.length === 0) {
      const warnings = (plan.warnings ?? []).length > 0
        ? `\nWarnings:\n${plan.warnings.map(warning => `- ${warning}`).join('\n')}`
        : ''
      if (plan.source === 'project-disabled') {
        return {
          kind: 'success',
          text: `Verification is disabled for this workspace by ${plan.projectFile ?? 'the project file'} ("enabled": false).${warnings}`,
        }
      }
      const tail = plan.autoDetect === false
        ? 'Auto-detection is off. Add "checks" to .dsh-verify.json or to the verify-gate plugin config.'
        : 'Auto-detection found no package.json script, pytest marker, Cargo.toml, or go.mod. Add "checks" to .dsh-verify.json or to the verify-gate plugin config.'
      return { kind: 'success', text: `No verification checks are configured for this workspace. ${tail}${warnings}` }
    }
    const shell = getService(ctx, 'shell')
    if (!shell || typeof shell.resolve !== 'function' || typeof shell.execute !== 'function') {
      return { kind: 'error', text: 'verify-gate: the shell service is unavailable.' }
    }
    if (invocation?.signal?.aborted) return { kind: 'error', text: 'Verification cancelled.' }
    const results = await runChecks(plan.checks, {
      shell,
      signal: invocation?.signal,
      timeoutMs: plan.timeoutMs,
      log: debug,
    })
    if (invocation?.signal?.aborted) return { kind: 'error', text: 'Verification cancelled.' }
    recordLastResult(stateOf(session), session, results, { source: 'manual' })
    const report = buildVerifyReport(results, {
      maxOutputChars: plan.maxOutputChars,
      source: plan.source,
      warnings: plan.warnings,
    })
    const failed = results.filter(r => !r.ok && !r.unavailable)
    const ran = results.filter(r => !r.unavailable)
    if (failed.length > 0 || (ran.length === 0 && results.length > 0)) {
      return { kind: 'error', text: report }
    }
    return { kind: 'success', text: report }
  }

  // ------------------------------------------------------------------
  // Prompt guidance and the command
  // ------------------------------------------------------------------

  if (config.guidance) {
    try {
      ctx.inject(['systemPrompt'], (scope) => {
        try {
          const systemPrompt = getService(scope, 'systemPrompt')
          scope.effect(() => systemPrompt.section({
            name: GUIDANCE_SECTION,
            order: GUIDANCE_ORDER,
            text: GUIDANCE_TEXT,
          }))
        } catch (error) {
          warn(`cannot register guidance: ${error?.message ?? error}`)
        }
      })
    } catch (error) {
      warn(`cannot wait for systemPrompt: ${error?.message ?? error}`)
    }
  }

  if (config.slashCommand) {
    try {
      ctx.inject(['commands'], (scope) => {
        try {
          const commands = getService(scope, 'commands')
          scope.effect(() => commands.register({
            name: 'verify',
            description: 'Run the workspace verification checks (configured or detected); "status" shows the last result',
            handler: async (invocation) => {
              try {
                return await runVerify(invocation)
              } catch (error) {
                return { kind: 'error', text: `verify-gate: ${error?.message ?? error}` }
              }
            },
          }))
        } catch (error) {
          warn(`cannot register /verify command: ${error?.message ?? error}`)
        }
      })
    } catch (error) {
      warn(`cannot wait for commands: ${error?.message ?? error}`)
    }
  }
}
