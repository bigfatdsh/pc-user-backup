/**
 * dsh-session-cost 浏览器半边的测试。
 *
 * `client.js` 是手写的 `window.__ModuleLoader__.load({...})` bundle，没有构建步骤
 * 替它把关，所以这里用一个最小的 React / ModuleLoader / document 桩把它真的加载
 * 一遍，再直接调用注册进去的组件函数，对渲染出的元素树做断言。
 *
 * 两个组件都不使用 React 状态（只读投影），因此可以当普通函数调用——这也是这层
 * 测试能成立的前提。
 *
 * 运行：node --test client.test.js
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))

/** 最小的 createElement：把元素树变成普通对象，便于断言。 */
function createElement(type, props, ...children) {
  return { type, props: props ?? {}, children }
}

/** 把元素树里所有字符串叶子按顺序收集起来。 */
function textOf(node) {
  if (typeof node === 'string') return node
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (node === null || typeof node !== 'object') return ''
  return textOf(node.children)
}

/** 按 className 在元素树里找第一个匹配节点。 */
function findByClass(node, className) {
  if (node === null || typeof node !== 'object') return undefined
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findByClass(child, className)
      if (found !== undefined) return found
    }
    return undefined
  }
  if (typeof node.props?.className === 'string' && node.props.className.split(' ').includes(className)) return node
  return findByClass(node.children, className)
}

/** 收集 className 匹配的全部节点（含嵌套）。 */
function collectByClass(node, className, found = []) {
  if (node === null || typeof node !== 'object') return found
  if (Array.isArray(node)) {
    for (const child of node) collectByClass(child, className, found)
    return found
  }
  if (typeof node.props?.className === 'string' && node.props.className.split(' ').includes(className)) found.push(node)
  collectByClass(node.children, className, found)
  return found
}

/**
 * 在受控的全局环境里加载 client.js。
 *
 * 桩的形状对齐真实的 slot 服务：`ctx.slots.inject(key, callback)` 调用
 * `callback()`，而 callback 闭包捕获 `ctx` 并调用 `ctx.slots.register(options, Component)`。
 *
 * @returns `{ exports, dictionaries, registrations, styleNodes, disposers }`。
 */
function loadClient(options = {}) {
  const react = options.react ?? { createElement }
  const dictionaries = []
  const registrations = []
  const styleNodes = []
  const disposers = []
  const document = {
    head: {
      append(node) {
        node.parentNode = this
        styleNodes.push(node)
      },
      removeChild(node) {
        const index = styleNodes.indexOf(node)
        if (index >= 0) styleNodes.splice(index, 1)
        node.parentNode = null
      },
    },
    getElementById: (id) => styleNodes.find((node) => node.id === id) ?? null,
    createElement: () => ({
      id: '',
      textContent: '',
      parentNode: null,
      remove() {
        if (this.parentNode !== null) this.parentNode.removeChild(this)
      },
    }),
  }
  const ctx = {
    effect: (callback, label) => {
      const dispose = callback()
      disposers.push({ label, dispose })
      return typeof dispose === 'function' ? dispose : () => {}
    },
    locale: {
      register: (ns, dicts) => {
        dictionaries.push({ ns, dicts })
        return () => {}
      },
    },
    slots: {
      register: (options, component) => {
        registrations.push({ options, component })
        return () => {}
      },
      inject: (key, callback) => {
        callback()
        return () => {}
      },
    },
  }
  const pending = []
  const window = { __ModuleLoader__: { load: (registration) => pending.push(registration) } }
  const require = (specifier) => {
    if (specifier === 'react') return react
    throw new Error(`client.js 不应 require ${specifier}`)
  }
  // bundle 只依赖 window / document / require，因此可以在受控环境里直接求值。
  new Function('window', 'document', 'require', readFileSync(join(here, 'client.js'), 'utf8'))(window, document, require)
  assert.equal(pending.length, 1, 'client.js 应当恰好注册一个模块')
  assert.equal(pending[0].id, 'dsh-session-cost')
  const exports = pending[0].factory(require)
  exports.apply(ctx)
  return { exports, dictionaries, registrations, styleNodes, disposers }
}

const { exports: client, dictionaries, registrations, styleNodes } = loadClient()

