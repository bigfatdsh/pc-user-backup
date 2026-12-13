/**
 * The `forget_memory` tool: soft-deletes a memory into `.trash/` and removes
 * its L0 index entry.
 * @module dsh-memory-lite/src/tools/forget-memory
 */
import type { Context } from '@deepseek-ai/cordis';
import { type MemoryDeps } from '../tool-utils.js';
/** Register forget_memory. */
export declare function applyForgetMemoryTool(ctx: Context, deps: MemoryDeps): void;
