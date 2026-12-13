/**
 * Catalog-summary primitives shared by the tools, the store, and implicit
 * extraction: the `⚠stale` marker, the keep-or-rewrite verdict, and the
 * parser that normalizes a model-supplied summary field into a verdict.
 * @module dsh-memory-lite/src/summary
 */
/** Marker appended to an index summary whose file body changed without a confirmed re-judgement. */
export declare const STALE_MARK = " \u26A0stale";
/** Longest catalog summary kept, in characters (longer ones are cut to 159 + `…`). */
export declare const SUMMARY_MAX_CHARS = 160;
/** An explicit judgement of the catalog summary after a body change: keep it, or replace it. */
export type SummaryVerdict = {
    readonly kind: 'keep';
} | {
    readonly kind: 'set';
    readonly text: string;
};
/** Remove a trailing {@link STALE_MARK} (if any) from a summary. */
export declare function stripStale(summary: string): string;
/** Whether a summary carries the trailing {@link STALE_MARK}. */
export declare function isStale(summary: string): boolean;
/**
 * Normalize a model-supplied `summary` field into a verdict. `keep` (any case)
 * or `=` keeps the current summary; any other non-empty string becomes the new
 * one (whitespace flattened, a trailing stale marker stripped, long text cut).
 * Empty or non-string input yields `undefined` ("no judgement given").
 */
export declare function parseSummaryField(value: unknown): SummaryVerdict | undefined;