/** 极简 React hook 运行时：只覆盖 useState/useEffect，用于测试 Host 端点拉取。 */
function createHookReact() {
  const hooks = []
  let cursor = 0
  const react = {
    createElement,
    useState(initial) {
      const index = cursor++
      if (!(index in hooks)) hooks[index] = typeof initial === 'function' ? initial() : initial
      return [hooks[index], (next) => {
        hooks[index] = typeof next === 'function' ? next(hooks[index]) : next
      }]
    },
    useEffect(effect, deps) {
      const index = cursor++
      const previous = hooks[index]
      const changed = previous === undefined
        || deps === undefined
        || deps.some((value, i) => !Object.is(value, previous.deps?.[i]))
      if (changed) {
        if (typeof previous?.cleanup === 'function') previous.cleanup()
        const cleanup = effect()
        hooks[index] = { deps, cleanup }
      }
    },
  }
  return {
    react,
    render(component, props) {
      cursor = 0
      return component(props)
    },
    cleanup() {
      for (const hook of hooks) {
        if (typeof hook?.cleanup === 'function') hook.cleanup()
      }
    },
  }
}

/** 取某个 slot 的注册项。 */
function entryOf(name) {
  const entry = registrations.find((item) => item.options.name === name)
  assert.ok(entry !== undefined, `应当注册 ${name}`)
  return entry
}

/** 逐字复刻界面插值的 t 桩。 */
function translator(dict) {
  return (key, params) => String(dict[key]).replace(/\{(\w+)\}/g, (_, name) => String(params?.[name] ?? `{${name}}`))
}

const zh = dictionaries[0].dicts.zh
const en = dictionaries[0].dicts.en
const t = translator(zh)

/** 只回固定投影值的 useProjection 桩。 */
function projectionHook(view) {
  return (key, selector) => {
    assert.equal(key, 'sessionCost')
    if (typeof selector === 'function') return selector(view)
    return view
  }
}

/** 造一个投影值。 */
function viewOf({
  micros = 0,
  unpricedTokens = 0,
  currency = 'CNY',
  peakPricing = true,
  officialPricing = true,
  customPricing = false,
  estimatedMicros = 0,
  estimatedRequests = 0,
  turns = {},
  messages = {},
} = {}) {
  return {
    micros,
    unpricedTokens,
    currency,
    peakPricing,
    officialPricing,
    customPricing,
    estimatedMicros,
    estimatedRequests,
    turns,
    messages,
  }
}

/** 合成 Host 费用树响应（与 buildCostSummary 的形状一致）。 */
function summaryFixture() {
  return {
    schemaVersion: 1,
    generatedAt: 123,
    sessionId: 'session-root',
    currency: 'CNY',
    peakPricing: false,
    officialPricing: true,
    customPricing: false,
    root: {
      id: 'session-root',
      title: '根会话',
      available: true,
      mainMicros: 1_700_000,
      unpricedTokens: 0,
      estimatedMicros: 0,
      estimatedRequests: 0,
      unpricedByModel: {},
      extras: {
        micros: 200_000,
        unpricedTokens: 0,
        calls: 1,
        byPurpose: { 'session-title': { micros: 200_000, unpricedTokens: 0, calls: 1 } },
        unpricedModels: {},
      },
      totalMicros: 1_900_000,
      totalUnpricedTokens: 0,
    },
    subagents: {
      count: 2,
      totalMicros: 1_100_000,
      totalUnpricedTokens: 300_000,
      degraded: false,
      error: null,
      diagnostics: [],
      items: [
        {
          id: 'session-child-1',
          parentId: 'session-root',
          depth: 1,
          path: 'reviewer',
          label: 'code-review',
          name: 'reviewer',
          mode: 'one-shot',
          activity: 'inactive',
          available: true,
          title: '子代理一',
          mainMicros: 1_000_000,
          unpricedTokens: 0,
          estimatedMicros: 0,
          estimatedRequests: 0,
          unpricedByModel: {},
          extras: {
            micros: 100_000,
            unpricedTokens: 0,
            calls: 1,
            byPurpose: { 'auto-review': { micros: 100_000, unpricedTokens: 0, calls: 1 } },
            unpricedModels: {},
          },
          totalMicros: 1_100_000,
          totalUnpricedTokens: 0,
        },
        {
          id: 'session-child-2',
          parentId: 'session-root',
          depth: 1,
          path: 'helper',
          label: 'helper',
          name: 'helper',
          mode: 'continuable',
          activity: 'running',
          available: true,
          title: '子代理二',
          mainMicros: 0,
          unpricedTokens: 300_000,
          estimatedMicros: 0,
          estimatedRequests: 0,
          unpricedByModel: { 'qwen3.8-flash': 300_000 },
          extras: { micros: 0, unpricedTokens: 0, calls: 0, byPurpose: {}, unpricedModels: {} },
          totalMicros: 0,
          totalUnpricedTokens: 300_000,
        },
      ],
    },
    background: {
      micros: 100_000,
      unpricedTokens: 400_000,
      calls: 2,
      bySource: {
        'plugin:dsh-memory-lite': { micros: 100_000, unpricedTokens: 400_000, calls: 2 },
      },
      unpricedModels: { 'qwen3.8-flash': 400_000 },
    },
    totals: {
      sessionMicros: 1_900_000,
      sessionUnpricedTokens: 0,
      subagentMicros: 1_100_000,
      subagentUnpricedTokens: 300_000,
      backgroundMicros: 100_000,
      backgroundUnpricedTokens: 400_000,
      totalMicros: 3_100_000,
      totalUnpricedTokens: 700_000,
      estimatedMicros: 0,
      estimatedRequests: 0,
      unpricedModels: [{ model: 'qwen3.8-flash', tokens: 700_000 }],
      incomplete: false,
    },
  }
}

