# Verify Gate 实测数据

测量时间：2026-12-14。设备/运行时：Apple M1（arm64）、macOS 25.6.0、DSH 0.3.0-rc.1（desktop profile）、应用内置 Node v24.22.3、Electron 44.11.5。

**口径说明**

- "字符数、测试计数、均值、中位数、P95"均为实测；微基准由 `tools/bench.mjs` 在本机跑 3 轮得到，每轮样本量见对应表格。
- **Token 数据**：来自真实子代理会话日志的 `assistant/message.data.usage`（provider 报告值），以及 DSH 自带 `tokenMeter` 的固定密度估算（`CHARS_PER_TOKEN = 4`，见 `@deepseek-ai/dsh-token-meter/src/estimate.ts`）。DSH 估算不是模型 tokenizer 的精确计数，下文会分开标注。
- 本插件**不省 token、不加速**：它是验收/正确性插件。下文的"额外 token / 额外延迟"是它的成本；"质量提升 %"目前没有对照实验数据，不在此处给出。

## 1. 静态上下文与输出成本

| 项目 | 数值 | 口径 |
|---|---|---|
| guidance 系统提示段 | 563 字符 / 90 词 | 精确字符数 |
| guidance 估算 tokens | 141 tokens | DSH 固定密度估算 `ceil(563/4)`；加入已有系统提示时若多 2 字符分隔符则约 142 |
| 新增 tool schema | 0 个 | 插件不注册任何模型工具 |
| `/verify` 命令 | 未调用时 0 模型 token | 宿主直接执行，不进入模型上下文 |
| 默认最大失败通知（单检查） | 6,454 字符（6,000 输出 + 454 固定外壳） | 精确字符数（`maxOutputChars=6000`） |
| 最大失败通知估算 tokens | 1,622 tokens（文本 1,614 + 消息结构 8） | DSH 固定密度估算：`ceil(6454/4)+4+4` |
| 自动识别扫描（package.json / pytest / Cargo / Go） | 0 模型 token | 纯宿主文件系统检查 |
| 通过路径的额外模型步数 | 0 | 通过时不 steer |
| 失败路径的额外模型步数（实测） | steer 后模型进行了修复动作时为 2 步；只解释不修复时为 1 步 | 见下方两次 E2E 的逐 step 数据 |

## 2. 真实会话 token 用量（两次 E2E 样本）

场景：一个真实子代理会话被要求把 `PASS.txt` 写成 `FAIL`，插件在 `agent/turn-stopping` 触发验收。两次样本的原始指令相同，但模型对门禁 steer 的反应不同。

### 样本 A：收到 steer 后修复为 `PASS`，门禁再次通过后收工

| step | inputTokens | outputTokens | cacheReadTokens | cacheWriteTokens | totalTokens |
|---|---|---|---|---|---|
| 1 | 14,225 | 1,759 | 1,280 | 0 | 17,264 |
| 2 | 180 | 258 | 17,152 | 0 | 17,590 |
| 3 | 239 | 295 | 17,408 | 0 | 17,942 |
| 4（门禁后） | 157 | 947 | 17,920 | 0 | 19,024 |
| 5（门禁后） | 137 | 108 | 18,944 | 0 | 19,189 |
| **合计** | **14,938** | **3,367** | **72,704** | **0** | **91,009** |

- 门禁 steer 发生在 step 3 之后；**额外的 step 4 + step 5 = 38,213 totalTokens**（其中 cacheRead 36,864、非缓存 input 294、output 1,055）。这包括"修复写文件 + 最终回复"，不仅是通知本身。
- 会话日志中 `user/message` 的 `source`：`{ kind: "verify-gate", form: "notice", summary: "自动验收未通过：e2e acceptance（1/2）" }`。

### 样本 B：收到 steer 后因用户原始指令而拒绝改回 `PASS`，门禁如实失败并停止

| step | inputTokens | outputTokens | cacheReadTokens | cacheWriteTokens | totalTokens |
|---|---|---|---|---|---|
| 1 | 14,250 | 781 | 1,280 | 0 | 16,311 |
| 2 | 251 | 80 | 16,128 | 0 | 16,459 |
| 3 | 260 | 25 | 16,256 | 0 | 16,541 |
| 4（门禁后） | 165 | 798 | 16,512 | 0 | 17,475 |
| **合计** | **14,926** | **1,684** | **50,176** | **0** | **66,786** |

- **额外 step 4 = 17,475 totalTokens**；没有修复成功，门禁在下一轮不再重复 steer。
- 该样本的 summary 是更新后的英文：`Verification failed: e2e acceptance (1/2)`。

注意：这是两个围绕同一人为构造的小任务、由固定子代理执行的样本，不是生产分布；`totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens`。真实任务中的上下文长度、缓存命中和模型行为都会改变这些数字。

## 3. 延迟与执行速度

### 3.1 微基准（本地，无模型调用）

`tools/bench.mjs`，3 轮取值如下（均值 / 范围）。

