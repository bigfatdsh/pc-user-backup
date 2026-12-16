/**
 * 插件配置校验与默认值（零依赖 Standard Schema v1）。
 *
 * ## 为什么不是 zod / schemastery
 *
 * Cordis 解析插件配置的契约是固定的（`cordis/lib/index.js` 的 `resolveConfig`）：
 *
 * ```js
 * const result = runtime.Config["~standard"].validate(config);
 * if (result.issues) throw new ValidationError(result.issues);
 * else return result.value;
 * ```
 *
 * profile 侧插件以 `link:` 安装时，Node 会按真实路径解析依赖：插件目录往上走
 * 既找不到 profile 根里的 `zod`，也找不到 app.asar 内的 `@deepseek-ai/*`。
 * 之前 `zod` 解析不到时 `Config` 直接变成 `undefined`，Cordis 跳过校验，配置
 * 里的拼写错误和类型错误全部静默生效。这里直接实现 `~standard`，零依赖且
 * 永远可用。
 *
 * 注意：`Config` 一旦导出就必须带 `~standard`；Cordis 只看 `runtime.Config`
 * 是否存在，随后立刻取 `["~standard"]`。未知字段一律报 issue，让拼写错误和
 * 已移除的旧字段在加载时当场暴露，而不是被悄悄忽略。
 *
 * @module dsh-computer-use-turbo/config
 */

/** Standard Schema 的 vendor 标识。 */
const VENDOR = 'dsh-computer-use-turbo';

/** 默认配置。数组字段在每次校验时复制，避免调用方共享同一份可变对象。 */
export const CONFIG_DEFAULTS = Object.freeze({
  /** 总开关。关闭后插件不注册任何监听器。 */
  enabled: true,
  /** 启用的预设 id 列表；空数组表示对所有会话生效。 */
  presets: Object.freeze(['computer-use']),
  /** 逐字节相同的截图用等价说明替代。 */
  dedupeImages: true,
  /**
   * 图片去重是否要求严格模式（SHA-256 逐字节比较）。
   * 为真时，附件服务不可用或读取失败会让本次去重放弃，而不是退到元数据启发式。
   */
  strictImageDedupe: true,
  /** 逐字相同的非观察文本结果用等价说明替代。 */
  dedupeText: true,
  /** 触发文本去重的最小码点数。 */
  textDedupeMinChars: 512,
  /** 文本留头码点数；与 `textCapTailChars` 之和为 0 表示不启用截断（默认）。 */
  textCapHeadChars: 0,
  /** 文本留尾码点数。 */
  textCapTailChars: 0,
  /** 要从 Computer Use 工具表里摘掉的工具名（精确匹配）。默认不摘。 */
  denyTools: Object.freeze([]),
  /** 画面没变时把「点了没反应」归因到具体动作与坐标。 */
  clickFeedback: true,
  /** 连续多少次会改变界面的动作没有产生变化后升级为「停止逐点尝试」。 */
  noEffectEscalateAfter: 3,
  /**
   * 点击坐标口径：`auto` 从观察信封的 `<coordinate_space>` / 会话事件自动识别，
   * 识别不到时按 orb 默认的 `millifraction`（0–1000）；也可以显式固定口径。
   */
  coordinateSpace: 'auto',
  /** 把省量写入 Host 日志。 */
  logSavings: true,
  /** 写入日志时附上更细的分项。 */
  verboseMetrics: false,
});

/** 默认配置的独立副本（数组字段深拷贝）。 */
function defaults() {
  return {
    ...CONFIG_DEFAULTS,
    presets: [...CONFIG_DEFAULTS.presets],
    denyTools: [...CONFIG_DEFAULTS.denyTools],
  };
}

const BOOLEAN_FIELDS = [
  'enabled',
  'dedupeImages',
  'strictImageDedupe',
  'dedupeText',
  'clickFeedback',
  'logSavings',
  'verboseMetrics',
];

