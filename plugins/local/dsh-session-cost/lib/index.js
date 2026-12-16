/**
 * dsh-session-cost —— Host 半边：会话投影（主费用/回合）+ Host `llm/stream`
 * 账本（附加/后台）+ 费用树汇总端点（含子代理树）。
 *
 * ## 三条数据通路
 *
 * 1. 主会话与 compaction 有持久化会话事件，走 `ctx.sessionProjections` 的纯 fold，
 *    客户端用 `useProjection('sessionCost', selector, eq)` 读取。
 * 2. title/auto-review/memory-lite 等不产生会话 usage 事件的模型调用，走根作用域
 *    `llm/stream` 钩子记入 Host 账本（主 agent-loop 与 compaction 跳过避免重复）。
 * 3. 子代理树与附加/后台合计在 `GET /dsh-session-cost/summary?sessionId=...` 端点
 *    实时汇总，客户端展开查看明细；端点不可用时退回纯投影胶囊。
 *
 * ## 折叠口径
 *
 * 计费的基本单位是**一次模型请求**。一个 step 内可能因为失败重试产生多次
 * attempt，每次尝试单独记账：
 *
 * - 带 usage 的 `assistant/message` / `assistant/attempt`：按该次请求自己的
 *   usage 计价一次。
 * - 无 usage 的 `assistant/attempt`：这次尝试没有可计价数据，先记为「无 usage」。
 * - `llm/retry`：只有**这次 attempt 没有 usage**、且失败码属于
 *   `BILLED_FAILURE_CODES`（TRANSPORT / TIMEOUT / EMPTY_RESPONSE）时，才把这次
 *   失败的尝试挂进该 step 的待估列表；同一 step 多次失败各自保留一条，不再用
 *   `${turn}/${step}` 单键覆盖。RATE_LIMIT / SERVER 这类多半没被受理的失败不估。
 * - 同 step 后续一旦出现带 usage 的请求（成功 message，或带 usage 的 attempt），
 *   就作为参考给所有待估失败各估一次；同一 step 没有后续 usage 时，这些待估项
 *   在 step/end / turn/start 时丢弃，不凭空猜。
 *
 * 每次请求的单价由**它自己的路由与时刻**决定：
 * - 路由优先取该 step 的 `request/context` 或 `assistant/message.source`，再回落到
 *   `lastRoute`；所以跨模型重试时失败按失败时的模型、成功按新模型计价，而不是
 *   一律沿用旧模型。
 * - 时刻取该次 attempt 的发起时间（`step/start` 或 `llm/retry-started`），
 *   不是后续成功请求的时间。
 * - `compaction/summary` 的压缩摘要也是一次真实模型请求：按事件里的
 *   `provider` / `model` / `usage`、`compaction/start` 记录的时刻与该次压缩
 *   自己的路由计价；`turn !== null` 计入对应回合，`turn === null` 只计入会话
 *   总额；`compaction/end` 清理按 `compactionId` 记录的账本（有上限）。
 *
 * 解析不到单价的模型不会被猜价：它的 token 计入 `unpricedTokens`，界面据此
 * 显示「+」标记。
 *
 * ## 投影契约
 *
 * - `stateVersion` = 基础版本 + 归一化计价选项的稳定指纹，保证改价后旧会话的
 *   缓存状态被 DSH 丢弃并按新价重放，避免同一会话新旧价混用。
 * - `wire.summary = false`：完整 turns/messages 只在打开会话的快照里下发，
 *   不塞进每条会话列表 summary。
 * - `wire.view` 对同一展示字段返回稳定引用（按 state / `state.turns` 做 WeakMap
 *   缓存），发布时冻结 view 与复用的 turns/messages 映射，读方无法改坏 state；
 *   并与 `viewSchema.parse` 配合避免每次发布深拷贝整份索引。
 *
 * @module dsh-session-cost
 */

import {
  attemptMicros,
  estimateFailedAttemptMicros,
  holidayWarnings,
  isPeakAt,
  pricingFingerprint,
  resolvePrice,
  resolvePricingOptions,
} from './pricing.js'
import { array, bool, int, nullable, object, record, signedInt, str } from './schema.js'
import {
  normalizeTokenUsage as normalizeSample,
  streamTokenUsage as streamSample,
  totalTokens,
} from './usage.js'
import { createUsageLedger } from './ledger.js'
import { buildCostSummary } from './summary.js'

