/**
 * Lightweight automatic `cwd <-> topic` affinity tracker (`topic-affinity.json`).
 *
 * Whenever a session reads, writes, or extracts a memory in a topic, the store
 * bumps a small recency-weighted counter for `(cwd, topic)`. When the vault
 * grows past `index.maxTokens` and enters adaptive Topic Map mode, hot topics
 * for the current `cwd` expand automatically — zero manual workspace rules.
 * @module dsh-memory-lite/src/affinity
 */
/** Persistent, best-effort cwd-to-topic affinity tracker. */
export declare class TopicAffinityStore {
    private readonly filePath;
    private readonly queue;
    constructor(root: string);
    private load;
    /** Record one interaction between `cwd` and `topic` (best-effort, never throws). */
    record(cwd: string | undefined, topic: string): Promise<void>;
    /**
     * Return hot topics for `cwd`, ordered by affinity (count desc, recency desc).
     * Falls back cleanly to `[]` when no affinity exists yet.
     */
    hotTopicsFor(cwd: string | undefined): Promise<string[]>;
}
