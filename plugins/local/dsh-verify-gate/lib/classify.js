/**
 * Conservative classification of shell-tool commands.
 *
 * Only a command that is *provably* read-only (every pipeline segment is a known
 * inspection command, no command substitution, no here-doc, no output
 * redirection except /dev/null or an fd duplicate) avoids marking the session as
 * changed. Anything uncertain counts as possibly mutating, which merely means a
 * verification may run when it was not strictly needed.
 *
 * @module dsh-verify-gate/classify
 */

const SIMPLE_SAFE = new Set([
  'ls', 'll', 'pwd', 'cat', 'head', 'tail', 'wc', 'stat', 'file', 'du', 'df',
  'realpath', 'readlink', 'basename', 'dirname', 'which', 'whereis', 'type',
  'echo', 'printf', 'true', 'false', 'test', '[', '[[', 'id', 'whoami', 'uname',
  'hostname', 'ps', 'pgrep', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack',
  'cut', 'tr', 'diff', 'cmp', 'comm', 'md5sum', 'sha1sum', 'sha256sum', 'sha512sum',
  'shasum', 'cksum', 'od', 'hexdump', 'strings', 'nl', 'fold', 'rev', 'paste',
  'join', 'column', 'expand', 'unexpand', 'fmt', 'jq', 'base64', 'sleep',
  'clear', 'cd', 'pushd', 'popd', 'export', 'unset', 'set', 'ulimit', 'read', 'date',
])

const SAFE_GIT = new Set([
  'status', 'diff', 'log', 'show', 'rev-parse', 'ls-files', 'ls-tree', 'blame',
  'shortlog', 'describe', 'cat-file', 'grep', 'show-ref', 'name-rev',
  'merge-base', 'for-each-ref', 'count-objects', 'fsck', 'whatchanged',
])

/**
 * Detect `$(...)` or backtick substitution outside single quotes. Inside double
 * quotes substitution is still active in POSIX shells.
 *
 * @param {string} src
 * @returns {boolean}
 */
function hasSubstitution(src) {
  let quote = null
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]
    if (quote === "'") {
      if (ch === "'") quote = null
      continue
    }
    if (quote === '"') {
      if (ch === '\\') { i++; continue }
      if (ch === '"') { quote = null; continue }
      if (ch === '`' || (ch === '$' && src[i + 1] === '(')) return true
      continue
    }
    if (ch === '\\') { i++; continue }
    if (ch === "'" || ch === '"') { quote = ch; continue }
    if (ch === '`' || (ch === '$' && src[i + 1] === '(')) return true
  }
  return false
}

/**
 * Split a command line into pipeline segments at unquoted control operators.
 * Heredocs and process substitution make the whole command unsafe to classify.
 *
 * @param {string} src
 * @returns {{segments: string[], unsafe: boolean}}
 */
function splitSegments(src) {
  const segments = []
  let current = ''
  let quote = null
  let i = 0
  while (i < src.length) {
    const ch = src[i]
    if (quote) {
      current += ch
      if (quote === '"' && ch === '\\' && i + 1 < src.length) {
        current += src[i + 1]
        i += 2
        continue
      }
      if (ch === quote) quote = null
      i++
      continue
    }
    if (ch === '\\' && i + 1 < src.length) {
      current += ch + src[i + 1]
      i += 2
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      current += ch
      i++
      continue
    }
    if (ch === '#' && (i === 0 || /[\s;|&()]/.test(src[i - 1]))) {
      while (i < src.length && src[i] !== '\n') i++
      continue
    }
    if (ch === '<' && src[i + 1] === '<') return { segments: [], unsafe: true }
    if ((ch === '<' || ch === '>') && src[i + 1] === '(') return { segments: [], unsafe: true }
    if (ch === ';' || ch === '\n' || ch === '(' || ch === ')') {
      segments.push(current)
      current = ''
      i++
      continue
    }
    if (ch === '|') {
      if (src[i + 1] === '|' || src[i + 1] === '&') {
        segments.push(current)
        current = ''
        i += 2
        continue
      }
      segments.push(current)
      current = ''
      i++
      continue
    }
    if (ch === '&') {
      const next = src[i + 1]
      const prev = current.slice(-1)
      if (next === '&') {
        segments.push(current)
        current = ''
        i += 2
        continue
      }
      // `2>&1`, `>&2`, `&>file` stay in the segment for the redirect scanner.
      if (next === '>' || prev === '>' || prev === '<') {
        current += ch
        i++
        continue
      }
      segments.push(current)
      current = ''
      i++
      continue
    }
    current += ch
    i++
  }
  if (quote) return { segments: [], unsafe: true }
  segments.push(current)
  return { segments, unsafe: false }
}