/** 投影键。客户端以 `useProjection('sessionCost', ...)` 读取。 */
export const PROJECTION_KEY = 'sessionCost'

/** Cordis 插件名；`cordis.patch.yml` 里的 id 即此。 */
export const name = 'session-cost'

/** 投影注册表是这个插件的全部意义所在：没有它，fiber 保持 pending。 */
export const inject = ['sessionProjections']

/** 费用树 JSON 端点路径（Host `webServer` 精确路由，客户端同源 fetch）。 */
export const SUMMARY_ROUTE = '/dsh-session-cost/summary'

/**
 * 运行时配置：currency / peakPricing / estimateFailedAttempts / prices /
 * defaultPrice / holidays。
 *
 * 校验与默认值都在 `./config.js` 里以 Standard Schema（`~standard`）实现——这是
 * Cordis 解析插件配置的唯一契约，且不依赖任何可能解析不到的外部包。`apply` 内部
 * 仍对每个字段做一次 `?? 兜底`，所以即使配置未经校验（例如 `Config` 被替换掉），
 * 行为依旧确定。
 */
export { Config } from './config.js'

/** 折叠语义/状态字段的基础版本（2 → 3 → 4 → 5 → 6；6 记录并跳过 fork 继承前缀）。 */
const BASE_STATE_VERSION = 6

/** 未闭合 compaction 记录的上限，防止日志缺失 compaction/end 时状态无限增长。 */
const MAX_TRACKED_COMPACTIONS = 64

/**
 * 从一条 assistant 消息里读它的路由。
 *
 * @param message - `event.data.message`。
 * @returns `{ provider, model }`，任一为空时返回 null（该请求不算「有路由」）。
 */
function messageRoute(message) {
  if (typeof message !== 'object' || message === null) return null
  const source = message.source
  if (typeof source !== 'object' || source === null) return null
  const provider = typeof source.provider === 'string' ? source.provider : ''
  const model = typeof source.model === 'string' ? source.model : ''
  return provider === '' || model === '' ? null : { provider, model }
}

/** 从 `request/context` 或 `compaction/summary` 等事件的 provider/model 字段读路由。 */
function contextRoute(data) {
  if (typeof data !== 'object' || data === null) return null
  const provider = typeof data.provider === 'string' ? data.provider : ''
  const model = typeof data.model === 'string' ? data.model : ''
  return provider === '' || model === '' ? null : { provider, model }
}

/** 按一次请求的 token 桶、路由与时刻计算金额和未计价 token。 */
function priceSample(options, sample, route, at) {
  const tokens = totalTokens(sample)
  const peak = options.peakPricing && isPeakAt(at, options.holidays)
  const price = resolvePrice(route === null ? undefined : route.model, options, peak)
  return {
    tokens,
    micros: price === undefined ? 0 : attemptMicros(sample, price),
    unpricedTokens: price === undefined ? tokens : 0,
  }
}

/** 读一个回合的当前累计；缺省时给出零值（含估算字段）。 */
function turnCostOf(previous) {
  if (previous !== undefined) return previous
  return { micros: 0, unpricedTokens: 0, estimatedMicros: 0, estimatedRequests: 0 }
}

/** 两个路由是否指向同一个模型。 */
function sameRoute(left, right) {
  return left !== null && right !== null && left.provider === right.provider && left.model === right.model
}

/**
 * 重试原因里哪些通常已经被服务端受理并计费。
 *
 * RATE_LIMIT（429）与 SERVER（5xx）几乎都在生成开始前就被拒绝，不该估；
 * TRANSPORT（流中断）、TIMEOUT、EMPTY_RESPONSE 都是服务端已经开始处理后失败的，
 * 输入基本都会被计费，所以按后续带 usage 请求的输入桶做一次保守估算。
 */
const BILLED_FAILURE_CODES = Object.freeze(['TRANSPORT', 'TIMEOUT', 'EMPTY_RESPONSE'])

/** 不可变地删掉一个键。 */
function dropKey(record_, key) {
  if (!Object.prototype.hasOwnProperty.call(record_, key)) return record_
  const next = { ...record_ }
  delete next[key]
  return next
}

/** 给未计价模型计数加一笔（返回新对象）。 */
function addUnpricedModel(record_, model, tokens) {
  if (tokens <= 0) return record_
  const key = typeof model === 'string' && model !== '' ? model : '(unknown)'
  return Object.freeze({ ...record_, [key]: (record_[key] ?? 0) + tokens })
}

