/**
 * dsh-memory-lite v1.0: Unified Topic Vault for DeepSeek Harness.
 *
 * - Single topic-organized Markdown vault (`~/.agent-memory/memories/<topic>/`).
 * - Adaptive two-tier L0 catalog (full expansion under budget; preferences +
 *   auto-learned hot topics + 1-line Topic Map when larger).
 * - Hard trust-boundary gate (`privacy`): hides and blocks `private/` when
 *   `hidePrivate` is on, or when the session/extractor uses a restricted
 *   provider or restricted working directory.
 * - User-triggered organizing (`organize_memory`) with drafts, a confirmation
 *   card, batch backups, and rollback; only where `userQuestions` exists.
 * - Five model-facing tools + background incremental extraction with reconcile.
 * @module dsh-memory-lite
 */
import { Config, resolveConfig, unwrapConfig } from './config.js';
import { MemoryStore } from './memory-store.js';
import { TopicAffinityStore } from './affinity.js';
import { applyReadMemoryTool } from './tools/read-memory.js';
import { applySearchMemoryTool } from './tools/search-memory.js';
import { applyRememberTool } from './tools/remember.js';
import { applyUpdateMemoryTool } from './tools/update-memory.js';
import { applyForgetMemoryTool } from './tools/forget-memory.js';
import { applyOrganizeMemoryTool } from './tools/organize-memory.js';
import { OrganizeEngine } from './organize/engine.js';
import { applyMemoryCatalogInjection } from './inject.js';
import { applyExtraction } from './extract/index.js';
import { createStatusTracker } from './status.js';
import { memoryVaultRpcHandlers } from './rpc/memory-vault.js';
/** Cordis plugin name used by loader diagnostics. */
export const name = 'dsh-memory-lite';
/** Services this plugin requires to activate; `connection` is injected optionally below. */
export const inject = ['tools', 'agents', 'llm', 'std:timer'];
export { Config };
/** Install settings namespace across dsh <= 0.1.5 (SettingsProvider) and dsh >= 0.1.7 (SettingsForms). */
function installSettingsCompat(ctx, ns, schema, entry, hooks) {
    void ctx.inject(['settings'], (sctx) => {
        const settings = sctx.settings;
        if (settings === undefined)
            return;
        if (typeof settings.installSection === 'function') {
            settings.installSection(sctx, ns, schema, entry, hooks);
            return;
        }
        hooks.setSource(() => {
            const entryConfig = ctx.fiber?.entry?.options?.config;
            const fiberConfig = ctx.fiber?.config;
            return entryConfig ?? fiberConfig ?? entry;
        });
        if (typeof settings.configure === 'function') {
            sctx.effect(() => settings.configure({ auto: false }, ctx.fiber), 'dsh-memory-lite: disable auto-generated settings form');
        }
        ;
        sctx.on('app-boot/config-reload', () => {
            hooks.onChange();
        });
        hooks.onChange();
    });
}
function isClientRequest(value) {
    if (typeof value !== 'object' || value === null)
        return false;
    const record = value;
    return record.type === 'client-request' && typeof record.rpcId === 'string' && typeof record.method === 'string';
}
function rpcErrorResponse(rpcId, code, message, status) {
    return Response.json({
        type: 'server-response',
        rpcId,
        result: { ok: false, error: { code, message, details: {} } },
    }, { status });
}
function rpcSuccessResponse(rpcId, result) {
    return Response.json({ type: 'server-response', rpcId, result });
}
/** Shared `/api/<endpoint>` RPC route matching the official rpcFetchHandler envelope. */
function rpcRoute(endpoint, handler) {
    return {
        path: '/api/' + endpoint,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
            if (request.method !== 'POST')
                return new Response('not found', { status: 404 });
            const mediaType = request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
            if (mediaType !== 'application/json') {
                return new Response('content type must be application/json', { status: 415 });
            }
            let message;
            try {
                message = await request.json();
            }
            catch {
                return new Response('body is not JSON', { status: 400 });
            }
            if (!isClientRequest(message)) {
                return rpcErrorResponse('invalid-request', 'gateway/bad-request', 'invalid client-request message', 400);
            }
            if (message.method !== endpoint) {
                return rpcErrorResponse(message.rpcId, 'gateway/bad-request', 'method ' + JSON.stringify(message.method) + ' does not match endpoint ' + JSON.stringify(endpoint), 400);
            }
            try {
                const result = await handler(endpoint, message.payload, request.signal);
                return rpcSuccessResponse(message.rpcId, result);
            }
            catch (error) {
                return rpcErrorResponse(message.rpcId, 'gateway/internal', 'handler failure: ' + String(error), 200);
            }
        },
    };
}
/** Register the memory capability for the lifetime of `ctx`. */
export function apply(ctx, config = {}) {
    let live = resolveConfig(config);
    // MemoryStore & TopicAffinityStore pin `root` at construction (first use,
    // after settings seed loads); `history` and `privacy` resolve live.
    let store;
    let affinity;
    let organize;
    const storeOf = () => (store ??= new MemoryStore(live.root, () => live.history, () => live.privacy.namespace));
    const organizeOf = () => (organize ??= new OrganizeEngine(storeOf()));
    const affinityOf = () => (affinity ??= new TopicAffinityStore(live.root));
    const defaultModel = () => {
        const svc = ctx.get('agentDefaultModel');
        if (svc?.currentSelection === undefined)
            return { provider: '', model: '' };
        try {
            return svc.currentSelection();
        }
        catch {
            return { provider: '', model: '' };
        }
    };
    const deps = {
        config: () => live,
        get store() { return storeOf(); },
        get affinity() { return affinityOf(); },
        get organize() { return organizeOf(); },
        defaultModel,
    };
    const readTool = applyReadMemoryTool(ctx, deps);
    applySearchMemoryTool(ctx, deps);
    applyRememberTool(ctx, deps);
    applyUpdateMemoryTool(ctx, deps);
    applyForgetMemoryTool(ctx, deps);
    applyOrganizeMemoryTool(ctx, deps, organizeOf);
    applyMemoryCatalogInjection(ctx, deps, readTool);
    const tracker = createStatusTracker();
    applyExtraction(ctx, deps, tracker);
    let source = () => config;
    installSettingsCompat(ctx, 'dsh-memory-lite', Config, unwrapConfig(config), {
        setSource: (get) => { source = get; },
        onChange: () => {
            try {
                const next = resolveConfig(source());
                live = store === undefined
                    ? next
                    : { ...next, root: live.root };
            }
            catch (error) {
                ctx.logger.warn('dsh-memory-lite: ignoring invalid config update: ' + String(error));
            }
        },
    });
    void ctx.inject(['connection'], (cctx) => {
        cctx.effect(() => cctx.connection.fetch.register(rpcRoute('memory-status/snapshot', async (_endpoint, _payload, _signal) => ({
            ok: true,
            value: {
                ...tracker.snapshot(live.extraction.mode),
                hidePrivate: live.privacy.hidePrivate,
            },
        }))), 'dsh-memory-lite: /api/memory-status/snapshot');
        cctx.effect(() => cctx.connection.fetch.register(rpcRoute('memory-vault/snapshot', async (_endpoint, _payload, _signal) => {
            const topics = await storeOf().listTopics();
            const totalMemories = topics.reduce((sum, t) => sum + t.count, 0);
            return {
                ok: true,
                value: {
                    totalMemories,
                    topics,
                    privacy: {
                        namespace: live.privacy.namespace,
                        hidePrivate: live.privacy.hidePrivate,
                        restrictedProviders: live.privacy.restrictedProviders,
                        restrictedPaths: live.privacy.restrictedPaths,
                        privatePaths: live.privacy.privatePaths,
                    },
                },
            };
        })), 'dsh-memory-lite: /api/memory-vault/snapshot');
        cctx.effect(() => cctx.connection.fetch.register(rpcRoute('memory-models/snapshot', async (_endpoint, _payload, _signal) => {
            const groups = [];
            try {
                const llm = ctx.llm;
                if (llm?.listProviders !== undefined) {
                    const providers = llm.listProviders();
                    for (const provider of providers) {
                        const models = llm.listModels !== undefined ? await llm.listModels(provider.id) : [];
                        groups.push({ id: provider.id, name: provider.name, models });
                    }
                }
            }
            catch (error) {
                cctx.logger.warn('dsh-memory-lite: /memory-models failed: ' + String(error));
            }
            return { ok: true, value: { groups } };
        })), 'dsh-memory-lite: /api/memory-models/snapshot');
        cctx.effect(() => cctx.connection.fetch.register(rpcRoute('memory-model-efforts/snapshot', async (_endpoint, payload, _signal) => {
            const route = String(payload?.route ?? '');
            const slash = route.indexOf('/');
            if (slash <= 0)
                return { ok: true, value: { efforts: [], defaultEffort: undefined } };
            const provider = route.slice(0, slash);
            const model = route.slice(slash + 1);
            let efforts = [];
            let defaultEffort;
            try {
                const llm = ctx.llm;
                const info = llm?.resolveModelInfo !== undefined ? await llm.resolveModelInfo(provider, model) : undefined;
                efforts = info?.reasoning?.efforts ?? [];
                defaultEffort = info?.reasoning?.defaultEffort;
            }
            catch (error) {
                cctx.logger.warn('dsh-memory-lite: /memory-model-efforts failed: ' + String(error));
            }
            return { ok: true, value: { efforts, defaultEffort } };
        })), 'dsh-memory-lite: /api/memory-model-efforts/snapshot');
        for (const { endpoint, handler } of memoryVaultRpcHandlers(storeOf)) {
            cctx.effect(() => cctx.connection.fetch.register(rpcRoute(endpoint, (_ep, payload) => handler(payload))), `dsh-memory-lite: /api/${endpoint}`);
        }
    });
    ctx.logger.info(`dsh-memory-lite: unified vault enabled (root ${live.root}, extraction ${live.extraction.mode})`);
}
//# sourceMappingURL=index.js.map