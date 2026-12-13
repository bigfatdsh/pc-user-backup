/**
 * Adaptive L0 catalog injection (`agent/pre-step` waterfall listener).
 *
 * - Evaluates the live trust boundary (hidePrivate / restrictedProviders /
 *   restrictedPaths) on every step so switching into a restricted context
 *   immediately scrubs `private/` from the catalog.
 * - Uses two adaptive modes within `index.maxTokens`:
 *     1. Full mode: every visible topic expanded when total tokens fit.
 *     2. Adaptive Topic Map mode: `preferences` always expanded, hot topics
 *        (from `TopicAffinityStore`, pinned once per session to preserve KV
 *        prompt cache) expanded up to `hotBudgetRatio`, remaining topics
 *        collapsed into 1-line map entries.
 * @module dsh-memory-lite/src/inject
 */
import type { Context } from '@deepseek-ai/cordis';
import type { PreStepDecision } from '@deepseek-ai/dsh-agent';
import type { UserMessage } from '@deepseek-ai/dsh-session';
import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
import { type CollapsedTopicNotice, type IndexEntry } from './types.js';
import { type MemoryDeps } from './tool-utils.js';
/** Inputs to the catalog decision; all derived state is resolved by the caller. */
export interface CatalogDecisionParams {
    readonly decision: PreStepDecision;
    readonly history: {
        readonly published: boolean;
        readonly visibleText?: string;
    };
    readonly existing: {
        readonly message: UserMessage;
        readonly text: string;
    } | undefined;
    readonly entries: readonly IndexEntry[];
    readonly collapsedTopics?: readonly CollapsedTopicNotice[];
    readonly globalCharter?: string;
    readonly restricted?: boolean;
}
/** Planned L0 layout produced by {@link planCatalogLayout}. */
export interface CatalogLayout {
    readonly expanded: readonly IndexEntry[];
    readonly collapsed: readonly CollapsedTopicNotice[];
}
/**
 * Plan the adaptive L0 layout within `maxTokens`:
 * - If all visible entries fit in budget, expand everything (zero extra tool calls).
 * - Otherwise:
 *     1. Always expand `preferences` (up to remaining budget).
 *     2. Rank remaining topics by `hotTopics` affinity first, then index recency order.
 *     3. Expand hot topics within `hotBudgetRatio` of the post-preferences budget
 *        (reserving room so every remaining topic still fits as a 1-line map entry).
 *     4. Collapse the rest into 1-line Topic Map notices.
 */
export declare function planCatalogLayout(entries: readonly IndexEntry[], maxTokens: number, hotTopics?: readonly string[], hotBudgetRatio?: number): CatalogLayout;
/**
 * Decide how the entering batch should carry the memory catalog:
 * publish on first sight, replace or drop a stale in-batch catalog, republish
 * after compaction or trust change, and publish nothing for an empty vault.
 */
export declare function applyCatalogDecision(params: CatalogDecisionParams): PreStepDecision;
/** Register the pre-step catalog injector for the lifetime of `ctx`. */
export declare function applyMemoryCatalogInjection(ctx: Context, deps: MemoryDeps, readTool: ToolDefinition): void;
