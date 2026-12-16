import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import {
  buildGateNotice,
  buildVerifyReport,
  formatDuration,
  looksUnavailable,
  normalizeOutput,
  resultText,
  runChecks,
  runOneCheck,
  stripAnsi,
  summarizeNotice,
  truncateMiddle,
} from '../lib/shell.js'
import { createFakeShell, runResult } from './harness.mjs'

const cwd = mkdtempSync(path.join(tmpdir(), 'verify-gate-shell-'))
test.after(() => rmSync(cwd, { recursive: true, force: true }))

const signal = new AbortController().signal

test('stripAnsi removes color codes and keeps text', () => {
  assert.equal(stripAnsi('\u001b[31mred\u001b[39m plain'), 'red plain')
})

test('normalizeOutput normalizes newlines and blank lines', () => {
  assert.equal(normalizeOutput('a \r\n\r\n\r\n\r\nb\t'), 'a\n\nb')
})

test('truncateMiddle keeps head and tail and stays within the budget', () => {
  const text = 'a'.repeat(500) + 'MIDDLE' + 'z'.repeat(500)
  const out = truncateMiddle(text, 200)
  assert.ok(out.length <= 200)
  assert.match(out, /characters omitted/)
  assert.ok(out.startsWith('aaa'))
  assert.ok(out.endsWith('zzz'))
  assert.equal(truncateMiddle('short', 200), 'short')
})

test('resultText merges streams and marks shell-side truncation', () => {
  const text = resultText({
    stdout: { text: 'out', truncated: false },
    stderr: { text: 'err', truncated: true },
  })
  assert.match(text, /earlier output truncated by the shell/)
  assert.match(text, /out\n--- stderr ---\nerr/)
})

test('looksUnavailable recognizes missing tools but not ordinary failures', () => {
  assert.equal(looksUnavailable({ exitCode: 127 }, ''), true)
  assert.equal(looksUnavailable({ exitCode: 126 }, ''), true)
  assert.equal(looksUnavailable({ exitCode: 1 }, 'sh: 1: npm: not found'), true)
  assert.equal(looksUnavailable({ exitCode: 1 }, 'bash: line 2: cargo: command not found'), true)
  assert.equal(looksUnavailable({ exitCode: 1 }, "ModuleNotFoundError: No module named 'pytest'"), true)
  assert.equal(looksUnavailable({ exitCode: 1 }, "'tsc' is not recognized as an internal or external command"), true)
  assert.equal(looksUnavailable({ exitCode: 1, timedOut: true }, 'timed out'), false)
  assert.equal(looksUnavailable({ exitCode: 1 }, 'Error: expected 2 but got 3'), false)
})

test('formatDuration is compact', () => {
  assert.equal(formatDuration(12), '12ms')
  assert.equal(formatDuration(1500), '1.5s')
  assert.equal(formatDuration(12345), '12s')
})

test('runOneCheck calls the shell contract with workdir, timeout and signal', async () => {
  const shell = createFakeShell(() => runResult({ exitCode: 0, stdout: 'ok' }))
  const result = await runOneCheck(
    { name: 'unit', command: 'npm test', workdir: cwd, timeoutMs: 5000 },
    { shell, signal, timeoutMs: 120000 },
  )
  assert.equal(result.ok, true)
  assert.equal(result.unavailable, false)
  assert.equal(shell.calls.length, 2)
  const request = shell.calls[0].request
  assert.equal(request.command, 'npm test')
  assert.equal(request.workdir, cwd)
  assert.equal(request.timeoutMs, 5000)
  assert.equal(request.signal, signal)
})

test('runOneCheck treats a missing workdir and sandbox denial as skipped', async () => {
  const shell = createFakeShell(() => runResult({ exitCode: 1 }))
  const missing = await runOneCheck(
    { name: 'unit', command: 'npm test', workdir: path.join(cwd, 'missing') },
    { shell, signal, timeoutMs: 1000 },
  )
  assert.equal(missing.unavailable, true)
  assert.match(missing.reason, /working directory does not exist/)

  const deniedShell = createFakeShell(() => ({
    ...runResult({ exitCode: 1 }),
    sandbox: { mode: 'workspace-write', denied: true },
  }))
  const denied = await runOneCheck(
    { name: 'unit', command: 'npm test', workdir: cwd },
    { shell: deniedShell, signal, timeoutMs: 1000 },
  )
  assert.equal(denied.unavailable, true)
  assert.match(denied.reason, /sandbox/)
})

