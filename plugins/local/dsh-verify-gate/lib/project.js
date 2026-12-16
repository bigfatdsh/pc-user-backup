/**
 * Project-side check resolution: explicit row config -> `.dsh-verify.json` ->
 * auto-detection from common project markers.
 *
 * @module dsh-verify-gate/project
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { validateCheckList } from './schema.js'
import { findOnPath, resolveBundledRuntime } from './toolchain.js'

/** @param {unknown} value */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** @param {string} file */
function fileExists(file) {
  try {
    return statSync(file).isFile()
  } catch {
    return false
  }
}

/** @param {string} file */
function readText(file) {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return undefined
  }
}

/**
 * @param {string} file
 * @returns {Record<string, any> | undefined}
 */
function readJsonObject(file) {
  const text = readText(file)
  if (text === undefined) return undefined
  try {
    const value = JSON.parse(text)
    return isPlainObject(value) ? value : undefined
  } catch {
    return undefined
  }
}

/** @param {string} script */
function isPlaceholderScript(script) {
  const text = script.trim()
  return /^echo\s+["']?Error:\s*no test specified/i.test(text)
}

/**
 * Pick a package manager binary that exists on PATH. Project lockfiles and the
 * `packageManager` field break ties; otherwise the first installed manager wins.
 *
 * @param {string} cwd
 * @param {Record<string, any>} pkg
 * @returns {'npm' | 'pnpm' | 'yarn' | 'bun' | undefined}
 */
function pickPackageManager(cwd, pkg) {
  const order = []
  if (fileExists(path.join(cwd, 'pnpm-lock.yaml'))) order.push('pnpm')
  if (fileExists(path.join(cwd, 'yarn.lock'))) order.push('yarn')
  if (fileExists(path.join(cwd, 'bun.lockb')) || fileExists(path.join(cwd, 'bun.lock'))) order.push('bun')
  if (fileExists(path.join(cwd, 'package-lock.json')) || fileExists(path.join(cwd, 'npm-shrinkwrap.json'))) order.push('npm')
  const declared = typeof pkg.packageManager === 'string' ? pkg.packageManager.split('@')[0].trim() : ''
  if (['npm', 'pnpm', 'yarn', 'bun'].includes(declared)) order.push(declared)
  for (const bin of ['npm', 'pnpm', 'yarn', 'bun']) if (!order.includes(bin)) order.push(bin)
  return order.find(bin => findOnPath(bin) !== undefined)
}

/**
 * @param {string} cwd
 * @param {ReturnType<typeof resolveBundledRuntime>} runtime
 * @returns {Array<{name: string, command: string}>}
 */
function detectNodeChecks(cwd, runtime) {
  const pkg = readJsonObject(path.join(cwd, 'package.json'))
  if (!pkg || !isPlainObject(pkg.scripts)) return []
  const script = ['test', 'typecheck', 'lint', 'check'].find(key =>
    typeof pkg.scripts[key] === 'string'
    && pkg.scripts[key].trim() !== ''
    && !isPlaceholderScript(pkg.scripts[key]),
  )
  if (script === undefined) return []
  const manager = pickPackageManager(cwd, pkg)
  if (manager !== undefined) {
    return [{ name: `${manager} ${script}`, command: `${manager} run ${script}` }]
  }
  if (runtime?.pnpmEntry !== undefined) {
    return [{
      name: `pnpm ${script}`,
      command: `${JSON.stringify(runtime.nodeExe)} ${JSON.stringify(runtime.pnpmEntry)} run ${script}`,
    }]
  }
  return [{ name: `npm ${script}`, command: `npm run ${script}` }]
}

/** @param {string} cwd */
function detectPythonChecks(cwd) {
  const pytest = fileExists(path.join(cwd, 'pytest.ini'))
    || fileExists(path.join(cwd, 'conftest.py'))
    || (readText(path.join(cwd, 'pyproject.toml')) ?? '').includes('[tool.pytest')
    || (readText(path.join(cwd, 'setup.cfg')) ?? '').includes('[tool:pytest]')
    || (readText(path.join(cwd, 'tox.ini')) ?? '').includes('[pytest]')
  if (!pytest) return []
  return [{ name: 'pytest', command: 'python3 -m pytest -q' }]
}

/**
 * Auto-detect verification checks for a workspace root.
 *
 * @param {string} cwd
 * @param {ReturnType<typeof resolveBundledRuntime>} [runtime]
 * @returns {Array<{name: string, command: string}>}
 */
export function detectChecks(cwd, runtime = resolveBundledRuntime()) {
  /** @type {Array<{name: string, command: string}>} */
  const checks = []
  checks.push(...detectNodeChecks(cwd, runtime))
  checks.push(...detectPythonChecks(cwd))
  if (fileExists(path.join(cwd, 'Cargo.toml'))) {
    checks.push({ name: 'cargo check', command: 'cargo check --all-targets' })
  }
  if (fileExists(path.join(cwd, 'go.mod'))) {
    checks.push({ name: 'go test', command: 'go test ./...' })
  }
  return checks
}

/**
 * Validate a project config object into a partial override.
 *
 * @param {Record<string, any>} raw
 * @returns {{ config?: Record<string, any>, issues: Array<{message: string}> }}
 */
function validateProjectConfig(raw) {
  const issues = []
  const config = {}
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled === 'boolean') config.enabled = raw.enabled
    else issues.push({ message: 'enabled must be a boolean' })
  }
  if (raw.autoDetect !== undefined) {
    if (typeof raw.autoDetect === 'boolean') config.autoDetect = raw.autoDetect
    else issues.push({ message: 'autoDetect must be a boolean' })
  }
  if (raw.maxAttempts !== undefined) {
    if (Number.isInteger(raw.maxAttempts) && raw.maxAttempts >= 1 && raw.maxAttempts <= 10) config.maxAttempts = raw.maxAttempts
    else issues.push({ message: 'maxAttempts must be an integer between 1 and 10' })
  }
  for (const key of ['timeoutMs', 'maxOutputChars']) {
    if (raw[key] === undefined) continue
    const min = key === 'timeoutMs' ? 1000 : 200
    const max = key === 'timeoutMs' ? 3600000 : 100000
    if (Number.isInteger(raw[key]) && raw[key] >= min && raw[key] <= max) config[key] = raw[key]
    else issues.push({ message: `${key} must be an integer between ${min} and ${max}` })
  }
  if (raw.checks !== undefined) {
    const result = validateCheckList(raw.checks, 'checks')
    issues.push(...result.issues)
    if (result.issues.length === 0) config.checks = result.value
  }
  return issues.length > 0 ? { issues } : { config, issues }
}

