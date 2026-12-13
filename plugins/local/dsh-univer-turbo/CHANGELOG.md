# Changelog

## 1.1.0 — 2026-12-13

适配 DSH **0.3.0-rc.1** 与 `dsh-univer-office` 的本地 fork **0.7.0-dsh030.1**：

- **补上版本声明**：`engines.dsh: ^0.3.0-rc.1`。1.0.11 及以前本插件没有任何 DSH 版本声明，
  宿主升级后既不报错也不生效（无声明 = 任意版本都加载，但没人知道它到底有没有在工作）。
- **新增启动自检**：`agents` 就绪 3 秒后若一个 `univer_*` 工具都没等到，打一条 warn，
  直接点名「上游可能被版本门拒绝成 `incompatible-version`，去看 `list_bundles`」。
  此前上游没挂载时本插件**完全静默**——门面建不起来、原始工具也不存在，2026-12-13 的事故就是这样被埋掉的。
- **真正挂载**：此前只写进 profile 的 `dependencies`、没进 `dsh.profile.bundles`，
  于是 `cordis.patch.yml` 里 `- id: univer-turbo` 那段配置一直匹配不到任何行。
- **源码归位**：`C:\Users\86133\.dsh\src\dsh-univer-turbo`（原在 `profiles\desktop\vendor\` 下，
  随 profile 的安装/清理动作容易丢失）。
- **映射不变**：`dsh-univer-office` 0.7.0 的 14 个 `univer_*` 工具名一个没改，
  `lib/ops.js` 的 op → 工具映射与必填校验原样保留；门面省量口径不变
  （14 个工具定义 11,585 字符 → 门面 3,270 字符，降幅 71.8%）。

## 1.0.11 — 2026-12-13

适配 `dsh-univer-office` 0.7.0（对照上游 v0.3.7 → v0.7.0 的 15 份工具定义逐份比对后得出的最小改动）：

- **门面参数补齐**：新增 `kinds`（`univer_api` 的 find 符号类型过滤）、`tableId` / `worksheetId`
  （`univer_export` 的 CSV/TSV 目标选择）。这三个参数原先不在 `ARG_VOCABULARY` 里，
  模型根本看不到，等于 office 的新能力被门面吃掉。
- **报错提示同步**：`api` / `export` 的 hint 补上新参数说明（hint 仅在报错时出现，不占常驻上下文）。
- **映射骨架不变**：0.7.0 未改 14 个工具名，`ops.js` 的 op → 工具映射与必填校验保持原样。
- **修复 `tools/measure.mjs`**：0.7.0 把枚举编成打包后的外部变量（`[...xt]`），
  原先直接 `new Function` 求值会抛 `ReferenceError: xt is not defined`；
  现在先把外部展开替换为字面量再求值，口径不变（仅影响枚举长度几十个字符）。
- **实测**（`node tools/measure.mjs`）：14 个工具定义 11,585 字符 → 门面 3,270 字符，
  每请求净省 8,315 字符 ≈ 2,079 token（官方 /4）/ 2,310（实测 /3.6），降幅 71.8%。
- **线上验证**：`kinds`（`method` 与 `class` 返回不同结果）与 `worksheetId`（CSV 落盘内容正确）
  已在真实工具调用中实证生效。

## 1.0.10 及以前

机制说明与实测数据见 `README.md`、`docs/DESIGN.md`、`docs/MEASUREMENTS.md`；此前未逐版留档。
