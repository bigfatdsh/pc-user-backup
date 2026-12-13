/**
 * Parse the extraction LLM's structured output into a concrete memory
 * mutation decision. Tolerates code fences, prose, full-width braces/quotes,
 * and broken-brace JSON; rejects anything outside the closed vocabulary.
 * @module dsh-memory-lite/src/extract/decision
 */
import { parseSummaryField } from '../summary.js';
export const DECISION_KINDS = ['create', 'merge', 'update', 'skip'];
/** Extraction decisions never delete; `forget` stays a user-only tool. */
export const DECISION_ALLOWED = new Set(['create', 'merge', 'update', 'skip']);
/** Locate and parse the JSON object in the model's answer. */
export function parseDecision(text) {
    const json = extractJsonObject(text);
    const parsed = JSON.parse(json);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new Error(`extraction decision is not an object: ${json.slice(0, 200)}`);
    }
    const record = parsed;
    const kind = typeof record.decision === 'string' ? record.decision : '';
    if (!DECISION_ALLOWED.has(kind)) {
        throw new Error(`extraction decision must be one of ${DECISION_KINDS.join('/')}, got ${JSON.stringify(kind)}`);
    }
    switch (kind) {
        case 'create': {
            // Accept `topic` (v1.0 canonical) and fall back to legacy `category` if emitted.
            const topic = str(record.topic) || str(record.category);
            const title = str(record.title);
            const content = str(record.content);
            if (topic === '' || title === '' || content === '') {
                throw new Error('create decision requires topic, title, and content');
            }
            const summaryVerdict = parseSummaryField(record.summary);
            return { kind, topic, title, content, ...(summaryVerdict === undefined ? {} : { summaryVerdict }) };
        }
        case 'merge':
        case 'update': {
            const path = str(record.path);
            const content = str(record.content);
            if (path === '' || content === '') {
                throw new Error(`${kind} decision requires path and content`);
            }
            // merge never asks for a summary; the body writer re-judges it afterwards.
            const summaryVerdict = kind === 'update' ? parseSummaryField(record.summary) : undefined;
            return { kind, path, content, ...(summaryVerdict === undefined ? {} : { summaryVerdict }) };
        }
        default: {
            const reason = str(record.reason);
            return { kind: 'skip', ...(reason === '' ? {} : { reason }) };
        }
    }
}
/** Normalize full-width brace/quote characters the model may emit. */
function normalizeFullWidth(text) {
    return text
        .replaceAll('｛', '{')
        .replaceAll('｝', '}')
        .replaceAll('\uFF02', '"');
}
/** The first balanced `{...}` region in the answer, or rebuilt from `"key": "value"` pairs. */
export function extractJsonObject(text) {
    const normalized = normalizeFullWidth(text);
    const balanced = scanBalanced(normalized);
    if (balanced !== undefined)
        return balanced;
    const rebuilt = rebuildFromPairs(normalized);
    if (rebuilt !== undefined)
        return rebuilt;
    throw new Error('extraction answer contains no JSON object');
}
function scanBalanced(text) {
    const start = text.indexOf('{');
    if (start === -1)
        return undefined;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i += 1) {
        const ch = text[i];
        if (inString) {
            if (escaped)
                escaped = false;
            else if (ch === '\\')
                escaped = true;
            else if (ch === '"')
                inString = false;
            continue;
        }
        if (ch === '"')
            inString = true;
        else if (ch === '{')
            depth += 1;
        else if (ch === '}') {
            depth -= 1;
            if (depth === 0)
                return text.slice(start, i + 1);
        }
    }
    return undefined;
}
function rebuildFromPairs(text) {
    const pairRe = /"([A-Za-z_][A-Za-z0-9_]*)":\s*("(?:\\.|[^"\\])*"|true|false|null|-?\d+(?:\.\d+)?)/g;
    const pairs = [];
    let match;
    while ((match = pairRe.exec(text)) !== null) {
        pairs.push([match[1], match[2]]);
        pairRe.lastIndex = match.index + match[0].length;
    }
    if (pairs.length === 0)
        return undefined;
    return '{' + pairs.map(([key, value]) => JSON.stringify(key) + ':' + value).join(',') + '}';
}
function str(value) {
    return typeof value === 'string' ? value.trim() : '';
}
/** Parse the reconcile model's answer (`noop` or `patch` with line-targeted ops). */
export function parseReconcile(text) {
    const parsed = JSON.parse(extractJsonObject(text));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new Error('reconcile decision is not an object');
    }
    const record = parsed;
    const kind = typeof record.decision === 'string' ? record.decision : '';
    if (kind === 'noop') {
        const reason = str(record.reason);
        return { kind: 'noop', ...(reason === '' ? {} : { reason }) };
    }
    if (kind !== 'patch') {
        throw new Error(`reconcile decision must be noop or patch, got ${JSON.stringify(kind)}`);
    }
    if (!Array.isArray(record.ops) || record.ops.length === 0) {
        throw new Error('patch decision requires a non-empty ops array');
    }
    const ops = record.ops.map((raw, index) => {
        if (typeof raw !== 'object' || raw === null)
            throw new Error(`patch op ${index} is not an object`);
        const op = raw;
        switch (op.op) {
            case 'replace':
                return { op: 'replace', line: int(op.line, index), content: nonEmpty(op.content, index) };
            case 'delete':
                return { op: 'delete', line: int(op.line, index) };
            case 'insert':
                return { op: 'insert', after: int(op.after, index), content: nonEmpty(op.content, index) };
            case 'append':
                return { op: 'append', content: nonEmpty(op.content, index) };
            default:
                throw new Error(`patch op ${index} has unknown op ${JSON.stringify(op.op)}`);
        }
    });
    const summaryVerdict = parseSummaryField(record.summary);
    return { kind: 'patch', ops, ...(summaryVerdict === undefined ? {} : { summaryVerdict }) };
}
/**
 * Parse the dedicated re-summarize answer (`{"summary":"keep"}` or
 * `{"summary":"..."}`). Throws when no usable verdict is present.
 */
export function parseSummaryAnswer(text) {
    const parsed = JSON.parse(extractJsonObject(text));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new Error('summary answer is not an object');
    }
    const verdict = parseSummaryField(parsed.summary);
    if (verdict === undefined)
        throw new Error('summary answer has no usable "summary" field');
    return verdict;
}
function int(value, index) {
    if (typeof value !== 'number' || !Number.isInteger(value))
        throw new Error(`patch op ${index} needs an integer line number`);
    return value;
}
function nonEmpty(value, index) {
    const text = str(value);
    if (text === '')
        throw new Error(`patch op ${index} needs non-empty content`);
    return text;
}
//# sourceMappingURL=decision.js.map