/**
 * dsh-computer-use-turbo —— Computer Use 模式的省 token 与点击反馈插件（Host 半边）。
 *
 * 插件只做三件不改变对话策略、不改变请求配置的事：
 *
 * 1. **批处理中间帧去冗余**：同一步内如果后面还有会返回新观察结果的 GUI 调用，
 *    当前观察结果里的截图会被后续观察覆盖。用当前步的 `assistant/message`
 *    tool-call 顺序判断是否存在「后面的观察调用」，只丢掉确实被覆盖的中间帧，
 *    本步最后一条观察结果里的截图保留。步号或调用顺序读不到时一张都不丢。
 * 2. **逐字节去重**：相同截图 / 相同纯文本结果用一行等价说明替代。图片默认用
 *    SHA-256 严格比较；去重只在当前 turn 内生效，并在 turn 切换、压缩事件
 *    （`compaction/*`）或图片 offload（`image/offload`）发生时清空，只登记真正
 *    保留在上下文里的结果，避免引用指向已被压缩/替换成占位符的历史结果。
 * 3. **点击反馈**：会改变界面的动作之后画面逐字节未变时，点名动作、坐标、
 *    第几次没效果与连续次数（达到 `noEffectEscalateAfter` 升级），并按当前
 *    观察信封的坐标口径（0–1000 / pixels）换算命中区推断阈值与偏移措辞。
 *
 * 可选（默认关闭 / 默认留空）：超长文本留头留尾（有损）、`denyTools` 摘工具。
 *
 * 明确**不做**的事：
 * - 不改系统提示 / 官方策略文本；
 * - 不改模型、`reasoningEffort` 或任何 `agent/request` 配置（DSH 0.3.0-rc.2 对
 *   step preparation 固定值做硬等值校验，改写请求配置会让整回合失败）；
 * - 不动失败结果、不动富内容块、不按窗口删除历史截图。
 *
 * @module dsh-computer-use-turbo
 */

import { Config, resolveConfig } from './config.js';
import {
  capText,
  countRichBlocks,
  dedupeByKey,
  imageKey,
  isObservation,
  stripImages,
  textLength,
} from './content.js';

/** Cordis 插件名。 */
export const name = 'computer-use-turbo';

/**
 * 依赖：工具注册表（挂 `tools/post-execute`）。
 * `attachments`、`agents`、`agentPresets` 通过 `ctx.get()` 可选获取——缺失时退到
 * 回退键/会话事件/header 或放弃去重，不会让插件挂载失败。不再依赖
 * `systemPrompt`（插件不改系统提示）。
 */
export const inject = ['tools'];

/**
 * 单张截图在视觉路由上的 token 估计，**仅用于日志口径**。
 */
const IMAGE_TOKENS = 4000;

/**
 * 会返回 post-action 观察结果（含截图）的 Computer Use 工具名。
 *
 * 取自 dsh-orb 0.3.3 的 `computer-use` 工具集。`code_agent` / shell / 其它工具
 * 不产生桌面截图，因此不算观察调用。未知工具一律按「不能证明会覆盖」处理，
 * 宁可保留当前截图。
 */
const OBSERVATION_TOOLS = new Set([
  'click',
  'input_text',
  'scroll',
  'hotkey',
  'wait',
  'long_wait',
  'screenshot',
  'long_press',
  'drag',
  'open_in_browser',
  'open_in_finder',
  'list_apps',
  'open_app',
]);

/**
 * 会改变界面的动作。只有这些动作之后画面没变，才可能是「点偏了」；
 * `screenshot` 之类的只读动作即便画面不变也不说明任何问题。
 */
const MUTATING_TOOLS = new Set([
  'click',
  'input_text',
  'hotkey',
  'drag',
  'scroll',
  'long_press',
  'open_app',
  'open_in_browser',
  'open_in_finder',
]);

/** 会让上下文被重写 / 截断 / 图片被占位符替换的会话事件；出现后清空去重引用表。 */
const CONTEXT_RESET_EVENTS = new Set([
  'compaction/start',
  'compaction/end',
  'compaction/prune',
  'compaction/summary',
  // 图片内容被投影成占位符：旧截图不再以原图留在上下文，不能再作为去重引用。
  'image/offload',
]);

/** orb 写入坐标口径的会话事件（新旧两种名字都要认）。 */
const COORDINATE_MODE_EVENTS = new Set([
  'computer-use/coordinate-mode',
  'plugin:computer-use/coordinate-mode',
]);

/** orb 默认坐标口径是 millifraction（0–1000）。 */
const DEFAULT_COORDINATE_MODE = 'millifraction';

/**
 * 命中区推断阈值，按坐标口径分别换算。
 *
 * 原阈值（80 / 40 / 600）是像素口径下按 ~1280×800 截图标定的；换算到 0–1000
 * 空间：y 80px ≈ 100 单位、x 40px ≈ 31 单位、x 600px ≈ 470 单位。
 */
const HINT_THRESHOLDS = Object.freeze({
  pixel: Object.freeze({ row: 80, nearX: 40, maxX: 600 }),
  millifraction: Object.freeze({ row: 100, nearX: 31, maxX: 470 }),
});

/** 从内容里取坐标口径（观察信封 `<coordinate_space>`）。 */
function detectCoordinateMode(blocks) {
  if (!Array.isArray(blocks)) return undefined;
  for (const block of blocks) {
    if (block?.type !== 'text') continue;
    const text = String(block.text ?? '');
    const match = /<coordinate_space>\s*(pixels|0-1000)\s*<\/coordinate_space>/i.exec(text);
    if (match !== null) return match[1].toLowerCase() === 'pixels' ? 'pixel' : 'millifraction';
  }
  return undefined;
}

/**
 * 从工具参数里取出坐标，用于让反馈点名到具体位置。
 *
 * orb 0.3.3 的 drag 使用 `start_position` / `end_position`，其它单点工具使用
 * `position`；同时兼容旧的 `from_position` / `to_position` 形状。返回起点与
 * 终点（不存在终点时为 undefined）以便反馈保留 drag 的起终点信息。
 */
function positionsOf(args) {
  if (args === undefined || args === null) return undefined;
  let value = args;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  if (typeof value !== 'object') return { start: undefined, end: undefined };
  const asPoint = (raw) => {
    if (!Array.isArray(raw) || raw.length !== 2) return undefined;
    const [x, y] = raw;
    return Number.isFinite(x) && Number.isFinite(y) ? [x, y] : undefined;
  };
  const start = asPoint(value.position ?? value.start_position ?? value.from_position ?? value.to_position ?? value.end_position);
  const end = asPoint(value.end_position ?? value.to_position);
  return { start, end };
}

/** 单点坐标（起点），保留给命中区推断与点击记录使用。 */
function positionOf(args) {
  return positionsOf(args)?.start;
}

