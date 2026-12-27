/**
 * Trust-boundary evaluation, topic validation, and path glob matching.
 *
 * All privacy enforcement funnels through this module so L0 injection, the
 * five model-facing tools, and background extraction share one exact contract.
 * @module dsh-memory-lite/src/privacy
 */
import type { PrivacyConfig } from './config.js';
import { type TrustContext } from './types.js';
/**
 * Match a working directory against one path pattern (`~` expanded).
 * Supports exact paths, trailing `/**` (matches the directory itself and all
 * descendants, never sibling directories), `/**\/`, and single-segment `*`.
 *
 * On Windows (`platform === 'win32'`) matching is case-insensitive (drive letter
 * and directory names), backslashes and slashes are interchangeable, and a
 * drive-less pattern such as `/work/acme/**` matches that path on any drive.
 * A missed match fails open (the session is treated as unrestricted), so
 * these cases must not silently diverge from the Windows filesystem rules.
 * @param platform - defaults to `process.platform`; injectable for tests.
 */
export declare function matchPathPattern(cwd: string, pattern: string, platform?: NodeJS.Platform): boolean;
/** Whether a relative memory path or topic belongs to the configured private namespace. */
export declare function isPrivatePath(relPathOrTopic: string, namespace?: string): boolean;
/** Extract the topic prefix of a memory file path (everything before the filename). */
export declare function topicOfPath(relPath: string): string;
/**
 * Sanitize and validate a topic name.
 * Legal shapes:
 *   - Public topic: single segment (`infra`, `work`, `preferences`, `dev`)
 *   - Private topic: two segments under `namespace` (`private/health`, `private/finance`)
 * Rejects empty strings, `..`, leading slashes, bare `private` without subtopic,
 * or deeper nesting (> 2 segments).
 */
export declare function normalizeTopic(rawTopic: string, namespace?: string): string;
/** Unrestricted default trust context (used when privacy rules do not trigger). */
export declare const UNRESTRICTED_TRUST: TrustContext;
/** Evaluate the trust boundary for a session, tool execution, or extraction run. */
export declare function evaluateTrust(params: {
    readonly cwd?: string;
    readonly provider?: string;
    readonly extraProviders?: readonly (string | undefined)[];
    readonly privacy: PrivacyConfig;
}): TrustContext;
