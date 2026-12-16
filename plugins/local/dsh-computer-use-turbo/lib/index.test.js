/**
 * dsh-computer-use-turbo 的测试套件。
 *
 * 三层：
 *   A. 纯函数（`content.js` / `config.js`）—— 逐条断言边界与配置校验。
 *   B. 插件装配（mock Cordis 宿主）—— 断言挂在哪些扩展点、返回什么决定、
 *      批处理中间帧/去重引用/点击反馈/用量观测的行为，以及绝不触碰的东西。
 *   C. 真实数据回放 —— 用内嵌的真实点击序列/用量序列核对行为。
 *
 * 运行：node --test lib/index.test.js
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import {
  capText,
  countImages,
  countRichBlocks,
  dedupeByKey,
  imageKey,
  isObservation,
  stripImages,
  textLength,
} from './content.js';
import { CONFIG_DEFAULTS, Config as ConfigFromModule, resolveConfig as resolveConfigFromModule, validateConfig } from './config.js';
import {
  Config,
  agentStepOf,
  apply,
  inject,
  resolveConfig,
} from './index.js';

// ---------------------------------------------------------------------------
// 测试夹具
// ---------------------------------------------------------------------------

/** 造一张观察结果：前台信封文本 + 若干屏幕信封与图片，与 orb 0.3.3 的 observe 输出同构。 */
function observation(frames, coordinateMode = 'millifraction') {
  const blocks = [{ type: 'text', text: '<frontmost_app>Safari</frontmost_app>' }];
  frames.forEach((frame, index) => {
    const envelope =
      coordinateMode === 'pixel'
        ? `<screen_index>${index}</screen_index>\n<coordinate_space>pixels</coordinate_space>\n<attached_size>${frame.width ?? 1280}x${frame.height ?? 800}</attached_size>`
        : `<screen_index>${index}</screen_index>\n<coordinate_space>0-1000</coordinate_space>`;
    blocks.push({ type: 'text', text: envelope });
    blocks.push({
      type: 'image',
      attachment: {
        attachmentId: frame.id,
        mediaType: 'image/png',
        bytes: frame.bytes ?? 100,
        width: frame.width ?? 1280,
        height: frame.height ?? 800,
      },
    });
  });
  return blocks;
}

/** 造一张不含坐标信封的观察结果（用于测试口径兜底/会话事件）。 */
function bareObservation(id) {
  return [
    { type: 'text', text: '<frontmost_app>Safari</frontmost_app>' },
    { type: 'text', text: '<screen_index>0</screen_index>' },
    {
      type: 'image',
      attachment: { attachmentId: id, mediaType: 'image/png', bytes: 100, width: 1280, height: 800 },
    },
  ];
}

function textResult(text) {
  return [{ type: 'text', text }];
}

/**
 * 建一个 mock Cordis 宿主。
 *
 * @param config - 传给 apply 的部分配置。
 * @param options - `{ attachments, agents, agentPresets }` 可选服务桩。
 */
function harness(config = {}, options = {}) {
  const handlers = [];
  const effects = [];
  const logs = [];
  const ctx = {
    on(name, handler, opts) {
      handlers.push({ name, handler, opts });
      return () => {};
    },
    effect(fn) {
      const disposer = fn();
      if (typeof disposer === 'function') effects.push(disposer);
      return () => {};
    },
    get(name) {
      if (name === 'attachments') return options.attachments;
      if (name === 'agents') return options.agents;
      if (name === 'agentPresets') return options.agentPresets;
      return undefined;
    },
    logger: {
      info: (message) => logs.push({ level: 'info', message }),
      warn: (message) => logs.push({ level: 'warn', message }),
      error: (message) => logs.push({ level: 'error', message }),
    },
  };
  apply(ctx, config);
  const find = (name) => {
    const entry = handlers.find((candidate) => candidate.name === name);
    assert.ok(entry, `${name} 必须被注册`);
    return entry;
  };
  const firePost = (exec, result, decision) =>
    find('tools/post-execute').handler(exec, result, async () => decision ?? { kind: 'accept' });
  const fireSessionEvent = (session, event) => {
    const entry = handlers.find((candidate) => candidate.name === 'session/event');
    if (entry === undefined) return undefined;
    return entry.handler(session, event);
  };
  const fireEvent = (name, ...args) => {
    const entry = handlers.find((candidate) => candidate.name === name);
    assert.ok(entry, `${name} 必须被注册`);
    return entry.handler(...args);
  };
  return { ctx, logs, effects, handlers, firePost, fireSessionEvent, fireEvent, turbo: apply.__turbo };
}

/** 造一个 computer-use 会话的 Agent 桩。 */
const cuAgent = (step = 1) => ({
  id: 'session-1',
  session: {
    header: { agentPreset: 'computer-use' },
    log: [
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'step/start', data: { turn: 1, step } },
    ],
  },
});

/** 往会话日志追加一条带 tool-call 顺序的 assistant/message。 */
function addAssistantCalls(agent, step, calls, turn = 1) {
  agent.session.log.push({
    type: 'assistant/message',
    data: {
      turn,
      step,
      message: {
        content: calls.map(([callId, name]) => ({
          type: 'tool-call',
          id: callId,
          name,
          arguments: '{}',
        })),
      },
    },
  });
}

/** 把当前 Agent 推进到下一步（同一 turn）。 */
function advance(agent, step, turn = 1) {
  agent.session.log.push({ type: 'step/start', data: { turn, step } });
}

/** 开启一个新的 turn（step 回到 1）。 */
function newTurn(agent, turn) {
  agent.session.log.push(
    { type: 'turn/start', data: { turn } },
    { type: 'step/start', data: { turn, step: 1 } },
  );
}

const CU = cuAgent();

/** 造一个标准会话的 Agent 桩。 */
const stdAgent = () => ({ id: 'session-2', session: { header: { agentPreset: 'standard' }, log: [] } });

/** 造一个内容寻址的附件服务桩：id → 字节，id 由字节摘要派生。 */
function contentAddressedAttachments() {
  const store = new Map();
  return {
    put(bytes) {
      const id = `sha-${createHash('sha256').update(bytes).digest('hex').slice(0, 16)}`;
      store.set(id, Buffer.from(bytes));
      return id;
    },
    service: {
      async readImage(attachment) {
        const bytes = store.get(attachment?.attachmentId);
        if (bytes === undefined) throw new Error('missing');
        return { data: bytes };
      },
    },
  };
}

/** 判断决定是否改写了内容，返回最终生效的内容块。 */
function effectiveContent(decision, original) {
  return decision.content ?? original;
}

// ---------------------------------------------------------------------------
// A. 纯函数
// ---------------------------------------------------------------------------

describe('A. content.js 纯函数', () => {
  test('textLength 只统计文本块，按码点计数', () => {
    assert.equal(textLength([{ type: 'text', text: '你好' }]), 2);
    assert.equal(textLength([{ type: 'text', text: 'ab' }, { type: 'image' }, { type: 'text', text: 'cd' }]), 4);
    assert.equal(textLength([]), 0);
    assert.equal(textLength([{ type: 'text', text: '👍' }]), 1);
  });

  test('countImages / countRichBlocks / isObservation', () => {
    const obs = observation([{ id: 'a' }, { id: 'b' }]);
    assert.equal(countImages(obs), 2);
    assert.equal(countRichBlocks(obs), 0);
    assert.equal(isObservation(obs), true);
    assert.equal(isObservation(textResult('hi')), false);
    assert.equal(countRichBlocks([{ type: 'text', text: 'x' }, { type: 'structured' }]), 1);
  });

  test('stripImages 从头部丢图，信封文本原样保留', () => {
    const obs = observation([{ id: 'a' }, { id: 'b' }]);
    const kept = stripImages(obs, 1);
    assert.equal(countImages(kept), 1);
    assert.equal(kept[0].text, '<frontmost_app>Safari</frontmost_app>', '信封文本必须保留');
    assert.equal(kept.filter((b) => b.type === 'text').length, 3, '两个屏幕信封 + 一个前台信封');
  });

  test('stripImages(0) 与 stripImages(负数) 都是恒等', () => {
    const obs = observation([{ id: 'a' }]);
    assert.equal(stripImages(obs, 0), obs);
    assert.equal(stripImages(obs, -5), obs);
  });

  test('stripImages 丢图数量超过实际图片数时不报错', () => {
    const obs = observation([{ id: 'a' }]);
    assert.equal(countImages(stripImages(obs, 99)), 0);
  });

  test('dedupeByKey 首次登记、二次命中、键不可用时放行', () => {
    const table = new Map();
    const keyOf = (blocks) => (blocks.length === 1 ? blocks[0].text : undefined);
    const first = dedupeByKey(textResult('same'), table, keyOf, { call: 'read', callId: 'c1' }, () => 'DUP');
    assert.equal(first.hit, false);
    const second = dedupeByKey(textResult('same'), table, keyOf, { call: 'read', callId: 'c2' }, () => 'DUP');
    assert.equal(second.hit, true);
    assert.equal(second.blocks[0].text, 'DUP');
    const multi = dedupeByKey(
      [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }],
      table,
      keyOf,
      {},
      () => 'DUP',
    );
    assert.equal(multi.hit, false, '多块结果不可比对');
  });

  test('capText 预算为 0 时完全不动作', () => {
    const blocks = textResult('x'.repeat(10000));
    const out = capText(blocks, 0, 0);
    assert.equal(out.truncated, false);
    assert.equal(out.removed, 0);
    assert.equal(out.blocks, blocks);
  });

  test('capText 留头留尾并标记裁掉的码点数', () => {
    const out = capText(textResult('A'.repeat(100) + 'M'.repeat(100) + 'Z'.repeat(100)), 10, 10);
    assert.equal(out.truncated, true);
    assert.equal(out.removed, 280);
    assert.ok(out.blocks[0].text.startsWith('A'.repeat(10)));
    assert.ok(out.blocks[0].text.endsWith('Z'.repeat(10)));
    assert.ok(out.blocks[0].text.includes('280 characters trimmed'));
  });

  test('capText 不碰非文本块', () => {
    const blocks = [{ type: 'image', attachment: { attachmentId: 'x' } }, { type: 'text', text: 'y'.repeat(50) }];
    const out = capText(blocks, 5, 5);
    assert.equal(out.blocks[0], blocks[0]);
  });

  test('imageKey 无法取字节且无 id 时返回 undefined', async () => {
    const { key, strict } = await imageKey({ attachment: {} }, async () => undefined);
    assert.equal(key, undefined);
    assert.equal(strict, false);
  });

  test('imageKey 取到字节时用 SHA-256 且标记严格', async () => {
    const bytes = Buffer.from('hello');
    const { key, strict } = await imageKey({ attachment: { attachmentId: 'ignored' } }, async () => bytes);
    assert.equal(strict, true);
    assert.equal(key, `sha256:${createHash('sha256').update(bytes).digest('hex')}`);
  });

  test('imageKey 取不到字节时退到 attachmentId 且标记非严格', async () => {
    const { key, strict } = await imageKey({ attachment: { attachmentId: 'att-1' } }, async () => undefined);
    assert.equal(key, 'attachment:att-1');
    assert.equal(strict, false);
  });
});

describe('A2. 零依赖配置校验（Standard Schema）', () => {
  test('Config 是同步 Standard Schema，默认值与 resolveConfig 一致', () => {
    assert.equal(Config, ConfigFromModule);
    assert.equal(resolveConfig, resolveConfigFromModule);
    assert.equal(Config['~standard'].version, 1);
    assert.equal(typeof Config['~standard'].vendor, 'string');
    const result = Config['~standard'].validate(undefined);
    assert.equal('then' in result, false, '校验必须同步返回');
    assert.deepEqual(result.value, CONFIG_DEFAULTS);
    assert.deepEqual(resolveConfig(undefined), CONFIG_DEFAULTS);
    assert.deepEqual(resolveConfig(null), CONFIG_DEFAULTS);
    assert.deepEqual(Object.keys(result.value).sort(), Object.keys(CONFIG_DEFAULTS).sort());
    assert.deepEqual(Object.keys(CONFIG_DEFAULTS).sort(), [
      'clickFeedback',
      'coordinateSpace',
      'dedupeImages',
      'dedupeText',
      'denyTools',
      'enabled',
      'logSavings',
      'noEffectEscalateAfter',
      'presets',
      'strictImageDedupe',
      'textCapHeadChars',
      'textCapTailChars',
      'textDedupeMinChars',
      'verboseMetrics',
    ]);
  });

  test('默认配置不共享可变数组，未知字段与已移除字段都被拒绝', () => {
    const a = validateConfig({}).value;
    const b = validateConfig({}).value;
    a.presets.push('changed');
    a.denyTools.push('x');
    assert.deepEqual(b.presets, ['computer-use']);
    assert.deepEqual(b.denyTools, []);
    const removed = ['pinReasoningEffort', 'policy', 'discipline', 'trimPrompt', 'imageRetentionWindow'];
    for (const field of removed) {
      const result = validateConfig({ [field]: true });
      assert.ok(result.issues, `${field} 已移除，必须报错`);
      assert.ok(
        result.issues.some((issue) => issue.path?.includes(field) && issue.message.includes('未知配置项')),
        `${field} 的错误应点名该字段：${JSON.stringify(result.issues)}`,
      );
    }
  });

  test('单个字段覆盖不影响其他默认值', () => {
    const cfg = resolveConfig({ dedupeText: false, coordinateSpace: 'pixel' });
    assert.equal(cfg.dedupeText, false);
    assert.equal(cfg.dedupeImages, true);
    assert.equal(cfg.textDedupeMinChars, 512);
    assert.equal(cfg.coordinateSpace, 'pixel');
    assert.equal(Object.hasOwn(cfg, 'imageRetentionWindow'), false);
    assert.equal(Object.hasOwn(cfg, 'pinReasoningEffort'), false);
  });

  test('类型、取值范围与数组元素都逐项校验', () => {
    const cases = [
      [{ enabled: 'yes' }, 'enabled'],
      [{ dedupeImages: 1 }, 'dedupeImages'],
      [{ strictImageDedupe: null }, 'strictImageDedupe'],
      [{ dedupeText: [] }, 'dedupeText'],
      [{ clickFeedback: 'true' }, 'clickFeedback'],
      [{ logSavings: 0 }, 'logSavings'],
      [{ verboseMetrics: {} }, 'verboseMetrics'],
      [{ presets: 'computer-use' }, 'presets'],
      [{ presets: ['computer-use', 2] }, 'presets'],
      [{ denyTools: 'univer_api' }, 'denyTools'],
      [{ denyTools: [1] }, 'denyTools'],
      [{ textDedupeMinChars: 0 }, 'textDedupeMinChars'],
      [{ textDedupeMinChars: 1.5 }, 'textDedupeMinChars'],
      [{ textCapHeadChars: -1 }, 'textCapHeadChars'],
      [{ textCapTailChars: '10' }, 'textCapTailChars'],
      [{ noEffectEscalateAfter: 1 }, 'noEffectEscalateAfter'],
      [{ noEffectEscalateAfter: 2.5 }, 'noEffectEscalateAfter'],
      [{ coordinateSpace: 'pixels' }, 'coordinateSpace'],
    ];
    for (const [raw, field] of cases) {
      const result = validateConfig(raw);
      assert.ok(result.issues, `${JSON.stringify(raw)} 应被拒绝`);
      assert.ok(
        result.issues.some((issue) => issue.path?.includes(field)),
        `${field} 的错误应带路径：${JSON.stringify(result.issues)}`,
      );
    }
    assert.deepEqual(validateConfig([1, 2]).issues[0].path, []);
    assert.ok(validateConfig('nope').issues);
  });

  test('有效取值（含边界）被接受', () => {
    const result = validateConfig({
      enabled: false,
      presets: [],
      dedupeImages: false,
      strictImageDedupe: false,
      dedupeText: false,
      textDedupeMinChars: 1,
      textCapHeadChars: 0,
      textCapTailChars: 10,
      denyTools: ['a'],
      clickFeedback: false,
      noEffectEscalateAfter: 2,
      coordinateSpace: 'millifraction',
      logSavings: false,
      verboseMetrics: true,
    });
    assert.equal(result.issues, undefined);
    assert.equal(result.value.enabled, false);
    assert.deepEqual(result.value.presets, []);
    assert.equal(result.value.noEffectEscalateAfter, 2);
    assert.equal(result.value.coordinateSpace, 'millifraction');
  });

  test('resolveConfig 对非法配置抛出带 issues 的 TypeError', () => {
    assert.throws(
      () => resolveConfig({ pinReasoningEffort: true }),
      (error) => {
        assert.ok(error instanceof TypeError);
        assert.ok(error.message.includes('pinReasoningEffort'));
        assert.ok(Array.isArray(error.issues));
        assert.equal(error.issues[0].path[0], 'pinReasoningEffort');
        return true;
      },
    );
  });
});

