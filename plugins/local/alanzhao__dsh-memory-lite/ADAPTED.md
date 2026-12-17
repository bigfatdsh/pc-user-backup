# 本地适配说明（@alanzhao/dsh-memory-lite）

## Current：纯上游 2.2.0，无本地代码改动

本目录现在与 npm `@alanzhao/dsh-memory-lite@2.2.0` 的发布内容**逐字节一致**（本文件除外）。

2026-12-17 从 2.1.0 升级：解包 npm 2.2.0 tarball（sha512 与 registry integrity 核对一致）
整体覆盖，未手工改 lib。2.2.0 要点：5 个记忆工具声明 `host: 'independent'` 并修复
PTC 工具根（`run_code`）/执行宿主包装下 L0 目录与宪章注入被静默跳过的问题；
`private/` 隐私门控改为当步立即生效。`engines.dsh = ">=0.1.2-rc.1"`，
在 DSH 0.3.0-rc.3 上声明兼容（上游对 0.3.0-rc.1 实测 191/191 通过）。

## 为什么之前是 fork，现在不是

旧目录是 `0.4.1-adapted.1`，当时为修上游两个问题做了最小改动：

1. 模型自带 Markdown 列表时，`writeNewMemory` / `appendCurrent` 无条件加 `- `，
   写出 `- - 已写入…`、空行变 `- `、重复行被当新内容。
2. `summaryOf` 直接压缩原文，L0 目录里混入 `#` 标题等噪声。

2.1.0 的上游实现已经把第 1 条修掉：`lib/patch.js` 的 `bulletLines()` 会折叠
堆叠的项目符号（`- - x` → `- x`）、丢弃纯标记行与空行；`appendCurrent` 用
`lineKey()` 做「标记无关」去重，重复行不再重复追加。因此 fork 的主要理由消失，
按「能跟上游就跟上游」的原则改为纯上游，减少升级负债。

第 2 条（`summaryOf` 归一化）上游仍未做，但影响只在 L0 目录的一行摘要，且
2.1.0 的目录已改为按 topic 分组。先按上游原样运行；只有在真实写入后目录确实
出现噪声时，才重新加最小补丁，并在此处记下补丁内容。

## 本机运行前提：依赖解析

本插件在 profile 里以 `link:` 安装（`profiles/desktop/node_modules/@alanzhao/dsh-memory-lite`
指向本目录）。运行时它只直接依赖 `@deepseek-ai/schemastery`，peer 由宿主注入。

注意：实测本目录**没有** `node_modules/`，profile 的 `node_modules/@deepseek-ai/` 也不存在，
而 `lib/config.js` 确实 `import z from '@deepseek-ai/schemastery'`，当前仍能正常激活——
说明宿主加载器自己解析了这类核心包。若某次升级后出现
`Cannot find package '@deepseek-ai/schemastery'` / 「1 entry did not activate」，
再按旧办法在 `node_modules/@deepseek-ai/schemastery` 建软链指向可解析的真实副本。

## 数据兼容 / 存储根迁移（2026-12-13 已执行）

2.1.0 起是「统一主题库」：`~/.agent-memory/memories/<topic>/`，**不再有 `peers/<peer>/`**。
README 没有提供自动迁移，所以升级后第一次启动只会建空库（并写入全局 `AGENTS.md` 宪章），
旧记忆对模型不可见。

已手工迁移（只迁当前工作区 `workspace-52775fb8`，其余 peer 原样留档）：

1. `peers/workspace-52775fb8/memories/{entities,experiences,preferences}/*.md`
   → `~/.agent-memory/memories/` 同名目录（逐字节校验一致）。
2. 旧 `_index.md` 的 `- 路径: 摘要` 行并入新 `_index.md`，保留原摘要，
   格式对齐 2.1.0 `renderIndex()`（preferences 置顶，其余按 mtime 倒序）。
3. 迁移前后备份：`D:\dsh\开发\_snapshots\plugins-20261212-234043\agent-memory\`（升级前）、
   `D:\dsh\开发\_snapshots\agent-memory-20261213-083952\`（迁移前）。

`peers/` 目录保留为只读归档，插件不再读写它。以后再升级只需重新执行同样的搬迁（若有新 peer 数据）。
记忆文件格式未变：`# 标题` + `## Current` / `## History` / `## Related`。

## 升级上游时

1. 拉取新版本 tarball → 解压覆盖本目录（不要手工改 lib）。
2. 改此文件，并同步 `version` 之外不需要任何本地改动。
3. `install_bundle` 让 pnpm 重建链接，然后重启 DSH。
