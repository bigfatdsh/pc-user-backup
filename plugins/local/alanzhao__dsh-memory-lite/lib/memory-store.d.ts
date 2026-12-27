/**
 * The on-disk Unified Topic Vault (`~/.agent-memory/`): containment, atomic
 * writes through a serial queue, trust-boundary enforcement, topic-grouped L0
 * index management, and path+summary+body search.
 * @module dsh-memory-lite/src/memory-store
 */
import { type IndexEntry, type TrustContext } from './types.js';
import type { HistoryConfig } from './config.js';
import { type PatchOp } from './patch.js';
import { type SummaryVerdict } from './summary.js';
/** Marker file (under the vault root) recording that the default charter was already seeded or skipped. */
export declare const CHARTER_SEED_MARKER = ".charter-seeded";
/** Serialize mutations so writers never interleave inside the memory vault. */
export declare class MutationQueue {
    private tail;
    /** Run `op` after every previously queued operation; errors isolate per call. */
    enqueue<T>(op: () => Promise<T>): Promise<T>;
}
/** Cap on retained summary-log lines (bounds the rolling log). */
export declare const MAX_LOG_LINES = 5000;
/** Defaults for the History cap and sidecar archive (see {@link HistoryConfig}). */
export declare const DEFAULT_HISTORY: HistoryConfig;
/** Directory (beside `memories/`) that holds full pre-change snapshots. */
export declare const ARCHIVE_DIR = ".history";
/** Max UTF-8 file size supported by the vault browser/editor (256 KiB). */
export declare const MAX_VAULT_FILE_BYTES: number;
/** Max number of memory files returned by a single vault list call. */
export declare const MAX_VAULT_LIST_FILES = 2000;
/** Stable error codes returned by vault browse/read/save operations. */
export type MemoryVaultErrorCode = 'memory/invalid-path' | 'memory/forbidden' | 'memory/not-found' | 'memory/too-large' | 'memory/conflict' | 'memory/invalid-payload' | 'memory/read-only';
/** Structured error thrown by vault browse/read/save methods and mapped to RPC error results. */
export declare class MemoryVaultError extends Error {
    readonly name = "MemoryVaultError";
    readonly code: MemoryVaultErrorCode;
    readonly details: Record<string, unknown>;
    constructor(code: MemoryVaultErrorCode, message: string, details?: Record<string, unknown>);
}
export type VaultFileKind = 'memory' | 'charter' | 'index';
export interface VaultMetaFile {
    readonly path: 'AGENTS.md' | '_index.md';
    readonly kind: 'charter' | 'index';
    readonly sizeBytes: number;
    readonly mtimeMs: number;
}
export interface VaultFileItem {
    readonly path: string;
    readonly topic: string;
    readonly isPrivate: boolean;
    readonly summary: string;
    readonly indexed: boolean;
    readonly stale: boolean;
    readonly sizeBytes: number;
    readonly mtimeMs: number;
}
export interface VaultListOptions {
    readonly topic?: string;
    readonly limit?: number;
}
export interface VaultListResult {
    readonly charter: VaultMetaFile | null;
    readonly index: VaultMetaFile | null;
    readonly files: readonly VaultFileItem[];
    readonly total: number;
}
export interface VaultReadResult {
    readonly path: string;
    readonly kind: VaultFileKind;
    readonly content: string;
    readonly revision: string;
    readonly mtimeMs: number;
    readonly sizeBytes: number;
    readonly editable: boolean;
    readonly truncated: boolean;
    readonly topic?: string;
    readonly isPrivate?: boolean;
    readonly indexed?: boolean;
    readonly summary?: string;
    readonly stale?: boolean;
    readonly warnings?: readonly string[];
}
export interface VaultSaveOptions {
    readonly content: string;
    readonly expectedRevision: string;
    readonly force?: boolean;
    readonly summary?: SummaryVerdict;
}
export interface VaultSaveResult {
    readonly path: string;
    readonly revision: string;
    readonly mtimeMs: number;
    readonly sizeBytes: number;
    readonly archived: boolean;
    readonly summary?: {
        readonly before?: string;
        readonly after: string;
        readonly action: 'kept' | 'changed';
    };
    readonly warnings: readonly string[];
}
/** Compute the revision token (`sha256:<hex>`) from raw on-disk file bytes. */
export declare function sha256Revision(buf: Buffer): string;
/** Inspect a raw memory file for structural anomalies without altering the text. */
export declare function inspectMemoryStructure(content: string): string[];
/** Summary of one topic in the vault (used by L0 map & UI). */
export interface TopicSummary {
    readonly topic: string;
    readonly isPrivate: boolean;
    readonly count: number;
    readonly previewTitles: readonly string[];
}
/** One line-level search hit. */
export interface SearchMatch {
    /** Memory path relative to `<root>/memories/`. */
    readonly path: string;
    /** The matching line (or `[summary]` hit), capped in length. */
    readonly line: string;
}
/**
 * Lock-holding file and index primitives handed to {@link MemoryStore.runExclusive}.
 * Every path passes the same containment and trust checks as the tools.
 */