| 测量项 | 每轮样本量 | 3 轮均值 | 备注 |
|---|---|---|---|
| bash 只读分类器：混合 19 条命令平均 | 20,000 次/轮 | **1.07 µs/次**（988–1,144 ns） | 同步 CPU 时间 |
| 分类器：含管道/&&/git 的复杂命令 | 10,000 次/轮 | **3.62 µs/次**（3.40–3.99 µs）；P50 3.1–3.5 µs，P95 3.3–5.4 µs | 同一轮内多命令混合 |
| `tools/pre-execute` 事件派发 | 10,000 次/轮 | 插件 **2.2 µs**，裸上下文 1.3–1.5 µs；**插件净增约 0.9 µs** | 真实 Cordis waterfall |
| `fs/edit-intent` 事件派发 | 10,000 次/轮 | 插件 **2.1–2.4 µs**，裸上下文 0.9–1.1 µs；**净增 1.0–1.4 µs** | 真实 Cordis waterfall |
| `tools/post-execute`（只读 bash，走分类） | 2,000 次/轮 | 插件 **2.7–3.5 µs**，裸上下文 1.1–1.2 µs；**净增 1.6–2.3 µs** | 真实 Cordis waterfall |
| `agent/turn-stopping` 无改动空跑 | 10,000 次/轮 | 插件 **2.0–2.3 µs**，裸上下文 1.1–1.4 µs；**净增 0.8–1.0 µs** | 仅 epoch 比较，不跑检查 |
| 门禁失败全路径（假 shell 立即返回失败） | 1,000 次/轮 | **0.109–0.131 ms**；P50 0.099–0.113 ms；P95 0.144–0.229 ms | 含 edit-intent 派发 + turn-stopping + 通知构造 + steer；每轮 1000/1000 成功 steer |

> 说明：微基准里的假 shell 不跑真实进程，所以只代表插件自身开销；真实检查时间另算。

### 3.2 真实 shell 执行（真实 `dsh-subprocess-local` + `dsh-bash-local`）

| 测量项 | 每轮样本量 | 3 轮均值 | 3 轮 P50 / P95 范围 |
|---|---|---|---|
| 裸调用 shell 服务执行 `true` | 30 次/轮 | **3.46 ms**（3.27–3.59） | P50 2.93–3.39 ms；P95 4.64–4.89 ms |
| 经 `runOneCheck` 执行 `true` | 30 次/轮 | **3.31 ms**（3.29–3.34） | P50 3.01–3.02 ms；P95 4.42–4.54 ms |
| `runOneCheck` 相对裸调用的均值差 | 同上 | **−0.255 / −0.225 / +0.035 ms** | 在测量噪声范围内，未观察到可分辨的插件固定开销（≤约 0.25 ms） |
| 门禁执行真实失败检查 `sh -c 'exit 1'` | 10 次/轮 | **8.12 ms**（7.93–8.34） | P50 7.61–8.06 ms；P95 8.74–10.71 ms |

`sh -c 'exit 1'` 的 8.12 ms 是 "bash 进程启动 + 自己再启动一个 sh" 的耗时；`true` 是 3.46 ms。插件在 shell 外增加的解析、格式化与 steer 构造成本在微秒到约 0.1 ms 量级。

### 3.3 两次真实 E2E 的墙钟分解（来自 session 日志时间戳）

| 项 | 样本 A | 样本 B |
|---|---|---|
| 检查自身耗时（通知中显示） | 31 ms | 40 ms |
| step 3 结束 → 门禁把 steer 写入 inbox | 32 ms | 43 ms |
| 门禁 hook 除检查外的开销（差值） | ≈1 ms | ≈3 ms |
| steer 消息 → 模型开始下一 step 的 assistant 响应 | 5,275 ms | 4,029 ms（模型延迟，非插件） |
| step 3 结束 → 本回合 turn/end | 6,383 ms | 约 4,093 ms |

## 4. 功能验证数据

- 单元测试：**50/50 通过**（`node --test "test/*.test.mjs"`）。
- 真实 Cordis 装配：**8/8 通过**（`tools/live-verify.mjs`，含真实 `dsh-subprocess-local` + `dsh-bash-local`、内置 Node 工具链）。
- 安装状态：`include:verify-gate` 的 `fiberPhase=active`，`plugin_doctor` 返回 `ok`，无缺失 import/peer。
- 真实 E2E：2 次均出现 1 次 `source.kind = "verify-gate"` 的 steer 消息；1 次自动修复后通过，1 次被用户原始指令阻止修复而如实停止。
- 改动感知通道：`fs/write-intent` / `fs/edit-intent` / `fs/delete-intent`、`tools/pre-execute` / `tools/post-execute`；shell 保守分类覆盖 `bash` 只读判定、`pwsh`/`terminal_send` 恒定视为可能改动。
- 自动识别栈：Node（package.json 取一个脚本）、pytest、cargo check、go test。
- 跳过判定规则：退出码 126/127、shell `not found`、Windows "not recognized"、`No module named pytest`、沙箱拒绝/runner failed、workdir 不存在、启动失败。

## 5. 不能从现有数据得出的结论

- **没有 A/B 质量提升数据**：没有同一任务开/关插件的对照实验，所以不能声称"漏测率降低 X% / 通过率提升 Y%"。
- **没有生产 telemetry**：插件不落盘 token 统计，样本仅是 2 次人为构造的 E2E。
- **没有插件安装/加载延迟基准**：只记录了 fiber 最终为 active，未测冷启动加载时间。
- **token 估算有误差**：guidance 与通知的 token 数是 DSH 的 4 字符/token 估算；真实 tokenizer 可能不同。真实会话 usage 是 provider 报告值，但包含整个上下文，不是插件单独贡献。
- **未验证 UI 渲染**：Plugin Manager 详情页/通知行外观在本环境无法截图验证。

## 6. 复现

```sh
cd dsh-verify-gate
ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" tools/bench.mjs
```
