/**
 * 操作表：门面 `op` 与 `dsh-univer-office` 真实工具之间唯一的映射真源。
 *
 * 这张表同时承担四件事：
 * 1. 门面把 `op` 派发到哪个底层工具；
 * 2. 该操作是「读」还是「写」——决定记忆化与缓存失效；
 * 3. 必填参数——用于在**本地**就把错误说清楚，省掉一次往返；
 * 4. 生成模型可见的门面描述（唯一会永久占用上下文的那段文字）。
 *
 * 表里只写「语义」，不写实现细节；任何一项缺失都退化成一次明确的本地报错，
 * 而不是一次昂贵的远端失败。
 *
 * @module dsh-univer-turbo/ops
 */

/**
 * @typedef {object} OpSpec
 * @property {string} tool - 底层工具名。
 * @property {boolean} read - 只读（可记忆化、可在 batch 内并发）。
 * @property {boolean} [mutates] - 是否使已缓存结果失效。
 * @property {string[]} required - 必填参数（用于本地校验；运行时以能力投影为准）。
 */

/** 门面支持的 op → 底层工具契约。 */
export const OPS = Object.freeze({
  status: { tool: 'univer_status', read: true, required: ['file'] },
  inspect: { tool: 'univer_inspect', read: true, required: ['file', 'unitId'] },
  lint: { tool: 'univer_lint', read: true, required: ['file', 'unitId'] },
  execute: { tool: 'univer_execute', read: false, mutates: true, required: ['file', 'unitId'] },
  screenshot: { tool: 'univer_screenshot', read: true, required: ['file', 'unitId', 'output'] },
  export: { tool: 'univer_export', read: true, required: ['file', 'unitId', 'output'] },
  pdf: { tool: 'univer_print_pdf', read: true, required: ['file', 'unitId', 'output'] },
  new: { tool: 'univer_new', read: false, mutates: true, required: ['file'] },
  unit: { tool: 'univer_unit', read: false, mutates: true, required: ['action', 'file'] },
  worktree: { tool: 'univer_worktree', read: false, mutates: true, required: ['action', 'file'] },
  import: { tool: 'univer_import', read: false, mutates: true, required: ['source', 'file', 'name'] },
  svg: { tool: 'univer_compile_svg', read: false, mutates: true, required: ['source', 'file', 'unitId', 'page'] },
  resources: { tool: 'univer_resources', read: true, required: ['action'] },
  api: { tool: 'univer_api', read: true, required: ['action', 'queries'] },
});

/** 别名 → 规范 op。让模型不必记住我们选的名字。 */
export const ALIASES = Object.freeze({
  print: 'pdf',
  print_pdf: 'pdf',
  printpdf: 'pdf',
  svg_page: 'svg',
  compile_svg: 'svg',
  compile: 'svg',
  run: 'execute',
  eval: 'execute',
  code: 'execute',
  load: 'import',
  save: 'export',
  info: 'status',
  state: 'status',
  list: 'status',
  read: 'inspect',
  show: 'inspect',
  check: 'lint',
  capture: 'screenshot',
  shot: 'screenshot',
  png: 'screenshot',
  remove: 'unit',
  create: 'unit',
  'new_unit': 'unit',
});

/** 批量 op 的名字。 */
export const BATCH = 'batch';

/** 全部门面 op 名（含 batch），用于生成描述。 */
export const OP_NAMES = Object.freeze([...Object.keys(OPS), BATCH]);

/**
 * 全部可能出现的门面参数名（底层 14 个工具参数名的并集，加门面自有参数）。
 * 只用于：① 生成 JSON Schema；② 生成描述里的参数速查行；
 * ③ 在转发前把「门面自有参数」摘掉，避免污染底层工具的入参校验。
 */
export const FACADE_ONLY_ARGS = Object.freeze(['op', 'ops', 'force', 'stopOnError']);

/** 参数速查行使用的顺序（按使用频率降序，最常用的参数先出现）。 */
export const ARG_VOCABULARY = Object.freeze([
  'file', 'unitId', 'worktreeId', 'output', 'source', 'code', 'codeFile', 'name',
  'kind', 'action', 'range', 'pages', 'scale', 'queries', 'limit', 'unit',
  'docType', 'mode', 'page', 'elementIds', 'region', 'padding', 'sheetName',
  'contactSheet', 'tileRows', 'tileColumns', 'registries', 'handle', 'handles',
  // 0.6.x 起 `univer_export` 支持按工作表/数据表导出 CSV/TSV；静态表先兜底，
  // 真正的参数表来自 lib/capabilities.js 的实时投影。
  'worksheetId', 'tableId',
]);

/**
 * 每个参数的极简类型（生成 JSON Schema 用；描述留空以省 token）。
 *
 * 这份表是**兜底**：底层工具没注册（门控关闭、插件缺失、装配竞态）时用它；
 * 注册表里有定义时以 `projectCapabilities()` 的投影为准。
 */