// ---------------------------------------------------------------------------
// B. 插件装配
// ---------------------------------------------------------------------------

describe('B1. 插件装配与扩展点', () => {
  test('默认注册 tools/post-execute（prepend）、session/event 与 agent/disposed，不碰已移除的请求/提示钩子', () => {
    const h = harness();
    const names = h.handlers.map((entry) => entry.name).sort();
    assert.deepEqual(names, ['agent/disposed', 'session/event', 'tools/post-execute']);
    const post = h.handlers.find((entry) => entry.name === 'tools/post-execute');
    assert.equal(post.opts?.prepend, true, '必须在 next() 之后决策，才能看到下游转换的最终内容');
    assert.equal(h.handlers.some((entry) => entry.name === 'agent/request'), false, '不再回钉 reasoningEffort');
    assert.equal(h.handlers.some((entry) => entry.name === 'system-prompt/assemble'), false, '不改写系统提示');
    assert.deepEqual(inject, ['tools']);
  });

  test('enabled=false 时一个监听器都不注册', () => {
    const h = harness({ enabled: false });
    assert.equal(h.handlers.length, 0);
    assert.equal(h.effects.length, 0);
  });

  test('presets 为空数组时对每个会话都启用', () => {
    const h = harness({ presets: [] });
    assert.equal(h.turbo.modeFor(stdAgent()), true);
  });

  test('按 agentPreset 判定：命中才启用', () => {
    const h = harness();
    assert.equal(h.turbo.modeFor(cuAgent()), true);
    assert.equal(h.turbo.modeFor(stdAgent()), false);
  });

  test('预设/header 都读不到时保守判为不启用，畸形 Agent 不抛错', () => {
    const h = harness();
    const noPreset = { id: 'x', session: {} };
    assert.equal(h.turbo.modeFor(noPreset), false);
    assert.equal(h.turbo.modeFor(undefined), false);
    assert.equal(h.turbo.modeFor({}), false);
    assert.equal(h.turbo.modeFor({ session: { header: { agentPreset: '' } } }), false);
    assert.equal(h.turbo.modeFor({ get session() { throw new Error('boom'); } }), false);
  });

  test('标准会话的结果一个字都不改', async () => {
    const h = harness();
    const content = observation([{ id: 'a' }]);
    const decision = await h.firePost(
      { name: 'click', callId: 'c1', agent: stdAgent(), arguments: {} },
      { content, isError: false },
    );
    assert.deepEqual(decision, { kind: 'accept' });
  });

  test('无 agent 的调用不处理', async () => {
    const h = harness();
    const content = observation([{ id: 'a' }]);
    const decision = await h.firePost({ name: 'click', callId: 'c1', arguments: {} }, { content, isError: false });
    assert.deepEqual(decision, { kind: 'accept' });
  });

  test('下游返回 block 时原样透传', async () => {
    const h = harness();
    const blocked = { kind: 'block', feedback: 'nope' };
    const decision = await h.firePost(
      { name: 'click', callId: 'c1', agent: cuAgent(), arguments: {} },
      { content: observation([{ id: 'a' }]), isError: false },
      blocked,
    );
    assert.equal(decision, blocked);
  });

  test('失败结果绝不改写，即使截图逐字节相同', async () => {
    const h = harness();
    const attachments = contentAddressedAttachments();
    const id = attachments.put(Buffer.from('png-bytes'));
    const content = observation([{ id }]);
    const agent = cuAgent();
    const exec = (callId) => ({ name: 'click', callId, agent, arguments: {} });
    await h.firePost(exec('c1'), { content, isError: false });
    advance(agent, 2);
    const decision = await h.firePost(exec('c2'), { content, isError: true });
    assert.deepEqual(decision, { kind: 'accept' });
    assert.equal(decision.content, undefined);
  });

  test('富内容块一律不碰', async () => {
    const h = harness();
    const content = [{ type: 'text', text: 'x' }, { type: 'structured', value: { a: 1 } }];
    const decision = await h.firePost(
      { name: 'bash', callId: 'c1', agent: cuAgent(), arguments: {} },
      { content, isError: false },
    );
    assert.deepEqual(decision, { kind: 'accept' });
  });

  test('空内容不处理', async () => {
    const h = harness();
    const decision = await h.firePost(
      { name: 'bash', callId: 'c1', agent: cuAgent(), arguments: {} },
      { content: [], isError: false },
    );
    assert.deepEqual(decision, { kind: 'accept' });
  });

  test('下游已替换 value 时原样返回，不覆盖 value 也不附加 content', async () => {
    const h = harness();
    const structured = { kind: 'accept', value: { ok: true } };
    const decision = await h.firePost(
      { name: 'bash', callId: 'c1', agent: cuAgent(), arguments: {} },
      { content: textResult('payload'.repeat(200)), isError: false },
      structured,
    );
    assert.equal(decision, structured);
    assert.deepEqual(decision.value, { ok: true });
    assert.equal(Object.hasOwn(decision, 'content'), false);
  });

  test('没有任何观察结果时 processObservation 不抛错', async () => {
    const h = harness();
    const agent = cuAgent();
    const out = await h.turbo.processObservation(agent, { name: 'click', callId: 'c' }, textResult('plain'));
    assert.equal(out.kind, 'keep');
    assert.deepEqual(out.blocks, textResult('plain'));
  });

  test('附件服务抛错时退到回退键而不是崩', async () => {
    const h = harness(
      { strictImageDedupe: false },
      { attachments: { async readImage() { throw new Error('io'); } } },
    );
    const decision = await h.firePost(
      { name: 'click', callId: 'c1', agent: cuAgent(), arguments: {} },
      { content: observation([{ id: 'a' }]), isError: false },
    );
    assert.deepEqual(decision, { kind: 'accept' });
  });

  test('内部异常被吞掉并 warn，绝不把成功调用变成失败', async () => {
    const h = harness();
    const agent = {
      id: 'broken',
      session: {
        get header() {
          return { agentPreset: 'computer-use' };
        },
        get log() {
          throw new Error('log exploded');
        },
      },
    };
    const content = observation([{ id: 'a' }]);
    const decision = await h.firePost(
      { name: 'click', callId: 'c1', agent, arguments: {} },
      { content, isError: false },
    );
    assert.deepEqual(decision, { kind: 'accept' });
    assert.ok(
      h.logs.some((entry) => entry.level === 'warn' && entry.message.includes('post-execute transform failed')),
      `应留下 warn 日志：${JSON.stringify(h.logs)}`,
    );
  });

  test('__turbo 句柄存在且不可枚举', () => {
    const h = harness();
    assert.ok(h.turbo);
    assert.equal(Object.keys(apply).includes('__turbo'), false);
  });

  test('卸载时输出汇总日志', () => {
    const h = harness();
    assert.equal(h.effects.length, 1);
    h.effects[0]();
    assert.ok(h.logs.some((entry) => entry.message.includes('computer-use-turbo: released')));
  });

  test('logSavings=false 时卸载不输出', () => {
    const h = harness({ logSavings: false });
    h.effects[0]();
    assert.equal(h.logs.length, 0);
  });

});

// ---------------------------------------------------------------------------
// B2. 批处理中间帧：保留本步最后一张
// ---------------------------------------------------------------------------

