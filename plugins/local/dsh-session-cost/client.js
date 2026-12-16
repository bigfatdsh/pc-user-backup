/**
 * dsh-session-cost —— 浏览器半边。
 *
 * 两个入口，都只做展示，不做任何计算：金额由 Host 的 `sessionCost` 会话投影
 * 算好并同步过来，这里只负责排版。
 *
 * 1. `conversation.composer.dock`（输入框下方）—— 本会话累计花费，
 *    与内置的「token 用量 · 缓存命中」是同一行的兄弟节点。
 * 2. `conversation.chat.assistant-actions`（每条回复的动作行）—— 本轮花费，
 *    与内置的「用量 N tok」在同一行。该入口的 owner prop 只有 `messageId`，
 *    所以先用投影里的 `messages` 索引反查轮次，再取该轮的金额。
 *
 * ## 为什么是手写的 bundle
 *
 * DSH 的客户端插件按 `exports["./client"]` 取文件，内容必须是
 * `window.__ModuleLoader__.load({ id, factory })` 形式。手写这个包裹（而不是走
 * 构建产物）在本 profile 里已有先例（`dsh-orb/client.js`），并且让插件保持
 * 「零依赖、零构建」：只需要 `require('react')`，它是启动期的平台种子模块。
 *
 * ## 订阅粒度
 *
 * DSH 的 `useProjection` 支持 `(key, selector, eq)`（见
 * `@deepseek-ai/dsh-api-session-controller` 的 `UseProjection` 类型）。两个组件
 * 都用 selector 只取自己需要的字段，并用 eq 做字段级比较：其它轮次/消息的变化
 * 不会让历史里的「本轮花费」pill 全部重绘。
 *
 * @module dsh-session-cost/client
 */