/**
 * 生成「动作没有效果」的反馈。
 *
 * 与通用「屏幕没变」的区别：这条**归因到具体动作与坐标**，并给出下一步怎么做。
 * `escalateAfter` 来自配置（默认 3），偏移措辞随坐标口径变化。
 */
function noEffectNotice(options) {
  const { tool, position, endPosition, attempts, consecutive, hint, escalateAfter = 3, coordinateMode = 'millifraction' } =
    options;
  const where =
    position === undefined
      ? `${tool}`
      : endPosition === undefined
        ? `${tool} [${position[0]}, ${position[1]}]`
        : `${tool} [${position[0]}, ${position[1]}] → [${endPosition[0]}, ${endPosition[1]}]`;
  if (consecutive >= escalateAfter) {
    return (
      `[turbo] ${where} 没有产生任何变化，而且**连续 ${consecutive} 次会改变界面的动作都没有效果**。` +
      '这不是加载慢，也不该继续逐点尝试：同一个方向挨着点通常说明那些位置不是可交互目标。' +
      '停一下，改用另一种方式：先用键盘操作（Tab 在控件间移动、方向键选择、回车确认），' +
      '或者重新看最新截图，确认目标的真实边界后改点它的中心；不要在原地小幅挪动反复重试。'
    );
  }
  const repeat = attempts > 1 ? `这个坐标已经是第 ${attempts} 次没有效果，不要再用它。` : '';
  const offset =
    coordinateMode === 'pixel'
      ? '或在中心附近偏移 10–20 像素再试一次'
      : '或在 0–1000 坐标空间里偏移 10–20 个单位再试一次';
  const advise =
    hint === undefined
      ? `下一步请改变坐标——向目标控件的中心靠近，${offset}；如果那里本来就不是按钮，改用键盘或换个目标，不要重复同一个坐标。`
      : `${hint} 如果按它改完仍然没有变化，改用键盘（Tab/方向键/回车）或换个目标，不要重复同一个坐标。`;
  return (
    `[turbo] ${where} 没有产生任何变化：这一屏与上一步逐字节相同。` +
    '最可能的原因是坐标没有落进控件的命中区（截图里看到的尺寸只是渲染结果，不是坐标空间）。' +
    repeat +
    advise
  );
}

/**
 * 据已知「点得动」的位置，给出一次具体的位置修正建议。
 *
 * @param history - 近期点击记录 `{ x, y, ok }`，按时间顺序。
 * @param x - 本次未生效的 x。
 * @param y - 本次未生效的 y。
 * @param coordinateMode - `pixel` 或 `millifraction`（默认 0–1000）。
 * @returns 一行修正建议，或 undefined。
 */
function hitAreaHint(history, x, y, coordinateMode = DEFAULT_COORDINATE_MODE) {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return undefined;
  const thresholds = HINT_THRESHOLDS[coordinateMode] ?? HINT_THRESHOLDS[DEFAULT_COORDINATE_MODE];
  // 只看**同一行附近**的成功点击；跨行的成功位置不能用来推断这一行的可点区域。
  const sameRow = history.filter((point) => point.ok === true && Math.abs(point.y - y) <= thresholds.row);
  if (sameRow.length === 0) return undefined;
  // 这一行已经有 x 相近的成功点击 -> 说明 x 没问题，问题在 y，不该给 x 建议。
  if (sameRow.some((point) => Math.abs(point.x - x) < thresholds.nearX)) return undefined;
  let best;
  let bestDistance = Infinity;
  for (const point of sameRow) {
    const distance = Math.abs(point.x - x);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = point;
    }
  }
  if (best === undefined || bestDistance < thresholds.nearX || bestDistance > thresholds.maxX) return undefined;
  return (
    `位置修正：同一行（y≈${Math.round(best.y)}）上 x≈${Math.round(best.x)} 的点击生效过，` +
    `而你点的是 x=${x}。控件的可点区域可能只覆盖行的一小段——把 x 改到 ${Math.round(best.x)} 附近再试。`
  );
}

/** 等价说明：逐字节相同的截图（引用的对象仍在当前上下文里）。 */
function duplicateImageNotice(previous) {
  return `[turbo] 与本轮中 \`${previous.call}\`（call_id=${previous.callId}）附带的截图逐字节相同，已省略；直接沿用上面那次的观察。`;
}

/** 等价说明：屏幕与上一条观察结果完全相同。 */
function duplicateScreenNotice() {
  return '[turbo] 这一屏与上一条观察结果逐字节相同，截图已省略；屏幕没有变化，直接沿用上面那张最新的画面。';
}

/**
 * 等价说明：批处理中间帧。
 *
 * 官方策略要求模型“after the step use the last image”，因此这些中间帧本来
 * 就不该被读。本步最后一条观察结果的截图会保留。
 */
const BATCH_NOTICE =
  '[turbo] 这是本步中间动作的观察结果，截图已省略；本步最后一条动作结果里的截图才是本步结束时的画面。若最后一条动作失败/没有新截图，则以之前最近一张有效截图为准；需要时请重新观察当前画面。';

/** 等价说明：逐字相同的文本结果（引用的对象仍在当前上下文里）。 */
function duplicateTextNotice(previous, chars) {
  return `[turbo] 与本轮中 \`${previous.call}\`（call_id=${previous.callId}）的输出逐字相同（${chars} 字符），已省略；直接沿用上面那份内容。`;
}

/** 空的事件跟踪器。 */
function emptyTracker() {
  return {
    step: undefined,
    turn: undefined,
    calls: undefined,
    agentPreset: undefined,
    log: undefined,
    logIndex: 0,
    lastSeq: undefined,
    appliedEvents: new WeakSet(),
    coordinateMode: undefined,
    compactionCount: 0,
  };
}

/** 把一条会话事件折叠进跟踪器。 */
function applyTrackerEvent(tracker, event) {
  if (event === null || typeof event !== 'object') return;
  if (!(tracker.appliedEvents instanceof WeakSet)) tracker.appliedEvents = new WeakSet();
  if (tracker.appliedEvents.has(event)) return;
  if (Number.isInteger(event.seq) && Number.isInteger(tracker.lastSeq) && event.seq <= tracker.lastSeq) {
    tracker.appliedEvents.add(event);
    return;
  }
  tracker.appliedEvents.add(event);
  if (Number.isInteger(event.seq) && (!Number.isInteger(tracker.lastSeq) || event.seq > tracker.lastSeq)) {
    tracker.lastSeq = event.seq;
  }
  const { type, data } = event;
  if (type === 'step/start') {
    if (Number.isInteger(data?.step)) tracker.step = data.step;
    if (Number.isInteger(data?.turn)) tracker.turn = data.turn;
    tracker.calls = undefined;
  } else if (type === 'turn/start') {
    if (Number.isInteger(data?.turn)) tracker.turn = data.turn;
    tracker.calls = undefined;
  } else if (type === 'assistant/message') {
    if (Number.isInteger(data?.step)) tracker.step = data.step;
    if (Number.isInteger(data?.turn)) tracker.turn = data.turn;
    const content = data?.message?.content;
    if (Array.isArray(content)) {
      const list = [];
      for (const block of content) {
        const callId = block?.id ?? block?.callId;
        if (block?.type === 'tool-call' && typeof callId === 'string' && typeof block.name === 'string') {
          list.push({ callId, name: block.name });
        }
      }
      tracker.calls = { step: tracker.step, turn: tracker.turn, list };
    }
  } else if (type === 'agent-preset/selected') {
    if (typeof data?.agentPreset === 'string' && data.agentPreset !== '') tracker.agentPreset = data.agentPreset;
  } else if (CONTEXT_RESET_EVENTS.has(type)) {
    tracker.compactionCount += 1;
  } else if (COORDINATE_MODE_EVENTS.has(type)) {
    if (data?.mode === 'pixel' || data?.mode === 'millifraction') tracker.coordinateMode = data.mode;
  }
}