describe('B2. 批处理中间帧（保留最后一张）', () => {
  function obsHarness(config = {}) {
    const attachments = contentAddressedAttachments();
    const ids = {
      one: attachments.put(Buffer.from('screen-one')),
      two: attachments.put(Buffer.from('screen-two')),
      three: attachments.put(Buffer.from('screen-three')),
    };
    return { h: harness(config, { attachments: attachments.service }), ids };
  }

  test('单步单动作：第一条观察结果保留图片', async () => {
    const { h, ids } = obsHarness();
    const agent = cuAgent(1);
    addAssistantCalls(agent, 1, [['c1', 'click']]);
    const content = observation([{ id: ids.one }]);
    const decision = await h.firePost(
      { name: 'click', callId: 'c1', agent, arguments: {} },
      { content, isError: false },
    );
    assert.deepEqual(decision, { kind: 'accept' });
    assert.equal(countImages(content), 1);
  });

  test('同一步 3 个动作：前两条中间帧去图，最后一条保留截图', async () => {
    const { h, ids } = obsHarness();
    const agent = cuAgent(1);
    addAssistantCalls(agent, 1, [['c1', 'click'], ['c2', 'click'], ['c3', 'click']]);
    const contents = [
      observation([{ id: ids.one }]),
      observation([{ id: ids.two }]),
      observation([{ id: ids.three }]),
    ];
    const decisions = [];
    for (let i = 0; i < 3; i += 1) {
      decisions.push(
        await h.firePost(
          { name: 'click', callId: `c${i + 1}`, agent, arguments: {} },
          { content: contents[i], isError: false },
        ),
      );
    }
    const first = effectiveContent(decisions[0], contents[0]);
    const second = effectiveContent(decisions[1], contents[1]);
    const third = effectiveContent(decisions[2], contents[2]);
    assert.equal(countImages(first), 0, '第一条应去图');
    assert.equal(countImages(second), 0, '第二条应去图');
    assert.equal(countImages(third), 1, '本步最后一条必须保留截图');
    assert.ok(first.some((b) => b.type === 'text' && b.text.includes('中间动作')), '中间帧必须留下说明');
    assert.ok(first.some((b) => b.type === 'text' && b.text.includes('<frontmost_app>')), '信封文本必须保留');
    assert.equal(h.turbo.metrics.droppedImages, 2);
    assert.equal(h.turbo.metrics.batchSteps, 2);
  });

  test('同一步 2 个动作：第一条去图，第二条保留', async () => {
    const { h, ids } = obsHarness();
    const agent = cuAgent(1);
    addAssistantCalls(agent, 1, [['a', 'click'], ['b', 'scroll']]);
    const first = observation([{ id: ids.one }]);
    const second = observation([{ id: ids.two }]);
    const d1 = await h.firePost({ name: 'click', callId: 'a', agent, arguments: {} }, { content: first, isError: false });
    const d2 = await h.firePost({ name: 'scroll', callId: 'b', agent, arguments: {} }, { content: second, isError: false });
    assert.equal(countImages(effectiveContent(d1, first)), 0);
    assert.equal(countImages(effectiveContent(d2, second)), 1);
  });

  test('后面的调用不是观察工具时（bash / code_agent），前面的截图不被去图', async () => {
    const { h, ids } = obsHarness();
    const agent = cuAgent(1);
    addAssistantCalls(agent, 1, [['c1', 'click'], ['c2', 'bash']]);
    const content = observation([{ id: ids.one }]);
    const decision = await h.firePost(
      { name: 'click', callId: 'c1', agent, arguments: {} },
      { content, isError: false },
    );
    assert.equal(countImages(effectiveContent(decision, content)), 1);
  });

  test('后面的调用是未知工具时保守保留截图', async () => {
    const { h, ids } = obsHarness();
    const agent = cuAgent(1);
    addAssistantCalls(agent, 1, [['c1', 'click'], ['c2', 'mystery_tool']]);
    const content = observation([{ id: ids.one }]);
    const decision = await h.firePost(
      { name: 'click', callId: 'c1', agent, arguments: {} },
      { content, isError: false },
    );
    assert.equal(countImages(effectiveContent(decision, content)), 1);
  });

  test('读不到 assistant tool-call 顺序时不丢任何截图（宁可少省）', async () => {
    const { h, ids } = obsHarness();
    const agent = cuAgent(1); // 只有 step/start，没有 assistant/message
    const first = observation([{ id: ids.one }]);
    const second = observation([{ id: ids.two }]);
    const d1 = await h.firePost({ name: 'click', callId: 'c1', agent, arguments: {} }, { content: first, isError: false });
    const d2 = await h.firePost({ name: 'click', callId: 'c2', agent, arguments: {} }, { content: second, isError: false });
    assert.equal(countImages(effectiveContent(d1, first)), 1);
    assert.equal(countImages(effectiveContent(d2, second)), 1, '没有调用顺序时不能把画面当中间帧丢掉');
  });

  test('当前 callId 不在 assistant 调用列表里时不丢图', async () => {
    const { h, ids } = obsHarness();
    const agent = cuAgent(1);
    addAssistantCalls(agent, 1, [['c1', 'click'], ['c2', 'click']]);
    const content = observation([{ id: ids.one }]);
    const decision = await h.firePost(
      { name: 'click', callId: 'not-in-list', agent, arguments: {} },
      { content, isError: false },
    );
    assert.equal(countImages(effectiveContent(decision, content)), 1);
  });

  test('多屏观察：中间帧的两张图都去，最后一张观察保留全部屏幕图', async () => {
    const { h, ids } = obsHarness();
    const agent = cuAgent(1);
    addAssistantCalls(agent, 1, [['c1', 'click'], ['c2', 'click']]);
    const first = observation([{ id: ids.one }, { id: ids.two }]);
    const second = observation([{ id: ids.three }, { id: ids.one }]);
    const d1 = await h.firePost({ name: 'click', callId: 'c1', agent, arguments: {} }, { content: first, isError: false });
    const d2 = await h.firePost({ name: 'click', callId: 'c2', agent, arguments: {} }, { content: second, isError: false });
    assert.equal(countImages(effectiveContent(d1, first)), 0);
    assert.equal(countImages(effectiveContent(d2, second)), 2);
  });

  test('同一步最后一条观察画面没变：保留截图并追加无效果反馈（不引用被省略的中间帧）', async () => {
    const { h, ids } = obsHarness();
    const agent = cuAgent(1);
    addAssistantCalls(agent, 1, [['c1', 'click'], ['c2', 'click']]);
    const first = observation([{ id: ids.one }]);
    const second = observation([{ id: ids.one }]);
    const d1 = await h.firePost(
      { name: 'click', callId: 'c1', agent, arguments: { position: [10, 10] } },
      { content: first, isError: false },
    );
    const d2 = await h.firePost(
      { name: 'click', callId: 'c2', agent, arguments: { position: [10, 10] } },
      { content: second, isError: false },
    );
    assert.equal(countImages(effectiveContent(d1, first)), 0);
    const result2 = effectiveContent(d2, second);
    assert.equal(countImages(result2), 1, '最后一张必须保留，不能引用被批处理省略的前一帧');
    assert.ok(result2.some((b) => b.type === 'text' && b.text.includes('没有产生任何变化')));
  });

  test('跨步单条观察结果永不丢图', async () => {
    const { h, ids } = obsHarness();
    const agent = cuAgent(1);
    addAssistantCalls(agent, 1, [['c1', 'click']]);
    const first = observation([{ id: ids.one }]);
    const d1 = await h.firePost({ name: 'click', callId: 'c1', agent, arguments: {} }, { content: first, isError: false });
    advance(agent, 2);
    const second = observation([{ id: ids.two }]);
    const d2 = await h.firePost({ name: 'click', callId: 'c2', agent, arguments: {} }, { content: second, isError: false });
    assert.equal(countImages(effectiveContent(d1, first)), 1);
    assert.equal(countImages(effectiveContent(d2, second)), 1);
  });

  test('dedupeImages=false 时批处理仍去中间帧，但不改写最后一张', async () => {
    const { h, ids } = obsHarness({ dedupeImages: false });
    const agent = cuAgent(1);
    addAssistantCalls(agent, 1, [['c1', 'screenshot'], ['c2', 'screenshot']]);
    const first = observation([{ id: ids.one }]);
    const second = observation([{ id: ids.one }]);
    const d1 = await h.firePost({ name: 'screenshot', callId: 'c1', agent, arguments: {} }, { content: first, isError: false });
    const d2 = await h.firePost({ name: 'screenshot', callId: 'c2', agent, arguments: {} }, { content: second, isError: false });
    assert.equal(countImages(effectiveContent(d1, first)), 0);
    assert.equal(countImages(effectiveContent(d2, second)), 1);
    assert.deepEqual(d2, { kind: 'accept' }, '关闭图片去重后最后一张不应被替换');
  });

  test('dedupeImages=false 时 clickFeedback 仍保留并追加文本、不删图', async () => {
    const { h, ids } = obsHarness({ dedupeImages: false });
    const agent = cuAgent(1);
    addAssistantCalls(agent, 1, [['c1', 'click']]);
    const first = observation([{ id: ids.one }]);
    await h.firePost({ name: 'click', callId: 'c1', agent, arguments: { position: [1, 1] } }, { content: first, isError: false });
    advance(agent, 2);
    const second = observation([{ id: ids.one }]);
    const d2 = await h.firePost(
      { name: 'click', callId: 'c2', agent, arguments: { position: [1, 1] } },
      { content: second, isError: false },
    );
    const out = effectiveContent(d2, second);
    assert.equal(countImages(out), 1, '不删图');
    assert.ok(out.some((b) => b.type === 'text' && b.text.includes('没有产生任何变化')));
  });

  test('12 步 × 2 动作回放：每步保留最后一张、中间帧可核对地省下', async () => {
    const attachments = contentAddressedAttachments();
    const realBytes = (seed) => Buffer.alloc(400_000, seed);
    const h = harness({}, { attachments: attachments.service });
    const agent = cuAgent(1);
    let savedImages = 0;
    let lastKept = 0;
    let index = 0;
    for (let step = 1; step <= 12; step += 1) {
      if (step > 1) advance(agent, step);
      addAssistantCalls(agent, step, [
        [`call-${index + 1}`, 'click'],
        [`call-${index + 2}`, 'click'],
      ]);
      for (let action = 0; action < 2; action += 1) {
        index += 1;
        // 每步第一帧换新内容，第二帧内容与第一帧相同（点击未命中控件）。
        const id = attachments.put(realBytes(step));
        const content = observation([{ id }]);
        const decision = await h.firePost(
          { name: 'click', callId: `call-${index}`, agent, arguments: { position: [index, index] } },
          { content, isError: false },
        );
        const out = effectiveContent(decision, content);
        if (countImages(out) === 0) savedImages += 1;
        if (action === 1 && countImages(out) === 1) lastKept += 1;
      }
    }
    assert.ok(savedImages >= 12, `应至少省下 12 张中间帧，实际 ${savedImages}`);
    assert.equal(lastKept, 12, '每一步的最后一张都必须保留');
    assert.ok(h.turbo.metrics.droppedImages >= 12);
    assert.ok(h.turbo.metrics.savedChars > 0);
    assert.ok(Math.round(h.turbo.metrics.savedChars / 4) > 0);
  });
});

// ---------------------------------------------------------------------------
// B3. 逐字节去重（图片 / 文本）与引用安全
// ---------------------------------------------------------------------------

describe('B3. 逐字节去重与引用安全', () => {
  function obsHarness(config = {}) {
    const attachments = contentAddressedAttachments();
    const ids = {
      one: attachments.put(Buffer.from('screen-one')),
      two: attachments.put(Buffer.from('screen-two')),
      three: attachments.put(Buffer.from('screen-three')),
    };
    return { h: harness(config, { attachments: attachments.service }), ids };
  }

  const shot = (callId, agent = CU) => ({ name: 'screenshot', callId, agent, arguments: {} });

  test('连续两步同一屏：第二条用通用“没变化”说明替代，并引用仍在上下文的截图', async () => {
    const { h, ids } = obsHarness();
    const agent = cuAgent(1);
    const first = observation([{ id: ids.one }]);
    await h.firePost(shot('c1', agent), { content: first, isError: false });
    advance(agent, 2);
    const second = observation([{ id: ids.one }]);
    const decision = await h.firePost(shot('c2', agent), { content: second, isError: false });
    assert.equal(countImages(decision.content), 0);
    assert.ok(decision.content.some((b) => b.type === 'text' && b.text.includes('屏幕没有变化')));
  });

  test('只读动作（screenshot）画面相同时，用通用的“没变化”说明而不是点击反馈', async () => {
    const { h, ids } = obsHarness();
    const agent = cuAgent(1);
    await h.firePost(shot('c1', agent), { content: observation([{ id: ids.one }]), isError: false });
    advance(agent, 2);
    const decision = await h.firePost(shot('c2', agent), { content: observation([{ id: ids.one }]), isError: false });
    const text = decision.content.find((b) => b.type === 'text' && b.text.includes('[turbo]')).text;
    assert.ok(/屏幕没有变化/.test(text));
    assert.equal(/命中区/.test(text), false);
  });

  test('逐字节不同但 id 相同的两张图不会被误判（严格模式用字节）', async () => {
    let call = 0;
    const attachments = {
      async readImage() {
        call += 1;
        return { data: Buffer.from(`frame-${call}`) };
      },
    };
    const h = harness({}, { attachments });
    const agent = cuAgent(1);
    const sameId = [{ id: 'identical-looking-id' }];
    await h.firePost(shot('c1', agent), { content: observation(sameId), isError: false });
    advance(agent, 2);
    const decision = await h.firePost(shot('c2', agent), { content: observation(sameId), isError: false });
    assert.deepEqual(decision, { kind: 'accept' });
    assert.equal(
      decision.content?.some((b) => b.type === 'text' && b.text.includes('逐字节相同')) ?? false,
      false,
      '字节不同就不能声称相同',
    );
  });

  test('strictImageDedupe=true 且拿不到字节时不去重', async () => {
    const h = harness({ strictImageDedupe: true });
    const agent = cuAgent(1);
    const content = observation([{ id: 'same-id' }]);
    await h.firePost(shot('c1', agent), { content, isError: false });
    advance(agent, 2);
    const decision = await h.firePost(shot('c2', agent), { content, isError: false });
    assert.deepEqual(decision, { kind: 'accept' });
  });

  test('strictImageDedupe=false 且拿不到字节时可退到 attachmentId 命中', async () => {
    const agent = cuAgent(1);
    const h = harness({ strictImageDedupe: false });
    const content = observation([{ id: 'same-id' }]);
    await h.firePost(shot('c1', agent), { content, isError: false });
    advance(agent, 2);
    await h.firePost(shot('c2', agent), { content: observation([{ id: 'other-id' }]), isError: false });
    advance(agent, 3);
    const decision = await h.firePost(shot('c3', agent), { content, isError: false });
    assert.equal(decision.kind, 'accept');
    assert.ok(Array.isArray(decision.content));
    assert.equal(countImages(decision.content), 0);
    assert.ok(decision.content.some((b) => b.type === 'text' && b.text.includes('逐字节相同')));
  });

  test('同 turn 跨步回到旧屏：命中去重并点名来源 call_id', async () => {
    const { h, ids } = obsHarness();
    const agent = cuAgent(1);
    await h.firePost(shot('call-abc', agent), { content: observation([{ id: ids.one }]), isError: false });
    advance(agent, 2);
    await h.firePost(shot('call-mid', agent), { content: observation([{ id: ids.two }]), isError: false });
    advance(agent, 3);
    const decision = await h.firePost(shot('call-def', agent), { content: observation([{ id: ids.one }]), isError: false });
    const notice = decision.content?.find((b) => b.type === 'text' && b.text.includes('逐字节相同'));
    assert.ok(notice, '同 turn 回到旧画面时应命中跨结果去重');
    assert.ok(notice.text.includes('call-abc'), '说明必须点名来源，模型才能回指');
  });

  test('新 turn 清空去重引用：不引用上一 turn 的截图', async () => {
    const { h, ids } = obsHarness();
    const agent = cuAgent(1);
    await h.firePost(shot('c1', agent), { content: observation([{ id: ids.one }]), isError: false });
    newTurn(agent, 2);
    const content = observation([{ id: ids.one }]);
    const decision = await h.firePost(shot('c2', agent), { content, isError: false });
    assert.deepEqual(decision, { kind: 'accept' }, '新 turn 不引用上一 turn 的图片');
    assert.equal(countImages(content), 1);
  });

  test('压缩事件发生后清空去重引用：不引用可能已被压缩掉的历史结果', async () => {
    const { h, ids } = obsHarness();
    const agent = cuAgent(1);
    await h.firePost(shot('c1', agent), { content: observation([{ id: ids.one }]), isError: false });
    h.fireSessionEvent(agent.session, { type: 'compaction/end', data: {} });
    const content = observation([{ id: ids.one }]);
    const decision = await h.firePost(shot('c2', agent), { content, isError: false });
    assert.deepEqual(decision, { kind: 'accept' });
    assert.equal(countImages(content), 1);
  });

  test('被批处理省略的中间帧不能被当成去重引用：最后一张保留原图', async () => {
    const { h, ids } = obsHarness();
    const agent = cuAgent(1);
    addAssistantCalls(agent, 1, [['c1', 'screenshot'], ['c2', 'screenshot']]);
    const content = observation([{ id: ids.one }]);
    const d1 = await h.firePost(shot('c1', agent), { content, isError: false });
    const d2 = await h.firePost(shot('c2', agent), { content, isError: false });
    assert.equal(countImages(effectiveContent(d1, content)), 0);
    assert.equal(countImages(effectiveContent(d2, content)), 1, '引用的前一帧已被省略，当前图必须保留');
  });

  test('多屏观察只有部分画面相同时只替换相同的那一张，不丢变化的那一张', async () => {
    const { h, ids } = obsHarness();
    const agent = cuAgent(1);
    const first = observation([{ id: ids.one }, { id: ids.two }]);
    await h.firePost(shot('c1', agent), { content: first, isError: false });
    advance(agent, 2);
    const second = observation([{ id: ids.one }, { id: ids.three }]);
    const decision = await h.firePost(shot('c2', agent), { content: second, isError: false });
    assert.equal(countImages(decision.content), 1, '变化的那张图必须保留');
    assert.ok(decision.content.some((b) => b.type === 'image'));
    assert.ok(decision.content.some((b) => b.type === 'text' && b.text.includes('逐字节相同')));
    assert.ok(decision.content.some((b) => b.type === 'text' && b.text.includes('call_id=c1')));
  });

  test('跨 Agent 隔离：另一个会话的相同截图不命中', async () => {
    const { h, ids } = obsHarness();
    const a = cuAgent(1);
    const b = { id: 'other', session: { header: { agentPreset: 'computer-use' }, log: [] } };
    const content = observation([{ id: ids.one }]);
    await h.firePost(shot('c1', a), { content, isError: false });
    const decision = await h.firePost(shot('c2', b), { content, isError: false });
    assert.deepEqual(decision, { kind: 'accept' });
  });

  test('文本结果逐字去重，且有最小长度门槛', async () => {
    const h = harness();
    const agent = cuAgent(1);
    const big = 'payload:'.concat('x'.repeat(800));
    const run = (callId) => ({ name: 'bash', callId, agent, arguments: { command: 'ls' } });
    await h.firePost(run('c1'), { content: textResult(big), isError: false });
    advance(agent, 2);
    const decision = await h.firePost(run('c2'), { content: textResult(big), isError: false });
    assert.equal(decision.kind, 'accept');
    assert.equal(decision.content.length, 1);
    assert.ok(decision.content[0].text.includes('逐字相同'));
    assert.ok(decision.content[0].text.includes('c1'));
    // 短结果不值得一行说明的开销。
    advance(agent, 3);
    await h.firePost(run('c3'), { content: textResult('ok'), isError: false });
    advance(agent, 4);
    const shortDecision = await h.firePost({ name: 'bash', callId: 'c4', agent, arguments: {} }, { content: textResult('ok'), isError: false });
    assert.deepEqual(shortDecision, { kind: 'accept' });
  });

  test('文本内容不同绝不命中', async () => {
    const h = harness();
    const agent = cuAgent(1);
    const run = (callId) => ({ name: 'bash', callId, agent, arguments: {} });
    await h.firePost(run('c1'), { content: textResult('a'.repeat(900)), isError: false });
    advance(agent, 2);
    const decision = await h.firePost(run('c2'), { content: textResult('a'.repeat(899) + 'b'), isError: false });
    assert.deepEqual(decision, { kind: 'accept' });
  });

  test('多块文本结果不参与逐字去重（块边界本身是信息）', async () => {
    const h = harness();
    const agent = cuAgent(1);
    const blocks = [{ type: 'text', text: 'x'.repeat(600) }, { type: 'text', text: 'y'.repeat(600) }];
    const run = (callId) => ({ name: 'bash', callId, agent, arguments: {} });
    await h.firePost(run('c1'), { content: blocks, isError: false });
    advance(agent, 2);
    const decision = await h.firePost(run('c2'), { content: blocks, isError: false });
    assert.deepEqual(decision, { kind: 'accept' });
  });

  test('不同工具的相同文本互不影响', async () => {
    const h = harness();
    const agent = cuAgent(1);
    const text = 'z'.repeat(900);
    await h.firePost({ name: 'bash', callId: 'c1', agent, arguments: {} }, { content: textResult(text), isError: false });
    advance(agent, 2);
    const decision = await h.firePost({ name: 'pwsh', callId: 'c2', agent, arguments: {} }, { content: textResult(text), isError: false });
    assert.deepEqual(decision, { kind: 'accept' });
  });

  test('跨 Agent 隔离：另一个会话的相同文本不命中', async () => {
    const h = harness();
    const text = 'q'.repeat(900);
    await h.firePost({ name: 'bash', callId: 'c1', agent: cuAgent(), arguments: {} }, { content: textResult(text), isError: false });
    const decision = await h.firePost(
      { name: 'bash', callId: 'c2', agent: { id: 'other', session: { header: { agentPreset: 'computer-use' } } }, arguments: {} },
      { content: textResult(text), isError: false },
    );
    assert.deepEqual(decision, { kind: 'accept' });
  });

  test('文本去重也受 turn / 压缩边界限制', async () => {
    const h = harness();
    const agent = cuAgent(1);
    const text = 't'.repeat(900);
    await h.firePost({ name: 'bash', callId: 'c1', agent, arguments: {} }, { content: textResult(text), isError: false });
    newTurn(agent, 2);
    const d1 = await h.firePost({ name: 'bash', callId: 'c2', agent, arguments: {} }, { content: textResult(text), isError: false });
    assert.deepEqual(d1, { kind: 'accept' }, '新 turn 不引用上一 turn 的文本');
    h.fireSessionEvent(agent.session, { type: 'compaction/end', data: {} });
    const d2 = await h.firePost({ name: 'bash', callId: 'c3', agent, arguments: {} }, { content: textResult(text), isError: false });
    assert.deepEqual(d2, { kind: 'accept' }, '压缩后不引用可能已被压缩掉的历史文本');
  });

  test('连续重复文本只引用首次保留的结果', async () => {
    const h = harness();
    const agent = cuAgent(1);
    const text = 'u'.repeat(900);
    const run = (callId) => ({ name: 'bash', callId, agent, arguments: {} });
    await h.firePost(run('c1'), { content: textResult(text), isError: false });
    advance(agent, 2);
    await h.firePost(run('c2'), { content: textResult(text), isError: false });
    advance(agent, 3);
    const d3 = await h.firePost(run('c3'), { content: textResult(text), isError: false });
    assert.ok(d3.content[0].text.includes('c1'));
  });

  test('textCap 打开后超长文本被留头留尾并说明', async () => {
    const h = harness({ textCapHeadChars: 10, textCapTailChars: 10 });
    const decision = await h.firePost(
      { name: 'bash', callId: 'c1', agent: cuAgent(), arguments: {} },
      { content: textResult('H'.repeat(200) + 'T'.repeat(200)), isError: false },
    );
    assert.equal(decision.kind, 'accept');
    assert.ok(decision.content[0].text.includes('characters trimmed'));
    assert.ok(decision.content[0].text.startsWith('H'.repeat(10)));
    assert.ok(h.turbo.metrics.cappedChars > 0);
  });

  test('textCap 默认关闭：超长文本原样放行', async () => {
    const h = harness();
    const long = 'x'.repeat(5000);
    const decision = await h.firePost(
      { name: 'bash', callId: 'c1', agent: cuAgent(), arguments: {} },
      { content: textResult(long), isError: false },
    );
    assert.deepEqual(decision, { kind: 'accept' });
    assert.equal(h.turbo.metrics.cappedChars, 0);
  });

  test('指标会计入图片省量', async () => {
    const { h, ids } = obsHarness();
    const agent = cuAgent(1);
    addAssistantCalls(agent, 1, [['c1', 'click'], ['c2', 'click']]);
    await h.firePost({ name: 'click', callId: 'c1', agent, arguments: {} }, { content: observation([{ id: ids.one }]), isError: false });
    await h.firePost({ name: 'click', callId: 'c2', agent, arguments: {} }, { content: observation([{ id: ids.two }]), isError: false });
    assert.equal(h.turbo.metrics.calls, 2);
    assert.equal(h.turbo.metrics.droppedImages, 1);
    assert.ok(h.turbo.metrics.savedChars > 0);
  });
});

