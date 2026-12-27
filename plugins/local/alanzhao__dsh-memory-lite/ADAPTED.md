# 本地适配说明（@alanzhao/dsh-memory-lite）

## Current：上游 2.4.2 + 1 行 DSH 0.4 本地适配（2026-12-27）

本目录基于 npm `@alanzhao/dsh-memory-lite@2.4.2` 的发布内容，仅对 DSH 0.4 的 timer 服务键做 1 行本地适配；其余文件保持上游原样。

## 本地补丁：DSH 0.4 timer 服务键

DSH 0.4.0-rc.1 将 timer 服务键从 `timer` 改为 `std:timer`；继续注入旧键会让插件永远停在 `pending`。

- 文件：`lib/index.js`
- 改动：`export const inject = ['tools', 'agents', 'llm', 'timer'];` → `export const inject = ['tools', 'agents', 'llm', 'std:timer'];`
- 影响：只改注入的服务名；插件侧现有的 timeout/interval helper 调用无需变化。
- 上游状态：npm 最新的 `@alanzhao/dsh-memory-lite@2.4.2` 仍注入旧键 `timer`，所以单纯升级上游修不好；以后升级上游时必须重新应用此补丁，或等上游修复后移除。

## 更新记录

- 2026-12-27：由 2.1.0 更新到 2.4.2，仍只保留上述 timer 补丁。2.1.0 的旧目录与更新前清单保存在 `C:\Users\86133\.dsh\backups\plugin-update-20261227-205325`。
- 2.4.x 相较 2.1.0 的上游变化（记忆库页面、记忆整理工具、隐私与存储修复等）见包内 `CHANGELOG.md`；这些内容均未做本地修改。

## 升级上游时

1. 拉取新版本 tarball → 解压覆盖本目录（不要手工改 lib）。
2. 检查 `lib/index.js` 的 `inject` 是否仍含旧 `timer`，若是则改为 `std:timer`。
3. 更新本文件，并让 `plugin_manager` 重新加载插件（先停用再启用）；重启后验证记忆工具与设置页。