/** 读取会话日志数组（兼容 `session.log` 与旧式 `{ events }` 包装）。 */
function sessionLogOf(session) {
  const log = session?.log;
  if (Array.isArray(log)) return log;
  if (log !== null && typeof log === 'object' && Array.isArray(log.events)) return log.events;
  return undefined;
}

/**
 * 增量扫描会话日志：只处理上次索引之后的新事件。
 *
 * 实时事件优先走公开的 `session/event`；这里读取 `session.log` 是为了两件事：
 *   1. 插件热挂载时回填挂载前已经落盘的事件；
 *   2. 兼容只写入日志数组的轻量测试/嵌入桩。
 *
 * `session.log` 在当前 DSH 0.3.0-rc.2 的 Session 实例上存在，但属于过渡/非公开
 * 属性；若未来版本移除它，本函数会自动变成 no-op，插件仍能靠 `session/event`
 * 工作（代价只是热挂载时缺少历史回填，按保守策略不丢画面）。
 */
function scanSessionLog(session, tracker) {
  const log = sessionLogOf(session);
  if (log === undefined) return;
  if (tracker.log !== log) {
    tracker.log = log;
    tracker.logIndex = 0;
    tracker.lastSeq = undefined;
    tracker.appliedEvents = new WeakSet();
  }
  if (!Number.isInteger(tracker.logIndex) || tracker.logIndex < 0 || tracker.logIndex > log.length) {
    tracker.logIndex = 0;
  }
  while (tracker.logIndex < log.length) {
    applyTrackerEvent(tracker, log[tracker.logIndex]);
    tracker.logIndex += 1;
  }
}

/**
 * 读出一个 Agent 当前所在的模型步号。
 *
 * 仅用于诊断/测试的公开辅助：插件运行时使用内部的增量跟踪器，不调用此函数。
 * 传入 `cache` 时增量扫描 `session.log`（只消费新事件），不传时退化为一次全量
 * 扫描（兼容独立调用）。插件内部始终通过自己的跟踪器增量更新，并叠加
 * `session/event` 的实时事件，避免每次工具调用都做 O(n) 扫描。
 *
 * @param agent - 调用方 Agent。
 * @param cache - 可选的增量缓存对象。
 * @returns 步号，或 undefined。
 */
export function agentStepOf(agent, cache) {
  try {
    const session = agent?.session;
    if (session === undefined) return undefined;
    const tracker = cache !== null && typeof cache === 'object' ? cache : emptyTracker();
    if (!Number.isInteger(tracker.compactionCount)) tracker.compactionCount = 0;
    if (!Number.isInteger(tracker.logIndex)) tracker.logIndex = 0;
    scanSessionLog(session, tracker);
    return tracker.step;
  } catch {
    return undefined;
  }
}

/**
 * 读出一个 Agent 的预设 id（可能拿不到）。
 *
 * @param agent - 调用方 Agent。
 * @returns 预设 id，或 undefined。
 */
