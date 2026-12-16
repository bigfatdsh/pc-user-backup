/**
 * Host 级全量 LLM 用量账本：挂在公开 `llm/stream` 瀑布钩子上，捕获**不进入
 * 会话日志**或需要单独归因的模型调用。
 *
 * ## 分类规则（避免与会话投影重复计）
 *
 * - `purpose === 'compaction'`（有 sessionId）：压缩调用先记入待匹配的
 *   compaction 账本；成功的 `compaction/summary` 事件（带 usage）到达时按
 *   usage/provider/model 匹配并移除，避免与会话投影重复计；失败/中止而没有
 *   summary 事件时，这条 provider-reported usage 仍保留在会话附加上，避免漏计。
 *   没有 sessionId 的 compaction 调用只能进入后台桶。
 * - `sessionId` 有、`purpose` 缺失：主 agent-loop 请求；它已由会话里的
 *   `assistant/message` / `assistant/attempt` 投影计入，这里**跳过**。
 * - `sessionId` 有、`purpose` 存在（如 `session-title`、`auto-review`、
 *   `timeline-report`）：**会话附加费用**，按 sessionId 归到该会话桶；
 *   端点会把它加到根会话或子代理会话上。
 * - 没有 `sessionId`（如 memory-lite 提取）：**后台 / 未归因桶**，按消息
 *   `source.kind`（例如 `plugin:dsh-memory-lite`）或 purpose 标识来源。
 *
 * ## 不干扰正常流
 *
 * 观察者只包装 `next()` 返回的 AsyncIterable：每个 chunk 原样 `yield`，不缓存、
 * 不改写、不吞错误或取消；流结束时（含 throw / return）用 `finally` 记录最后
 * 一个 `usage` chunk。跳过类请求直接返回原始 `next()`，连包装都没有。
 *
 * 所有记录都按当前计价配置换算为微元；查不到单价的调用只累计 `unpricedTokens`
 * 并在 `unpricedModels` 里记下模型名，不猜价。内存账本有界：最多追踪 1024 个
 * 会话桶、512 条最近调用明细，桶内明细键与未计价模型键各最多 64 个。
 *
 * @module dsh-session-cost/ledger
 */

import { attemptMicros, isPeakAt, resolvePrice } from './pricing.js'
import { normalizeTokenUsage, totalTokens } from './usage.js'

/** 同时在记的会话桶上限。 */
const MAX_TRACKED_SESSIONS = 1024

/** 最近调用明细上限（用于诊断/测试，不参与总额）。 */
const MAX_RECENT_CALLS = 512

/** 单个桶内的 purpose/source 分类键上限。 */
const MAX_BREAKDOWN_KEYS = 64

/** 单个桶记录的未计价模型名上限。 */
const MAX_MODEL_KEYS = 64

/** 单个会话待匹配的 compaction 调用上限。 */
const MAX_PENDING_COMPACTIONS = 32

/** 空聚合桶。 */
function emptyAggregate() {
  return {
    micros: 0,
    unpricedTokens: 0,
    calls: 0,
    byKey: {},
    unpricedModels: {},
  }
}

/** 给模型名记未计价 token（有界，超出归入“其他”）。 */
function addUnpricedModel(models, model, tokens) {
  if (tokens <= 0) return
  if (Object.prototype.hasOwnProperty.call(models, model)) {
    models[model] += tokens
    return
  }
  if (Object.keys(models).length >= MAX_MODEL_KEYS) {
    models['(其他)'] = (models['(其他)'] ?? 0) + tokens
    return
  }
  models[model] = tokens
}

/** 把一次调用加入聚合桶。 */
function addToAggregate(aggregate, key, entry, modelKey) {
  aggregate.micros += entry.micros
  aggregate.unpricedTokens += entry.unpricedTokens
  aggregate.calls += 1
  if (entry.unpricedTokens > 0) addUnpricedModel(aggregate.unpricedModels, modelKey, entry.unpricedTokens)
  let group = aggregate.byKey[key]
  if (group === undefined) {
    if (Object.keys(aggregate.byKey).length >= MAX_BREAKDOWN_KEYS) key = '(其他)'
    group = aggregate.byKey[key] ?? (aggregate.byKey[key] = { micros: 0, unpricedTokens: 0, calls: 0 })
  }
  group.micros += entry.micros
  group.unpricedTokens += entry.unpricedTokens
  group.calls += 1
}

/** 复制聚合桶为可序列化对象。 */
function cloneAggregate(aggregate, keyName) {
  const breakdown = {}
  for (const [key, value] of Object.entries(aggregate.byKey)) {
    breakdown[key] = { micros: value.micros, unpricedTokens: value.unpricedTokens, calls: value.calls }
  }
  return {
    micros: aggregate.micros,
    unpricedTokens: aggregate.unpricedTokens,
    calls: aggregate.calls,
    [keyName]: breakdown,
    unpricedModels: { ...aggregate.unpricedModels },
  }
}

/** 复制一条调用明细。 */
function cloneEntry(entry) {
  return { ...entry, usage: { ...entry.usage } }
}

