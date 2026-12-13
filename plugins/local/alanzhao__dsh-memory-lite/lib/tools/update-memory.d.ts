/**
 * The `update_memory` tool: replaces a memory's current content, archiving
 * the previous file into `.history/` and keeping a one-line History note.
 * Every update must also judge the catalog summary (`keep` or a new line).
 * @module dsh-memory-lite/src/tools/update-memory
 */
import type { Context } from '@deepseek-ai/cordis';
import { type MemoryDeps } from '../tool-utils.js';
/** Register update_memory. */
export declare function applyUpdateMemoryTool(ctx: Context, deps: MemoryDeps): void;
