/**
 * 出厂冒烟：直接把**已安装**的 `dsh-univer-turbo` 装进真实 ToolRuntime 跑一遍。
 *
 * `test/` 验证的是仓库里这份源码；这个脚本验证的是**profile 里真正会被宿主加载的那份
 * 产物**（tgz 解出来的 lib/）。两者的差异正是发布事故的高发区：漏打包的文件、
 * 过期的 exports、装错版本。
 *
 * 用法：
 *   DSH_RUNTIME_DIR=/path/to/node_modules node tools/smoke-installed.mjs
 *
 * 默认从 `~/.dsh/profiles/desktop/node_modules` 读插件；可用环境变量覆盖：
 *   UNIVER_TURBO_DIR / UNIVER_OFFICE_DIR
 *
 * @module dsh-univer-turbo/tools/smoke-installed
 */

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { readToolContracts } from './univer-contract.mjs';

const HOME = homedir();
const RUNTIME = process.env.DSH_RUNTIME_DIR ?? join(HOME, '.dsh/profiles/desktop/node_modules');
const TURBO = process.env.UNIVER_TURBO_DIR ?? join(HOME, '.dsh/profiles/desktop/node_modules/dsh-univer-turbo');
const OFFICE = process.env.UNIVER_OFFICE_DIR ?? join(HOME, '.dsh/profiles/desktop/node_modules/dsh-univer-office');

/**
 * 加载真实运行时。
 *
 * @returns {Promise<{cordis: object, tools: object, prompt: object, scope: object}>} 运行时模块。
 */
async function loadRuntime() {
  const load = async (name) => import(pathToFileURL(join(RUNTIME, '@deepseek-ai', name, 'lib', 'index.js')).href);
  return { cordis: await load('cordis'), tools: await load('dsh-tools'), prompt: await load('dsh-system-prompt'), scope: await load('dsh-scope') };
}

/**
 * 用真实契约造 14 个「univer 风格」工具并注册到全局层。
 *
 * @param {object} ctx - 根上下文。
 * @param {Map<string, object>} contracts - 解析自插件的工具契约。
 * @returns {void}
 */
function registerFakeUniver(ctx, contracts) {
  for (const [name, contract] of contracts) {
    ctx.tools.register({
      name,
      description: `fake ${name}`,
      parameters: contract.schema,
      output: { schema: { type: 'object', additionalProperties: true, properties: {} }, render: (_args, value) => value.parts },
      async execute() {
        return { parts: [{ type: 'text', text: JSON.stringify({ ok: true, tool: name, rows: Array.from({ length: 60 }, (_, i) => ({ i })) }) }] };
      },
    });
  }
}

/**
 * 跑完整冒烟。
 *
 * @returns {Promise<object>} 关键事实（供人工核对）。
 */
export async function smoke() {
  const contracts = readToolContracts(join(OFFICE, 'lib/index.js'));
  assert.ok(contracts !== undefined && contracts.size > 0, `读不到 univer 插件契约：${OFFICE}`);

  const { cordis, tools, prompt, scope } = await loadRuntime();
  const root = new cordis.Context();
  await root.plugin(prompt.default);
  await root.plugin(tools.default);
  if (existsSync(join(RUNTIME, '@deepseek-ai', 'dsh-tool-executor-native', 'lib', 'index.js'))) {
    await root.plugin(await import(pathToFileURL(join(RUNTIME, '@deepseek-ai', 'dsh-tool-executor-native', 'lib', 'index.js')).href));
  }

  const univer = (ctx) => registerFakeUniver(ctx, contracts);
  univer.inject = ['tools'];
  await root.plugin(univer);

  const turbo = await import(pathToFileURL(join(TURBO, 'lib', 'index.js')).href);
  assert.equal(typeof turbo.apply, 'function', '产物没有导出 apply()');

  const agent = { id: 'smoke-agent' };
  const created = scope.createScope(root, agent);
  agent.ctx = created.ctx;
  turbo.apply(root, {});
  root.emit('agent/created', { agent });
  await new Promise((resolve) => setTimeout(resolve, 120));

  const view = root.tools.view(agent);
  const facade = view.registrations?.get('univer');
  assert.ok(facade !== undefined, '门面没有注册到这个 agent 作用域');
  const visible = [...(view.visible?.keys?.() ?? [])];
  for (const name of contracts.keys()) {
    assert.equal(visible.includes(name), false, `原始工具 ${name} 仍然对模型可见`);
  }

  // 门控：技能未加载时不声明，加载后才声明。
  let gated = 'not-supported';
  if (typeof facade.when === 'function') {
    gated = (await facade.when({ agent })) === false ? 'gated' : 'visible-too-early';
    assert.equal(gated, 'gated', '技能加载前门面就被声明了');
    agent.ctx.emit('tools/result', { name: 'skill', arguments: { name: 'univer' }, agent }, { isError: false });
    assert.equal(await facade.when({ agent }), true, '技能加载后门面仍然不可见');
  }

  // 能力投影：参数表必须覆盖上游声明的全部参数。
  const definition = root.tools.get('univer', agent);
  const properties = definition?.parameters?.properties ?? {};
  for (const [name, contract] of contracts) {
    for (const arg of contract.args) assert.ok(Object.hasOwn(properties, arg), `${name}.${arg} 不在门面 schema 里`);
  }

  const result = await definition.execute({ op: 'status', file: 'smoke.univer' }, {});
  const text = (result.parts ?? []).filter((part) => part.type === 'text').map((part) => part.text).join('\n');
  assert.match(text, /"tool":"univer_status"/, '门面没有把调用转发到底层工具');

  await root.fiber.dispose();
  return {
    turboVersion: JSON.parse(await (await import('node:fs/promises')).readFile(join(TURBO, 'package.json'), 'utf8')).version,
    tools: contracts.size,
    args: Object.keys(properties).length,
    gated,
    facadeChars: JSON.stringify(definition.parameters).length + definition.description.length,
  };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const facts = await smoke();
  console.log('冒烟通过', facts);
}
