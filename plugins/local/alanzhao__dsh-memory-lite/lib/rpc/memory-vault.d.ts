/**
 * RPC handlers for the settings-page Memory Vault browser and raw editor:
 * `memory-files/list`, `memory-files/read`, and `memory-files/save`.
 *
 * Manual vault access is intentionally unrestricted (never filtered by
 * `hidePrivate`, `restrictedProviders`, or `restrictedPaths`). Every domain
 * error is returned as `{ ok: false, error: { code, message, details } }` so
 * the shared `rpcRoute` wrapper never turns expected failures into
 * `gateway/internal`.
 * @module dsh-memory-lite/src/rpc/memory-vault
 */
import { MemoryStore, type MemoryVaultErrorCode, type VaultListResult, type VaultReadResult, type VaultSaveResult } from '../memory-store.js';
export interface VaultRpcError {
    readonly code: MemoryVaultErrorCode | 'gateway/internal';
    readonly message: string;
    readonly details: Record<string, unknown>;
}
export type VaultRpcResult<T> = {
    readonly ok: true;
    readonly value: T;
} | {
    readonly ok: false;
    readonly error: VaultRpcError;
};
/** Handle `memory-files/list`. Accepts `{}` (with optional `topic` and `limit`). */
export declare function handleMemoryFilesList(store: MemoryStore, payload: unknown): Promise<VaultRpcResult<VaultListResult>>;
/** Handle `memory-files/read`. Accepts `{ path: string }`. */
export declare function handleMemoryFilesRead(store: MemoryStore, payload: unknown): Promise<VaultRpcResult<VaultReadResult>>;
/** Handle `memory-files/save`. Accepts `{ path, content, expectedRevision, force?, summary? }`. */
export declare function handleMemoryFilesSave(store: MemoryStore, payload: unknown): Promise<VaultRpcResult<VaultSaveResult>>;
export interface MemoryVaultRpcDescriptor {
    readonly endpoint: 'memory-files/list' | 'memory-files/read' | 'memory-files/save';
    readonly handler: (payload: unknown) => Promise<VaultRpcResult<unknown>>;
}
/** Build the three `/api/memory-files/*` RPC handler descriptors bound to `storeOf`. */
export declare function memoryVaultRpcHandlers(storeOf: () => MemoryStore): readonly MemoryVaultRpcDescriptor[];