const INTEGER_FIELDS = Object.freeze({
  textDedupeMinChars: 1,
  textCapHeadChars: 0,
  textCapTailChars: 0,
  noEffectEscalateAfter: 2,
});

const STRING_ARRAY_FIELDS = ['presets', 'denyTools'];
const COORDINATE_SPACES = ['auto', 'millifraction', 'pixel'];
const KNOWN_KEYS = Object.keys(CONFIG_DEFAULTS);

/** 配置必须是普通对象（不是 null、数组或类实例）。 */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 校验并归一化插件配置。
 *
 * @param raw - Cordis 交来的原始配置（无配置时为 undefined / null）。
 * @returns `{ value }` 或 `{ issues }`，符合 Standard Schema 的返回约定。
 */
export function validateConfig(raw) {
  const issues = [];
  if (raw !== undefined && raw !== null && !isPlainObject(raw)) {
    return { issues: [{ message: 'computer-use-turbo 配置必须是对象', path: [] }] };
  }
  const source = raw ?? {};
  for (const key of Object.keys(source)) {
    if (!Object.prototype.hasOwnProperty.call(CONFIG_DEFAULTS, key)) {
      issues.push({
        message: `未知配置项 "${key}"（可用字段：${KNOWN_KEYS.join(', ')}）`,
        path: [key],
      });
    }
  }
  const value = defaults();
  for (const key of BOOLEAN_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(source, key) || source[key] === undefined) continue;
    if (typeof source[key] !== 'boolean') {
      issues.push({ message: `${key} 必须是布尔值`, path: [key] });
      continue;
    }
    value[key] = source[key];
  }
  for (const key of STRING_ARRAY_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(source, key) || source[key] === undefined) continue;
    const candidate = source[key];
    if (!Array.isArray(candidate) || candidate.some((entry) => typeof entry !== 'string')) {
      issues.push({ message: `${key} 必须是字符串数组`, path: [key] });
      continue;
    }
    value[key] = [...candidate];
  }
  for (const [key, min] of Object.entries(INTEGER_FIELDS)) {
    if (!Object.prototype.hasOwnProperty.call(source, key) || source[key] === undefined) continue;
    const candidate = source[key];
    if (typeof candidate !== 'number' || !Number.isInteger(candidate) || candidate < min) {
      issues.push({ message: `${key} 必须是 >= ${min} 的整数`, path: [key] });
      continue;
    }
    value[key] = candidate;
  }
  if (Object.prototype.hasOwnProperty.call(source, 'coordinateSpace') && source.coordinateSpace !== undefined) {
    if (!COORDINATE_SPACES.includes(source.coordinateSpace)) {
      issues.push({
        message: `coordinateSpace 必须是 ${COORDINATE_SPACES.join(' / ')} 之一`,
        path: ['coordinateSpace'],
      });
    } else {
      value.coordinateSpace = source.coordinateSpace;
    }
  }
  return issues.length > 0 ? { issues } : { value };
}

/** 插件的 `Config` 导出：一个最小的 Standard Schema。 */
export const Config = {
  '~standard': {
    version: 1,
    vendor: VENDOR,
    validate: validateConfig,
  },
};

/**
 * 解析配置并在非法时抛出带 issue 列表的错误。
 *
 * 正常路径下 Cordis 已经用 {@link Config} 校验过一次；这里再校验一次是为了
 * 让直接调用 `apply(ctx, partialConfig)` 的测试与工具代码也得到同样的默认值
 * 与错误行为。
 *
 * @param raw - 原始配置。
 * @returns 完整配置对象。
 */
export function resolveConfig(raw) {
  const result = validateConfig(raw);
  if (result.issues !== undefined) {
    const detail = result.issues
      .map((issue) => `${issue.path?.length ? issue.path.join('.') : '(root)'}: ${issue.message}`)
      .join('; ');
    const error = new TypeError(`computer-use-turbo 配置无效：${detail}`);
    error.issues = result.issues;
    throw error;
  }
  return result.value;
}
