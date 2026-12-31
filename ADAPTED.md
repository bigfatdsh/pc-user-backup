# DSH 0.4.0-rc.2 适配记录

本文件记录 1.4.0 备份相对上一版（1.3.0 / DSH 0.4.0-rc.1）所做的升级与兼容加固。备份仍只收当时启用的 16 个插件；未启用的 3 个仍然只计入 `skippedCount`。

## 1. 回到官方版本，撤掉本地补丁和 fork

| 插件 | 旧 → 新 | 处理 |
|---|---|---|
| `@alanzhao/dsh-memory-lite` | 2.4.2（本地补丁）→ **2.4.4** | 使用 npm 官方 tarball。上游 2.4.3 已自行把 `timer` 注入键改为 `std:timer` 并声明 DSH 0.4；删除旧的本地 `ADAPTED.md` 补丁说明。 |
| `dsh-verify-gate` | 2.0.0（本地改 engines）→ **2.0.1** | 使用上游仓库正式版；官方 `engines.dsh` 为 `^0.3.0-rc.1 || ^0.4.0-rc.1`。 |
| `dsh-orb` | 0.3.5-dsh040.1（清单级 fork）→ **0.4.0** | 上游 0.4.0 已适配 DSH 0.4 并补齐 peer 声明；删除 `plugins/forks/dsh-orb`、旧 0.3.4 归档与 fork 依赖，改回 `profile/package.json` 里的 registry 版本。 |
| `dsh-context` | 0.101.0 → **0.103.0** | npm 官方归档替换。 |
| `dsh-pet` | 0.4.14 → **0.4.15** | npm 官方归档替换。 |
| `dsh-whale-widget` | 0.4.3 → **0.5.0** | npm 官方归档替换；0.5.0 是上游大版本，升级前需备份 `~/.dsh`，详见 README。 |

`dsh-univer-office@0.8.3` 与 `dsh-univer-turbo@1.2.2` 保持原版本；`dsh-univer-office` 的归档分片哈希与 `MANIFEST.json` 原值一致。

## 2. DSH 0.4 版本约束修复

上一版里以下 5 个本地插件仍声明 `>=0.3.0-rc.2 <0.4.0`。DSH 用 `semver.satisfies(runtimeVersion, range, { includePrerelease: true })` 检查，因此 `0.4.0-rc.1` / `0.4.0-rc.2` 这类预发布版能通过，但 `0.4.0` 正式版会被拒绝。为避免正式版发布后再次被拦，本版统一改为下面这条同时覆盖预发布与正式版的区间：

```text
^0.3.0-rc.2 || ^0.4.0-rc.1
```

- `dsh-computer-use-turbo@2.0.0`
- `dsh-exec-optimizer@2.2.0`
- `dsh-session-cost@1.4.0`
- `dsh-tool-token-optimizer@1.7.0`
- `@local/dsh-task-progress@0.6.1`

只改了包清单里的兼容声明与对应说明文字，**插件运行时代码没有改动**。`dsh-verify-gate@2.0.1` 与 `@alanzhao/dsh-memory-lite@2.4.4` 分别使用上游已经修好的声明；其余未声明 `engines.dsh` 的本地插件本来就不会被该检查拒绝。

## 3. profile 与 DSH 0.4 升级指南

- 按 `new-file-preview-removal` 指南，从 `profile/cordis.patch.yml` 移除已失效的 `ui-sidebar-documentpreview.config.newFilePreview`。
- 按 `compaction-pressure-trigger` 复核：本 profile 显式设置 `compaction-basic.thresholdRatio: 0.3`，低于新默认值，仍按 30% 触发；没有依赖被移除的扣除输出上限公式。
- 按 DSH 0.4 升级指南检索本地插件运行时代码：未使用被移除的 `agentCarrier`、`parentAgentOptionsForDelegation`、`agent/request-error`、`AgentLoop.create`、`@deepseek-ai/dsh-agent-tool-presentation`、`workspace.path` / `workspace.status()`、`renameWorkspace`、`workspace/rename`，也没有给 `ctx.on()` / `ctx.once()` 传布尔第三参数。
- `dsh-custom-skill` 只读取 `workspaceRegistry.list()`，没有依赖被移除的目录/状态字段。
- Cordis 事件参数、工具注册表、模型目录、辅助模型与工作区存储等其余 0.4 变更不涉及本 profile 的显式配置（`llm-pi-ai` 只配置自定义 `aliyun-maas` 路由，没有引用被移除的模型目录条目）。