/**
 * 一个会话的计价折叠状态。
 *
 * `phase` 复刻官方 `deriveTurnTokenUsage` 的尝试生命周期，用来判断事件是否落在
 * 当前 step/attempt；`hasUsage` 记录**当前这次 attempt** 是否已经有 usage（有则
 * 已计价，`llm/retry` 不再估算）。`failed` 是按 `${turn}/${step}` 分组的待估
 * 失败尝试**数组**，同一 step 多次失败各自保留一条。
 */
function initialState(inheritedEventCount = 0) {
  const inherited = typeof inheritedEventCount === 'number'
    && Number.isSafeInteger(inheritedEventCount)
    && inheritedEventCount >= 0
    ? inheritedEventCount
    : 0
  return {
    phase: 'idle',
    turn: -1,
    step: -1,
    by: '',
    time: 0,
    inheritedEventCount: inherited,
    route: null,
    lastRoute: null,
    hasUsage: false,
    micros: 0,
    unpricedTokens: 0,
    unpricedByModel: Object.freeze({}),
    estimatedMicros: 0,
    estimatedRequests: 0,
    compactions: {},
    failed: {},
    turns: Object.freeze({}),
    messages: Object.freeze({}),
  }
}

/**
 * 结算一次带 usage 的请求，并用它作为参考结算同 step 的待估失败尝试。
 *
 * @param state - 当前状态（调用方已设置 turn/step/phase 等）。
 * @param options - 计价选项。
 * @param sample - 这次请求的 token 桶。
 * @param route - 这次请求的路由（已解析，可为 null）。
 * @param turn - 所属轮次。
 * @param step - 所属步骤。
 * @param at - 这次请求的发起时刻（用于峰谷判定）。
 */
function settleUsage(state, options, sample, route, turn, step, at) {
  const priced = priceSample(options, sample, route, at)
  const tokens = priced.tokens
  const usageMicros = priced.micros
  const unpriced = priced.unpricedTokens

  const pendingKey = `${turn}/${step}`
  const pending = options.estimateFailedAttempts && Array.isArray(state.failed[pendingKey])
    ? state.failed[pendingKey]
    : undefined
  let estimatedMicros = 0
  let estimatedRequests = 0
  let failed = state.failed
  if (pending !== undefined && pending.length > 0) {
    for (const failure of pending) {
      const failureRoute = failure.route ?? route ?? state.lastRoute
      const failurePeak = options.peakPricing && isPeakAt(failure.at, options.holidays)
      const failurePrice = resolvePrice(failureRoute === null ? undefined : failureRoute.model, options, failurePeak)
      if (failurePrice === undefined) continue
      const estimate = estimateFailedAttemptMicros(sample, failurePrice)
      if (estimate > 0) {
        estimatedMicros += estimate
        estimatedRequests += 1
      }
    }
    failed = dropKey(state.failed, pendingKey)
  }

  const added = usageMicros + estimatedMicros
  let next = state
  if (tokens > 0 || added > 0 || unpriced > 0) {
    const turnKey = String(turn)
    const previous = turnCostOf(
      Object.prototype.hasOwnProperty.call(state.turns, turnKey) ? state.turns[turnKey] : undefined,
    )
    next = {
      ...next,
      micros: state.micros + added,
      unpricedTokens: state.unpricedTokens + unpriced,
      unpricedByModel: unpriced > 0
        ? addUnpricedModel(state.unpricedByModel, route === null ? undefined : route.model, unpriced)
        : state.unpricedByModel,
      estimatedMicros: state.estimatedMicros + estimatedMicros,
      estimatedRequests: state.estimatedRequests + estimatedRequests,
      turns: Object.freeze({
        ...state.turns,
        [turnKey]: Object.freeze({
          micros: previous.micros + added,
          unpricedTokens: previous.unpricedTokens + unpriced,
          estimatedMicros: (previous.estimatedMicros ?? 0) + estimatedMicros,
          estimatedRequests: (previous.estimatedRequests ?? 0) + estimatedRequests,
        }),
      }),
    }
  }
  if (failed !== state.failed) next = { ...next, failed }
  if (route !== null && !sameRoute(next.lastRoute, route)) next = { ...next, lastRoute: route }
  return next
}