export const ARG_TYPES = Object.freeze({
  file: 'string', unitId: 'string', worktreeId: 'string', output: 'string',
  source: 'string', code: 'string', codeFile: 'string', name: 'string',
  kind: 'string', action: 'string', range: 'string', scale: 'number',
  limit: 'number', unit: 'string', docType: 'string', mode: 'string',
  page: 'number', padding: 'number', sheetName: 'string',
  contactSheet: 'boolean', tileRows: 'number', tileColumns: 'number',
  queries: 'array', pages: 'array', elementIds: 'array', registries: 'array',
  handle: 'string', handles: 'array', region: 'object',
  worksheetId: 'string', tableId: 'string',
});

/**
 * 数组参数的元素类型（只对 `array` 参数有效）。
 *
 * `pages` 是页号数组、`regions`/`elementIds`/`queries` 是字符串数组——类型标注错了，
 * 模型就会传 `["1"]` 这种字符串页号，浪费一次往返。
 */
export const ARG_ITEMS = Object.freeze({
  pages: 'number',
  queries: 'string',
  elementIds: 'string',
  registries: 'string',
  handles: 'string',
});

/**
 * 生成门面工具的 JSON Schema（**直接面向模型**，所以按 token 逐字优化）。
 *
 * 设计要点：
 * - 只声明 `op` 必填，其余全部可选：门面自身做本地校验并给出更好的报错；
 * - 参数一律不写 description —— 语义由描述里的速查行 + 各 op 的必填说明承担，
 *   平均每个参数只花 ~30 字符，而不是动辄 60~200 字符；
 * - **不设 `additionalProperties: false`**：未知参数会被原样转发给底层工具，
 *   既不会误伤能力，也不会因为 schema 过紧而浪费一次往返。
 *
 * @returns {object} JSON Schema。
 */
export function facadeParameters(capabilities) {
  const vocabulary = capabilities?.vocabulary ?? ARG_VOCABULARY;
  const argTypes = capabilities?.argTypes ?? ARG_TYPES;
  const argItems = capabilities?.argItems ?? ARG_ITEMS;
  const properties = {
    // 没有 description：op 清单已经在工具描述里，重复一遍纯属浪费（~250 字符/请求）。
    op: { type: 'string' },
  };
  for (const name of vocabulary) {
    const type = argTypes[name] ?? 'string';
    properties[name] = type === 'array'
      ? { type: 'array', items: { type: argItems[name] ?? 'string' } }
      : { type };
  }
  properties.ops = {
    type: 'array',
    description: 'batch: steps, each {op, ...args}',
    items: { type: 'object' },
  };
  properties.force = { type: 'boolean', description: 'screenshot: ignore the budget' };
  properties.stopOnError = { type: 'boolean', description: 'batch: stop at first failure' };
  return { type: 'object', properties, required: ['op'] };
}

/**
 * 生成模型可见的门面描述。
 *
 * 这段文字是本插件**唯一**的常驻说明：它取代了 14 份工具描述、7 份技能里的
 * 流程段落，以及模型自己试错学到的调用方式。每多 4 个字符 ≈ 1 token，
 * 而且是每一个请求都要付一次，所以这里按「信息密度」逐句删过。
 *
 * @param {object} options - 生成参数。
 * @param {number} options.budget - 每个会话的截图预算（写进描述，让模型知道边界）。
 * @param {boolean} options.memo - 是否开启记忆化。
 * @returns {string} 工具描述。
 */
export function facadeDescription({ budget, memo, capabilities } = {}) {
  const vocabulary = capabilities?.vocabulary ?? ARG_VOCABULARY;
  // 用英文而不是中文：同一份信息，中文约 1 token/字符，英文约 0.25 token/字符。
  // 这段文字每个请求都要付一次，所以它是全插件里最值得逐字抠的一段。
  const lines = [
    'Univer Office single entry point. Replaces every univer_* tool (still registered, hidden from you).',
    `op: ${OP_NAMES.join(' | ')}`,
    'Workflow - follow it, do not probe:',
    '1. status{file} once -> unitId/worktreeId; never again for the same file.',
    '2. Batch reads: one batch call = one round trip.',
    '3. All edits of one unit in ONE execute (loop inside the JS), not one call per edit.',
    '4. lint is cheap verification; screenshot only when layout matters; export/pdf last.',
    `Args: ${vocabulary.join(', ')} - pass only what the op needs; unknown keys are forwarded.`,
    'Skills name univer_<op>; call this tool with op:"<op>" (univer_execute -> op:"execute").',
    'batch: {op:"batch", ops:[{op:"status",file:"a.univer"}]}',
    'Cost rules:',
    memo ? '- An identical read call is not re-executed: it returns one "[unchanged]" pointer.' : '',
    budget > 0 ? `- Screenshot images are capped at ${budget} per agent session (text is still returned); force:true overrides.` : '',
    '- Screenshots cost ~100x a lint. Do not capture what you can read.',
    // 门面不经过宿主审批管线，所以这条安全语义必须写进模型可见的描述里。
    '- worktree merge/discard change review state: ask the user first, then pass force:true.',
  ];
  return lines.filter((line) => line !== '').join('\n');
}
