/**
 * Pure helpers for editing a memory's Current section: list-marker
 * normalisation, line-key comparison, and line-targeted patch operations.
 * No I/O here; {@link MemoryStore} wraps these with archive and write logic.
 * @module dsh-memory-lite/src/patch
 */
/** One edit against the numbered lines of a Current section (1-based). */
export type PatchOp = {
    readonly op: 'replace';
    readonly line: number;
    readonly content: string;
} | {
    readonly op: 'delete';
    readonly line: number;
} | {
    readonly op: 'insert';
    readonly after: number;
    readonly content: string;
} | {
    readonly op: 'append';
    readonly content: string;
};
/** A patch that cannot be applied safely; the target file is left untouched. */
export declare class PatchError extends Error {
    constructor(message: string);
}
/** Upper bound on operations in one patch (keeps a runaway answer bounded). */
export declare const MAX_PATCH_OPS = 20;
/** Replacing a line of at least this many characters with less than {@link MIN_REPLACE_RATIO} of its length is rejected. */
export declare const MIN_SHRINK_CHECK_CHARS = 120;
export declare const MIN_REPLACE_RATIO = 0.5;
/**
 * Turn free-form content into Current lines. Lines that already carry
 * structure (list marker, heading, quote, table row, code fence) or are
 * indented keep their shape; plain lines become `- ` bullets. Stacked bullet
 * markers (`- - x`) collapse to the first one, and lines holding nothing but
 * markers are dropped along with blank lines. This replaces the old "prefix
 * every line with `- `" rule that produced `- - -` nesting when the model
 * already wrote a list.
 */
export declare function bulletLines(content: string): string[];
/** Comparison key for a line: list markers (with or without trailing text) and surrounding whitespace removed. */
export declare function lineKey(line: string): string;
/** Prompt-ready numbered view of a Current section; blank lines are skipped but keep their numbers. */
export interface NumberedView {
    readonly text: string;
    /** True when lines were shortened to fit the byte budget. */
    readonly truncated: boolean;
}
/**
 * Render `current` as `N| line` rows. When the full text exceeds `maxBytes`
 * each line is shortened to 160 characters; when even that does not fit the
 * section is too large to reconcile and `undefined` is returned.
 */
export declare function numberedView(current: string, maxBytes: number): NumberedView | undefined;
/** Result of {@link applyPatch}. */
export interface PatchResult {
    readonly lines: string[];
    readonly replaced: number;
    readonly deleted: number;
    readonly added: number;
}
/**
 * Apply `ops` to the Current `lines`. Every line reference is validated
 * against the original numbering first. A patch that removes more than half of
 * the existing lines (and more than two) is rejected as a likely mistake.
 * `append` and `insert` lines already present in the section are skipped.
 */
export declare function applyPatch(lines: readonly string[], ops: readonly PatchOp[]): PatchResult;