const SessionPill = entryOf('conversation.composer.dock').component
const TurnPill = entryOf('conversation.chat.assistant-actions').component

describe('client bundle', () => {
  test('导出 apply / inject，并声明依赖 slots 与 locale', () => {
    assert.equal(typeof client.apply, 'function')
    assert.deepEqual(client.inject, ['slots', 'locale'])
  })

  test('注册中英文字典，且两份键集合一致', () => {
    assert.equal(dictionaries.length, 1)
    assert.equal(dictionaries[0].ns, 'session-cost')
    assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort())
  })

  test('注入样式表', () => {
    assert.equal(styleNodes.length, 1)
    assert.match(styleNodes[0].textContent, /\.dsh-cost-pill/)
    assert.match(styleNodes[0].textContent, /\.dsh-cost-action/)
    assert.match(styleNodes[0].textContent, /--dsw-alias-bg-layer-2/)
    assert.doesNotMatch(styleNodes[0].textContent, /--dsw-alias-bg-overlay/)
    assert.match(styleNodes[0].textContent, /--dsw-alias-border-l1/)
    assert.doesNotMatch(styleNodes[0].textContent, /--dsw-alias-bg-elevated|--dsw-alias-bg-primary|--dsw-alias-label-warning/)
  })

  test('卸载时清理注入的 style 节点', () => {
    const instance = loadClient()
    assert.equal(instance.styleNodes.length, 1)
    const styleEffect = instance.disposers.find((entry) => entry.label === 'session-cost: style')
    assert.ok(styleEffect !== undefined)
    assert.equal(typeof styleEffect.dispose, 'function')
    styleEffect.dispose()
    assert.equal(instance.styleNodes.length, 0)
  })

  test('两个 slot 注册项齐备，且带 locale 与 order', () => {
    assert.equal(registrations.length, 2)
    for (const { options } of registrations) {
      assert.equal(options.locale, 'session-cost')
      assert.equal(options.id, 'session-cost')
      assert.equal(typeof options.order, 'number')
    }
    // 内置 stats 胶囊 order 为 0，本入口排在它右边。
    assert.ok(entryOf('conversation.composer.dock').options.order > 0)
  })
})

