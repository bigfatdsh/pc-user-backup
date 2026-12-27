/**
 * Data contracts of an organize batch, as persisted in
 * `<root>/.organize/<batch>/manifest.json`.
 * @module dsh-memory-lite/src/organize/types
 */
export const ORGANIZE_KINDS = ['rewrite', 'merge', 'delete'];
export const CHANGE_TYPES = ['duplicate', 'verbose', 'conflict', 'outdated', 'incorrect'];
export const EVIDENCE_REQUIRED = new Set(['conflict', 'outdated', 'incorrect']);
//# sourceMappingURL=types.js.map