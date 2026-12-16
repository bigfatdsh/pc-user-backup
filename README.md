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

## 这一版（1.2.0 / 2026-12-16，DSH 0.3.0-rc.2）的要点

- **启用集合扩到 16 个**：11 个本地插件 + 4 个 registry 包 + 1 个清单级 fork；未启用的仍然不入档。
- **新增启用**：`dsh-computer-use-turbo@2.0.0`、`dsh-verify-gate@2.0.0`（本地），
  `dsh-orb@0.3.4`（registry；离线归档 88.9 MB，切成 3 个分片）。
- **版本更新**：`dsh-exec-optimizer@2.2.0`、`dsh-session-cost@1.4.0`、
  `dsh-tool-token-optimizer@1.7.0`、`@local/dsh-task-progress@0.6.1`、
  `dsh-univer-turbo@1.2.2`。
- **`dsh-univer-office` 仍是 fork 形态**：上游 0.7.0 的 peer 只写到 `^0.2.2-rc.1`，在 0.3.0 上会被判
  `incompatible-version`（bundle `rows` 为空，14 个 `univer_*` 工具与预览面板全不加载）。修复只改三处声明：
  `version`、`engines.dsh`、8 个 peer 区间；**包内代码零改动**。
  - 本仓库的 `plugins/registry/dsh-univer-office-0.7.0.tgz` 是它的上游底座（40 MB 压缩），
    `plugins/forks/dsh-univer-office/package.json` 是覆盖清单。
  - **坑**：`link:` 装法不会替 fork 装依赖，必须在该目录内 `pnpm install --prod`，
    否则宿主报 `ERR_MODULE_NOT_FOUND: Cannot find package '@puppeteer/browsers'`。
  - 单独的说明与脚本也在：<https://github.com/bigfatdsh/dsh-univer-office>
- **profile 组合**：5 个内置 bundle（含会话检索、会话标题两个实验 bundle）+ 16 个插件 bundle；
  `cordis.patch.yml` 已带上 DSH 0.3.0-rc.2 下的 exec-optimizer 2.2.0 配置、compaction-basic、dsh-context 等覆盖。
- 只收**启用中**的 16 个；另有 3 个已安装但未启用的插件，一个字节都没进档，仓库里也不出现它们的名字。

## 不要做的事

- 不要直接拿 `profile/cordis.patch.yml` 覆盖现网文件——它包含本机的 provider 路由与开关，
  覆盖错了会让整台机器起不来，请先 diff。
- 不要把 `node_modules` 一起提交：本地插件由 `link:` 装，依赖由 pnpm 现场解析。