// ---------------------------------------------------------------------------
// B4. clickFeedback / hitAreaHint / 坐标口径
// ---------------------------------------------------------------------------

describe('B4. clickFeedback', () => {
  function fbHarness(config = {}) {
    const attachments = contentAddressedAttachments();
    const agent = cuAgent(1);
    return {
      h: harness(config, { attachments: attachments.service }),
      agent,
      attachments,
      ids: {
        a: attachments.put(Buffer.from('frame-a')),
        b: attachments.put(Buffer.from('frame-b')),
      },
    };
  }

  const obs = (id, mode = 'millifraction') => observation([{ id }], mode);
  const feedbackOf = (decision) => {
    const block = decision.content?.find((b) => b.type === 'text' && b.text.includes('[turbo]'));
    assert.ok(block, `应包含 [turbo] 反馈：${JSON.stringify(decision.content)}`);
    return block.text;
  };

  test('点击后画面没变：反馈点名动作与坐标，并要求改坐标（0–1000 口径）', async () => {
    const { h, agent, ids } = fbHarness();
    const run = (callId) => ({ name: 'click', callId, agent, arguments: { position: [235, 891] } });
    await h.firePost(run('c1'), { content: obs(ids.a), isError: false });
    const d = await h.firePost(run('c2'), { content: obs(ids.a), isError: false });
    const text = feedbackOf(d);
    assert.ok(text.includes('click [235, 891]'), `必须点名动作与坐标：${text}`);
    assert.ok(/没有产生任何变化/.test(text));
    assert.ok(/命中区/.test(text));
    assert.ok(/10–20 个单位/.test(text), `0–1000 口径应使用“单位”而非像素：${text}`);
    assert.ok(/不要重复同一个坐标/.test(text));
  });

  test('像素口径下偏移措辞使用像素', async () => {
    const { h, agent, ids } = fbHarness();
    const run = (callId) => ({ name: 'click', callId, agent, arguments: { position: [235, 891] } });
    await h.firePost(run('c1'), { content: obs(ids.a, 'pixel'), isError: false });
    const d = await h.firePost(run('c2'), { content: obs(ids.a, 'pixel'), isError: false });
    const text = feedbackOf(d);
    assert.ok(/10–20 像素/.test(text), `pixel 口径应保留像素措辞：${text}`);
  });

  test('同一坐标第二次无效果：点名“第 2 次”', async () => {
    const { h, agent, ids } = fbHarness();
    const run = (callId) => ({ name: 'click', callId, agent, arguments: { position: [235, 891] } });
    await h.firePost(run('c1'), { content: obs(ids.a), isError: false });
    await h.firePost(run('c2'), { content: obs(ids.a), isError: false });
    const d = await h.firePost(run('c3'), { content: obs(ids.a), isError: false });
    assert.ok(/第 2 次没有效果/.test(feedbackOf(d)));
  });

  test('连续 3 次无效果：升级为「停止逐点尝试、改用键盘」', async () => {
    const { h, agent, ids } = fbHarness();
    const ys = [891, 985, 1079];
    let last;
    await h.firePost(
      { name: 'click', callId: 'c0', agent, arguments: { position: [235, 700] } },
      { content: obs(ids.a), isError: false },
    );
    for (let i = 0; i < ys.length; i += 1) {
      last = await h.firePost(
        { name: 'click', callId: `c${i + 1}`, agent, arguments: { position: [235, ys[i]] } },
        { content: obs(ids.a), isError: false },
      );
    }
    const text = feedbackOf(last);
    assert.ok(/连续 3 次/.test(text));
    assert.ok(/键盘/.test(text));
    assert.ok(/Tab/.test(text));
    assert.ok(/不要在原地小幅挪动反复重试/.test(text));
  });

  test('noEffectEscalateAfter 配置生效（4 次才升级）', async () => {
    const { h, agent, ids } = fbHarness({ noEffectEscalateAfter: 4 });
    const click = (callId, x) => ({ name: 'click', callId, agent, arguments: { position: [x, 500] } });
    await h.firePost(click('c0', 10), { content: obs(ids.a), isError: false });
    let third;
    for (let i = 1; i <= 3; i += 1) {
      third = await h.firePost(click(`c${i}`, 10 + i), { content: obs(ids.a), isError: false });
    }
    assert.equal(/连续 \d+ 次/.test(feedbackOf(third)), false, '第 3 次还不应升级');
    const fourth = await h.firePost(click('c4', 99), { content: obs(ids.a), isError: false });
    assert.ok(/连续 4 次/.test(feedbackOf(fourth)), '第 4 次应升级');
  });

  test('动作产生变化后，连续计数归零', async () => {
    const { h, agent, ids } = fbHarness();
    const noop = (callId) => ({ name: 'click', callId, agent, arguments: { position: [1, 1] } });
    const work = (callId) => ({ name: 'click', callId, agent, arguments: { position: [2, 2] } });
    await h.firePost(noop('c1'), { content: obs(ids.a), isError: false });
    await h.firePost(noop('c2'), { content: obs(ids.a), isError: false });
    await h.firePost(work('c3'), { content: obs(ids.b), isError: false });
    const d = await h.firePost(noop('c4'), { content: obs(ids.b), isError: false });
    assert.equal(/连续 \d+ 次/.test(feedbackOf(d)), false, '清零后不应再报连续无效果');
  });

  test('变化后的画面命中旧图去重时，连续无效果计数也必须清零', async () => {
    const { h, agent, ids } = fbHarness();
    await h.firePost({ name: 'screenshot', callId: 's0', agent, arguments: {} }, { content: obs(ids.a), isError: false });
    advance(agent, 2);
    await h.firePost({ name: 'click', callId: 's1', agent, arguments: { position: [10, 10] } }, { content: obs(ids.b), isError: false });
    advance(agent, 3);
    const noEffect1 = await h.firePost({ name: 'click', callId: 's2', agent, arguments: { position: [10, 10] } }, { content: obs(ids.b), isError: false });
    assert.ok(/没有产生任何变化/.test(feedbackOf(noEffect1)));
    advance(agent, 4);
    // 回到之前保留过的画面 A：变化触发跨结果去重（kind=duplicate），但画面确实变了，计数必须归零。
    await h.firePost({ name: 'click', callId: 's3', agent, arguments: { position: [20, 20] } }, { content: obs(ids.a), isError: false });
    advance(agent, 5);
    await h.firePost({ name: 'click', callId: 's4', agent, arguments: { position: [20, 20] } }, { content: obs(ids.a), isError: false });
    advance(agent, 6);
    const last = await h.firePost({ name: 'click', callId: 's5', agent, arguments: { position: [20, 20] } }, { content: obs(ids.a), isError: false });
    const text = feedbackOf(last);
    assert.ok(/第 2 次没有效果/.test(text), `应为第 2 次：${text}`);
    assert.equal(/连续 \d+ 次/.test(text), false, '回到旧屏也是画面变化，连续计数应归零');
  });

  test('只读动作不触发点击反馈', async () => {
    const { h, agent, ids } = fbHarness();
    const run = (callId) => ({ name: 'screenshot', callId, agent, arguments: {} });
    await h.firePost(run('c1'), { content: obs(ids.a), isError: false });
    const d = await h.firePost(run('c2'), { content: obs(ids.a), isError: false });
    const text = feedbackOf(d);
    assert.equal(/命中区/.test(text), false);
    assert.ok(/屏幕没有变化/.test(text));
  });

  test('clickFeedback=false 时退回通用说明', async () => {
    const { h, agent, ids } = fbHarness({ clickFeedback: false });
    const run = (callId) => ({ name: 'click', callId, agent, arguments: { position: [5, 5] } });
    await h.firePost(run('c1'), { content: obs(ids.a), isError: false });
    const d = await h.firePost(run('c2'), { content: obs(ids.a), isError: false });
    const text = feedbackOf(d);
    assert.ok(/屏幕没有变化/.test(text));
    assert.equal(/命中区/.test(text), false);
  });

  test('坐标缺失（如 hotkey）也能点名动作', async () => {
    const { h, agent, ids } = fbHarness();
    const run = (callId) => ({ name: 'hotkey', callId, agent, arguments: { keys: ['tab'] } });
    await h.firePost(run('c1'), { content: obs(ids.a), isError: false });
    const d = await h.firePost(run('c2'), { content: obs(ids.a), isError: false });
    assert.ok(feedbackOf(d).includes('[turbo] hotkey'));
  });

  test('hitAreaHint：同行有别的 x 生效过时给出具体修正（两种口径）', () => {
    const h = harness();
    const history = [{ x: 235, y: 880, ok: true }, { x: 500, y: 883, ok: false }];
    for (const mode of ['pixel', 'millifraction']) {
      const hint = h.turbo.hitAreaHint(history, 500, 890, mode);
      assert.ok(hint, `应给出修正建议（${mode}）`);
      assert.ok(hint.includes('x≈235'));
      assert.ok(hint.includes('x=500'));
      assert.ok(/可点区域/.test(hint));
    }
  });

  test('hitAreaHint 阈值按坐标口径换算（像素 80 / 0–1000 的 100）', () => {
    const h = harness();
    const history = [{ x: 235, y: 880, ok: true }];
    // y 差 85：像素口径超出 80，0–1000 口径仍在 100 以内。
    assert.equal(h.turbo.hitAreaHint(history, 500, 965, 'pixel'), undefined);
    assert.ok(h.turbo.hitAreaHint(history, 500, 965, 'millifraction'));
    // x 差 35：像素口径算“相近”（<40），0–1000 口径不算（<31）。
    const nearX = [{ x: 500, y: 880, ok: true }];
    assert.equal(h.turbo.hitAreaHint(nearX, 535, 880, 'pixel'), undefined);
    assert.ok(h.turbo.hitAreaHint(nearX, 535, 880, 'millifraction'));
  });

  test('hitAreaHint：跨行 / 已有相近成功 x / 没有成功记录时不瞎猜', () => {
    const h = harness();
    assert.equal(h.turbo.hitAreaHint([{ x: 235, y: 300, ok: true }], 500, 1100, 'pixel'), undefined);
    assert.equal(h.turbo.hitAreaHint([{ x: 505, y: 890, ok: true }], 500, 890, 'millifraction'), undefined);
    assert.equal(h.turbo.hitAreaHint([{ x: 500, y: 890, ok: false }], 500, 890), undefined);
    assert.equal(h.turbo.hitAreaHint([], 500, 890), undefined);
  });

  test('真实路径：无效果点击拿到同行的像素口径 x 修正', async () => {
    const { h, agent, ids } = fbHarness();
    const obsOf = (id) => obs(id, 'pixel');
    await h.firePost(
      { name: 'click', callId: 's1', agent, arguments: { position: [235, 886] } },
      { content: obsOf(ids.a), isError: false },
    );
    advance(agent, 2);
    // 第二步画面从 A 变到 B，这一步的成功点击才可记入 clickHistory。
    await h.firePost(
      { name: 'click', callId: 's2', agent, arguments: { position: [235, 886] } },
      { content: obsOf(ids.b), isError: false },
    );
    advance(agent, 3);
    const d = await h.firePost(
      { name: 'click', callId: 's3', agent, arguments: { position: [500, 890] } },
      { content: obsOf(ids.b), isError: false },
    );
    assert.ok(/x≈235/.test(feedbackOf(d)));
  });

  test('坐标口径可从会话事件自动识别（观察信封缺失时）', async () => {
    const { h, agent, attachments } = fbHarness();
    const id = attachments.put(Buffer.from('bare-frame'));
    h.fireSessionEvent(agent.session, { type: 'plugin:computer-use/coordinate-mode', data: { mode: 'pixel' } });
    const bare = bareObservation(id);
    await h.firePost({ name: 'hotkey', callId: 'c1', agent, arguments: {} }, { content: bare, isError: false });
    advance(agent, 2);
    const d = await h.firePost({ name: 'hotkey', callId: 'c2', agent, arguments: {} }, { content: bareObservation(id), isError: false });
    assert.ok(/10–20 像素/.test(feedbackOf(d)));
  });

  test('coordinateSpace 可显式覆盖自动识别', async () => {
    const { h, agent, ids } = fbHarness({ coordinateSpace: 'pixel' });
    const run = (callId) => ({ name: 'click', callId, agent, arguments: { position: [235, 891] } });
    await h.firePost(run('c1'), { content: obs(ids.a), isError: false });
    const d = await h.firePost(run('c2'), { content: obs(ids.a), isError: false });
    assert.ok(/10–20 像素/.test(feedbackOf(d)), '显式 pixel 覆盖 0–1000 信封');
  });
});

