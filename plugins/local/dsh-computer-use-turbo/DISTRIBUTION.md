# 分发指南

这份文档回答一个问题：**怎么把这个插件给别人、或装到你的另一台电脑上。**

---

## 前提

对方需要：

1. 装了 **DeepSeek Harness**（DSH，版本满足 `^0.3.0-rc.2 || ^0.4.0-rc.1`）
2. 一个能调 `plugin_manager` 工具的 agent 会话
3. **已经装了 `dsh-orb`**（Computer Use 模式本身来自它）

**不需要**单独装 Node、pnpm、npm。DSH 自带运行时；插件本身零第三方依赖。

---

## 一个必须先讲清楚的点

**本插件不新增预设。** 它挂在 root 层，自己按 `agentPreset` 判定，只对
`computer-use` 会话生效。

安装后：

- 什么都不用选——打开 Computer Use 模式就直接生效
- 其它预设（standard / minimal / ptc / 生存模式等）完全不受影响
- 预设选择器里找不到“Computer Use 加速”这个名字，这是对的

---

## 方式 A：tarball 分发（离线 / 内网 / 不想用 GitHub）

```bash
cd dsh-computer-use-turbo
node --test lib/index.test.js     # 先自检，136 项应全绿
pnpm pack                          # 产出 dsh-computer-use-turbo-2.0.0.tgz
```

产物包含：

```
package.json  cordis.patch.yml  README.md  DISTRIBUTION.md  WINDOWS.md
CHANGELOG.md  LICENSE
lib/index.js  lib/config.js  lib/content.js  lib/index.test.js
lib/__fixtures__/click-sequence.js  lib/__fixtures__/usage.js
locale/en.json  locale/zh.json
```

把 tgz 发给对方（微信 / 邮件 / U 盘均可），然后让对方对 agent 说：

> 从 `/path/to/dsh-computer-use-turbo-2.0.0.tgz` 安装插件

也可以把 tgz 放到任意 HTTP 服务上，给它 URL。

---

## 方式 B：本地目录（开发自己用）

```bash
# 拿到仓库目录后
```

然后让 agent 用 `install_bundle` 指向该目录的**绝对路径**：

> 从 `/绝对路径/dsh-computer-use-turbo` 安装插件

pnpm 会用软链接安装，改源码立刻生效，不用重装；代价是路径不能动。

---

## 方式 C：从 GitHub 安装

仓库：**<https://github.com/bigfatdsh/dsh-computer-use-turbo>**

对方只需对 agent 说：

> 从 `https://github.com/bigfatdsh/dsh-computer-use-turbo` 安装插件

`install_bundle` 的 target 直接交给 pnpm，所以 git URL 与 tarball 走同一条取包路径。
装完不用选预设——本插件对 Computer Use 会话自动生效。

---

## 方式 D：从 git 仓库安装（任意来源）

`install_bundle` 的 target 直接交给 pnpm，因此支持 pnpm 认识的所有形式：

| target 形式 | 说明 |
|---|---|
| `/abs/path` | 本地目录（`link:`） |
| `./relative/path` | 相对路径 |
| `dsh-computer-use-turbo-2.0.0.tgz` | tarball |
| `https://.../x.tgz` | HTTP tarball |
| `git+https://...` | git 仓库 |
| `dsh-computer-use-turbo` | npm registry（未发布，不适用） |

---

## 安装后验证

```text
list_plugins:
  include:computer-use-turbo   dsh-computer-use-turbo   enabled=true   fiberPhase="active"
```

- `fiberPhase: "active"` 证明 `apply()` 成功执行。
- 本插件只用 `inject: ['tools']` 消费工具注册表，不注册 Service；Config 目录里
  `status` 显示 `absent` 属正常。
- 卸载：在 profile 里把 `dsh-computer-use-turbo` 从 bundles 移除或
  `plugin_manager remove_bundle`；它不写任何持久状态（只保存在内存与日志）。

---

## 已知限制 / 适用边界

- **只对 Computer Use 生效**。标准模式等预设完全不受影响（设计目标）。
- **不改请求配置**：2.0.0 已移除 `pinReasoningEffort` / `agent/request`；DSH
  0.3.0-rc.2 会拒绝与 step preparation 固定值不同的请求配置，插件不再干预模型或
  reasoning effort。
- **不改系统提示/策略**：2.0.0 已移除 `policy` / `discipline` / `trimPrompt`；
  上游策略升级不会与插件冲突。
- **不裁剪历史截图**：2.0.0 已移除 `imageRetentionWindow`；上下文压缩交给 DSH。
- **配置字段严格校验**：未知字段/1.x 遗留字段会让配置校验报错，升级时请按
  [CHANGELOG.md](CHANGELOG.md) 清理配置。
- **预设切换**：空白会话（尚未开始 turn）可通过 `agent-preset/selected` 切换 preset，
  插件按当前生效 preset 判定并即时同步 denyTools；一旦该会话开始过 turn，preset
  即固定（由 `dsh-agent-preset-registry` 决定）。
- **denyTools 限制**：DSH 的 `deny` 接受任意工具名（未知名字静默保留）；非作用域
  context、空 filter 或保留 PTC 入口 `run_code` 会让 `restrict()` 抛错并只 warn
  跳过该工具。插件无条件监听 `agent/disposed` 清理 `sessionAgents` / `states` 与
  该 agent 的限制（配置 `denyTools` 时额外监听 `agent/created` 与
  `agent-preset/selected`）；disposer 在 `agent/disposed`、preset 切出与插件卸载
  时释放。
- **profile 级安装**：装一次影响该 profile 下所有 Computer Use 会话，跨重启保留。
- **不发布到 npm**：`package.json` 没有 `publishConfig`，作为 bundle 分发即可。
- **测试是自包含的**：`lib/__fixtures__/` 内嵌真实点击序列与实测用量序列，不读取
  用户会话日志；`node --test lib/index.test.js` 可在任何机器上运行。
