/**
 * 从 `dsh-univer-office` 的发布产物里读出**工具契约**（纯文本解析，不 import）。
 *
 * 为什么解析源码而不是跑起来：测试要能对着「即将安装的上游版本」验证，而不是
 * 对着「已经装好、能跑」的那一份。装之前就能知道门面会不会漏参数。
 *
 * 解析的是 `defineTool({ name, parameters: { key: { type, required, items } } })`
 * 里的 **spec 格式**参数表（宿主在注册时才会把它转成 JSON Schema）。
 *
 * @module dsh-univer-turbo/tools/univer-contract
 */

import { readFileSync } from 'node:fs';

/**
 * 从一段 `{ ... }` 源码里取出**第一层**的键及其起始偏移。
 *
 * 偏移必须保留：同一个工具的参数表里，`required: true` 会出现在很多条目里，
 * 只有「切到该条目自己的片段」再判断，才不会把邻居的必填算到自己头上。
 *
 * @param {string} body - 含花括号的源码片段。
 * @returns {{key: string, start: number}[]} 键与偏移（保持出现顺序）。
 */
function topLevelEntries(body) {
  const entries = [];
  let depth = 0;
  for (let at = 0; at < body.length; at += 1) {
    const char = body[at];
    if (char === '{') depth += 1;
    else if (char === '}') depth -= 1;
    else if (depth === 1 && (char === '"' || /[A-Za-z_$]/.test(char))) {
      const match = /^(["']?)([A-Za-z0-9_$]+)\1\s*:/.exec(body.slice(at));
      if (match !== null) {
        entries.push({ key: match[2], start: at });
        at += match[0].length - 1;
      }
    }
  }
  return entries;
}

/**
 * 判断一个参数条目**自己**是否声明了 `required: true`。
 *
 * 只认条目对象第一层的 `required`：`region` 这种复合参数，它的嵌套属性里也有
 * `required: true`，但那说的是 region 内部的 left/top，不是 region 本身必填。
 *
 * @param {string} slice - 从 `key:` 到下一个键之间的源码。
 * @returns {boolean} 是否必填。
 */
function isRequired(slice) {
  let depth = 0;
  for (let at = 0; at < slice.length; at += 1) {
    const char = slice[at];
    if (char === '{') depth += 1;
    else if (char === '}') depth -= 1;
    else if (depth === 1 && char === 'r') {
      if (/^required:\s*true\b/.test(slice.slice(at))) return true;
    }
  }
  return false;
}

/**
 * 从 `parameters:` 之后取出配平的花括号片段。
 *
 * @param {string} source - 完整源码。
 * @param {number} from - 搜索起点。
 * @returns {string|undefined} 片段（含花括号）。
 */
function balancedObject(source, from) {
  const start = source.indexOf('{', from);
  if (start === -1) return undefined;
  let depth = 0;
  for (let at = start; at < source.length; at += 1) {
    if (source[at] === '{') depth += 1;
    else if (source[at] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, at + 1);
    }
  }
  return undefined;
}

/**
 * 解析出每个工具的 spec 参数表，并顺手转成注册表里的 JSON Schema 形状。
 *
 * @param {string} source - `lib/index.js` 的源码。
 * @returns {Map<string, {args: string[], required: string[], schema: object}>} 工具名 → 契约。
 */
export function parseToolContracts(source) {
  const contracts = new Map();
  for (const match of source.matchAll(/name: "(univer_[a-z_]+)",/g)) {
    const name = match[1];
    const parameters = source.indexOf('parameters:', match.index);
    const body = parameters === -1 ? undefined : balancedObject(source, parameters);
    if (body === undefined) {
      contracts.set(name, { args: [], required: [], schema: { type: 'object', properties: {}, required: [] } });
      continue;
    }
    const entries = topLevelEntries(body);
    const args = entries.map((entry) => entry.key);
    const required = [];
    const properties = {};
    for (const [index, entry] of entries.entries()) {
      // 只在自己的片段里判断 `required` / `type`（片段到下一个键为止）。
      const next = entries[index + 1]?.start ?? body.length;
      const slice = body.slice(entry.start, next);
      if (isRequired(slice)) required.push(entry.key);
      const type = /type:\s*"([a-z]+)"/.exec(slice)?.[1] ?? 'string';
      const items = /items:\s*\{\s*type:\s*"([a-z]+)"/.exec(slice)?.[1];
      properties[entry.key] = items === undefined ? { type } : { type: 'array', items: { type: items } };
    }
    contracts.set(name, { args, required, schema: { type: 'object', properties, required } });
  }
  return contracts;
}

/**
 * 读一个插件的 `lib/index.js` 并解析契约；文件不存在时返回 `undefined`。
 *
 * @param {string} file - 插件入口文件路径。
 * @returns {Map<string, {args: string[], required: string[], schema: object}>|undefined} 契约表。
 */
export function readToolContracts(file) {
  try {
    return parseToolContracts(readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}
