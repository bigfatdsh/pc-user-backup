import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Config, defaultConfig, resolveConfig, validateCheckList, validateConfig } from '../lib/schema.js'

test('defaults are complete and valid', () => {
  const defaults = defaultConfig()
  assert.equal(defaults.enabled, true)
  assert.deepEqual(defaults.checks, [])
  assert.equal(defaults.projectFile, '.dsh-verify.json')
  assert.equal(defaults.autoDetect, true)
  assert.equal(defaults.maxAttempts, 2)
  assert.equal(defaults.timeoutMs, 120000)
  assert.equal(defaults.maxOutputChars, 6000)
  assert.equal(defaults.guidance, true)
  assert.equal(defaults.subagents, true)
  assert.equal(defaults.slashCommand, true)
  assert.deepEqual(resolveConfig({}), defaults)
})

test('unknown top-level fields are rejected', () => {
  const result = validateConfig({ enabled: true, enabld: false })
  assert.ok(result.issues)
  assert.match(result.issues[0].message, /unknown config field "enabld"/)
})

test('invalid field types and ranges are rejected', () => {
  assert.ok(validateConfig({ maxAttempts: 0 }).issues)
  assert.ok(validateConfig({ maxAttempts: 11 }).issues)
  assert.ok(validateConfig({ maxAttempts: '2' }).issues)
  assert.ok(validateConfig({ timeoutMs: 999 }).issues)
  assert.ok(validateConfig({ guidance: 'yes' }).issues)
  assert.ok(validateConfig({ maxOutputChars: 399 }).issues)
  assert.ok(validateConfig({ checks: 'npm test' }).issues)
})

test('an empty projectFile disables project file lookup', () => {
  const result = validateConfig({ projectFile: '' })
  assert.equal(result.issues, undefined)
  assert.equal(result.value.projectFile, '')
})

test('checks are validated and normalized', () => {
  const result = validateConfig({
    checks: [
      { command: 'npm run typecheck' },
      { name: 'unit', command: 'npm test', timeoutMs: 5000, cwd: 'packages/app' },
    ],
  })
  assert.equal(result.issues, undefined)
  assert.deepEqual(result.value.checks, [
    { name: 'npm run typecheck', command: 'npm run typecheck' },
    { name: 'unit', command: 'npm test', timeoutMs: 5000, cwd: 'packages/app' },
  ])
})

test('per-check files globs are validated and preserved', () => {
  const result = validateConfig({
    checks: [{ command: 'npm test', files: ['src/**/*.ts', 'tests/**'] }],
  })
  assert.equal(result.issues, undefined)
  assert.deepEqual(result.value.checks, [
    { name: 'npm test', command: 'npm test', files: ['src/**/*.ts', 'tests/**'] },
  ])
  assert.ok(validateConfig({ checks: [{ command: 'npm test', files: [] }] }).issues)
  assert.ok(validateConfig({ checks: [{ command: 'npm test', files: [''] }] }).issues)
  assert.ok(validateConfig({ checks: [{ command: 'npm test', files: 'src/**' }] }).issues)
})

test('check list rejects unknown fields, empty commands, bad timeouts', () => {
  const bad = validateCheckList([
    { name: 'x', command: '' },
    { name: 'y', command: 'ls', extra: 1 },
    { name: 'z', command: 'ls', timeoutMs: 10 },
    { name: 'w', command: 'ls', cwd: '' },
    'not-an-object',
  ])
  assert.equal(bad.issues.length, 5)
  for (const issue of bad.issues) assert.equal(typeof issue.message, 'string')
})

test('Standard Schema interface is exposed', () => {
  assert.equal(Config['~standard'].version, 1)
  assert.equal(typeof Config['~standard'].validate, 'function')
  const result = Config['~standard'].validate({ enabled: false })
  assert.equal(result.value.enabled, false)
})

test('resolveConfig falls back to defaults when invalid', () => {
  const config = resolveConfig({ maxAttempts: 'nope' })
  assert.deepEqual(config, defaultConfig())
})
