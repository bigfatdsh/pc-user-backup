/**
 * dsh-session-cost 的单元测试。
 *
 * 三类覆盖：
 * 1. **计价内核** —— 峰谷判定、价目匹配、整数微元换算。
 * 2. **折叠状态机** —— 用合成事件序列钉死「一次请求只算一次」与「重试算两次」。
 * 3. **真实日志重放** —— 显式开启后才读取本机会话日志（默认完全跳过、不碰
 *    用户隐私数据）。设置 `DSH_SESSION_COST_REPLAY=1` 读取 `~/.dsh/sessions`，
 *    或设置 `DSH_SESSION_COST_CORPUS=/path` 指定显式语料目录；把日志全量喂进
 *    fold，和一个独立的参考实现对账。
 *
 * 运行：node --test lib/index.test.js
 */

import { test, describe, after, before } from 'node:test'
import assert from 'node:assert/strict'
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { zstdDecompressSync } from 'node:zlib'

import {
  BUILTIN_HOLIDAYS,
  FAILED_ATTEMPT_ESTIMATE_FACTOR,
  OFFICIAL_PRICING,
  VALLEY_HOLIDAYS_2026,
  VALLEY_HOLIDAYS_2027,
  attemptMicros,
  estimateFailedAttemptMicros,
  holidayWarnings,
  isPeakAt,
  pricingFingerprint,
  resolvePrice,
  resolvePricingOptions,
  stableSerialize,
} from './pricing.js'
import {
  Config,
  PROJECTION_KEY,
  SUMMARY_ROUTE,
  apply,
  createSessionCostProjection,
  foldSessionCost,
  projectionStateVersion,
} from './index.js'
import * as costPlugin from './index.js'
import { classifyLlmStream, createUsageLedger } from './ledger.js'
import { buildCostSummary } from './summary.js'
import { array, bool, int, nullable, object, record, str } from './schema.js'

/** 北京时间 2026-10-01 是国庆假期（周四）10:00，若按工作日算本应是高峰。 */
const HOLIDAY_MS = Date.UTC(2026, 9, 1, 2, 0, 0)
/** 北京时间 2026-10-12 是普通周一 10:00，属于高峰时段。 */
const PEAK_MS = Date.UTC(2026, 9, 12, 2, 0, 0)
/** 北京时间 2026-10-12 是普通周一 13:00，属于空闲时段（12:00–14:00 的午休）。 */
const LUNCH_MS = Date.UTC(2026, 9, 12, 5, 0, 0)
/** 北京时间 2026-10-11 是周日，全天空闲。 */
const SUNDAY_MS = Date.UTC(2026, 9, 11, 2, 0, 0)

const flashOptions = resolvePricingOptions({})

describe('pricing.isPeakAt', () => {
  const holidays = new Set(VALLEY_HOLIDAYS_2026)

  test('工作日的高峰区间判为高峰', () => {
    assert.equal(isPeakAt(PEAK_MS, holidays), true)
  })

  test('工作日午休判为空闲', () => {
    assert.equal(isPeakAt(LUNCH_MS, holidays), false)
  })

  test('周末全天判为空闲', () => {
    assert.equal(isPeakAt(SUNDAY_MS, holidays), false)
  })

  test('法定节假日全天判为空闲（即使落在工作日的9-12点）', () => {
    assert.equal(isPeakAt(HOLIDAY_MS, holidays), false)
    // 同一时刻若不考虑节假日则是高峰——证明是节假日规则在起作用。
    assert.equal(isPeakAt(HOLIDAY_MS, new Set()), true)
  })

  test('非法时刻判为空闲而不是抛错', () => {
    assert.equal(isPeakAt(Number.NaN, holidays), false)
  })
})

describe('pricing.holidays', () => {
  test('内置表包含 2026 与 2027 官方放假日期', () => {
    assert.deepEqual(BUILTIN_HOLIDAYS[2026], VALLEY_HOLIDAYS_2026)
    assert.deepEqual(BUILTIN_HOLIDAYS[2027], VALLEY_HOLIDAYS_2027)
    const options = resolvePricingOptions({})
    // 2027-02-08（周一，春节假期内）北京时间 10:00：按节假日应为空闲。
    const springFestivalMs = Date.UTC(2027, 1, 8, 2, 0, 0)
    assert.equal(isPeakAt(springFestivalMs, options.holidays), false)
    // 2027-10-08（周五，国庆后）10:00：普通工作日高峰。
    const afterNationalDayMs = Date.UTC(2027, 9, 8, 2, 0, 0)
    assert.equal(isPeakAt(afterNationalDayMs, options.holidays), true)
    // 2027-12-31（周五）10:00 未被节假日覆盖，仍是高峰。
    assert.equal(isPeakAt(Date.UTC(2027, 11, 31, 2, 0, 0), options.holidays), true)
  })

  test('用户 holidays 与内置表合并且跨年生效', () => {
    const options = resolvePricingOptions({ holidays: ['2028-01-03', '2027-01-01'] })
    // 内置 2026 日期仍在（用户补充不丢内置）。
    assert.equal(options.holidays.has('2026-10-01'), true)
    // 内置 2027 日期仍在。
    assert.equal(options.holidays.has('2027-02-08'), true)
    assert.equal(options.holidays.has('2027-01-01'), true)
    // 用户补充的 2028 年份跨年生效。
    assert.equal(options.holidays.has('2028-01-03'), true)
    // 但用户只补一天不能当成整年完整覆盖：内置覆盖年份与用户补充年份分开记录。
    assert.equal(options.holidayYears.has('2028'), false)
    assert.equal(options.userHolidayYears.has('2028'), true)
    const customDayMs = Date.UTC(2028, 0, 3, 2, 0, 0) // 2028-01-03 周一 10:00
    assert.equal(isPeakAt(customDayMs, options.holidays), false)
    // 同一时刻不配置时是普通工作日高峰。
    assert.equal(isPeakAt(customDayMs, new Set()), true)
  })

  test('未覆盖年份给出明确 warning，用户补充部分日期仍提示可能不完整', () => {
    const options = resolvePricingOptions({})
    // 以 2027-12-15 为启动时刻：2027 已覆盖，2028 未覆盖。
    const warnings = holidayWarnings(options, Date.UTC(2027, 11, 15, 4, 0, 0))
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /未覆盖 2028/)

    const supplemented = resolvePricingOptions({ holidays: ['2028-01-01'] })
    const partial = holidayWarnings(supplemented, Date.UTC(2027, 11, 15, 4, 0, 0))
    assert.equal(partial.length, 1)
    assert.match(partial[0], /未覆盖 2028/)
    assert.match(partial[0], /部分日期/)
  })

  test('apply 启动时通过 logger.warn 暴露未覆盖年份，并注册投影', async () => {
    const warnings = []
    const registered = []
    const ctx = {
      logger: { warn: (message) => warnings.push(message) },
      sessionProjections: { register: (definition) => registered.push(definition) },
    }
    await apply(ctx, {}, Date.UTC(2027, 11, 15, 4, 0, 0))
    assert.equal(registered.length, 1)
    assert.equal(registered[0].key, PROJECTION_KEY)
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /未覆盖 2028/)

    warnings.length = 0
    await apply(ctx, { holidays: ['2028-01-01'] }, Date.UTC(2027, 11, 15, 4, 0, 0))
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /未覆盖 2028/)
    assert.match(warnings[0], /部分日期/)
  })

  test('apply 异步等待 register：resolve 后才完成，reject 时 apply 拒绝', async () => {
    let resolved = false
    let registered = null
    const ctx = {
      logger: { warn() {} },
      sessionProjections: {
        register: (definition) => {
          registered = definition
          return Promise.resolve().then(() => {
            resolved = true
          })
        },
      },
    }
    const pending = apply(ctx, {}, Date.UTC(2026, 0, 1))
    assert.equal(resolved, false)
    await pending
    assert.equal(resolved, true)
    assert.equal(registered.key, PROJECTION_KEY)

    const failure = new Error('projection register rejected')
    const rejectingCtx = {
      logger: { warn() {} },
      sessionProjections: { register: () => Promise.reject(failure) },
    }
    await assert.rejects(() => apply(rejectingCtx, {}, Date.UTC(2026, 0, 1)), /projection register rejected/)
  })
})

describe('pricing.resolvePrice', () => {
  test('内置表按子串匹配，长键优先', () => {
    const peak = resolvePrice('deepseek-v4-pro', flashOptions, true)
    assert.deepEqual(peak, { hit: 0.3, miss: 9, out: 27 })
    const valley = resolvePrice('deepseek-v4-pro', flashOptions, false)
    assert.deepEqual(valley, { hit: 0.15, miss: 4.5, out: 13.5 })
  })

  test('已下线的旧名按 Flash 计价', () => {
    assert.deepEqual(resolvePrice('deepseek-v4-flash-vision-exp', flashOptions, false), {
      hit: OFFICIAL_PRICING['deepseek-flash'].hit[0],
      miss: OFFICIAL_PRICING['deepseek-flash'].miss[0],
      out: OFFICIAL_PRICING['deepseek-flash'].out[0],
    })
  })

  test('未知模型不猜价', () => {
    assert.equal(resolvePrice('gpt-5', flashOptions, false), undefined)
  })

  test('自定义价目表覆盖内置表且支持两档写法', () => {
    const options = resolvePricingOptions({
      prices: [{ match: 'deepseek-flash', hit: 1, miss: [10, 20], out: [30, 40] }],
    })
    assert.deepEqual(resolvePrice('deepseek-flash', options, false), { hit: 1, miss: 10, out: 30 })
    assert.deepEqual(resolvePrice('deepseek-flash', options, true), { hit: 1, miss: 20, out: 40 })
  })

  test('defaultPrice 兜住未知模型', () => {
    const options = resolvePricingOptions({ defaultPrice: { hit: 1, miss: 2, out: 3 } })
    assert.deepEqual(resolvePrice('some-other-model', options, false), { hit: 1, miss: 2, out: 3 })
    // 内置表仍然优先于兜底价。
    assert.deepEqual(resolvePrice('deepseek-flash', options, false), { hit: 0.02, miss: 1, out: 4 })
  })

  test('非 CNY 币种停用内置人民币价目表，只走自定义价与兜底价', () => {
    const options = resolvePricingOptions({
      currency: 'USD',
      prices: [{ match: 'my-model', hit: 1, miss: 2, out: 3 }],
    })
    assert.equal(resolvePrice('deepseek-flash', options, false), undefined)
    assert.deepEqual(resolvePrice('my-model', options, false), { hit: 1, miss: 2, out: 3 })
    const withFallback = resolvePricingOptions({
      currency: 'USD',
      defaultPrice: { hit: 0.5, miss: 1, out: 2 },
    })
    assert.deepEqual(resolvePrice('deepseek-flash', withFallback, false), { hit: 0.5, miss: 1, out: 2 })
  })
})

