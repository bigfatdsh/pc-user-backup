/**
 * Pure text analysis for organizing: signals that a file deserves attention,
 * and the literals that would disappear with a rewrite. No model involved.
 * @module dsh-memory-lite/src/organize/analyze
 */
export declare const LARGE_FILE_BYTES: number;
export declare const LONG_LINE_CHARS = 400;
export interface FileSignals {
    readonly score: number;
    readonly signals: readonly string[];
}
/** Meaningful Current lines as comparison keys. */
export declare function currentKeys(text: string): string[];
/** Rank a file by objective symptoms; score 0 means nothing stands out. */
export declare function analyzeFile(text: string, meta: {
    readonly indexed: boolean;
    readonly stale: boolean;
}): FileSignals;
/** Literals (code spans, URLs, paths, IPs, versions, dates) of `before` that no longer occur in `after`. */
export declare function lostLiterals(before: string, after: string): string[];