/**
 * 处理一条 `assistant/message`。
 *
 * 消息索引（messageId → turn）**先记**，且不依赖 phase：界面要按 messageId
 * 反查轮次，这条映射必须对每条已定稿的消息都成立。
 *
 * 随后给这条消息的 usage 计价一次；它的路由优先用 message.source。
 */
function applyMessage(state, event, options) {
  const turn = event.data.turn
  const step = event.data.step
  const sourceRoute = messageRoute(event.data.message)
  let next = state
  if (sourceRoute !== null) {
    if (!sameRoute(next.route, sourceRoute)) next = { ...next, route: sourceRoute }
    if (!sameRoute(next.lastRoute, sourceRoute)) next = { ...next, lastRoute: sourceRoute }
  }
  const messageId = event.data.message?.id
  if (typeof messageId === 'string' && messageId !== '' && state.messages[messageId] !== turn) {
    next = { ...next, messages: Object.freeze({ ...state.messages, [messageId]: turn }) }
  }
  const sample = normalizeSample(event.data.usage) ?? streamSample(event.data.stream)
  if (sample === null) return next
  const route = sourceRoute ?? next.route ?? next.lastRoute
  const at = state.turn === turn && state.step === step && state.time > 0 ? state.time : event.time
  const base = { ...next, phase: 'settled', turn, step, by: '', hasUsage: true }
  return settleUsage(base, options, sample, route, turn, step, at)
}

/**
 * 处理 `compaction/summary`：压缩摘要本身是一次真实模型请求。
 *
 * 路由取事件里的 `provider` / `model`；时刻取对应 `compaction/start` 的时间
 * （缺失时退回事件时间）；`turn` 取 start 上的 turn（`null` 表示回合外手动压缩，
 * 只计入会话总额）。这里只做独立计价，不触碰 `failed` / retry 账本。
 */
function applyCompactionSummary(state, options, event) {
  const data = event.data
  const sample = normalizeSample(data?.usage)
  if (sample === null) return state
  const id = typeof data?.compactionId === 'string' ? data.compactionId : ''
  const tracked = id !== '' && Object.prototype.hasOwnProperty.call(state.compactions, id)
    ? state.compactions[id]
    : undefined
  const at = tracked !== undefined && tracked.at > 0 ? tracked.at : event.time
  const route = contextRoute(data)
  const priced = priceSample(options, sample, route, at)
  if (priced.tokens === 0 && priced.micros === 0 && priced.unpricedTokens === 0) return state
  const rawTurn = tracked !== undefined
    ? tracked.turn
    : (typeof data?.turn === 'number' && Number.isSafeInteger(data.turn) ? data.turn : null)
  let next = {
    ...state,
    micros: state.micros + priced.micros,
    unpricedTokens: state.unpricedTokens + priced.unpricedTokens,
    unpricedByModel: priced.unpricedTokens > 0
      ? addUnpricedModel(
        state.unpricedByModel,
        route === null ? data?.model : route.model,
        priced.unpricedTokens,
      )
      : state.unpricedByModel,
  }
  if (rawTurn !== null) {
    const turnKey = String(rawTurn)
    const previous = turnCostOf(
      Object.prototype.hasOwnProperty.call(state.turns, turnKey) ? state.turns[turnKey] : undefined,
    )
    next = {
      ...next,
      turns: Object.freeze({
        ...state.turns,
        [turnKey]: Object.freeze({
          micros: previous.micros + priced.micros,
          unpricedTokens: previous.unpricedTokens + priced.unpricedTokens,
          estimatedMicros: previous.estimatedMicros ?? 0,
          estimatedRequests: previous.estimatedRequests ?? 0,
        }),
      }),
    }
  }
  return next
}

/**
 * 纯 fold：一条 committed 会话事件 → 下一个计价状态。
 *
 * 状态引用只在真的发生变化时才换新（框架据此决定是否重算并广播 wire view），
 * 所以与计价无关的事件（工具调用、消息正文等）不会带来任何开销。
 *
 * @param state - 上一个状态。
 * @param event - 一条 `SessionEvent`。
 * @param options - {@link resolvePricingOptions} 的结果。
 * @returns 下一个状态；无变化时原样返回。
 */