describe('pricing.fingerprint', () => {
  test('稳定序列化对对象键排序、数组保序', () => {
    assert.equal(stableSerialize({ b: 1, a: { y: 2, x: 1 } }), '{"a":{"x":1,"y":2},"b":1}')
    assert.notEqual(stableSerialize({ list: [1, 2] }), stableSerialize({ list: [2, 1] }))
  })

  test('任何计价配置变化都会改变指纹；等价配置指纹相同', () => {
    const base = pricingFingerprint(resolvePricingOptions({}))
    const equivalent = pricingFingerprint(resolvePricingOptions({ currency: ' cny ' }))
    assert.equal(base, equivalent)
    const variants = [
      { prices: [{ match: 'deepseek-flash', hit: 1, miss: 2, out: 3 }] },
      { defaultPrice: { hit: 1, miss: 2, out: 3 } },
      { peakPricing: false },
      { estimateFailedAttempts: false },
      { holidays: ['2028-01-01'] },
      { currency: 'USD', prices: [{ match: 'deepseek-flash', hit: 1, miss: 2, out: 3 }] },
    ]
    for (const variant of variants) {
      assert.notEqual(base, pricingFingerprint(resolvePricingOptions(variant)), JSON.stringify(variant))
    }
    // 同一配置里对象键的书写顺序不影响指纹。
    const ordered = resolvePricingOptions({ prices: [{ out: 3, hit: 1, match: 'x', miss: 2 }] })
    const reordered = resolvePricingOptions({ prices: [{ match: 'x', miss: 2, hit: 1, out: 3 }] })
    assert.equal(pricingFingerprint(ordered), pricingFingerprint(reordered))
  })
})

describe('pricing.attemptMicros', () => {
  test('微元 = token × 单价（元/百万 token）', () => {
    // 1M 命中缓存 token × 0.02 元/百万 = 0.02 元 = 20000 微元。
    assert.equal(attemptMicros(
      { uncachedInputTokens: 0, cacheReadTokens: 1_000_000, cacheWriteTokens: 0, outputTokens: 0 },
      { hit: 0.02, miss: 1, out: 4 },
    ), 20_000)
  })

  test('缓存写入按未命中单价计费', () => {
    const withWrite = attemptMicros(
      { uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 1000, outputTokens: 0 },
      { hit: 0.02, miss: 1, out: 4 },
    )
    assert.equal(withWrite, 1000)
  })

  test('与官方样例一致：306 未命中 + 7424 命中 + 115 输出', () => {
    const micros = attemptMicros(
      { uncachedInputTokens: 306, cacheReadTokens: 7424, cacheWriteTokens: 0, outputTokens: 115 },
      { hit: 0.02, miss: 1, out: 4 },
    )
    // 306×1 + 7424×0.02 + 115×4 = 306 + 148.48 + 460 = 914.48 微元 = 0.00091448 元
    assert.equal(micros, 914)
  })

  test('失败尝试估算公式：参考输入桶 × 50%，不含缓存写入与输出', () => {
    assert.equal(FAILED_ATTEMPT_ESTIMATE_FACTOR, 0.5)
    const reference = {
      uncachedInputTokens: 1000,
      cacheReadTokens: 2000,
      cacheWriteTokens: 9999,
      outputTokens: 500,
    }
    // 输入部分 = 1000×1 + 2000×0.02 = 1040 微元；×0.5 = 520。
    assert.equal(estimateFailedAttemptMicros(reference, { hit: 0.02, miss: 1, out: 4 }), 520)
  })
})

describe('schema', () => {
  test('接受合法对象并剥掉未声明字段之外的输入', () => {
    const schema = object({ a: int(), b: str(), m: record(int()) })
    assert.deepEqual(schema.parse({ a: 1, b: 'x', m: { k: 2 } }), { a: 1, b: 'x', m: { k: 2 } })
  })

  test('拒绝未知字段、负数与非整数', () => {
    const schema = object({ a: int() })
    assert.throws(() => schema.parse({ a: 1, extra: 2 }), /not a declared field/)
    assert.throws(() => schema.parse({ a: -1 }), /non-negative safe integer/)
    assert.throws(() => schema.parse({ a: 1.5 }), /non-negative safe integer/)
    assert.throws(() => schema.parse({ a: '1' }), /non-negative safe integer/)
    assert.throws(() => schema.parse(null), /must be an object/)
  })

  test('数组/可空/布尔与 retain 只校验不复制', () => {
    const schema = object({
      items: array(int()),
      flag: bool(),
      maybe: nullable(str()),
    }, { retain: true })
    const value = { items: [1, 2], flag: true, maybe: null }
    assert.equal(schema.parse(value), value)
    assert.equal(schema.parse(value).items, value.items)
    assert.throws(() => schema.parse({ items: [1, -1], flag: true, maybe: null }), /non-negative safe integer/)
    assert.throws(() => schema.parse({ items: [1], flag: 'yes', maybe: null }), /a boolean/)
  })
})

/** 造一条 step/start。 */
function stepStart(turn, step, time) {
  return { type: 'step/start', time, data: { turn, step } }
}

/** 造一条 step/end。 */
function stepEnd(turn, step, time) {
  return { type: 'step/end', time, data: { turn, step } }
}

/** 造一条 assistant/message。 */
function assistantMessage({ turn, step, time, usage, model = 'deepseek-flash', messageId = `m-${turn}-${step}` }) {
  return {
    type: 'assistant/message',
    time,
    data: {
      turn,
      step,
      usage,
      message: { id: messageId, source: { kind: 'model', provider: 'deepseek-account', model } },
    },
  }
}

/** 一批 token 桶。 */
function buckets(uncached, cacheRead, output) {
  return { inputTokens: uncached, outputTokens: output, cacheReadTokens: cacheRead, cacheWriteTokens: 0 }
}

/** 造一条 llm/retry；code 是 DSH 记的失败原因。 */
function retryEvent(turn, step, time, code = 'TRANSPORT') {
  return { type: 'llm/retry', time, data: { turn, step, retry: 1, failure: { code, message: `retry: ${code}` } } }
}

/** 造一条 llm/retry-started。 */
function retryStarted(turn, step, time) {
  return { type: 'llm/retry-started', time, data: { turn, step, retry: 1 } }
}

/** 造一条 compaction/start（真实形状：compactionId + turn(number|null)）。 */
function compactionStart(compactionId, turn, time) {
  return { type: 'compaction/start', time, data: { compactionId, turn } }
}

/** 造一条 compaction/summary（真实形状：provider/model/usage 等）。 */
function compactionSummary(compactionId, time, options = {}) {
  const { provider = 'deepseek-account', model = 'deepseek-flash' } = options
  const data = {
    compactionId,
    summary: [],
    shadowedRange: { start: 0, end: 1 },
    shadowedSeqs: [],
    shadowedTokenCount: 0,
    provider,
    model,
  }
  if (Object.prototype.hasOwnProperty.call(options, 'usage')) {
    if (options.usage !== undefined) data.usage = options.usage
  } else {
    data.usage = buckets(1_000_000, 0, 0)
  }
  return { type: 'compaction/summary', time, data }
}

/** 造一条 compaction/end（真实形状：compactionId + turn(number|null)）。 */
function compactionEnd(compactionId, turn, time) {
  return { type: 'compaction/end', time, data: { compactionId, turn } }
}

/** 把一串事件折完，返回最终状态。 */

function foldAll(events, options = resolvePricingOptions({ peakPricing: false })) {
  let state = createSessionCostProjection(options).init()
  for (const event of events) state = foldSessionCost(state, event, options)
  return state
}

describe('foldSessionCost', () => {
  test('一次普通请求：按路由计价并记进轮次表', () => {
    const state = foldAll([
      stepStart(1, 1, LUNCH_MS),
      assistantMessage({ turn: 1, step: 1, time: LUNCH_MS, usage: buckets(1000, 0, 1000), messageId: 'a' }),
      stepEnd(1, 1, LUNCH_MS),
    ])
    // 1000×1 + 1000×4 = 5000 微元
    assert.equal(state.micros, 5000)
    assert.deepEqual(state.turns['1'], {
      micros: 5000,
      unpricedTokens: 0,
      estimatedMicros: 0,
      estimatedRequests: 0,
    })
    assert.equal(state.messages.a, 1)
    assert.equal(state.unpricedTokens, 0)
  })

  test('同一 step 的 attempt + 重试各算一次（累加而非覆盖）', () => {
    const state = foldAll([
      // 先有一轮成功请求，让 lastRoute 立起来——attempt 事件本身不带路由。
      stepStart(1, 1, LUNCH_MS),
      assistantMessage({ turn: 1, step: 1, time: LUNCH_MS, usage: buckets(1000, 0, 1000), messageId: 'b0' }),
      stepEnd(1, 1, LUNCH_MS),
      stepStart(2, 1, LUNCH_MS),
      // 失败的一次：stream 里带 usage。
      {
        type: 'assistant/attempt',
        time: LUNCH_MS,
        data: { turn: 2, step: 1, stream: [{ type: 'chunk', chunk: { type: 'usage', usage: buckets(500, 0, 200) } }] },
      },
      { type: 'llm/retry', time: LUNCH_MS, data: { turn: 2, step: 1 } },
      { type: 'llm/retry-started', time: LUNCH_MS, data: { turn: 2, step: 1 } },
      assistantMessage({ turn: 2, step: 1, time: LUNCH_MS, usage: buckets(1000, 0, 1000), messageId: 'b' }),
      stepEnd(2, 1, LUNCH_MS),
    ])
    // 第 1 轮：1000×1 + 1000×4 = 5000
    // 第 2 轮失败：500×1 + 200×4 = 1300；成功：1000×1 + 1000×4 = 5000
    assert.equal(state.micros, 11_300)
    assert.equal(state.turns['2'].micros, 6300)
    assert.equal(state.unpricedTokens, 0)
  })

  test('step/end 不会把已结算的请求再算一遍', () => {
    const state = foldAll([
      stepStart(1, 1, LUNCH_MS),
      assistantMessage({ turn: 1, step: 1, time: LUNCH_MS, usage: buckets(100, 0, 100), messageId: 'c' }),
      stepEnd(1, 1, LUNCH_MS),
      stepEnd(1, 1, LUNCH_MS),
    ])
    assert.equal(state.micros, 500)
  })

  test('无 usage 的请求不产生金额，也不产生假轮次', () => {
    const state = foldAll([stepStart(1, 1, LUNCH_MS), stepEnd(1, 1, LUNCH_MS)])
    assert.equal(state.micros, 0)
    assert.deepEqual(state.turns, {})
  })

  test('未知模型只计 unpricedTokens，不猜价', () => {
    const state = foldAll([
      stepStart(1, 1, LUNCH_MS),
      assistantMessage({ turn: 1, step: 1, time: LUNCH_MS, usage: buckets(1000, 0, 1000), model: 'gpt-5', messageId: 'd' }),
      stepEnd(1, 1, LUNCH_MS),
    ])
    assert.equal(state.micros, 0)
    assert.equal(state.unpricedTokens, 2000)
  })

  test('attempt 缺路由时回落到本会话最近一次已知路由', () => {
    const state = foldAll([
      stepStart(1, 1, LUNCH_MS),
      assistantMessage({ turn: 1, step: 1, time: LUNCH_MS, usage: buckets(1000, 0, 0), messageId: 'e' }),
      stepEnd(1, 1, LUNCH_MS),
      stepStart(1, 2, LUNCH_MS),
      {
        type: 'assistant/attempt',
        time: LUNCH_MS,
        data: { turn: 1, step: 2, stream: [{ type: 'chunk', chunk: { type: 'usage', usage: buckets(1000, 0, 0) } }] },
      },
      stepEnd(1, 2, LUNCH_MS),
    ])
    assert.equal(state.micros, 2000)
    assert.equal(state.unpricedTokens, 0)
  })

  test('中途换模型：各自按自己的单价计', () => {
    const state = foldAll([
      stepStart(1, 1, LUNCH_MS),
      assistantMessage({ turn: 1, step: 1, time: LUNCH_MS, usage: buckets(1_000_000, 0, 0), messageId: 'f' }),
      stepEnd(1, 1, LUNCH_MS),
      stepStart(1, 2, LUNCH_MS),
      assistantMessage({ turn: 1, step: 2, time: LUNCH_MS, usage: buckets(1_000_000, 0, 0), model: 'deepseek-v4-pro', messageId: 'g' }),
      stepEnd(1, 2, LUNCH_MS),
    ])
    // Flash 未命中 1 元/百万 + Pro 未命中 4.5 元/百万 = 5.5 元 = 5_500_000 微元
    assert.equal(state.micros, 5_500_000)
  })

  test('峰谷按每次请求各自的时刻判定', () => {
    const options = resolvePricingOptions({ peakPricing: true })
    const state = foldAll([
      stepStart(1, 1, PEAK_MS),
      assistantMessage({ turn: 1, step: 1, time: PEAK_MS, usage: buckets(1_000_000, 0, 0), messageId: 'h' }),
      stepEnd(1, 1, PEAK_MS),
      stepStart(1, 2, LUNCH_MS),
      assistantMessage({ turn: 1, step: 2, time: LUNCH_MS, usage: buckets(1_000_000, 0, 0), messageId: 'i' }),
      stepEnd(1, 2, LUNCH_MS),
    ], options)
    // 高峰 2 元 + 空闲 1 元 = 3 元
    assert.equal(state.micros, 3_000_000)
  })

  test('与计价无关的事件原样返回同一个状态引用（框架据此跳过重算）', () => {
    const options = resolvePricingOptions({})
    const state = foldAll([stepStart(1, 1, LUNCH_MS)], options)
    for (const event of [
      { type: 'tool/call', time: LUNCH_MS, data: { turn: 1, step: 1 } },
      { type: 'tool/result', time: LUNCH_MS, data: { turn: 1, step: 1 } },
      { type: 'user/message', time: LUNCH_MS, data: {} },
    ]) {
      assert.equal(foldSessionCost(state, event, options), state)
    }
  })

  test('投影定义通过自身 schema 校验', () => {
    const projection = createSessionCostProjection(resolvePricingOptions({}))
    const state = foldAll([
      stepStart(1, 1, LUNCH_MS),
      assistantMessage({ turn: 1, step: 1, time: LUNCH_MS, usage: buckets(10, 0, 10), messageId: 'j' }),
      stepEnd(1, 1, LUNCH_MS),
    ])
    assert.doesNotThrow(() => projection.stateSchema.parse(state))
    assert.doesNotThrow(() => projection.wire.viewSchema.parse(projection.wire.view(state)))
  })
})

