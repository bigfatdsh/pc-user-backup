/**
 * 能力投影测试：门面 schema 必须**自动跟上**底层插件的真实参数表。
 *
 * 这一组测试存在的理由，正是这次升级暴露出来的问题：`dsh-univer-office` 给
 * `univer_export` 加了 `worksheetId` / `tableId`，而门面参数表是手抄的，
 * 于是模型根本不知道这两个参数存在。手抄表可以再过期一次，投影不会。
 *
 * 三条底线：
 * 1. **不漏**：上游声明的每个参数，都必须在门面 schema 里能传；
 * 2. **不假**：上游声明的必填，必须进本地校验（省掉一次注定失败的往返）；
 * 3. **不脆**：上游没装/没注册时，退回静态表且绝不抛错。
 */

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { facadeTypeOf, projectCapabilities } from '../lib/capabilities.js';
import { facadeParameters, facadeDescription, OPS, ARG_VOCABULARY } from '../lib/ops.js';
import { readToolContracts } from '../tools/univer-contract.mjs';

/** 已安装的 univer 插件入口（不存在时相关测试跳过）。 */
const PLUGIN = process.env.DSH_UNIVER_PLUGIN
  ?? join(homedir(), '.dsh/profiles/desktop/node_modules/dsh-univer-office/lib/index.js');

const CONTRACTS = existsSync(PLUGIN) ? readToolContracts(PLUGIN) : undefined;
const SKIP = CONTRACTS === undefined || CONTRACTS.size === 0;

/**
 * 用真实契约造一个「注册表」：`resolveTool` 返回宿主注册时的 JSON Schema 形状。
 *
 * @param {Map<string, {schema: object}>} contracts - 工具契约。
 * @returns {(name: string) => object|undefined} 解析器。
 */
function resolverFrom(contracts) {
  return (name) => {
    const contract = contracts.get(name);
    if (contract === undefined) return undefined;
    return { name, parameters: contract.schema, execute: async () => ({}) };
  };
}

test('类型归一：联合类型取第一个非 null，未知类型退化成 string', () => {
  assert.equal(facadeTypeOf('number'), 'number');
  assert.equal(facadeTypeOf('integer'), 'number');
  assert.equal(facadeTypeOf(['string', 'null']), 'string');
  assert.equal(facadeTypeOf(['null', 'number']), 'number');
  assert.equal(facadeTypeOf('date-time'), 'string');
  assert.equal(facadeTypeOf(undefined), 'string');
});

test('投影：上游声明的每个参数都出现在门面 schema 里（不漏）', { skip: SKIP }, () => {
  const capabilities = projectCapabilities(resolverFrom(CONTRACTS));
  const schema = facadeParameters(capabilities);
  const declared = new Set(ARG_VOCABULARY);
  for (const [tool, contract] of CONTRACTS) {
    for (const arg of contract.args) {
      assert.equal(Object.hasOwn(schema.properties, arg), true, `${tool}.${arg} 没有进 schema`);
      declared.add(arg);
    }
  }
  assert.deepEqual(new Set(capabilities.vocabulary), declared, '词表必须恰好等于上游参数全集');
  // 参数不写描述：这是门面「一个参数 ~20 字符」的前提。只有 batch 的两个自有参数例外。
  for (const [name, property] of Object.entries(schema.properties)) {
    if (name === 'ops' || name === 'force' || name === 'stopOnError' || name === 'op') continue;
    assert.equal(property.description, undefined, `${name} 不应带描述`);
  }
});

test('投影：必填集合以底层工具声明为准（不假）', { skip: SKIP }, () => {
  const capabilities = projectCapabilities(resolverFrom(CONTRACTS));
  for (const [op, spec] of Object.entries(OPS)) {
    const contract = CONTRACTS.get(spec.tool);
    if (contract === undefined) continue;
    assert.deepEqual(
      [...capabilities.requiredByOp[op]].sort(),
      [...contract.required].sort(),
      `${op} 的必填集与 ${spec.tool} 不一致`,
    );
  }
  // 具体回归：0.5.x 起写操作必须在 worktree 里做，缺 worktreeId 应本地拒绝。
  assert.ok(capabilities.requiredByOp.execute.includes('worktreeId'));
  assert.ok(capabilities.requiredByOp.svg.includes('page'));
});

test('投影：0.6.2 新增的 worksheetId / tableId 无需改代码即可生效', () => {
  const schema = {
    type: 'object',
    properties: {
      file: { type: 'string' },
      output: { type: 'string' },
      unitId: { type: 'string' },
      chartId: { type: 'string' },
      pivotId: { type: 'string' },
      pages: { type: 'array', items: { type: 'number' } },
    },
    required: ['file', 'output', 'unitId'],
  };
  const capabilities = projectCapabilities(() => ({ parameters: schema }));
  const parameters = facadeParameters(capabilities);
  assert.equal(parameters.properties.chartId.type, 'string');
  assert.equal(parameters.properties.pivotId.type, 'string');
  assert.equal(parameters.properties.pages.items.type, 'number');
  assert.deepEqual(capabilities.extras, ['chartId', 'pivotId'], '新参数按字典序追加，保证逐字节确定');
  assert.match(facadeDescription({ budget: 8, memo: true, capabilities }), /chartId, pivotId/);
});

test('投影：数组元素类型来自上游 items，而不是猜', () => {
  const capabilities = projectCapabilities(() => ({
    parameters: {
      type: 'object',
      properties: {
        pages: { type: 'array', items: { type: 'integer' } },
        elementIds: { type: 'array', items: { type: 'string' } },
      },
      required: [],
    },
  }));
  const parameters = facadeParameters(capabilities);
  assert.equal(parameters.properties.pages.items.type, 'number');
  assert.equal(parameters.properties.elementIds.items.type, 'string');
});

test('投影：上游没注册时退回静态表，绝不抛错', () => {
  const capabilities = projectCapabilities(() => undefined);
  assert.equal(capabilities.present.length, 0);
  assert.equal(capabilities.missing.length, Object.keys(OPS).length);
  const parameters = facadeParameters(capabilities);
  assert.equal(parameters.properties.file.type, 'string');
  assert.equal(parameters.required.join(','), 'op');
  // 抛错的解析器同样不能把装配弄坏。
  const broken = projectCapabilities(() => { throw new Error('registry is on fire'); });
  assert.equal(broken.missing.length, Object.keys(OPS).length);
});

test('投影：同样输入必须得到逐字节相同的签名（前缀缓存铁律）', { skip: SKIP }, () => {
  const first = projectCapabilities(resolverFrom(CONTRACTS));
  const second = projectCapabilities(resolverFrom(CONTRACTS));
  assert.equal(first.signature, second.signature);
  assert.equal(JSON.stringify(facadeParameters(first)), JSON.stringify(facadeParameters(second)));
  assert.equal(
    facadeDescription({ budget: 8, memo: true, capabilities: first }),
    facadeDescription({ budget: 8, memo: true, capabilities: second }),
  );
});

test('体积：门面 schema + 描述仍然远小于它取代的面板', { skip: SKIP }, () => {
  const capabilities = projectCapabilities(resolverFrom(CONTRACTS));
  const facadeChars = JSON.stringify(facadeParameters(capabilities)).length
    + facadeDescription({ budget: 8, memo: true, capabilities }).length;
  // 14 个真实工具的定义合计约 11.5k 字符；门面必须稳定在 1/4 以下（当前约 2.7k）。
  assert.ok(facadeChars < 11_500 / 4, `门面体积失控：${facadeChars}`);
});