function agentPresetOf(agent) {
  try {
    const preset = agent?.session?.header?.agentPreset;
    return typeof preset === 'string' && preset !== '' ? preset : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 安装省 token 与点击反馈策略。
 *
 * @param ctx - Cordis 上下文。
 * @param config - Cordis 解析后的配置。
 */
export function apply(ctx, config) {
  const cfg = resolveConfig(config);
  if (cfg.enabled !== true) return;

  const PRESETS = cfg.presets;
  const DEDUPE_IMAGES = cfg.dedupeImages;
  const STRICT_IMAGES = cfg.strictImageDedupe;
  const DEDUPE_TEXT = cfg.dedupeText;
  const TEXT_MIN_CHARS = cfg.textDedupeMinChars;
  const TEXT_HEAD_CHARS = cfg.textCapHeadChars;
  const TEXT_TAIL_CHARS = cfg.textCapTailChars;
  const DENY_TOOLS = cfg.denyTools;
  const CLICK_FEEDBACK = cfg.clickFeedback;
  const NO_EFFECT_ESCALATE = cfg.noEffectEscalateAfter;
  const COORDINATE_SPACE = cfg.coordinateSpace;
  const LOG_SAVINGS = cfg.logSavings;
  const VERBOSE = cfg.verboseMetrics;

  // 每个 Agent 一份状态：以 Agent 对象为键，Agent 释放即整表回收。
  const states = new WeakMap();
  // 每个会话一份事件跟踪器（增量日志索引 + 当前步 tool-call 顺序 + 坐标口径）。
  const sessionTrackers = new WeakMap();
  // session -> agent 的弱映射：session/event 回调里同步清理该 Agent 的观察状态。
  const sessionAgents = new WeakMap();
  // denyTools 按 agent 保存 restrict disposer；WeakMap 不阻止 agent 回收。
  const agentDenials = new WeakMap();
  // 仅保存 WeakRef 供插件卸载兜底释放；释放时同步从集合移除，不持有强引用。
  const trackedAgentRefs = new Set();

  const metrics = {
    sessions: 0,
    calls: 0,
    batchSteps: 0,
    droppedImages: 0,
    dedupedImages: 0,
    dedupedTexts: 0,
    cappedChars: 0,
    savedChars: 0,
    cacheRead: 0,
    cacheMiss: 0,
    cacheSteps: 0,
    cacheWipes: 0,
  };

  /** 取（或建）一个 Agent 的状态。 */
  function stateOf(agent) {
    let state = states.get(agent);
    if (state === undefined) {
      state = {
        /** 上一条观察结果的全部图片键；undefined 表示无法比较。 */
        lastObservationKeys: undefined,
        /** 当前 turn 的逐工具去重表：`tableKey -> Map(key -> { call, callId })`。 */
        seen: new Map(),
        /** 当前 turn 内真正保留在上下文里的截图键 -> `{ call, callId }`。 */
        retainedImages: new Map(),
        /** 去重表所属的 turn 与压缩纪元；变化时清空引用。 */
        scopeTurn: undefined,
        scopeCompaction: undefined,
        scopePreset: undefined,
        scopeCoordinateMode: undefined,
        /** `坐标键 -> 无效果次数`，用于点名「这个坐标第几次没效果」。 */
        noEffectAt: new Map(),
        /** 连续多少次会改变界面的动作没有产生变化。 */
        noEffectRun: 0,
        /** 近期点击记录 `{ x, y, ok }`，用于反推可点区域。最多保留 60 条。 */
        clickHistory: [],
        /** 最近一次观察信封里识别出的坐标口径。 */
        detectedCoordinateMode: undefined,
        /** 缓存观测汇总。 */
        cacheTotals: { read: 0, miss: 0, steps: 0, wipes: 0, lastRead: 0, lastMiss: 0 },
        /** 无 session 对象时的兜底跟踪器。 */
        fallbackTracker: emptyTracker(),
      };
      states.set(agent, state);
      metrics.sessions += 1;
    }
    return state;
  }

  /** 取某个会话的跟踪器。 */
  function trackerForSession(session) {
    let tracker = sessionTrackers.get(session);
    if (tracker === undefined) {
      tracker = emptyTracker();
      sessionTrackers.set(session, tracker);
    }
    return tracker;
  }

  /**
   * 取某个 Agent 的跟踪器，并增量同步 `session.log` 中的新事件。
   *
   * `session/event` 是实时状态的主来源；日志扫描用于热挂载回填与测试桩兼容
   * （边界见 scanSessionLog 注释）。同一事件对象/序号由 applyTrackerEvent 去重，
   * 不会因为日志扫描和实时回调都看到而重复计数。
   */
  function trackerForState(state, agent) {
    const session = agent?.session;
    if (session !== null && typeof session === 'object') {
      if (agent !== null && typeof agent === 'object') sessionAgents.set(session, agent);
      const tracker = trackerForSession(session);
      scanSessionLog(session, tracker);
      return tracker;
    }
    return state.fallbackTracker;
  }

  /** 清空当前观察作用域内的去重引用、连续基线、点击历史与 noEffect 计数。 */
  function resetObservationScope(state) {
    state.seen.clear();
    state.retainedImages.clear();
    state.lastObservationKeys = undefined;
    state.noEffectAt.clear();
    state.noEffectRun = 0;
    state.clickHistory = [];
  }

  /**
   * turn / 上下文重置纪元（压缩、image offload）/ 当前 preset / 坐标口径变化时清空
   * 去重引用与点击历史，避免跨轮累积「第 N 次无效果」或旧口径参与命中区推断。
   */
  function syncScope(state, tracker, agent, coordinateMode) {
    const preset = presetOf(agent) ?? '';
    const coordinateChanged = coordinateMode !== undefined && state.scopeCoordinateMode !== coordinateMode;
    if (
      state.scopeTurn !== tracker.turn ||
      state.scopeCompaction !== tracker.compactionCount ||
      state.scopePreset !== preset ||
      coordinateChanged
    ) {
      state.scopeTurn = tracker.turn;
      state.scopeCompaction = tracker.compactionCount;
      state.scopePreset = preset;
      if (coordinateMode !== undefined) {
        state.scopeCoordinateMode = coordinateMode;
        if (coordinateChanged) state.detectedCoordinateMode = coordinateMode;
      }
      resetObservationScope(state);
    }
  }

  /** 取某个比对表（按工具名分表，文本去重用）。 */
  function tableFor(state, tableKey) {
    let table = state.seen.get(tableKey);
    if (table === undefined) {
      table = new Map();
      state.seen.set(tableKey, table);
    }
    return table;
  }

  /** 尝试用附件服务取回一张截图的字节，用于逐字节比较。 */
  async function readBytes(attachment) {
    const attachments = ctx.get?.('attachments');
    if (attachments === undefined || typeof attachments.readImage !== 'function') return undefined;
    try {
      const stored = await attachments.readImage(attachment);
      return stored?.data ?? stored?.bytes ?? stored?.buffer ?? undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * 处理一条观察结果。
   *
   * 按以下顺序判定，全部只在**截图之间**做取舍：前台应用信封文本一律原样保留。
   *
   * 1. 若当前调用之后、同一步里还有会返回观察结果的 GUI 工具调用 → 当前截图会被
   *    后续观察覆盖，丢掉图片并留下说明（`batch`）。
   * 2. 若与本步上一条观察结果逐字节相同 → 屏幕没变；可安全引用已保留的同屏结果时
   *    替换图片，否则保留图片（`duplicate` 或保留图片并追加反馈）。
   * 3. 若与当前 turn 内更早保留的观察结果逐字节相同 → 替换图片并点名来源
   *    （`duplicate`）。
   * 4. 其余保留图片并登记为可引用的保留结果。
   *
   * 步号 / tool-call 顺序读不到、或当前调用不在调用列表里时，批处理规则不生效：
   * 宁可少省，不可丢画面。
   *
   * @param agent - 调用方 Agent。
   * @param exec - 工具执行描述。
   * @param blocks - 当前内容块。
   * @returns `{ blocks, kind }`；`kind` 取 `keep` / `duplicate` / `batch`。
   */
  async function processObservation(agent, exec, blocks) {
    if (!Array.isArray(blocks)) return { blocks, kind: 'keep' };
    const images = blocks.filter((block) => block?.type === 'image');
    if (images.length === 0) return { blocks, kind: 'keep' };
    if (typeof exec?.name !== 'string' || !OBSERVATION_TOOLS.has(exec.name)) {
      return { blocks, kind: 'keep' };
    }

    const state = stateOf(agent);
    const tracker = trackerForState(state, agent);
    const detectedMode = detectCoordinateMode(blocks);
    const effectiveCoordinateMode =
      COORDINATE_SPACE === 'auto'
        ? (detectedMode ?? tracker.coordinateMode ?? state.detectedCoordinateMode ?? DEFAULT_COORDINATE_MODE)
        : COORDINATE_SPACE;
    syncScope(state, tracker, agent, effectiveCoordinateMode);
    if (detectedMode !== undefined) state.detectedCoordinateMode = detectedMode;

    const step = tracker.step;
    const callId = exec?.callId === undefined || exec?.callId === null ? '' : String(exec.callId);
    const callInfo = tracker.calls !== undefined && tracker.calls.step === step ? tracker.calls : undefined;
    const observationTool = typeof exec?.name === 'string' && OBSERVATION_TOOLS.has(exec.name);
    let hasLaterObservation = false;
    let laterMutating = false;
    if (observationTool && step !== undefined && callInfo !== undefined && callId !== '') {
      const index = callInfo.list.findIndex((call) => call.callId === callId);
      if (index !== -1) {
        const later = callInfo.list.slice(index + 1);
        hasLaterObservation = later.some((call) => OBSERVATION_TOOLS.has(call.name));
        laterMutating = later.some((call) => MUTATING_TOOLS.has(call.name));
      }
    }

    const mutating = MUTATING_TOOLS.has(exec?.name);
    // 批处理中间帧反正会被去掉；但 clickFeedback 开启且当前调用会变界面或后面
    // 还有 mutating 调用时，中间帧的指纹仍是后续帧做「点没点中」比较的基线；
    // 或者存在已保留旧图且可能有可比基线（需要判断能否复用
    // duplicateScreenNotice）时，也才读取字节/SHA-256。
    const mayChooseDedupeNotice =
      DEDUPE_IMAGES && Array.isArray(state.lastObservationKeys) && state.retainedImages.size > 0;
    const needKeys =
      (DEDUPE_IMAGES || CLICK_FEEDBACK) &&
      (!hasLaterObservation || (CLICK_FEEDBACK && (mutating || laterMutating)) || mayChooseDedupeNotice);
    let keys = [];
    if (needKeys) {
      const entries = [];
      for (const image of images) entries.push(await imageKey(image, readBytes));
      keys = entries.map(({ key, strict }) => ({
        key,
        strict,
        usable: key !== undefined && (!STRICT_IMAGES || strict),
      }));
    }
    const allUsable = keys.length === images.length && keys.every((entry) => entry.usable);
    const keyList = allUsable ? keys.map((entry) => entry.key) : undefined;
    const previousKeys = state.lastObservationKeys;
    const hasComparableBaseline = keyList !== undefined && Array.isArray(previousKeys);
    const unchanged =
      hasComparableBaseline &&
      previousKeys.length === keyList.length &&
      keyList.every((key, index) => key === previousKeys[index]);
    state.lastObservationKeys = keyList;
    const refsValid = keyList !== undefined && keyList.every((key) => state.retainedImages.has(key));

    let feedbackText;
    if (CLICK_FEEDBACK) {
      if (unchanged) {
        if (mutating) {
          const points = positionsOf(exec?.arguments) ?? { start: undefined, end: undefined };
          const position = points.start;
          const endPosition = points.end;
          const key =
            position === undefined
              ? exec.name
              : endPosition === undefined
                ? `${exec.name}:${position[0]},${position[1]}`
                : `${exec.name}:${position[0]},${position[1]}->${endPosition[0]},${endPosition[1]}`;
          const attempts = (state.noEffectAt.get(key) ?? 0) + 1;
          state.noEffectAt.set(key, attempts);
          state.noEffectRun += 1;
          if (position !== undefined) {
            state.clickHistory.push({ x: position[0], y: position[1], ok: false });
            if (state.clickHistory.length > 60) state.clickHistory.shift();
          }
          const hint =
            position === undefined
              ? undefined
              : hitAreaHint(state.clickHistory, position[0], position[1], effectiveCoordinateMode);
          feedbackText = noEffectNotice({
            tool: exec.name,
            position,
            endPosition,
            attempts,
            consecutive: state.noEffectRun,
            hint,
            escalateAfter: NO_EFFECT_ESCALATE,
            coordinateMode: effectiveCoordinateMode,
          });
        }
      } else if (hasComparableBaseline) {
        // 画面发生了变化：连续无效果计数归零，并记下这个点「点得动」。
        state.noEffectRun = 0;
        if (mutating) {
          const position = positionOf(exec?.arguments);
          if (position !== undefined) {
            state.clickHistory.push({ x: position[0], y: position[1], ok: true });
            if (state.clickHistory.length > 60) state.clickHistory.shift();
          }
        }
      }
      // 没有可比基线（首帧 / 上一帧键不可用）或当前字节读不到时，不把这次调用
      // 记成成功，也不清零连续无效果计数。
    }

    let blocks2 = blocks;
    let dropped = 0;
    let kind = 'keep';

    if (hasLaterObservation) {
      // 中间帧：同一步后面还有观察调用，当前截图会被覆盖。
      let notice = BATCH_NOTICE;
      if (unchanged) {
        if (feedbackText !== undefined) notice = feedbackText;
        else if (DEDUPE_IMAGES && refsValid) notice = duplicateScreenNotice();
      }
      blocks2 = [...stripImages(blocks, images.length), { type: 'text', text: notice }];
      dropped = images.length;
      kind = 'batch';
    } else if (unchanged) {
      if (DEDUPE_IMAGES) {
        // 只有当前 turn 里确实保留了同屏图片时才允许省略当前截图（多屏也一并替换）。
        if (feedbackText !== undefined) {
          if (refsValid) {
            blocks2 = [...stripImages(blocks, images.length), { type: 'text', text: feedbackText }];
            dropped = images.length;
            kind = 'duplicate';
          } else {
            // 没有可引用的旧图（例如上一条被批处理省略/压缩掉了）：保留画面，只追加反馈。
            blocks2 = [...blocks, { type: 'text', text: feedbackText }];
          }
        } else if (refsValid) {
          blocks2 = [...stripImages(blocks, images.length), { type: 'text', text: duplicateScreenNotice() }];
          dropped = images.length;
          kind = 'duplicate';
        }
      } else if (feedbackText !== undefined) {
        // dedupeImages=false：不替换图片，但点击反馈仍保留。
        blocks2 = [...blocks, { type: 'text', text: feedbackText }];
      }
    } else if (DEDUPE_IMAGES) {
      // 逐图去重：只引用当前 turn 里保留在上下文中的图片。
      const kept = [];
      const newlyRetained = [];
      let imageIndex = 0;
      for (const block of blocks) {
        if (block?.type !== 'image') {
          kept.push(block);
          continue;
        }
        const entry = keys[imageIndex];
        imageIndex += 1;
        if (entry === undefined || !entry.usable) {
          kept.push(block);
          continue;
        }
        const previous = state.retainedImages.get(entry.key);
        if (previous !== undefined) {
          kept.push({ type: 'text', text: duplicateImageNotice(previous) });
          dropped += 1;
          kind = 'duplicate';
        } else {
          kept.push(block);
          newlyRetained.push({ key: entry.key, call: exec.name, callId });
        }
      }
      blocks2 = kept;
      for (const item of newlyRetained) {
        state.retainedImages.set(item.key, { call: item.call, callId: item.callId });
      }
    }

    // 屏幕未变但因为没有可引用旧图而保留了当前截图时，也要把当前图登记为
    // 后续可引用的保留对象（批处理省略路径不会走到这里，blocks2 无图片）。
    if (unchanged && keyList !== undefined && blocks2.some((block) => block?.type === 'image')) {
      for (const key of keyList) {
        state.retainedImages.set(key, { call: exec.name, callId });
      }
    }

    if (kind === 'batch') {
      metrics.batchSteps += 1;
      metrics.droppedImages += dropped;
    } else if (dropped > 0) {
      metrics.dedupedImages += dropped;
    }
    if (dropped > 0) metrics.savedChars += dropped * IMAGE_TOKENS * 4;

    return { blocks: blocks2, kind };
  }

  /**
   * 读出当前生效的 preset id。
   *
   * 优先读公开的 `agentPresets` 服务：`presetForSession(session)` 读取会话日志
   * 投影（包含空白会话切换 preset 后的 `agent-preset/selected`），其次读
   * `composedPreset(agent.ctx)`（尚未落盘的实时组合）。服务不可用时回退到
   * `agent-preset/selected` 会话事件跟踪，最后回退创建 header。
   */
  function presetOf(agent) {
    try {
      const session = agent?.session;
      if (session !== null && typeof session === 'object') {
        const registry = ctx.get?.('agentPresets');
        if (registry !== undefined) {
          if (typeof registry.presetForSession === 'function') {
            const recorded = registry.presetForSession(session);
            if (typeof recorded === 'string' && recorded !== '') return recorded;
          }
          if (agent?.ctx !== undefined && typeof registry.composedPreset === 'function') {
            const composed = registry.composedPreset(agent.ctx);
            if (typeof composed === 'string' && composed !== '') return composed;
          }
        }
        const tracker = trackerForSession(session);
        sessionAgents.set(session, agent);
        scanSessionLog(session, tracker);
        if (typeof tracker.agentPreset === 'string' && tracker.agentPreset !== '') return tracker.agentPreset;
      }
    } catch (error) {
      safeLog(ctx, 'warn', `computer-use-turbo: preset resolution failed: ${String(error)}`);
    }
    return agentPresetOf(agent);
  }

  /**
   * 判定某个 Agent 是否启用本插件。
   *
   * post-execute、observeUsage、denyTools 与 agent/created 都通过这里判定，保证
   * 空白会话切换 preset 时四处保持一致。
   *
   * @param agent - 调用方 Agent。
   * @returns 是否启用。
   */
  function modeFor(agent) {
    const presets = PRESETS ?? [];
    if (presets.length === 0) return true;
    const preset = presetOf(agent);
    if (preset !== undefined) return presets.includes(preset);
    return false;
  }

  /**
   * 记录一次真实用量，算出本步的缓存命中率，并判断缓存是不是被清空。
   *
   * 本插件不再改写 `reasoningEffort`，所以无法区分「请求头变化」与「服务端侧
   * 失效」；日志如实说明这两种可能，不再宣称可修的客户端原因。
   */
  function recordUsage(state, usage) {
    const read = Number(usage?.cacheReadTokens ?? 0);
    const miss = Number(usage?.inputTokens ?? 0);
    if (!Number.isFinite(read) || !Number.isFinite(miss)) return;
    const totals = state.cacheTotals;
    const previousContext = (totals.lastRead ?? 0) + (totals.lastMiss ?? 0);
    totals.read += read;
    totals.miss += miss;
    totals.steps += 1;
    metrics.cacheRead += read;
    metrics.cacheMiss += miss;
    metrics.cacheSteps += 1;

    const denom = read + miss;
    const noReuse = previousContext > 0 && miss >= previousContext * 0.6;
    if (denom > 0 && noReuse) {
      totals.wipes += 1;
      metrics.cacheWipes += 1;
      safeLog(
        ctx,
        'info',
        `computer-use-turbo: 整段前缀缓存被清空 —— 本步 cacheRead=${read}、未命中=${miss}（命中率 ${((read / denom) * 100).toFixed(1)}%），重算了约 ${miss} token。原因可能是请求头在本步变过（模型 / 工具面 / 设置），也可能是服务端侧缓存失效；本插件不改写请求配置，无法进一步归因。`,
      );
    }
    totals.lastMiss = miss;
    totals.lastRead = read;
  }

  /**
   * 从会话事件流里取 provider 实测用量。
   *
   * 只统计本插件启用（默认 computer-use 预设）的会话，避免标准会话把全局
   * 命中率指标污染掉。
   */
  function observeUsage(session, event) {
    try {
      if (event?.type !== 'assistant/message') return;
      const usage = event.data?.usage;
      if (usage === undefined || usage === null) return;
      const agents = ctx.get?.('agents');
      const sessionId = session?.id;
      if (agents === undefined || sessionId === undefined) return;
      const agent = agents.get(sessionId);
      if (agent === undefined) return;
      if (modeFor(agent) !== true) return;
      const state = stateOf(agent);
      recordUsage(state, usage);
    } catch (error) {
      safeLog(ctx, 'warn', `computer-use-turbo: usage observation failed: ${String(error)}`);
    }
  }

  /** 会话事件：更新跟踪器（step / tool-call / 坐标口径 / 压缩纪元）并观测用量。 */
  function onSessionEvent(session, event) {
    try {
      if (session !== null && typeof session === 'object') {
        const tracker = trackerForSession(session);
        // 实时事件是主来源。只在跟踪器第一次使用时做一次日志回填（热挂载场景），
        // 之后的实时事件直接折叠；同一事件若之后在日志扫描中再次遇到，由
        // applyTrackerEvent 的 WeakSet/seq 去重，不会重复计数。
        if (tracker.log === undefined) {
          try {
            scanSessionLog(session, tracker);
          } catch (error) {
            safeLog(ctx, 'warn', `computer-use-turbo: session log backfill failed: ${String(error)}`);
          }
        }
        applyTrackerEvent(tracker, event);
        const type = event?.type;
        if (
          type === 'turn/start' ||
          type === 'agent-preset/selected' ||
          CONTEXT_RESET_EVENTS.has(type) ||
          COORDINATE_MODE_EVENTS.has(type)
        ) {
          invalidateObservationStateForSession(session);
        }
        if (DENY_TOOLS.length > 0 && type === 'agent-preset/selected') {
          reconcileDenyToolsForAgent(findAgentForSession(session), event?.data?.agentPreset);
        }
      }
    } catch (error) {
      safeLog(ctx, 'warn', `computer-use-turbo: session event tracking failed: ${String(error)}`);
    }
    observeUsage(session, event);
  }

  /** 按 session id 找活 Agent（用于 preset 切换同步 denyTools / 清理状态）。 */
  function findAgentBySessionId(sessionId) {
    if (sessionId === undefined || sessionId === null) return undefined;
    try {
      const agents = ctx.get?.('agents');
      if (agents === undefined || typeof agents.get !== 'function') return undefined;
      const agent = agents.get(sessionId);
      return agent !== null && typeof agent === 'object' ? agent : undefined;
    } catch (error) {
      safeLog(ctx, 'warn', `computer-use-turbo: agent lookup failed: ${String(error)}`);
      return undefined;
    }
  }

  /** 按 session 对象找 Agent：优先弱映射，其次 agents.get(session.id)。 */
  function findAgentForSession(session) {
    if (session === null || typeof session !== 'object') return undefined;
    const mapped = sessionAgents.get(session);
    if (mapped !== undefined) return mapped;
    return findAgentBySessionId(session.id);
  }

  /** 清掉某个会话当前 Agent 的观察作用域状态（preset/坐标口径/压缩变化时）。 */
  function invalidateObservationStateForSession(session) {
    const agent = findAgentForSession(session);
    if (agent === undefined) return;
    const state = states.get(agent);
    if (state !== undefined) resetObservationScope(state);
  }

  /** preset 变化后清理该 Agent 的观察状态，并同步 denyTools 限制。 */
  function reconcileDenyToolsForAgent(agent, agentPreset) {
    if (agent === undefined) return;
    try {
      if (
        agent.session !== null &&
        typeof agent.session === 'object' &&
        typeof agentPreset === 'string' &&
        agentPreset !== ''
      ) {
        sessionAgents.set(agent.session, agent);
        const tracker = trackerForSession(agent.session);
        tracker.agentPreset = agentPreset;
      }
      const state = states.get(agent);
      if (state !== undefined) resetObservationScope(state);
      syncDenyToolsForAgent(agent);
    } catch (error) {
      safeLog(ctx, 'warn', `computer-use-turbo: agent preset change handling failed: ${String(error)}`);
    }
  }

  /**
   * 给一个 Computer Use 会话摘掉 `denyTools` 里点名的工具。
   *
   * DSH 0.3.0-rc.2 的 `tools.restrict({ deny })` 接受任意名字（名字暂时不存在也
   * 合法），所以不存在“未知工具会抛错”的语义；会抛错的情形是非作用域 context、
   * 空 filter，或名字为保留的 PTC 程序入口 `run_code`。逐个提交时只影响它自己。
   * 返回的 disposer 按 agent 保存，在 agent/disposed、preset 切出与插件卸载时释放。
   */
  function applyDenyTools(agent) {
    if (DENY_TOOLS.length === 0) return [];
    const agentCtx = agent?.ctx;
    if (agentCtx === undefined || typeof agentCtx.tools?.restrict !== 'function') return [];
    let installed = agentDenials.get(agent);
    if (installed === undefined) {
      const ref = agent !== null && typeof agent === 'object' && typeof WeakRef === 'function'
        ? new WeakRef(agent)
        : undefined;
      installed = { disposers: new Map(), ref };
      agentDenials.set(agent, installed);
      if (ref !== undefined) trackedAgentRefs.add(ref);
    }
    const applied = [];
    for (const toolName of DENY_TOOLS) {
      if (typeof toolName !== 'string' || toolName === '') continue;
      if (installed.disposers.has(toolName)) continue;
      try {
        const dispose = agentCtx.tools.restrict({ deny: [toolName] });
        if (typeof dispose === 'function') {
          installed.disposers.set(toolName, dispose);
        } else {
          safeLog(ctx, 'warn', `computer-use-turbo: tools.restrict() 未返回 disposer（${toolName}），无法在卸载时释放`);
        }
        applied.push(toolName);
      } catch (error) {
        safeLog(ctx, 'warn', `computer-use-turbo: 无法摘掉工具 ${toolName}: ${String(error)}`);
      }
    }
    if (applied.length > 0 && LOG_SAVINGS) {
      safeLog(
        ctx,
        'info',
        `computer-use-turbo: 已从本会话工具表摘掉 ${applied.length} 个工具（${applied.join(', ')}）；工具表变化会让本会话的 KV 缓存前缀一次性失效。`,
      );
    }
    return applied;
  }

  /** 释放单个 agent 已安装的 denyTools 限制（幂等）。 */
  function releaseAgentDenials(agent) {
    const installed = agentDenials.get(agent);
    if (installed === undefined) return;
    agentDenials.delete(agent);
    if (installed.ref !== undefined) trackedAgentRefs.delete(installed.ref);
    for (const dispose of installed.disposers.values()) {
      try {
        dispose();
      } catch (error) {
        safeLog(ctx, 'warn', `computer-use-turbo: 释放 denyTools 限制失败: ${String(error)}`);
      }
    }
    installed.disposers.clear();
  }

  /** 按当前生效 preset 安装或释放该 agent 的 denyTools 限制。 */
  function syncDenyToolsForAgent(agent) {
    if (DENY_TOOLS.length === 0 || agent === undefined) return;
    if (modeFor(agent) === true) applyDenyTools(agent);
    else releaseAgentDenials(agent);
  }

  /** agent 销毁时无条件清理 session->agent 弱映射、状态与 denyTools 限制。 */
  function cleanupDisposedAgent(agent) {
    if (agent === null || typeof agent !== 'object') return;
    try {
      const session = agent.session;
      if (session !== null && typeof session === 'object') sessionAgents.delete(session);
    } catch (error) {
      safeLog(ctx, 'warn', `computer-use-turbo: sessionAgents cleanup failed: ${String(error)}`);
    }
    states.delete(agent);
    releaseAgentDenials(agent);
  }

  /** 插件卸载时释放仍存活 agent 的 denyTools 限制。 */
  function releaseDenyTools() {
    for (const ref of [...trackedAgentRefs]) {
      const agent = ref.deref();
      if (agent !== undefined) releaseAgentDenials(agent);
    }
    trackedAgentRefs.clear();
    try {
      const agents = ctx.get?.('agents');
      if (agents !== undefined && typeof agents.list === 'function') {
        for (const agent of agents.list()) releaseAgentDenials(agent);
      }
    } catch (error) {
      safeLog(ctx, 'warn', `computer-use-turbo: 卸载时枚举 agent 失败: ${String(error)}`);
    }
  }

  /** 对已经存在的会话补装工具限制（插件晚于 agent 启动时，例如热重载）。 */
  function applyDenyToExistingAgents(agents) {
    if (DENY_TOOLS.length === 0 || agents === undefined || typeof agents.list !== 'function') return;
    try {
      for (const agent of agents.list()) {
        syncDenyToolsForAgent(agent);
      }
    } catch (error) {
      // 列不出来就算了：这只是补装，不是必需路径，但留下 warn 便于诊断。
      safeLog(ctx, 'warn', `computer-use-turbo: 补装已有会话 denyTools 失败: ${String(error)}`);
    }
  }

  if (DENY_TOOLS.length > 0) {
    try {
      ctx.effect(
        () => () => {
          releaseDenyTools();
        },
        'computer-use-turbo.deny-tools',
      );
      ctx.on('agent/created', ({ agent }) => {
        try {
          if (agent !== undefined) syncDenyToolsForAgent(agent);
        } catch (error) {
          safeLog(ctx, 'warn', `computer-use-turbo: denyTools failed: ${String(error)}`);
        }
      });
      ctx.on('agent-preset/selected', (sessionId, agentPreset) => {
        try {
          reconcileDenyToolsForAgent(findAgentBySessionId(sessionId), agentPreset);
        } catch (error) {
          safeLog(ctx, 'warn', `computer-use-turbo: agent-preset/selected handling failed: ${String(error)}`);
        }
      });
      applyDenyToExistingAgents(ctx.get?.('agents'));
    } catch (error) {
      safeLog(ctx, 'warn', `computer-use-turbo: denyTools 注册失败: ${String(error)}`);
    }
  }

  try {
    ctx.on('session/event', onSessionEvent);
  } catch (error) {
    safeLog(ctx, 'warn', `computer-use-turbo: session/event 注册失败: ${String(error)}`);
  }

  try {
    ctx.on('agent/disposed', ({ agent } = {}) => {
      cleanupDisposedAgent(agent);
    });
  } catch (error) {
    safeLog(ctx, 'warn', `computer-use-turbo: agent/disposed 注册失败: ${String(error)}`);
  }

  ctx.on(
    'tools/post-execute',
    async (exec, result, next) => {
      // 必须先让下游决定完，再做自己的转换（与 dsh-spill-policy 同构）。
      const decision = await next();
      try {
        if (decision.kind !== 'accept') return decision;
        // 下游已经用 value 替换了成功结果：content 与 value 互斥，原样放行，
        // 既不能改写 value，也不能附加 content。
        if (Object.prototype.hasOwnProperty.call(decision, 'value')) return decision;
        const agent = exec.agent;
        if (agent === undefined) return decision;
        if (modeFor(agent) === false) return decision;

        const state = stateOf(agent);
        metrics.calls += 1;

        const content = Array.isArray(decision.content) ? decision.content : result?.content;
        if (!Array.isArray(content) || content.length === 0) return decision;
        // 失败结果一个字都不能动：那是模型自我纠错的关键依据。
        if (result?.isError === true) return decision;
        // 富内容块（结构化输出、文件引用）一律不碰。
        if (countRichBlocks(content) > 0) return decision;

        if (isObservation(content) && typeof exec.name === 'string' && OBSERVATION_TOOLS.has(exec.name)) {
          const transformed = await processObservation(agent, exec, content);
          return sameBlocks(transformed.blocks, content)
            ? decision
            : { ...decision, content: transformed.blocks };
        }

        // 非观察结果：可选截断，然后逐字去重。
        const tracker = trackerForState(state, agent);
        syncScope(state, tracker, agent, undefined);
        let current = content;
        if (TEXT_HEAD_CHARS + TEXT_TAIL_CHARS > 0) {
          const capped = capText(current, TEXT_HEAD_CHARS, TEXT_TAIL_CHARS);
          if (capped.truncated) {
            current = capped.blocks;
            metrics.cappedChars += capped.removed;
          }
        }
        if (DEDUPE_TEXT === true) {
          const chars = textLength(current);
          if (chars >= TEXT_MIN_CHARS) {
            const outcome = dedupeByKey(
              current,
              tableFor(state, exec.name),
              // 只对**单块纯文本**去重：多块结果的块边界本身携带信息。
              (blocks) =>
                blocks.length === 1 && blocks[0]?.type === 'text' ? String(blocks[0].text) : undefined,
              { call: exec.name, callId: String(exec.callId ?? '') },
              (previous) => duplicateTextNotice(previous, chars),
            );
            if (outcome.hit) {
              metrics.dedupedTexts += 1;
              metrics.savedChars += chars;
              return { ...decision, content: outcome.blocks };
            }
            current = outcome.blocks;
          }
        }
        return sameBlocks(current, content) ? decision : { ...decision, content: current };
      } catch (error) {
        // 转换失败绝不能让一次成功的工具调用变成错误：原样放行。
        safeLog(ctx, 'warn', `computer-use-turbo: post-execute transform failed: ${String(error)}`);
        return decision;
      }
    },
    // prepend: true 使本监听器位于 waterfall 最外层，并在 next() 之后决策，
    // 因此看到的是**所有下游转换器处理完之后**的最终内容。
    { prepend: true },
  );

  // 卸载时输出一次汇总，便于在 Host 日志里核对实际省量与缓存表现。
  ctx.effect(
    () => () => {
      if (!LOG_SAVINGS) return;
      const denom = metrics.cacheRead + metrics.cacheMiss;
      const hit = denom > 0 ? ((metrics.cacheRead / denom) * 100).toFixed(2) : 'n/a';
      const cache =
        denom > 0
          ? ` 缓存命中率 ${hit}%（实测 ${metrics.cacheRead} 命中 / ${metrics.cacheMiss} 未命中，${metrics.cacheSteps} 步，清空 ${metrics.cacheWipes} 次）。`
          : ' 缓存命中率：本次未采到用量。';
      const detail = VERBOSE
        ? ` [sessions=${metrics.sessions} calls=${metrics.calls} batchObservations=${metrics.batchSteps} droppedImages=${metrics.droppedImages} dedupedImages=${metrics.dedupedImages} dedupedTexts=${metrics.dedupedTexts} cappedChars=${metrics.cappedChars}]`
        : '';
      safeLog(
        ctx,
        'info',
        `computer-use-turbo: released — dropped ${metrics.droppedImages} intermediate screenshot(s), deduped ${metrics.dedupedImages} unchanged frame(s) and ${metrics.dedupedTexts} identical text result(s), ~${Math.round(metrics.savedChars / 4)} tokens saved.${cache}${detail}`,
      );
    },
    'computer-use-turbo.savings-report',
  );

  // 供测试与诊断使用的内部句柄（不进入模型面、不进序列化）。
  Object.defineProperty(apply, '__turbo', {
    configurable: true,
    value: {
      cfg,
      metrics,
      states,
      sessionAgents,
      stateOf,
      modeFor,
      processObservation,
      readBytes,
      tableFor,
      recordUsage,
      observeUsage,
      applyDenyTools,
      hitAreaHint,
      detectCoordinateMode,
      trackerForSession,
    },
    enumerable: false,
  });
}

/**
 * 判断两组内容块是否逐块相同（引用级比较；变换函数不做原地修改）。
 *
 * @param a - 变换后的内容块。
 * @param b - 变换前的内容块。
 * @returns 是否相同。
 */
function sameBlocks(a, b) {
  if (a === b) return true;
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}

/**
 * 安全日志：logger 缺失或抛错都不影响主流程。
 *
 * @param ctx - Cordis 上下文。
 * @param level - 日志级别。
 * @param message - 日志正文。
 */
function safeLog(ctx, level, message) {
  try {
    ctx.logger?.[level]?.(message);
  } catch {
    // 日志失败不是错误。
  }
}

export { Config, resolveConfig };
