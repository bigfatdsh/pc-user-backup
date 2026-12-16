/**
 * Configuration schema for dsh-verify-gate.
 *
 * Uses Standard Schema v1 (`~standard.validate`) so the Cordis loader validates
 * the row's `config` at activation. Unknown fields are rejected: a mistyped
 * option fails loudly instead of silently disabling behaviour.
 *
 * @module dsh-verify-gate/schema
 */

const CHECK_FIELDS = new Set(['name', 'command', 'timeoutMs', 'cwd', 'files'])

/** @param {unknown} value */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** @param {unknown} value @param {number} min @param {number} max */
function isIntegerIn(value, min, max) {
  return Number.isInteger(value) && value >= min && value <= max
}

/**
 * Validate and normalize a checks array.
 *
 * @param {unknown} value - candidate checks.
 * @param {string} [path] - pathology prefix for issues.
 * @returns {{ value: Array<{name: string, command: string, timeoutMs?: number, cwd?: string}>, issues: Array<{message: string}> }}
 */
export function validateCheckList(value, path = 'checks') {
  const issues = []
  if (value === undefined) return { value: [], issues }
  if (!Array.isArray(value)) {
    issues.push({ message: `${path} must be an array` })
    return { value: [], issues }
  }
  const checks = []
  value.forEach((raw, index) => {
    const at = `${path}[${index}]`
    if (!isPlainObject(raw)) {
      issues.push({ message: `${at} must be an object` })
      return
    }
    for (const key of Object.keys(raw)) {
      if (!CHECK_FIELDS.has(key)) issues.push({ message: `${at} has unknown field "${key}"` })
    }
    if (typeof raw.command !== 'string' || raw.command.trim() === '') {
      issues.push({ message: `${at}.command must be a non-empty string` })
      return
    }
    let name = raw.name
    if (name === undefined) {
      name = raw.command.trim().split(/\s+/).slice(0, 3).join(' ')
    }
    if (typeof name !== 'string' || name.trim() === '') {
      issues.push({ message: `${at}.name must be a non-empty string` })
      return
    }
    const check = { name: name.trim(), command: raw.command.trim() }
    if (raw.timeoutMs !== undefined) {
      if (!isIntegerIn(raw.timeoutMs, 1000, 3600000)) {
        issues.push({ message: `${at}.timeoutMs must be an integer between 1000 and 3600000` })
      } else {
        check.timeoutMs = raw.timeoutMs
      }
    }
    if (raw.cwd !== undefined) {
      if (typeof raw.cwd !== 'string' || raw.cwd.trim() === '') {
        issues.push({ message: `${at}.cwd must be a non-empty string` })
      } else {
        check.cwd = raw.cwd.trim()
      }
    }
    if (raw.files !== undefined) {
      if (!Array.isArray(raw.files) || raw.files.length === 0
        || raw.files.some(pattern => typeof pattern !== 'string' || pattern.trim() === '')) {
        issues.push({ message: `${at}.files must be a non-empty array of non-empty glob patterns` })
      } else {
        check.files = raw.files.map(pattern => pattern.trim())
      }
    }
    checks.push(check)
  })
  return { value: checks, issues }
}

/** @typedef {{ default?: unknown, optional?: boolean }} FieldOptions */

class Field {
  /** @param {FieldOptions} [options] */
  constructor(options = {}) {
    this.default = options.default
  }

  /**
   * @param {unknown} value
   * @param {string} _path
   * @param {Array<{message: string}>} _issues
   * @returns {unknown}
   */
  read(value, _path, _issues) {
    if (value === undefined) return this.default
    return value
  }
}

class BooleanField extends Field {
  read(value, path, issues) {
    if (value === undefined) return this.default
    if (typeof value === 'boolean') return value
    issues.push({ message: `${path} must be a boolean` })
    return undefined
  }
}