## 4. Windows / 0.4 测试工具适配

- `@local/dsh-task-progress`：`tools/dsh-contract.mjs` 的 DSH 版本基线更新为 `0.4.0-rc.2`；`tools/cordis-probe.mjs` 按 ASAR 头的实际 JSON 长度解析（0.4 安装包的 header 含尾部对齐字节）；相关标签与文档同步。
- `dsh-exec-optimizer`：单元测试里的 POSIX `0600` 权限断言在 Windows 上跳过（Windows 的 mode 位不表示 ACL）；benchmark 报告按当前 Node 24.22.3 重新生成，保证测试一致。
- `dsh-tool-token-optimizer`：Windows 上跳过无意义的 POSIX mode 断言；无创建符号链接权限时跳过符号链接专项断言，其余用例照常执行。

## 5. 验证结果

- **版本范围**：按 DSH 的 `includePrerelease: true` 语义，对 11 个本地插件逐一校验 `0.4.0-rc.1`、`0.4.0-rc.2` 与 `0.4.0`；有 `engines.dsh` 的全部通过，未声明的视为不限制。`@alanzhao/dsh-memory-lite@2.4.4` 是官方仅支持 0.4 线的版本；其余显式声明双线的插件另行核对了 `0.3.0-rc.2`。
- **归档完整性**：下载时逐包校验了 npm 官方 `dist.shasum`（SHA-1）；分片 SHA-256 由落盘字节重新计算并写入 `MANIFEST.json`。`dsh-univer-office@0.8.3` 重新分片后两片 SHA-256 与上一版完全一致。
- **单测 / 契约检查**：
  - `dsh-computer-use-turbo`：136/136 通过。
  - `dsh-exec-optimizer`：103/103 通过。
  - `dsh-session-cost`：113 通过、0 失败、3 个真实宿主/日志探针按需跳过。
  - `dsh-tool-token-optimizer`：152 通过、0 失败、1 个跳过。
  - `dsh-univer-turbo`：55 通过、0 失败、14 个需外部运行时的用例跳过。
  - `dsh-verify-gate`：57/57 通过。
  - `@local/dsh-task-progress`：`tools/evaluate.mjs` 25/25 通过（含真实 `app.asar` 契约与真实 Cordis 投影探针）。
  - `dsh-custom-skill`：57/57 通过；`dsh-pet-bibo-voice`：15/15 通过。
  - `@alanzhao/dsh-memory-lite` 的 npm 发布包未带 tests 目录；以 npm 官方 tarball 及哈希校验为准。
- **隔离 profile**：见下方“隔离加载”记录。

### 隔离加载

- 用 `install.mjs --profile <隔离目录> --copy --profile-config` 还原，使用 DSH 自带的 pnpm 11.28.5 安装依赖（`autoInstallPeers: false`、`nodeLinker: hoisted`）成功。
- 用 DSH 0.4.0-rc.2 的 `@deepseek-ai/dsh-app-boot` `loadProfile` 读取隔离 profile：**21 个 bundle 层全部命中**（5 个内置 + 16 个插件），`skippedBundles` 为空；`dsh --profile <隔离 profile> --dump-config` 退出码 0，未出现 `skipping profile bundle` / `disabling profile plugin` / `error`。
- 负向对照：临时把 `dsh-computer-use-turbo` 的 `engines.dsh` 改成真实不兼容的 `^0.3.0-rc.1`，`loadProfile` 正确报告 `incompatible with dsh 0.4.0-rc.2` 并列出跳过；恢复后再次加载为空。
- 隔离验证在当前机器的 DSH 0.4.0-rc.2 上进行；目标 PC（`C:/Users/86133`）的真机启动与登录不在本次可访问范围内。
