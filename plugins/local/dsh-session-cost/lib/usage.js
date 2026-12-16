/**
 * Token usage 归一化：把 provider 报的 `TokenUsage` 变成四个互不重叠的桶，
 * 以及从 assistant stream 里取最后一个 usage chunk。
 *
 * DSH 的 `TokenUsage.inputTokens` 已经是**未命中输入**（`totalTokens` 等于三个
 * 输入桶加输出），所以这里不做任何相减；缺失的缓存字段按 0 处理。
 *
 * @module dsh-session-cost/usage
 */

/** 一个 token 桶必须是非负安全整数。 */
export function countToken(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

/**
 * 把 provider 报的 usage 归一化成四个互不重叠的桶。
 *
 * @param usage - `TokenUsage` 形状的对象。
 * @returns 归一化后的桶，字段非法时返回 null。
 */
export function normalizeTokenUsage(usage) {
  if (typeof usage !== 'object' || usage === null) return null
  const uncached = countToken(usage.inputTokens)
  const output = countToken(usage.outputTokens)
  if (uncached === undefined || output === undefined) return null
  const cacheRead = countToken(usage.cacheReadTokens ?? 0)
  const cacheWrite = countToken(usage.cacheWriteTokens ?? 0)
  if (cacheRead === undefined || cacheWrite === undefined) return null
  return {
    uncachedInputTokens: uncached,
    outputTokens: output,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
  }
}

/** 把四个桶加总成「这次请求一共动了多少 token」。 */
export function totalTokens(buckets) {
  return buckets.uncachedInputTokens + buckets.cacheReadTokens + buckets.cacheWriteTokens + buckets.outputTokens
}

/**
 * 读一条 durable assistant stream 里最后一个 usage chunk。
 *
 * 复刻 `@deepseek-ai/dsh-llm/assistant-stream` 的 `lastAssistantStreamChunk`：
 * 从尾部找 `{ type: 'chunk', chunk: { type: 'usage' } }`。
 *
 * @param stream - 事件的 `data.stream` 记录数组。
 * @returns 归一化后的桶，没有或非法时返回 null。
 */
export function streamTokenUsage(stream) {
  if (!Array.isArray(stream)) return null
  for (let index = stream.length - 1; index >= 0; index -= 1) {
    const record = stream[index]
    if (typeof record !== 'object' || record === null) continue
    if (record.type !== 'chunk') continue
    const chunk = record.chunk
    if (typeof chunk !== 'object' || chunk === null || chunk.type !== 'usage') continue
    return normalizeTokenUsage(chunk.usage)
  }
  return null
}
