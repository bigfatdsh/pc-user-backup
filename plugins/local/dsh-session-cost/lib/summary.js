/**
 * 费用树汇总：把「当前会话 + 后代子代理会话 + 附加费用 + 后台/未归因费用」
 * 拼成一份可下发浏览器的 JSON。
 *
 * 数据来源全部是 DSH 公开契约：
 * - 会话主费用：`sessionCost` 会话投影（live 时走 `ctx.sessionProjections.getProjections`，
 *   冷会话走 `ctx.sessionQuery.observeSession` 的投影快照）；
 * - 子代理后代：`ctx.subagents.listDescendants(rootSessionId, signal)`；
 * - 附加/后台：Host 级 `llm/stream` 账本（见 `./ledger.js`）。
 *
 * 去重口径：
 * - 主 agent-loop 的 llm/stream 调用不进入账本（已由会话投影计入）；
 *   `purpose:'compaction'` 先记入待匹配账本，`compaction/summary` 事件到达后按
 *   usage/provider/model 确认移除，失败/无 summary 的压缩 usage 保留为附加；
 * - 根会话 = 根投影主费用 + 根附加费用；
 * - 每个后代 = 该会话投影主费用 + 该会话附加费用（listDescendants 已去重）；
 * - 后台桶只包含没有 sessionId 的调用；
 * - 合计 = 根会话 + 所有后代 + 后台，三者互不重叠。
 *
 * @module dsh-session-cost/summary
 */

const SUMMARY_SCHEMA_VERSION = 1

function serviceOf(ctx, name) {
  if (ctx === undefined || ctx === null) return undefined
  if (typeof ctx.get === 'function') return ctx.get(name)
  return ctx[name]
}

function countOf(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0
}

function copyModelMap(value) {
  const out = {}
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return out
  for (const [key, tokens] of Object.entries(value)) {
    const count = countOf(tokens)
    if (count > 0) out[key] = count
  }
  return out
}

function mergeModels(target, source) {
  for (const [model, tokens] of Object.entries(source)) {
    if (tokens > 0) target[model] = (target[model] ?? 0) + tokens
  }
}

function messageOf(error) {
  if (error === undefined || error === null) return undefined
  if (error instanceof Error) return error.message
  return String(error)
}

function disposeObservation(observation) {
  if (observation === undefined || observation === null) return
  try {
    const dispose = typeof Symbol.dispose === 'symbol' ? observation[Symbol.dispose] : undefined
    if (typeof dispose === 'function') dispose.call(observation)
    else if (typeof observation.dispose === 'function') observation.dispose()
  } catch {
    // 释放失败不影响读取结果。
  }
}

function normalizeCostValue(value) {
  if (typeof value !== 'object' || value === null) return undefined
  return {
    micros: countOf(value.micros),
    unpricedTokens: countOf(value.unpricedTokens),
    estimatedMicros: countOf(value.estimatedMicros),
    estimatedRequests: countOf(value.estimatedRequests),
    unpricedByModel: copyModelMap(value.unpricedByModel),
  }
}

function normalizeTitleValue(value) {
  return typeof value === 'string' && value !== '' ? value : undefined
}

function emptyCost(available, error) {
  return {
    available,
    ...(error === undefined ? {} : { error }),
    micros: 0,
    unpricedTokens: 0,
    estimatedMicros: 0,
    estimatedRequests: 0,
    unpricedByModel: {},
    title: undefined,
  }
}

/**
 * 读取一个会话的投影快照值（只取 `sessionCost` / `title`）。
 *
 * 优先 live session（零 I/O）；未挂载的冷会话通过 `sessionQuery.observeSession`
 * 读取准备态投影，读取后立即释放 observation。
 */
