/**
 * dsh-verify-gate — automatic verification gate for DeepSeek Harness.
 *
 * The Host plugin listens for the moment a model turn is about to close. If the
 * turn changed workspace files, it runs the project's verification checks
 * (explicitly configured, from `.dsh-verify.json`, or auto-detected), and when
 * a check fails it steers the same turn with a compact diagnostic notice so the
 * model fixes the failure before it finishes.
 *
 * Only public Cordis / Harness contracts are used. The plugin imports no
 * `@deepseek-ai/*` runtime package, so it loads in any profile as a plain
 * Host bundle.
 *
 * @module dsh-verify-gate
 */

import { Config, resolveConfig } from './lib/schema.js'
import { install } from './lib/plugin.js'

/** Cordis plugin name. */
export const name = 'verify-gate'

/** Validated configuration schema (Standard Schema v1). */
export { Config }

/**
 * Cordis entry point.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx - the plugin context.
 * @param {unknown} rawConfig - the row's `config` mapping.
 */
export function apply(ctx, rawConfig) {
  install(ctx, resolveConfig(rawConfig))
}
