/**
 * Configuration contracts for dsh-memory-lite v1.0 (Unified Topic Vault).
 * The schemastery `Config` validates the shape written in cordis.yml (every
 * field optional); `resolveConfig` performs explicit defaulting — the only
 * place defaults are applied.
 * @module dsh-memory-lite/src/config
 */
import { resolve } from 'node:path';
import z from '@deepseek-ai/schemastery';
import { expandHomePath } from '@deepseek-ai/dsh-home-paths';
import { DEFAULT_PRIVATE_NAMESPACE } from './types.js';
/** Default memory root; `~` expands against the user's home. */
export const DEFAULT_MEMORY_ROOT = '~/.agent-memory';
/** Default cap on L0 catalog size, in approximate tokens. */
export const DEFAULT_INDEX_MAX_TOKENS = 3500;
/** Default fraction of post-preferences budget given to expanded hot topics when collapsing. */
export const DEFAULT_HOT_BUDGET_RATIO = 0.7;
/** Default session-header indicator slot order (ascending; -1 sits left of the built-in "Session log" capsule). */
export const DEFAULT_HEADER_ORDER = -1;
/**
 * Mark a schema node editable without remounting in dsh >= 0.1.7 settings
 * (SettingsForms / config-editor volatile form). Forward-compatible with older
 * schemastery runtimes via extra('volatile', true).
 */
function asVolatile(schema) {
    return typeof schema.volatile === 'function'
        ? schema.volatile()
        : schema.extra('volatile', true);
}
/** Validate the plugin configuration shape. Unknown keys are tolerated for forward compatibility. */
export const Config = z.object({
    root: asVolatile(z.string()),
    privacy: z.object({
        namespace: asVolatile(z.string()),
        hidePrivate: asVolatile(z.boolean()),
        restrictedProviders: asVolatile(z.array(z.string())),
        restrictedPaths: asVolatile(z.array(z.string())),
        privatePaths: asVolatile(z.array(z.object({
            pattern: z.string(),
            topic: z.string(),
        }))),
    }),
    index: z.object({
        maxTokens: asVolatile(z.number()),
        sortBy: z.union([z.const('mtime')]),
        hotBudgetRatio: asVolatile(z.number()),
    }),
    tools: z.object({
        schemaMinimal: z.boolean(),
    }),
    extraction: z.object({
        mode: asVolatile(z.union([z.const('incremental'), z.const('explicit_only'), z.const('off')])),
        windowTurns: asVolatile(z.number()),
        idleTimeoutMin: asVolatile(z.number()),
        maxMessages: asVolatile(z.number()),
        messageScope: asVolatile(z.array(z.union([z.const('user'), z.const('assistant'), z.const('tool_result')]))),
        toolResultMaxBytes: asVolatile(z.number()),
        includeDigest: asVolatile(z.boolean()),
        dedup: asVolatile(z.boolean()),
        llm: z.object({
            route: asVolatile(z.string()),
            reasoningEffort: asVolatile(z.string()),
            provider: z.string(),
            model: z.string(),
        }),
        turnStoppingTrigger: asVolatile(z.boolean()),
        flushTrigger: asVolatile(z.boolean()),
        minTurnExtract: asVolatile(z.number()),
        turnDebounceMs: asVolatile(z.number()),
        auditLog: asVolatile(z.boolean()),
        maxConcurrentRequests: asVolatile(z.number()),
        parseRetry: asVolatile(z.boolean()),
        reconcile: asVolatile(z.boolean()),
        reconcileMaxBytes: asVolatile(z.number()),
    }),
    history: z.object({
        maxEntries: asVolatile(z.number()),
        entryMaxChars: asVolatile(z.number()),
        archiveKeep: asVolatile(z.number()),
    }),
    organize: z.object({
        verification: asVolatile(z.union([z.const('off'), z.const('local'), z.const('remote')])),
        instructions: asVolatile(z.string()),
    }),
    ui: z.object({
        headerOrder: asVolatile(z.number()),
    }),
});
/** Validate and normalize extraction.messageScope. */
function normalizeMessageScope(scope) {
    if (scope === undefined || scope.length === 0)
        return ['user', 'assistant'];
    const valid = new Set(['user', 'assistant', 'tool_result']);
    for (const entry of scope) {
        if (!valid.has(entry)) {
            throw new Error('dsh-memory-lite: extraction.messageScope entries must be user | assistant | tool_result, got ' + JSON.stringify(entry));
        }
    }
    return [...new Set(scope)];
}
/**
 * Recursively unwrap Schemastery / Cosmokit `.volatile()` reference objects
 * ({ get(): T }) into plain values.
 */