/**
 * Read one project config file.
 *
 * @param {string} file
 * @param {string} dir
 * @param {(message: string) => void} [warn]
 */
function readProjectConfigFile(file, dir, warn) {
  const text = readText(file)
  if (text === undefined) {
    warn?.(`cannot read ${file}`)
    return undefined
  }
  let raw
  try {
    raw = text.trim() === '' ? {} : JSON.parse(text)
  } catch (error) {
    warn?.(`ignoring ${file}: invalid JSON (${error?.message ?? error})`)
    return undefined
  }
  if (!isPlainObject(raw)) {
    warn?.(`ignoring ${file}: the document must be a JSON object`)
    return undefined
  }
  const result = validateProjectConfig(raw)
  if (result.issues !== undefined && result.issues.length > 0) {
    warn?.(`ignoring ${file}: ${result.issues.map(issue => issue.message).join('; ')}`)
    return undefined
  }
  return { dir, file, config: result.config }
}

/**
 * Search the session directory and its ancestors for the project config file.
 *
 * @param {string} cwd
 * @param {string} fileName
 * @param {(message: string) => void} [warn]
 * @returns {{dir: string, file: string, config: Record<string, any>} | undefined}
 */
export function findProjectConfig(cwd, fileName, warn) {
  if (typeof fileName !== 'string' || fileName.trim() === '') return undefined
  let dir = path.resolve(cwd)
  for (let depth = 0; depth < 64; depth++) {
    const file = path.join(dir, fileName)
    if (fileExists(file)) {
      try {
        return readProjectConfigFile(file, dir, warn)
      } catch {
        return undefined
      }
    }
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return undefined
}

/**
 * Resolve the checks for one session directory.
 *
 * @param {Record<string, any>} config - validated plugin config.
 * @param {string} cwd - session working directory.
 * @param {(message: string) => void} [warn]
 * @returns {{source: string, checks: Array<{name: string, command: string, timeoutMs?: number, workdir: string}>, maxAttempts: number, timeoutMs: number, maxOutputChars: number}}
 */
export function resolveCheckPlan(config, cwd, warn) {
  const warnings = []
  const note = (message) => {
    warnings.push(message)
    warn?.(message)
  }
  const found = config.projectFile ? findProjectConfig(cwd, config.projectFile, note) : undefined
  const project = found?.config ?? {}
  const maxAttempts = project.maxAttempts ?? config.maxAttempts
  const timeoutMs = project.timeoutMs ?? config.timeoutMs
  const maxOutputChars = project.maxOutputChars ?? config.maxOutputChars
  const autoDetect = project.autoDetect ?? config.autoDetect
  const base = { maxAttempts, timeoutMs, maxOutputChars, autoDetect, warnings, projectFile: found?.file }
  if (project.enabled === false) {
    return { source: 'project-disabled', checks: [], ...base }
  }
  /**
   * @param {Array<{name: string, command: string, timeoutMs?: number, cwd?: string}>} checks
   * @param {string} root
   */
  const normalize = (checks, root) => checks.map(check => ({
    ...check,
    workdir: path.resolve(root, check.cwd ?? '.'),
  }))
  if (config.checks.length > 0) {
    return { source: 'config', checks: normalize(config.checks, cwd), ...base }
  }
  if (Array.isArray(project.checks) && project.checks.length > 0) {
    return { source: 'project', checks: normalize(project.checks, found.dir), ...base }
  }
  if (autoDetect) {
    const root = found?.dir ?? cwd
    const detected = detectChecks(root)
    if (detected.length > 0) {
      return { source: 'detected', checks: normalize(detected, root), ...base }
    }
  }
  return { source: 'none', checks: [], ...base }
}

/** @param {string} dir */
export function isDirectory(dir) {
  try {
    return statSync(dir).isDirectory()
  } catch {
    return false
  }
}
