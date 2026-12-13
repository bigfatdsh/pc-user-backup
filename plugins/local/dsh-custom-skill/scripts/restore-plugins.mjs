#!/usr/bin/env node
/**
 * 从某一份备份里还原插件源码与规矩库。
 *
 * 默认只打印计划（dry-run）；加 `--yes` 才真正写盘。
 * 它**不碰** profile：还原完要不要重新安装，由你按提示自己决定——
 * 自动改 profile 属于破坏性操作，不该藏在还原脚本里。
 *
 * 用法：
 *   node scripts/restore-plugins.mjs --from D:\backups\dsh\2026-12-13_1027
 *   node scripts/restore-plugins.mjs --from … --yes
 *
 * @module dsh-custom-skill/scripts/restore-plugins
 */
import { cpSync, existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * 解析参数。
 * @param {string[]} argv 命令行。
 * @returns {{ from: string, yes: boolean }} 选项。
 */
function parseArgs (argv) {
  const options = { from: '', yes: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--yes') options.yes = true
    else if (arg === '--from') options.from = argv[++index] ?? ''
  }
  return options
}

/**
 * 列出一份目录备份会写回哪些顶层条目。
 * @param {string} stage 备份目录。
 * @returns {string[]} 条目名。
 */
function listItems (stage) {
  try {
    return readdirSync(stage, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
  } catch {
    return []
  }
}

const options = parseArgs(process.argv.slice(2))
if (options.from === '' || !existsSync(options.from)) {
  console.error('用法：node scripts/restore-plugins.mjs --from <备份目录> [--yes]')
  process.exit(2)
}

const home = homedir()
const stage = options.from
const manifestPath = join(stage, 'manifest.json')
if (existsSync(manifestPath)) {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  console.log(`备份时间：${manifest.at}（${manifest.stamp}）`)
}

const plan = []
if (existsSync(join(stage, 'src'))) plan.push({ from: join(stage, 'src'), to: join(home, '.dsh', 'src'), label: '插件源码' })
if (existsSync(join(stage, 'rulebook'))) plan.push({ from: join(stage, 'rulebook'), to: join(home, '.dsh', 'custom-skill'), label: '规矩库' })

if (plan.length === 0) {
  console.error(`这份备份里没有 src/ 或 rulebook/：${stage}`)
  console.error(`现有条目：${listItems(stage).join(', ') || '(空)'}`)
  process.exit(2)
}

console.log('还原计划：')
for (const item of plan) console.log(`  ${item.label.padEnd(6)} ${item.from}  →  ${item.to}`)

if (options.yes !== true) {
  console.log('\n这是演练。确认无误后加 --yes 真正写回。')
  process.exit(0)
}

for (const item of plan) cpSync(item.from, item.to, { recursive: true, force: true })
console.log('\n已写回。接下来手动做这两步（profile 只该由你或 plugin_manager 改）：')
console.log('  1) 在 DSH 里启用对应插件（或 plugin_manager install_bundle 指向 ~/.dsh/src/<插件>）')
console.log('  2) 跑一次插件自检，确认注入通道与目录都正常')
