/**
 * Toolchain helpers.
 *
 * Verification commands run through the Harness shell executor. On a Desktop
 * install the process PATH usually has no `node`/`npm`, while the app ships its
 * own Node + pnpm under `resources/runtime/primary-runtime/dependencies`. This
 * module locates that bundled toolchain (when present) so auto-detected Node
 * checks can still run, and exposes pure helpers that tests can inject.
 *
 * @module dsh-verify-gate/toolchain
 */

import { statSync } from 'node:fs'
import path from 'node:path'

/**
 * @param {string} file - candidate path.
 * @returns {boolean} whether it is a regular file.
 */
export function isFile(file) {
  try {
    return statSync(file).isFile()
  } catch {
    return false
  }
}

/**
 * Find an executable on a PATH string.
 *
 * @param {string} name - executable base name.
 * @param {string} [envPath] - PATH to search; defaults to the host process PATH.
 * @returns {string | undefined} the first match.
 */
export function findOnPath(name, envPath = process.env.PATH ?? '') {
  if (typeof name !== 'string' || name === '' || typeof envPath !== 'string') return undefined
  const dirs = envPath.split(path.delimiter).filter(Boolean)
  const exts = process.platform === 'win32' ? ['.cmd', '.exe', '.bat', ''] : ['']
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, name + ext)
      if (isFile(candidate)) return candidate
    }
  }
  return undefined
}

/**
 * Locate the Electron app's bundled Node and pnpm.
 *
 * @param {string | undefined} [resourcesPath] - Electron's resources directory.
 * @returns {{nodeExe: string, nodeDir: string, pnpmEntry?: string} | undefined}
 */
export function resolveBundledRuntime(resourcesPath = process.resourcesPath) {
  if (typeof resourcesPath !== 'string' || resourcesPath === '') return undefined
  const deps = path.join(resourcesPath, 'runtime', 'primary-runtime', 'dependencies')
  const nodeDir = path.join(deps, 'node', 'bin')
  const nodeExe = path.join(nodeDir, process.platform === 'win32' ? 'node.exe' : 'node')
  if (!isFile(nodeExe)) return undefined
  const pnpmEntry = path.join(deps, 'pnpm', 'bin', 'pnpm.mjs')
  return { nodeExe, nodeDir, pnpmEntry: isFile(pnpmEntry) ? pnpmEntry : undefined }
}

/**
 * Environment entries that put the bundled Node first on PATH so scripts
 * spawned by a package manager can find `node`.
 *
 * @param {{nodeDir: string} | undefined} [runtime]
 * @param {string} [envPath]
 * @returns {Record<string, string> | undefined}
 */
export function runtimePathEnv(runtime = resolveBundledRuntime(), envPath = process.env.PATH ?? '') {
  if (!runtime || typeof runtime.nodeDir !== 'string' || runtime.nodeDir === '') return undefined
  const segments = envPath.split(path.delimiter).filter(Boolean)
  if (segments.includes(runtime.nodeDir)) return undefined
  return { PATH: [runtime.nodeDir, ...segments].join(path.delimiter) }
}
