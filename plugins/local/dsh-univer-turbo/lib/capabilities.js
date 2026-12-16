/**
 * 能力投影：门面 schema 与必填集合的**活体真源**。
 *
 * ## 为什么要这一层
 *
 * 门面必须把 14 个底层工具的参数表压缩成一份极简 schema。此前这份表是**手抄**的：
 * `dsh-univer-office` 升到 0.6.x 后 `univer_export` 多了 `worksheetId` / `tableId`，
 * 手抄表就静默过期了——模型不知道这两个参数存在，CSV 导出只能靠试错。
 * 上游每改一次参数，手抄表就要再对一次；漏一次就是一次昂贵的远端失败。
 *
 * 这一层改成**从注册表实时投影**：底层工具注册成什么样，门面就声明成什么样。
 * - 上游加参数 → 下一次装配自动出现在门面 schema 里（不需要改本插件）；
 * - 上游改必填 → 本地校验自动跟着改；
 * - 上游调换类型 → 门面 schema 自动跟着换。
 *
 * ## 代价
 *
 * 投影只在「装配阶段」跑一次：14 次 `tools.get()`，纯内存查表，不产生任何 token。
 * 模型可见的部分（描述 + schema）**仍然只有一份**，体积由 `maxArgNames` 控制。
 *
 * ## 确定性
 *
 * 投影结果必须逐字节稳定（前缀缓存铁律）：参数按「静态词表顺序在前、新参数按字典序
 * 在后」排列，不依赖对象属性顺序，也不使用时间戳。
 *
 * @module dsh-univer-turbo/capabilities
 */

import { ARG_ITEMS, ARG_TYPES, ARG_VOCABULARY, OPS } from './ops.js';

/** JSON Schema 里允许出现的类型 → 门面使用的极简类型。 */
const TYPE_MAP = Object.freeze({
  string: 'string',
  number: 'number',
  integer: 'number',
  boolean: 'boolean',
  array: 'array',
  object: 'object',
});

/**
 * 把底层工具声明的一种或多种类型归一成门面类型。
 *
 * `type: ['string', 'null']` 这类联合类型取第一个非 `null`；未知类型退化成 `string`
 * （少一个类型标注不会让调用失败，标错类型才会）。
 *
 * @param {unknown} declared - JSON Schema 的 `type`。
 * @returns {string} 门面类型。
 */
export function facadeTypeOf(declared) {
  const list = Array.isArray(declared) ? declared : [declared];
  for (const entry of list) {
    if (typeof entry === 'string' && entry !== 'null' && Object.hasOwn(TYPE_MAP, entry)) return TYPE_MAP[entry];
  }
  return 'string';
}

/**
 * 安全地取一个工具定义（注册表缺失或抛错都当成「没有」）。
 *
 * @param {(name: string) => object|undefined} resolveTool - 全局视角解析器。
 * @param {string} name - 工具名。
 * @returns {object|undefined} 工具定义。
 */
function safeDefinition(resolveTool, name) {
  if (typeof resolveTool !== 'function') return undefined;
  try {
    const definition = resolveTool(name);
    return definition !== null && typeof definition === 'object' ? definition : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 从真实工具定义投影出全套门面能力。
 *
 * 返回的对象是**纯数据**（冻结），可以安全地缓存、比较、写进诊断。
 *
 * @param {(name: string) => object|undefined} resolveTool - 全局视角解析器。
 * @param {object} [ops] - op 契约表（默认 `OPS`）。
 * @returns {{
 *   ops: object,
 *   requiredByOp: Record<string, string[]>,
 *   argTypes: Record<string, string>,
 *   vocabulary: string[],
 *   present: string[],
 *   missing: string[],
 *   extras: string[],
 *   tools: Record<string, {args: string[], required: string[]}>,
 *   signature: string,
 * }} 能力快照。
 */
export function projectCapabilities(resolveTool, ops = OPS) {
  const argTypes = { ...ARG_TYPES };
  const argItems = { ...ARG_ITEMS };
  const ordered = [...ARG_VOCABULARY];
  const known = new Set(ordered);
  const extras = [];
  const requiredByOp = {};
  const present = [];
  const missing = [];
  const tools = {};

  for (const [op, spec] of Object.entries(ops)) {
    const definition = safeDefinition(resolveTool, spec.tool);
    const schema = definition?.parameters;
    const required = [];
    const args = [];

    if (schema !== undefined && typeof schema === 'object') {
      present.push(spec.tool);
      for (const name of Array.isArray(schema.required) ? schema.required : []) {
        if (typeof name === 'string') required.push(name);
      }
      const properties = schema.properties !== null && typeof schema.properties === 'object' ? schema.properties : {};
      for (const [name, property] of Object.entries(properties)) {
        if (typeof name !== 'string' || name === '') continue;
        args.push(name);
        if (!Object.hasOwn(argTypes, name)) {
          argTypes[name] = facadeTypeOf(property?.type);
        }
        if (argTypes[name] === 'array' && !Object.hasOwn(argItems, name)) {
          argItems[name] = facadeTypeOf(property?.items?.type);
        }
        if (!known.has(name)) {
          known.add(name);
          extras.push(name);
        }
      }
    } else {
      missing.push(spec.tool);
      for (const name of spec.required ?? []) required.push(name);
    }

    requiredByOp[op] = required.length > 0 ? required : [...(spec.required ?? [])];
    tools[op] = Object.freeze({ args: Object.freeze(args), required: Object.freeze([...requiredByOp[op]]) });
  }

  extras.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  const vocabulary = [...ordered, ...extras];

  return Object.freeze({
    ops,
    requiredByOp: Object.freeze(requiredByOp),
    argTypes: Object.freeze(argTypes),
    argItems: Object.freeze(argItems),
    vocabulary: Object.freeze(vocabulary),
    present: Object.freeze(present),
    missing: Object.freeze(missing),
    extras: Object.freeze(extras),
    tools: Object.freeze(tools),
    signature: signatureOf(vocabulary, requiredByOp, argTypes),
  });
}

/**
 * 一份稳定、可比较的签名（诊断与「schema 变了才重注册」用）。
 *
 * 不用哈希：这个字符串只出现在日志与诊断里，可读比短更重要。
 *
 * @param {readonly string[]} vocabulary - 参数词表。
 * @param {Record<string, string[]>} requiredByOp - 每个 op 的必填集合。
 * @param {Record<string, string>} argTypes - 参数类型。
 * @returns {string} 签名。
 */
export function signatureOf(vocabulary, requiredByOp, argTypes) {
  const ops = Object.keys(requiredByOp)
    .sort()
    .map((op) => `${op}:${[...(requiredByOp[op] ?? [])].sort().join('+')}`);
  const args = vocabulary.map((name) => `${name}=${argTypes[name] ?? 'string'}`);
  return `${args.join(',')}|${ops.join(';')}`;
}