describe('样式（两个曾经踩过的坑）', () => {
  const css = styleNodes[0].textContent

  /** 取出一个选择器的声明块。 */
  function blockOf(selector) {
    const index = css.indexOf(`${selector} {`)
    assert.ok(index >= 0, `样式里应当有 ${selector}`)
    const end = css.indexOf('}', index)
    return css.slice(index + selector.length + 2, end)
  }

  test('输入框胶囊自己声明字号与行高，不靠继承', () => {
    // dock 那一行不设 font-size，继承下来是正文的 14px，而内置胶囊
    // （StatsPills 根节点）把字号降到了 secondary - 1px。少了这两条，本插件
    // 就会明显比旁边大一号。
    const block = blockOf('.dsh-cost-pill')
    assert.match(block, /font-size:\s*calc\(var\(--dsh-content-font-size-secondary,\s*13px\)\s*-\s*1px\)/)
    assert.match(block, /line-height:\s*calc\(20px\s*\+\s*var\(--dsh-content-font-delta-secondary,\s*0px\)\)/)
    assert.doesNotMatch(block, /font:\s*inherit/, 'font 简写会盖掉上面写死的字号')
  })

  test('胶囊与内置 StatsPills 的字号公式逐字相同', () => {
    // 内置值：.OpZ85W_root{font-size:calc(var(--dsh-content-font-size-secondary,13px) - 1px)}
    assert.match(css, /font-size:\s*calc\(var\(--dsh-content-font-size-secondary, ?13px\) - 1px\)/)
  })

  test('本轮花费用 flex order 挪到动作行右端', () => {
    // 插槽只给了 extraActions 这个位置，DOM 顺序上排在「用量」前面；
    // order 是唯一能把它推到右侧的杠杆。
    assert.match(blockOf('.dsh-cost-action'), /order:\s*8/)
  })

  test('再把花费插进「用量」与时间之间，且带降级', () => {
    assert.match(css, /\[data-turn-tail\] \[class\*='_endInfo'\]\s*\{\s*display:\s*contents/)
    assert.match(css, /\[data-turn-tail\] \[class\*='_timeEnd'\]\s*\{[^}]*order:\s*9/)
    // 摊平容器后时间不再继承 tertiary 色，必须补回来。
    assert.match(css, /\[data-turn-tail\] \[class\*='_timeEnd'\][^}]*color:\s*var\(--dsw-alias-label-tertiary\)/)
  })

  test('选择器只用 CSS Modules 名字的稳定半边', () => {
    // 哈希前缀随构建变，源码类名那半边才稳定；整段里不应出现具体哈希。
    assert.doesNotMatch(css, /\.[A-Za-z0-9_-]{6}_endInfo/)
    assert.doesNotMatch(css, /\.[A-Za-z0-9_-]{6}_timeEnd/)
  })
})