export function foldSessionCost(state, event, options) {
  // seeded fork 子会话会先把父会话的完整事件前缀喂进来；inheritedEventCount 由
  // ProjectionRegistry.init(header, inheritedEventCount) 给出，前缀 seq < cut 的
  // 事件不属于子会话自身费用，跳过以免父子重复计价（cut 处开始是子会话自己的事件）。
  if (typeof event.seq === 'number' && event.seq < state.inheritedEventCount) return state
  switch (event.type) {
    case 'turn/start': {
      const hasPending = Object.keys(state.failed).length > 0
      if (state.phase === 'idle' && !hasPending && state.route === null && !state.hasUsage) return state
      // 上一轮没有以 step/end 收尾（中断、取消）时，开新轮前先归位，避免把新
      // 请求的用量记到旧轮头上。
      return {
        ...state,
        phase: 'idle',
        turn: -1,
        step: -1,
        by: '',
        time: 0,
        route: null,
        hasUsage: false,
        failed: {},
      }
    }
    case 'step/start':
      return {
        ...state,
        phase: 'open',
        turn: event.data.turn,
        step: event.data.step,
        by: '',
        time: event.time,
        route: null,
        hasUsage: false,
        failed: {},
      }
    case 'request/context': {
      const route = contextRoute(event.data)
      if (route === null) return state
      let next = state
      if (!sameRoute(next.route, route)) next = { ...next, route }
      if (!sameRoute(next.lastRoute, route)) next = { ...next, lastRoute: route }
      return next
    }
    case 'assistant/attempt': {
      if (state.phase !== 'open' || state.turn !== event.data.turn || state.step !== event.data.step) return state
      const sample = streamSample(event.data.stream)
      if (sample === null) {
        // 这次尝试没有 usage：不在这里计价；是否估算由随后的 llm/retry 判定。
        return { ...state, phase: 'finishClosed', hasUsage: false }
      }
      const route = state.route ?? state.lastRoute
      const at = state.time > 0 ? state.time : event.time
      const base = { ...state, phase: 'finishClosed', hasUsage: true }
      return settleUsage(base, options, sample, route, event.data.turn, event.data.step, at)
    }
    case 'assistant/message':
      return applyMessage(state, event, options)
    case 'llm/retry': {
      if (state.phase === 'idle' || state.turn !== event.data.turn || state.step !== event.data.step) return state
      const code = event.data?.failure?.code
      let failed = state.failed
      // 只有「这次 attempt 没有 usage」且失败码通常已计费时才挂待估；
      // 已带 usage 的 attempt 已在 assistant/attempt 里计过价，不能再估。
      if (typeof code === 'string' && BILLED_FAILURE_CODES.includes(code)
        && options.estimateFailedAttempts && !state.hasUsage) {
        const key = `${event.data.turn}/${event.data.step}`
        const previous = Object.prototype.hasOwnProperty.call(failed, key) ? failed[key] : []
        const entry = {
          at: state.time > 0 ? state.time : event.time,
          route: state.route ?? state.lastRoute,
          code,
        }
        failed = { ...failed, [key]: [...previous, entry] }
      }
      return { ...state, phase: 'settled', by: 'retry', route: null, hasUsage: false, failed }
    }
    case 'llm/retry-started': {
      if (state.phase !== 'settled' || state.by !== 'retry'
        || state.turn !== event.data.turn || state.step !== event.data.step) return state
      // 重试是一次全新的请求：清空当前 attempt 的路由/usage 状态，并按重试
      // 发起的时刻重新判定峰谷；未结算的失败尝试留在 failed 里等参考 usage。
      return { ...state, phase: 'open', by: '', time: event.time, route: null, hasUsage: false }
    }
    case 'step/end': {
      if (state.phase === 'idle' && Object.keys(state.failed).length === 0) return state
      return {
        ...state,
        phase: 'idle',
        turn: -1,
        step: -1,
        by: '',
        time: 0,
        route: null,
        hasUsage: false,
        failed: {},
      }
    }
    case 'compaction/start': {
      const id = event.data?.compactionId
      if (typeof id !== 'string' || id === '') return state
      const rawTurn = event.data?.turn
      const turn = typeof rawTurn === 'number' && Number.isSafeInteger(rawTurn) ? rawTurn : null
      let compactions = { ...state.compactions, [id]: { at: event.time, turn } }
      const ids = Object.keys(compactions)
      if (ids.length > MAX_TRACKED_COMPACTIONS) {
        const bounded = {}
        for (const key of ids.slice(ids.length - MAX_TRACKED_COMPACTIONS)) bounded[key] = compactions[key]
        compactions = bounded
      }
      return { ...state, compactions }
    }
    case 'compaction/summary':
      return applyCompactionSummary(state, options, event)
    case 'compaction/end': {
      const id = event.data?.compactionId
      if (typeof id !== 'string' || !Object.prototype.hasOwnProperty.call(state.compactions, id)) return state
      const compactions = { ...state.compactions }
      delete compactions[id]
      return { ...state, compactions }
    }
    default:
      return state
  }
}

