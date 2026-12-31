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
ADAPTED.md                         # 本版针对 DSH 0.4.0-rc.2 的适配与验证记录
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

## 这一版（1.4.0 / 2026-12-31，DSH 0.4.0-rc.2）的要点

- **启用集合仍是 16 个**：11 个本地源码插件 + 5 个 registry 离线归档 + 0 个 fork；未启用的仍然不入档。
- **版本更新**：`@alanzhao/dsh-memory-lite@2.4.4`、`dsh-context@0.103.0`、`dsh-orb@0.4.0`、`dsh-pet@0.4.15`、`dsh-whale-widget@0.5.0`、`dsh-verify-gate@2.0.1`；`dsh-univer-office@0.8.3` 与 `dsh-univer-turbo@1.2.2` 保持原版。
- **`dsh-orb` fork 退役**：官方 0.4.0 已适配 DSH 0.4，并补齐 `@deepseek-ai/dsh-client-connection` 等 peer 声明；改用官方 registry 归档，删除 0.3.4 底座与 fork overlay。
- **`memory-lite@2.4.4` 回到纯上游**：上游 2.4.3 起已自行完成 `timer → std:timer` 与 DSH 0.4 适配，本备份不再保留那份本地补丁。
- **`dsh-verify-gate@2.0.1` 回到纯上游**：官方同时声明 DSH 0.3 与 0.4 两条兼容线。
- **DSH 0.4 兼容加固**：`dsh-computer-use-turbo`、`dsh-exec-optimizer`、`dsh-session-cost`、`dsh-tool-token-optimizer`、`@local/dsh-task-progress` 的 `engines.dsh` 从 `<0.4.0` 放宽为 `^0.3.0-rc.2 || ^0.4.0-rc.1`。旧区间能放行 0.4 预发布版，但会挡住即将发布的 `0.4.0` 正式版；新范围同时放行 rc 与正式版，且没有改动运行时代码。逐项记录与测试结果见 [ADAPTED.md](ADAPTED.md)。
- **profile 组合**：5 个内置 bundle + 16 个插件 bundle；`cordis.patch.yml` 按当前启用集合维护，并移除 DSH 0.4 已废弃的 `newFilePreview` 字段。
- **`dsh-whale-widget@0.5.0` 是上游大版本**：从 0.4.x 升级前请先备份 `~/.dsh`；旧 Web 配置只迁移用量记录与归档，角色、泡泡等偏好可能需要重配。仓库只备份插件与 profile，不包含个人数据目录。
- **验证**：全部启用插件的 DSH 版本约束、npm 归档完整性、隔离 profile 组合、相关单测与 DSH 0.4 契约检查均已执行，细节见 [ADAPTED.md](ADAPTED.md)。
- 只收**启用中**的 16 个；另有 3 个已安装但未启用，一个字节都没进档，也不在仓库里留下名字。

## 不要做的事

- 不要直接拿 `profile/cordis.patch.yml` 覆盖现网文件——它包含本机的 provider 路由与开关，
  覆盖错了会让整台机器起不来，请先 diff。
- 不要把 `node_modules` 一起提交：本地插件由 `link:` 装，依赖由 pnpm 现场解析。