/** 两个归一化 usage 是否完全相同。 */
function sameUsage(left, right) {
  return left.uncachedInputTokens === right.uncachedInputTokens
    && left.outputTokens === right.outputTokens
    && left.cacheReadTokens === right.cacheReadTokens
    && left.cacheWriteTokens === right.cacheWriteTokens
}

/** 把一次待匹配 compaction 调用并入复制出来的会话视图。 */
function addEntryToView(view, keyName, key, entry, modelKey) {
  view.micros += entry.micros
  view.unpricedTokens += entry.unpricedTokens
  view.calls += 1
  if (entry.unpricedTokens > 0) addUnpricedModel(view.unpricedModels, modelKey, entry.unpricedTokens)
  let group = view[keyName][key]
  if (group === undefined) {
    if (Object.keys(view[keyName]).length >= MAX_BREAKDOWN_KEYS) key = '(其他)'
    group = view[keyName][key] ?? (view[keyName][key] = { micros: 0, unpricedTokens: 0, calls: 0 })
  }
  group.micros += entry.micros
  group.unpricedTokens += entry.unpricedTokens
  group.calls += 1
}

/**
 * 从请求消息里读调用方来源插件。
 * memory-lite 这类直接调用会把 `source.kind` 写成 `plugin:<包名>`。
 *
 * @param options - `GenerateOptions` 形状的对象。
 * @returns 首选的来源 kind，或 undefined。
 */
export function messageSourceOf(options) {
  if (!Array.isArray(options?.messages)) return undefined
  const kinds = new Set()
  for (const message of options.messages) {
    const kind = message?.source?.kind
    if (typeof kind === 'string' && kind.trim() !== '') kinds.add(kind.trim())
  }
  if (kinds.size === 0) return undefined
  const sorted = [...kinds].sort()
  return sorted.find((kind) => kind.startsWith('plugin:')) ?? sorted[0]
}

/**
 * 给一次 `llm/stream` 请求分类。
 *
 * @param options - `GenerateOptions` 形状的对象。
 * @returns `{ kind: 'skip' | 'session' | 'background', ... }`。
 */
export function classifyLlmStream(options) {
  const purpose = typeof options?.purpose === 'string' && options.purpose.trim() !== ''
    ? options.purpose.trim()
    : undefined
  const rawSessionId = options?.sessionId
  const sessionId = typeof rawSessionId === 'string' && rawSessionId !== '' ? rawSessionId : undefined

  // 先判跳过类，避免主 agent-loop 请求白扫描整段 messages。
  if (sessionId !== undefined && purpose === undefined) {
    return { kind: 'skip', reason: 'main-agent-loop', sessionId }
  }
  if (purpose === 'compaction') {
    const source = messageSourceOf(options)
    if (sessionId !== undefined) {
      return {
        kind: 'compaction',
        sessionId,
        purpose: 'compaction',
        source: source ?? null,
        key: 'compaction',
      }
    }
    const key = source ?? 'purpose:compaction'
    return { kind: 'background', sessionId: null, purpose: 'compaction', source: source ?? null, key }
  }
  const source = messageSourceOf(options)
  if (sessionId !== undefined) {
    return {
      kind: 'session',
      sessionId,
      purpose: purpose ?? 'auxiliary',
      source: source ?? null,
      key: purpose ?? 'auxiliary',
    }
  }
  const key = source ?? (purpose !== undefined ? `purpose:${purpose}` : 'unattributed')
  return { kind: 'background', sessionId: null, purpose: purpose ?? null, source: source ?? null, key }
}

/**
 * 观察一条流：原样透传 chunk，结束时把最后一个 provider usage 记入账本。
 *
 * @param inner - 下游 `next()` 返回的 AsyncIterable。
 * @param classification - {@link classifyLlmStream} 的结果。
 * @param streamOptions - 原始 GenerateOptions。
 * @param at - 请求发起时刻。
 * @param record - 记账回调。
 */
async function* observeChunks(inner, classification, streamOptions, at, record) {
  let lastUsage
  try {
    for await (const chunk of inner) {
      if (chunk !== null && typeof chunk === 'object' && chunk.type === 'usage') {
        lastUsage = chunk.usage
      }
      yield chunk
    }
  } finally {
    if (lastUsage !== undefined) record(classification, streamOptions, lastUsage, at)
  }
}

/**
 * 创建 Host 级用量账本。
 *
 * @param options - {@link resolvePricingOptions} 的结果。
 * @returns 账本：`observeStream` / `classify` / `session` / `background` / `snapshot`。
 */
