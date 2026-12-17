/**
 * Implicit extraction (channel B): trigger wiring and the background extraction
 * job for the Unified Topic Vault.
 *
 * Enforces the dual trust boundary: if EITHER the session (cwd/provider) OR the
 * extraction LLM route is restricted, `private/` is completely withheld from
 * the extractor and any write targeting `private/` is dropped cleanly.
 * @module dsh-memory-lite/src/extract
 */
import type { Context } from '@deepseek-ai/cordis';
import type { MemoryStore } from '../memory-store.js';
import type { TrustContext } from '../types.js';
import { type MemoryDeps } from '../tool-utils.js';
import type { StatusTracker } from '../status.js';
import { type ExtractionDecision, type ReconcileDecision } from './decision.js';
import type { SummaryVerdict } from '../summary.js';
import { type CheckpointFile } from './checkpoint.js';
interface ExtractionState {
    pending: number;
    lastExtractAt: number | null;
    inFlight: boolean;
    checkpoint: CheckpointFile;
    idleDispose: (() => void) | null;
    cancel: (() => void) | null;
}
/** Minimal structural view of a session the extractor reads; real Sessions satisfy it. */
export interface ExtractionSessionLike {
    readonly id: string;
    readonly header: {
        readonly cwd?: string;
        readonly origin?: string;
    };
    readonly events?: readonly {
        readonly type: string;
        readonly seq: number;
        readonly data: unknown;
    }[];
    readEvents?(fromSeq?: number, toSeqExclusive?: number): Promise<readonly {
        readonly type: string;
        readonly seq: number;
        readonly data: unknown;
    }[]>;
    snapshotEvents?(fromSeq?: number, toSeqExclusive?: number): readonly {
        readonly type: string;
        readonly seq: number;
        readonly data: unknown;
    }[];
    requestHeader(): {
        readonly config?: {
            readonly provider?: string;
            readonly model?: string;
        };
    } | undefined;
}
/** Register the extraction channel for the lifetime of `ctx`. */
export declare function applyExtraction(ctx: Context, deps: MemoryDeps, tracker: StatusTracker): void;
/** One extraction run: window -> trust gate -> grep -> LLM -> reconcile -> checkpoint. */
export declare function extractOnce(session: ExtractionSessionLike, state: ExtractionState, ctx: Context, deps: MemoryDeps, signal: AbortSignal, tracker: StatusTracker): Promise<void>;
/** What the reconcile model is asked to fold into an existing file. */
export interface ReconcileRequest {
    readonly path: string;
    readonly title: string;
    readonly current: string;
    readonly kind: 'create' | 'merge' | 'update';
    readonly content: string;
    /** The file's current catalog summary (may carry `⚠stale`), when it has an index entry. */
    readonly summary?: string;
}
export type ReconcileAnswer = ReconcileDecision | {
    readonly kind: 'fallback';
    readonly reason: string;
};
/** What the re-summarize model is asked to judge after a body change. */
export interface ResummarizeRequest {
    readonly path: string;
    readonly title: string;
    /** The file's Current section as written (already includes the change). */
    readonly current: string;
    readonly oldSummary?: string;
}
export interface ApplyHooks {
    readonly reconcile?: (request: ReconcileRequest) => Promise<ReconcileAnswer>;
    /** Judge the catalog summary after a body change; `undefined` means "could not tell" (never throws). */
    readonly resummarize?: (request: ResummarizeRequest) => Promise<SummaryVerdict | undefined>;
    readonly trust?: TrustContext;
}
/** How the catalog summary was settled after a body write. */
export type SummaryOutcome = 'kept' | 'changed' | 'stale';
export interface AppliedDecision {
    readonly path: string | undefined;
    readonly applied: 'create' | 'merge' | 'update' | 'patch' | 'noop' | 'skip';
    readonly fallback?: string;
    /** Set whenever the body changed (or a new entry was written); absent for noop/skip. */
    readonly summary?: SummaryOutcome;
}
/** Apply one decision through the store (all writes go through the queue). */
export declare function applyDecision(store: MemoryStore, decision: ExtractionDecision, hooks?: ApplyHooks): Promise<string | undefined>;
/** Apply one decision and report how it landed, enforcing trust-boundary rules. */
export declare function applyDecisionDetailed(store: MemoryStore, decision: ExtractionDecision, hooks?: ApplyHooks): Promise<AppliedDecision>;
/** Light keyword heuristic: frequent Latin words and CJK characters. */
export declare function extractKeywords(text: string, max: number): string[];
export {};
