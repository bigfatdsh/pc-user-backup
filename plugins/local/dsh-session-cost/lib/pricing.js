/**
 * 计价内核：DeepSeek 官方价目表、峰谷时段判定、以及 token → 金额的整数换算。
 *
 * 本模块是纯函数集合，**不 import 任何外部包**：profile 侧插件是以符号链接
 * 挂进 `~/.dsh/profiles/<profile>/node_modules/` 的，Node 会按真实路径解析依赖，
 * 因此 `@deepseek-ai/*`（只存在于 app.asar 内）和 `zod` 都可能在运行时解析不到。
 * 计价是插件的正确性核心，不能依赖这样的运气。
 *
 * ## 金额单位：微元（micros）
 *
 * 价格是「元 / 百万 token」，所以
 *
 *     微元 = token × 单价     （因为 微元/1e6 元 = token/1e6 × 单价）
 *
 * 即 1M token 命中缓存按 0.02 元/百万计价 = 20000 微元 = 0.02 元。
 * 全程用整数累加，避免浮点在成百上千次累加后的漂移，也让投影的 wire schema
 * 能用「非负整数」这一条硬约束来校验。
 *
 * ## 价格来源
 *
 * https://api-docs.deepseek.com/zh-cn/quick_start/pricing
 * （2026-10-01 核对：Flash 命中 0.02/0.04、未命中 1/2、输出 4/8；
 *   Pro 命中 0.15/0.30、未命中 4.5/9.0、输出 13.5/27.0，单位元/百万 token）
 *
 * @module dsh-session-cost/pricing
 */

/** 计价币种。价目表按人民币录入；其它币种只能通过 `prices` 配置自行提供。 */
export const DEFAULT_CURRENCY = 'CNY'

/**
 * 内置价目表，单位「元 / 百万 token」。
 *
 * 每个模型给三个桶，每个桶是 `[空闲时段价, 高峰时段价]`：
 * - `hit`  —— 输入，缓存命中
 * - `miss` —— 输入，缓存未命中（缓存写入同样按未命中计费）
 * - `out`  —— 输出
 *
 * 键按「长度降序」做子串匹配（见 {@link resolvePrice}），所以 `deepseek-v4-pro`
 * 不会被 `deepseek-v4` 之类的前缀误伤。
 */
export const OFFICIAL_PRICING = Object.freeze({
  // deepseek-v4-flash 与 deepseek-v4-flash-vision-exp 两个旧名已下线，
  // 请求由 V4.1-Flash 提供服务并按 Flash 价计费，故三者同价。
  'deepseek-v4-flash-vision-exp': { hit: [0.02, 0.04], miss: [1, 2], out: [4, 8] },
  'deepseek-v4-flash': { hit: [0.02, 0.04], miss: [1, 2], out: [4, 8] },
  'deepseek-flash': { hit: [0.02, 0.04], miss: [1, 2], out: [4, 8] },
  'deepseek-v4-pro': { hit: [0.15, 0.3], miss: [4.5, 9], out: [13.5, 27] },
})

/**
 * 内置节假日表的权威来源：
 * - 2026：《国务院办公厅关于 2026 年部分节假日安排的通知》
 * - 2027：《国务院办公厅关于 2027 年部分节假日安排的通知》（国办发明电〔2026〕10 号，
 *   2026-11-05，https://www.gov.cn/zhengce/zhengceku/202611/content_7085102.htm）
 *
 * 只列**放假**日期；调休上班日都落在周末，本来在峰谷规则里就按空闲计费。
 * 官方计费脚注：「北京时间周一至周五（不含中国法定节假日）9:00–12:00、
 * 14:00–18:00 为高峰时段；其余时段，包括周末及中国法定节假日全天均为空闲时段」。
 *
 * ⚠️ 每年 11 月国务院公布次年安排后，需要在这里补下一年的日期，或让用户通过
 * `holidays` 配置项补充。`holidayWarnings()` 会在启动时对未覆盖的年份发 warning。
 */
export const VALLEY_HOLIDAYS_2026 = Object.freeze([
  '2026-01-01', '2026-01-02', '2026-01-03', // 元旦
  '2026-02-15', '2026-02-16', '2026-02-17', '2026-02-18', '2026-02-19',
  '2026-02-20', '2026-02-21', '2026-02-22', '2026-02-23', // 春节
  '2026-04-04', '2026-04-05', '2026-04-06', // 清明
  '2026-05-01', '2026-05-02', '2026-05-03', '2026-05-04', '2026-05-05', // 劳动节
  '2026-06-19', '2026-06-20', '2026-06-21', // 端午
  '2026-09-25', '2026-09-26', '2026-09-27', // 中秋
  '2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04',
  '2026-10-05', '2026-10-06', '2026-10-07', // 国庆
])