export interface VaultTransaction {
    /** Canonical relative form of a memory path; throws when it is malformed or not accessible. */
    normalize(relPath: string): Promise<string>;
    /** Raw file text, or `undefined` when the file does not exist. */
    read(relPath: string): Promise<string | undefined>;
    write(relPath: string, content: string): Promise<void>;
    /** Move a file into the dated `.trash/` directory. */
    trash(relPath: string): Promise<void>;
    /** Delete a file outright; only for files this plugin created and can recreate. */
    remove(relPath: string): Promise<void>;
    /** All visible memory files (relative paths). */
    list(): Promise<string[]>;
    readIndex(): Promise<IndexEntry[]>;
    /** Set (string) or drop (undefined) index summaries for the given paths; other entries are untouched. */
    setSummaries(changes: ReadonlyMap<string, string | undefined>): Promise<void>;
}
/** Options for {@link MemoryStore.search}. */
export interface SearchOptions {
    readonly topic?: string;
    readonly trust?: TrustContext;
    readonly maxMatches?: number;
    readonly maxLineLength?: number;
}
/** The known sections of a memory file; extra content is preserved verbatim. */
export interface MemoryFileSections {
    /** H1 title text ('' when absent). */
    title: string;
    /** Current-section body ('' when absent). */
    current: string;
    /** History-section body ('' when absent). */
    history: string;
    /** Related-section body ('' when absent). */
    related: string;
    /** Preamble plus any unknown `## section` bodies, preserved. */
    extra: string;
}
/** Parse a memory file into its sections; unknown sections survive in {@link MemoryFileSections.extra}. */
export declare function parseMemoryFile(text: string): MemoryFileSections;
/**
 * Normalize a tool-supplied "new content" value. Models sometimes pass a full
 * rendered memory file (an H1 title line plus `## Current` etc.) instead of
 * the plain new body; extract Current when detected. Plain text passes through.
 */
export declare function normalizeContent(content: string): string;
/** Render parsed sections back into a canonical memory file (always ends with one newline). */
export declare function renderMemoryFile(sections: MemoryFileSections): string;
/** One-line summary of content for the L0 index. */
export declare function summaryOf(content: string, maxLength?: number): string;
/** Render the topic-grouped L0 index document (`memories/_index.md`). */
export declare function renderIndex(entries: readonly IndexEntry[], now: Date, privateNamespace?: string): string;
/** Parse L0 index entries from `_index.md`; malformed lines are ignored (tolerant of human edits). */
export declare function parseIndex(text: string): IndexEntry[];
/**
 * A filesystem-safe slug from a title, used as the memory file basename.
 * Keeps Unicode letters and numbers so CJK titles remain readable and distinct.
 */
export declare function slugify(title: string): string;
/**
 * Owns the Unified Topic Vault under `root`. All mutations run through
 * {@link MutationQueue}; every read/write passes through
 * {@link MemoryStore.resolve} (containment + trust-boundary enforcement).
 */
