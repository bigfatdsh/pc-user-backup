/**
 * Checkpoint + audit document for one peer/session, persisted at
 * peers/{peer}/sessions/{session-id}.json. The checkpoint records the last
 * extracted log seq (resume gap-filling); the audit records each run's inputs
 * and outcome so extraction is reproducible from the session log.
 * @module dsh-memory-lite/src/extract/checkpoint
 */
export const CHECKPOINT_VERSION = 1;
/** Cap on retained audit entries per session, bounding file size. */
export const MAX_AUDIT_ENTRIES = 50;
export function emptyCheckpoint() {
    return { version: CHECKPOINT_VERSION, checkpoint: { seq: 0 }, digest: '', audit: [] };
}
/** Append an audit entry and advance the checkpoint; returns a new document. */
export function withRun(state, seq, entry) {
    const audit = [...state.audit, { ...entry, seq }];
    if (audit.length > MAX_AUDIT_ENTRIES)
        audit.splice(0, audit.length - MAX_AUDIT_ENTRIES);
    return { version: CHECKPOINT_VERSION, checkpoint: { seq }, digest: state.digest, audit };
}
/** Serialize the document for atomic write. */
export function renderCheckpoint(state) {
    return JSON.stringify(state, null, 2) + '\n';
}
/** Parse a persisted document; tolerant of malformed input (degrades to empty). */
export function parseCheckpoint(text) {
    try {
        const value = JSON.parse(text);
        if (typeof value !== 'object' || value === null)
            return emptyCheckpoint();
        const record = value;
        const checkpoint = record.checkpoint;
        const seq = typeof checkpoint?.seq === 'number' && Number.isSafeInteger(checkpoint.seq) ? checkpoint.seq : 0;
        const digest = typeof record.digest === 'string' ? record.digest : '';
        const audit = Array.isArray(record.audit) ? record.audit : [];
        return { version: CHECKPOINT_VERSION, checkpoint: { seq }, digest, audit: audit };
    }
    catch {
        return emptyCheckpoint();
    }
}
//# sourceMappingURL=checkpoint.js.map