test('runOneCheck marks exit 127, timeouts, aborts and failures correctly', async () => {
  const notFound = await runOneCheck(
    { name: 'x', command: 'x', workdir: cwd },
    { shell: createFakeShell(() => runResult({ exitCode: 127, stderr: 'x: not found' })), signal, timeoutMs: 1000 },
  )
  assert.equal(notFound.unavailable, true)
  assert.equal(notFound.ok, false)

  const timedOut = await runOneCheck(
    { name: 'x', command: 'x', workdir: cwd },
    { shell: createFakeShell(() => runResult({ exitCode: null, timedOut: true })), signal, timeoutMs: 1000 },
  )
  assert.equal(timedOut.ok, false)
  assert.equal(timedOut.unavailable, false)
  assert.equal(timedOut.timedOut, true)

  const failed = await runOneCheck(
    { name: 'x', command: 'x', workdir: cwd },
    { shell: createFakeShell(() => runResult({ exitCode: 1, stdout: 'bad' })), signal, timeoutMs: 1000 },
  )
  assert.equal(failed.ok, false)
  assert.equal(failed.unavailable, false)
})

test('a rejecting shell is recorded as skipped, not as a code failure', async () => {
  const shell = {
    resolve(request) {
      return request
    },
    async execute() {
      throw new Error('cannot spawn')
    },
  }
  const result = await runOneCheck(
    { name: 'x', command: 'x', workdir: cwd },
    { shell, signal, timeoutMs: 1000, log() {} },
  )
  assert.equal(result.unavailable, true)
  assert.match(result.reason, /could not start/)
  assert.equal(result.ok, false)
})

test('runChecks runs in order and stops once the signal is aborted', async () => {
  const controller = new AbortController()
  const shell = createFakeShell((spec) => {
    if (spec.command === 'first') controller.abort()
    return runResult({ exitCode: 0 })
  })
  const results = await runChecks(
    [
      { name: 'a', command: 'first', workdir: cwd },
      { name: 'b', command: 'second', workdir: cwd },
    ],
    { shell, signal: controller.signal, timeoutMs: 1000 },
  )
  assert.equal(results.length, 1)
  assert.equal(results[0].check.name, 'a')
})

test('gate notice shapes non-final, final and skipped results', () => {
  const results = [
    { check: { name: 'typecheck', command: 'tsc --noEmit' }, ok: false, unavailable: false, exitCode: 2, timedOut: false, aborted: false, durationMs: 1200, output: 'TS2322: bad type' },
    { check: { name: 'lint', command: 'eslint .' }, ok: true, unavailable: false, exitCode: 0, timedOut: false, aborted: false, durationMs: 300, output: '' },
    { check: { name: 'pytest', command: 'python3 -m pytest' }, ok: false, unavailable: true, exitCode: null, timedOut: false, aborted: false, durationMs: 30, output: '', reason: 'not available in this environment' },
  ]
  const notice = buildGateNotice(results, { attempt: 1, maxAttempts: 2, final: false, maxOutputChars: 1000 })
  assert.match(notice, /Automatic verification failed \(attempt 1 of 2\)/)
  assert.match(notice, /FAIL typecheck: `tsc --noEmit` \(exit 2, 1\.2s\)/)
  assert.match(notice, /TS2322: bad type/)
  assert.match(notice, /SKIPPED pytest/)
  assert.match(notice, /Passed: lint \(1 of 3\)/)
  assert.match(notice, /Fix the failures above/)

  const final = buildGateNotice(results, { attempt: 2, maxAttempts: 2, final: true, maxOutputChars: 1000 })
  assert.match(final, /Automatic verification failed \(attempt 2 of 2\)\. No further automatic retry is allowed this turn\./)
  assert.match(final, /Tell the user concisely/)
  assert.match(final, /they can run \/verify/)
})

test('gate notice fences output longer than any backtick run inside it', () => {
  const results = [
    { check: { name: 'unit', command: 'npm test' }, ok: false, unavailable: false, exitCode: 1, timedOut: false, aborted: false, durationMs: 10, output: 'code: ```js\nbroken\n```' },
  ]
  const notice = buildGateNotice(results, { attempt: 1, maxAttempts: 2, final: false, maxOutputChars: 1000 })
  assert.match(notice, /````text/)
  assert.match(notice, /\n````\n/)
})

test('verify report distinguishes "could not run" from "passed"', () => {
  const skipped = [
    { check: { name: 'lint', command: 'eslint .' }, ok: false, unavailable: true, exitCode: null, timedOut: false, aborted: false, durationMs: 5, output: '', reason: 'not available in this environment' },
  ]
  const report = buildVerifyReport(skipped, { maxOutputChars: 1000, source: 'detected' })
  assert.match(report, /Verification could not run: 0 of 1 checks ran; 1 skipped\./)
  assert.match(report, /Checks source: auto-detection\./)
})

test('summaries are short and verify report lists each outcome', () => {
  const results = [
    { check: { name: 'long-check-name', command: 'a' }, ok: false, unavailable: false, exitCode: 1, timedOut: false, aborted: false, durationMs: 2, output: 'bad' },
  ]
  const summary = summarizeNotice(results, 1, 2, false)
  assert.ok(summary.length <= 120)
  assert.match(summary, /long-check-name/)
  const report = buildVerifyReport(results, { maxOutputChars: 1000 })
  assert.match(report, /Verification failed: 1 of 1 checks failed/)
  assert.match(report, /FAIL  long-check-name/)
  assert.match(report, /bad/)
})
