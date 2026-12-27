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
import type { Context } from '@deepseek-ai/cordis';
import { Config } from './config.js';
import type { MemoryConfig } from './config.js';
/** Cordis plugin name used by loader diagnostics. */
export declare const name = "dsh-memory-lite";
/** Services this plugin requires to activate; `connection` is injected optionally below. */
export declare const inject: string[];
export { Config };
/** Register the memory capability for the lifetime of `ctx`. */
export declare function apply(ctx: Context, config?: MemoryConfig): void;