window.__ModuleLoader__.load({
  id: 'dsh-session-cost',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const React = require('react')
    /** createElement 的短别名；本文件刻意不用 JSX，免去构建步骤。 */
    const h = React.createElement

    /** 字典命名空间，同时作为 slot 注册的 `locale` 字段。 */
    const NS = 'session-cost'

    /** 投影键，必须与 Host 侧 `PROJECTION_KEY` 一致。 */
    const PROJECTION_KEY = 'sessionCost'

    /** 注入样式节点的 id，卸载时按它清理。 */
    const STYLE_ID = 'dsh-session-cost-style'

    /** Host 费用树端点（与 Host 侧 SUMMARY_ROUTE 保持一致）。 */
    const SUMMARY_ENDPOINT = '/dsh-session-cost/summary'

    /** 后台/附加费用没有会话事件驱动，最多每 15 秒刷新一次。 */
    const SUMMARY_POLL_MS = 15_000

    /** 中文文案。 */
    const zh = {
      'cost.session': '本会话 {amount}',
      'cost.sessionTitle': '本会话累计花费 {amount}',
      'cost.turn': '花费 {amount}',
      'cost.turnTitle': '本轮花费 {amount}',
      'cost.includesEstimate': '（含估算）',
      'cost.unpriced': '另有 {tokens} token 未计价：该模型不在价目表中，实际花费只会更高。',
      'cost.estimated': '其中 {count} 次无 usage 的失败重试按估算计价（{amount}）：以同 step 随后一次有 usage 请求的未命中输入 + 缓存命中输入为参考，按该次失败自己的时刻与路由单价 × 50% 估算，缓存写入与输出记 0；实际账单以服务端为准。',
      'cost.peak': '按 DeepSeek 官方峰谷分时价目表计算：高峰时段单价翻倍，周末与法定节假日全天按空闲时段价。',
      'cost.peakCustom': '按当前配置的价目表分峰谷计价：高峰时段使用配置的高峰单价，周末与法定节假日全天按空闲时段价。',
      'cost.flat': '已关闭峰谷分时（peakPricing: false）：一律按空闲时段价计算。',
      'cost.currencyNote': '非 CNY 币种：金额按你配置的 prices / defaultPrice 计价，不使用内置人民币价目表。',
      'cost.summaryTotal': '合计 {amount}',
      'cost.summarySession': '本会话 {amount}',
      'cost.summarySubagents': '子代理（{count}）{amount}',
      'cost.summarySubagentBadge': '子代理 {count}',
      'cost.summaryBadgeExtras': '含附加/后台',
      'cost.summaryBackground': '后台/未归因 {amount}',
      'cost.summaryMain': '主日志 {amount}',
      'cost.summaryExtras': '附加 {amount}',
      'cost.summaryUnpricedModels': '未计价模型：{models}',
      'cost.summaryUnpricedMore': '另有 {count} 个未计价模型',
      'cost.summaryDegraded': '部分数据读取失败：{reason}',
      'cost.summaryIncomplete': '费用汇总不完整（部分会话或投影不可用）',
      'cost.summaryUnavailable': '完整对账暂不可用：{reason}',
      'cost.summaryUnavailableShort': '完整对账暂不可用',
      'cost.summaryEstimateNote': '含估算 {count} 次（{amount}）',
      'cost.summaryByPurpose': '明细：{items}',
      'cost.summarySubagentDetails': '子代理明细（{count}）',
      'cost.summaryExtraDetails': '附加 / 后台 / 估算明细',
      'cost.summaryPricingDetails': '未计价模型',
      'cost.summaryBySource': '来源：{items}',
      'cost.summarySubagentUnavailable': '读取失败',
      'cost.summaryNoSubagents': '无子代理',
      'cost.summaryDiagnostics': '{count} 个子代理分支无法读取',
      'cost.purpose.session-title': '标题生成',
      'cost.purpose.auto-review': '自动审查',
      'cost.purpose.timeline-report': '时间线报告',
      'cost.purpose.compaction': '压缩摘要',
      'cost.purpose.auxiliary': '辅助调用',
    }

    /** English copy, keyed against the Chinese set. */
    const en = {
      'cost.session': 'Session {amount}',
      'cost.sessionTitle': 'Session total {amount}',
      'cost.turn': 'Cost {amount}',
      'cost.turnTitle': 'This turn {amount}',
      'cost.includesEstimate': ' (incl. est.)',
      'cost.unpriced': '{tokens} more tokens are unpriced: that model is not in the price table, so the real cost is higher.',
      'cost.estimated': '{count} failed retries without usage are estimated ({amount}): using the uncached + cache-hit input of the next usage-bearing request in the same step as reference, priced at that failed attempt\'s own time and route × 50% (cache writes and output counted as 0); the actual bill may differ.',
      'cost.peak': 'Priced with DeepSeek\'s official peak/off-peak table: peak hours cost double, weekends and public holidays are off-peak all day.',
      'cost.peakCustom': 'Priced with your configured peak/off-peak table: peak hours use your configured peak prices; weekends and public holidays are off-peak all day.',
      'cost.flat': 'Peak/off-peak pricing is disabled (peakPricing: false): all requests use the off-peak price.',
      'cost.currencyNote': 'Non-CNY currency: amounts use your configured prices / defaultPrice; the built-in CNY price table is not used.',
      'cost.summaryTotal': 'Total {amount}',
      'cost.summarySession': 'Session {amount}',
      'cost.summarySubagents': 'Subagents ({count}) {amount}',
      'cost.summarySubagentBadge': 'subagents {count}',
      'cost.summaryBadgeExtras': 'incl. extra/background',
      'cost.summaryBackground': 'Background/unattributed {amount}',
      'cost.summaryMain': 'main log {amount}',
      'cost.summaryExtras': 'extra {amount}',
      'cost.summaryUnpricedModels': 'Unpriced models: {models}',
      'cost.summaryUnpricedMore': '{count} more unpriced models',
      'cost.summaryDegraded': 'Some data could not be read: {reason}',
      'cost.summaryIncomplete': 'Cost summary is incomplete (some sessions or projections unavailable)',
      'cost.summaryUnavailable': 'Full reconciliation unavailable: {reason}',
      'cost.summaryUnavailableShort': 'Full reconciliation unavailable',
      'cost.summaryEstimateNote': 'includes {count} estimated ({amount})',
      'cost.summaryByPurpose': 'Breakdown: {items}',
      'cost.summarySubagentDetails': 'Subagent details ({count})',
      'cost.summaryExtraDetails': 'Extra / background / estimate details',
      'cost.summaryPricingDetails': 'Unpriced models',
      'cost.summaryBySource': 'Sources: {items}',
      'cost.summarySubagentUnavailable': 'unavailable',
      'cost.summaryNoSubagents': 'No subagents',
      'cost.summaryDiagnostics': '{count} subagent branch(es) unreadable',
      'cost.purpose.session-title': 'session title',
      'cost.purpose.auto-review': 'auto review',
      'cost.purpose.timeline-report': 'timeline report',
      'cost.purpose.compaction': 'compaction',
      'cost.purpose.auxiliary': 'auxiliary',
    }

    /**
     * 视觉规格逐条对齐内置胶囊（`StatsPills` / `TurnUsagePanel` 的 CSS）：
     * 同样的圆角、字号、行高、gap 与 14px 图标盒，所以并排时不显得是外来的。
     */
    const style = `
/* 币种符号充当内置胶囊里的 14px 图标位；字号跟着内容字号设置缩放。 */
.dsh-cost-sym {
  flex: none;
  width: 14px;
  text-align: center;
  font-size: 1.1em;
  line-height: 1;
  opacity: .9;
}
/*
 * 输入框下方那枚胶囊。
 *
 * 字号与行高必须**自己写死**，不能继承：dock 那一行本身不设 font-size，
 * 继承下来的是正文的 14px；而内置胶囊 StatsPills 在自己根节点上把字号降到
 * 了 secondary - 1px（约 12px）。不照抄这三个值，本插件就会明显比旁边大一号。
 */
.dsh-cost-pill {
  box-sizing: border-box;
  corner-shape: round;
  max-width: 100%;
  color: var(--dsw-alias-label-tertiary);
  font-family: inherit;
  font-size: calc(var(--dsh-content-font-size-secondary, 13px) - 1px);
  font-variant-numeric: tabular-nums;
  line-height: calc(20px + var(--dsh-content-font-delta-secondary, 0px));
  white-space: nowrap;
  background: 0 0;
  border: none;
  border-radius: 999px;
  align-items: center;
  gap: 6px;
  padding: 1px 8px;
  display: inline-flex;
}
.dsh-cost-pill:hover {
  color: var(--dsw-alias-label-secondary);
}
.dsh-cost-label {
  text-overflow: ellipsis;
  min-width: 0;
  overflow: hidden;
}
/*
 * 回复动作行里的「本轮花费」。尺寸逐条对齐内置的 TurnUsagePanel。
 *
 * order: 8 是把它挪到动作行右端的那根主杠杆：动作行的 DOM 顺序是
 *   复制 → extraActions（本插件所在的位置）→ 反馈 → 分支 → 用量
 * 也就是插件天然排在「用量」**前面**。flex 的 order 只对本元素生效，把它推到
 * 末尾，至少能落进右侧那一簇，而不是夹在左边的图标中间。
 * 下面是把它进一步插到「用量」与时间之间的细化，见 [data-turn-tail] 规则。
 */
.dsh-cost-action {
  order: 8;
  min-width: 0;
  height: calc(28px + var(--dsh-content-font-delta, 0px));
  border-radius: var(--dsw-radius-sm);
  color: var(--dsw-alias-label-tertiary);
  font-size: calc(var(--dsh-content-font-size-secondary, 13px) - 1px);
  font-variant-numeric: tabular-nums;
  line-height: calc(24px + var(--dsh-content-font-delta, 0px));
  white-space: nowrap;
  align-items: center;
  gap: 4px;
  padding: 6px 8px;
  display: inline-flex;
}
/*
 * 「用量 N tok」与时间被包在同一个 span 里，所以光靠 order 只能排到那一簇的
 * 右边（变成 用量 · 时间 · 花费）。display: contents 把这个容器摊平，让两者
 * 成为动作行的直接 flex item，再给时间一个更大的 order，就得到
 *   用量(0) → 花费(8) → 时间(9)
 * 也就是真正贴着「用量」。
 *
 * 选择器用 CSS Modules 类名的稳定半边：<hash>_endInfo 的哈希随构建变，
 * _endInfo / _timeEnd 来自源码里的类名，跨构建稳定。上游改名时这两条规则
 * 只是不生效，上面的 order: 8 仍然兜住位置，不会显示错乱。
 */
[data-turn-tail] [class*='_endInfo'] { display: contents; }
[data-turn-tail] [class*='_timeEnd'] {
  order: 9;
  /* 这两条原本由被摊平的容器提供，补回来才能保住窄窗口下的省略收缩与配色 */
  min-width: 0;
  color: var(--dsw-alias-label-tertiary);
}
@media (width <= 480px) {
  .dsh-cost-label { display: none; }
}
/* 费用树展开入口：summary 沿用胶囊样式，面板绝对定位在输入框上方。 */
.dsh-cost-details {
  position: relative;
  display: inline-flex;
  min-width: 0;
}
.dsh-cost-details > summary {
  list-style: none;
  cursor: pointer;
}
.dsh-cost-details > summary::-webkit-details-marker { display: none; }
.dsh-cost-summary { display: inline-flex; }
.dsh-cost-summary::after,
.dsh-cost-section > summary::after {
  content: '';
  flex: 0 0 auto;
  width: 6px;
  height: 6px;
  margin-left: 4px;
  border-right: 1.5px solid currentColor;
  border-bottom: 1.5px solid currentColor;
  transform: rotate(45deg);
  transition: transform .15s ease;
}
.dsh-cost-details[open] > .dsh-cost-summary::after,
.dsh-cost-section[open] > summary::after { transform: rotate(-135deg); }
.dsh-cost-panel {
  position: absolute;
  left: 0;
  bottom: calc(100% + 6px);
  z-index: 1100;
  box-sizing: border-box;
  min-width: 240px;
  max-width: 420px;
  max-height: min(60vh, 440px);
  overflow: auto;
  padding: 10px 12px;
  border: 1px solid var(--dsw-alias-border-l1, transparent);
  border-radius: var(--dsw-radius-md, 8px);
  background: var(--dsw-alias-bg-layer-2, var(--dsw-specific-menu));
  color: var(--dsw-alias-label-primary, inherit);
  box-shadow: var(--dsw-elevation-prominent, 0 6px 24px rgba(0, 0, 0, .16));
  font-size: calc(var(--dsh-content-font-size-secondary, 13px) - 1px);
  line-height: 1.55;
  white-space: normal;
}
.dsh-cost-row {
  display: flex;
  gap: 8px;
  align-items: baseline;
  justify-content: space-between;
}
.dsh-cost-row + .dsh-cost-row { margin-top: 2px; }
.dsh-cost-row-label { color: var(--dsw-alias-label-secondary); }
.dsh-cost-row-value {
  font-variant-numeric: tabular-nums;
  text-align: right;
  white-space: nowrap;
}
.dsh-cost-detail-line {
  padding-left: 10px;
  color: var(--dsw-alias-label-tertiary);
  font-size: .95em;
}
.dsh-cost-warning { color: var(--dsw-alias-state-warn-primary, #b45309); }
.dsh-cost-section {
  margin-top: 6px;
  padding-top: 4px;
  border-top: 1px solid var(--dsw-alias-border-l1);
}
.dsh-cost-section > summary {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  list-style: none;
  cursor: pointer;
  padding: 4px 0;
  color: var(--dsw-alias-label-secondary);
  font-weight: 500;
}
.dsh-cost-section > summary::-webkit-details-marker { display: none; }
.dsh-cost-section > summary:focus-visible,
.dsh-cost-summary:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-alias-state-business-primary);
  outline-offset: 2px;
  border-radius: var(--dsw-radius-sm);
}
.dsh-cost-section > summary::after { margin-left: auto; margin-right: 2px; }
.dsh-cost-section-body { padding-top: 2px; }
` 

    /** 各币种的显示符号；未列出的币种退回三字母代码。 */
    const SYMBOLS = { CNY: '¥', RMB: '¥', USD: '$', EUR: '€', GBP: '£', JPY: '¥', HKD: 'HK$' }

    /** 取币种符号（未知币种带一个尾随空格，避免与数字粘连）。 */
    function symbolOf(currency) {
      const code = typeof currency === 'string' ? currency.toUpperCase() : 'CNY'
      return Object.prototype.hasOwnProperty.call(SYMBOLS, code) ? SYMBOLS[code] : `${code} `
    }

    /**
     * 去掉超出「金额最少两位小数」的尾零。
     *
     * 精度是按量级选的上限（`0.42` 用三位、`0.008` 用四位），直接用 `toFixed`
     * 会显示成 `0.420` / `0.0080`。金额习惯保留两位，所以只从第三位起裁尾零。
     *
     * @param text - `toFixed` 的结果。
     * @param minDecimals - 至少保留的小数位。
     */
    function trimZeros(text, minDecimals) {
      const dot = text.indexOf('.')
      if (dot === -1) return text
      let end = text.length
      while (end - dot - 1 > minDecimals && text[end - 1] === '0') end -= 1
      return text.slice(0, end)
    }

    /**
     * 微元 → 显示用金额（不含币种符号）。
     *
     * 精度随量级自适应：一次普通请求常在千分之几元，会话总额常在几元到几十元，
     * 用同一个精度不是看不见就是太啰嗦。千分位用半角逗号，与界面内置的
     * `number.groupSeparator` 一致。
     *
     * @param micros - 整数微元。
     * @returns 形如 `12.35`、`0.42`、`0.008`、`<0.0001` 的文本。
     */
    function formatAmount(micros) {
      const value = micros / 1e6
      if (!(value > 0)) return '0'
      const decimals = value >= 1 ? 2 : value >= 0.01 ? 3 : 4
      const fixed = value.toFixed(decimals)
      if (Number(fixed) === 0) return `<${(10 ** -decimals).toFixed(decimals)}`
      const [whole, fraction] = trimZeros(fixed, 2).split('.')
      const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
      return fraction === undefined ? grouped : `${grouped}.${fraction}`
    }

    /** 大数字加千分位（用于「未计价 token」的说明文字）。 */
    function formatCount(value) {
      return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
    }

    /**
     * 拼装 title 提示：金额口径 + 未计价说明 + 估算说明 + 币种/峰谷口径。
     *
     * 用原生 `title` 而不是内置的 Tooltip 组件，是为了不 require
     * `@deepseek-ai/dsh-client-ui-primitives`——那会把插件绑到另一个包的构建产物上。
     *
     * @param t - 本命名空间的翻译函数。
     * @param baseKey - `cost.sessionTitle` 或 `cost.turnTitle`。
     * @param amount - 已带币种符号的金额文本。
     * @param unpricedTokens - 该范围的未计价 token 数。
     * @param details - `{ estimate?, currency?, peakPricing?, officialPricing?, customPricing? }`。
     */
    function titleOf(t, baseKey, amount, unpricedTokens, details = {}) {
      const { estimate, currency, peakPricing, officialPricing, customPricing } = details
      let text = t(baseKey, { amount })
      if (unpricedTokens > 0) text += `\n${t('cost.unpriced', { tokens: formatCount(unpricedTokens) })}`
      if (estimate !== undefined && estimate.count > 0) {
        text += `\n${t('cost.estimated', {
          count: formatCount(estimate.count),
          amount: `${symbolOf(estimate.currency ?? currency)}${formatAmount(estimate.micros)}`,
        })}`
      }
      if (typeof currency === 'string' && currency.toUpperCase() !== 'CNY') {
        text += `\n${t('cost.currencyNote')}`
      }
      if (peakPricing === false) {
        text += `\n${t('cost.flat')}`
      } else if (customPricing === true || officialPricing === false) {
        text += `\n${t('cost.peakCustom')}`
      } else {
        text += `\n${t('cost.peak')}`
      }
      return text
    }

    /**
     * 币种符号 + 文案，两个入口共用的「钱」的可视单位。
     *
     * 币种符号充当图标位（内置胶囊这里是 14px 的 SVG），因此**文案里的金额不带
     * 符号**，否则会显示两次。
     *
     * @param currency - ISO 币种代码。
     * @param label - 已经不含币种符号的正文。
     */
    function amountGlyph(currency, label) {
      return [
        h('span', { className: 'dsh-cost-sym', key: 'sym', 'aria-hidden': true }, symbolOf(currency)),
        h('span', { className: 'dsh-cost-label', key: 'label' }, label),
      ]
    }

    /** 金额数字（不含符号）加未计价「+」标记。 */
    function formatDigits(micros, unpricedTokens) {
      return `${formatAmount(micros)}${unpricedTokens > 0 ? '+' : ''}`
    }

    /** 带币种符号的金额，可附加「含估算」标记。 */
    function costText(currency, micros, unpricedTokens, t, estimated) {
      return `${symbolOf(currency)}${formatDigits(micros, unpricedTokens)}${estimated === true ? t('cost.includesEstimate') : ''}`
    }

    /** purpose / source 的本地化标签；未知键原样显示。 */
    function purposeLabel(t, key) {
      if (typeof key !== 'string' || key === '') return t('cost.purpose.auxiliary')
      const dictKey = `cost.purpose.${key}`
      const label = t(dictKey)
      return label === dictKey || label === 'undefined' || label === '' ? key : label
    }

    /** 把 byPurpose / bySource 明细拼成一行。 */
    function breakdownText(currency, map, t) {
      if (map === null || typeof map !== 'object') return ''
      return Object.entries(map)
        .map(([key, item]) => `${purposeLabel(t, key)} ${symbolOf(currency)}${formatDigits(item?.micros ?? 0, item?.unpricedTokens ?? 0)}×${item?.calls ?? 0}`)
        .join(' · ')
    }

    /** 校验 Host 汇总 JSON 的最外层形状。 */
    function normalizeSummaryPayload(body) {
      if (body === null || typeof body !== 'object') return undefined
      for (const field of ['root', 'subagents', 'background', 'totals']) {
        if (body[field] === null || typeof body[field] !== 'object') return undefined
      }
      return body
    }

    /**
     * 从 Host 端点读取费用树；每 15 秒、窗口重新聚焦以及当前会话主金额变化时刷新。
     * 测试替身没有 React hook 时直接返回空结果，让组件走旧投影回退路径。
     */
    function useCostSummary(sessionId, refreshKey) {
      const useState = React.useState
      const useEffect = React.useEffect
      if (typeof useState !== 'function' || typeof useEffect !== 'function') {
        return { summary: undefined, error: undefined }
      }
      const [state, setState] = useState({ summary: undefined, error: undefined })
      useEffect(() => {
        if (typeof sessionId !== 'string' || sessionId === '' || typeof fetch !== 'function') return undefined
        let cancelled = false
        let loading = false
        const controller = typeof AbortController === 'function' ? new AbortController() : undefined
        async function load() {
          if (loading) return
          loading = true
          try {
            const url = `${SUMMARY_ENDPOINT}?sessionId=${encodeURIComponent(sessionId)}`
            const init = { headers: { accept: 'application/json' } }
            if (controller !== undefined) init.signal = controller.signal
            const response = await fetch(url, init)
            if (response?.ok === false) throw new Error(`HTTP ${response.status ?? ''}`)
            if (typeof response?.json !== 'function') throw new Error('invalid response')
            const body = await response.json()
            const summary = normalizeSummaryPayload(body)
            if (summary === undefined) throw new Error('invalid summary payload')
            if (!cancelled) setState({ summary, error: undefined })
          } catch (error) {
            if (cancelled) return
            const reason = error instanceof Error && error.message !== '' ? error.message : String(error)
            setState((previous) => ({ summary: previous?.summary, error: reason }))
          } finally {
            loading = false
          }
        }
        void load()
        const timer = typeof setInterval === 'function' ? setInterval(() => { void load() }, SUMMARY_POLL_MS) : undefined
        const refreshOnFocus = () => {
          if (typeof document === 'undefined' || document.visibilityState === 'visible') void load()
        }
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
          window.addEventListener('focus', refreshOnFocus)
        }
        if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
          document.addEventListener('visibilitychange', refreshOnFocus)
        }
        return () => {
          cancelled = true
          if (timer !== undefined && typeof clearInterval === 'function') clearInterval(timer)
          if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
            window.removeEventListener('focus', refreshOnFocus)
          }
          if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
            document.removeEventListener('visibilitychange', refreshOnFocus)
          }
          if (controller?.abort !== undefined) controller.abort()
        }
      }, [sessionId, refreshKey])
      return state
    }

    /** 短 id，子代理没有名称时的显示回退。 */
    function shortId(id) {
      const text = typeof id === 'string' ? id : String(id ?? '?')
      return text.length > 12 ? `${text.slice(0, 8)}…${text.slice(-3)}` : text
    }

    /**
     * 渲染可展开的费用树：本会话 / 子代理（数量）/ 附加 / 后台 / 合计 /
     * 未计价模型。全部是只读展示，展开由原生 `<details>` 完成。
     */
    function renderSummaryPill(summary, t, error) {
      const currency = typeof summary.currency === 'string' ? summary.currency : 'CNY'
      const root = summary.root ?? {}
      const rootExtras = root.extras ?? {}
      const subagents = summary.subagents ?? {}
      const background = summary.background ?? {}
      const totals = summary.totals ?? {}
      const items = Array.isArray(subagents.items) ? subagents.items : []
      const diagnostics = Array.isArray(subagents.diagnostics) ? subagents.diagnostics : []
      const rootTotalMicros = root.totalMicros ?? 0
      const rootTotalUnpriced = root.totalUnpricedTokens ?? 0
      const subCount = subagents.count ?? items.length
      const subTotalMicros = subagents.totalMicros ?? 0
      const subTotalUnpriced = subagents.totalUnpricedTokens ?? 0
      const backgroundMicros = background.micros ?? 0
      const backgroundUnpriced = background.unpricedTokens ?? 0
      const totalMicros = totals.totalMicros ?? (rootTotalMicros + subTotalMicros + backgroundMicros)
      const totalUnpriced = totals.totalUnpricedTokens ?? (rootTotalUnpriced + subTotalUnpriced + backgroundUnpriced)
      const estimatedRequests = totals.estimatedRequests ?? 0
      const estimatedMicros = totals.estimatedMicros ?? 0
      const totalDigits = formatDigits(totalMicros, totalUnpriced)
      // 输入框下方只显示紧凑金额；子代理数量/附加/估算说明都放进展开面板。
      const label = totalDigits
      const pricingCopy = summary.peakPricing === false
        ? 'cost.flat'
        : (summary.customPricing === true || summary.officialPricing === false ? 'cost.peakCustom' : 'cost.peak')
      const titleLines = [
        t('cost.summaryTotal', { amount: `${symbolOf(currency)}${totalDigits}` }),
        t('cost.summarySession', { amount: costText(currency, rootTotalMicros, rootTotalUnpriced, t, false) }),
        t('cost.summarySubagents', {
          count: subCount,
          amount: costText(currency, subTotalMicros, subTotalUnpriced, t, false),
        }),
        t('cost.summaryBackground', {
          amount: costText(currency, backgroundMicros, backgroundUnpriced, t, false),
        }),
      ]
      if (totals.incomplete === true) titleLines.push(t('cost.summaryIncomplete'))
      if (estimatedRequests > 0) {
        titleLines.push(t('cost.summaryEstimateNote', {
          count: estimatedRequests,
          amount: `${symbolOf(currency)}${formatAmount(estimatedMicros)}`,
        }))
      }
      if (typeof error === 'string' && error !== '') titleLines.push(t('cost.summaryUnavailable', { reason: error }))
      titleLines.push(t(pricingCopy))
      const title = titleLines.join('\n')

      const core = []
      const warnings = []
      const subDetails = []
      const extraDetails = []
      const pricingDetails = []
      let keyIndex = 0
      const pushRow = (labelText, valueText, target = core) => {
        target.push(h('div', { className: 'dsh-cost-row', key: `row-${keyIndex++}` },
          h('span', { className: 'dsh-cost-row-label' }, labelText),
          h('span', { className: 'dsh-cost-row-value' }, valueText)))
      }
      const pushLine = (text, warning, target = extraDetails) => {
        if (typeof text !== 'string' || text === '') return
        target.push(h('div', {
          className: `dsh-cost-detail-line${warning === true ? ' dsh-cost-warning' : ''}`,
          key: `line-${keyIndex++}`,
        }, text))
      }
      const pushChildRow = (labelText, valueText, depth, target = subDetails) => {
        const indent = 10 + Math.min(4, Math.max(0, (Number(depth) || 1) - 1)) * 10
        target.push(h('div', {
          className: 'dsh-cost-row dsh-cost-detail-line',
          key: `child-${keyIndex++}`,
          style: { paddingLeft: `${indent}px` },
        },
        h('span', { className: 'dsh-cost-row-label' }, labelText),
        h('span', { className: 'dsh-cost-row-value' }, valueText)))
      }

      // 本会话（主日志 + 附加）
      pushRow(
        t('cost.summarySession', { amount: '' }).trim(),
        costText(currency, rootTotalMicros, rootTotalUnpriced, t, (root.estimatedRequests ?? 0) > 0),
      )
      if ((rootExtras.calls ?? 0) > 0 || (root.estimatedRequests ?? 0) > 0) {
        const parts = [
          t('cost.summaryMain', {
            amount: costText(currency, root.mainMicros ?? 0, root.unpricedTokens ?? 0, t, false),
          }),
          t('cost.summaryExtras', {
            amount: costText(currency, rootExtras.micros ?? 0, rootExtras.unpricedTokens ?? 0, t, false),
          }),
        ]
        const purposeItems = breakdownText(currency, rootExtras.byPurpose, t)
        if (purposeItems !== '') parts.push(t('cost.summaryByPurpose', { items: purposeItems }))
        if ((root.estimatedRequests ?? 0) > 0) {
          parts.push(t('cost.summaryEstimateNote', {
            count: root.estimatedRequests,
            amount: `${symbolOf(currency)}${formatAmount(root.estimatedMicros ?? 0)}`,
          }))
        }
        pushLine(parts.join(' · '), false, extraDetails)
      }
      if (root.available === false) {
        pushLine(t('cost.summaryUnavailable', {
          reason: typeof root.error === 'string' && root.error !== '' ? root.error : 'session projection unavailable',
        }), true, warnings)
      }

      // 子代理（数量与逐个会话）
      pushRow(
        t('cost.summarySubagents', { count: subCount, amount: '' }).trim(),
        costText(currency, subTotalMicros, subTotalUnpriced, t, false),
      )
      if (subagents.degraded === true) {
        const reason = typeof subagents.error === 'string' && subagents.error !== ''
          ? subagents.error
          : t('cost.summaryDiagnostics', { count: diagnostics.length })
        pushLine(t('cost.summaryDegraded', { reason }), true, warnings)
      }
      if (diagnostics.length > 0 && subagents.degraded !== true) {
        pushLine(t('cost.summaryDiagnostics', { count: diagnostics.length }), true, warnings)
      }
      for (const item of items) {
        const itemLabel = item.path || item.name || item.label || shortId(item.id)
        const extraParts = []
        if ((item.extras?.calls ?? 0) > 0) {
          extraParts.push(t('cost.summaryMain', {
            amount: costText(currency, item.mainMicros ?? 0, item.unpricedTokens ?? 0, t, false),
          }))
          extraParts.push(t('cost.summaryExtras', {
            amount: costText(currency, item.extras.micros ?? 0, item.extras.unpricedTokens ?? 0, t, false),
          }))
          const purposeItems = breakdownText(currency, item.extras.byPurpose, t)
          if (purposeItems !== '') extraParts.push(t('cost.summaryByPurpose', { items: purposeItems }))
        }
        if ((item.estimatedRequests ?? 0) > 0) {
          extraParts.push(t('cost.summaryEstimateNote', {
            count: item.estimatedRequests,
            amount: `${symbolOf(currency)}${formatAmount(item.estimatedMicros ?? 0)}`,
          }))
        }
        const valueText = `${costText(
          currency,
          item.totalMicros ?? 0,
          item.totalUnpricedTokens ?? 0,
          t,
          (item.estimatedRequests ?? 0) > 0,
        )}${item.available === false ? ` ${t('cost.summarySubagentUnavailable')}` : ''}`
        pushChildRow(itemLabel, valueText, item.depth)
        if (extraParts.length > 0) pushLine(extraParts.join(' · '), false, subDetails)
      }

      // 后台 / 未归因
      pushRow(
        t('cost.summaryBackground', { amount: '' }).trim(),
        costText(currency, backgroundMicros, backgroundUnpriced, t, false),
      )
      if ((background.calls ?? 0) > 0) {
        const sourceItems = breakdownText(currency, background.bySource, t)
        if (sourceItems !== '') pushLine(t('cost.summaryBySource', { items: sourceItems }), false, extraDetails)
      }

      // 合计
      pushRow(
        t('cost.summaryTotal', { amount: '' }).trim(),
        costText(currency, totalMicros, totalUnpriced, t, false),
      )
      if (estimatedRequests > 0) {
        pushLine(t('cost.summaryEstimateNote', {
          count: estimatedRequests,
          amount: `${symbolOf(currency)}${formatAmount(estimatedMicros)}`,
        }), false, extraDetails)
      }
      const models = Array.isArray(totals.unpricedModels) ? totals.unpricedModels : []
      if (models.length > 0) {
        const shown = models.slice(0, 8)
          .map((entry) => `${entry.model} ${formatCount(entry.tokens)} tok`)
          .join(' · ')
        let text = t('cost.summaryUnpricedModels', { models: shown })
        if (models.length > 8) text += ` · ${t('cost.summaryUnpricedMore', { count: models.length - 8 })}`
        pushLine(text, true, pricingDetails)
      }
      if (totals.incomplete === true) pushLine(t('cost.summaryIncomplete'), true, warnings)
      if (typeof error === 'string' && error !== '') {
        pushLine(t('cost.summaryUnavailable', { reason: error }), true, warnings)
      }

      const section = (name, titleText, children) => children.length === 0
        ? null
        : h('details', {
          className: 'dsh-cost-section',
          'data-cost-group': name,
          key: `section-${name}`,
        },
        h('summary', null, titleText),
        h('div', { className: 'dsh-cost-section-body' }, children))
      const panel = [
        ...warnings,
        ...core,
        section('subagents', t('cost.summarySubagentDetails', { count: subCount }), subDetails),
        section('extra', t('cost.summaryExtraDetails'), extraDetails),
        section('pricing', t('cost.summaryPricingDetails'), pricingDetails),
      ].filter((node) => node !== null)

      return h('details', {
        className: 'dsh-cost-details',
        'data-session-cost': true,
        title,
      },
      h('summary', {
        className: 'dsh-cost-pill dsh-cost-summary',
        'aria-label': t('cost.summaryTotal', { amount: `${symbolOf(currency)}${totalDigits}` }),
      }, amountGlyph(currency, label)),
      h('div', { className: 'dsh-cost-panel' }, panel))
    }

    /** 只取输入框胶囊需要的展示字段。 */
    function selectSessionCost(view) {
      if (view === undefined || view === null) return null
      if (view.micros === 0 && view.unpricedTokens === 0) return null
      return {
        micros: view.micros,
        unpricedTokens: view.unpricedTokens,
        estimatedMicros: view.estimatedMicros ?? 0,
        estimatedRequests: view.estimatedRequests ?? 0,
        currency: view.currency,
        peakPricing: view.peakPricing !== false,
        officialPricing: view.officialPricing !== false,
        customPricing: view.customPricing === true,
      }
    }

    /** 字段级比较：只有真正展示的字段变了才重绘。 */
    function sameSessionCost(left, right) {
      if (left === right) return true
      if (left === null || right === null) return false
      return left.micros === right.micros
        && left.unpricedTokens === right.unpricedTokens
        && left.estimatedMicros === right.estimatedMicros
        && left.estimatedRequests === right.estimatedRequests
        && left.currency === right.currency
        && left.peakPricing === right.peakPricing
        && left.officialPricing === right.officialPricing
        && left.customPricing === right.customPricing
    }

    /** 只取某条回复对应轮次的展示字段。 */
    function selectTurnCost(view, messageId) {
      if (view === undefined || view === null) return null
      const messages = view.messages
      const turn = messages === undefined || messages === null ? undefined : messages[messageId]
      if (turn === undefined) return null
      const turns = view.turns
      const entry = turns === undefined || turns === null ? undefined : turns[String(turn)]
      if (entry === undefined || (entry.micros === 0 && entry.unpricedTokens === 0)) return null
      return {
        turn,
        micros: entry.micros,
        unpricedTokens: entry.unpricedTokens,
        estimatedMicros: entry.estimatedMicros ?? 0,
        estimatedRequests: entry.estimatedRequests ?? 0,
        currency: view.currency,
        peakPricing: view.peakPricing !== false,
        officialPricing: view.officialPricing !== false,
        customPricing: view.customPricing === true,
      }
    }

    /** 字段级比较：别的轮次金额变化不会让这枚 pill 重绘。 */
    function sameTurnCost(left, right) {
      if (left === right) return true
      if (left === null || right === null) return false
      return left.turn === right.turn
        && left.micros === right.micros
        && left.unpricedTokens === right.unpricedTokens
        && left.estimatedMicros === right.estimatedMicros
        && left.estimatedRequests === right.estimatedRequests
        && left.currency === right.currency
        && left.peakPricing === right.peakPricing
        && left.officialPricing === right.officialPricing
        && left.customPricing === right.customPricing
    }

    /**
     * 输入框下方的「本会话累计花费」胶囊。
     *
     * `useProjection` 是会话作用域 slot 自带的标准 hook（由
     * `dsh-client-ui-session` 的绑定提供），投影键不存在或本会话还没有任何
     * 计费请求时返回 undefined。
     *
     * @param props - slot 注入的 { useProjection, t }。
     */
    function SessionCostPill({ useProjection, t, sessionId, summary: summaryOverride }) {
      const info = useProjection(PROJECTION_KEY, selectSessionCost, sameSessionCost)
      const refreshKey = info === undefined || info === null
        ? 'none'
        : `${info.micros}:${info.unpricedTokens}:${info.estimatedMicros}:${info.estimatedRequests}`
      const fetchSessionId = summaryOverride === undefined ? sessionId : undefined
      const remote = useCostSummary(fetchSessionId, refreshKey)
      const summary = summaryOverride === undefined ? remote.summary : summaryOverride
      const summaryError = summaryOverride === undefined ? remote.error : undefined
      if (summary !== undefined && summary !== null && typeof summary === 'object') {
        const totals = summary.totals ?? {}
        const root = summary.root ?? {}
        const subagents = summary.subagents ?? {}
        const background = summary.background ?? {}
        const totalMicros = totals.totalMicros ?? 0
        const totalUnpriced = totals.totalUnpricedTokens ?? 0
        const subCount = subagents.count ?? 0
        const hasExtras = (root.extras?.calls ?? 0) > 0 || (background.calls ?? 0) > 0
        const estimated = (totals.estimatedRequests ?? 0) > 0
        if (totalMicros === 0 && totalUnpriced === 0 && subCount === 0 && !hasExtras && !estimated
          && totals.incomplete !== true && summaryError === undefined) {
          return null
        }
        return renderSummaryPill(summary, t, summaryError)
      }
      if (info === undefined || info === null) return null
      const {
        micros,
        unpricedTokens,
        estimatedMicros,
        estimatedRequests,
        currency,
        peakPricing,
        officialPricing,
        customPricing,
      } = info
      if (micros === 0 && unpricedTokens === 0) return null
      const digits = `${formatAmount(micros)}${unpricedTokens > 0 ? '+' : ''}`
      const estimate = estimatedRequests > 0
        ? { count: estimatedRequests, micros: estimatedMicros, currency }
        : undefined
      let title = titleOf(t, 'cost.sessionTitle', `${symbolOf(currency)}${digits}`, unpricedTokens, {
        estimate,
        currency,
        peakPricing,
        officialPricing,
        customPricing,
      })
      if (typeof summaryError === 'string' && summaryError !== '') {
        title += `\n${t('cost.summaryUnavailable', { reason: summaryError })}`
      }
      return h(
        'span',
        {
          className: 'dsh-cost-pill',
          'data-session-cost': true,
          title,
        },
        amountGlyph(
          currency,
          `${t('cost.session', { amount: digits })}${estimatedRequests > 0 ? t('cost.includesEstimate') : ''}`,
        ),
      )
    }

    /**
     * 每条回复动作行里的「本轮花费」。
     *
     * owner prop 只有 `messageId`，所以先用投影的 `messages` 索引换算出轮次号，
     * 再读该轮的金额。映射还没同步到（例如历史窗口刚载入）时整块不渲染，宁可
     * 晚一点出现，也不显示一个错的数。
     *
     * @param props - slot 注入的 { messageId, useProjection, t }。
     */
    function TurnCostPill({ messageId, useProjection, t }) {
      const info = useProjection(
        PROJECTION_KEY,
        (view) => selectTurnCost(view, messageId),
        sameTurnCost,
      )
      if (info === undefined || info === null) return null
      const {
        turn,
        micros,
        unpricedTokens,
        estimatedMicros,
        estimatedRequests,
        currency,
        peakPricing,
        officialPricing,
        customPricing,
      } = info
      const digits = `${formatAmount(micros)}${unpricedTokens > 0 ? '+' : ''}`
      const estimate = estimatedRequests > 0
        ? { count: estimatedRequests, micros: estimatedMicros, currency }
        : undefined
      return h(
        'span',
        {
          className: 'dsh-cost-action',
          'data-turn-cost': turn,
          title: titleOf(t, 'cost.turnTitle', `${symbolOf(currency)}${digits}`, unpricedTokens, {
            estimate,
            currency,
            peakPricing,
            officialPricing,
            customPricing,
          }),
        },
        amountGlyph(
          currency,
          `${t('cost.turn', { amount: digits })}${estimatedRequests > 0 ? t('cost.includesEstimate') : ''}`,
        ),
      )
    }

    /** 需要的服务：slot 注册表与字典注册表。 */
    const inject = ['slots', 'locale']

    /**
     * 客户端插件主体：注入样式（卸载时清理）、注册字典与两个 slot 入口。
     *
     * @param ctx - 客户端根上下文。
     */
    function apply(ctx) {
      ctx.effect(() => {
        if (typeof document === 'undefined') return undefined
        if (document.getElementById(STYLE_ID) !== null) return undefined
        const node = document.createElement('style')
        node.id = STYLE_ID
        node.textContent = style
        document.head.append(node)
        return () => {
          if (typeof node.remove === 'function') node.remove()
          else if (node.parentNode && typeof node.parentNode.removeChild === 'function') node.parentNode.removeChild(node)
          else if (typeof document.head.removeChild === 'function') document.head.removeChild(node)
        }
      }, 'session-cost: style')
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'session-cost: dictionaries')
      // order 10：内置的 stats 胶囊是 0，本入口排在它右侧，与「token 用量 · 缓存命中」相邻。
      ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
        name: 'conversation.composer.dock',
        id: 'session-cost',
        order: 10,
        locale: NS,
      }, SessionCostPill))
      // order 5：内置反馈入口是 10，本入口在它左边，紧挨「用量 N tok」所在的动作行。
      ctx.slots.inject('conversation.chat.assistant-actions', () => ctx.slots.register({
        name: 'conversation.chat.assistant-actions',
        id: 'session-cost',
        order: 5,
        locale: NS,
      }, TurnCostPill))
    }

    exports.apply = apply
    exports.inject = inject
    return module.exports
  },
})
