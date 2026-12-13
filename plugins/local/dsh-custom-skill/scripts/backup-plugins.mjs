#!/usr/bin/env node
/**
 * 一键备份：插件源码 + 规矩库 + profile 激活清单。
 *
 * 为什么需要它：2026-12-13 那次 DSH 覆盖安装把 `D:\dsh\开发` 整个抹掉了
 * （插件源码、TDX 源码、十几份报告全没了，回收站也没有）。从那以后源码搬到了
 * `~/.dsh/src`，但**备份目标必须在 `.dsh` 之外**——升级会清理 `.dsh` 下的临时目录。
 *
 * 设计约束：
 *   - 只读源目录，只写备份根目录；
 *   - 删除只发生在本脚本自己创建的、名字符合时间戳格式的子目录里；
 *   - `--dry-run` 只打印计划，不写任何东西。
 *
 * 用法：
 *   node scripts/backup-plugins.mjs
 *   node scripts/backup-plugins.mjs --dest D:\backups\dsh --keep 10
 *   node scripts/backup-plugins.mjs --dry-run
 *
 * @module dsh-custom-skill/scripts/backup-plugins
 */
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** 备份根目录：放在 `.dsh` 之外，避免被升级清理。 */
const DEFAULT_DEST = 'D:\\backups\\dsh'
/** 保留份数。 */
const DEFAULT_KEEP = 10
/** 本脚本创建的目录名格式；删除只认这种名字。 */
const STAMP_PATTERN = /^\d{4}-\d{2}-\d{2}_\d{4}$/u

/**
 * 解析参数。
 * @param {string[]} argv 命令行。
 * @returns {{ dest: string, keep: number, dryRun: boolean }} 选项。
 */
function parseArgs (argv) {
  const options = { dest: DEFAULT_DEST, keep: DEFAULT_KEEP, dryRun: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--dry-run') options.dryRun = true
    else if (arg === '--dest') options.dest = argv[++index] ?? options.dest
    else if (arg === '--keep') options.keep = Math.max(1, Number(argv[++index]) || DEFAULT_KEEP)
  }
  return options
}

/**
 * 时间戳目录名：`2026-12-13_1045`。
 * @param {Date} date 时间。
 * @returns {string} 名字。
 */
function stampOf (date) {
  const pad = (value) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_${pad(date.getHours())}${pad(date.getMinutes())}`
}

/**
 * 递归统计目录体积。
 * @param {string} target 目录。
 * @returns {{ files: number, bytes: number }} 统计。
 */
function measure (target) {
  let files = 0
  let bytes = 0
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      else {
        files += 1
        bytes += statSync(full).size
      }
    }
  }
  walk(target)
  return { files, bytes }
}

/**
 * 收集要备份的条目；不存在的直接跳过并记录。
 * @returns {Array<{ name: string, from: string, kind: 'dir' | 'file' }>} 条目。
 */
function collectTargets () {
  const home = homedir()
  const profile = process.env.DSH_PROFILE ?? 'desktop'
  const profileDir = process.env.DSH_PROFILE_DIR ?? join(home, '.dsh', 'profiles', profile)
  const candidates = [
    { name: 'src', from: join(home, '.dsh', 'src'), kind: 'dir' },
    { name: 'rulebook', from: join(home, '.dsh', 'custom-skill'), kind: 'dir' },
    { name: 'profile-package', from: join(profileDir, 'package.json'), kind: 'file' },
    { name: 'profile-patch', from: join(profileDir, 'cordis.patch.yml'), kind: 'file' },
    { name: 'profile-bundles', from: join(profileDir, 'cordis.yml'), kind: 'file' },
  ]
  return candidates.filter(item => existsSync(item.from))
}

/**
 * 主流程。
 * @returns {void} 完成。
 */
function main () {
  const options = parseArgs(process.argv.slice(2))
  const now = new Date()
  const stamp = stampOf(now)
  const stageDir = join(options.dest, stamp)
  const archive = join(options.dest, `${stamp}.tgz`)
  const targets = collectTargets()

  console.log(`备份到：${options.dest}`)
  console.log(`本次标记：${stamp}`)
  if (targets.length === 0) {
    console.error('没有任何可备份的内容，检查路径。')
    process.exit(2)
  }
  for (const item of targets) {
    if (item.kind === 'file') {
      console.log(`  ${item.name.padEnd(16)} ${item.from} (${statSync(item.from).size}B)`)
    } else {
      const stats = measure(item.from)
      console.log(`  ${item.name.padEnd(16)} ${item.from} (${stats.files} 文件 / ${Math.round(stats.bytes / 1024)} KB)`)
    }
  }

  if (options.dryRun) {
    console.log('\n--dry-run：只打印计划，没有写任何东西。')
    return
  }

  mkdirSync(stageDir, { recursive: true })
  for (const item of targets) {
    const to = join(stageDir, item.name)
    if (item.kind === 'file') cpSync(item.from, to)
    else cpSync(item.from, to, { recursive: true })
  }
  writeFileSync(join(stageDir, 'manifest.json'), `${JSON.stringify({
    at: now.toISOString(),
    stamp,
    dshProfile: process.env.DSH_PROFILE ?? null,
    items: targets.map(item => ({ name: item.name, from: item.from, kind: item.kind })),
  }, null, 2)}\n`, 'utf8')

  // 再压一份 tgz：单文件好拷走。
  const tar = spawnSync('tar', ['-czf', archive, '-C', stageDir, '.'], { stdio: 'inherit' })
  if (tar.status !== 0) console.warn('（tar 打包失败，目录备份本身是完整的）')

  // 轮转：只删本脚本自己造的、名字符合时间戳格式的旧目录。
  const existing = readdirSync(options.dest, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && STAMP_PATTERN.test(entry.name))
    .map(entry => entry.name)
    .sort()
    .reverse()
  const doomed = existing.slice(options.keep)
  for (const name of doomed) {
    rmSync(join(options.dest, name), { recursive: true, force: true })
    rmSync(join(options.dest, `${name}.tgz`), { force: true })
    console.log(`清理旧备份：${name}`)
  }

  console.log(`\n完成：${stageDir}`)
  if (existsSync(archive)) console.log(`打包：${archive}`)
  console.log(`保留份数：${Math.min(existing.length, options.keep)} / ${options.keep}`)
}

main()