const routeSchema = object({ provider: str(), model: str() })

const turnCostSchema = object({
  micros: int(),
  unpricedTokens: int(),
  estimatedMicros: int(),
  estimatedRequests: int(),
})

const failedAttemptSchema = object({
  at: int(),
  route: nullable(routeSchema),
  code: str(),
})

const compactionSchema = object({
  at: int(),
  turn: nullable(signedInt()),
})

const stateSchema = object({
  phase: str(),
  turn: signedInt(),
  step: signedInt(),
  by: str(),
  time: int(),
  inheritedEventCount: int(),
  route: nullable(routeSchema),
  lastRoute: nullable(routeSchema),
  hasUsage: bool(),
  micros: int(),
  unpricedTokens: int(),
  unpricedByModel: record(int()),
  estimatedMicros: int(),
  estimatedRequests: int(),
  compactions: record(compactionSchema),
  failed: record(array(failedAttemptSchema)),
  turns: record(turnCostSchema),
  messages: record(int()),
})

const viewSchema = object({
  micros: int(),
  unpricedTokens: int(),
  unpricedByModel: record(int(), { retain: true }),
  estimatedMicros: int(),
  estimatedRequests: int(),
  currency: str(),
  peakPricing: bool(),
  officialPricing: bool(),
  customPricing: bool(),
  turns: record(turnCostSchema, { retain: true }),
  messages: record(int(), { retain: true }),
}, { retain: true })

/**
 * 稳定指纹的 48 位 FNV-1a 哈希（BigInt 计算后压成安全整数）。
 *
 * @param text - 稳定序列化后的配置文本。
 * @returns 0 ≤ hash < 2^48 的整数。
 */
function fingerprintHash(text) {
  const prime = 0x100000001b3n
  const mask = 0xffffffffffffffffn
  let hash = 0xcbf29ce484222325n
  for (let index = 0; index < text.length; index += 1) {
    hash ^= BigInt(text.charCodeAt(index))
    hash = (hash * prime) & mask
  }
  return Number(hash & 0xffffffffffffn)
}

/**
 * 计算投影的 `stateVersion`：基础版本 + 计价配置指纹。
 *
 * DSH 要求 `stateVersion` 是非负安全整数；基础版本占高 48 位，低 48 位是归一化
 * 计价选项的稳定哈希。改任意计价配置都会让版本号变化，从而丢弃旧会话投影缓存
 * 并重放。
 *
 * @param options - {@link resolvePricingOptions} 的结果。
 * @returns 非负安全整数。
 */
export function projectionStateVersion(options) {
  return BASE_STATE_VERSION * 2 ** 48 + fingerprintHash(pricingFingerprint(options))
}

/**
 * 构造 `sessionCost` 投影 unit。
 *
 * wire view 的 `turns` / `messages` 复用 state 里的对象引用（不复制），但在首次
 * 发布时会被冻结（view 自身、两个 map 与回合条目都 Object.freeze）：读方误改会
 * 抛错而不是污染 state。view 本身用两个 WeakMap 缓存：state 对象 → view 保证
 * 同一状态永远返回同一引用；`state.turns` → view 保证 state 因内部字段变化而
 * 换引用、但展示字段没变时，仍返回同一个 view 引用，DSH 的 `Object.is` 比较会
 * 跳过发布。
 *
 * @param options - {@link resolvePricingOptions} 的结果。
 * @returns 可交给 `ctx.sessionProjections.register()` 的投影定义。
 */