// ---------------------------------------------------------------------------
// B5. denyTools
// ---------------------------------------------------------------------------

describe('B5. denyTools', () => {
  function agentWithRegistry() {
    const applied = [];
    const disposed = [];
    const agent = {
      id: 'session-1',
      session: { header: { agentPreset: 'computer-use' }, log: [] },
    };
    agent.ctx = {
      tools: {
        restrict(filter) {
          const name = filter?.deny?.[0];
          if (typeof name !== 'string' || name === '') throw new Error('tools.restrict() requires a deny name');
          applied.push(name);
          return () => {
            const index = applied.indexOf(name);
            if (index !== -1) applied.splice(index, 1);
            disposed.push(name);
          };
        },
      },
    };
    return { agent, applied, disposed };
  }

  test('逐个摘掉点名的工具，且每个工具各提交一次', () => {
    const h = harness({ denyTools: ['univer_api', 'univer_execute'] });
    const { agent, applied } = agentWithRegistry();
    const done = h.turbo.applyDenyTools(agent);
    assert.deepEqual(done, ['univer_api', 'univer_execute']);
    assert.deepEqual(applied, ['univer_api', 'univer_execute']);
  });

  test('DSH deny 语义下未知工具名也合法：静默接受，不抛错也不 warn', () => {
    const h = harness({ denyTools: ['univer_api', 'typo_does_not_exist', 'univer_lint'] });
    const { agent, applied } = agentWithRegistry();
    const done = h.turbo.applyDenyTools(agent);
    assert.deepEqual(done, ['univer_api', 'typo_does_not_exist', 'univer_lint']);
    assert.deepEqual(applied, ['univer_api', 'typo_does_not_exist', 'univer_lint']);
    assert.equal(h.logs.some((entry) => entry.level === 'warn'), false);
  });

  test('restrict 真实抛错时只跳过该工具并 warn', () => {
    const h = harness({ denyTools: ['bad_tool', 'good_tool'] });
    const applied = [];
    const agent = {
      id: 'session-1',
      session: { header: { agentPreset: 'computer-use' }, log: [] },
      ctx: {
        tools: {
          restrict(filter) {
            const name = filter.deny[0];
            if (name === 'bad_tool') throw new Error('restrict failed');
            applied.push(name);
            return () => {};
          },
        },
      },
    };
    assert.deepEqual(h.turbo.applyDenyTools(agent), ['good_tool']);
    assert.deepEqual(applied, ['good_tool']);
    assert.ok(h.logs.some((entry) => entry.level === 'warn' && entry.message.includes('bad_tool')));
  });

  test('重复调用 applyDenyTools 不会重复安装同一个工具限制', () => {
    const h = harness({ denyTools: ['univer_api'] });
    const { agent, applied } = agentWithRegistry();
    assert.deepEqual(h.turbo.applyDenyTools(agent), ['univer_api']);
    assert.deepEqual(h.turbo.applyDenyTools(agent), []);
    assert.deepEqual(applied, ['univer_api']);
  });

  test('不配置时一个工具都不摘，也不注册 agent/created', () => {
    const h = harness();
    assert.deepEqual(h.turbo.cfg.denyTools, []);
    const { agent, applied } = agentWithRegistry();
    assert.deepEqual(h.turbo.applyDenyTools(agent), []);
    assert.deepEqual(applied, []);
    assert.equal(h.handlers.some((entry) => entry.name === 'agent/created'), false);
  });

  test('配置了才注册 agent/created，并且只对 Computer Use 会话动手', () => {
    const h = harness({ denyTools: ['univer_api'] });
    const created = h.handlers.find((entry) => entry.name === 'agent/created');
    assert.ok(created);
    const cu = agentWithRegistry();
    created.handler({ agent: cu.agent });
    assert.deepEqual(cu.applied, ['univer_api']);
    const std = agentWithRegistry();
    std.agent.session.header.agentPreset = 'standard';
    created.handler({ agent: std.agent });
    assert.deepEqual(std.applied, []);
  });

  test('agent.ctx 缺失或形状不对时不崩', () => {
    const h = harness({ denyTools: ['univer_api'] });
    assert.deepEqual(h.turbo.applyDenyTools({ id: 'x', session: {} }), []);
    assert.deepEqual(h.turbo.applyDenyTools(undefined), []);
    assert.deepEqual(h.turbo.applyDenyTools({ ctx: { tools: {} } }), []);
  });

  test('补装已存在的会话，但列不出来时静默跳过', () => {
    const a = agentWithRegistry();
    const h = harness({ denyTools: ['univer_api'] }, { agents: { list: () => [a.agent] } });
    assert.deepEqual(a.applied, ['univer_api']);
    assert.doesNotThrow(() => harness({ denyTools: ['univer_api'] }));
  });

  test('摘工具会写一条日志，说明缓存会一次性失效', () => {
    const h = harness({ denyTools: ['univer_api'] });
    const { agent } = agentWithRegistry();
    h.turbo.applyDenyTools(agent);
    const line = h.logs.find((entry) => entry.message.includes('摘掉'));
    assert.ok(line);
    assert.ok(line.message.includes('缓存'));
  });

  test('插件的 EFFECT 清理会释放 applyDenyToExistingAgents 与 agent/created 装上的限制', () => {
    const existing = agentWithRegistry();
    const created = agentWithRegistry();
    const h = harness(
      { denyTools: ['univer_api'] },
      { agents: { list: () => [existing.agent] } },
    );
    assert.deepEqual(existing.applied, ['univer_api']);
    const createdHandler = h.handlers.find((entry) => entry.name === 'agent/created');
    createdHandler.handler({ agent: created.agent });
    assert.deepEqual(created.applied, ['univer_api']);
    for (const dispose of h.effects) dispose();
    assert.deepEqual(existing.applied, [], '补装到已有会话的限制应随卸载释放');
    assert.deepEqual(created.applied, [], 'agent/created 安装的限制应随卸载释放');
  });

  test('agent-preset/selected 切换进/切出 CU 时幂等安装/释放 denyTools', () => {
    const { agent, applied, disposed } = agentWithRegistry();
    agent.id = 'session-switch';
    const h = harness(
      { denyTools: ['univer_api'] },
      { agents: { get: (id) => (id === agent.id ? agent : undefined), list: () => [] } },
    );
    assert.ok(h.handlers.some((entry) => entry.name === 'agent-preset/selected'));
    assert.ok(h.handlers.some((entry) => entry.name === 'agent/disposed'));
    h.fireEvent('agent/created', { agent });
    assert.deepEqual(applied, ['univer_api']);

    // 全局事件真实形状：(sessionId, agentPreset)
    h.fireEvent('agent-preset/selected', agent.id, 'standard');
    assert.deepEqual(applied, [], '切出 CU 应释放限制');
    assert.deepEqual(disposed, ['univer_api']);
    h.fireEvent('agent-preset/selected', agent.id, 'standard');
    assert.deepEqual(disposed, ['univer_api'], '重复切出应幂等');

    h.fireEvent('agent-preset/selected', agent.id, 'computer-use');
    assert.deepEqual(applied, ['univer_api'], '切回 CU 应重新安装限制');

    // session/event 路径同样生效
    h.fireSessionEvent(agent.session, {
      type: 'agent-preset/selected',
      data: { agentPreset: 'standard' },
    });
    assert.deepEqual(applied, []);
    assert.deepEqual(disposed, ['univer_api', 'univer_api']);
  });

  test('agent/disposed 释放该 agent 的 denyTools disposer（幂等）', () => {
    const { agent, applied, disposed } = agentWithRegistry();
    const h = harness({ denyTools: ['univer_api'] });
    h.fireEvent('agent/created', { agent });
    assert.deepEqual(applied, ['univer_api']);
    h.fireEvent('agent/disposed', { agent });
    assert.deepEqual(applied, []);
    assert.deepEqual(disposed, ['univer_api']);
    h.fireEvent('agent/disposed', { agent });
    assert.deepEqual(disposed, ['univer_api'], 'agent/disposed 重复触发不应重复释放');
  });
});

// ---------------------------------------------------------------------------
// B6. 缓存用量观测（只统计 Computer Use 会话）
// ---------------------------------------------------------------------------

