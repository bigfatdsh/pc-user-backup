/**
 * Configuration contracts for dsh-memory-lite v1.0 (Unified Topic Vault).
 * The schemastery `Config` validates the shape written in cordis.yml (every
 * field optional); `resolveConfig` performs explicit defaulting — the only
 * place defaults are applied.
 * @module dsh-memory-lite/src/config
 */
import z from '@deepseek-ai/schemastery';
/** Default memory root; `~` expands against the user's home. */
export declare const DEFAULT_MEMORY_ROOT = "~/.agent-memory";
/** Default cap on L0 catalog size, in approximate tokens. */
export declare const DEFAULT_INDEX_MAX_TOKENS = 3500;
/** Default fraction of post-preferences budget given to expanded hot topics when collapsing. */
export declare const DEFAULT_HOT_BUDGET_RATIO = 0.7;
/** Default session-header indicator slot order (ascending; -1 sits left of the built-in "Session log" capsule). */
export declare const DEFAULT_HEADER_ORDER = -1;
/** One optional safety-net path rule forcing writes/extractions under `pattern` into a private topic. */
export interface PrivatePathRule {
    /** Path glob pattern (~ expanded), e.g. `~/Documents/health/**`. */
    pattern: string;
    /** Target private topic, e.g. `private/health`. */
    topic: string;
}
/** Trust-boundary configuration guarding the `private/` namespace. */
export interface PrivacyConfig {
    /** Top-level namespace for sensitive memories (plain segment). Defaults to `'private'`. */
    namespace: string;
    /** One-click privacy shield (e.g. screen sharing / demos): hides `private/` everywhere. Defaults to false. */
    hidePrivate: boolean;
    /** LLM provider IDs that must never receive or access `private/` memories (e.g. corporate gateways). */
    restrictedProviders: string[];
    /** Path patterns (~ expanded) where `private/` memories are hidden (e.g. corporate work directories). */
    restrictedPaths: string[];
    /** Optional safety-net rules: writes/extractions from matching directories are forced into `private/<subtopic>`. */
    privatePaths: PrivatePathRule[];
}
/** L0 catalog sizing and adaptive collapse tuning. */
export interface IndexConfig {
    /** Approximate token cap for the L0 catalog. Under cap = full expansion; over cap = adaptive Topic Map. Defaults to 3500. */
    maxTokens: number;
    /** Index sort order; `mtime` newest-first is the only supported value. Defaults to `mtime`. */
    sortBy: 'mtime';
    /** Share of remaining token budget allocated to expanded hot topics in adaptive map mode (0.2–0.9). Defaults to 0.7. */
    hotBudgetRatio: number;
}
/** Tool-side switches. */
export interface ToolsConfig {
    /** Reserved; the tool schemas are minimal by construction. Defaults to true. */
    schemaMinimal: boolean;
}
/** Browser-side indicator options. */
export interface UiConfig {
    /** Render order of the memory status indicator in the session-header utilities slot. Defaults to -1. */
    headerOrder: number;
}
/** Retention for a memory file's History section and its full-snapshot archive. */
export interface HistoryConfig {
    /** Newest History entries kept per file (one line each); 0 drops History entirely. Defaults to 5. */
    maxEntries: number;
    /** Max characters per History line; longer lines are cut with an ellipsis. Defaults to 240. */
    entryMaxChars: number;
    /** Full pre-change snapshots kept per file under `<root>/.history/`; 0 disables archiving. Defaults to 5. */
    archiveKeep: number;
}
/** Extraction model selection: an explicit route wins; empty = the global default model (agent-default-model). */
export interface ExtractionLlmConfig {
    /** Combined "provider/model" route, e.g. 'claude-official/claude-haiku-5-5'. Empty = global default. */
    route?: string;
    /** Adapter-owned reasoning effort id (e.g. 'low'); empty = follow the global default selection. */
    reasoningEffort?: string;
    /** Legacy provider key; superseded by route. */
    provider?: string;
    /** Legacy model id; superseded by route. */
    model?: string;
}
/** Background implicit extraction (channel B). */
export interface ExtractionConfig {
    /** incremental | explicit_only | off. Defaults to incremental. */
    mode: 'incremental' | 'explicit_only' | 'off';
    /** New in-scope conversation messages >= this count triggers an extraction. Defaults to 50. */
    windowTurns: number;
    /** Idle minutes before the remaining window is extracted. Defaults to 30. */
    idleTimeoutMin: number;
    /** Max messages fed to the extraction LLM per run. Defaults to 20. */
    maxMessages: number;
    /** Which event kinds count toward windowTurns and feed the extraction window. Defaults to ['user','assistant']. */
    messageScope: ('user' | 'assistant' | 'tool_result')[];
    /** Per tool/result content truncation before feeding the LLM. Defaults to 2048. */
    toolResultMaxBytes: number;
    /** Carry the rolling session digest. Defaults to true. */
    includeDigest: boolean;
    /** Search existing memories for dedup/contradiction. Defaults to true. */
    dedup: boolean;
    /** Extraction model selection; empty route = the global default model (agent-default-model). */
    llm: ExtractionLlmConfig;
    /** agent/turn-stopping backstop trigger. Defaults to true. */
    turnStoppingTrigger: boolean;
    /** session/flush last-resort trigger. Defaults to true. */
    flushTrigger: boolean;
    /** Minimum unextracted messages for a turn-boundary run. Defaults to 5. */
    minTurnExtract: number;
    /** Debounce window for turn-boundary extraction, ms. Defaults to 30000. */
    turnDebounceMs: number;
    /** Write audit entries to `<root>/sessions/{id}.json`. Defaults to true. */
    auditLog: boolean;
    /** Global cap on concurrent extraction LLM requests. Defaults to 1. */
    maxConcurrentRequests: number;
    /** On a failed JSON parse, one cheap repair call re-asks the model for valid JSON. Defaults to true. */
    parseRetry: boolean;
    /** Before merge/update lands on an existing file, run a line-targeted reconcile pass. Defaults to true. */
    reconcile: boolean;
    /** Byte budget for the numbered Current shown to the reconcile call; larger files fall back to append. Defaults to 24576. */
    reconcileMaxBytes: number;
}
/** How far an organize run may go to check memories against reality. */
export type OrganizeVerification = 'off' | 'local' | 'remote';
/** User-triggered memory tidying (`organize_memory`). */
export interface OrganizeConfig {
    /** off = text only; local = files and commands on this machine; remote = also read-only access to remote systems. Defaults to local. */
    verification: OrganizeVerification;
    /** Free-form user rules handed verbatim to the organizing session (reachable hosts, forbidden probes, …). Defaults to ''. */
    instructions: string;
}
/** Raw plugin configuration as written in cordis.yml; every field optional. */
export interface MemoryConfig {
    root?: string;
    privacy?: Partial<PrivacyConfig>;
    index?: Partial<IndexConfig>;
    tools?: Partial<ToolsConfig>;
    extraction?: Partial<ExtractionConfig>;
    history?: Partial<HistoryConfig>;
    organize?: Partial<OrganizeConfig>;
    ui?: Partial<UiConfig>;
}
/** Fully defaulted configuration after {@link resolveConfig}. */
export interface ResolvedConfig {
    /** Absolute, `~`-expanded memory root. */
    root: string;
    privacy: PrivacyConfig;
    index: IndexConfig;
    tools: ToolsConfig;
    extraction: ExtractionConfig;
    history: HistoryConfig;
    organize: OrganizeConfig;
    ui: UiConfig;
}
/** Validate the plugin configuration shape. Unknown keys are tolerated for forward compatibility. */
export declare const Config: z<MemoryConfig>;
/**
 * Recursively unwrap Schemastery / Cosmokit `.volatile()` reference objects
 * ({ get(): T }) into plain values.
 */
export declare function unwrapConfig<T>(obj: T): T;
/** Normalize and default a raw configuration; throws on invalid values. */
export declare function resolveConfig(rawConfig?: MemoryConfig): ResolvedConfig;
