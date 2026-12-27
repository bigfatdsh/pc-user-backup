/**
 * Parse the extraction LLM's structured output into a concrete memory
 * mutation decision. Tolerates code fences, prose, full-width braces/quotes,
 * and broken-brace JSON; rejects anything outside the closed vocabulary.
 * @module dsh-memory-lite/src/extract/decision
 */
import type { PatchOp } from '../patch.js';
import { type SummaryVerdict } from '../summary.js';
export type ExtractionDecisionKind = 'create' | 'merge' | 'update' | 'skip';
export interface CreateDecision {
    readonly kind: 'create';
    /** Owning topic directory (e.g. `preferences`, `infra`, `work`, `private/health`). */
    readonly topic: string;
    readonly title: string;
    readonly content: string;
    /** The model's catalog-summary judgement; absent when it gave none (never an error). */
    readonly summaryVerdict?: SummaryVerdict;
}
export interface PathDecision {
    readonly kind: 'merge' | 'update';
    readonly path: string;
    readonly content: string;
    /** The model's catalog-summary judgement; only asked for on `update` (absent is never an error). */
    readonly summaryVerdict?: SummaryVerdict;
}
export interface SkipDecision {
    readonly kind: 'skip';
    readonly reason?: string;
}
export type ExtractionDecision = CreateDecision | PathDecision | SkipDecision;
export declare const DECISION_KINDS: readonly ExtractionDecisionKind[];
/** Extraction decisions never delete; `forget` stays a user-only tool. */
export declare const DECISION_ALLOWED: Set<string>;
/** Locate and parse the JSON object in the model's answer. */
export declare function parseDecision(text: string): ExtractionDecision;
/** The first balanced `{...}` region in the answer, or rebuilt from `"key": "value"` pairs. */
export declare function extractJsonObject(text: string): string;
/** Outcome of the reconcile call that follows a merge/update on an existing file. */
export type ReconcileDecision = {
    readonly kind: 'noop';
    readonly reason?: string;
} | {
    readonly kind: 'patch';
    readonly ops: readonly PatchOp[];
    readonly summaryVerdict?: SummaryVerdict;
};
/** Parse the reconcile model's answer (`noop` or `patch` with line-targeted ops). */
export declare function parseReconcile(text: string): ReconcileDecision;
/**
 * Parse the dedicated re-summarize answer (`{"summary":"keep"}` or
 * `{"summary":"..."}`). Throws when no usable verdict is present.
 */
export declare function parseSummaryAnswer(text: string): SummaryVerdict;