// ---------------------------------------------------------------------------
// compaction 摘要计价（compaction/summary 是一次真实模型请求）
// ---------------------------------------------------------------------------
describe('compaction 摘要计价', () => {
  test('复现：空闲 Flash 1M 未命中压缩 → 1,000,000 微元', () => {
    const state = foldAll([
      compactionStart('c-repro', null, LUNCH_MS),
      compactionSummary('c-repro', LUNCH_MS, {
        model: 'deepseek-flash',
        usage: buckets(1_000_000, 0, 0),
      }),
      compactionEnd('c-repro', null, LUNCH_MS),
    ], resolvePricingOptions({ peakPricing: true }))
    assert.equal(state.micros, 1_000_000)
    assert.equal(state.unpricedTokens, 0)
  })

  test('compaction/summary 按 start 时刻与自身路由计价并计入回合', () => {
    const options = resolvePricingOptions({ peakPricing: true })
    const state = foldAll([
      compactionStart('c-turn', 2, PEAK_MS),
      // summary 事件时间在空闲时段，但必须用 start 的 PEAK_MS 判峰谷。
      compactionSummary('c-turn', LUNCH_MS),
      compactionEnd('c-turn', 2, LUNCH_MS),
    ], options)
    // Flash 未命中 1M × 高峰 2 元 = 2,000,000 微元。
    assert.equal(state.micros, 2_000_000)
    assert.deepEqual(state.turns['2'], {
      micros: 2_000_000,
      unpricedTokens: 0,
      estimatedMicros: 0,
      estimatedRequests: 0,
    })
    assert.deepEqual(state.compactions, {})
  })

  test('compaction turn=null 只计总额；未知模型记 unpricedTokens', () => {
    const options = resolvePricingOptions({ peakPricing: false })
    const state = foldAll([
      compactionStart('c-manual', null, LUNCH_MS),
      compactionSummary('c-manual', LUNCH_MS, { model: 'unknown-model-x' }),
      compactionEnd('c-manual', null, LUNCH_MS),
      compactionStart('c-in-turn', 3, LUNCH_MS),
      compactionSummary('c-in-turn', LUNCH_MS, { model: 'unknown-model-x' }),
      compactionEnd('c-in-turn', 3, LUNCH_MS),
    ], options)
    assert.equal(state.micros, 0)
    assert.equal(state.unpricedTokens, 2_000_000)
    assert.deepEqual(Object.keys(state.turns), ['3'])
    assert.deepEqual(state.turns['3'], {
      micros: 0,
      unpricedTokens: 1_000_000,
      estimatedMicros: 0,
      estimatedRequests: 0,
    })
    assert.deepEqual(state.compactions, {})
  })

  test('多次/并发 compaction 按 id 区分路由时刻，end 清理记录', () => {
    const options = resolvePricingOptions({ peakPricing: true })
    const state = foldAll([
      compactionStart('a', 1, PEAK_MS),
      compactionStart('b', 2, LUNCH_MS),
      compactionSummary('a', LUNCH_MS, { model: 'deepseek-flash' }),
      compactionSummary('b', LUNCH_MS, { model: 'deepseek-v4-pro' }),
      compactionEnd('a', 1, LUNCH_MS),
    ], options)
    // a：Flash peak 1M×2 = 2,000,000；b：Pro valley 1M×4.5 = 4,500,000。
    assert.deepEqual(Object.keys(state.compactions), ['b'])
    assert.equal(state.turns['1'].micros, 2_000_000)
    assert.equal(state.turns['2'].micros, 4_500_000)
    assert.equal(state.micros, 6_500_000)

    const cleaned = foldSessionCost(state, compactionEnd('b', 2, LUNCH_MS), options)
    assert.deepEqual(cleaned.compactions, {})
    assert.equal(cleaned.micros, 6_500_000)
  })

  test('compaction/summary 无 usage 不计价，且不改变 retry 待估账本', () => {
    const state = foldAll([
      stepStart(1, 1, LUNCH_MS),
      retryEvent(1, 1, LUNCH_MS, 'TRANSPORT'),
      compactionStart('c', 1, LUNCH_MS),
      compactionSummary('c', LUNCH_MS, { usage: undefined }),
      compactionEnd('c', 1, LUNCH_MS),
      retryStarted(1, 1, LUNCH_MS),
      assistantMessage({
        turn: 1,
        step: 1,
        time: LUNCH_MS,
        usage: buckets(1_000_000, 0, 0),
        messageId: 'after-compaction',
      }),
      stepEnd(1, 1, LUNCH_MS),
    ], resolvePricingOptions({ peakPricing: false }))
    // 成功请求 1M×1 = 1,000,000；失败估算 1M×1×0.5 = 500,000。
    assert.equal(state.micros, 1_500_000)
    assert.equal(state.estimatedRequests, 1)
    assert.equal(state.estimatedMicros, 500_000)
    assert.deepEqual(state.turns['1'], {
      micros: 1_500_000,
      unpricedTokens: 0,
      estimatedMicros: 500_000,
      estimatedRequests: 1,
    })
  })

  test('会话总额 = 普通请求 + 压缩请求（回合内与回合外）', () => {
    const options = resolvePricingOptions({ peakPricing: false })
    const state = foldAll([
      stepStart(1, 1, LUNCH_MS),
      assistantMessage({
        turn: 1,
        step: 1,
        time: LUNCH_MS,
        usage: buckets(1_000_000, 0, 0),
        messageId: 'normal',
      }),
      stepEnd(1, 1, LUNCH_MS),
      compactionStart('c1', 1, LUNCH_MS),
      compactionSummary('c1', LUNCH_MS, { usage: buckets(500_000, 0, 0) }),
      compactionEnd('c1', 1, LUNCH_MS),
      compactionStart('c2', null, LUNCH_MS),
      compactionSummary('c2', LUNCH_MS, { usage: buckets(250_000, 0, 0) }),
      compactionEnd('c2', null, LUNCH_MS),
    ], options)
    assert.equal(state.micros, 1_000_000 + 500_000 + 250_000)
    assert.deepEqual(state.turns['1'], {
      micros: 1_500_000,
      unpricedTokens: 0,
      estimatedMicros: 0,
      estimatedRequests: 0,
    })
    assert.deepEqual(Object.keys(state.turns), ['1'])
  })

  test('未闭合 compaction 记录有界（最多 64 条，淘汰最旧）', () => {
    const options = resolvePricingOptions({})
    let state = createSessionCostProjection(options).init()
    for (let index = 0; index < 100; index += 1) {
      state = foldSessionCost(state, compactionStart(`c-${index}`, null, LUNCH_MS), options)
    }
    const ids = Object.keys(state.compactions)
    assert.equal(ids.length, 64)
    assert.equal(ids.includes('c-0'), false)
    assert.equal(ids.includes('c-99'), true)
  })
})

