#!/usr/bin/env node
/**
 * Real Cordis runtime probe for the host half.
 *
 * Applies the shipped `index.js` through the real `@deepseek-ai/cordis`
 * Context and the real `@deepseek-ai/dsh-session-projection` registry, then
 * verifies:
 *
 *   1. `ctx.sessionProjections.register` is reached and the projection key is
 *      present in `summaryKeys()`;
 *   2. the registered definition can be read through a real registration
 *      handle (`stateOf`), using a minimal `sessionData` stub;
 *   3. disposing the Cordis plugin fiber removes the projection key.
 *
 * The Cordis + session-projection packages are extracted from the installed
 * DSH `app.asar` to a temp directory (or a caller-provided node_modules dir).
 * This is a lifecycle probe, not a replacement for the fake-harness behaviour
 * tests; the `sessionData` peer is a stub because no session log is created.
 *
 *   node tools/cordis-probe.mjs [cordis-node_modules-dir]
 */
import { existsSync, mkdtempSync, mkdirSync, openSync, readFileSync, readSync, closeSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

const CORDIS_PACKAGES = [
  ['dsh', 'node_modules', '@deepseek-ai', 'cordis'],
  ['dsh', 'node_modules', '@deepseek-ai', 'cosmokit'],
  ['dsh', 'node_modules', '@deepseek-ai', 'dsh-session-projection'],
  ['dsh', 'node_modules', '@deepseek-ai', 'dsh-session'],
  ['dsh', 'node_modules', '@deepseek-ai', 'dsh-brand'],
  ['dsh', 'node_modules', '@deepseek-ai', 'dsh-util-values'],
  ['dsh', 'node_modules', '@standard-schema', 'spec'],
]

function defaultAsar() {
  if (process.env.DSH_APP_ASAR) return process.env.DSH_APP_ASAR
  const candidate = '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar'
  return existsSync(candidate) ? candidate : undefined
}

function openAsar(archive) {
  const fd = openSync(archive, 'r')
  const sizeBuf = Buffer.alloc(16)
  if (readSync(fd, sizeBuf, 0, 16, 0) < 16) throw new Error('app.asar header is truncated')
  const headerSize = sizeBuf.readUInt32LE(4)
  const pickle = Buffer.alloc(headerSize)
  if (readSync(fd, pickle, 0, headerSize, 8) < headerSize) throw new Error('app.asar header is truncated')
  const jsonLength = pickle.readUInt32LE(4)
  const header = JSON.parse(pickle.subarray(8, 8 + jsonLength).toString('utf8'))
  return { fd, header, base: 8 + headerSize }
}

function extract(archive, relParts, target) {
  const { fd, header, base } = archive
  let node = header
  for (const part of relParts) {
    node = node?.files?.[part]
    if (node === undefined) throw new Error(`app.asar is missing ${relParts.join('/')}`)
  }
  const walk = (entry, currentParts, destination) => {
    if (entry.files !== undefined) {
      mkdirSync(destination, { recursive: true })
      for (const [name, child] of Object.entries(entry.files)) {
        walk(child, [...currentParts, name], join(destination, name))
      }
      return
    }
    if (entry.link !== undefined) return
    mkdirSync(dirname(destination), { recursive: true })
    const buf = Buffer.alloc(entry.size)
    readSync(fd, buf, 0, entry.size, base + Number(entry.offset))
    writeFileSync(destination, buf)
  }
  walk(node, relParts, target)
}

/**
 * Run the real-Cordis probe.
 * @param options - `{ nodeModules?: string }`; when omitted, packages are
 *   extracted from the installed DSH `app.asar` into a temporary directory.
 */
export async function probeCordis(options = {}) {
  let temp = null
  let nodeModules = options.nodeModules
  if (nodeModules === undefined) {
    const archivePath = options.appAsar ?? defaultAsar()
    if (archivePath === undefined || !existsSync(archivePath)) {
      throw new Error('cannot locate DSH app.asar (set DSH_APP_ASAR or pass a cordis node_modules dir)')
    }
    temp = mkdtempSync(join(tmpdir(), 'dsh-task-progress-cordis-'))
    nodeModules = join(temp, 'node_modules')
    const archive = openAsar(archivePath)
    try {
      for (const parts of CORDIS_PACKAGES) {
        extract(archive, parts, join(nodeModules, ...parts.slice(2)))
      }
    } finally {
      closeSync(archive.fd)
    }
  }

  try {
    const { Context } = await import(pathToFileURL(join(nodeModules, '@deepseek-ai/cordis/lib/index.js')).href)
    const { SessionProjectionRegistry } = await import(
      pathToFileURL(join(nodeModules, '@deepseek-ai/dsh-session-projection/lib/index.js')).href
    )
    const host = await import(pathToFileURL(join(ROOT, 'index.js')).href)

    const root = new Context()
    const registeredKeys = []
    root.provide('sessionData', {
      register(definition) {
        registeredKeys.push(definition.key)
        const start = definition.init({}, 0)
        const ended = definition.apply(
          definition.apply(start, { type: 'turn/start', time: 1_000, data: { turn: 1 } }),
          { type: 'turn/end', time: 5_000, data: { turn: 1, reason: { kind: 'completed' } } },
        )
        const handle = {
          async dispose() {},
          stateOf: () => ended,
          readerFor: () => () => ended,
        }
        // Cordis effect arrays accept functions; DSH's SessionData.register
        // returns a callable, thenable disposer resolving to this handle.
        return Object.assign(function release() {}, {
          then: (onFulfilled, onRejected) => Promise.resolve(handle).then(onFulfilled, onRejected),
          catch: (onRejected) => Promise.resolve(handle).catch(onRejected),
          finally: (onFinally) => Promise.resolve(handle).finally(onFinally),
        })
      },
    })

    await root.plugin(SessionProjectionRegistry)
    const keysBefore = [...root.sessionProjections.summaryKeys()]
    const fiber = root.plugin(host)
    await fiber
    const keysAfterApply = [...root.sessionProjections.summaryKeys()]

    // Read through a real registry registration handle (shares the same key).
    const handle = await root.sessionProjections.register(host.createTaskProgressProjection())
    const state = handle.stateOf({})
    await handle.dispose()

    await fiber.dispose()
    const keysAfterDispose = [...root.sessionProjections.summaryKeys()]
    await root.fiber.dispose()

    return {
      registeredKeys,
      keysBefore,
      keysAfterApply,
      keysAfterDispose,
      state,
      registered: keysAfterApply.includes(host.PROJECTION_KEY),
      unregistered: !keysAfterDispose.includes(host.PROJECTION_KEY),
    }
  } finally {
    if (temp !== null) rmSync(temp, { recursive: true, force: true })
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const arg = process.argv[2]
  const result = await probeCordis(arg === undefined ? {} : { nodeModules: arg })
  const ok = result.registered
    && result.unregistered
    && result.registeredKeys.includes('taskProgressTurn')
    && result.state?.endedCount === 1
    && result.state?.lastKind === 'completed'
  console.log(JSON.stringify({
    ok,
    registeredKeys: result.registeredKeys,
    keysBefore: result.keysBefore,
    keysAfterApply: result.keysAfterApply,
    keysAfterDispose: result.keysAfterDispose,
    read: { endedCount: result.state?.endedCount, lastKind: result.state?.lastKind },
  }, null, 2))
  process.exit(ok ? 0 : 1)
}
