# 电脑用户备份 — DeepSeek Harness 插件与 profile 组合

这台机器上**正在启用**的 DSH 插件的快照：本地插件源码、registry 离线归档，以及决定组合顺序的 profile 配置。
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
```

## 怎么还原

```bash
# 1) 先看计划（不写任何东西）
node install.mjs --profile "<profile 目录>"          # Windows 形如 C:\Users\<你>\.dsh\profiles\desktop

# 2) 本地插件落到 <profile>/vendor；也可以 --root 指定落点
node install.mjs --profile "<profile 目录>" --copy

# 3) registry 包：脚本会打印离线 pnpm add 命令（已带镜像，避免默认源卡死）
# 4) profile 组合：脚本把两份配置写成 *.from-backup，请手工比对后再替换
node install.mjs --profile "<profile 目录>" --copy --profile-config
```

装完后用宿主自己的两句话验收：

- `list_bundles`：每个 bundle 的 `error` 应为空、`rows` 非空；
- `list_plugins`：对应行应为 `fiberPhase: "active"`。

## 这一版（1.3.0 / 2026-12-17，DSH 0.3.0-rc.3）的要点

- **版本更新**：`@alanzhao/dsh-memory-lite@2.2.0`（纯上游覆盖，见目录内 ADAPTED.md）、
  `dsh-context@0.96.0`、`dsh-whale-widget@0.4.3`（registry 归档替换，sha512 与 npm 官方 integrity 核对一致）。
- **`dsh-univer-office` fork 退役，改回 registry 形态**：上游 `0.8.1` 的 peer 已声明 `^0.3.0-rc.1`，
  原生兼容 0.3.0-rc.3，不再需要清单覆盖；`engines.node = ^24.22.3 || >=26.13.1`，
  Desktop 自带 Node 24.22.3 恰好满足。14 个 `univer_*` 工具与 0.7.0 逐项一致、bundle 补丁不变，
  `dsh-univer-turbo@1.2.2` 的门面收敛继续适用。旧 `dsh-univer-office-0.7.0.tgz` 底座与
  `plugins/forks/` 覆盖件已移出归档；profile 里它从 `link:` 改为 registry 版本 `0.8.1`。
- **rc.2 → rc.3 适配**（按官方升级指南 v0.3.0-rc.2 四项逐条核对）：
  - `ui-cua.enabled` 在 rc.3 默认 `true`（rc.2 默认 `false`）。本机 GUI 自动化走 dsh-orb 的
    computer-use 预设，不用原生 cua 工具，故 `profile/cordis.patch.yml` 显式加了 `ui-cua.enabled: false`
    保持原行为；这同时避免 rc.3 原生 CUA 默认注册的内置 `computer-use` skill（`offerSkill` 默认 `true`）
    覆盖用户/自定义目录的同名 skill。想用原生电脑操作，把该条改成 `true` 或删掉即可。
  - 内置 chat 预设只给网页工具、省略工作目录提示：本备份的补丁没有覆盖 `preset-chat.config.plugins`，无需迁移。
  - 其余两项（CUA 原生构建清理、computer-use skill 默认注册）不触及本备份插件使用的表面；前者只影响源码 checkout。
- **兼容性验证**（对运行中的 DSH 0.3.0-rc.3 / Node 24.22.3）：16 个插件的 `engines.dsh` / dsh peer
  全部接受 rc.3；`dsh-orb@0.3.4`、`dsh-pet@0.4.14` 归档与 npm 现版逐字节核对一致（分片 sha256 全匹配）。
  本地插件单元测试全绿，仅 exec-optimizer 有一项环境性断言失败（统计文件 0600 权限断言，
  Windows 恒报 0666，102/103，非插件缺陷）。
- **profile 组合**：5 个内置 bundle（含会话检索、会话标题两个实验 bundle，rc.3 仍在）+ 16 个插件 bundle，
  顺序不变；`cordis.patch.yml` 保留 exec-optimizer 2.2.0 配置、compaction-basic、dsh-context 等覆盖。
- 只收**启用中**的 16 个；另有 3 个已安装但未启用的插件一个字节都没进档（`skippedCount=3`，源机口径）。

## 上一版（1.2.0 / 2026-12-16，DSH 0.3.0-rc.2）

- 启用集合扩到 16 个：新增 `dsh-computer-use-turbo@2.0.0`、`dsh-verify-gate@2.0.0`（本地）、
  `dsh-orb@0.3.4`（registry，88.9 MB 切 3 分片）；更新 `dsh-exec-optimizer@2.2.0`、
  `dsh-session-cost@1.4.0`、`dsh-tool-token-optimizer@1.7.0`、`@local/dsh-task-progress@0.6.1`、
  `dsh-univer-turbo@1.2.2`。
- 当时 `dsh-univer-office` 为清单级 fork（`0.7.0-dsh030.1`，只改 `version`/`engines.dsh`/8 个 peer 区间，
  包内代码零改动）；1.3.0 起因上游 0.8.1 原生支持 0.3.0 而退役。

## 不要做的事

- 不要直接拿 `profile/cordis.patch.yml` 覆盖现网文件——它包含本机的 provider 路由与开关，
  覆盖错了会让整台机器起不来，请先 diff。
- 不要把 `node_modules` 一起提交：本地插件由 `link:` 装，依赖由 pnpm 现场解析。