async function readSessionProjections(ctx, sessionId, signal) {
  const sessions = serviceOf(ctx, 'sessions')
  const live = typeof sessions?.get === 'function' ? sessions.get(sessionId) : undefined
  const registry = serviceOf(ctx, 'sessionProjections')
  const keys = ['sessionCost', 'title']
  let liveError
  if (live !== undefined && registry !== undefined) {
    try {
      const snapshot = typeof registry.getProjections === 'function'
        ? registry.getProjections(live, keys)
        : typeof registry.snapshot === 'function'
          ? registry.snapshot(live, keys)
          : undefined
      if (snapshot?.error !== undefined && snapshot?.error !== null) {
        liveError = messageOf(snapshot.error) ?? 'projection snapshot error'
      } else if (snapshot?.values !== undefined) {
        return { values: snapshot.values }
      }
    } catch (error) {
      liveError = messageOf(error) ?? 'projection read failed'
    }
  }

  const query = serviceOf(ctx, 'sessionQuery')
  if (typeof query?.observeSession === 'function') {
    let observation
    try {
      observation = await query.observeSession(sessionId, signal === undefined ? {} : { signal })
      const values = observation?.projections?.values
      if (values !== undefined) return { values }
      return { error: 'projection snapshot unavailable' }
    } catch (error) {
      return { error: liveError ?? messageOf(error) ?? 'session observation failed' }
    } finally {
      disposeObservation(observation)
    }
  }

  if (live !== undefined) return { error: liveError ?? 'projection registry unavailable' }
  return { error: liveError ?? 'session query and live session unavailable' }
}

/**
 * 读取一个会话的主费用投影（不与附加费用合并）。
 *
 * @param ctx - Cordis 上下文（测试可为带 get 的替身）。
 * @param sessionId - 会话 id。
 * @param signal - 可选取消信号（透传给冷读取）。
 * @returns 归一化费用或 unavailable 标记。
 */
export async function readSessionCost(ctx, sessionId, signal) {
  const result = await readSessionProjections(ctx, sessionId, signal)
  if (result.values === undefined) return emptyCost(false, result.error)
  const cost = normalizeCostValue(result.values.sessionCost)
  if (cost === undefined) {
    return { ...emptyCost(false, 'sessionCost projection unavailable'), title: normalizeTitleValue(result.values.title) }
  }
  return {
    available: true,
    ...cost,
    title: normalizeTitleValue(result.values.title),
  }
}

/**
 * 列出 root 的全部后代子代理（公开 `ctx.subagents.listDescendants`）。
 * 服务缺失或读取失败时降级为空列表并带错误说明。
 */
async function listDescendants(ctx, rootSessionId, signal) {
  const subagents = serviceOf(ctx, 'subagents')
  if (typeof subagents?.listDescendants !== 'function') {
    return { entries: [], degraded: true, error: 'subagents service unavailable' }
  }
  try {
    const entries = await subagents.listDescendants(rootSessionId, signal)
    return { entries: Array.isArray(entries) ? entries : [], degraded: false, error: undefined }
  } catch (error) {
    return { entries: [], degraded: true, error: messageOf(error) ?? 'subagent listing failed' }
  }
}

function aggregateUnpricedModels(root, items, background) {
  const models = {}
  mergeModels(models, root.unpricedByModel)
  mergeModels(models, root.extras.unpricedModels)
  for (const item of items) {
    mergeModels(models, item.unpricedByModel)
    mergeModels(models, item.extras.unpricedModels)
  }
  mergeModels(models, background.unpricedModels)
  return Object.entries(models)
    .map(([model, tokens]) => ({ model, tokens }))
    .sort((left, right) => right.tokens - left.tokens || left.model.localeCompare(right.model))
}

/**
 * 组装当前会话树的完整费用汇总。
 *
 * @param ctx - Cordis 上下文。
 * @param ledger - {@link createUsageLedger} 创建的账本。
 * @param options - 计价选项。
 * @param rootSessionId - 当前会话 id。
 * @param meta - `{ signal?, now? }`。
 * @returns 可直接 JSON 序列化的汇总对象。
 */