// ---------------------------------------------------------------------------
// 失败请求的估算（重试前那次请求服务端已计费，但会话里没有 usage）
// ---------------------------------------------------------------------------
describe('失败请求估算', () => {
  const usage = buckets(1000, 2000, 500) // 未命中 1000 + 命中 2000 + 输出 500
  const settled = 1000 * 1 + 2000 * 0.02 + 500 * 4 // 3040 微元（空闲价）

  test('TRANSPORT 无 usage 失败后按成功那次的输入桶 × 50% 估算一次', () => {
    const state = foldAll([
      stepStart(1, 1, LUNCH_MS),
      retryEvent(1, 1, LUNCH_MS, 'TRANSPORT'),
      retryStarted(1, 1, LUNCH_MS),
      assistantMessage({ turn: 1, step: 1, time: LUNCH_MS, usage, messageId: 'r1' }),
      stepEnd(1, 1, LUNCH_MS),
    ])
    // 参考输入 = 1000×1 + 2000×0.02 = 1040 微元；估算倍率 0.5 → 520。
    const estimate = Math.round((1000 * 1 + 2000 * 0.02) * FAILED_ATTEMPT_ESTIMATE_FACTOR)
    assert.equal(estimate, 520)
    assert.equal(state.estimatedMicros, estimate)
    assert.equal(state.estimatedRequests, 1)
    assert.equal(state.micros, settled + estimate)
    assert.deepEqual(state.turns['1'], {
      micros: settled + estimate,
      unpricedTokens: 0,
      estimatedMicros: estimate,
      estimatedRequests: 1,
    })
    assert.deepEqual(state.failed, {})
  })

  test('RATE_LIMIT / SERVER 不估算（请求没被受理）', () => {
    for (const code of ['RATE_LIMIT', 'SERVER']) {
      const state = foldAll([
        stepStart(1, 1, LUNCH_MS),
        retryEvent(1, 1, LUNCH_MS, code),
        retryStarted(1, 1, LUNCH_MS),
        assistantMessage({ turn: 1, step: 1, time: LUNCH_MS, usage, messageId: `r2-${code}` }),
      ])
      assert.equal(state.estimatedMicros, 0, code)
      assert.equal(state.estimatedRequests, 0, code)
      assert.equal(state.micros, settled, code)
      assert.deepEqual(state.failed, {}, code)
    }
  })

  test('关掉 estimateFailedAttempts 后不估算', () => {
    const options = resolvePricingOptions({ peakPricing: false, estimateFailedAttempts: false })
    const state = foldAll([
      stepStart(1, 1, LUNCH_MS),
      retryEvent(1, 1, LUNCH_MS, 'TRANSPORT'),
      retryStarted(1, 1, LUNCH_MS),
      assistantMessage({ turn: 1, step: 1, time: LUNCH_MS, usage, messageId: 'r3' }),
    ], options)
    assert.equal(state.estimatedMicros, 0)
    assert.equal(state.micros, settled)
  })

  test('估算只发生一次：同一 step 的第二次成功不再重复', () => {
    const state = foldAll([
      stepStart(1, 1, LUNCH_MS),
      retryEvent(1, 1, LUNCH_MS, 'TIMEOUT'),
      retryStarted(1, 1, LUNCH_MS),
      assistantMessage({ turn: 1, step: 1, time: LUNCH_MS, usage, messageId: 'r4' }),
      assistantMessage({ turn: 1, step: 1, time: LUNCH_MS, usage, messageId: 'r4b' }),
    ])
    assert.equal(state.estimatedRequests, 1)
    assert.deepEqual(state.failed, {})
  })

  test('失败 attempt 自带 usage 时已计价，llm/retry 不再估算', () => {
    const attemptUsage = buckets(500, 1000, 300) // 500×1 + 1000×0.02 + 300×4 = 1720
    const state = foldAll([
      stepStart(1, 1, LUNCH_MS),
      { type: 'request/context', time: LUNCH_MS, data: { provider: 'deepseek-account', model: 'deepseek-flash' } },
      {
        type: 'assistant/attempt',
        time: LUNCH_MS,
        data: {
          turn: 1,
          step: 1,
          stream: [{ type: 'chunk', chunk: { type: 'usage', usage: attemptUsage } }],
        },
      },
      retryEvent(1, 1, LUNCH_MS, 'TRANSPORT'),
      retryStarted(1, 1, LUNCH_MS),
      assistantMessage({ turn: 1, step: 1, time: LUNCH_MS, usage, messageId: 'r5' }),
      stepEnd(1, 1, LUNCH_MS),
    ])
    assert.equal(state.micros, 1720 + settled)
    assert.equal(state.estimatedMicros, 0)
    assert.equal(state.estimatedRequests, 0)
    assert.deepEqual(state.failed, {})
  })

  test('同一 step 多次无 usage 失败各自保留并各估一次（按各自时刻的单价）', () => {
    const options = resolvePricingOptions({ peakPricing: true })
    const state = foldAll([
      // 第 1 次失败发起于高峰时刻 PEAK_MS。
      stepStart(1, 1, PEAK_MS),
      retryEvent(1, 1, PEAK_MS, 'TRANSPORT'),
      // 第 2 次失败发起于空闲时刻 LUNCH_MS。
      retryStarted(1, 1, LUNCH_MS),
      retryEvent(1, 1, LUNCH_MS, 'TIMEOUT'),
      retryStarted(1, 1, LUNCH_MS),
      assistantMessage({ turn: 1, step: 1, time: LUNCH_MS, usage, messageId: 'r6' }),
      stepEnd(1, 1, LUNCH_MS),
    ], options)
    // 参考输入 = 1040 微元（空闲）；高峰那次 ×2 后 ×0.5 = 1040，空闲那次 ×0.5 = 520。
    const peakEstimate = Math.round(1040 * 2 * FAILED_ATTEMPT_ESTIMATE_FACTOR)
    const valleyEstimate = Math.round(1040 * FAILED_ATTEMPT_ESTIMATE_FACTOR)
    assert.equal(state.estimatedRequests, 2)
    assert.equal(state.estimatedMicros, peakEstimate + valleyEstimate)
    // 成功请求发生在 LUNCH_MS，按空闲价结算。
    assert.equal(state.micros, settled + peakEstimate + valleyEstimate)
    assert.deepEqual(state.turns['1'], {
      micros: settled + peakEstimate + valleyEstimate,
      unpricedTokens: 0,
      estimatedMicros: peakEstimate + valleyEstimate,
      estimatedRequests: 2,
    })
    assert.deepEqual(state.failed, {})
  })

  test('带 request/context：无路由 attempt 用该 step 的路由，而不是旧模型', () => {
    const state = foldAll([
      stepStart(1, 1, LUNCH_MS),
      assistantMessage({ turn: 1, step: 1, time: LUNCH_MS, usage: buckets(0, 0, 0), messageId: 'old' }),
      stepEnd(1, 1, LUNCH_MS),
      stepStart(1, 2, LUNCH_MS),
      // 本 step 切到 Pro；request/context 事件先于请求到达。
      { type: 'request/context', time: LUNCH_MS, data: { provider: 'deepseek-account', model: 'deepseek-v4-pro' } },
      {
        type: 'assistant/attempt',
        time: LUNCH_MS,
        data: {
          turn: 1,
          step: 2,
          stream: [{ type: 'chunk', chunk: { type: 'usage', usage: buckets(1_000_000, 0, 0) } }],
        },
      },
      stepEnd(1, 2, LUNCH_MS),
    ])
    // 1M 未命中 × Pro 空闲价 4.5 = 4,500,000 微元（若误用旧 Flash 则是 1,000,000）。
    assert.equal(state.micros, 4_500_000)
  })

  test('跨模型重试：失败按失败时的模型估、成功按新模型价结算', () => {
    const options = resolvePricingOptions({ peakPricing: false })
    const state = foldAll([
      stepStart(1, 1, LUNCH_MS),
      { type: 'request/context', time: LUNCH_MS, data: { provider: 'deepseek-account', model: 'deepseek-flash' } },
      // 第一次尝试（Flash）失败且没有 usage。
      { type: 'assistant/attempt', time: LUNCH_MS, data: { turn: 1, step: 1, stream: [] } },
      retryEvent(1, 1, LUNCH_MS, 'TRANSPORT'),
      retryStarted(1, 1, LUNCH_MS),
      // 重试切换到 Pro（request/context 更新），成功。
      { type: 'request/context', time: LUNCH_MS, data: { provider: 'deepseek-account', model: 'deepseek-v4-pro' } },
      assistantMessage({
        turn: 1,
        step: 1,
        time: LUNCH_MS,
        usage: buckets(1_000_000, 0, 0),
        model: 'deepseek-v4-pro',
        messageId: 'r7',
      }),
      stepEnd(1, 1, LUNCH_MS),
    ], options)
    // 成功：1M × Pro 空闲价 4.5 = 4,500,000；
    // 失败估算：参考输入 1M × Flash 空闲价 1 × 0.5 = 500,000。
    assert.equal(state.micros, 4_500_000 + 500_000)
    assert.equal(state.estimatedRequests, 1)
    assert.equal(state.estimatedMicros, 500_000)
  })

  test('无后续 usage 的待估失败在 step/end 时丢弃，不凭空估算', () => {
    const state = foldAll([
      stepStart(1, 1, LUNCH_MS),
      retryEvent(1, 1, LUNCH_MS, 'TRANSPORT'),
      stepEnd(1, 1, LUNCH_MS),
    ])
    assert.equal(state.estimatedMicros, 0)
    assert.equal(state.estimatedRequests, 0)
    assert.deepEqual(state.failed, {})
  })
})