export const VALLEY_HOLIDAYS_2027 = Object.freeze([
  '2027-01-01', '2027-01-02', '2027-01-03', // 元旦
  '2027-02-05', '2027-02-06', '2027-02-07', '2027-02-08', '2027-02-09',
  '2027-02-10', '2027-02-11', '2027-02-12', '2027-02-13', // 春节
  '2027-04-03', '2027-04-04', '2027-04-05', // 清明
  '2027-05-01', '2027-05-02', '2027-05-03', '2027-05-04', '2027-05-05', // 劳动节
  '2027-06-09', // 端午
  '2027-09-15', // 中秋
  '2027-10-01', '2027-10-02', '2027-10-03', '2027-10-04',
  '2027-10-05', '2027-10-06', '2027-10-07', // 国庆
])

/** 内置节假日表：年份 → 放假日数组。 */
export const BUILTIN_HOLIDAYS = Object.freeze({
  2026: VALLEY_HOLIDAYS_2026,
  2027: VALLEY_HOLIDAYS_2027,
})

/** 北京时间的偏移毫秒数（中国全境单一时区，无夏令时）。 */
const BEIJING_OFFSET_MS = 8 * 3600 * 1000

/** 高峰时段（北京时间的小时区间，左闭右开）。 */
const PEAK_HOURS = Object.freeze([[9, 12], [14, 18]])

/**
 * 判定一个时刻是否处于**高峰时段**。
 *
 * 规则与官方脚注逐条对应：周末全天空闲、法定节假日全天空闲，工作日只在该两个
 * 区间内高峰。实现上把时刻平移 +8h 后按 UTC 字段读，即得北京「墙上时间」。
 *
 * @param epochMs - 事件时间（毫秒；DSH 的 `SessionEvent.time` 即此）。
 * @param holidays - 放假日期的 `YYYY-MM-DD` 集合；空集合表示不考虑节假日。
 * @returns 高峰时段返回 true（价目表取第二位），否则 false（取第一位）。
 */
export function isPeakAt(epochMs, holidays) {
  if (!Number.isFinite(epochMs)) return false
  const beijing = new Date(epochMs + BEIJING_OFFSET_MS)
  const weekday = beijing.getUTCDay()
  if (weekday === 0 || weekday === 6) return false
  if (holidays !== undefined && holidays.size > 0 && holidays.has(beijing.toISOString().slice(0, 10))) return false
  const hour = beijing.getUTCHours()
  for (const [start, end] of PEAK_HOURS) {
    if (hour >= start && hour < end) return true
  }
  return false
}

/**
 * 合并内置节假日表与用户补充的 `holidays`：
 * 用户补充的日期**追加**进来，不会丢掉内置表里的日期。
 *
 * @param userHolidays - 配置里的节假日数组（可缺省）。
 * @returns `{ holidays, years, userYears }`：合并后的日期集合、内置表覆盖年份，
 *   以及用户至少补充过一天但**不代表全年完整**的年份集合。
 */
function holidayTable(userHolidays) {
  const holidays = new Set()
  const years = new Set()
  const userYears = new Set()
  for (const [year, dates] of Object.entries(BUILTIN_HOLIDAYS)) {
    years.add(year)
    for (const day of dates) holidays.add(day)
  }
  if (Array.isArray(userHolidays)) {
    for (const day of userHolidays) {
      if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) continue
      holidays.add(day)
      userYears.add(day.slice(0, 4))
    }
  }
  return { holidays, years, userYears }
}

/**
 * 归一化一条用户自定义价格。
 *
 * 允许两种写法，便于手写配置：
 * - `{ hit, miss, out }`            —— 单值，峰谷同价
 * - `{ hit: [谷, 峰], ... }`        —— 显式给两档
 * 单价必须是有限非负数；配置校验（config.js）只接受 number 或两元组。
 *
 * @param raw - 配置里的原始对象。
 * @returns 三桶均为 `[谷, 峰]` 二元组的价目，非法输入返回 undefined。
 */
function normalizePriceEntry(raw) {
  if (typeof raw !== 'object' || raw === null) return undefined
  const buckets = {}
  for (const key of ['hit', 'miss', 'out']) {
    const value = raw[key]
    const pair = Array.isArray(value) ? value : [value, value]
    const off = toPrice(pair[0])
    const peak = toPrice(pair[1])
    if (off === undefined || peak === undefined) return undefined
    buckets[key] = [off, peak]
  }
  return buckets
}

