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
/** Resolve the effective LLM provider for a session (preferredProvider first, then session header, else live default model). */
export function providerForSession(session, deps, preferredProvider) {
    if (typeof preferredProvider === 'string' && preferredProvider.trim() !== '')
        return preferredProvider.trim();
    const fromSession = session?.requestHeader?.()?.config?.provider;
    if (typeof fromSession === 'string' && fromSession.trim() !== '')
        return fromSession.trim();
    const fromDefault = deps.defaultModel?.()?.provider;
    if (typeof fromDefault === 'string' && fromDefault.trim() !== '')
        return fromDefault.trim();
    return undefined;
}
/** Evaluate the trust boundary for a session (optionally including extra provider IDs such as extraction LLM). */
export function trustForSession(session, deps, extraProviders = [], preferredProvider) {
    const config = deps.config();
    return evaluateTrust({
        cwd: session?.header?.cwd,
        provider: providerForSession(session, deps, preferredProvider),
        extraProviders,
        privacy: config.privacy,
    });
}
/** Evaluate the trust boundary for a tool execution (covers both current request provider and next-step selected provider). */
export function trustForExec(exec, deps) {
    const session = exec.agent?.session;
    const currentProvider = session?.requestHeader?.()?.config?.provider;
    const nextProvider = exec.agent?.model?.current?.()?.provider;
    const preferredProvider = typeof currentProvider === 'string' && currentProvider.trim() !== ''
        ? currentProvider
        : nextProvider;
    return trustForSession(session, deps, [nextProvider], preferredProvider);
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