/**
 * Reject output redirections to anything other than /dev/null, /dev/stdout,
 * /dev/stderr or an fd duplicate.
 *
 * @param {string} segment
 * @returns {boolean} true when an unsafe redirect exists.
 */
function hasUnsafeRedirect(segment) {
  let quote = null
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]
    if (quote) {
      if (quote === '"' && ch === '\\') { i++; continue }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '\\') { i++; continue }
    if (ch === "'" || ch === '"') { quote = ch; continue }
    if (ch === '<') continue
    if (ch === '>') {
      let j = i + 1
      if (segment[j] === '>') j++
      if (segment[j] === '|') j++
      if (segment[j] === '&') {
        j++
        let digits = 0
        while (j < segment.length && /[0-9-]/.test(segment[j])) { j++; digits++ }
        if (digits > 0) { i = j - 1; continue }
        return true
      }
      while (j < segment.length && /\s/.test(segment[j])) j++
      let target = ''
      let q = null
      while (j < segment.length) {
        const c = segment[j]
        if (q) {
          if (c === q) q = null
          else target += c
          j++
          continue
        }
        if (c === '\\' && j + 1 < segment.length) {
          target += segment[j + 1]
          j += 2
          continue
        }
        if (c === "'" || c === '"') { q = c; j++; continue }
        if (/\s/.test(c) || ';|&<>()'.includes(c)) break
        target += c
        j++
      }
      if (!['/dev/null', '/dev/stdout', '/dev/stderr'].includes(target)) return true
      i = j - 1
    }
  }
  return false
}

/**
 * Quote-aware word splitting; quotes and backslash escapes are removed.
 *
 * @param {string} segment
 * @returns {string[]}
 */
function tokenizeWords(segment) {
  const words = []
  let word = ''
  let quote = null
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]
    if (quote) {
      if (quote === '"' && ch === '\\' && i + 1 < segment.length) {
        word += segment[++i]
        continue
      }
      if (ch === quote) {
        quote = null
        continue
      }
      word += ch
      continue
    }
    if (ch === '\\' && i + 1 < segment.length) {
      word += segment[++i]
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (/\s/.test(ch)) {
      if (word !== '') {
        words.push(word)
        word = ''
      }
      continue
    }
    word += ch
  }
  if (word !== '') words.push(word)
  return words
}

/**
 * Decide one tokenized segment.
 *
 * @param {string} segment
 * @returns {boolean}
 */
function segmentIsReadOnly(segment) {
  if (hasUnsafeRedirect(segment)) return false
  const words = tokenizeWords(segment)
  let start = 0
  while (start < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[start])) start++
  if (start === words.length) return true
  const cmd = words[start]
  if (cmd.includes('/')) return false
  const args = words.slice(start + 1)
  if (cmd === 'git') {
    if (!SAFE_GIT.has(args[0])) return false
    if (args.some(arg => arg.startsWith('--output') || arg === '--ext-diff')) return false
    return true
  }
  if (cmd === 'date') {
    if (args.some(arg => arg === '-s' || arg.startsWith('--set'))) return false
    return true
  }
  return SIMPLE_SAFE.has(cmd)
}

/**
 * True only when a bash command is provably read-only.
 *
 * @param {unknown} command
 * @returns {boolean}
 */
export function isReadOnlyBash(command) {
  if (typeof command !== 'string') return false
  const source = command.trim()
  if (source === '') return true
  if (hasSubstitution(source)) return false
  const split = splitSegments(source)
  if (split.unsafe) return false
  return split.segments.every(segment => segment.trim() === '' || segmentIsReadOnly(segment))
}

/**
 * Whether a shell-like tool call may have changed workspace files.
 *
 * @param {string} toolName
 * @param {unknown} args
 * @returns {boolean}
 */
export function shellCallMayModify(toolName, args) {
  if (toolName === 'bash') {
    const command = typeof args === 'object' && args !== null && 'command' in args
      ? args.command
      : undefined
    return !isReadOnlyBash(command)
  }
  if (toolName === 'pwsh' || toolName === 'terminal_send') return true
  return false
}