/** 单个单价必须是有限非负数。 */
function toPrice(value) {
  const n = typeof value === 'string' ? Number(value) : value
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : undefined
}

/**
 * 解析插件配置为一份可复用的计价选项。
 *
 * @param config - Cordis 传入的插件配置（可能只有部分字段）。
 * @returns 计价选项：自定义价目表、默认价、币种、峰谷开关、合并后的节假日集合等。
 */
export function resolvePricingOptions(config) {
  const source = config ?? {}
  const custom = []
  const declared = Array.isArray(source.prices) ? source.prices : []
  for (const entry of declared) {
    if (typeof entry !== 'object' || entry === null) continue
    const match = typeof entry.match === 'string' ? entry.match.trim().toLowerCase() : ''
    if (match === '') continue
    const price = normalizePriceEntry(entry)
    if (price === undefined) continue
    custom.push({ match, price })
  }
  // 最长关键字优先，避免短关键字（如 pro）抢走更长模型的匹配。
  custom.sort((left, right) => right.match.length - left.match.length)

  const fallback = normalizePriceEntry(source.defaultPrice)
  const currency = typeof source.currency === 'string' && source.currency.trim() !== ''
    ? source.currency.trim().toUpperCase().slice(0, 8)
    : DEFAULT_CURRENCY
  const { holidays, years, userYears } = holidayTable(Array.isArray(source.holidays) ? source.holidays : undefined)
  return {
    currency,
    // 内置价目表以人民币录入；其它币种只能使用用户配置的 prices / defaultPrice，
    // 否则会把人民币数字标成外币。
    useOfficial: currency === DEFAULT_CURRENCY,
    peakPricing: source.peakPricing !== false,
    estimateFailedAttempts: source.estimateFailedAttempts !== false,
    custom,
    fallback,
    holidays,
    // 只有内置表算「完整覆盖」；用户补一天不能当作整年已覆盖。
    holidayYears: years,
    userHolidayYears: userYears,
  }
}

/** 把任意嵌套值按键名排序，用于生成稳定的配置指纹。 */
function stableNormalize(value) {
  if (Array.isArray(value)) return value.map(stableNormalize)
  if (value !== null && typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value).sort()) out[key] = stableNormalize(value[key])
    return out
  }
  return value
}

/** 稳定序列化：对象键排序、数组保持顺序。 */
export function stableSerialize(value) {
  return JSON.stringify(stableNormalize(value))
}

/**
 * 归一化后的计价选项指纹。
 *
 * 投影的 `stateVersion` 会把它混进去：用户改价目、峰谷开关、节假日、币种或
 * 失败估算开关后，版本号随指纹变化，DSH 会丢弃旧会话的投影状态并重放，
 * 避免同一会话里新旧价格混用。
 *
 * @param options - {@link resolvePricingOptions} 的结果。
 * @returns 稳定序列化后的 JSON 字符串。
 */
export function pricingFingerprint(options) {
  const normalizePrice = (price) => price === undefined ? null : {
    hit: [...price.hit],
    miss: [...price.miss],
    out: [...price.out],
  }
  return stableSerialize({
    currency: options.currency,
    useOfficial: options.useOfficial !== false,
    peakPricing: options.peakPricing,
    estimateFailedAttempts: options.estimateFailedAttempts,
    custom: (Array.isArray(options.custom) ? options.custom : [])
      .map((entry) => ({ match: entry.match, price: normalizePrice(entry.price) })),
    fallback: normalizePrice(options.fallback),
    holidays: [...(options.holidays ?? [])].sort(),
  })
}

/**
 * 为一个模型名解析单价。
 *
 * 匹配顺序：自定义价目表（最长关键字优先）→ 内置官方价目表（同样最长优先，
 * 仅当币种为 CNY 时启用）→ `defaultPrice`（若配置了）。都没有则返回 undefined，
 * 调用方应把这次请求的 token 计入「未计价」而不是猜一个价格。
 *
 * @param model - 路由到的模型名（大小写不敏感的子串匹配）。
 * @param options - {@link resolvePricingOptions} 的结果。
 * @param peak - 该次请求是否处于高峰时段。
 * @returns `{ hit, miss, out }`（元/百万 token），或 undefined。
 */
export function resolvePrice(model, options, peak) {
  const name = typeof model === 'string' ? model.toLowerCase() : ''
  const pick = (buckets) => ({
    hit: buckets.hit[peak ? 1 : 0],
    miss: buckets.miss[peak ? 1 : 0],
    out: buckets.out[peak ? 1 : 0],
  })
  for (const { match, price } of options.custom) {
    if (name.includes(match)) return pick(price)
  }
  if (name !== '' && options.useOfficial !== false) {
    const keys = Object.keys(OFFICIAL_PRICING).sort((left, right) => right.length - left.length)
    for (const key of keys) {
      if (name.includes(key)) return pick(OFFICIAL_PRICING[key])
    }
  }
  return options.fallback === undefined ? undefined : pick(options.fallback)
}

