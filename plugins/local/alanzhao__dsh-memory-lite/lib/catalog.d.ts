/**
 * L0 catalog rendering and session-history tracking for the Unified Topic Vault.
 *
 * Supports two adaptive layouts transparently:
 *   1. Full expansion (when visible entries fit inside `index.maxTokens`)
 *   2. Adaptive Topic Map (preferences + hot topics expanded, remaining topics
 *      rendered as 1-line map entries inspectable via `read_memory("<topic>/")`)
 * @module dsh-memory-lite/src/catalog
 */
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { UserMessage } from '@deepseek-ai/dsh-session';
import { type CollapsedTopicNotice, type IndexEntry } from './types.js';
/** Producer-owned v4 source kind stamped on the catalog message. */
export declare const MEMORY_CATALOG_PLUGIN = "dsh-memory-lite";
export declare const MEMORY_CATALOG_SOURCE_KIND: "plugin:dsh-memory-lite";
/** Structured render inputs for one catalog publication. */
export interface RenderCatalogOptions {
    readonly entries: readonly IndexEntry[];
    readonly collapsedTopics?: readonly CollapsedTopicNotice[];
    readonly globalCharter?: string;
    readonly restricted?: boolean;
}
/**
 * Whether one message source is a memory catalog this plugin published.
 * Recognizes all three historical representations (pre-0.2.3, v3, v4).
 */
export declare function isMemoryCatalogSource(source: unknown): boolean;
/** The catalog message for this session's first publication. */
export declare function renderCatalogMessage(options: RenderCatalogOptions): UserMessage;
/** The catalog message when the index or trust level changed while an older catalog is visible. */
export declare function renderCatalogUpdate(options: RenderCatalogOptions): UserMessage;
/** Whether a published catalog text still matches the current rendering. */
export declare function isCurrentCatalogText(text: string, options: RenderCatalogOptions): boolean;
/** Latest catalog message this session published, plus its text while still on the visible surface. */
export declare function catalogHistory(agent: Agent): Promise<{
    published: boolean;
    visibleText?: string;
}>;
/** The catalog message already in the entering batch, if any. */
export declare function catalogMessage(messages: readonly UserMessage[]): {
    message: UserMessage;
    text: string;
} | undefined;