class IntegerField extends Field {
  /** @param {{default: number, min: number, max: number}} options */
  constructor(options) {
    super(options)
    this.min = options.min
    this.max = options.max
  }

  read(value, path, issues) {
    if (value === undefined) return this.default
    if (isIntegerIn(value, this.min, this.max)) return value
    issues.push({ message: `${path} must be an integer between ${this.min} and ${this.max}` })
    return undefined
  }
}

class StringField extends Field {
  /** @param {{default: string, allowEmpty?: boolean}} options */
  constructor(options) {
    super(options)
    this.allowEmpty = options.allowEmpty === true
  }

  read(value, path, issues) {
    if (value === undefined) return this.default
    if (typeof value === 'string' && (this.allowEmpty || value.trim() !== '')) return value
    issues.push({ message: this.allowEmpty ? `${path} must be a string` : `${path} must be a non-empty string` })
    return undefined
  }
}

class ChecksField extends Field {
  read(value, path, issues) {
    if (value === undefined) return this.default
    const result = validateCheckList(value, path)
    issues.push(...result.issues)
    return result.value
  }
}

/** Top-level fields. Each property is a field definition with a default. */
const FIELDS = {
  /** Master switch. */
  enabled: new BooleanField({ default: true }),
  /** Explicit checks; non-empty wins over project file and auto-detection. */
  checks: new ChecksField({ default: [] }),
  /** Project config file name; relative to workspace discovery. */
  projectFile: new StringField({ default: '.dsh-verify.json', allowEmpty: true }),
  /** Auto-detect checks from common project markers when nothing explicit exists. */
  autoDetect: new BooleanField({ default: true }),
  /** Max verification runs per turn (1..10). The last failure only asks for a report. */
  maxAttempts: new IntegerField({ default: 2, min: 1, max: 10 }),
  /** Default per-check timeout in milliseconds. */
  timeoutMs: new IntegerField({ default: 120000, min: 1000, max: 3600000 }),
  /** Total model-visible output budget in characters. */
  maxOutputChars: new IntegerField({ default: 6000, min: 400, max: 100000 }),
  /** Add a short system prompt section describing the gate. */
  guidance: new BooleanField({ default: true }),
  /** Run the gate for subagent sessions (delegation depth > 0) as well. */
  subagents: new BooleanField({ default: true }),
  /** Register the `/verify` human command. */
  slashCommand: new BooleanField({ default: true }),
}

/** @param {unknown} raw */
export function validateConfig(raw) {
  const issues = []
  if (raw !== undefined && raw !== null && !isPlainObject(raw)) {
    issues.push({ message: 'config must be an object' })
  }
  const source = isPlainObject(raw) ? raw : {}
  for (const key of Object.keys(source)) {
    if (!Object.hasOwn(FIELDS, key)) issues.push({ message: `unknown config field "${key}"` })
  }
  /** @type {Record<string, unknown>} */
  const value = {}
  for (const [key, field] of Object.entries(FIELDS)) {
    const result = field.read(source[key], key, issues)
    if (result !== undefined) value[key] = result
  }
  if (issues.length > 0) return { issues }
  return { value }
}

/** Fresh defaults. */
export function defaultConfig() {
  /** @type {Record<string, unknown>} */
  const config = {}
  for (const [key, field] of Object.entries(FIELDS)) config[key] = field.default
  return config
}

/**
 * Resolve a row config to a complete validated config, falling back to defaults
 * when invalid (the loader normally rejects invalid rows before activation).
 *
 * @param {unknown} raw
 * @returns {Record<string, any>}
 */
export function resolveConfig(raw) {
  const result = validateConfig(raw)
  if (result.value === undefined) return defaultConfig()
  return result.value
}

/** Exported Schema object; `~standard.validate` is what the Cordis loader reads. */
export const Config = FIELDS
Object.defineProperty(Config, '~standard', {
  value: {
    version: 1,
    vendor: 'dsh-verify-gate',
    validate: validateConfig,
  },
})
