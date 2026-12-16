# dsh-verify-gate —— 自动验收门禁

> 模型说“写完了”？先过门禁。

[GitHub 仓库](https://github.com/bigfatdsh/dsh-verify-gate)

给 DeepSeek Harness 加一道自动验收：**一个回合改动了工作区文件、模型准备收工时，插件自动运行本项目的验收检查（测试 / 类型检查 / lint）；失败就把精简诊断回喂给当前回合，让模型继续修，最多 N 轮；全部通过才放行。** 让“写完”变成“验过”。

```
模型编辑文件 ──▶ 模型要收工 ──▶ verify-gate 拦截
                                    │
                      ┌─────────────┴─────────────┐
                      ▼                           ▼
                   全部通过                    有检查失败
                      │                           │
                   放行收工           把诊断回喂给模型（steer）
                                                  │
                                         模型修复 ──▶ 再次收工 ──▶ 再验
                                          （达到 maxAttempts 后只让模型汇报，不再自动重试）
```

## 为什么需要它

- 模型经常“觉得改完了”就停下，忘记跑测试、类型检查或 lint；问题被留给用户。
- 即使模型记得跑，也只在它想起来时；门禁是**确定性**的：每次改完都会验。
- 失败的输出往往很长；本插件只回喂**有界、去 ANSI、头尾保留**的诊断，并明确要求模型修复，避免“我看不到 / 太长了跳过”。

## 亮点

- **挂在宿主公开契约上**：只用 `agent/turn-stopping`、`tools/pre-execute`、`tools/post-execute`、`fs/*-intent`、`systemPrompt.section`、`commands.register`，不 import 任何 `@deepseek-ai/*` 运行时包，单独一个 bundle 即可加载。
- **精确的改动追踪**：编辑/写入/删除文件通过 `fs/*-intent` 记录；Bash 命令做保守的只读分类（管道、`&&`、引号、重定向、命令替换、here-doc、git 只读子命令……），只有可能改动文件的命令才把回合标记为“脏”；同时订阅 `session/event` 的 `workspace/changes` 汇总（顶层会话的 git 快照 + 整文件捕获），把后台 bash、插件直写等非 `fs` 通道的改动也纳入。
- **按改动文件筛选检查**：每条检查可配 `files` glob（如 `src/**/*.ts`），只运行命中改动文件的检查；路径未知时保守运行全部。子代理会话没有 `workspace/changes` 汇总时仍用 `fs/*-intent` + shell 分类。
- **不重复跑刚跑过的检查**：模型经 `bash` 成功执行过与某检查完全相同的命令（同一 workdir、之后没有新改动）时，收工时跳过该检查。
- **有界闭环**：`maxAttempts` 限次；达到上限后不再自动重试，只让模型把剩余失败向用户说清楚。没有修复动作的重复收工不会空转。
- **不误报“工具缺失”**：退出码 127/126、`command not found`、`No module named pytest`、Windows 的 “not recognized” 等被识别为“本环境跑不了”，记为 SKIP 而不是失败，不会因此回喂模型。
- **桌面端自带工具链兜底**：在 Electron 桌面安装里，如果 PATH 上没有 `node`/`npm`，自动识别 Node 项目时会使用应用自带的 `node` + `pnpm` 跑 `package.json` 脚本，并把自带 node 目录前置到检查命令的 PATH。
- **会话内可见**：输入框下方的状态行显示本轮最近一次验收（通过/失败/未运行、通过/失败/跳过数量、来源、时间），点击可展开失败与跳过的检查名；数据来自 Host 的 `verifyGate` 会话投影，刷新页面仍在。
- **可见也可手动**：`/verify` 命令随时手动跑一遍并直接看结果；`/verify status` 返回上一次结果；系统提示里有一小段说明，模型知道门禁存在。
- **冷启动即用**：默认启用、默认自动识别；不配置也能工作，配置只是让行为更贴合项目。

## 使用

### 安装

本仓库是一个 DSH 插件 bundle（`package.json` 的 `dsh.bundle.patch` 指向 `cordis.patch.yml`）。安装时用 Plugin Manager 的 `install_bundle`（本地目录即可），或在设置里通过 **Plugins > Add plugin** 添加本目录。

安装后默认启用：

- 主代理回合收工前自动检查（`subagents: true` 时子代理也一样）。
- 输入框输入 `/verify` 手动验收；输入框下方状态行显示本轮最近一次验收结果。
- 系统提示里出现 `## Automatic verification` 一段（`guidance: true`）。

### 配置（插件行 config）

| 字段 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关。 |
| `checks` | `[]` | 显式检查列表：`[{ name, command, timeoutMs?, cwd?, files? }]`。`files` 是可选的 glob 数组（相对会话工作目录），只在该检查相关的改动文件命中时运行。**非空时优先级最高**，覆盖项目配置与自动识别。 |
| `projectFile` | `.dsh-verify.json` | 项目配置文件文件名；留空字符串可禁用查找。 |
| `autoDetect` | `true` | 没有显式检查时，从项目标记自动识别。 |
| `maxAttempts` | `2` | 每回合最多自动验收次数（1–10）。最后一次失败只让模型向用户汇报，不再自动要求修复。 |
| `timeoutMs` | `120000` | 每条检查的默认超时（毫秒）。 |
| `maxOutputChars` | `6000` | 失败检查输出的总预算，在各失败检查之间平分（每条至少 400 字符）；标题、命令和代码围栏不计入，因此不是整条消息的硬上限。 |
| `guidance` | `true` | 是否加那段系统提示（约 60 个英文单词）。 |
| `subagents` | `true` | 是否对 `delegationDepth > 0` 的子代理会话也执行门禁。 |
| `slashCommand` | `true` | 是否注册 `/verify` 命令。 |

未知字段会被配置校验拒绝（避免拼错字段静默失效）。

### 项目配置 `.dsh-verify.json`

放在项目根目录（从会话工作目录向上查找最近的同名文件；找到后以该文件所在目录为基准解析 `cwd`）：

```json
{
  "enabled": true,
  "autoDetect": false,
  "maxAttempts": 3,
  "timeoutMs": 180000,
  "checks": [
    { "name": "typecheck", "command": "pnpm run typecheck", "files": ["src/**/*.ts", "src/**/*.tsx"] },
    { "name": "test", "command": "pnpm test", "timeoutMs": 300000 },
    { "name": "lint", "command": "pnpm lint", "cwd": ".", "files": ["src/**"] }
  ]
}
```

优先级：**插件行 `checks`（非空）→ 项目文件 `checks`（非空）→ 自动识别**。项目文件里的 `enabled: false` 可禁用该项目；`autoDetect`、`maxAttempts`、`timeoutMs`、`maxOutputChars` 覆盖插件行默认值。JSON 非法或字段类型错误时，文件被忽略并记录警告，不影响会话。`files` 只对自动门禁生效；`/verify` 手动验收会运行全部检查。

### 自动识别（没有显式配置时）

| 项目标记 | 检查 |
|---|---|
| `package.json` 的 `scripts` | 按 `test` → `typecheck` → `lint` → `check` 取第一个非占位脚本；包管理器按 lockfile / `packageManager` / PATH 选择；若 PATH 上没有，则用桌面端自带 Node + pnpm 运行 |
| `pytest.ini` / `conftest.py` / `pyproject.toml` 含 `[tool.pytest` 等 | `python3 -m pytest -q` |
| `Cargo.toml` | `cargo check --all-targets` |
| `go.mod` | `go test ./...` |

自动识别只在**会话工作目录**（或找到项目配置文件的那个目录）进行，不会在 monorepo 子包里乱猜；多包仓库建议用 `.dsh-verify.json` 或显式 `checks`。

### `/verify` 命令

输入框里直接打 `/verify`：在当前会话工作目录解析并运行同一套检查，结果直接显示（哪条通过、哪条失败、失败输出、哪条被跳过）。它不会改动门禁的自动尝试计数，也不会额外发模型请求。`/verify status` 查看本会话上一次自动或手动验收的结果（状态、通过/失败/跳过数量、时间、来源）。

自动门禁**通过时不向模型发消息**（不增加模型步骤），但客户端状态行会显示通过；想确认细节或检查是否其实被跳过随时用 `/verify` 或展开状态行。全部检查都被跳过时 `/verify` 会明确报告“could not run”，状态行显示“验收未运行”，不会冒充通过。

## 运行原理（宿主契约）

- **什么时候拦**：`agent/turn-stopping`（serial）。该事件在回合即将提交前被等待；监听者调用 `agent.steer(...)` 会迫使引擎重读收件箱再跑一步 —— 本插件借此把失败诊断送回同一回合。
- **怎么知道改了文件**：
  - `fs/write-intent` / `fs/edit-intent` / `fs/delete-intent`（在 `next()` 成功后记录）；
  - `tools/pre-execute` 建立 `ToolExecution → Session` 映射，供上述 fs 事件使用；
  - `tools/post-execute` 对 `bash` 做只读分类，`pwsh` / `terminal_send` 保守视为可能改动。
  - `session/event` 的 `workspace/changes`（顶层会话由 `dsh-workspace-changes` 在 `agent/turn-stopping` 里写出的 git 快照汇总）触发一次“脏”判定，并提供改动文件列表给 `files` 过滤。
  - `session/event` 的 `turn/start` 清空上一回合的改动路径、未知标记与“模型刚成功跑过”的记录。
- **怎么跑检查**：`ctx.shell.resolve({ command, workdir, timeoutMs, signal, env })` → `execute` → `await execution.result()`。检查继承 Harness 的 shell 服务（含当前沙箱与权限策略）；被沙箱拒绝执行的结果记为 SKIP。
- **怎么回喂**：一条 `role: 'user'` 的消息，带 `source: { kind: 'verify-gate', form: 'notice', summary }`，文本以 `[verify-gate]` 开头、列出失败检查与输出、要求修复后再次收工。`form: 'notice'` 让 UI 将其作为通知/上下文行呈现而不是普通用户发言（是否渲染取决于客户端对消息源的支持）。
- **连续失败怎么办**：同一回合内每轮失败都计数；第 `maxAttempts` 次失败后发送“停止自动重试、向用户说明”的通知并置 `exhausted`，该回合后续不再运行检查。若模型没有做新改动就再次收工，也不会重复跑检查。
- **状态与清理**：每会话状态放在 `WeakMap`；所有监听、提示词段落与命令都绑定在插件 fiber 上，卸载/热重载自动注销。
- **Client 状态行**：Host 在每次自动/手动验收后追加一条 `verify-gate/result` 会话事件；`verifyGate` 会话投影折叠该事件（并在 `turn/start` 清空），`client.js` 通过 `conversation.composer.dock` 槽位和 `useProjection('verifyGate')` 渲染状态行与可展开详情。客户端展示只需要 projection，不额外请求 Host。

## 安全、边界与已知限制

- **检查命令由你（或项目）决定**：显式 `checks`、`.dsh-verify.json`、自动识别出的项目脚本都会被执行。请像对待 `npm test` / `make` 一样对待它们。
- **沙箱**：检查走 `ctx.shell`，受当前权限预设与沙箱策略约束；被拦截的检查记为 SKIP，不会误报。
- **改动覆盖分两层**：顶层会话还能靠 `workspace/changes`（git 快照 + 整文件捕获）感知后台 bash、插件直写、外部进程写盘等非 `fs` 通道的改动；子代理会话（`dsh-workspace-changes` 不覆盖）仍只依赖 `fs/*-intent` 与 `bash`/`pwsh`/`terminal_send`，后台或外部写盘可能漏掉。`workspace/changes` 的汇总依赖 `dsh-workspace-changes` 服务在插件之前完成本回合记录；没有 git 时它只列出文件工具改动。
- **不是代码正确性的充分条件**：只能运行项目已有的检查；没有检查的项目什么都不跑。
- **自动识别是保守的一刀切**：一个项目只挑一个 Node 脚本；Rust/Go 命令可能偏慢；自动识别失败或工具缺失时跳过而非报错。
- **超时与输出**：默认 2 分钟/条；超时算失败；每轮检查串行执行。
- **失败回喂会增加模型步骤**：每次 steer 会让同一回合再走一次模型请求，可能增加 token 消耗；达到 `maxAttempts` 后只提示模型向用户汇报，不再自动重试。
- **失败通道会退化为日志**：如果 shell 服务缺失或代理无法接收 steer，门禁只记录警告、不中断会话；此时可用 `/verify` 手动确认。
- **Windows**：自动识别的 Node 回退命令用 POSIX 引用与 `node ... pnpm.mjs` 形式；Windows 下如遇问题请在 `.dsh-verify.json` 里显式写命令。
- **不会修改会话日志**（除模型可见的 steer 消息外）；不发起模型请求；不联网。

## 设计依据：来自 Claude Code 的 A/B 研究

详细记录见 [docs/RESEARCH.md](docs/RESEARCH.md)。摘要：

- **A（官方 `anthropics/claude-code` 的 `mods/`）**：70+ 个具名事件、`register(on, options)` 入口、`($, e, next)` 洋葱式钩子、`hooks.json` 模块声明、隔离运行时与 `claude-code` 类型声明（2.5 万行）。它证明了“把策略/拦截挂在引擎事件上”的模型；DSH 的对应物是 Cordis 的 `emit/serial/parallel/waterfall` 与 `agent/*`、`tools/*` 事件。
- **B（2026-03-31 的 2.1.88 源码泄露镜像，设计参考，未复制代码）**：`src/utils/hooks.ts` 中的 **Stop hook**（退出码 2 会阻止模型停下并注入阻塞错误）、`PreToolUse` 的 `permissionDecision: allow | deny | ask`、`PostToolUse` 钩子；`src/utils/bash/bashParser.ts`（4,437 行）对复合 shell 命令做语法级解析来支撑权限判断；权限模式包含 `default`、`acceptEdits`、`bypassPermissions`、`plan`（及内部 `auto`）。
- 本插件取材于这些**机制**而非代码：Stop 钩子的“收工前拦截”对应 `agent/turn-stopping` + `steer`；bashParser 的命令拆分思路对应 `lib/classify.js` 的保守只读判定；权限分层的思路对应“工具执行前后观察 + 不干扰原决策”的挂法。

## 开发与测试

需要 Node ≥ 22（仅测试用；插件自身运行在 Harness 宿主里）。

```sh
# 单元测试（纯 JS，无任何依赖）
node --test "test/*.test.mjs"

# 真实 Cordis 装配验证（Electron 桌面版：用 DSH 自带运行时读 app.asar 里的包）
ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" tools/live-verify.mjs
```

`tools/live-verify.mjs` 用真实 Cordis `Context` 加载本插件，验证：
插件 fiber 激活、`agent/turn-stopping` 序列派发、`agent.steer` 注入、`tools/pre-execute` 与 `fs/edit-intent` 的 waterfall 顺序、`ctx.inject` 注册系统提示段落与 `/verify`、`workspace/changes` 事件触发检查、卸载后监听清理，以及挂载真实的 `dsh-subprocess-local` + `dsh-bash-local` 后执行真实检查命令并用桌面自带 Node 工具链跑 Node 检查。

本地性能/成本实测（微基准、真实 shell、E2E 会话 token 与延迟）见 [docs/METRICS.md](docs/METRICS.md)；复现脚本为 `tools/bench.mjs`（不发起模型调用）。本机 A/B 编码任务实验见 [docs/AB_RESULTS.md](docs/AB_RESULTS.md)（1.x）与 [docs/AB_RESULTS_2.md](docs/AB_RESULTS_2.md)（2.0.0 复测）。

## 验证记录（2026-12-14）

- 单元测试 57/57 通过（`node --test "test/*.test.mjs"`）。
- 真实 Cordis 装配 10/10 通过（`tools/live-verify.mjs`）。
- 1.1.0 能力（`workspace/changes` 汇总触发、per-check `files` glob、bash 已成功检查去重、`/verify status`）与 2.0.0 能力（`verifyGate` 会话投影、Client 状态行）均有新增单测与装配验证；`include:verify-gate` 当前 fiberPhase=active（版本 2.0.0）。
- 2.0.0 Client 半部已由实时客户端 Slot 检查确认：`conversation.composer.dock` 中存在 `verify-gate-status`（order 20，active=true）。
- 2.0.0 复测（JSON Pointer/Patch，6+6）：最终通过率仍为 100% → 100%（0pp）；on 组首轮 5/6 通过，门禁拦截并修复 1 次首轮失败；另有 10 次 off 上限探针全部通过。详见 [docs/AB_RESULTS_2.md](docs/AB_RESULTS_2.md)。
- 已安装到 desktop profile：`include:verify-gate` 的 `fiberPhase` 为 `active`，`plugin_doctor` 报告 `ok`、无缺失 import/peer。
- 真实端到端（子代理会话）：写入 FAIL → 门禁在 `agent/turn-stopping` 运行检查并 steer（会话日志中的 `user/message` 带 `source.kind = "verify-gate"`、`form = "notice"`）→ 子代理按通知修复为 PASS → 再次检查通过后正常收工。另一次测试中，子代理因用户原始指令明确要求保留 FAIL 而拒绝自动修复，门禁如实失败并停止（未强制改文件）。
- 尚未做浏览器截图/视觉回归：本环境没有浏览器控制；Client 模块的槽位注册、locale 字典与组件输出已由单测、真实 Cordis 装配和实时 Slot 检查覆盖。

## 目录结构

```
index.js             Cordis 入口（name / Config / apply）
cordis.patch.yml     bundle patch：插入 verify-gate 行
lib/
  schema.js          Standard Schema v1 配置校验
  classify.js        bash 只读分类器
  project.js         项目配置 + 自动识别 + 检查计划
  toolchain.js       桌面端自带 node/pnpm 探测
  shell.js           运行检查、输出整形、门禁/报告文案
  guidance.js        系统提示段落
  plugin.js          hooks / 状态机 / 命令
locale/              en.json、zh.json（Plugin Manager 显示元数据）
docs/                DETAIL 文档、预览图、研究记录
icon.svg             插件图标
test/                单元测试
tools/live-verify.mjs  真实 Cordis 装配验证
```

## 许可

MIT
