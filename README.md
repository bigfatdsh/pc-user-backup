# 电脑用户备份 — DeepSeek Harness 插件与 profile 组合

这台机器上**正在启用**的 DSH 插件的快照：本地插件源码、registry 离线归档、一个清单级 fork，以及决定组合顺序的 profile 配置。
目标只有一个：**换机或重装 DSH 后，能把这套插件环境一字不差拼回去。**

- 收录口径：只收当前处于启用状态的插件（在 `dsh.profile.bundles` 里、且没被 `cordis.patch.yml` 的 `disabled: true` 关掉）。
  装了但没开的，**一个文件都不进档、也不列名单**；`MANIFEST.json` 只用 `skippedCount` 记个数。
- 备份时间 / 对应 DSH 版本 / 插件清单：见 [MANIFEST.json](MANIFEST.json)
- 还原脚本：[install.mjs](install.mjs)（默认只打印计划，加 `--copy` 才写盘）

## 目录结构

```
MANIFEST.json                      # 权威清单：每个插件的名字/版本/种类/路径/是否启用
install.mjs                        # 还原脚本
profile/package.json               # 原机 profile 的依赖与 dsh.profile.bundles（组合顺序）
profile/cordis.patch.yml           # 原机 profile 的补丁层
plugins/local/<slug>/              # link: 装的本地插件源码（已剔除 node_modules）
plugins/registry/<name>-<ver>.tgz  # registry 包的原样归档；超过单文件上限的切成 .partN
plugins/forks/<name>/package.json  # fork 的清单覆盖件（重产物沿用 registry 归档，不重复入 git）
```

## 怎么还原

```bash
# 1) 先看计划（不写任何东西）
node install.mjs --profile "<profile 目录>"          # Windows 形如 C:\Users\<你>\.dsh\profiles\desktop

# 2) 本地插件 + fork 落到 <profile>/vendor；也可以 --root 指定落点
node install.mjs --profile "<profile 目录>" --copy

# 3) registry 包：脚本会打印离线 pnpm add 命令（已带镜像，避免默认源卡死）
# 4) profile 组合：脚本把两份配置写成 *.from-backup，请手工比对后再替换
node install.mjs --profile "<profile 目录>" --copy --profile-config
```

装完后用宿主自己的两句话验收：

- `list_bundles`：每个 bundle 的 `error` 应为空、`rows` 非空；
- `list_plugins`：对应行应为 `fiberPhase: "active"`。

## 这一版（1.3.0 / 2026-12-27，DSH 0.4.0-rc.1）的要点

- **启用集合仍是 16 个**：11 个本地源码插件 + 4 个 registry 离线归档 + 1 个清单级 fork；未启用的仍然不入档。
- **版本更新**：`dsh-context@0.101.0`、`dsh-whale-widget@0.4.3`、`@alanzhao/dsh-memory-lite@2.4.2`、`dsh-univer-office@0.8.3`。
- **`dsh-univer-office` 改用官方 0.8.3**：官方已支持 DSH 0.4，不再保留 0.7.0 本地 fork。离线归档为 `plugins/registry/dsh-univer-office-0.8.3.tgz.part1` / `.part2`，共 40.6 MB。
- **`dsh-orb` 改为清单级 fork**：底座仍是上游 0.3.4（`plugins/registry/dsh-orb-0.3.4.tgz.part1~3`），overlay 增加 `engines.dsh: ^0.4.0-rc.1`、保留 0.4 范围，并补上 Mesh 漏声明的 `@deepseek-ai/dsh-client-connection`，版本为 `0.3.5-dsh040.1`。
- **`dsh-verify-gate`**：本地 2.0.0 已将 `engines.dsh` 更新到 `^0.4.0-rc.1`。
- **`memory-lite@2.4.2`**：本地仅保留 1 行 DSH 0.4 的 `timer → std:timer` 适配，详见该插件的 `ADAPTED.md`。
- **profile 组合**：5 个内置 bundle + 16 个插件 bundle；`cordis.patch.yml` 已按当前启用集合裁剪，停用条目不写入。
- **fork 还原注意**：`link:` 装法不会替 fork 装运行时依赖，必须先在 fork 目录执行 `pnpm install --prod`，再安装 bundle。
- 只收**启用中**的 16 个；另有 3 个已安装但未启用，一个字节都没进档，也不在仓库里留下名字。

## 不要做的事

- 不要直接拿 `profile/cordis.patch.yml` 覆盖现网文件——它包含本机的 provider 路由与开关，
  覆盖错了会让整台机器起不来，请先 diff。
- 不要把 `node_modules` 一起提交：本地插件由 `link:` 装，依赖由 pnpm 现场解析。