export declare class MemoryStore {
    readonly root: string;
    private readonly queue;
    private readonly historySource;
    private readonly namespaceSource;
    constructor(root: string, history?: HistoryConfig | (() => HistoryConfig), privateNamespace?: string | (() => string));
    get history(): HistoryConfig;
    get privateNamespace(): string;
    /** Path of the global charter file (`AGENTS.md`) directly under root. */
    globalCharterPath(): string;
    /** Read `AGENTS.md` if present; returns trimmed text or undefined when absent/empty. */
    readGlobalCharter(): Promise<string | undefined>;
    private charterSeedAttempted;
    /**
     * Write the default charter to `<root>/AGENTS.md` exactly once per vault.
     * Never overwrites an existing file, and never re-creates one the user has
     * since deleted: a `.charter-seeded` marker records that the decision was made
     * (an existing AGENTS.md also just gets the marker). Runs at most once per
     * store instance; callers should treat failure as non-fatal.
     * @returns `true` when the default file was written by this call.
     */
    ensureDefaultCharter(): Promise<boolean>;
    memoriesRoot(): string;
    sessionsDir(): string;
    trashDir(): string;
    /**
     * Contain and resolve a relative `.md` path inside `<root>/memories/`,
     * rejecting `_index.md` and top-level paths without a topic directory, and
     * enforcing the trust boundary (`private/` is blocked in restricted mode).
     */
    resolve(relPath: string, opts?: {
        write?: boolean;
        trust?: TrustContext;
    }): Promise<{
        abs: string;
        rel: string;
        base: string;
    }>;
    fileExists(relPath: string, trust?: TrustContext): Promise<boolean>;
    readFile(relPath: string, trust?: TrustContext): Promise<{
        content: string;
        rel: string;
    }>;
    /** Create a new memory file with the canonical skeleton. */
    writeNewMemory(relPath: string, title: string, content: string, trust?: TrustContext): Promise<void>;
    /** Append content as new Current bullets, skipping duplicates (marker-insensitive); resolves whether the body changed. */
    appendCurrent(relPath: string, content: string, trust?: TrustContext): Promise<boolean>;
    /** Replace a memory's Current section, archiving the full previous file under `<root>/.history/`. */
    updateCurrent(relPath: string, content: string, trust?: TrustContext): Promise<void>;
    /** Apply line-targeted patch operations to a memory's Current section. */
    patchCurrent(relPath: string, ops: readonly PatchOp[], trust?: TrustContext): Promise<{
        changed: boolean;
        replaced: number;
        deleted: number;
        added: number;
    }>;
    /** Append one entry (when given) to a History body, then enforce the retention cap. */
    pushHistory(history: string, entry?: string): string;
    /** Save the complete previous file text as `<root>/.history/<rel>/<utc>.md` and prune old snapshots. */
    private archiveSnapshot;
    /** Validate a session id and resolve its checkpoint/audit file under `<root>/sessions/`. */
    sessionCheckpointPath(sessionId: string): string;
    readSessionCheckpoint(sessionId: string): Promise<string | undefined>;
    writeSessionCheckpoint(sessionId: string, text: string): Promise<void>;
    /** Vault-wide rolling extraction summary log: `<root>/sessions/extraction.log`. */
    summaryLogPath(): string;
    appendExtractionLog(line: string): Promise<void>;
    failedAnswerLogPath(): string;
    appendFailedAnswer(entry: object): Promise<void>;
    /** Directory holding organize batches (drafts, backups, manifests). */
    organizeDir(): string;
    /**
     * Run a multi-file operation while holding the write queue, so no tool call
     * or background extraction interleaves. `op` must only touch the vault
     * through the transaction (the queued methods would deadlock).
     */
    runExclusive<T>(trust: TrustContext, op: (tx: VaultTransaction) => Promise<T>): Promise<T>;
    /** Soft-delete: move the file under `<root>/.trash/<date>/`, never overwriting. */
    softDelete(relPath: string, trust?: TrustContext): Promise<void>;
    private softDeleteNow;
    /** Parse the full on-disk `_index.md` unfiltered (internal). */
    private readIndexRaw;
    /** Read visible L0 index entries, stripping `private/*` when in restricted mode. */
    readIndex(trust?: TrustContext): Promise<IndexEntry[]>;
    /** List all index entries inside one topic (or under the private namespace). */
    listTopic(rawTopic: string, trust?: TrustContext): Promise<{
        topic: string;
        entries: IndexEntry[];
    }>;
    /** Group visible index entries into per-topic summaries (for L0 map & UI). */
    listTopics(trust?: TrustContext, previewLimit?: number): Promise<TopicSummary[]>;
    /** Rebuild `_index.md` from entries, sorted by file mtime (newest first). */
    rebuildIndex(entries: readonly IndexEntry[]): Promise<void>;
    /** Add or replace one entry, then rebuild `_index.md`. */
    refreshIndexEntry(relPath: string, summary: string): Promise<void>;
    /** Read one index entry (or undefined); restricted trust never sees `private/*` entries. */
    readIndexEntry(relPath: string, trust?: TrustContext): Promise<IndexEntry | undefined>;
    /**
     * Lock-free core of {@link applySummaryVerdict}; MUST only be called from
     * inside a `this.queue.enqueue` callback.
     */
    private applySummaryVerdictNow;
    /**
     * Settle the catalog summary after a body change, according to an explicit
     * verdict. `set` replaces the summary (identical text counts as keep);
     * `keep` retains the existing one, clearing any stale marker, or writes
     * `fallback` when the file has no entry yet.
     */
    applySummaryVerdict(relPath: string, verdict: SummaryVerdict, fallback: string): Promise<{
        before?: string;
        after: string;
        action: 'kept' | 'changed';
    }>;
    /**
     * Flag the catalog summary as possibly outdated (appends {@link STALE_MARK},
     * idempotent). A file without an entry gets `fallback` plus the marker.
     */
    markIndexStale(relPath: string, fallback: string): Promise<void>;
    /** Ensure an index entry exists without overwriting an existing summary; re-sorts by mtime. */
    ensureIndexEntry(relPath: string, fallbackSummary: string): Promise<void>;
    /** Drop one entry, then rebuild `_index.md`. */
    removeIndexEntry(relPath: string): Promise<void>;
    /**
     * Search visible memories by keyword across filenames, index summaries, and
     * file bodies. Enforces `trust.restricted` (never reads `private/` files in
     * restricted mode) and supports optional `topic` scoping.
     */
    search(query: string, opts?: SearchOptions): Promise<SearchMatch[]>;
    /**
     * List all files in the vault for the manual settings browser (always
     * unrestricted — never filtered by `hidePrivate` or session trust).
     * Scans `memories/**\/*.md` on disk, excluding `_index.md`, and merges
     * summary/stale metadata from `_index.md`.
     */
    listVaultFiles(opts?: VaultListOptions): Promise<VaultListResult>;
    /**
     * Read one file for the manual settings browser/editor (always unrestricted).
     * Supports `'AGENTS.md'` (charter, editable), `'_index.md'` (index, read-only),
     * and any valid memory path under `<root>/memories/`. Files larger than
     * {@link MAX_VAULT_FILE_BYTES} are returned safely truncated with `editable: false`.
     */
    readVaultFile(rawPath: string): Promise<VaultReadResult>;
    /**
     * Save raw Markdown edits to an existing memory file or `AGENTS.md` through
     * the store's serial {@link MutationQueue} with SHA-256 CAS protection.
     * Rejects `_index.md` (`memory/read-only`), files over 256 KiB (`memory/too-large`),
     * non-existent files (`memory/not-found`), and CAS mismatches unless `force: true`.
     */
    saveVaultFile(rawPath: string, opts: VaultSaveOptions): Promise<VaultSaveResult>;
    private writeNow;
    private writeIndexNow;
    private walkMarkdown;
}
