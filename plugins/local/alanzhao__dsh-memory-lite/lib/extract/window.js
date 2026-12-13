/**
 * Extraction windowing: which session-log events feed an extraction run, how
 * the window is cropped, and how each event is rendered into text. Pure
 * functions over a minimal structural event shape (structurally satisfied by
 * DSH SessionEvent) so they are unit-testable without a live runtime.
 * @module dsh-memory-lite/src/extract/window
 */
/** The three surface event types (v6 定死, confirmed in dsh-session source). */
export const SURFACE_TYPES = ['user/message', 'assistant/message', 'tool/result'];
/** The default scope: real conversation only. Tool results are excluded (their raw
 * output adds token cost and noise; the assistant message already carries the
 * interpretation — see IMPLEMENTATION.md). */
export const DEFAULT_MESSAGE_SCOPE = ['user', 'assistant'];
/** Map a surface event type to its messageScope key (undefined = not mappable). */
export function scopeOfType(type) {
    switch (type) {
        case 'user/message': return 'user';
        case 'assistant/message': return 'assistant';
        case 'tool/result': return 'tool_result';
        default: return undefined;
    }
}
/** Whether a messageScope list admits a surface event type. */
export function inScope(type, scope) {
    const key = scopeOfType(type);
    return key !== undefined && scope.includes(key);
}
/** Whether an event type belongs to the message-producing surface set. */
export function isSurfaceType(type) {
    return SURFACE_TYPES.includes(type);
}
/** Keep at most the trailing `max` items (most recent first by position). */
export function takeTail(items, max) {
    if (max <= 0)
        return [];
    return items.length <= max ? [...items] : items.slice(items.length - max);
}
/**
 * Whether a surface event is real conversation content rather than a
 * system-injected message. Real user input is stamped `source.kind === 'user'`;
 * injections (runtime context, skill catalog, memory catalog, agent
 * instructions, goals) carry their own kinds and are excluded so boilerplate
 * never reaches the extraction model or inflates its cost. Assistant messages
 * and tool results are always conversation content.
 */
export function isConversationEvent(event) {
    if (event.type !== 'user/message')
        return true;
    const source = event.data?.source;
    return source?.kind === 'user';
}
/**
 * Whether one event belongs to extraction at all: a surface type admitted by
 * scope and, for user messages, real conversation input rather than a system
 * injection. This is the single predicate shared by the pending trigger
 * counter and the window selector, so an injection can never inflate the
 * trigger count while being excluded from the window it would schedule.
 */
export function countsTowardExtraction(event, scope) {
    return isSurfaceType(event.type) && inScope(event.type, scope) && isConversationEvent(event);
}
/**
 * Select the extraction window: conversation events admitted by scope with
 * seq strictly after `fromSeqExclusive`, capped to the trailing
 * `maxMessages`. Tool results are only admitted when 'tool_result' is in
 * scope (default: excluded — see DEFAULT_MESSAGE_SCOPE). Injection-origin
 * user messages (runtime context, catalogs, …) never enter the window
 * regardless of scope.
 */
export function selectWindow(events, fromSeqExclusive, maxMessages, scope = DEFAULT_MESSAGE_SCOPE) {
    const selected = events.filter(event => countsTowardExtraction(event, scope) && event.seq > fromSeqExclusive);
    return takeTail(selected, maxMessages);
}
/**
 * Byte-aware truncation that never splits a UTF-8 sequence: the boundary is
 * walked back to a clean continuation start, so CJK and other multibyte text
 * stays valid (no replacement chars introduced).
 */
export function truncateBytes(text, maxBytes) {
    if (maxBytes <= 0)
        return '';
    const bytes = Buffer.from(text, 'utf8');
    if (bytes.length <= maxBytes)
        return text;
    let end = maxBytes;
    while (end > 0 && end <= bytes.length && (bytes[end] & 0b11000000) === 0b10000000)
        end -= 1;
    return bytes.subarray(0, end).toString('utf8');
}
/** The message-content block list carried by an event, tolerant of both shapes. */
export function messageBlocksOf(data) {
    const record = data;
    if (record !== null && typeof record === 'object') {
        const message = record.message;
        if (typeof message === 'object' && message !== null && Array.isArray(message.content)) {
            return message.content;
        }
        if (Array.isArray(record.content))
            return record.content;
    }
    return [];
}
/** Render one content block to its text contribution. */
export function blockText(block, toolResultMaxBytes) {
    if (typeof block !== 'object' || block === null)
        return undefined;
    const b = block;
    switch (b.type) {
        case 'text':
            return typeof b.text === 'string' ? b.text : undefined;
        case 'tool-call': {
            const name = typeof b.name === 'string' ? b.name : '?';
            const args = typeof b.arguments === 'string' ? ' ' + truncateBytes(b.arguments, 200) : '';
            return `[tool-call ${name}${args}]`;
        }
        case 'tool-result': {
            const inner = Array.isArray(b.content) ? renderBlocks(b.content, toolResultMaxBytes) : '';
            const id = typeof b.id === 'string' ? b.id : '';
            return `[tool-result ${id}] ${truncateBytes(inner, toolResultMaxBytes)}`;
        }
        default:
            return undefined;
    }
}
/** Concatenate block texts, truncating per `toolResultMaxBytes`. */
export function renderBlocks(blocks, toolResultMaxBytes) {
    const parts = [];
    for (const block of blocks) {
        const text = blockText(block, toolResultMaxBytes);
        if (text !== undefined && text !== '')
            parts.push(text);
    }
    return parts.join(' ');
}
/** One rendered line for an event, prefixed by its role. */
export function renderEventText(event, toolResultMaxBytes) {
    const blocks = messageBlocksOf(event.data);
    const body = renderBlocks(blocks, toolResultMaxBytes);
    const prefix = event.type === 'user/message' ? 'user' : event.type === 'tool/result' ? 'tool' : 'assistant';
    return body === '' ? `[${prefix} (no text)]` : `[${prefix}] ${body}`;
}
//# sourceMappingURL=window.js.map