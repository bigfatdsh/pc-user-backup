#!/usr/bin/env node
/**
 * 电脑用户备份 — 还原脚本。
 *
 * 用法：
 *   node install.mjs --profile <profile 目录>                    # 只打印计划
 *   node install.mjs --profile <profile 目录> --copy             # 真正写入
 *   node install.mjs --profile <profile 目录> --copy --root <目录>  # 自定义本地插件落点（默认 <profile>/vendor）
 *   node install.mjs --profile <profile 目录> --profile-config   # 额外把 profile/ 两份配置存成 *.from-backup
 *
 * 做三件事：
 *   1. plugins/local/*   → 复制到 <root>/<插件目录名>；
 *   2. plugins/forks/*   → 从 upstream 归档解包、覆盖 package.json，再打印装依赖与挂载的命令；
 *   3. plugins/registry/ → 打印离线安装命令（tgz 若被切成 .partN 会先拼回去）。
 * profile/ 下的 package.json 与 cordis.patch.yml **默认只读、不覆盖**：它们决定了组合顺序，
 * 覆盖错了会让整台机器起不来，所以要用 --profile-config 且只写成 *.from-backup 供你比对。
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, cpSync, rmSync, readdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
const get = (flag) => {
  const index = args.indexOf(flag)
  return index >= 0 ? args[index + 1] : undefined
}
const profile = get('--profile')
const shouldCopy = args.includes('--copy')
const withProfileConfig = args.includes('--profile-config')

if (profile === undefined) {
  console.error('用法：node install.mjs --profile <profile 目录> [--copy] [--root <目录>] [--profile-config]')
  process.exit(2)
}

const manifest = JSON.parse(readFileSync(join(ROOT, 'MANIFEST.json'), 'utf8'))
const locals = manifest.plugins.filter((p) => p.kind === 'local')
const forks = manifest.plugins.filter((p) => p.kind === 'fork')
const registry = manifest.plugins.filter((p) => p.kind === 'registry' && p.error === undefined)
const root = get('--root') ?? join(profile, 'vendor')

const dirNameOf = (name) => name.replace('@', '').replace('/', '__').replace(/^[a-z]+__/u, '')

console.log(`备份生成于 ${manifest.generatedAt}，对应 DSH ${manifest.dsh?.version ?? '(未记录)'}`)
console.log(`本地插件落点：${root}`)
console.log(`插件 ${manifest.plugins.length} 个：本地 ${locals.length}、fork ${forks.length}、registry ${registry.length}\n`)

// ── 1. 本地插件 ────────────────────────────────────────────────────────────
for (const plugin of locals) {
  const slug = plugin.name.replace('@', '').replace('/', '__')
  const from = join(ROOT, 'plugins', 'local', slug)
  const to = join(root, dirNameOf(plugin.name))
  if (!existsSync(from)) {
    console.warn(`⚠ 缺少本地插件目录：${from}`)
    continue
  }
  if (!shouldCopy) {
    console.log(`[计划] ${plugin.name}@${plugin.version} -> ${to}`)
    continue
  }
  mkdirSync(root, { recursive: true })
  rmSync(to, { recursive: true, force: true })
  cpSync(from, to, { recursive: true })
  console.log(`已复制 ${plugin.name}@${plugin.version} -> ${to}`)
}

// ── 2. fork：上游归档 + 清单覆盖件 ──────────────────────────────────────────
for (const fork of forks) {
  let base = join(ROOT, fork.base)
  const overlay = join(ROOT, fork.overlay)
  const to = join(root, dirNameOf(fork.name))
  console.log(`\n[FORK] ${fork.name}@${fork.version}（上游 ${fork.upstream}）`)
  if (Array.isArray(fork.parts) && fork.parts.length > 0) {
    const joinedDir = join(ROOT, '.joined')
    mkdirSync(joinedDir, { recursive: true })
    base = join(joinedDir, `${fork.name}-${fork.upstream}.tgz`)
    if (!existsSync(base)) {
      const chunks = []
      for (const part of fork.parts) {
        const partPath = join(ROOT, part.path)
        if (!existsSync(partPath)) throw new Error(`缺少分片：${partPath}`)
        chunks.push(readFileSync(partPath))
      }
      writeFileSync(base, Buffer.concat(chunks))
      console.log(`已拼接 fork 底座 ${fork.name}@${fork.upstream}`)
    }
  }
  if (!existsSync(base) || !existsSync(overlay)) {
    console.warn('⚠ 缺少 base 归档或 overlay 清单，跳过')
    continue
  }
  if (shouldCopy) {
    const tmp = join(ROOT, '.joined', `fork-${Date.now()}`)
    mkdirSync(tmp, { recursive: true })
    execFileSync('tar', ['-xzf', base, '-C', tmp], { stdio: 'inherit' })
    const extracted = join(tmp, 'package')
    rmSync(to, { recursive: true, force: true })
    mkdirSync(dirname(to), { recursive: true })
    cpSync(existsSync(extracted) ? extracted : tmp, to, { recursive: true })
    rmSync(tmp, { recursive: true, force: true })
    cpSync(overlay, join(to, 'package.json'))
    console.log(`已解包并覆盖清单 -> ${to}`)
  } else {
    console.log(`[计划] 解包 ${fork.base} -> ${to}，再用 ${fork.overlay} 覆盖 package.json`)
  }
  console.log('  ⚠ link: 装法不会替 fork 装依赖，必须补一步：')
  console.log(`    cd "${to}" && pnpm install --prod --registry=https://registry.npmmirror.com`)
  console.log(`    plugin_manager install_bundle  target: ${to}`)
}

// ── 3. registry 包 ─────────────────────────────────────────────────────────
if (registry.length > 0) {
  const joinedDir = join(ROOT, '.joined')
  mkdirSync(joinedDir, { recursive: true })
  const specs = []
  for (const plugin of registry) {
    const out = join(joinedDir, `${plugin.name}-${plugin.version}.tgz`)
    if (plugin.split === true && Array.isArray(plugin.parts)) {
      if (!existsSync(out)) {
        const chunks = []
        for (const part of plugin.parts) {
          const partPath = join(ROOT, part.path)
          if (!existsSync(partPath)) throw new Error(`缺少分片：${partPath}`)
          chunks.push(readFileSync(partPath))
        }
        writeFileSync(out, Buffer.concat(chunks))
        console.log(`已拼接 ${plugin.name}@${plugin.version}`)
      }
    } else if (existsSync(join(ROOT, plugin.path))) {
      cpSync(join(ROOT, plugin.path), out)
    }
    specs.push(out)
  }
  console.log('\nregistry 包请这样装（离线 tgz，不走默认源）：')
  console.log(`  cd "${profile}"`)
  console.log(`  pnpm add ${specs.map((spec) => `"${spec}"`).join(' ')} --registry=https://registry.npmmirror.com`)
}

// ── 4. profile 配置（只读备份，不覆盖） ──────────────────────────────────────
console.log('\nprofile 组合（决定插件顺序，不要盲覆盖）：')
for (const [label, rel] of [['package.json', manifest.profile?.packageJson], ['cordis.patch.yml', manifest.profile?.patch]]) {
  if (typeof rel !== 'string') continue
  const from = join(ROOT, rel)
  if (!existsSync(from)) continue
  const to = join(profile, `${label}.from-backup`)
  if (withProfileConfig) {
    cpSync(from, to)
    console.log(`  已写入 ${to}（请与现网 ${label} 手工比对后再替换）`)
  } else {
    console.log(`  [计划] ${rel} -> ${to}`)
  }
}

console.log(`\n提醒：profile/package.json 里的 link: 路径来自原机；如果这次落点换了目录，`)
console.log(`      替换前把对应的 link: 目标改成 ${root} 下的新路径。`)

const skippedCount = Number(manifest.skippedCount ?? 0)
console.log(`\n本地 ${locals.length} 个、fork ${forks.length} 个、registry ${registry.length} 个（本备份只收当时处于启用状态的插件）。`)
if (skippedCount > 0) console.log(`当时另有 ${skippedCount} 个已安装但未启用的插件：未收录，也不列名单。`)
if (!shouldCopy) console.log('（加 --copy 才会真正写入磁盘）')
