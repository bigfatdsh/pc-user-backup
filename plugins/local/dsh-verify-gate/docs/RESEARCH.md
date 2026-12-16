# 研究记录：从 Claude Code 到 DSH Verify Gate

本文件记录 2026-12-14 为设计本插件做的 A/B 研究要点，以及每个发现如何变成设计决定。这里只记录**可核实的机制与事实**；没有把任何 Claude Code 代码复制进本仓库。

## A. Claude Code 官方 `mods/` 事件模型

来源：`anthropics/claude-code` 仓库 `main` 快照（2026-12-14 拉取），以及 `code.claude.com/docs/en/plugins/mods` 文档。

- 仓库根目录**没有 CLI 源码 `src/`**；但 `mods/` 目录有 4,707 个条目，是 7 个内置 mod 的源码：`sec-default`、`hipaa-default`、`privacy`、`telemetry`、`agents-md`、`easel`、`diff`。
- 官方 `mods/README.md`：mod 是“行为放在 hooks 模块里的 Claude Code 插件”，入口是 `register(on, options)`，钩子以 `($, e, next)` 形式挂在引擎事件上。
- `mods/types/claude-code.d.ts`：25,896 行，73 个具名事件，覆盖 `session.*`、`turn.*`、`tool.*`、`prompt.*`、`ui.*`、`command.*`、`config.*`、`vcs.*`、`process.*`、`http.*`、`state.*`、`telemetry.*`、`model.complete`、`skill.prompt`、`plugin.register`、`agent.*` 等域。
- 每个 mod 是完整插件：`.claude-plugin/plugin.json` + `hooks/hooks.json`（`modules: ["./register.ts"]`）+ 带测试的类型化 TS。`diff` 有 241 个测试文件、`sec-default` 144 个、`telemetry` 63 个。
- 关键机制：
  - **洋葱式中间件**：`on(event, filter?, ($, e, next) => …)`，可前置拦截、短路或放行；`$` 是服务面（`$.telemetry`、`$.ui.resolve`、`$.tool.call`、`$.command.run`…）。
  - **filter 参数**：`on('ui.render', { component: 'Pane' }, …)`、`on('command.run', { command: 'diff' }, …)` 这类按字段匹配的订阅。
  - **provider / noun 契约**：一个 mod 可以提供某个服务名词（如 `$.telemetry`），其他插件在 `plugin.json` 的 `dependencies` 里声明该 mod，引擎把类型契约放到 `.claude-plugin/types/` 下；没有提供者时加载会报出缺哪个名词。
  - **隔离运行时**：hooks 模块在无 DOM、无 Node 的环境里运行，只加载 ES 模块，渲染组件通过 `$.ui.resolve(e)` 获得。
  - **测试与校验**：`claude-code/testing` 提供 `tier('builtin')`、`mock.clock(on)` 等；`claude plugin validate <dir>` 在加载前校验插件清单与钩子模块。

**对 DSH 的映射**：Claude Code 是“一个中心事件总线 + 洋葱链”，DSH 是 Cordis 的 `emit / serial / parallel / waterfall` 事件模式加上 `ctx` 生命周期与 `ctx.effect`。本插件不需要模拟 CC 的完整事件面，只需挑 DSH 里语义最接近的公开扩展点：

| Claude Code 机制 | DSH 对应 |
|---|---|
| 事件订阅 + 中间件 | `ctx.on(...)` + waterfall/serial 安全事件 |
| Stop hook 阻止收工 | `agent/turn-stopping`（serial）+ `agent.steer()` |
| PreToolUse 观察 | `tools/pre-execute` |
| PostToolUse 观察 | `tools/post-execute` |
| 文件写入/编辑钩子 | `fs/write-intent` / `fs/edit-intent` / `fs/delete-intent` |
| 系统提示注入 | `systemPrompt.section()` |
| 斜杠命令注册 | `commands.register()` |
| 内置 mod 的“最外层安全层”思路 | 不接管决策，只观察并放行（`next()`），把失败变成数据（steer 消息） |

## B. 2026-03-31 源码泄露镜像（设计参考，不复制代码）