export function createUsageLedger(options) {
  const sessions = new Map()
  const pendingCompactions = new Map()
  const background = emptyAggregate()
  const recent = []

  function record(classification, streamOptions, rawUsage, at) {
    const sample = normalizeTokenUsage(rawUsage)
    if (sample === null) return false
    const provider = typeof streamOptions?.provider === 'string' ? streamOptions.provider : ''
    const model = typeof streamOptions?.model === 'string' ? streamOptions.model : ''
    const route = provider !== '' && model !== '' ? { provider, model } : null
    const peak = Boolean(options.peakPricing) && isPeakAt(at, options.holidays)
    const price = resolvePrice(route === null ? undefined : route.model, options, peak)
    const micros = price === undefined ? 0 : attemptMicros(sample, price)
    const tokens = totalTokens(sample)
    const unpricedTokens = price === undefined ? tokens : 0
    const modelKey = route?.model ?? (model !== '' ? model : '(unknown)')
    const entry = {
      at,
      provider,
      model,
      sessionId: classification.sessionId ?? null,
      purpose: classification.purpose ?? null,
      source: classification.source ?? null,
      usage: sample,
      micros,
      unpricedTokens,
    }
    recent.push(entry)
    if (recent.length > MAX_RECENT_CALLS) recent.shift()

    if (classification.kind === 'compaction') {
      const sessionId = classification.sessionId
      if (typeof sessionId === 'string' && sessionId !== '') {
        let pending = pendingCompactions.get(sessionId)
        if (pending === undefined) {
          pending = []
          pendingCompactions.set(sessionId, pending)
          if (pendingCompactions.size > MAX_TRACKED_SESSIONS) {
            const oldest = pendingCompactions.keys().next().value
            if (oldest !== undefined) pendingCompactions.delete(oldest)
          }
        }
        pending.push({ entry: cloneEntry(entry), modelKey })
        while (pending.length > MAX_PENDING_COMPACTIONS) pending.shift()
        return true
      }
    }
    if (classification.kind === 'session') {
      const sessionId = classification.sessionId
      let bucket = sessions.get(sessionId)
      if (bucket === undefined) {
        bucket = emptyAggregate()
        sessions.set(sessionId, bucket)
        if (sessions.size > MAX_TRACKED_SESSIONS) {
          const oldest = sessions.keys().next().value
          if (oldest !== undefined) sessions.delete(oldest)
        }
      } else {
        // 刷新最近使用的顺序。
        sessions.delete(sessionId)
        sessions.set(sessionId, bucket)
      }
      addToAggregate(bucket, classification.key ?? classification.purpose ?? 'auxiliary', entry, modelKey)
    } else {
      addToAggregate(background, classification.key ?? 'unattributed', entry, modelKey)
    }
    return true
  }

  return {
    classify: classifyLlmStream,

    /**
     * 包装一次 `llm/stream` 调用。跳过类直接透传原流；辅助/后台类原样透传
     * 每个 chunk/错误/取消，只在流结束时记账。
     */
    observeStream(streamOptions, next) {
      const classification = classifyLlmStream(streamOptions)
      if (classification.kind === 'skip') return next()
      const at = Date.now()
      const inner = next()
      return observeChunks(inner, classification, streamOptions, at, record)
    },

    /** 某会话的附加费用聚合。 */
    session(sessionId) {
      const bucket = sessions.get(sessionId)
      const view = bucket === undefined ? cloneAggregate(emptyAggregate(), 'byPurpose') : cloneAggregate(bucket, 'byPurpose')
      const pending = pendingCompactions.get(sessionId)
      if (pending !== undefined) {
        for (const item of pending) addEntryToView(view, 'byPurpose', 'compaction', item.entry, item.modelKey)
      }
      return view
    },

    /**
     * 成功的 `compaction/summary` 事件到达：按 usage/provider/model 匹配并移除对应
     * 待匹配记录，避免与会话投影重复计。匹配不到（例如插件晚加载）时返回 false。
     */
    confirmCompactionUsage(sessionId, eventData) {
      if (typeof sessionId !== 'string') return false
      const pending = pendingCompactions.get(sessionId)
      if (!Array.isArray(pending) || pending.length === 0) return false
      const sample = normalizeTokenUsage(eventData?.usage)
      const provider = typeof eventData?.provider === 'string' ? eventData.provider : undefined
      const model = typeof eventData?.model === 'string' ? eventData.model : undefined
      let index = -1
      if (sample !== null) {
        index = pending.findIndex((item) => sameUsage(item.entry.usage, sample)
          && (model === undefined || item.entry.model === model)
          && (provider === undefined || item.entry.provider === provider))
      }
      if (index === -1 && model !== undefined) {
        index = pending.findIndex((item) => item.entry.model === model
          && (provider === undefined || item.entry.provider === provider))
      }
      if (index === -1) index = pending.length - 1
      pending.splice(index, 1)
      if (pending.length === 0) pendingCompactions.delete(sessionId)
      return true
    },

    /** 无 sessionId 的后台/未归因费用聚合。 */
    background() {
      return cloneAggregate(background, 'bySource')
    },

    /** 完整诊断快照（含最近调用明细）；测试用，不直接下发客户端。 */
    snapshot() {
      const sessionSnapshot = {}
      for (const [sessionId, bucket] of sessions) {
        sessionSnapshot[sessionId] = cloneAggregate(bucket, 'byPurpose')
      }
      return {
        sessions: sessionSnapshot,
        background: cloneAggregate(background, 'bySource'),
        recent: recent.map(cloneEntry),
        pendingCompactions: Object.fromEntries(
          [...pendingCompactions].map(([sessionId, list]) => [sessionId, list.map((item) => cloneEntry(item.entry))]),
        ),
      }
    },
  }
}