describe('SessionCostPill', () => {
  test('投影缺失时不渲染', () => {
    assert.equal(SessionPill({ useProjection: projectionHook(undefined), t }), null)
  })

  test('会话还没有任何用量时不渲染', () => {
    assert.equal(SessionPill({ useProjection: projectionHook(viewOf()), t }), null)
  })

  test('渲染币种符号、标签与金额', () => {
    const tree = SessionPill({ useProjection: projectionHook(viewOf({ micros: 12_345_678 })), t })
    assert.equal(findByClass(tree, 'dsh-cost-sym').children[0], '¥')
    assert.equal(textOf(tree), '¥本会话 12.35')
  })

  test('金额精度随量级自适应', () => {
    const cases = [
      [12_345_678, '12.35'],
      [42_000, '0.042'],
      [1_234, '0.0012'],
      [1, '<0.0001'],
      [1_234_567_890, '1,234.57'],
    ]
    for (const [micros, expected] of cases) {
      const tree = SessionPill({ useProjection: projectionHook(viewOf({ micros })), t })
      assert.match(textOf(tree), new RegExp(expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), `${micros} 微元应显示为 ${expected}`)
    }
  })

  test('有未计价 token 时加「+」并把数量写进提示', () => {
    const tree = SessionPill({
      useProjection: projectionHook(viewOf({ micros: 1_000_000, unpricedTokens: 2345 })),
      t,
    })
    assert.match(textOf(tree), /\+/)
    assert.match(tree.props.title, /2,345 token 未计价/)
  })

  test('美元等其他币种使用各自的符号', () => {
    const tree = SessionPill({ useProjection: projectionHook(viewOf({ micros: 2_000_000, currency: 'USD' })), t })
    assert.equal(findByClass(tree, 'dsh-cost-sym').children[0], '$')
  })

  test('英文词典渲染英文标签', () => {
    const tree = SessionPill({ useProjection: projectionHook(viewOf({ micros: 12_345_678 })), t: translator(en) })
    assert.equal(textOf(tree), '¥Session 12.35')
  })

  test('标题按 peakPricing 实际状态区分峰谷与平价口径', () => {
    const peakTree = SessionPill({
      useProjection: projectionHook(viewOf({ micros: 1_000_000, peakPricing: true })),
      t,
    })
    assert.match(peakTree.props.title, /高峰时段单价翻倍/)
    const flatTree = SessionPill({
      useProjection: projectionHook(viewOf({ micros: 1_000_000, peakPricing: false })),
      t,
    })
    assert.match(flatTree.props.title, /已关闭峰谷分时/)
    assert.doesNotMatch(flatTree.props.title, /高峰时段单价翻倍/)
  })

  test('自定义价目或非官方币种不宣称 DeepSeek 官方峰谷/高峰翻倍', () => {
    const customTree = SessionPill({
      useProjection: projectionHook(viewOf({ micros: 1_000_000, customPricing: true })),
      t,
    })
    assert.match(customTree.props.title, /当前配置的价目表/)
    assert.doesNotMatch(customTree.props.title, /DeepSeek 官方/)
    assert.doesNotMatch(customTree.props.title, /翻倍/)

    const nonOfficialTree = SessionPill({
      useProjection: projectionHook(viewOf({
        micros: 1_000_000,
        currency: 'USD',
        officialPricing: false,
        customPricing: true,
      })),
      t,
    })
    assert.doesNotMatch(nonOfficialTree.props.title, /DeepSeek 官方/)

    const officialTree = SessionPill({
      useProjection: projectionHook(viewOf({ micros: 1_000_000 })),
      t,
    })
    assert.match(officialTree.props.title, /DeepSeek 官方峰谷分时价目表/)
  })

  test('非 CNY 币种在提示里说明按自定义价目计价', () => {
    const tree = SessionPill({
      useProjection: projectionHook(viewOf({ micros: 2_000_000, currency: 'USD' })),
      t,
    })
    assert.match(tree.props.title, /不使用内置人民币价目表/)
  })

  test('失败重试估算在提示里标注估算口径与公式，不再称下限', () => {
    const tree = SessionPill({
      useProjection: projectionHook(viewOf({ micros: 5_000_000, estimatedMicros: 1_000, estimatedRequests: 2 })),
      t,
    })
    assert.match(tree.props.title, /2 次无 usage 的失败重试按估算计价/)
    assert.match(tree.props.title, /× 50%/)
    assert.doesNotMatch(tree.props.title, /下限/)
    assert.match(textOf(tree), /含估算/)
  })

  test('带 selector 与 eq 订阅：只比较展示字段，其它轮次/消息变化不触发重绘', () => {
    const view = viewOf({
      micros: 1_000_000,
      turns: { 1: { micros: 5, unpricedTokens: 0 } },
      messages: { a: 1 },
    })
    let captured
    const hook = (key, selector, eq) => {
      assert.equal(key, 'sessionCost')
      captured = { selector, eq }
      return selector(view)
    }
    SessionPill({ useProjection: hook, t })
    assert.equal(typeof captured.selector, 'function')
    assert.equal(typeof captured.eq, 'function')
    const first = captured.selector(view)
    const unrelated = captured.selector({
      ...view,
      turns: { ...view.turns, 2: { micros: 900, unpricedTokens: 0 } },
      messages: { ...view.messages, b: 2 },
    })
    assert.equal(captured.eq(first, unrelated), true)
    const changed = captured.selector({ ...view, micros: 2_000_000 })
    assert.equal(captured.eq(first, changed), false)
    const estimated = captured.selector({ ...view, estimatedMicros: 5, estimatedRequests: 1 })
    assert.equal(captured.eq(first, estimated), false)
  })

  test('费用树展开：显示本会话/子代理（数量）/附加/后台/合计与未计价模型', () => {
    const tree = SessionPill({
      useProjection: projectionHook(viewOf({ micros: 1_900_000 })),
      t,
      sessionId: 'session-root',
      summary: summaryFixture(),
    })
    assert.equal(tree.type, 'details')
    const text = textOf(tree)
    assert.match(text, /合计¥3\.10/)
    assert.match(text, /本会话¥1\.90/)
    assert.match(text, /子代理（2）¥1\.10/)
    assert.match(text, /后台\/未归因¥0\.10/)
    assert.match(text, /主日志 ¥1\.70/)
    assert.match(text, /附加 ¥0\.20/)
    assert.match(text, /标题生成 ¥0\.20/)
    assert.match(text, /reviewer/)
    assert.match(text, /helper/)
    assert.match(text, /自动审查 ¥0\.10/)
    assert.match(text, /plugin:dsh-memory-lite/)
    assert.match(text, /qwen3\.8-flash 700,000 tok/)
    assert.match(tree.props.title, /合计 ¥3\.10/)
    const summaryNode = findByClass(tree, 'dsh-cost-summary')
    assert.equal(textOf(summaryNode), '¥3.10+', '输入区胶囊只显示紧凑金额')
    const sections = collectByClass(tree, 'dsh-cost-section')
    assert.equal(sections.length, 3, '子代理/附加/未计价三组长明细都放进嵌套折叠区')
    assert.ok(sections.every((section) => section.type === 'details'))
    assert.ok(sections.every((section) => section.props.open === undefined), '嵌套明细默认折叠')
    assert.match(tree.props.title, /子代理（2）¥1\.10/)
    assert.match(tree.props.title, /后台\/未归因 ¥0\.10/)
    assert.match(tree.props.title, /已关闭峰谷分时/)
  })

  test('费用树降级/不完整/估算时显示警告与估算标记', () => {
    const summary = summaryFixture()
    summary.totals.incomplete = true
    summary.totals.estimatedMicros = 500_000
    summary.totals.estimatedRequests = 1
    summary.root.estimatedMicros = 500_000
    summary.root.estimatedRequests = 1
    summary.subagents.degraded = true
    summary.subagents.error = 'listing failed'
    summary.subagents.items[1].available = false
    summary.subagents.items[1].error = 'missing'
    const tree = SessionPill({
      useProjection: projectionHook(viewOf({ micros: 1_900_000 })),
      t,
      sessionId: 'session-root',
      summary,
    })
    const text = textOf(tree)
    assert.match(text, /含估算/)
    assert.match(text, /部分数据读取失败：listing failed/)
    assert.match(text, /读取失败/)
    assert.match(text, /含估算 1 次/)
    assert.match(text, /费用汇总不完整/)
    const detailSections = collectByClass(tree, 'dsh-cost-section')
    assert.ok(detailSections.length > 0)
    assert.equal(
      detailSections.some((section) => /部分数据读取失败/.test(textOf(section))),
      false,
      '读取失败警告直接显示在面板里，不藏进折叠明细',
    )
    assert.match(tree.props.title, /含估算/)
  })

  test('通过 Host 端点拉取费用树：fetch 带 sessionId，响应回来后渲染合计', async () => {
    const hookRuntime = createHookReact()
    const instance = loadClient({ react: hookRuntime.react })
    const pill = instance.registrations.find((item) => item.options.name === 'conversation.composer.dock').component
    const requested = []
    const originalFetch = globalThis.fetch
    globalThis.fetch = async (url) => {
      requested.push(String(url))
      return { ok: true, json: async () => summaryFixture() }
    }
    try {
      const props = {
        useProjection: projectionHook(viewOf({ micros: 1_900_000 })),
        t,
        sessionId: 'session-root',
      }
      let tree = hookRuntime.render(pill, props)
      assert.equal(tree.type, 'span')
      await new Promise((resolve) => setTimeout(resolve, 5))
      tree = hookRuntime.render(pill, props)
      assert.equal(requested.length, 1)
      assert.equal(requested[0], '/dsh-session-cost/summary?sessionId=session-root')
      assert.equal(tree.type, 'details')
      assert.match(textOf(tree), /合计\s?¥3\.10/)
    } finally {
      globalThis.fetch = originalFetch
      hookRuntime.cleanup()
    }
  })
})