describe('B6. 缓存命中率观测', () => {
  function liveHarness(config = {}, agent = cuAgent()) {
    const agents = { get: (id) => (id === agent.id ? agent : undefined) };
    return { h: harness(config, { agents }), agent };
  }

  const usageEvent = (usage) => ({ type: 'assistant/message', data: { usage } });

  test('用量被累计，并算得出命中率', () => {
    const { h, agent } = liveHarness();
    h.fireSessionEvent({ id: agent.id }, usageEvent({ cacheReadTokens: 9000, inputTokens: 1000, outputTokens: 10 }));
    h.fireSessionEvent({ id: agent.id }, usageEvent({ cacheReadTokens: 9000, inputTokens: 1000, outputTokens: 10 }));
    assert.equal(h.turbo.metrics.cacheRead, 18000);
    assert.equal(h.turbo.metrics.cacheMiss, 2000);
    assert.equal(h.turbo.metrics.cacheSteps, 2);
  });

  test('只统计 computer-use 会话：标准会话的用量不进入指标', () => {
    const cu = cuAgent();
    const std = stdAgent();
    const agents = { get: (id) => (id === cu.id ? cu : id === std.id ? std : undefined) };
    const h = harness({}, { agents });
    h.fireSessionEvent({ id: std.id }, usageEvent({ cacheReadTokens: 9000, inputTokens: 1000 }));
    assert.equal(h.turbo.metrics.cacheSteps, 0, '标准会话不应被统计');
    h.fireSessionEvent({ id: cu.id }, usageEvent({ cacheReadTokens: 9000, inputTokens: 1000 }));
    assert.equal(h.turbo.metrics.cacheSteps, 1);
    assert.equal(h.turbo.metrics.cacheRead, 9000);
  });

  test('整段清空被识别：未命中量级 ≈ 上一步整段上下文', () => {
    const { h, agent } = liveHarness();
    h.fireSessionEvent({ id: agent.id }, usageEvent({ cacheReadTokens: 71000, inputTokens: 700 }));
    assert.equal(h.turbo.metrics.cacheWipes, 0);
    h.fireSessionEvent({ id: agent.id }, usageEvent({ cacheReadTokens: 0, inputTokens: 72000 }));
    assert.equal(h.turbo.metrics.cacheWipes, 1);
    assert.ok(h.logs.some((entry) => entry.message.includes('整段前缀缓存被清空')));
  });

  test('增长型的大未命中不算清空（避免误报）', () => {
    const { h, agent } = liveHarness();
    h.fireSessionEvent({ id: agent.id }, usageEvent({ cacheReadTokens: 71000, inputTokens: 700 }));
    h.fireSessionEvent({ id: agent.id }, usageEvent({ cacheReadTokens: 75000, inputTokens: 4000 }));
    assert.equal(h.turbo.metrics.cacheWipes, 0);
  });

  test('首步没有可比基线，不报清空', () => {
    const { h, agent } = liveHarness();
    h.fireSessionEvent({ id: agent.id }, usageEvent({ cacheReadTokens: 0, inputTokens: 7988 }));
    assert.equal(h.turbo.metrics.cacheWipes, 0);
  });

  test('拿不到活 Agent 时静默略过', () => {
    const { h } = liveHarness();
    h.fireSessionEvent({ id: 'unknown' }, usageEvent({ cacheReadTokens: 1, inputTokens: 1 }));
    assert.equal(h.turbo.metrics.cacheSteps, 0);
  });

  test('畸形用量不会污染统计，也不会崩', () => {
    const { h, agent } = liveHarness();
    h.fireSessionEvent({ id: agent.id }, usageEvent(undefined));
    h.fireSessionEvent({ id: agent.id }, usageEvent({ cacheReadTokens: 'x', inputTokens: null }));
    h.fireSessionEvent({ id: agent.id }, { type: 'tool/call', data: {} });
    h.fireSessionEvent({ id: agent.id }, undefined);
    assert.equal(h.turbo.metrics.cacheSteps, 0);
  });

  test('卸载日志里带上实测命中率', () => {
    const { h, agent } = liveHarness();
    h.fireSessionEvent({ id: agent.id }, usageEvent({ cacheReadTokens: 9000, inputTokens: 1000 }));
    h.fireSessionEvent({ id: agent.id }, usageEvent({ cacheReadTokens: 9000, inputTokens: 1000 }));
    h.effects[0]();
    const line = h.logs.find((entry) => entry.message.includes('released'));
    assert.ok(line);
    assert.ok(line.message.includes('90.00%'));
  });
});

// ---------------------------------------------------------------------------
// B7. 步号读取与增量会话跟踪
// ---------------------------------------------------------------------------

