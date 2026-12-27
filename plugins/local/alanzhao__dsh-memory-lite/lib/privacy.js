/**
 * Trust-boundary evaluation, topic validation, and path glob matching.
 *
 * All privacy enforcement funnels through this module so L0 injection, the
 * five model-facing tools, and background extraction share one exact contract.
 * @module dsh-memory-lite/src/privacy
 */
import { posix, win32 } from 'node:path';
import { expandHomePath } from '@deepseek-ai/dsh-home-paths';
import { DEFAULT_PRIVATE_NAMESPACE } from './types.js';
/** Normalize a filesystem path or pattern for matching (~ expanded, resolved, forward slashes). */
function normalizeMatchPath(raw, platform) {
    const expanded = expandHomePath(raw.trim());
    const api = platform === 'win32' ? win32 : posix;
    return api.resolve(expanded).replaceAll('\\', '/');
}
/** A Windows path rooted at `\` or `/` but with no drive letter or UNC prefix (e.g. `/work/acme/**`). */
function isDrivelessWindowsPath(path) {
    return /^[\\/](?![\\/])/.test(path);
}
/** Escape regex metacharacters except `*`. */
function escapeRegexExceptStar(text) {
    return text.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
}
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
export function matchPathPattern(cwd, pattern, platform = process.platform) {
    const win = platform === 'win32';
    const expandedPattern = expandHomePath(pattern.trim());
    const driveless = win && isDrivelessWindowsPath(expandedPattern);
    let normCwd = normalizeMatchPath(cwd, platform);
    let normPattern;
    if (driveless) {
        normPattern = posix.normalize(expandedPattern.replaceAll('\\', '/')).replace(/(.)\/+$/, '$1');
        normCwd = normCwd.replace(/^[A-Za-z]:(?=\/)/, '');
    }
    else {
        normPattern = normalizeMatchPath(pattern, platform);
    }
    if (!normPattern.includes('*')) {
        return win ? normCwd.toLowerCase() === normPattern.toLowerCase() : normCwd === normPattern;
    }
    const trailingGlobstar = normPattern.endsWith('/**');
    const core = trailingGlobstar ? normPattern.slice(0, -3) : normPattern;
    const escaped = escapeRegexExceptStar(core).replace(/\/\*\*\/|\*\*|\*/g, (token) => {
        if (token === '/**/')
            return '(?:/.*)?/';
        if (token === '**')
            return '.*';
        return '[^/]*';
    });
    const suffix = trailingGlobstar ? '(?:/.*)?' : '';
    return new RegExp(`^${escaped}${suffix}$`, win ? 'i' : '').test(normCwd);
}
/** Whether a relative memory path or topic belongs to the configured private namespace. */
export function isPrivatePath(relPathOrTopic, namespace = DEFAULT_PRIVATE_NAMESPACE) {
    // Case-insensitive on purpose: `Private/` is the same directory on macOS and Windows, and hiding too much is the safe side.
    const cleaned = relPathOrTopic.replace(/^\/+|\/+$/g, '').toLowerCase();
    const ns = namespace.toLowerCase();
    return cleaned === ns || cleaned.startsWith(ns + '/');
}
/** Extract the topic prefix of a memory file path (everything before the filename). */
export function topicOfPath(relPath) {
    const cleaned = relPath.replace(/^\/+|\/+$/g, '');
    const lastSlash = cleaned.lastIndexOf('/');
    return lastSlash <= 0 ? '' : cleaned.slice(0, lastSlash);
}
/**
 * Sanitize and validate a topic name.
 * Legal shapes:
 *   - Public topic: single segment (`infra`, `work`, `preferences`, `dev`)
 *   - Private topic: two segments under `namespace` (`private/health`, `private/finance`)
 * Rejects empty strings, `..`, leading slashes, bare `private` without subtopic,
 * or deeper nesting (> 2 segments).
 */
export function normalizeTopic(rawTopic, namespace = DEFAULT_PRIVATE_NAMESPACE) {
    const trimmed = rawTopic.trim().replace(/^\/+|\/+$/g, '');
    if (trimmed === '' || trimmed.includes('\\')) {
        throw new Error(`invalid topic: ${JSON.stringify(rawTopic)}`);
    }
    const segments = trimmed.split('/');
    if (segments.some(seg => seg === '' || seg === '.' || seg === '..')) {
        throw new Error(`invalid topic path segments: ${JSON.stringify(rawTopic)}`);
    }
    const sanitizeSeg = (seg) => {
        const clean = seg
            .toLowerCase()
            .normalize('NFKD')
            .replace(/[^\p{L}\p{N}._-]+/gu, '-')
            .replace(/^-+|-+$/g, '');
        if (clean === '' || clean === '.' || clean === '..') {
            throw new Error(`invalid topic segment: ${JSON.stringify(seg)}`);
        }
        return clean.slice(0, 48);
    };
    if (segments.length === 1) {
        const seg = sanitizeSeg(segments[0]);
        if (seg === namespace) {
            throw new Error(`private topic must include a subtopic, e.g. ${namespace}/health`);
        }
        return seg;
    }
    if (segments.length === 2 && segments[0] === namespace) {
        return `${namespace}/${sanitizeSeg(segments[1])}`;
    }
    throw new Error(`topic must be "<topic>" or "${namespace}/<subtopic>", got ${JSON.stringify(rawTopic)}`);
}
/** Unrestricted default trust context (used when privacy rules do not trigger). */
export const UNRESTRICTED_TRUST = { restricted: false };
/** Evaluate the trust boundary for a session, tool execution, or extraction run. */
export function evaluateTrust(params) {
    const { cwd, provider, extraProviders = [], privacy } = params;
    if (privacy.hidePrivate) {
        return { restricted: true, reason: 'hidePrivate' };
    }
    const providersToCheck = [provider, ...extraProviders]
        .map(p => (typeof p === 'string' ? p.trim() : ''))
        .filter(Boolean);
    for (const p of providersToCheck) {
        if (privacy.restrictedProviders.includes(p)) {
            return { restricted: true, reason: 'provider' };
        }
    }
    if (cwd !== undefined && cwd !== '') {
        for (const pattern of privacy.restrictedPaths) {
            if (matchPathPattern(cwd, pattern)) {
                return { restricted: true, reason: 'path' };
            }
        }
        for (const rule of privacy.privatePaths) {
            if (matchPathPattern(cwd, rule.pattern)) {
                return { restricted: false, forcedPrivateTopic: rule.topic };
            }
        }
    }
    return UNRESTRICTED_TRUST;
}
//# sourceMappingURL=privacy.js.map