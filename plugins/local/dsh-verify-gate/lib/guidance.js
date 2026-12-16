/**
 * The one system-prompt paragraph this plugin contributes. It is static and
 * byte-stable, so it costs nothing in prompt-cache invalidation while enabled.
 *
 * @module dsh-verify-gate/guidance
 */

/** Prompt section name. */
export const GUIDANCE_SECTION = 'verify-gate:guidance'

/**
 * Placement in the system prompt. Late enough to read as an environment rule,
 * before the structured-output and harness-source sections.
 */
export const GUIDANCE_ORDER = 9850

/** Model-facing instruction text. */
export const GUIDANCE_TEXT = [
  '## Automatic verification',
  '',
  'If the project has configured or detected verification checks, the verify-gate plugin runs them',
  'before a turn that changed workspace files finishes. A failing check steers you with a',
  '`[verify-gate]` message containing its output; fix the failures and finish the turn again while',
  'attempts remain. When a message says no further automatic retry is allowed, stop editing for',
  'this attempt and report the remaining failures to the user instead. Checks that cannot run in',
  'this environment are skipped. Do not ask the user to run these checks.',
].join('\n')