export function createSessionCostProjection(options) {
  const stateViews = new WeakMap()
  const turnsViews = new WeakMap()
  const officialPricing = options.useOfficial !== false
  const customPricing = (Array.isArray(options.custom) && options.custom.length > 0)
    || options.fallback !== undefined
  const view = (state) => {
    const exact = stateViews.get(state)
    if (exact !== undefined) return exact
    const cached = turnsViews.get(state.turns)
    let nextView
    if (cached !== undefined
      && cached.micros === state.micros
      && cached.unpricedTokens === state.unpricedTokens
      && cached.unpricedByModel === state.unpricedByModel
      && cached.estimatedMicros === state.estimatedMicros
      && cached.estimatedRequests === state.estimatedRequests
      && cached.messages === state.messages) {
      nextView = cached.view
    } else {
      if (!Object.isFrozen(state.turns)) {
        for (const key of Object.keys(state.turns)) {
          const entry = state.turns[key]
          if (entry !== null && typeof entry === 'object' && !Object.isFrozen(entry)) Object.freeze(entry)
        }
        Object.freeze(state.turns)
      }
      if (!Object.isFrozen(state.messages)) Object.freeze(state.messages)
      if (!Object.isFrozen(state.unpricedByModel)) Object.freeze(state.unpricedByModel)
      nextView = {
        micros: state.micros,
        unpricedTokens: state.unpricedTokens,
        unpricedByModel: state.unpricedByModel,
        estimatedMicros: state.estimatedMicros,
        estimatedRequests: state.estimatedRequests,
        currency: options.currency,
        peakPricing: options.peakPricing,
        officialPricing,
        customPricing,
        turns: state.turns,
        messages: state.messages,
      }
      Object.freeze(nextView)
      turnsViews.set(state.turns, {
        micros: state.micros,
        unpricedTokens: state.unpricedTokens,
        unpricedByModel: state.unpricedByModel,
        estimatedMicros: state.estimatedMicros,
        estimatedRequests: state.estimatedRequests,
        messages: state.messages,
        view: nextView,
      })
    }
    stateViews.set(state, nextView)
    return nextView
  }
  return {
    key: PROJECTION_KEY,
    stateVersion: projectionStateVersion(options),
    stateSchema,
    init: (_header, inheritedEventCount) => initialState(inheritedEventCount),
    apply: (state, event) => foldSessionCost(state, event, options),
    wire: {
      viewSchema,
      view,
      // 完整 turns/messages 只在打开会话的快照里下发，不进入列表 summary。
      summary: false,
    },
  }
}

/** 给 HTTP 响应写 JSON。 */
function sendJson(res, status, body, headOnly = false) {
  const payload = JSON.stringify(body)
  if (res !== undefined && res !== null) {
    try { res.statusCode = status } catch {}
    if (typeof res.setHeader === 'function') {
      res.setHeader('content-type', 'application/json; charset=utf-8')
      res.setHeader('cache-control', 'no-store')
      res.setHeader('content-length', String(Buffer.byteLength(payload)))
    }
    if (typeof res.end === 'function') res.end(headOnly ? undefined : payload)
  }
}

