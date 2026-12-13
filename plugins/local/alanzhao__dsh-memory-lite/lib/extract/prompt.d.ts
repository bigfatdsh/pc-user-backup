/**
 * Extraction prompt assembly for the Unified Topic Vault (v1.0).
 * @module dsh-memory-lite/src/extract/prompt
 */
export interface GrepHitLike {
    readonly path: string;
    readonly line: string;
}
export interface IndexEntryLike {
    readonly path: string;
    readonly summary: string;
}
export interface ExtractionSystemOptions {
    readonly restricted?: boolean;
    readonly privateNamespace?: string;
}
/** The system instruction given to the extraction model. */
export declare function extractionSystem(opts?: ExtractionSystemOptions): string;
/** The system instruction for the reconcile call that follows a merge/update on an existing file. */
export declare function reconcileSystem(): string;
/** The user turn for the reconcile call. */
export declare function buildReconcileUser(title: string, numbered: string, truncated: boolean, kind: 'create' | 'merge' | 'update', proposed: string, currentSummary?: string): string;
/** The system instruction for the re-summarize call that settles the catalog summary after a body change. */
export declare function summarySystem(): string;
/** The user turn for the re-summarize call. */
export declare function buildSummaryUser(title: string, current: string, oldSummary?: string, truncated?: boolean): string;
/** The user turn: digest + window + existing topics + memory index + grep hits. */
export declare function buildExtractionUser(digest: string | undefined, windowText: string, indexEntries: readonly IndexEntryLike[], grepHits: readonly GrepHitLike[], existingTopics?: readonly string[]): string;