describe('B7. 步号与增量会话跟踪', () => {
  test('步号从 session.log 的 step/start 事件读出（真实形状）', () => {
    const agent = {
      session: {
        header: { agentPreset: 'computer-use' },
        log: [
          { type: 'turn/start', data: { turn: 1 } },
          { type: 'step/start', data: { turn: 1, step: 1 } },
          { type: 'tool/call', data: { name: 'click' } },
          { type: 'step/start', data: { turn: 1, step: 2 } },
          { type: 'assistant/message', data: {} },
        ],
      },
    };
    assert.equal(agentStepOf(agent), 2);
  });

  test('对照真实会话日志形状：预设与步号都能读出来', () => {
    const header = {
      type: 'session',
      version: 4,
      id: 'session-x',
      createdAt: 1,
      cwd: '/tmp',
      isSeeded: false,
      delegationDepth: 0,
      agentPreset: 'computer-use',
    };
    const events = [
      { type: 'turn/start', seq: 8, data: { turn: 1 } },
      { type: 'step/start', seq: 10, data: { turn: 1, step: 1 } },
      { type: 'tool/call', seq: 23, data: { name: 'load_workspace_dependencies' } },
      { type: 'step/start', seq: 28, data: { turn: 1, step: 2 } },
      { type: 'step/start', seq: 46, data: { turn: 1, step: 3 } },
    ];
    const agent = { id: header.id, session: { header, log: events } };
    assert.equal(harness().turbo.modeFor(agent), true, '没有 agentPresets 服务时回退 header');
    assert.equal(agentStepOf(agent), 3);
    assert.equal(Object.hasOwn(header, 'step'), false);
    assert.equal(Object.hasOwn(header, 'turn'), false);
  });

  test('畸形或缺失的会话日志不会让步号判定崩掉', () => {
    assert.equal(agentStepOf(undefined), undefined);
    assert.equal(agentStepOf({}), undefined);
    assert.equal(agentStepOf({ session: {} }), undefined);
    assert.equal(agentStepOf({ session: { log: [] } }), undefined);
    assert.equal(
      agentStepOf({
        session: { log: [{ type: 'step/start', data: { step: 'x' } }, { type: 'step/start' }, null, 7] },
      }),
      undefined,
    );
  });

  test('agentStepOf 传入 cache 时只增量扫描新事件', () => {
    const base = [
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'step/start', data: { turn: 1, step: 1 } },
    ];
    let oldReads = 0;
    const log = new Proxy(base, {
      get(target, prop, receiver) {
        if (prop === 'length') return target.length;
        if (typeof prop === 'string' && /^\d+$/.test(prop)) {
          if (Number(prop) < 2) oldReads += 1;
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const agent = { id: 'incremental', session: { header: { agentPreset: 'computer-use' }, log } };
    const cache = {};
    assert.equal(agentStepOf(agent, cache), 1);
    assert.equal(cache.logIndex, 2);
    assert.equal(oldReads, 2);
    oldReads = 0;
    base.push({ type: 'step/start', data: { turn: 1, step: 2 } });
    assert.equal(agentStepOf(agent, cache), 2);
    assert.equal(cache.logIndex, 3);
    assert.equal(oldReads, 0, '增量缓存不应重新读取旧事件');
  });

  test('插件内部增量跟踪 session/event 里的 step 与 tool-call 顺序', async () => {
    const attachments = contentAddressedAttachments();
    const h = harness({}, { attachments: attachments.service });
    const agent = cuAgent(1);
    const one = attachments.put(Buffer.from('one'));
    const two = attachments.put(Buffer.from('two'));
    const first = observation([{ id: one }]);
    // 先用一次普通文本结果同步日志索引，再通过 session/event 补入 assistant/message
    // （不写进 log，验证实时事件路径也能工作）。
    await h.firePost(
      { name: 'bash', callId: 'pre', agent, arguments: {} },
      { content: textResult('warming'), isError: false },
    );
    h.fireSessionEvent(agent.session, {
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 1,
        message: {
          content: [
            { type: 'tool-call', id: 'c1', name: 'click', arguments: '{}' },
            { type: 'tool-call', id: 'c2', name: 'click', arguments: '{}' },
          ],
        },
      },
    });
    const d1 = await h.firePost({ name: 'click', callId: 'c1', agent, arguments: {} }, { content: first, isError: false });
    assert.equal(countImages(effectiveContent(d1, first)), 0, '通过 session/event 得知后面还有观察调用');
    const second = observation([{ id: two }]);
    const d2 = await h.firePost({ name: 'click', callId: 'c2', agent, arguments: {} }, { content: second, isError: false });
    assert.equal(countImages(effectiveContent(d2, second)), 1);
  });
});

// ---------------------------------------------------------------------------
// B8. 独立评审回归：决策字段 / 上下文重置 / 当前 preset / drag / 计数基线
// ---------------------------------------------------------------------------

describe('B8. 评审回归修复', () => {
  const extraContext = [{ role: 'user', content: [{ type: 'text', text: '<extra>keep me</extra>' }] }];

  test('批处理转换保留 decision.additionalContexts 等字段', async () => {
    const attachments = contentAddressedAttachments();
    const h = harness({}, { attachments: attachments.service });
    const agent = cuAgent(1);
    addAssistantCalls(agent, 1, [['c1', 'click'], ['c2', 'click']]);
    const one = attachments.put(Buffer.from('batch-one'));
    const content = observation([{ id: one }]);
    const decision = await h.firePost(
      { name: 'click', callId: 'c1', agent, arguments: {} },
      { content, isError: false },
      { kind: 'accept', additionalContexts: extraContext },
    );
    assert.equal(decision.kind, 'accept');
    assert.equal(decision.additionalContexts, extraContext);
    assert.equal(countImages(decision.content), 0);
    assert.ok(decision.content.some((b) => b.type === 'text' && b.text.includes('中间动作')));
  });

  test('文本去重转换保留 decision.additionalContexts', async () => {
    const h = harness();
    const agent = cuAgent(1);
    const big = 'dedupe-me:'.concat('x'.repeat(800));
    await h.firePost({ name: 'bash', callId: 'c1', agent, arguments: {} }, { content: textResult(big), isError: false });
    advance(agent, 2);
    const decision = await h.firePost(
      { name: 'bash', callId: 'c2', agent, arguments: {} },
      { content: textResult(big), isError: false },
      { kind: 'accept', additionalContexts: extraContext },
    );
    assert.equal(decision.additionalContexts, extraContext);
    assert.ok(decision.content[0].text.includes('逐字相同'));
  });

  test('观察去重转换保留 decision.additionalContexts', async () => {
    const attachments = contentAddressedAttachments();
    const frame = attachments.put(Buffer.from('obs-dedupe'));
    const h = harness({}, { attachments: attachments.service });
    const agent = cuAgent(1);
    await h.firePost(
      { name: 'screenshot', callId: 'c1', agent, arguments: {} },
      { content: observation([{ id: frame }]), isError: false },
    );
    advance(agent, 2);
    const decision = await h.firePost(
      { name: 'screenshot', callId: 'c2', agent, arguments: {} },
      { content: observation([{ id: frame }]), isError: false },
      { kind: 'accept', additionalContexts: extraContext },
    );
    assert.equal(decision.additionalContexts, extraContext);
    assert.equal(countImages(decision.content), 0);
    assert.ok(decision.content.some((b) => b.type === 'text' && b.text.includes('屏幕没有变化')));
  });

  test('下游 value 替换时，即使输入会触发批处理/文本去重也原样返回', async () => {
    const attachments = contentAddressedAttachments();
    const one = attachments.put(Buffer.from('value-batch'));
    const h = harness({}, { attachments: attachments.service });
    const agent = cuAgent(1);
    addAssistantCalls(agent, 1, [['c1', 'click'], ['c2', 'click']]);
    const weighted = { kind: 'accept', value: { ok: true }, additionalContexts: extraContext };
    const batchResult = await h.firePost(
      { name: 'click', callId: 'c1', agent, arguments: {} },
      { content: observation([{ id: one }]), isError: false },
      weighted,
    );
    assert.equal(batchResult, weighted);
    assert.deepEqual(batchResult.value, { ok: true });
    assert.equal(Object.hasOwn(batchResult, 'content'), false);
    assert.equal(h.turbo.metrics.calls, 0, 'value 替换时不做内容转换');

    const h2 = harness();
    const agent2 = cuAgent(1);
    const big = 'value-text:'.concat('y'.repeat(800));
    await h2.firePost({ name: 'bash', callId: 'c1', agent: agent2, arguments: {} }, { content: textResult(big), isError: false });
    advance(agent2, 2);
    const weighted2 = { kind: 'accept', value: { ok: 'text' } };
    const textResultDecision = await h2.firePost(
      { name: 'bash', callId: 'c2', agent: agent2, arguments: {} },
      { content: textResult(big), isError: false },
      weighted2,
    );
    assert.equal(textResultDecision, weighted2);
    assert.deepEqual(textResultDecision.value, { ok: 'text' });
    assert.equal(Object.hasOwn(textResultDecision, 'content'), false);
  });

  test('image/offload 清空去重引用：不得再引用已变成占位符的旧图', async () => {
    const attachments = contentAddressedAttachments();
    const frame = attachments.put(Buffer.from('offloaded-frame'));
    const agent = cuAgent(1);
    const h = harness(
      {},
      {
        attachments: attachments.service,
        agents: { get: (id) => (id === agent.id ? agent : undefined) },
      },
    );
    await h.firePost(
      { name: 'screenshot', callId: 'c1', agent, arguments: {} },
      { content: observation([{ id: frame }]), isError: false },
    );
    const state = h.turbo.stateOf(agent);
    assert.ok(state.retainedImages.size > 0);
    h.fireSessionEvent(agent.session, {
      type: 'image/offload',
      data: { targets: [{ seq: 1, imageIndexes: [0] }] },
    });
    assert.equal(state.retainedImages.size, 0, 'session/event 路径应清空引用');
    assert.equal(state.lastObservationKeys, undefined);
    advance(agent, 2);
    const content = observation([{ id: frame }]);
    const decision = await h.firePost(
      { name: 'screenshot', callId: 'c2', agent, arguments: {} },
      { content, isError: false },
    );
    assert.deepEqual(decision, { kind: 'accept' }, 'offload 后旧图不再可引用');
    assert.equal(countImages(content), 1);
  });

  test('image/offload（log 扫描路径，真实 payload）同样清空去重引用', async () => {
    const attachments = contentAddressedAttachments();
    const frame = attachments.put(Buffer.from('offloaded-log-frame'));
    const h = harness({}, { attachments: attachments.service });
    const agent = cuAgent(1);
    await h.firePost(
      { name: 'screenshot', callId: 'c1', agent, arguments: {} },
      { content: observation([{ id: frame }]), isError: false },
    );
    agent.session.log.push({
      type: 'image/offload',
      seq: 99,
      data: { targets: [{ seq: 1, imageIndexes: [0] }] },
    });
    advance(agent, 2);
    const content = observation([{ id: frame }]);
    const decision = await h.firePost(
      { name: 'screenshot', callId: 'c2', agent, arguments: {} },
      { content, isError: false },
    );
    assert.deepEqual(decision, { kind: 'accept' }, 'log 扫描发现 offload 后旧图不再可引用');
    assert.equal(countImages(content), 1);
  });

  test('非 GUI 图像工具 + 后置 GUI 调用：当前图像不被当中间帧丢掉', async () => {
    const attachments = contentAddressedAttachments();
    const frame = attachments.put(Buffer.from('remote-fs-frame'));
    const h = harness({}, { attachments: attachments.service });
    const agent = cuAgent(1);
    addAssistantCalls(agent, 1, [['r1', 'remote_fs_read'], ['c2', 'click']]);
    const content = observation([{ id: frame }]);
    const decision = await h.firePost(
      { name: 'remote_fs_read', callId: 'r1', agent, arguments: {} },
      { content, isError: false },
    );
    assert.deepEqual(decision, { kind: 'accept' });
    assert.equal(countImages(content), 1, '非 GUI 图像工具的结果不应被批处理去图');
  });

  test('旧图被批处理省略后，unchanged 中间帧说明不再声称“沿用上面那张”', async () => {
    const attachments = contentAddressedAttachments();
    const retained = attachments.put(Buffer.from('retained-prev'));
    const stripped = attachments.put(Buffer.from('stripped-frame'));
    const h = harness({}, { attachments: attachments.service });
    const agent = cuAgent(1);
    await h.firePost(
      { name: 'screenshot', callId: 'keep', agent, arguments: {} },
      { content: observation([{ id: retained }]), isError: false },
    );
    advance(agent, 2);
    addAssistantCalls(agent, 2, [['s1', 'screenshot'], ['s2', 'screenshot'], ['s3', 'screenshot']]);
    const first = observation([{ id: stripped }]);
    const d1 = await h.firePost(
      { name: 'screenshot', callId: 's1', agent, arguments: {} },
      { content: first, isError: false },
    );
    assert.equal(countImages(effectiveContent(d1, first)), 0);
    const second = observation([{ id: stripped }]);
    const d2 = await h.firePost(
      { name: 'screenshot', callId: 's2', agent, arguments: {} },
      { content: second, isError: false },
    );
    const text2 = effectiveContent(d2, second)
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join('\n');
    assert.ok(text2.includes('中间动作'), `应使用批处理中间帧说明：${text2}`);
    assert.equal(text2.includes('沿用上面那张'), false, '旧图未保留时不能声称沿用上面那张');
    const third = observation([{ id: stripped }]);
    const d3 = await h.firePost(
      { name: 'screenshot', callId: 's3', agent, arguments: {} },
      { content: third, isError: false },
    );
    assert.equal(countImages(effectiveContent(d3, third)), 1, '最后一张仍保留');
  });

  test('多屏 + unchanged + clickFeedback：refsValid 时以一条反馈替换全部图片并保留信封', async () => {
    const attachments = contentAddressedAttachments();
    const a = attachments.put(Buffer.from('multi-a'));
    const b = attachments.put(Buffer.from('multi-b'));
    const h = harness({}, { attachments: attachments.service });
    const agent = cuAgent(1);
    const obs = () => observation([{ id: a }, { id: b }]);
    await h.firePost(
      { name: 'screenshot', callId: 'base', agent, arguments: {} },
      { content: obs(), isError: false },
    );
    advance(agent, 2);
    const d = await h.firePost(
      { name: 'click', callId: 'c1', agent, arguments: { position: [10, 10] } },
      { content: obs(), isError: false },
    );
    assert.ok(d.content);
    assert.equal(countImages(d.content), 0, '多屏也应替换全部图片');
    const notices = d.content.filter((b) => b.type === 'text' && b.text.includes('[turbo]'));
    assert.equal(notices.length, 1, '只用一条反馈说明');
    assert.ok(notices[0].text.includes('没有产生任何变化'));
    const texts = d.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
    assert.ok(texts.includes('<screen_index>0</screen_index>'));
    assert.ok(texts.includes('<screen_index>1</screen_index>'));
    assert.equal(h.turbo.metrics.dedupedImages, 2);
  });

  test('批处理要丢的中间帧不读取字节/SHA-256（按需计算指纹）', async () => {
    const attachments = contentAddressedAttachments();
    const frame = attachments.put(Buffer.from('hash-skip-frame'));
    let reads = 0;
    const h = harness(
      {},
      {
        attachments: {
          async readImage(attachment) {
            reads += 1;
            return attachments.service.readImage(attachment);
          },
        },
      },
    );
    const agent = cuAgent(1);
    addAssistantCalls(agent, 1, [['s1', 'screenshot'], ['s2', 'screenshot']]);
    await h.firePost(
      { name: 'screenshot', callId: 's1', agent, arguments: {} },
      { content: observation([{ id: frame }]), isError: false },
    );
    assert.equal(reads, 0, '中间帧无需读取字节');
    const last = observation([{ id: frame }]);
    const d2 = await h.firePost(
      { name: 'screenshot', callId: 's2', agent, arguments: {} },
      { content: last, isError: false },
    );
    assert.ok(reads >= 1, '最后一张仍按需计算指纹');
    assert.equal(countImages(effectiveContent(d2, last)), 1);
  });

  test('turn / compaction 变化清空 noEffectAt、clickHistory 与连续计数', async () => {
    const attachments = contentAddressedAttachments();
    const frame = attachments.put(Buffer.from('scope-frame'));
    const h = harness({}, { attachments: attachments.service });
    const agent = cuAgent(1);
    const obs = () => observation([{ id: frame }]);
    await h.firePost(
      { name: 'screenshot', callId: 'base', agent, arguments: {} },
      { content: obs(), isError: false },
    );
    advance(agent, 2);
    const c1 = await h.firePost(
      { name: 'click', callId: 'c1', agent, arguments: { position: [10, 10] } },
      { content: obs(), isError: false },
    );
    assert.ok(c1.content.some((b) => b.type === 'text' && b.text.includes('[turbo]')));
    advance(agent, 3);
    const c2 = await h.firePost(
      { name: 'click', callId: 'c2', agent, arguments: { position: [10, 10] } },
      { content: obs(), isError: false },
    );
    assert.ok(c2.content.some((b) => b.type === 'text' && b.text.includes('第 2 次没有效果')));
    const state = h.turbo.stateOf(agent);
    assert.ok(state.noEffectAt.size > 0);
    assert.ok(state.clickHistory.length > 0);

    h.fireSessionEvent(agent.session, { type: 'compaction/end', data: {} });
    await h.firePost(
      { name: 'screenshot', callId: 'after-compaction', agent, arguments: {} },
      { content: obs(), isError: false },
    );
    assert.equal(state.noEffectAt.size, 0);
    assert.equal(state.clickHistory.length, 0);
    assert.equal(state.noEffectRun, 0);

    advance(agent, 4);
    await h.firePost(
      { name: 'click', callId: 'c3', agent, arguments: { position: [20, 20] } },
      { content: obs(), isError: false },
    );
    assert.equal(state.noEffectAt.size, 1);
    newTurn(agent, 2);
    await h.firePost(
      { name: 'screenshot', callId: 'turn2-base', agent, arguments: {} },
      { content: obs(), isError: false },
    );
    assert.equal(state.noEffectAt.size, 0);
    assert.equal(state.clickHistory.length, 0);
    assert.equal(state.noEffectRun, 0);
    advance(agent, 2, 2);
    const n1 = await h.firePost(
      { name: 'click', callId: 'n1', agent, arguments: { position: [10, 10] } },
      { content: obs(), isError: false },
    );
    const text = n1.content.find((b) => b.type === 'text' && b.text.includes('[turbo]')).text;
    assert.equal(/第 \d+ 次没有效果/.test(text), false, '新 turn 不沿用旧坐标次数');
  });

  test('坐标口径变化清空点击历史，旧口径不参与 hitAreaHint', async () => {
    const attachments = contentAddressedAttachments();
    const a = attachments.put(Buffer.from('mode-a'));
    const b = attachments.put(Buffer.from('mode-b'));
    const c = attachments.put(Buffer.from('mode-c'));
    const h = harness({}, { attachments: attachments.service });
    const agent = cuAgent(1);
    await h.firePost(
      { name: 'screenshot', callId: 'p0', agent, arguments: {} },
      { content: observation([{ id: a }], 'pixel'), isError: false },
    );
    advance(agent, 2);
    await h.firePost(
      { name: 'click', callId: 'p1', agent, arguments: { position: [235, 886] } },
      { content: observation([{ id: b }], 'pixel'), isError: false },
    );
    const state = h.turbo.stateOf(agent);
    assert.ok(state.clickHistory.some((point) => point.ok === true));
    advance(agent, 3);
    await h.firePost(
      { name: 'screenshot', callId: 'm0', agent, arguments: {} },
      { content: observation([{ id: c }], 'millifraction'), isError: false },
    );
    assert.deepEqual(state.clickHistory, []);
    assert.equal(state.noEffectRun, 0);
    assert.equal(state.noEffectAt.size, 0);
    advance(agent, 4);
    const d = await h.firePost(
      { name: 'click', callId: 'm1', agent, arguments: { position: [500, 890] } },
      { content: observation([{ id: c }], 'millifraction'), isError: false },
    );
    const text = d.content.find((b) => b.type === 'text' && b.text.includes('[turbo]')).text;
    assert.equal(text.includes('位置修正'), false, '旧像素口径历史不能参与新口径推断');
    assert.ok(text.includes('10–20 个单位'));
  });

  test('preset 变化清空观察状态（noEffectAt / clickHistory / noEffectRun）', async () => {
    const attachments = contentAddressedAttachments();
    const frame = attachments.put(Buffer.from('preset-reset-frame'));
    let currentPreset = 'computer-use';
    const agent = {
      id: 'session-preset-reset',
      session: {
        header: { agentPreset: 'computer-use' },
        log: [
          { type: 'turn/start', data: { turn: 1 } },
          { type: 'step/start', data: { turn: 1, step: 1 } },
        ],
      },
    };
    const h = harness(
      { presets: ['computer-use', 'alternative'] },
      {
        attachments: attachments.service,
        agents: { get: (id) => (id === agent.id ? agent : undefined), list: () => [] },
        agentPresets: { presetForSession: () => currentPreset },
      },
    );
    const obs = () => observation([{ id: frame }]);
    await h.firePost(
      { name: 'screenshot', callId: 's0', agent, arguments: {} },
      { content: obs(), isError: false },
    );
    advance(agent, 2);
    await h.firePost(
      { name: 'click', callId: 'c1', agent, arguments: { position: [10, 10] } },
      { content: obs(), isError: false },
    );
    const state = h.turbo.stateOf(agent);
    assert.ok(state.noEffectAt.size > 0);
    assert.ok(state.clickHistory.length > 0);
    currentPreset = 'alternative';
    h.fireSessionEvent(agent.session, {
      type: 'agent-preset/selected',
      data: { agentPreset: 'alternative' },
    });
    assert.equal(state.noEffectAt.size, 0);
    assert.equal(state.clickHistory.length, 0);
    assert.equal(state.noEffectRun, 0);
  });

  test('当前 preset 以 agentPresets.presetForSession 为准：切到 CU 生效、切走不再改写', async () => {
    const attachments = contentAddressedAttachments();
    const frame = attachments.put(Buffer.from('preset-frame'));
    let currentPreset = 'computer-use';
    const applyLog = [];
    const makeAgent = (id) => ({
      id,
      session: {
        header: { agentPreset: 'standard' },
        log: [
          { type: 'turn/start', data: { turn: 1 } },
          { type: 'step/start', data: { turn: 1, step: 1 } },
        ],
      },
      ctx: {
        tools: {
          restrict(filter) {
            applyLog.push([id, filter.deny[0]]);
            return () => {};
          },
        },
      },
    });
    const agent = makeAgent('session-1');
    const existing = makeAgent('session-existing');
    const created = makeAgent('session-created');
    const agents = {
      get: (id) => (id === agent.id ? agent : id === existing.id ? existing : undefined),
      list: () => [existing],
    };
    const h = harness(
      { denyTools: ['univer_api'] },
      {
        attachments: attachments.service,
        agents,
        agentPresets: { presetForSession: () => currentPreset },
      },
    );
    assert.deepEqual(applyLog, [['session-existing', 'univer_api']], 'CU 时补装已有会话应生效');
    const createdHandler = h.handlers.find((entry) => entry.name === 'agent/created');
    createdHandler.handler({ agent: created });
    assert.ok(applyLog.some(([id]) => id === 'session-created'), 'CU 时 agent/created 应摘工具');

    const first = observation([{ id: frame }]);
    await h.firePost(
      { name: 'screenshot', callId: 'c1', agent, arguments: {} },
      { content: first, isError: false },
    );
    advance(agent, 2);
    const d = await h.firePost(
      { name: 'screenshot', callId: 'c2', agent, arguments: {} },
      { content: observation([{ id: frame }]), isError: false },
    );
    assert.ok(d.content, '切到 CU 后 post-execute 应改写重复观察');
    assert.equal(countImages(d.content), 0);
    h.fireSessionEvent(
      { id: agent.id },
      { type: 'assistant/message', data: { usage: { cacheReadTokens: 100, inputTokens: 10 } } },
    );
    assert.equal(h.turbo.metrics.cacheSteps, 1, 'CU 时 observeUsage 应统计');

    currentPreset = 'standard';
    const d2 = await h.firePost(
      { name: 'screenshot', callId: 'c3', agent, arguments: {} },
      { content: observation([{ id: frame }]), isError: false },
    );
    assert.deepEqual(d2, { kind: 'accept' }, '切走后 post-execute 不再改写');
    h.fireSessionEvent(
      { id: agent.id },
      { type: 'assistant/message', data: { usage: { cacheReadTokens: 100, inputTokens: 10 } } },
    );
    assert.equal(h.turbo.metrics.cacheSteps, 1, '切走后 observeUsage 不再统计');
    const created2 = makeAgent('session-created-2');
    createdHandler.handler({ agent: created2 });
    assert.equal(
      applyLog.some(([id]) => id === 'session-created-2'),
      false,
      '切走后 agent/created 不再摘工具',
    );
  });

  test('没有 agentPresets 服务时用 agent-preset/selected 事件/日志回退 header', () => {
    const h = harness();
    const toCu = {
      id: 'to-cu',
      session: {
        header: { agentPreset: 'standard' },
        log: [{ type: 'agent-preset/selected', data: { agentPreset: 'computer-use' } }],
      },
    };
    const fromCu = {
      id: 'from-cu',
      session: {
        header: { agentPreset: 'computer-use' },
        log: [{ type: 'agent-preset/selected', data: { agentPreset: 'standard' } }],
      },
    };
    assert.equal(h.turbo.modeFor(toCu), true);
    assert.equal(h.turbo.modeFor(fromCu), false);
    const live = { id: 'live', session: { header: {}, log: [] } };
    h.fireSessionEvent(live.session, { type: 'agent-preset/selected', data: { agentPreset: 'computer-use' } });
    assert.equal(h.turbo.modeFor(live), true, '空白会话通过事件切到 CU 应生效');
    h.fireSessionEvent(live.session, { type: 'agent-preset/selected', data: { agentPreset: 'standard' } });
    assert.equal(h.turbo.modeFor(live), false, '通过事件切走后不再生效');
    const composed = { id: 'composed', ctx: {}, session: { header: { agentPreset: 'standard' }, log: [] } };
    const h2 = harness(
      {},
      { agentPresets: { presetForSession: () => null, composedPreset: () => 'computer-use' } },
    );
    assert.equal(h2.turbo.modeFor(composed), true, 'presetForSession 为 null 时退到 composedPreset');
  });

  test('drag 识别 orb 0.3.3 的 start_position / end_position 并保留起终点', async () => {
    const attachments = contentAddressedAttachments();
    const frame = attachments.put(Buffer.from('drag-frame'));
    const h = harness({}, { attachments: attachments.service });
    const agent = cuAgent(1);
    const args = {
      start_screen_index: 0,
      start_position: [235, 891],
      end_screen_index: 0,
      end_position: [500, 891],
    };
    await h.firePost(
      { name: 'drag', callId: 'c1', agent, arguments: args },
      { content: observation([{ id: frame }]), isError: false },
    );
    advance(agent, 2);
    const d = await h.firePost(
      { name: 'drag', callId: 'c2', agent, arguments: args },
      { content: observation([{ id: frame }]), isError: false },
    );
    const text = d.content.find((b) => b.type === 'text' && b.text.includes('[turbo]')).text;
    assert.ok(text.includes('drag [235, 891] → [500, 891]'), `应保留 drag 起终点：${text}`);
    assert.ok(/没有产生任何变化/.test(text));
  });

  test('首条观察没有可比基线时，点击不记成功、不写 clickHistory', async () => {
    const attachments = contentAddressedAttachments();
    const frame = attachments.put(Buffer.from('baseline-frame'));
    const h = harness({}, { attachments: attachments.service });
    const agent = cuAgent(1);
    const content = observation([{ id: frame }]);
    const decision = await h.firePost(
      { name: 'click', callId: 'c1', agent, arguments: { position: [10, 10] } },
      { content, isError: false },
    );
    assert.deepEqual(decision, { kind: 'accept' });
    const state = h.turbo.stateOf(agent);
    assert.deepEqual(state.clickHistory, [], '首条观察不应被记成成功点击');
    assert.equal(state.noEffectRun, 0);
  });

  test('读不到当前字节（不可比较）时不改 noEffectRun、不写成功历史', async () => {
    const h = harness(); // 无附件服务且 strict 默认 true -> 键不可用
    const agent = cuAgent(1);
    // 先用一次观察建立当前 scope（避免把首次 scope 初始化误当成“改了计数”）。
    await h.firePost(
      { name: 'screenshot', callId: 'pre', agent, arguments: {} },
      { content: observation([{ id: 'unreadable' }]), isError: false },
    );
    const state = h.turbo.stateOf(agent);
    state.noEffectRun = 2;
    state.clickHistory.push({ x: 1, y: 2, ok: true });
    const before = state.clickHistory.map((point) => ({ ...point }));
    const content = observation([{ id: 'unreadable' }]);
    const decision = await h.firePost(
      { name: 'click', callId: 'c1', agent, arguments: { position: [5, 5] } },
      { content, isError: false },
    );
    assert.deepEqual(decision, { kind: 'accept' });
    assert.equal(state.noEffectRun, 2);
    assert.deepEqual(state.clickHistory, before);
  });

  test('画面未变但保留当前图的路径会登记 retainedImages，下一步可引用去重', async () => {
    const attachments = contentAddressedAttachments();
    const frame = attachments.put(Buffer.from('retain-frame'));
    const h = harness({}, { attachments: attachments.service });
    const agent = cuAgent(1);
    addAssistantCalls(agent, 1, [['c1', 'screenshot'], ['c2', 'screenshot']]);
    const d1 = await h.firePost(
      { name: 'screenshot', callId: 'c1', agent, arguments: {} },
      { content: observation([{ id: frame }]), isError: false },
    );
    assert.equal(countImages(d1.content), 0);
    const second = observation([{ id: frame }]);
    const d2 = await h.firePost(
      { name: 'screenshot', callId: 'c2', agent, arguments: {} },
      { content: second, isError: false },
    );
    assert.deepEqual(d2, { kind: 'accept' }, '没有可引用旧图时保留当前图');
    assert.equal(countImages(second), 1);
    assert.ok(h.turbo.stateOf(agent).retainedImages.size >= 1, '保留的当前图应登记为可引用对象');
    advance(agent, 2);
    const d3 = await h.firePost(
      { name: 'screenshot', callId: 'c3', agent, arguments: {} },
      { content: observation([{ id: frame }]), isError: false },
    );
    assert.ok(d3.content, '下一步应命中引用并去重');
    assert.equal(countImages(d3.content), 0);
    assert.ok(d3.content.some((b) => b.type === 'text' && b.text.includes('逐字节相同')));
  });

  test('真实事件顺序（先写入日志再通知 session/event）不会重复折叠同一事件', () => {
    const h = harness();
    const agent = cuAgent(1);
    const tracker = h.turbo.trackerForSession(agent.session);
    const compaction = { type: 'compaction/end', seq: 50, data: {} };
    agent.session.log.push(compaction);
    h.fireSessionEvent(agent.session, compaction);
    assert.equal(tracker.compactionCount, 1, '同一事件对象只应折叠一次');
    h.fireSessionEvent(agent.session, { ...compaction });
    assert.equal(tracker.compactionCount, 1, '同 seq 的克隆事件也不应重复折叠');
  });

  test('[screenshot, click] 批次中 screenshot 中间帧保留基线，click 未变仍给反馈', async () => {
    const attachments = contentAddressedAttachments();
    const frame = attachments.put(Buffer.from('screenshot-click-frame'));
    const h = harness({}, { attachments: attachments.service });
    const agent = cuAgent(1);
    addAssistantCalls(agent, 1, [['s1', 'screenshot'], ['c2', 'click']]);
    const shot = observation([{ id: frame }]);
    const d1 = await h.firePost(
      { name: 'screenshot', callId: 's1', agent, arguments: {} },
      { content: shot, isError: false },
    );
    assert.equal(countImages(effectiveContent(d1, shot)), 0, '中间 screenshot 仍按批处理去图');
    const click = observation([{ id: frame }]);
    const d2 = await h.firePost(
      { name: 'click', callId: 'c2', agent, arguments: { position: [10, 10] } },
      { content: click, isError: false },
    );
    const out = effectiveContent(d2, click);
    const text = out
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join('\n');
    assert.ok(text.includes('没有产生任何变化'), `应给出无效果反馈：${text}`);
    assert.ok(text.includes('click [10, 10]'));
    const state = h.turbo.stateOf(agent);
    assert.equal(state.noEffectRun, 1);
    assert.equal(state.clickHistory.length, 1);
  });

  test('remote_fs_read 夹在两次 click 之间不污染 GUI 观察基线与参考表', async () => {
    const attachments = contentAddressedAttachments();
    const guiFrame = attachments.put(Buffer.from('gui-frame'));
    const fileImage = attachments.put(Buffer.from('file-image'));
    const h = harness({}, { attachments: attachments.service });
    const agent = cuAgent(1);
    const guiObs = () => observation([{ id: guiFrame }]);
    await h.firePost(
      { name: 'screenshot', callId: 'g0', agent, arguments: {} },
      { content: guiObs(), isError: false },
    );
    const state = h.turbo.stateOf(agent);
    const guiKeys = [...state.lastObservationKeys];
    const retainedBefore = state.retainedImages.size;
    advance(agent, 2);
    const c1 = await h.firePost(
      { name: 'click', callId: 'c1', agent, arguments: { position: [10, 10] } },
      { content: guiObs(), isError: false },
    );
    assert.ok(c1.content.some((b) => b.type === 'text' && b.text.includes('没有产生任何变化')));
    assert.equal(state.noEffectRun, 1);
    advance(agent, 3);
    const remoteContent = observation([{ id: fileImage }]);
    const remote = await h.firePost(
      { name: 'remote_fs_read', callId: 'r1', agent, arguments: {} },
      { content: remoteContent, isError: false },
    );
    assert.deepEqual(remote, { kind: 'accept' });
    assert.equal(countImages(remoteContent), 1, '非 GUI 图片内容原样保留');
    assert.deepEqual(state.lastObservationKeys, guiKeys, '不应覆盖 GUI 观察基线');
    assert.equal(state.retainedImages.size, retainedBefore, '不应污染 GUI 参考表');
    assert.equal(state.noEffectRun, 1);
    assert.equal(state.clickHistory.length, 1);
    advance(agent, 4);
    const c2 = await h.firePost(
      { name: 'click', callId: 'c2', agent, arguments: { position: [10, 10] } },
      { content: guiObs(), isError: false },
    );
    const text = c2.content
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join('\n');
    assert.ok(text.includes('第 2 次没有效果'), `应与原 GUI 基线比较：${text}`);
    assert.equal(state.noEffectRun, 2);
  });

  test('无 denyTools 配置时 agent/disposed 仍清理 sessionAgents 与 states', async () => {
    const attachments = contentAddressedAttachments();
    const frame = attachments.put(Buffer.from('dispose-frame'));
    const h = harness({}, { attachments: attachments.service });
    assert.ok(h.handlers.some((entry) => entry.name === 'agent/disposed'));
    const agent = cuAgent(1);
    await h.firePost(
      { name: 'screenshot', callId: 'c1', agent, arguments: {} },
      { content: observation([{ id: frame }]), isError: false },
    );
    const state = h.turbo.stateOf(agent);
    assert.equal(h.turbo.sessionAgents.get(agent.session), agent);
    assert.equal(h.turbo.states.has(agent), true);
    h.fireEvent('agent/disposed', { agent });
    assert.equal(h.turbo.sessionAgents.has(agent.session), false);
    assert.equal(h.turbo.states.has(agent), false);
    assert.notEqual(h.turbo.stateOf(agent), state);
  });
});

// ---------------------------------------------------------------------------
// C. 真实数据回放
// ---------------------------------------------------------------------------

describe('C. 真实数据回放', () => {
  test('真实用量序列回放：清空点可被识别并累计', async () => {
    const { sessions } = await import('./__fixtures__/usage.js');
    let steps = 0;
    let wipes = 0;
    let wipedTokens = 0;
    let totalMiss = 0;
    for (const session of sessions) {
      const agent = cuAgent();
      const h = harness({}, { agents: { get: (id) => (id === agent.id ? agent : undefined) } });
      for (const [, read, miss] of session.steps) {
        h.fireSessionEvent(
          { id: agent.id },
          { type: 'assistant/message', data: { usage: { cacheReadTokens: read, inputTokens: miss } } },
        );
      }
      steps += h.turbo.metrics.cacheSteps;
      wipes += h.turbo.metrics.cacheWipes;
      totalMiss += h.turbo.metrics.cacheMiss;
    }
    console.log(
      `[turbo] 真实用量回放：${steps} 步，识别整段清空 ${wipes} 次，未命中合计 ${totalMiss.toLocaleString()} token`,
    );
    assert.ok(steps >= 150, `应回放全部真实步，实际 ${steps}`);
    assert.ok(wipes >= 2, `应识别出实测的清空点，实际 ${wipes}`);
    assert.ok(totalMiss > 100000);
  });

  test('真实点击序列回放：升级提示会在实测的扫描处触发', async () => {
    const { clicks } = await import('./__fixtures__/click-sequence.js');
    assert.ok(clicks.length >= 40, '夹具应是完整的真实点击序列');

    const attachments = contentAddressedAttachments();
    const agent = cuAgent(1);
    const h = harness({}, { attachments: attachments.service });
    let frameSeq = 0;
    const newFrame = () => attachments.put(Buffer.from(`frame-${frameSeq++}`));
    // 该夹具来自像素口径会话（坐标可超过 1000），信封按 pixel 口径给出。
    const obsOf = (id) => observation([{ id, width: 2400, height: 1414 }], 'pixel');

    let current = newFrame();
    let escalations = 0;
    let noEffect = 0;
    let corrections = 0;
    for (let i = 0; i < clicks.length; i += 1) {
      const c = clicks[i];
      if (i > 0) advance(agent, i + 1);
      if (c.changed) current = newFrame();
      const d = await h.firePost(
        { name: 'click', callId: `k${i}`, agent, arguments: c.position === null ? {} : { position: c.position } },
        { content: obsOf(current), isError: false },
      );
      const text = (d.content ?? []).map((b) => b.text ?? '').join(' ');
      if (text.includes('没有产生任何变化')) noEffect += 1;
      if (/连续 \d+ 次/.test(text)) escalations += 1;
      if (text.includes('位置修正')) corrections += 1;
    }

    console.log(
      `[turbo] 真实点击回放：${clicks.length} 次点击，其中 ${clicks.filter((c) => !c.changed).length} 次画面没变；` +
        `给出 ${noEffect} 条「无效果」反馈，其中 ${escalations} 条升级为「停止逐点尝试」，${corrections} 条给出具体位置修正`,
    );
    assert.ok(noEffect >= 20, `应对每次无变化都给归因反馈，实际 ${noEffect}`);
    assert.ok(escalations >= 1, `连续扫描必须触发升级，实际 ${escalations}`);
    assert.ok(corrections >= 1, `应至少给出一条具体位置修正，实际 ${corrections}`);
  });
});