// ---------------------------------------------------------------------------
// 投影契约：stateVersion / view 引用稳定 / summary / viewSchema
// ---------------------------------------------------------------------------
describe('投影契约', () => {
  test('stateVersion 是安全非负整数，且随归一化计价配置变化', () => {
    const baseOptions = resolvePricingOptions({})
    const base = createSessionCostProjection(baseOptions)
    assert.ok(Number.isSafeInteger(base.stateVersion))
    assert.ok(base.stateVersion >= 0)
    assert.equal(base.stateVersion, projectionStateVersion(baseOptions))
    assert.equal(base.stateVersion, createSessionCostProjection(resolvePricingOptions({ currency: 'CNY' })).stateVersion)

    const variants = [
      { prices: [{ match: 'deepseek-flash', hit: 1, miss: 2, out: 3 }] },
      { defaultPrice: { hit: 1, miss: 2, out: 3 } },
      { peakPricing: false },
      { estimateFailedAttempts: false },
      { holidays: ['2028-01-01'] },
      { currency: 'USD', prices: [{ match: 'deepseek-flash', hit: 1, miss: 2, out: 3 }] },
    ]
    for (const variant of variants) {
      const projection = createSessionCostProjection(resolvePricingOptions(variant))
      assert.notEqual(base.stateVersion, projection.stateVersion, JSON.stringify(variant))
    }
  })

  test('改配置后投影状态版本变化，重放结果按新价计算', () => {
    const oldProjection = createSessionCostProjection(resolvePricingOptions({}))
    const newProjection = createSessionCostProjection(resolvePricingOptions({
      prices: [{ match: 'deepseek-flash', hit: 0.02, miss: 2, out: 8 }],
    }))
    assert.notEqual(oldProjection.stateVersion, newProjection.stateVersion)
    const events = [
      stepStart(1, 1, LUNCH_MS),
      assistantMessage({
        turn: 1,
        step: 1,
        time: LUNCH_MS,
        usage: buckets(1_000_000, 0, 0),
        messageId: 'replay',
      }),
      stepEnd(1, 1, LUNCH_MS),
    ]
    let oldState = oldProjection.init()
    let newState = newProjection.init()
    for (const event of events) {
      oldState = oldProjection.apply(oldState, event)
      newState = newProjection.apply(newState, event)
    }
    assert.equal(oldState.micros, 1_000_000)
    assert.equal(newState.micros, 2_000_000)
    assert.doesNotThrow(() => oldProjection.stateSchema.parse(oldState))
    assert.doesNotThrow(() => newProjection.stateSchema.parse(newState))
  })

  test('wire.summary=false，完整 turns/messages 不进入会话 summary', () => {
    const projection = createSessionCostProjection(resolvePricingOptions({}))
    assert.equal(projection.key, PROJECTION_KEY)
    assert.equal(projection.wire.summary, false)
  })

  test('view 引用稳定：state 内部变化但展示字段未变时复用同一对象', () => {
    const projection = createSessionCostProjection(resolvePricingOptions({}))
    let state = projection.init()
    const emptyView = projection.wire.view(state)
    // step/start 只改内部生命周期字段，展示字段未变。
    state = projection.apply(state, stepStart(1, 1, LUNCH_MS))
    assert.equal(projection.wire.view(state), emptyView)

    state = projection.apply(state, assistantMessage({
      turn: 1,
      step: 1,
      time: LUNCH_MS,
      usage: buckets(1000, 0, 1000),
      messageId: 'view-cache',
    }))
    const pricedView = projection.wire.view(state)
    assert.notEqual(pricedView, emptyView)
    assert.equal(pricedView.micros, 5000)

    // step/end 与下一轮 step/start 只改内部字段，展示字段（金额/索引）没变。
    state = projection.apply(state, stepEnd(1, 1, LUNCH_MS))
    assert.equal(projection.wire.view(state), pricedView)
    state = projection.apply(state, stepStart(2, 1, PEAK_MS))
    assert.equal(projection.wire.view(state), pricedView)

    // viewSchema.parse 只校验并原样返回，不再深拷贝 turns/messages。
    const parsed = projection.wire.viewSchema.parse(pricedView)
    assert.equal(parsed, pricedView)
    assert.equal(parsed.turns, pricedView.turns)
    assert.equal(parsed.messages, pricedView.messages)
    assert.equal(projection.wire.view(state), projection.wire.view(state))
  })

  test('viewSchema 仍严格校验字段类型与未知字段', () => {
    const projection = createSessionCostProjection(resolvePricingOptions({}))
    const view = projection.wire.view(projection.init())
    assert.equal(view.officialPricing, true)
    assert.equal(view.customPricing, false)
    assert.throws(() => projection.wire.viewSchema.parse({ ...view, extra: 1 }), /not a declared field/)
    assert.throws(
      () => projection.wire.viewSchema.parse({ ...view, turns: { 1: { micros: -1, unpricedTokens: 0 } } }),
      /non-negative safe integer/,
    )
    assert.throws(() => projection.wire.viewSchema.parse({ ...view, peakPricing: 'yes' }), /a boolean/)
  })

  test('view 是冻结的只读快照：误改抛错且不污染 state/后续 view', () => {
    const projection = createSessionCostProjection(resolvePricingOptions({}))
    let state = projection.apply(projection.init(), stepStart(1, 1, LUNCH_MS))
    state = projection.apply(state, assistantMessage({
      turn: 1,
      step: 1,
      time: LUNCH_MS,
      usage: buckets(1000, 0, 1000),
      messageId: 'frozen',
    }))
    const view = projection.wire.view(state)
    assert.equal(Object.isFrozen(view), true)
    assert.equal(Object.isFrozen(view.turns), true)
    assert.equal(Object.isFrozen(view.messages), true)
    assert.equal(Object.isFrozen(view.turns['1']), true)
    assert.equal(Object.isFrozen(view.messages.frozen), true) // 值本身是数字，map 已冻结
    assert.throws(() => { view.micros = 999_999 }, TypeError)
    assert.throws(() => { view.turns['1'].micros = 999_999 }, TypeError)
    assert.throws(() => { view.messages.injected = 1 }, TypeError)
    assert.equal(view.micros, 5000)
    assert.equal(state.micros, 5000)
    assert.equal(state.turns['1'].micros, 5000)
    assert.equal(state.messages.injected, undefined)
    assert.equal(projection.wire.view(state), view)
  })
})

// ---------------------------------------------------------------------------
// 插件配置（Standard Schema）
// ---------------------------------------------------------------------------

describe('Config', () => {
  const validate = (raw) => Config['~standard'].validate(raw)

  test('导出的是 Standard Schema：Cordis 只认这条契约', () => {
    // Cordis 的 resolveConfig 直接取 Config["~standard"].validate(...)，
    // 缺这个字段会在带配置时抛错，所以这是硬约束而不是风格问题。
    assert.equal(typeof Config['~standard'].validate, 'function')
    assert.equal(Config['~standard'].version, 1)
    assert.equal(typeof Config['~standard'].vendor, 'string')
  })

  test('空配置得到全套默认值', () => {
    const result = validate(undefined)
    assert.deepEqual(result, { value: { currency: 'CNY', peakPricing: true, estimateFailedAttempts: true, prices: [] } })
  })

  test('校验结果是同步的（Cordis 明确拒绝异步校验）', () => {
    const result = validate({})
    assert.equal(typeof result?.then, 'undefined')
    assert.ok('value' in result)
  })

  test('归一化币种写法，且非 CNY 必须配 prices 或 defaultPrice', () => {
    const missing = validate({ currency: ' usd ' })
    assert.ok(Array.isArray(missing.issues))
    assert.deepEqual(missing.issues[0].path, ['currency'])
    assert.match(missing.issues[0].message, /prices 或 defaultPrice/)

    const withPrices = validate({ currency: ' usd ', prices: [{ match: 'm', hit: 1, miss: 2, out: 3 }] })
    assert.equal(withPrices.value.currency, 'USD')
    const withDefault = validate({ currency: 'USD', defaultPrice: { hit: 1, miss: 2, out: 3 } })
    assert.equal(withDefault.value.currency, 'USD')
  })

  test('单值单价展开成 [空闲, 高峰]', () => {
    const result = validate({ prices: [{ match: 'my-model', hit: 1, miss: 2, out: [3, 6] }] })
    assert.deepEqual(result.value.prices, [{ match: 'my-model', hit: [1, 1], miss: [2, 2], out: [3, 6] }])
  })

  test('defaultPrice 缺省时不出现（区别于「全 0 元」）', () => {
    assert.equal('defaultPrice' in validate({}).value, false)
    assert.deepEqual(validate({ defaultPrice: { hit: 1, miss: 2, out: 3 } }).value.defaultPrice, {
      hit: [1, 1], miss: [2, 2], out: [3, 3],
    })
  })

  test('拼错的配置项当场报错，而不是被静默忽略', () => {
    const result = validate({ currnecy: 'USD' })
    assert.ok(Array.isArray(result.issues))
    assert.match(result.issues[0].message, /currnecy/)
  })

  test('类型错误逐项上报并带路径', () => {
    const result = validate({ peakPricing: 'yes', prices: [{ match: 'm', hit: -1, miss: 2, out: 3 }] })
    assert.equal(result.issues.length, 2)
    assert.deepEqual(result.issues.map((issue) => issue.path).flat(), ['peakPricing', 'prices[0].hit'])
  })

  test('prices 项缺少字段时点名缺失的字段', () => {
    const result = validate({ prices: [{ match: 'm', hit: 1 }] })
    assert.equal(result.issues.length, 2)
    assert.match(result.issues.map((issue) => issue.message).join(' '), /miss 缺失.*out 缺失/)
  })

  test('holidays 只接受 YYYY-MM-DD', () => {
    assert.deepEqual(validate({ holidays: ['2027-01-01'] }).value.holidays, ['2027-01-01'])
    assert.match(validate({ holidays: ['2027/01/01'] }).issues[0].message, /YYYY-MM-DD/)
  })

  test('校验后的配置能直接被 pricing 层消费', () => {
    const options = resolvePricingOptions(validate({
      prices: [{ match: 'my-model', hit: 0.5, miss: [10, 20], out: [30, 40] }],
    }).value)
    assert.deepEqual(resolvePrice('my-model', options, true), { hit: 0.5, miss: 20, out: 40 })
  })
})