export function unwrapConfig(obj) {
    if (obj === null || obj === undefined)
        return obj;
    if (typeof obj === 'object' && typeof obj.get === 'function') {
        return unwrapConfig(obj.get());
    }
    if (Array.isArray(obj)) {
        return obj.map(item => unwrapConfig(item));
    }
    if (typeof obj === 'object' && Object.prototype.toString.call(obj) === '[object Object]') {
        const res = {};
        for (const [key, value] of Object.entries(obj)) {
            res[key] = unwrapConfig(value);
        }
        return res;
    }
    return obj;
}
/** Validate a plain path segment (no slashes, no dots). */
function assertPlainSegment(value, fieldName) {
    const trimmed = value.trim();
    if (trimmed === '' || trimmed.includes('/') || trimmed.includes('\\') || trimmed === '.' || trimmed === '..') {
        throw new Error(`dsh-memory-lite: ${fieldName} must be a plain directory name, got ${JSON.stringify(value)}`);
    }
    return trimmed;
}
/** Normalize and default a raw configuration; throws on invalid values. */
export function resolveConfig(rawConfig = {}) {
    const config = unwrapConfig(rawConfig) ?? {};
    const root = resolve(expandHomePath(config.root ?? DEFAULT_MEMORY_ROOT));
    const namespace = assertPlainSegment(config.privacy?.namespace ?? DEFAULT_PRIVATE_NAMESPACE, 'privacy.namespace');
    const restrictedProviders = [...new Set((config.privacy?.restrictedProviders ?? [])
            .map(p => (typeof p === 'string' ? p.trim() : ''))
            .filter(Boolean))];
    const restrictedPaths = [...new Set((config.privacy?.restrictedPaths ?? [])
            .map(p => (typeof p === 'string' ? p.trim() : ''))
            .filter(Boolean))];
    const privatePaths = (config.privacy?.privatePaths ?? []).map(rule => {
        const pattern = typeof rule.pattern === 'string' ? rule.pattern.trim() : '';
        const topic = typeof rule.topic === 'string' ? rule.topic.trim().replace(/^\/+|\/+$/g, '') : '';
        if (pattern === '') {
            throw new Error('dsh-memory-lite: privacy.privatePaths entry requires a non-empty pattern');
        }
        const parts = topic.split('/');
        if (parts.length !== 2 || parts[0] !== namespace || parts[1] === '' || parts[1] === '.' || parts[1] === '..') {
            throw new Error(`dsh-memory-lite: privacy.privatePaths topic must be "${namespace}/<subtopic>", got ${JSON.stringify(rule.topic)}`);
        }
        return { pattern, topic };
    });
    const privacy = {
        namespace,
        hidePrivate: config.privacy?.hidePrivate ?? false,
        restrictedProviders,
        restrictedPaths,
        privatePaths,
    };
    const index = {
        maxTokens: config.index?.maxTokens ?? DEFAULT_INDEX_MAX_TOKENS,
        sortBy: 'mtime',
        hotBudgetRatio: config.index?.hotBudgetRatio ?? DEFAULT_HOT_BUDGET_RATIO,
    };
    if (!Number.isInteger(index.maxTokens) || index.maxTokens < 50) {
        throw new Error(`dsh-memory-lite: index.maxTokens must be an integer >= 50, got ${index.maxTokens}`);
    }
    if (typeof index.hotBudgetRatio !== 'number' || !Number.isFinite(index.hotBudgetRatio) || index.hotBudgetRatio < 0.2 || index.hotBudgetRatio > 0.9) {
        throw new Error(`dsh-memory-lite: index.hotBudgetRatio must be between 0.2 and 0.9, got ${index.hotBudgetRatio}`);
    }
    const extraction = {
        mode: config.extraction?.mode ?? 'incremental',
        windowTurns: config.extraction?.windowTurns ?? 50,
        idleTimeoutMin: config.extraction?.idleTimeoutMin ?? 30,
        maxMessages: config.extraction?.maxMessages ?? 20,
        messageScope: normalizeMessageScope(config.extraction?.messageScope),
        toolResultMaxBytes: config.extraction?.toolResultMaxBytes ?? 2048,
        includeDigest: config.extraction?.includeDigest ?? true,
        dedup: config.extraction?.dedup ?? true,
        llm: {
            route: config.extraction?.llm?.route ?? '',
            reasoningEffort: config.extraction?.llm?.reasoningEffort ?? '',
            provider: config.extraction?.llm?.provider,
            model: config.extraction?.llm?.model,
        },
        turnStoppingTrigger: config.extraction?.turnStoppingTrigger ?? true,
        flushTrigger: config.extraction?.flushTrigger ?? true,
        minTurnExtract: config.extraction?.minTurnExtract ?? 5,
        turnDebounceMs: config.extraction?.turnDebounceMs ?? 30000,
        auditLog: config.extraction?.auditLog ?? true,
        maxConcurrentRequests: config.extraction?.maxConcurrentRequests ?? 1,
        parseRetry: config.extraction?.parseRetry ?? true,
        reconcile: config.extraction?.reconcile ?? true,
        reconcileMaxBytes: config.extraction?.reconcileMaxBytes ?? 24576,
    };
    for (const [key, value] of [
        ['windowTurns', extraction.windowTurns],
        ['maxMessages', extraction.maxMessages],
        ['toolResultMaxBytes', extraction.toolResultMaxBytes],
        ['minTurnExtract', extraction.minTurnExtract],
        ['turnDebounceMs', extraction.turnDebounceMs],
        ['maxConcurrentRequests', extraction.maxConcurrentRequests],
        ['idleTimeoutMin', extraction.idleTimeoutMin],
        ['reconcileMaxBytes', extraction.reconcileMaxBytes],
    ]) {
        if (!Number.isInteger(value) || value < 0) {
            throw new Error(`dsh-memory-lite: extraction.${key} must be a non-negative integer, got ${value}`);
        }
    }
    const llmRoute = extraction.llm.route ?? '';
    if (llmRoute !== '') {
        const slash = llmRoute.indexOf('/');
        if (slash <= 0 || slash === llmRoute.length - 1 || llmRoute.includes('\\')) {
            throw new Error(`dsh-memory-lite: extraction.llm.route must be "provider/model", got ${JSON.stringify(llmRoute)}`);
        }
    }
    const history = {
        maxEntries: config.history?.maxEntries ?? 5,
        entryMaxChars: config.history?.entryMaxChars ?? 240,
        archiveKeep: config.history?.archiveKeep ?? 5,
    };
    for (const [key, value] of [
        ['maxEntries', history.maxEntries],
        ['entryMaxChars', history.entryMaxChars],
        ['archiveKeep', history.archiveKeep],
    ]) {
        if (!Number.isInteger(value) || value < 0) {
            throw new Error(`dsh-memory-lite: history.${key} must be a non-negative integer, got ${value}`);
        }
    }
    if (history.entryMaxChars < 20) {
        throw new Error(`dsh-memory-lite: history.entryMaxChars must be >= 20, got ${history.entryMaxChars}`);
    }
    const organize = {
        verification: config.organize?.verification ?? 'local',
        instructions: (config.organize?.instructions ?? '').trim(),
    };
    if (!['off', 'local', 'remote'].includes(organize.verification)) {
        throw new Error(`dsh-memory-lite: organize.verification must be off | local | remote, got ${JSON.stringify(organize.verification)}`);
    }
    const ui = {
        headerOrder: config.ui?.headerOrder ?? DEFAULT_HEADER_ORDER,
    };
    if (!Number.isInteger(ui.headerOrder)) {
        throw new Error(`dsh-memory-lite: ui.headerOrder must be an integer, got ${ui.headerOrder}`);
    }
    return {
        root,
        privacy,
        index,
        tools: { schemaMinimal: config.tools?.schemaMinimal ?? true },
        extraction,
        history,
        organize,
        ui,
    };
}
//# sourceMappingURL=config.js.map