来源：`xu-hu-2002/claude-code-opensource` 镜像（2026-12-14 拉取，实测 `src/` 下 2,016 个文件、1,986 个 TS/TSX、528,330 行）；`nirholas/fresh-start` 的 `HISTORY.md`（记录 DMCA 经过与更正）；`anthropics/claude-code` PR #41518（未合并）。泄露树对应 npm `@anthropic-ai/claude-code@2.1.88`（2026-03-30 发布，现已从 npm 下架）；当前 npm 版本为 2.1.346，差异约 8 个月。以上材料只用于理解机制，本插件没有使用其中任何代码。

核实到的、影响设计的机制：

1. **Stop hook 可以阻止模型停下**：`src/utils/hooks.ts`（5,023 行）中，Stop hook 退出码 2 会生成 `Stop hook blocking error ...` 通知，让模型不能就此停下。这正是“收工前验收 + 不通过就回喂”的原始形态；在 DSH 里由 `agent/turn-stopping` + `agent.steer` 提供同等能力。
2. **PreToolUse 的权限决定是显式枚举**：`permissionDecision: "allow" | "deny" | "ask"`（plus reason），PostToolUse 用于事后观察；对应 DSH 的 `tools/pre-execute` waterfall（`allow / deny / cancel / ask`）与 `tools/post-execute`。
3. **复合命令要被拆开分析**：`src/utils/bash/bashParser.ts`（4,437 行）实现 shell 语法解析，供 `src/tools/BashTool/bashPermissions.ts` 等做权限判定。这说明“只看第一个词”不够：管道、`&&`、引号、重定向、命令替换、子 shell 都会改变语义。本插件的 `lib/classify.js` 采用同类思路但**更保守**：只有能证明全部只读的命令才不标记改动；任何不确定都当成“可能改过”，最多多跑一次验收，不会漏掉真实改动。
4. **权限模式是一等公民**：`src/types/permissions.ts` 定义了 `default`、`acceptEdits`、`bypassPermissions`、`plan`（以及内部 `auto`、`bubble`）。DSH 已有自己的 permission presets / sandbox / approval 体系，所以本插件**不实现权限系统**，只把“该不该验、验什么、失败怎么办”做好，检查命令继承 DSH 的沙箱与审批策略。
5. **泄露的副作用与安全检查**：`fresh-start` 的 `HISTORY.md` 记录了泄露镜像被 DMCA 下架、约 8,100 个仓库网络被误伤后撤回、以及“x402 钱包/支付代码是镜像作者自己加的、不是 Anthropic 特性”的更正；并警告不要运行泄露树（内部依赖不存在、同名恶意包、木马仓库）。本插件因此坚持零外部依赖、只用公开 DSH 契约。

## 由此确定的设计决定

- **只做确定性门禁，不做“再问一次模型”的评审**：失败检查的输出是事实，可 100% 回喂；代码评审带有主观性，不在 v1 范围内。
- **只观察、不接管**：所有 hook 都 `return next()`；插件不参与工具放行/拒绝决策，不影响 DSH 原有权限、沙箱与审批行为。
- **改动追踪双保险**：`fs/*-intent` 捕获文件工具写入；`bash` 命令经只读分类器判定。两者都失败时宁可多验一次。
- **闭环必须限量**：`maxAttempts` + `exhausted` 状态防止无限循环；没有新改动不重跑。
- **环境差异显式处理**：无法运行的检查（缺命令/缺模块/被沙箱拦截）标 SKIP，不污染失败信号；桌面端利用自带 Node + pnpm 兜底。
- **模型可见文本有界**：去 ANSI、头尾保留、按预算分配，避免大输出淹没上下文。

## 未采纳/留作后续的候选

- 将检查映射到变更文件（per-check glob）以支持 monorepo 增量检查；
- 如果模型已经用 Bash 亲手跑过同一条检查且成功，则跳过重复验收（需要解析工具结果中的退出码，当前 Bash 结果文本化后不做）。
- 面向 Windows 的自动识别命令引用（当前回退形式是 POSIX 风格）。
