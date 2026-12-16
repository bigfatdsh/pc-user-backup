/**
 * Running verification checks through the Harness shell service and shaping
 * their results into compact, honest model-facing notices.
 *
 * @module dsh-verify-gate/shell
 */

import { isDirectory } from './project.js'
import { runtimePathEnv } from './toolchain.js'

const ANSI = /[\u001B\u009B][[\]()#;?]*(?:(?:(?:[a-zA-Z\d]*(?:;[-a-zA-Z\d/#&.:=?%@~_]+)*)?\u0007)|(?:(?:\d{1,4}(?:[;:]\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]))/g

const UNAVAILABLE_PATTERNS = [
  /(?:^|\n)[^\n]*(?:sh|bash|zsh|dash):[^\n]*(?:not found|No such file or directory)[^\n]*(?:\n|$)/i,
  /(?:^|\n)[^\n]*is not recognized as an internal or external command[^\n]*(?:\n|$)/i,
  /(?:^|\n)[^\n]*[Nn]o module named ['"]?pytest['"]?[^\n]*(?:\n|$)/,
]

/**
 * @param {unknown} text
 * @returns {string}
 */
export function stripAnsi(text) {
  return typeof text === 'string' ? text.replace(ANSI, '') : ''
}

/**
 * Collapse CRLF, trim trailing spaces, and compress runs of blank lines.
 *
 * @param {string} text
 * @returns {string}
 */
export function normalizeOutput(text) {
  return stripAnsi(text)
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(line => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * Keep the head and tail of a long output, stating how much was dropped.
 *
 * @param {string} text
 * @param {number} max
 * @returns {string}
 */
export function truncateMiddle(text, max) {
  if (typeof text !== 'string' || text.length <= max) return text
  if (max <= 40) return `${text.slice(0, Math.max(0, max - 1))}…`
  const markerRoom = 48
  const usable = Math.max(1, max - markerRoom)
  const head = Math.ceil(usable * 0.55)
  const tail = usable - head
  const omitted = text.length - head - tail
  const marker = `\n… [${omitted} characters omitted] …\n`
  return `${text.slice(0, head)}${marker}${tail > 0 ? text.slice(text.length - tail) : ''}`
}

/**
 * Combine stdout and stderr of a shell result into normalized text.
 *
 * @param {any} result
 * @returns {string}
 */
export function resultText(result) {
  const stdout = typeof result?.stdout?.text === 'string' ? result.stdout.text : ''
  const stderr = typeof result?.stderr?.text === 'string' ? result.stderr.text : ''
  let text = stdout && stderr ? `${stdout}\n--- stderr ---\n${stderr}` : (stdout || stderr)
  text = normalizeOutput(text)
  if (result?.stdout?.truncated || result?.stderr?.truncated) {
    text = `[earlier output truncated by the shell]\n${text}`
  }
  return text
}

/**
 * Whether a non-zero result means "the tool is not available here" rather than
 * "the project failed its checks".
 *
 * @param {any} result
 * @param {string} output
 * @returns {boolean}
 */
export function looksUnavailable(result, output) {
  if (result?.exitCode === 127 || result?.exitCode === 126) return true
  if (result?.timedOut) return false
  return UNAVAILABLE_PATTERNS.some(pattern => pattern.test(output))
}

/**
 * @param {number} ms
 * @returns {string}
 */
export function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '0ms'
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 10000) return `${(ms / 1000).toFixed(1)}s`
  return `${Math.round(ms / 1000)}s`
}

/**
 * Run one check through the shell service.
 *
 * @param {{name: string, command: string, timeoutMs?: number, workdir: string}} check
 * @param {{shell: any, signal?: AbortSignal, timeoutMs: number, log?: (message: string) => void}} options
 */
export async function runOneCheck(check, options) {
  const started = Date.now()
  const duration = () => Date.now() - started
  if (!isDirectory(check.workdir)) {
    return {
      check,
      ok: false,
      unavailable: true,
      exitCode: null,
      timedOut: false,
      aborted: false,
      durationMs: duration(),
      output: '',
      reason: `working directory does not exist: ${check.workdir}`,
    }
  }
  const env = runtimePathEnv()
  const request = {
    command: check.command,
    workdir: check.workdir,
    timeoutMs: check.timeoutMs ?? options.timeoutMs,
    signal: options.signal,
    ...(env === undefined ? {} : { env }),
  }
  try {
    const spec = options.shell.resolve(request)
    const execution = await options.shell.execute(spec)
    const result = await execution.result()
    const output = resultText(result)
    const sandboxDenied = Boolean(result?.sandbox && (result.sandbox.denied || result.sandbox.runnerFailed))
    const unavailable = sandboxDenied || looksUnavailable(result, output)
    const aborted = Boolean(result?.aborted)
    const timedOut = Boolean(result?.timedOut)
    const ok = !timedOut && !aborted && result?.exitCode === 0
    let reason
    if (unavailable) reason = sandboxDenied ? 'blocked by the current sandbox' : 'not available in this environment'
    return {
      check,
      ok,
      unavailable,
      exitCode: result?.exitCode ?? null,
      timedOut,
      aborted,
      durationMs: duration(),
      output,
      ...(reason === undefined ? {} : { reason }),
    }
  } catch (error) {
    options.log?.(`could not start check "${check.name}": ${error?.message ?? error}`)
    return {
      check,
      ok: false,
      unavailable: true,
      exitCode: null,
      timedOut: false,
      aborted: false,
      durationMs: duration(),
      output: '',
      reason: `could not start: ${error?.message ?? error}`,
    }
  }
}

/**
 * Run checks in order, stopping before the next one when the signal fired.
 *
 * @param {Array<{name: string, command: string, timeoutMs?: number, workdir: string}>} checks
 * @param {{shell: any, signal?: AbortSignal, timeoutMs: number, log?: (message: string) => void}} options
 */
export async function runChecks(checks, options) {
  const results = []
  for (const check of checks) {
    if (options.signal?.aborted) break
    results.push(await runOneCheck(check, options))
  }
  return results
}

/**
 * @param {any} r
 * @returns {string}
 */
function outcomeLine(r) {
  const bits = []
  if (r.timedOut) bits.push('timed out')
  else if (r.aborted) bits.push('aborted')
  else if (r.exitCode !== null && r.exitCode !== undefined) bits.push(`exit ${r.exitCode}`)
  bits.push(formatDuration(r.durationMs))
  return `${r.check.name}: \`${r.check.command}\` (${bits.join(', ')})`
}

/**
 * Describe where checks came from, for notices and reports.
 *
 * @param {string | undefined} source
 * @returns {string}
 */
export function describeSource(source) {
  if (source === 'config') return 'plugin config'
  if (source === 'project') return 'project file'
  if (source === 'detected') return 'auto-detection'
  if (source === 'project-disabled') return 'disabled by project file'
  if (source === 'none') return 'none'
  return 'unspecified'
}

/**
 * Wrap text in a fence longer than any backtick run it contains.
 *
 * @param {string} text
 * @returns {string}
 */
function fenced(text) {
  const runs = text.match(/`+/g) ?? []
  const longest = runs.reduce((max, run) => Math.max(max, run.length), 0)
  const fence = '`'.repeat(Math.max(3, longest + 1))
  return [`${fence}text`, text, fence].join('\n')
}

/**
 * Model-facing diagnostic notice for a failed automatic verification.
 *
 * @param {Array<any>} results
 * @param {{attempt: number, maxAttempts: number, final: boolean, maxOutputChars: number, source?: string, slashCommand?: boolean}} options
 * @returns {string}
 */
export function buildGateNotice(results, options) {
  const failed = results.filter(r => !r.ok && !r.unavailable)
  const skipped = results.filter(r => r.unavailable)
  const passed = results.filter(r => r.ok && !r.unavailable)
  const total = results.length
  const lines = []
  if (options.final) {
    lines.push(`[verify-gate] Automatic verification failed (attempt ${options.attempt} of ${options.maxAttempts}). No further automatic retry is allowed this turn.`)
  } else {
    lines.push(`[verify-gate] Automatic verification failed (attempt ${options.attempt} of ${options.maxAttempts}).`)
  }
  lines.push(`The workspace changed this turn, so the plugin ran these checks (source: ${describeSource(options.source)}):`)
  lines.push('')
  const budget = Math.max(400, Math.floor(options.maxOutputChars / Math.max(1, failed.length)))
  for (const r of failed) {
    lines.push(`- FAIL ${outcomeLine(r)}`)
    const body = truncateMiddle(r.output === '' ? '(no output)' : r.output, budget)
    lines.push(fenced(body))
  }
  for (const r of skipped) {
    lines.push(`- SKIPPED ${r.check.name}: \`${r.check.command}\` (${r.reason ?? 'not available'})`)
  }
  if (passed.length > 0) {
    lines.push('')
    lines.push(`Passed: ${passed.map(r => r.check.name).join(', ')} (${passed.length} of ${total}).`)
  }
  lines.push('')
  if (options.final) {
    const hint = options.slashCommand === false
      ? 'Report the remaining failures to the user.'
      : 'Tell the user concisely which checks still fail and what remains; they can run /verify to try again.'
    lines.push(`Do not make further code edits just to retry this automatically. ${hint}`)
  } else {
    lines.push('Fix the failures above, then end the turn again; the checks rerun automatically while attempts remain. Do not ask the user to run these checks. If a failure is environmental rather than caused by your change, say so in your final reply.')
  }
  return lines.join('\n')
}

/**
 * Short, bounded one-line summary for the message source badge.
 *
 * @param {Array<any>} results
 * @param {number} attempt
 * @param {number} maxAttempts
 * @param {boolean} final
 * @returns {string}
 */
export function summarizeNotice(results, attempt, maxAttempts, final) {
  const failed = results.filter(r => !r.ok && !r.unavailable)
  const count = failed.length
  let summary
  if (final) summary = `Verification failed (limit reached): ${count} check${count === 1 ? '' : 's'}`
  else if (count === 1) summary = `Verification failed: ${failed[0].check.name} (${attempt}/${maxAttempts})`
  else summary = `Verification failed: ${count} checks (${attempt}/${maxAttempts})`
  return summary.length <= 120 ? summary : `${summary.slice(0, 119)}…`
}

/**
 * Report text for the human `/verify` command.
 *
 * @param {Array<any>} results
 * @param {{maxOutputChars: number, source?: string, warnings?: string[]}} options
 * @returns {string}
 */
export function buildVerifyReport(results, options) {
  if (results.length === 0) return 'No verification checks ran.'
  const failed = results.filter(r => !r.ok && !r.unavailable)
  const skipped = results.filter(r => r.unavailable)
  const passed = results.filter(r => r.ok && !r.unavailable)
  const lines = []
  if (failed.length === 0 && passed.length === 0 && skipped.length > 0) {
    lines.push(`Verification could not run: 0 of ${results.length} checks ran; ${skipped.length} skipped.`)
  } else if (failed.length === 0) {
    lines.push(skipped.length > 0
      ? `Verification passed for the checks that could run (${passed.length} of ${results.length}); ${skipped.length} skipped.`
      : `Verification passed: ${passed.length} of ${results.length} checks.`)
  } else {
    lines.push(`Verification failed: ${failed.length} of ${results.length} checks failed.`)
  }
  if (options.source !== undefined) lines.push(`Checks source: ${describeSource(options.source)}.`)
  if (Array.isArray(options.warnings)) {
    for (const warning of options.warnings) lines.push(`Warning: ${warning}`)
  }
  lines.push('')
  for (const r of passed) lines.push(`- PASS  ${outcomeLine(r)}`)
  for (const r of skipped) lines.push(`- SKIP  ${r.check.name}: \`${r.check.command}\` (${r.reason ?? 'not available'})`)
  const budget = Math.max(400, Math.floor(options.maxOutputChars / Math.max(1, failed.length)))
  for (const r of failed) {
    lines.push(`- FAIL  ${outcomeLine(r)}`)
    lines.push(fenced(truncateMiddle(r.output === '' ? '(no output)' : r.output, budget)))
  }
  return lines.join('\n')
}
