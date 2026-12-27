/**
 * The organize engine: scan → draft items → apply with a batch backup →
 * rollback. The model only supplies judgement; revision checks, backups, and
 * writes happen here, inside one exclusive store transaction per operation.
 * @module dsh-memory-lite/src/organize/engine
 */
import { type MemoryStore } from '../memory-store.js';
import type { TrustContext } from '../types.js';
import { type ApplyOutcome, type OrganizeItem, type ProposeInput, type ScanResult } from './types.js';
export declare const SUGGESTED_FILES = 10;
/** Finished batches kept with their backups. */
export declare const KEEP_BATCHES = 10;
/** Unapplied drafts kept (each scan opens one). */
export declare const KEEP_DRAFTS = 5;
/** A request the engine refuses; the message is written for the model. */
export declare class OrganizeError extends Error {
    readonly name = "OrganizeError";
}
export declare class OrganizeEngine {
    private readonly store;
    constructor(store: MemoryStore);
    private batchDir;
    /** Where the drafted full texts of a batch live, for showing to the user. */
    draftsDir(id: string): string;
    private load;
    private save;
    private put;
    private get;
    /** All readable batches, most recently applied (or, for drafts, created) first. */
    private batches;
    private prune;
    private sessionsPath;
    private sessions;
    /** Whether this session organized memories (and must not be extracted from). */
    isOrganizingSession(sessionId: string): Promise<boolean>;
    /** Exclude a session from background extraction from now on. */
    markSession(sessionId: string): Promise<void>;
    /**
     * Open a draft batch and list candidates. `scope`: `suggested` (default),
     * `all`, a topic, or one file path.
     */
    scan(rawScope: string | undefined, sessionId: string, trust: TrustContext, now?: Date): Promise<ScanResult>;
    private selector;
    /** `path\0revision` pairs that a past organize produced. */
    private organizedRevisions;
    /** Validate and store one draft item. Returns it plus the ids of drafts it replaced. */
    propose(input: ProposeInput, trust: TrustContext, now?: Date): Promise<{
        item: OrganizeItem;
        replaced: number[];
    }>;
    private checkChanges;
    private resolvePaths;
    private renderTarget;
    /** The drafted items for the given ids, checked against the caller's trust. */
    select(id: string, ids: readonly number[], trust: TrustContext): Promise<OrganizeItem[]>;
    /** Restricted sessions must not even learn that private items exist, so callers report these as missing. */
    private isVisible;
    /**
     * Back up everything the items touch, then write them one by one. A batch can
     * be applied in several passes; items left out stay drafts.
     */
    apply(id: string, ids: readonly number[], trust: TrustContext, now?: Date): Promise<ApplyOutcome>;
    private firstChanged;
    private writeItem;
    /** The batch a rollback would undo: the given one, or the latest applied. */
    rollbackTarget(id: string | undefined, trust: TrustContext): Promise<{
        batch: string;
        appliedAt: string;
        items: OrganizeItem[];
    }>;
    /** Undo a batch, leaving alone any item whose files changed since. */
    rollback(id: string, trust: TrustContext): Promise<ApplyOutcome>;
    /** Put one item's files back; returns why not when a file holds newer content. */
    private restore;
}
