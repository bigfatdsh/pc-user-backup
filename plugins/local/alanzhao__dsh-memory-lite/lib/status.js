/**
 * Memory health tracker for the sidebar indicator (Phase: indicator v1).
 *
 * A single "last event" decides the light: the most recent extraction run
 * outcome (fed by recordRun) or an unexpected pipeline exception (fed by the
 * runExtraction catch). No state machine, no file reads — "no data yet" is
 * simply green (not an error, not disabled).
 * @module dsh-memory-lite/src/status
 */
/** Run outcomes that count as healthy (green). Everything else is an error. */
const OK_OUTCOMES = new Set([
    'create',
    'merge',
    'update',
    'patch',
    'noop',
    'skip',
    'parse-error-recovered',
]);
/** Create the tracker; one instance per plugin apply (process lifetime). */
export function createStatusTracker() {
    let last = null;
    return {
        reportRun(outcome, note, decision) {
            last = {
                at: Date.now(),
                ok: OK_OUTCOMES.has(outcome),
                outcome: decision ?? outcome,
                note,
            };
        },
        reportError(note) {
            last = { at: Date.now(), ok: false, outcome: 'error', note };
        },
        snapshot(mode) {
            return {
                mode,
                last,
                status: mode === 'incremental' ? (last === null || last.ok ? 'ok' : 'error') : 'disabled',
            };
        },
    };
}
//# sourceMappingURL=status.js.map