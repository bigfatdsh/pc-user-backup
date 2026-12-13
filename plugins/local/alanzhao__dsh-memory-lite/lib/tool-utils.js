/**
 * Shared helpers for memory tools, catalog injection, and trust evaluation.
 * @module dsh-memory-lite/src/tool-utils
 */
import { evaluateTrust } from './privacy.js';
/** Reject calls from subagent sessions (locked decision). */
export function assertNotSubagent(exec) {
    if (exec.agent?.session.header.origin === 'subagent') {
        throw new Error('memory tools are not available to subagent sessions');
    }
}
/** Resolve the effective LLM provider for a session (session header first, else live default model). */
export function providerForSession(session, deps) {
    const fromSession = session?.requestHeader?.()?.config?.provider;
    if (typeof fromSession === 'string' && fromSession.trim() !== '')
        return fromSession.trim();
    const fromDefault = deps.defaultModel?.()?.provider;
    if (typeof fromDefault === 'string' && fromDefault.trim() !== '')
        return fromDefault.trim();
    return undefined;
}
/** Evaluate the trust boundary for a session (optionally including extra provider IDs such as extraction LLM). */
export function trustForSession(session, deps, extraProviders = []) {
    const config = deps.config();
    return evaluateTrust({
        cwd: session?.header?.cwd,
        provider: providerForSession(session, deps),
        extraProviders,
        privacy: config.privacy,
    });
}
/** Evaluate the trust boundary for a tool execution. */
export function trustForExec(exec, deps) {
    return trustForSession(exec.agent?.session, deps);
}
/** Current session cwd for a tool execution, if any. */
export function cwdForExec(exec) {
    return exec.agent?.session.header.cwd;
}
/** Render the `Index summary:` line shared by the write tools. */
export function renderSummaryLine(summary) {
    return summary.action === 'kept'
        ? `Index summary: kept «${summary.after}»`
        : `Index summary: «${summary.before ?? '(none)'}» → «${summary.after}»`;
}
//# sourceMappingURL=tool-utils.js.map