describe('TurnCostPill', () => {
  const view = viewOf({
    micros: 12_000_000,
    turns: { 3: { micros: 420_000, unpricedTokens: 0 }, 4: { micros: 8_000, unpricedTokens: 0 } },
    messages: { 'msg-c': 3, 'msg-d': 4 },
  })

  test('messageId 未知时不渲染', () => {
    assert.equal(TurnPill({ messageId: 'nope', useProjection: projectionHook(view), t }), null)
  })

  test('投影缺失时不渲染', () => {
    assert.equal(TurnPill({ messageId: 'msg-c', useProjection: projectionHook(undefined), t }), null)
  })

  test('按 messageId 反查轮次并显示该轮金额', () => {
    const tree = TurnPill({ messageId: 'msg-c', useProjection: projectionHook(view), t })
    assert.equal(textOf(tree), '¥花费 0.42')
    assert.equal(tree.props['data-turn-cost'], 3)
    assert.match(tree.props.title, /本轮花费 ¥0.42/)
  })

  test('同一会话里不同轮次显示各自的金额', () => {
    const tree = TurnPill({ messageId: 'msg-d', useProjection: projectionHook(view), t })
    assert.equal(textOf(tree), '¥花费 0.008')
    assert.equal(tree.props['data-turn-cost'], 4)
  })

  test('该轮金额为 0 时不渲染', () => {
    const zero = viewOf({ turns: { 1: { micros: 0, unpricedTokens: 0 } }, messages: { m: 1 } })
    assert.equal(TurnPill({ messageId: 'm', useProjection: projectionHook(zero), t }), null)
  })

  test('该轮全是未计价 token 时仍然渲染并标注', () => {
    const unpriced = viewOf({ turns: { 1: { micros: 0, unpricedTokens: 500 } }, messages: { m: 1 } })
    const tree = TurnPill({ messageId: 'm', useProjection: projectionHook(unpriced), t })
    assert.equal(textOf(tree), '¥花费 0+')
    assert.match(tree.props.title, /500 token 未计价/)
  })

  test('该轮包含失败估算时在文案和提示里明确标注', () => {
    const estimated = viewOf({
      turns: {
        1: { micros: 420_000, unpricedTokens: 0, estimatedMicros: 120_000, estimatedRequests: 1 },
      },
      messages: { m: 1 },
    })
    const tree = TurnPill({ messageId: 'm', useProjection: projectionHook(estimated), t })
    assert.equal(textOf(tree), '¥花费 0.42（含估算）')
    assert.match(tree.props.title, /1 次无 usage 的失败重试按估算计价/)
    assert.match(tree.props.title, /× 50%/)
  })

  test('带 selector 与 eq 订阅：只取当前消息的轮次，其它轮次金额变化不重绘', () => {
    const view = viewOf({
      micros: 12_000_000,
      turns: {
        3: { micros: 420_000, unpricedTokens: 0 },
        4: { micros: 8_000, unpricedTokens: 0 },
      },
      messages: { 'msg-c': 3, 'msg-d': 4 },
    })
    let captured
    const hook = (key, selector, eq) => {
      assert.equal(key, 'sessionCost')
      captured = { selector, eq }
      return selector(view)
    }
    TurnPill({ messageId: 'msg-c', useProjection: hook, t })
    assert.equal(typeof captured.selector, 'function')
    assert.equal(typeof captured.eq, 'function')
    const first = captured.selector(view)
    const unrelated = captured.selector({
      ...view,
      micros: 13_000_000,
      turns: { ...view.turns, 4: { micros: 999_000, unpricedTokens: 0 } },
      messages: { ...view.messages, 'msg-x': 5 },
    })
    assert.equal(captured.eq(first, unrelated), true)
    const changed = captured.selector({
      ...view,
      turns: { ...view.turns, 3: { micros: 1, unpricedTokens: 0 } },
    })
    assert.equal(captured.eq(first, changed), false)
    const estimatedChanged = captured.selector({
      ...view,
      turns: {
        ...view.turns,
        3: { micros: 420_000, unpricedTokens: 0, estimatedMicros: 12_000, estimatedRequests: 1 },
      },
    })
    assert.equal(captured.eq(first, estimatedChanged), false)
  })
})
