# Windows 支持说明

**结论：代码层面可用。** 本插件零平台分支，Windows 上与 macOS 行为一致；但测试
目前只在 macOS 上跑过（见下方“未实测边界”）。

---

## 1. Computer Use 本身支持 Windows

上游 `dsh-orb` 的桌面控制实现覆盖 macOS 与 Windows；Linux 才是不支持的平台。
预设按平台二选一挂载 shell 工具：

```yaml
- id: tool-bash
  disabled: !!js process.platform === 'win32'     # 非 Windows 才有 bash
- id: tool-pwsh
  disabled: !!js process.platform !== 'win32'     # 只有 Windows 才有 pwsh
```

本插件 2.0.0 已不再改写策略文本，也不包含任何写死 `bash` / `pwsh` 的规则；
它只按工具结果内容（截图/文本）、工具名（观察/会改变界面的 GUI 工具）与事件记账，
Windows 上的工具名差异（`pwsh` vs `bash`）不影响任何行为。

---

## 2. 平台与依赖审计

| 检查项 | 结果 |
|---|---|
| `process.platform` / `process.arch` | 无 |
| `os.*` / `homedir` / `__dirname` | 无 |
| 硬编码路径分隔符 / 盘符 | 无 |
| Node 内置模块 | 仅 `node:crypto`（`content.js` 内动态 import，用于 SHA-256） |
| 第三方依赖 | **零**（配置校验自实现 Standard Schema；不再动态加载 `zod`） |
| `package.json` 的 `os` / `cpu` | 未声明（不限制平台） |
| `engines` | `dsh: "^0.3.0-rc.2 \|\| ^0.4.0-rc.1"`（不限制 OS） |

插件不读文件、不碰路径、不 spawn 进程，只做内容变换、事件跟踪与点击反馈。

---

## 3. Windows 上怎么装

### 推荐：tarball（对方只需一个文件）

```powershell
# 对方在 DSH 会话里对 agent 说：
#   从 C:\Users\你\Downloads\dsh-computer-use-turbo-2.0.0.tgz 安装插件
```

pnpm 会解包成真实目录，不需要符号链接权限，这是 Windows 上最省事的方式。

### 本地目录开发

```powershell
# 对 agent 说（注意 Windows 路径写法）：
#   从 C:\path\to\dsh-computer-use-turbo 安装插件
```

pnpm 会用 `link:` 指向该目录，改源码立刻生效，但目录不能移动。目标机器需要已装
`dsh-orb`（Computer Use 模式本身来自它）。

### 验证安装

安装后可在 agent 会话里检查插件是否激活：

```
list_plugins:
  include:computer-use-turbo   dsh-computer-use-turbo   enabled=true   fiberPhase="active"
```

`fiberPhase: "active"` 是关键；纯插件不注册 Service，Config 目录显示 `absent` 属正常。
跑一个 Computer Use 任务后看两处：

- 同一步多动作时，中间结果里出现 `[turbo] ...中间动作...截图已省略...`，而最后一条
  动作结果仍带截图；
- Host 日志里出现 `computer-use-turbo: released — ... 缓存命中率 XX%`。

插件不再有 `reasoningEffort` 回钉日志（该特性已因 DSH 0.3.0-rc.2 的硬校验移除）。

---

## 4. 自检（不需要装，解包即可）

```powershell
# 解包后用 DSH 自带的 Node 跑
& "$env:LOCALAPPDATA\Programs\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe" `
  --test lib/index.test.js
```

预期 **136 项全绿**。测试自包含（真实点击序列与用量序列内嵌在 `lib/__fixtures__/`，
不读取用户会话日志）。

---

## 5. 尚未在真机 Windows 上验证的部分

| 项 | 状态 |
|---|---|
| 代码无平台分支、零第三方依赖 | 已审计 |
| Windows 桌面控制由上游实现 | 已读上游源码确认 |
| 测试在 Windows 上全绿 | **未实测**（本机是 macOS） |
| tarball 在 Windows 上的 pnpm 安装链路 | **未实测** |

如果 Windows 上遇到问题，最可能的两处是：

1. 解包工具改写目录结构导致 `lib/__fixtures__` 动态 import 路径失效；
2. `plugin_manager` 传给 pnpm 的 spec 形式——用**绝对 Windows 路径**而不是相对路径。