export async function buildCostSummary(ctx, ledger, options, rootSessionId, meta = {}) {
  if (typeof rootSessionId !== 'string' || rootSessionId === '') {
    throw new TypeError('sessionId must be a non-empty string')
  }
  const { signal, now = Date.now() } = meta
  const rootCost = await readSessionCost(ctx, rootSessionId, signal)
  const rootExtras = ledger.session(rootSessionId)
  const root = {
    id: rootSessionId,
    title: rootCost.title ?? null,
    available: rootCost.available,
    ...(rootCost.error === undefined ? {} : { error: rootCost.error }),
    mainMicros: rootCost.micros,
    unpricedTokens: rootCost.unpricedTokens,
    estimatedMicros: rootCost.estimatedMicros,
    estimatedRequests: rootCost.estimatedRequests,
    unpricedByModel: rootCost.unpricedByModel,
    extras: rootExtras,
    totalMicros: rootCost.micros + rootExtras.micros,
    totalUnpricedTokens: rootCost.unpricedTokens + rootExtras.unpricedTokens,
  }

  const tree = await listDescendants(ctx, rootSessionId, signal)
  let incomplete = !rootCost.available || tree.degraded
  const diagnostics = []
  const items = []
  let subagentMicros = 0
  let subagentUnpricedTokens = 0
  let subagentEstimatedMicros = 0
  let subagentEstimatedRequests = 0

  for (const entry of tree.entries) {
    if (entry === null || typeof entry !== 'object') continue
    if (entry.kind === 'diagnostic') {
      incomplete = true
      diagnostics.push({
        id: typeof entry.id === 'string' ? entry.id : '',
        parentId: typeof entry.parentId === 'string' ? entry.parentId : null,
        depth: countOf(entry.depth),
        path: typeof entry.path === 'string' ? entry.path : null,
        reason: typeof entry.reason === 'string' ? entry.reason : 'unavailable',
      })
      continue
    }
    if (entry.kind !== 'child') {
      incomplete = true
      diagnostics.push({ id: String(entry.id ?? ''), parentId: null, depth: 0, path: null, reason: 'unsupported' })
      continue
    }
    if (typeof entry.id !== 'string' || entry.id === '') continue
    const cost = await readSessionCost(ctx, entry.id, signal)
    const extras = ledger.session(entry.id)
    if (!cost.available) incomplete = true
    const item = {
      id: entry.id,
      parentId: typeof entry.parentId === 'string' ? entry.parentId : rootSessionId,
      depth: countOf(entry.depth) || 1,
      path: typeof entry.path === 'string' ? entry.path : null,
      label: typeof entry.label === 'string' ? entry.label : null,
      name: typeof entry.name === 'string' ? entry.name : null,
      mode: typeof entry.mode === 'string' ? entry.mode : 'unknown',
      activity: typeof entry.activity === 'string' ? entry.activity : null,
      available: cost.available,
      ...(cost.error === undefined ? {} : { error: cost.error }),
      title: cost.title ?? null,
      mainMicros: cost.micros,
      unpricedTokens: cost.unpricedTokens,
      estimatedMicros: cost.estimatedMicros,
      estimatedRequests: cost.estimatedRequests,
      unpricedByModel: cost.unpricedByModel,
      extras,
      totalMicros: cost.micros + extras.micros,
      totalUnpricedTokens: cost.unpricedTokens + extras.unpricedTokens,
    }
    items.push(item)
    subagentMicros += item.totalMicros
    subagentUnpricedTokens += item.totalUnpricedTokens
    if (cost.available) {
      subagentEstimatedMicros += cost.estimatedMicros
      subagentEstimatedRequests += cost.estimatedRequests
    }
  }

  const background = ledger.background()
  const unpricedModels = aggregateUnpricedModels(root, items, background)
  const totals = {
    sessionMicros: root.totalMicros,
    sessionUnpricedTokens: root.totalUnpricedTokens,
    subagentMicros,
    subagentUnpricedTokens,
    backgroundMicros: background.micros,
    backgroundUnpricedTokens: background.unpricedTokens,
    totalMicros: root.totalMicros + subagentMicros + background.micros,
    totalUnpricedTokens: root.totalUnpricedTokens + subagentUnpricedTokens + background.unpricedTokens,
    estimatedMicros: rootCost.estimatedMicros + subagentEstimatedMicros,
    estimatedRequests: rootCost.estimatedRequests + subagentEstimatedRequests,
    unpricedModels,
    incomplete,
  }

  return {
    schemaVersion: SUMMARY_SCHEMA_VERSION,
    generatedAt: typeof now === 'number' ? now : Date.now(),
    sessionId: rootSessionId,
    currency: options.currency,
    peakPricing: options.peakPricing,
    officialPricing: options.useOfficial !== false,
    customPricing: (Array.isArray(options.custom) && options.custom.length > 0) || options.fallback !== undefined,
    root,
    subagents: {
      count: items.length,
      totalMicros: subagentMicros,
      totalUnpricedTokens: subagentUnpricedTokens,
      degraded: tree.degraded || diagnostics.length > 0,
      error: tree.error ?? null,
      diagnostics,
      items,
    },
    background,
    totals,
  }
}