/** 组装会话费用树 endpoint handler（GET / HEAD）。 */
function createSummaryHandler(ctx, ledger, options) {
  // 轻量短 TTL 缓存：避免多个页面/瞬时请求重复读取整棵子代理树；成功响应
  // 1 秒内复用，错误不缓存。
  const cache = new Map()
  const CACHE_TTL_MS = 1000
  const CACHE_LIMIT = 64
  return async (req, res, peer) => {
    // webServer 默认要求已认证连接，但远程/共享查看者也可能带着非 owner 的
    // peer 到达这里；费用树包含标题、子代理路径和金额，只允许本机 owner 读取。
    if (peer?.principal?.kind !== 'owner') {
      sendJson(res, 403, { error: 'owner-required' })
      return
    }
    const method = typeof req?.method === 'string' ? req.method.toUpperCase() : 'GET'
    if (method !== 'GET' && method !== 'HEAD') {
      sendJson(res, 405, { error: 'method-not-allowed' })
      return
    }
    let url
    try {
      url = new URL(typeof req?.url === 'string' ? req.url : '/', 'http://dsh.local')
    } catch {
      sendJson(res, 400, { error: 'invalid-url' })
      return
    }
    const sessionId = url.searchParams.get('sessionId')
    if (typeof sessionId !== 'string' || sessionId.trim() === '') {
      sendJson(res, 400, { error: 'missing-session-id' })
      return
    }
    const now = Date.now()
    const cached = cache.get(sessionId)
    if (cached !== undefined && now >= cached.at && now - cached.at < CACHE_TTL_MS) {
      sendJson(res, 200, cached.summary, method === 'HEAD')
      return
    }
    try {
      // webServer handler 的签名是 (req, res, peer)，Node IncomingMessage 没有
      // `.signal`；用响应关闭事件创建真正的取消信号，确保冷会话观察可被中止。
      const controller = new AbortController()
      const onClose = () => {
        if (!controller.signal.aborted) controller.abort()
      }
      if (typeof res?.once === 'function') res.once('close', onClose)
      const summary = await buildCostSummary(ctx, ledger, options, sessionId, {
        now,
        signal: controller.signal,
      })
      if (typeof res?.off === 'function') res.off('close', onClose)
      else if (typeof res?.removeListener === 'function') res.removeListener('close', onClose)
      cache.delete(sessionId)
      cache.set(sessionId, { at: now, summary })
      if (cache.size > CACHE_LIMIT) {
        const oldest = cache.keys().next().value
        if (oldest !== undefined) cache.delete(oldest)
      }
      sendJson(res, 200, summary, method === 'HEAD')
    } catch (error) {
      sendJson(res, 500, {
        error: 'summary-failed',
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }
}

/** 通过可选 `webServer` 服务注册费用树 JSON 端点（失败不影响投影）。 */
function registerSummaryEndpoint(ctx, ledger, options) {
  const route = {
    kind: 'exact',
    path: SUMMARY_ROUTE,
    handler: createSummaryHandler(ctx, ledger, options),
  }
  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (scope) => {
      const server = scope.webServer ?? (typeof scope.get === 'function' ? scope.get('webServer') : undefined)
      if (server === undefined || typeof server.register !== 'function') return
      if (typeof scope.effect === 'function') {
        scope.effect(() => server.register(route), 'session-cost: summary endpoint')
      } else {
        server.register(route)
      }
    })
    return
  }
  const server = typeof ctx.get === 'function' ? ctx.get('webServer') : ctx.webServer
  if (server !== undefined && typeof server.register === 'function') {
    const dispose = server.register(route)
    if (typeof ctx.effect === 'function') ctx.effect(() => dispose, 'session-cost: summary endpoint')
  }
}

/**
 * 注册 `sessionCost` 投影 + Host 级 llm/stream 账本 + 费用树端点。
 *
 * 注册是挂在本 fiber 上的 effect，插件卸载即撤下该键；客户端读不到键时会
 * 自行隐藏这两个数字，不需要额外的开关。`register()` 返回可等待的 handle，
 * 这里异步等待它完成（注册失败会作为 apply 的 rejection 交给 Cordis，而不是
 * 变成未处理的 Promise rejection）。
 *
 * 启动时会检查当前/下一年的节假日表覆盖情况（只有内置表算完整覆盖；用户
 * holidays 只补部分日期时仍会提示可能不完整），通过 `ctx.logger.warn` 明确提示。
 *
 * @param ctx - Cordis 上下文。
 * @param config - 解析后的插件配置。
 * @param now - 当前时刻（毫秒），仅供测试/启动确定性注入。
 * @returns 注册完成（或被拒绝）的 Promise。
 */
export async function apply(ctx, config, now = Date.now()) {
  const options = resolvePricingOptions(config ?? {})
  if (typeof ctx.logger?.warn === 'function') {
    for (const warning of holidayWarnings(options, now)) ctx.logger.warn(warning)
  }
  const ledger = createUsageLedger(options)
  await ctx.sessionProjections.register(createSessionCostProjection(options))
  // 用 root/global 监听捕获所有经过 ctx.llm 的调用（含子会话），prepend 只观察
  // 不短路；主 agent-loop 请求直接透传原流（由会话投影计费），compaction 调用
  // 先作为待匹配记录，收到成功的 compaction/summary(usage) 事件后去重。
  if (typeof ctx.on === 'function') {
    ctx.on(
      'llm/stream',
      (streamOptions, next) => ledger.observeStream(streamOptions, next),
      { global: true, prepend: true },
    )
    ctx.on(
      'session/event',
      (session, event) => {
        if (event?.type === 'compaction/summary' && event.data?.usage !== undefined) {
          const id = typeof session?.id === 'string' ? session.id : undefined
          if (id !== undefined) ledger.confirmCompactionUsage(id, event.data)
        }
      },
      { global: true, prepend: true },
    )
  }
  registerSummaryEndpoint(ctx, ledger, options)
}