/**
 * 把一次请求的 token 分桶折成金额（微元）。
 *
 * 计费口径与官方文档一致：**缓存未命中的输入**与**缓存写入**都按未命中单价计费。
 * DSH 的 `TokenUsage.inputTokens` 已经是「未命中输入」（`totalTokens` 等于
 * `inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens`），所以这里
 * 不做任何相减。
 *
 * @param buckets - `{ uncachedInputTokens, cacheReadTokens, cacheWriteTokens, outputTokens }`。
 * @param price - {@link resolvePrice} 的结果。
 * @returns 进位到整数的微元金额。
 */
export function attemptMicros(buckets, price) {
  const missTokens = buckets.uncachedInputTokens + buckets.cacheWriteTokens
  return Math.round(
    missTokens * price.miss
    + buckets.cacheReadTokens * price.hit
    + buckets.outputTokens * price.out,
  )
}

/**
 * 失败重试估算倍率。
 *
 * 无 usage 的失败请求只在服务端已受理并计费时才估（TRANSPORT / TIMEOUT /
 * EMPTY_RESPONSE）。它们的真实输入 token 没有记录，估算以**同 step 后续一次
 * 有 usage 请求的输入桶**为参考；但参考值可能大于或小于失败那次请求的真实
 * 输入，所以没有「下界」可言。这里刻意只取参考值的 50%，并只算未命中输入 +
 * 缓存命中输入（缓存写入与输出记 0），得到一个偏保守的「估算」口径。
 */
export const FAILED_ATTEMPT_ESTIMATE_FACTOR = 0.5

/**
 * 计算一次无 usage 的失败尝试的估算金额（微元）。
 *
 * 公式：
 *   round(0.5 × (参考请求的未命中输入 × 未命中价 + 参考请求的缓存命中输入 × 命中价))
 * 使用**失败 attempt 自己的**路由与时刻对应的单价；缓存写入与输出不参与估算。
 *
 * @param referenceBuckets - 后续一次有 usage 请求的 token 桶（参考值）。
 * @param price - 失败 attempt 在自身路由/时刻下的单价。
 * @returns 估算微元（非负整数）。
 */
export function estimateFailedAttemptMicros(referenceBuckets, price) {
  const inputMicros = referenceBuckets.uncachedInputTokens * price.miss
    + referenceBuckets.cacheReadTokens * price.hit
  return Math.round(inputMicros * FAILED_ATTEMPT_ESTIMATE_FACTOR)
}

/**
 * 计算启动时该提示的节假日覆盖 warning。
 *
 * 检查北京时间的当前年份与下一年：内置节假日表没有完整覆盖某年时返回 warning。
 * 用户 `holidays` 只补充部分日期，不代表该年完整，因此不会抑制整年 warning；
 * 若用户至少补了该年一天，提示里会说明可能不完整。
 *
 * @param options - {@link resolvePricingOptions} 的结果。
 * @param now - 当前时刻（毫秒）；测试可注入固定值。
 * @returns warning 文本数组；都已覆盖时为空数组。
 */
export function holidayWarnings(options, now = Date.now()) {
  const covered = options?.holidayYears instanceof Set
    ? options.holidayYears
    : new Set(Object.keys(BUILTIN_HOLIDAYS))
  const userYears = options?.userHolidayYears instanceof Set
    ? options.userHolidayYears
    : new Set()
  const epoch = Number.isFinite(now) ? now : Date.now()
  const year = new Date(epoch + BEIJING_OFFSET_MS).getUTCFullYear()
  const warnings = []
  for (const candidate of [year, year + 1]) {
    if (covered.has(String(candidate))) continue
    if (userYears.has(String(candidate))) {
      warnings.push(
        `dsh-session-cost: 内置节假日表未覆盖 ${candidate} 年（用户 holidays 仅补充了该年部分日期，可能不完整），`
        + '请确认是否已覆盖该年全部法定节假日；未覆盖的日期仍按工作日规则判定峰谷（见 README）。',
      )
    } else {
      warnings.push(
        `dsh-session-cost: 节假日表未覆盖 ${candidate} 年，该年峰谷判定仅按周末规则计算；`
        + '请通过 holidays 配置补充该年放假日期，或更新插件内置表（见 README）。',
      )
    }
  }
  return warnings
}
