/**
 * Shared helpers for memory tools, catalog injection, and trust evaluation.
 * @module dsh-memory-lite/src/tool-utils
 */
import type { ToolExecution } from '@deepseek-ai/dsh-tools';
import type { ResolvedConfig } from './config.js';
import type { MemoryStore } from './memory-store.js';
import type { TopicAffinityStore } from './affinity.js';
import type { OrganizeEngine } from './organize/engine.js';
import type { TrustContext } from './types.js';
/** Minimal session view needed for trust and affinity resolution. */
export interface SessionContextLike {
    readonly id?: string;
    readonly header?: {
        readonly cwd?: string;
        readonly origin?: string;
    };
    requestHeader?(): {
        readonly config?: {
            readonly provider?: string;
            readonly model?: string;
        };
    } | undefined;
}
/** Dependencies closed over by the tools, injector, and extractor. */
export interface MemoryDeps {
    readonly config: () => ResolvedConfig;
    readonly store: MemoryStore;
    readonly affinity?: TopicAffinityStore;
    readonly organize?: OrganizeEngine;
    /** Live global default model selection (agent-default-model). */
    readonly defaultModel?: () => {
        readonly provider: string;
        readonly model: string;
        readonly reasoningEffort?: string;
    };
}
/** Reject calls from subagent sessions (locked decision). */
export declare function assertNotSubagent(exec: ToolExecution): void;
/** Resolve the effective LLM provider for a session (preferredProvider first, then session header, else live default model). */
export declare function providerForSession(session: SessionContextLike | undefined, deps: Pick<MemoryDeps, 'defaultModel'>, preferredProvider?: string): string | undefined;
/** Evaluate the trust boundary for a session (optionally including extra provider IDs such as extraction LLM). */
export declare function trustForSession(session: SessionContextLike | undefined, deps: Pick<MemoryDeps, 'config' | 'defaultModel'>, extraProviders?: readonly (string | undefined)[], preferredProvider?: string): TrustContext;
/** Evaluate the trust boundary for a tool execution (covers both current request provider and next-step selected provider). */
export declare function trustForExec(exec: ToolExecution, deps: Pick<MemoryDeps, 'config' | 'defaultModel'>): TrustContext;
/** Current session cwd for a tool execution, if any. */
export declare function cwdForExec(exec: ToolExecution): string | undefined;
/** Render the `Index summary:` line shared by the write tools. */
export declare function renderSummaryLine(summary: {
    before?: string;
    after: string;
    action: 'kept' | 'changed';
}): string;