// ---------------------------------------------------------------------------
// llm/stream Host 账本（附带 E 类边界：无 start compaction / 旧状态 / JSON 兼容）
// ---------------------------------------------------------------------------
describe('llm/stream 账本', () => {
  const options = resolvePricingOptions({
    peakPricing: false,
    prices: [{ match: 'qwen3.8-max', hit: 1, miss: 2, out: 4 }],
  })
  const rawUsage = (uncached, output = 0) => ({
    inputTokens: uncached,
    outputTokens: output,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  })
  async function consume(iterable) {
    const seen = []
    for await (const chunk of iterable) seen.push(chunk)
    return seen
  }
  const usageStream = (usage) => async function* () {
    yield { type: 'usage', usage }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }

  test('分类：主 agent-loop 跳过；compaction 待匹配；title/auto-review 归会话；memory-lite 归后台', () => {
    const compaction = classifyLlmStream({ sessionId: 's', purpose: 'compaction' })
    assert.equal(compaction.kind, 'compaction')
    assert.equal(compaction.sessionId, 's')
    assert.equal(compaction.key, 'compaction')
    assert.equal(classifyLlmStream({ sessionId: 's' }).reason, 'main-agent-loop')
    const title = classifyLlmStream({ sessionId: 's', purpose: 'session-title' })
    assert.equal(title.kind, 'session')
    assert.equal(title.sessionId, 's')
    assert.equal(title.key, 'session-title')
    const memory = classifyLlmStream({
      messages: [{ role: 'user', source: { kind: 'plugin:dsh-memory-lite' } }],
    })
    assert.equal(memory.kind, 'background')
    assert.equal(memory.key, 'plugin:dsh-memory-lite')
    assert.equal(memory.source, 'plugin:dsh-memory-lite')
    const purposeOnly = classifyLlmStream({ purpose: 'auto-review' })
    assert.equal(purposeOnly.kind, 'background')
    assert.equal(purposeOnly.key, 'purpose:auto-review')
  })

  test('透传 chunks/错误/跳过原始流，并在结束时记录最后一个 usage', async () => {
    const ledger = createUsageLedger(options)
    const chunks = [
      { type: 'text-delta', text: 'a' },
      { type: 'usage', usage: rawUsage(100) },
      { type: 'usage', usage: rawUsage(200) },
      { type: 'finish', reason: { kind: 'stop' } },
    ]
    const seen = await consume(ledger.observeStream({
      provider: 'deepseek-account',
      model: 'deepseek-flash',
      sessionId: 's1',
      purpose: 'session-title',
    }, () => (async function* () { for (const chunk of chunks) yield chunk })()))
    assert.deepEqual(seen, chunks)
    assert.equal(seen[0], chunks[0], 'chunk 必须原样透传（同一引用）')
    const snapshot = ledger.snapshot()
    assert.equal(snapshot.recent.length, 1)
    assert.equal(snapshot.recent[0].sessionId, 's1')
    assert.equal(snapshot.recent[0].purpose, 'session-title')
    assert.equal(snapshot.recent[0].provider, 'deepseek-account')
    assert.equal(snapshot.recent[0].model, 'deepseek-flash')
    assert.equal(snapshot.recent[0].usage.uncachedInputTokens, 200)
    assert.equal(snapshot.recent[0].micros, 200)
    assert.equal(typeof snapshot.recent[0].at, 'number')
    assert.equal(snapshot.sessions.s1.byPurpose['session-title'].calls, 1)

    // 下游抛错：错误原样传播，已经出现的 usage 仍记录。
    const failing = createUsageLedger(options)
    await assert.rejects(async () => {
      for await (const _ of failing.observeStream({
        provider: 'p',
        model: 'qwen3.8-max',
        messages: [{ role: 'user', source: { kind: 'plugin:dsh-memory-lite' } }],
      }, () => (async function* () {
        yield { type: 'usage', usage: rawUsage(10) }
        throw new Error('stream boom')
      })())) {
        // consume
      }
    }, /stream boom/)
    const bg = failing.background()
    assert.equal(bg.micros, 20)
    assert.equal(bg.bySource['plugin:dsh-memory-lite'].calls, 1)

    // 取消/中止的终止 chunk 同样原样透传。
    const abortedChunk = {
      type: 'finish',
      reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'cancelled' } },
    }
    const abortLedger = createUsageLedger(options)
    const seenAborted = await consume(abortLedger.observeStream({
      provider: 'p',
      model: 'deepseek-flash',
      messages: [{ role: 'user', source: { kind: 'plugin:dsh-memory-lite' } }],
    }, () => (async function* () { yield abortedChunk })()))
    assert.equal(seenAborted[0], abortedChunk)
    assert.equal(abortLedger.background().calls, 0)

    // 跳过类不包装：next() 的返回值原样返回。
    const original = (async function* () { yield { type: 'usage', usage: rawUsage(999) } })()
    const skipLedger = createUsageLedger(options)
    assert.equal(skipLedger.observeStream({ sessionId: 'main' }, () => original), original)
    assert.equal(skipLedger.snapshot().recent.length, 0)
  })

  test('compaction 调用先待匹配：无 summary 保留为附加，summary 确认后移除', async () => {
    const flat = resolvePricingOptions({ peakPricing: false })
    const ledger = createUsageLedger(flat)
    const compactionOptions = {
      provider: 'deepseek-account',
      model: 'deepseek-flash',
      sessionId: 's',
      purpose: 'compaction',
      messages: [{ role: 'system', content: [] }],
    }
    await consume(ledger.observeStream(compactionOptions, () => usageStream(rawUsage(50_000))()))
    assert.equal(ledger.session('s').byPurpose.compaction.calls, 1)
    await consume(ledger.observeStream(compactionOptions, () => usageStream(rawUsage(100_000))()))
    assert.equal(ledger.session('s').byPurpose.compaction.calls, 2)
    assert.equal(ledger.confirmCompactionUsage('s', {
      provider: 'deepseek-account',
      model: 'deepseek-flash',
      usage: rawUsage(100_000),
    }), true)
    assert.equal(ledger.session('s').byPurpose.compaction.calls, 1)
    assert.equal(ledger.confirmCompactionUsage('missing', { model: 'deepseek-flash' }), false)
  })

  test('自定义价格与未计价模型：分别记录会话附加与后台来源', async () => {
    const ledger = createUsageLedger(options)
    await consume(ledger.observeStream({
      provider: 'deepseek-account',
      model: 'qwen3.8-max',
      sessionId: 's1',
      purpose: 'auto-review',
    }, () => usageStream(rawUsage(500_000))()))
    await consume(ledger.observeStream({
      provider: 'deepseek-account',
      model: 'qwen3.8-flash',
      messages: [{ role: 'user', source: { kind: 'plugin:dsh-memory-lite' } }],
    }, () => usageStream(rawUsage(300_000))()))
    const extras = ledger.session('s1')
    assert.equal(extras.micros, 1_000_000)
    assert.equal(extras.byPurpose['auto-review'].micros, 1_000_000)
    assert.equal(extras.byPurpose['auto-review'].calls, 1)
    const background = ledger.background()
    assert.equal(background.micros, 0)
    assert.equal(background.unpricedTokens, 300_000)
    assert.deepEqual(background.unpricedModels, { 'qwen3.8-flash': 300_000 })
    assert.equal(background.bySource['plugin:dsh-memory-lite'].calls, 1)
    assert.equal(background.bySource['plugin:dsh-memory-lite'].unpricedTokens, 300_000)
  })
})

describe('buildCostSummary 降级与回退', () => {
  test('子代理读取失败时降级标注 incomplete，根费用仍统计', async () => {
    const options = resolvePricingOptions({})
    const ledger = createUsageLedger(options)
    const ctx = {
      get(name) {
        if (name === 'sessions') return { get: () => undefined }
        if (name === 'sessionQuery') {
          return {
            async observeSession(id) {
              if (id === 'root') {
                return {
                  projections: {
                    values: {
                      sessionCost: {
                        micros: 100,
                        unpricedTokens: 0,
                        estimatedMicros: 0,
                        estimatedRequests: 0,
                        unpricedByModel: {},
                      },
                      title: 'root',
                    },
                  },
                  [Symbol.dispose]() {},
                }
              }
              throw new Error('missing child session')
            },
          }
        }
        if (name === 'subagents') {
          return {
            async listDescendants() {
              return [
                {
                  kind: 'child',
                  id: 'missing',
                  parentId: 'root',
                  depth: 1,
                  mode: 'one-shot',
                  activity: 'inactive',
                  hasChildren: false,
                },
                { kind: 'diagnostic', id: 'bad', parentId: 'root', depth: 1, reason: 'unavailable' },
              ]
            },
          }
        }
        return undefined
      },
    }
    const summary = await buildCostSummary(ctx, ledger, options, 'root', { now: 123 })
    assert.equal(summary.generatedAt, 123)
    assert.equal(summary.root.available, true)
    assert.equal(summary.root.totalMicros, 100)
    assert.equal(summary.subagents.count, 1)
    assert.equal(summary.subagents.items[0].available, false)
    assert.match(summary.subagents.items[0].error, /missing child session/)
    assert.equal(summary.subagents.diagnostics.length, 1)
    assert.equal(summary.totals.incomplete, true)
    assert.equal(summary.totals.totalMicros, 100)
  })

  test('live session 零 I/O 读取投影；无 subagents 服务也降级', async () => {
    const options = resolvePricingOptions({})
    const ledger = createUsageLedger(options)
    const live = { id: 'root' }
    const ctx = {
      get(name) {
        if (name === 'sessions') return { get: (id) => (id === 'root' ? live : undefined) }
        if (name === 'sessionProjections') {
          return {
            getProjections(subject, keys) {
              assert.equal(subject, live)
              assert.deepEqual(keys, ['sessionCost', 'title'])
              return {
                values: {
                  sessionCost: {
                    micros: 42,
                    unpricedTokens: 7,
                    estimatedMicros: 0,
                    estimatedRequests: 0,
                    unpricedByModel: { unknown: 7 },
                  },
                  title: null,
                },
              }
            },
          }
        }
        return undefined
      },
    }
    const summary = await buildCostSummary(ctx, ledger, options, 'root')
    assert.equal(summary.root.available, true)
    assert.equal(summary.root.mainMicros, 42)
    assert.equal(summary.root.unpricedTokens, 7)
    assert.equal(summary.subagents.degraded, true)
    assert.match(summary.subagents.error, /subagents service unavailable/)
    assert.equal(summary.totals.incomplete, true)
  })

  test('live 投影返回 error 时不能把部分值当完整结果', async () => {
    const options = resolvePricingOptions({})
    const ledger = createUsageLedger(options)
    const live = { id: 'root' }
    const ctx = {
      get(name) {
        if (name === 'sessions') return { get: (id) => (id === 'root' ? live : undefined) }
        if (name === 'sessionProjections') {
          return {
            getProjections() {
              return {
                values: {
                  sessionCost: {
                    micros: 42,
                    unpricedTokens: 0,
                    estimatedMicros: 0,
                    estimatedRequests: 0,
                    unpricedByModel: {},
                  },
                  title: null,
                },
                error: new Error('projection stopped'),
              }
            },
          }
        }
        return undefined
      },
    }
    const summary = await buildCostSummary(ctx, ledger, options, 'root')
    assert.equal(summary.root.available, false)
    assert.match(summary.root.error, /projection stopped/)
    assert.equal(summary.totals.incomplete, true)
    assert.equal(summary.root.mainMicros, 0)
  })
})

describe('复评边界', () => {
  test('compaction/summary 无 start：退回事件时间计价、不计回合', () => {
    const options = resolvePricingOptions({ peakPricing: true })
    const state = foldAll([
      compactionSummary('orphan', PEAK_MS, { usage: buckets(1_000_000, 0, 0) }),
    ], options)
    assert.equal(state.micros, 2_000_000)
    assert.deepEqual(state.turns, {})
    assert.deepEqual(state.compactions, {})
  })

  test('旧版本状态形状被拒绝，stateVersion 基础版本为 6', () => {
    const projection = createSessionCostProjection(resolvePricingOptions({}))
    assert.equal(Math.floor(projection.stateVersion / 2 ** 48), 6)
    const legacy = {
      phase: 'idle',
      turn: -1,
      step: -1,
      by: '',
      time: 0,
      inheritedEventCount: 0,
      route: null,
      lastRoute: null,
      hasUsage: false,
      micros: 0,
      unpricedTokens: 0,
      estimatedMicros: 0,
      estimatedRequests: 0,
      compactions: {},
      failed: {},
      turns: {},
      messages: {},
    }
    assert.throws(() => projection.stateSchema.parse(legacy), /unpricedByModel/)
    const oldTurn = {
      ...projection.init(),
      turns: { 1: { micros: 1, unpricedTokens: 0 } },
    }
    assert.throws(() => projection.stateSchema.parse(oldTurn), /estimatedMicros/)
  })

  test('seeded fork 继承前缀不重复计费，只折自带后缀', () => {
    const options = resolvePricingOptions({ peakPricing: false })
    const projection = createSessionCostProjection(options)
    let state = projection.init(undefined, 3)
    const withSeq = (event, seq) => ({ ...event, seq })
    // seq 1、2 是继承来的父会话事件，必须跳过。
    state = projection.apply(state, withSeq(stepStart(1, 1, LUNCH_MS), 1))
    state = projection.apply(state, withSeq(assistantMessage({
      turn: 1,
      step: 1,
      time: LUNCH_MS,
      usage: buckets(1_000_000, 0, 0),
      messageId: 'inherited',
    }), 2))
    // seq 3 起是子会话自己的请求。
    state = projection.apply(state, withSeq(stepStart(1, 1, LUNCH_MS), 3))
    state = projection.apply(state, withSeq(assistantMessage({
      turn: 1,
      step: 1,
      time: LUNCH_MS,
      usage: buckets(100_000, 0, 0),
      messageId: 'own',
    }), 4))
    assert.equal(state.micros, 100_000)
    assert.doesNotThrow(() => projection.stateSchema.parse(state))
  })

  test('view 可 JSON 序列化/structuredClone 且未计价模型拆分保留', () => {
    const projection = createSessionCostProjection(resolvePricingOptions({ peakPricing: false }))
    let state = projection.init()
    state = projection.apply(state, stepStart(1, 1, LUNCH_MS))
    state = projection.apply(state, assistantMessage({
      turn: 1,
      step: 1,
      time: LUNCH_MS,
      usage: buckets(1000, 0, 1000),
      messageId: 'known',
    }))
    state = projection.apply(state, assistantMessage({
      turn: 1,
      step: 1,
      time: LUNCH_MS,
      usage: buckets(2000, 0, 0),
      model: 'qwen3.8-flash',
      messageId: 'unknown',
    }))
    state = projection.apply(state, stepEnd(1, 1, LUNCH_MS))
    const view = projection.wire.view(state)
    assert.deepEqual(view.unpricedByModel, { 'qwen3.8-flash': 2000 })
    const json = JSON.parse(JSON.stringify(view))
    assert.deepEqual(json, view)
    const cloned = structuredClone(view)
    assert.deepEqual(cloned, view)
    assert.doesNotThrow(() => projection.wire.viewSchema.parse(cloned))
    assert.equal(cloned.unpricedByModel['qwen3.8-flash'], 2000)
  })

  test('缓存恢复的未冻结 state 在 view 发布时补冻结（稳定路径不重复扫描）', () => {
    const projection = createSessionCostProjection(resolvePricingOptions({ peakPricing: false }))
    let state = projection.init()
    state = projection.apply(state, stepStart(1, 1, LUNCH_MS))
    state = projection.apply(state, assistantMessage({
      turn: 1,
      step: 1,
      time: LUNCH_MS,
      usage: buckets(1000, 0, 1000),
      messageId: 'restored',
    }))
    state = projection.apply(state, stepEnd(1, 1, LUNCH_MS))
    assert.equal(Object.isFrozen(state.turns), true)
    assert.equal(Object.isFrozen(state.messages), true)
    // 模拟旧缓存/结构化克隆恢复出的未冻结 state。
    const restored = projection.stateSchema.parse(state)
    assert.equal(Object.isFrozen(restored.turns), false)
    const view = projection.wire.view(restored)
    assert.equal(view, projection.wire.view(restored))
    assert.equal(Object.isFrozen(restored.turns), true)
    assert.equal(Object.isFrozen(restored.turns['1']), true)
    assert.equal(Object.isFrozen(restored.messages), true)
    assert.equal(Object.isFrozen(view.turns), true)
  })
})

