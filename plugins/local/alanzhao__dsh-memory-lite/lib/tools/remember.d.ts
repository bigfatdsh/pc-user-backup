/**
 * The `remember` tool: explicit memory capture — creates a new memory file
 * under `<topic>/<slug>.md` or appends to an existing one. Every call must
 * also supply the catalog summary (a new line, or `keep` when appending).
 * @module dsh-memory-lite/src/tools/remember
 */
import type { Context } from '@deepseek-ai/cordis';
import { type MemoryDeps } from '../tool-utils.js';
/** Register remember. */
export declare function applyRememberTool(ctx: Context, deps: MemoryDeps): void;
