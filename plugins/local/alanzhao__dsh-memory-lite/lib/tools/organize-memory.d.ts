/**
 * The `organize_memory` tool: scan → propose → apply → rollback. Writing needs
 * the user's answer to a card this plugin renders from the stored drafts, so
 * the model can neither skip nor paraphrase the confirmation.
 * @module dsh-memory-lite/src/tools/organize-memory
 */
import type { Context } from '@deepseek-ai/cordis';
import { type OrganizeEngine } from '../organize/engine.js';
import { type OrganizeItem } from '../organize/types.js';
import { type MemoryDeps } from '../tool-utils.js';
/** Markdown body of one item's confirmation card. */
export declare function renderCard(item: OrganizeItem, draftsDir: string): string;
/** Register organize_memory wherever the host can ask the user for confirmation. */
export declare function applyOrganizeMemoryTool(ctx: Context, deps: MemoryDeps, engineOf: () => OrganizeEngine): void;