// ---------------------------------------------------------------------------
// 真实 Cordis 探针（假 subagent / sessionQuery / webServer / llm/stream）
// ---------------------------------------------------------------------------

/** 从已安装 DSH 的 app.asar 里临时解出真实 Cordis 与其 cosmokit 依赖（只写 /tmp）。 */
function extractRealCordis() {
  const asarPath = process.env.DSH_APP_ASAR ?? '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar'
  if (!existsSync(asarPath)) return undefined
  const fd = openSync(asarPath, 'r')
  let tempRoot
  try {
    const headerSize = Buffer.alloc(16)
    readSync(fd, headerSize, 0, 16, 0)
    const pickleSize = headerSize.readUInt32LE(4)
    const headerStringSize = headerSize.readUInt32LE(12)
    const headerBuf = Buffer.alloc(headerStringSize)
    readSync(fd, headerBuf, 0, headerStringSize, 16)
    const header = JSON.parse(headerBuf.toString('utf8'))
    const base = 8 + pickleSize
    const wanted = [
      'dsh/node_modules/@deepseek-ai/cordis/',
      'dsh/node_modules/@deepseek-ai/cosmokit/',
    ]
    tempRoot = mkdtempSync(join(tmpdir(), 'dsh-session-cost-cordis-'))
    let count = 0
    const visit = (node, prefix) => {
      for (const [name, child] of Object.entries(node.files ?? {})) {
        const path = prefix ? `${prefix}/${name}` : name
        if (child.files !== undefined) {
          visit(child, path)
          continue
        }
        if (child.link !== undefined) continue
        if (!wanted.some((item) => path.startsWith(item))) continue
        const relative = path.slice('dsh/node_modules/'.length)
        const dest = join(tempRoot, 'node_modules', relative)
        mkdirSync(dirname(dest), { recursive: true })
        const buffer = Buffer.alloc(child.size)
        readSync(fd, buffer, 0, child.size, base + Number(child.offset))
        writeFileSync(dest, buffer)
        count += 1
      }
    }
    visit(header, '')
    if (count === 0) {
      rmSync(tempRoot, { recursive: true, force: true })
      return undefined
    }
    return {
      root: tempRoot,
      entry: join(tempRoot, 'node_modules/@deepseek-ai/cordis/lib/index.js'),
    }
  } catch {
    if (tempRoot !== undefined) rmSync(tempRoot, { recursive: true, force: true })
    return undefined
  } finally {
    closeSync(fd)
  }
}

const cordisExtract = extractRealCordis()

/** 简单 HTTP 路由调用桩：返回状态码、头与 JSON body。默认以本机 owner 身份调用。 */
async function callCostRoute(handler, url, method = 'GET', peer = { principal: { kind: 'owner' } }) {
  const req = { method, url }
  const res = {
    statusCode: 0,
    headers: {},
    body: '',
    setHeader(key, value) { this.headers[key] = value },
    end(chunk) { this.body = chunk === undefined ? '' : String(chunk) },
  }
  await handler(req, res, peer)
  let json
  try { json = res.body === '' ? undefined : JSON.parse(res.body) } catch { json = undefined }
  return { status: res.statusCode, headers: res.headers, body: res.body, json }
}

describe('真实 Cordis 探针', () => {
  let realCordis
  before(async () => {
    if (cordisExtract === undefined) return
    // 只加载一次真实 Cordis 模块（ESM 缓存）；结束时清理 /tmp 临时目录。
    realCordis = await import(pathToFileURL(cordisExtract.entry).href)
  })
  after(() => {
    if (cordisExtract !== undefined) rmSync(cordisExtract.root, { recursive: true, force: true })
  })
  const skipReason = cordisExtract === undefined ? '未找到 DSH app.asar，跳过真实 Cordis 探针' : false

  test('根 scope llm/stream 账本 + 子代理树 + 端点：本会话+子代理+附加+后台=合计且不重复计', { skip: skipReason }, async () => {
    const { Context } = realCordis
    const rawConfig = {
      peakPricing: false,
      prices: [{ match: 'qwen3.8-max', hit: 1, miss: 2, out: 4 }],
    }
    const validated = Config['~standard'].validate(rawConfig).value
    const options = resolvePricingOptions(validated)
    const ROOT = 'session-root'
    const CHILD1 = 'session-child-1'
    const CHILD2 = 'session-child-2'

    const makeView = (events) => {
      const projection = createSessionCostProjection(options)
      let state = projection.init()
      for (const event of events) state = projection.apply(state, event)
      return projection.wire.view(state)
    }
    const views = new Map([
      [ROOT, {
        sessionCost: makeView([
          stepStart(1, 1, LUNCH_MS),
          assistantMessage({
            turn: 1,
            step: 1,
            time: LUNCH_MS,
            usage: buckets(1_000_000, 0, 0),
            messageId: 'root-main',
          }),
          stepEnd(1, 1, LUNCH_MS),
          compactionStart('c-root', 1, LUNCH_MS),
          compactionSummary('c-root', LUNCH_MS, { usage: buckets(700_000, 0, 0) }),
          compactionEnd('c-root', 1, LUNCH_MS),
        ]),
        title: '根会话',
      }],
      [CHILD1, {
        sessionCost: makeView([
          stepStart(1, 1, LUNCH_MS),
          assistantMessage({
            turn: 1,
            step: 1,
            time: LUNCH_MS,
            usage: buckets(500_000, 0, 0),
            model: 'qwen3.8-max',
            messageId: 'child1-main',
          }),
          stepEnd(1, 1, LUNCH_MS),
        ]),
        title: '子代理一',
      }],
      [CHILD2, {
        sessionCost: makeView([
          stepStart(1, 1, LUNCH_MS),
          assistantMessage({
            turn: 1,
            step: 1,
            time: LUNCH_MS,
            usage: buckets(300_000, 0, 0),
            model: 'qwen3.8-flash',
            messageId: 'child2-main',
          }),
          stepEnd(1, 1, LUNCH_MS),
        ]),
        title: '子代理二',
      }],
    ])

    const root = new Context()
    const registeredProjections = []
    const registeredRoutes = []
    root.provide('sessionProjections', {
      register(definition) {
        registeredProjections.push(definition)
        return Promise.resolve(() => {})
      },
    })
    root.provide('webServer', {
      register(route) {
        registeredRoutes.push(route)
        return () => {
          const index = registeredRoutes.indexOf(route)
          if (index >= 0) registeredRoutes.splice(index, 1)
        }
      },
    })
    root.provide('subagents', {
      async listDescendants(id) {
        assert.equal(id, ROOT)
        return [
          {
            kind: 'child',
            id: CHILD1,
            parentId: ROOT,
            depth: 1,
            path: 'reviewer',
            label: 'code-review',
            name: 'reviewer',
            mode: 'one-shot',
            activity: 'inactive',
            hasChildren: false,
          },
          {
            kind: 'child',
            id: CHILD2,
            parentId: ROOT,
            depth: 1,
            path: 'helper',
            label: 'helper',
            name: 'helper',
            mode: 'continuable',
            activity: 'running',
            hasChildren: false,
          },
        ]
      },
    })
    root.provide('sessionQuery', {
      async observeSession(id) {
        const values = views.get(id)
        if (values === undefined) throw new Error(`missing synthetic session ${id}`)
        return {
          source: 'prepared',
          projections: { values },
          [Symbol.dispose]() {},
        }
      },
    })

    try {
      await root.plugin(costPlugin, rawConfig)
      assert.equal(registeredProjections.length, 1)
      assert.equal(registeredProjections[0].key, PROJECTION_KEY)
      assert.equal(registeredRoutes.length, 1)
      assert.equal(registeredRoutes[0].kind, 'exact')
      assert.equal(registeredRoutes[0].path, SUMMARY_ROUTE)

      const streamOf = (usage) => async function* () {
        yield { type: 'usage', usage }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
      const fire = async (thisArg, streamOptions, usage) => {
        const seen = []
        const iterator = root.waterfall(thisArg, 'llm/stream', streamOptions, streamOf(usage))
        for await (const chunk of iterator) seen.push(chunk)
        return seen
      }
      const usage = (uncached, output = 0) => ({
        inputTokens: uncached,
        outputTokens: output,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      })
      // 模拟处在另一个 scope（filter 拒绝根监听器）的 LLM 调用：global 钩子仍应收到。
      const crossScope = { [Context.filter]: () => false }

      const titleChunks = await fire(crossScope, {
        provider: 'deepseek-account',
        model: 'deepseek-flash',
        sessionId: ROOT,
        purpose: 'session-title',
        messages: [{ role: 'user', content: [], source: { kind: 'dsh-session-title-llm' } }],
      }, usage(200_000))
      assert.equal(titleChunks.length, 2)
      assert.equal(titleChunks[0].type, 'usage')

      await fire(root.extend(), {
        provider: 'deepseek-account',
        model: 'deepseek-flash',
        sessionId: CHILD1,
        purpose: 'auto-review',
        messages: [{ role: 'user', content: [], source: { kind: 'auto-review' } }],
      }, usage(100_000))
      await fire(root.extend(), {
        provider: 'deepseek-account',
        model: 'deepseek-flash',
        messages: [{ role: 'user', content: [], source: { kind: 'plugin:dsh-memory-lite' } }],
      }, usage(100_000))
      await fire(root.extend(), {
        provider: 'deepseek-account',
        model: 'qwen3.8-flash',
        messages: [{ role: 'user', content: [], source: { kind: 'plugin:dsh-memory-lite' } }],
      }, usage(400_000))
      // 主 agent-loop 调用跳过；compaction 调用先待匹配，随后由 summary 事件确认移除，
      // 避免与会话投影重复计。
      await fire(root.extend(), {
        provider: 'deepseek-account',
        model: 'deepseek-flash',
        sessionId: ROOT,
        messages: [{ role: 'user', content: [] }],
      }, usage(1_000_000))
      await fire(root.extend(), {
        provider: 'deepseek-account',
        model: 'deepseek-flash',
        sessionId: ROOT,
        purpose: 'compaction',
        messages: [{ role: 'system', content: [] }],
      }, usage(700_000))
      root.emit('session/event', { id: ROOT }, compactionSummary('c-root', LUNCH_MS, {
        usage: buckets(700_000, 0, 0),
      }))

      const response = await callCostRoute(
        registeredRoutes[0].handler,
        `${SUMMARY_ROUTE}?sessionId=${ROOT}`,
      )
      assert.equal(response.status, 200)
      assert.equal(response.headers['cache-control'], 'no-store')
      const summary = response.json
      assert.equal(summary.root.mainMicros, 1_700_000)
      assert.equal(summary.root.extras.micros, 200_000)
      assert.equal(summary.root.extras.byPurpose['session-title'].micros, 200_000)
      assert.equal(summary.root.totalMicros, 1_900_000)
      assert.equal(summary.subagents.count, 2)
      assert.equal(summary.subagents.totalMicros, 1_100_000)
      assert.equal(summary.subagents.totalUnpricedTokens, 300_000)
      const child1 = summary.subagents.items.find((item) => item.id === CHILD1)
      const child2 = summary.subagents.items.find((item) => item.id === CHILD2)
      assert.equal(child1.mainMicros, 1_000_000)
      assert.equal(child1.extras.byPurpose['auto-review'].micros, 100_000)
      assert.equal(child1.totalMicros, 1_100_000)
      assert.equal(child2.mainMicros, 0)
      assert.equal(child2.totalUnpricedTokens, 300_000)
      assert.equal(summary.background.micros, 100_000)
      assert.equal(summary.background.unpricedTokens, 400_000)
      assert.equal(summary.background.calls, 2)
      assert.equal(summary.background.bySource['plugin:dsh-memory-lite'].calls, 2)
      assert.equal(summary.totals.totalMicros, 3_100_000)
      assert.equal(summary.totals.totalUnpricedTokens, 700_000)
      assert.deepEqual(summary.totals.unpricedModels, [{ model: 'qwen3.8-flash', tokens: 700_000 }])
      assert.equal(summary.totals.incomplete, false)
      assert.equal(summary.totals.estimatedRequests, 0)
      // 不重复计：主请求 1M 与 compaction 700k 都没有出现在附加桶里。
      assert.deepEqual(Object.keys(summary.root.extras.byPurpose), ['session-title'])
      assert.deepEqual(Object.keys(summary.background.bySource), ['plugin:dsh-memory-lite'])

      // 端点边界：HEAD / 405 / 400。
      const head = await callCostRoute(
        registeredRoutes[0].handler,
        `${SUMMARY_ROUTE}?sessionId=${ROOT}`,
        'HEAD',
      )
      assert.equal(head.status, 200)
      assert.equal(head.body, '')
      const post = await callCostRoute(registeredRoutes[0].handler, SUMMARY_ROUTE, 'POST')
      assert.equal(post.status, 405)
      const missing = await callCostRoute(registeredRoutes[0].handler, SUMMARY_ROUTE, 'GET')
      assert.equal(missing.status, 400)
      const forbidden = await callCostRoute(
        registeredRoutes[0].handler,
        `${SUMMARY_ROUTE}?sessionId=${ROOT}`,
        'GET',
        { principal: { kind: 'remote' } },
      )
      assert.equal(forbidden.status, 403)
      assert.equal(forbidden.json.error, 'owner-required')
    } finally {
      await root.fiber.dispose()
    }
    assert.equal(registeredRoutes.length, 0)
  })
})

// ---------------------------------------------------------------------------
// 真实日志重放
// ---------------------------------------------------------------------------

/** 读出 zstd 里所有拼接帧并解析成事件数组。 */
function decodeSessionFile(path) {
  const buf = readFileSync(path)
  // Node 的 zstd 解压会顺序读完所有拼接帧，一次调用就够。
  // 旧写法按魔数扫描每个帧起点、从该起点解压到文件尾，帧数一多就是
  // O(帧数 × 文件大小)：手机上 800 帧的会话直接吃满 2 GB 堆。
  const raw = zstdDecompressSync(buf).toString('utf8')
  const events = []
  for (const line of raw.split('\n')) {
    if (line === '') continue
    try {
      events.push(JSON.parse(line))
    } catch {
      // 尾部半行，忽略。
    }
  }
  return events
}

/** 递归收集所有会话日志。 */
function sessionFiles(directory) {
  const out = []
  for (const entry of readdirSync(directory)) {
    const path = join(directory, entry)
    if (statSync(path).isDirectory()) out.push(...sessionFiles(path))
    else if (entry.endsWith('.jsonl.zstd')) out.push(path)
  }
  return out
}

/** 从 assistant stream 里找最后一个 usage chunk（参考实现独立版）。 */
function referenceStreamUsage(stream) {
  if (!Array.isArray(stream)) return undefined
  for (let index = stream.length - 1; index >= 0; index -= 1) {
    const record = stream[index]
    if (record?.type !== 'chunk' || record.chunk?.type !== 'usage') continue
    return record.chunk.usage
  }
  return undefined
}

/**
 * 参考实现：不复用 fold 的任何代码，独立按「有 usage 的请求」累加：
 * assistant/message、带 stream usage 的 assistant/attempt、以及
 * compaction/summary（compaction/start 的发起时刻）。
 */
function referenceMicros(events, options) {
  let micros = 0
  const startedAt = new Map()
  const compactionStartedAt = new Map()
  let lastRoute = null
  const add = (model, usage, at) => {
    if (usage === undefined) return
    const peak = options.peakPricing && isPeakAt(at, options.holidays)
    const price = resolvePrice(model, options, peak)
    if (price === undefined) return
    micros += attemptMicros({
      uncachedInputTokens: usage.inputTokens ?? 0,
      outputTokens: usage.outputTokens ?? 0,
      cacheReadTokens: usage.cacheReadTokens ?? 0,
      cacheWriteTokens: usage.cacheWriteTokens ?? 0,
    }, price)
  }
  for (const event of events) {
    if (event.type === 'step/start' || event.type === 'llm/retry-started') {
      startedAt.set(`${event.data.turn}/${event.data.step}`, event.time)
    }
    if (event.type === 'request/context') {
      if (typeof event.data?.model === 'string') lastRoute = event.data.model
      continue
    }
    if (event.type === 'assistant/message') {
      const sourceModel = event.data?.message?.source?.model
      if (typeof sourceModel === 'string') lastRoute = sourceModel
      const usage = event.data?.usage ?? referenceStreamUsage(event.data?.stream)
      // 峰谷按「请求发起时刻」判定（README 的口径），不是消息落库时刻。
      const at = startedAt.get(`${event.data.turn}/${event.data.step}`) ?? event.time ?? 0
      add(sourceModel ?? lastRoute, usage, at)
      continue
    }
    if (event.type === 'assistant/attempt') {
      const usage = referenceStreamUsage(event.data?.stream)
      const at = startedAt.get(`${event.data.turn}/${event.data.step}`) ?? event.time ?? 0
      add(lastRoute, usage, at)
      continue
    }
    if (event.type === 'compaction/start') {
      compactionStartedAt.set(event.data?.compactionId, event.time)
      continue
    }
    if (event.type === 'compaction/summary') {
      const at = compactionStartedAt.get(event.data?.compactionId) ?? event.time ?? 0
      add(event.data?.model, event.data?.usage, at)
      continue
    }
    if (event.type === 'compaction/end') compactionStartedAt.delete(event.data?.compactionId)
  }
  return micros
}

describe('真实会话日志重放', () => {
  const corpus = process.env.DSH_SESSION_COST_CORPUS
  const replayDefault = process.env.DSH_SESSION_COST_REPLAY === '1'
  const root = typeof corpus === 'string' && corpus.trim() !== ''
    ? corpus.trim()
    : replayDefault ? join(homedir(), '.dsh', 'sessions') : null
  let files = []
  if (root !== null) {
    try {
      files = sessionFiles(root)
    } catch {
      files = []
    }
  }
  const skipReason = root === null
    ? '真实日志重放默认跳过；设置 DSH_SESSION_COST_REPLAY=1（读取 ~/.dsh/sessions）或 DSH_SESSION_COST_CORPUS=/path 显式开启'
    : files.length === 0 ? `目录下没有 .jsonl.zstd 会话日志：${root}` : false

  test('会话日志目录存在（否则跳过）', { skip: skipReason }, () => {
    assert.ok(files.length > 0)
  })

  test('全量重放：fold 的总额与独立参考实现一致', { skip: skipReason }, () => {
    // 参考实现只累加日志里真实存在的 usage，所以这里关掉「失败请求估算」再对账；
    // 估算是在此之上额外加的一层，单独由合成用例覆盖。
    const options = resolvePricingOptions({ estimateFailedAttempts: false })
    let sessions = 0
    let checked = 0
    let totalMicros = 0
    for (const file of files) {
      const events = decodeSessionFile(file)
      if (!events.some((event) => event.type === 'assistant/message')) continue
      const state = foldAll(events, options)
      const reference = referenceMicros(events, options)
      sessions += 1
      totalMicros += state.micros
      assert.equal(state.micros, reference, `会话 ${file} 的金额与参考实现不一致`)
      // 每条 assistant/message 都应留下 messageId → turn 映射。
      const messages = events.filter((event) => event.type === 'assistant/message')
      for (const event of messages) {
        const id = event.data?.message?.id
        if (typeof id !== 'string' || id === '') continue
        assert.equal(state.messages[id], event.data.turn, `会话 ${file} 缺少 ${id} 的轮次映射`)
        checked += 1
      }
      // 状态必须始终能通过投影自己的 schema。
      assert.doesNotThrow(() => createSessionCostProjection(options).stateSchema.parse(state))
    }
    assert.ok(sessions > 0, '应当至少重放一个会话')
    assert.ok(checked > 0, '应当至少核对一条消息映射')
    console.log(`      重放 ${sessions} 个会话、${checked} 条 assistant/message，合计 ${(totalMicros / 1e6).toFixed(4)} 元`)
  })
})
