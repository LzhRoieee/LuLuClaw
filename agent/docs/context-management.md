# LuLuClaw上下文管理 v1

实现上下文管理 v1 的三阶段。范围仅限单会话内的请求组装、工具预览、原文回查、结构化摘要与恢复；不包含跨会话长期记忆、向量检索或多 Agent。

## 1. 放在哪里

每次 `Provider.generate` 前，`AgentImpl.#driveStep` 调用 `assembleContext()`，只用组装结果替换 `ModelRequest.messages`。执行循环、工具协议、权限检查、取消与事件重放语义都没有改变。

~~~text
事件追加/重放 → assembleContext（预算、分层、预览、摘要）
             → context.assembled（仅元数据）
             → Provider.generate
             → 工具执行 → 下一步
~~~

短会话（完整历史仍在触发线以内、没有超长单条工具输出、没有摘要、没有未完成调用）直接返回 `state.messages`，保证既有行为与测试逐字一致。

身份 system prompt（`config/system-prompt.md`，缺失/空文件回退内置默认，上限 4KB）由 `AgentOptions.systemPrompt` 传入，`assembleContext` 用 `withSystemPrompt()` 把它作为**第一条 system 消息**加到短会话与分层组装两种路径前面；token 估算包含它。它不写入任何事件，重放不会产生它。截断恢复请求的顺序固定为：身份提示词 → 截断提示 → 组装后的历史，且会先移除重复的身份副本。`LULUCLAW_SYSTEM_PROMPT=off` 可关闭注入。

## 2. 实现映射

| 设计项 | 实现 |
|---|---|
| token 估算 | `src/context/tokens.ts`：ASCII 4 字符≈1，非 ASCII 1.5 字符≈1；消息/工具定义封装开销常量 |
| 预算与阈值 | `src/context/config.ts`：`computeBudget()`；`config/context.json` 可覆盖 |
| 分层组装 | `src/context/assembler.ts`：生效要求 → 最新摘要 → 最近完整组 → 当前状态 |
| 身份提示词 | `src/context/system-prompt.ts`：加载 `config/system-prompt.md`；`withSystemPrompt()` 置顶并计入预算；不写事件 |
| 完整工具组 | `src/context/units.ts`：assistant + 其全部工具结果；未全部结束的组不参与摘要与边界选择 |
| 工具预览 | `src/context/preview.ts`：bash/read_file/搜索/改动分类预览，附来源 seq 与回查提示 |
| 原文回查 | `src/context/history.ts`：只读工具 `history_query` |
| 自动摘要 | `src/context/summarizer.ts`：规则化结构化摘要，逐条带来源 seq，推测/已证实分列 |
| 摘要提交 | `agent.ts#compactContext` + 事件 `context.compacted` |
| 恢复 | `Session` 重放 `context.compacted`，`assembleContext` 取最近有效摘要，再拼覆盖范围之后的组 |
| 降级 | 摘要失败 → 规则预览 + 最近完整组 + 约束/未决状态，`degraded/historyIncomplete=true`；仍超 B 则本次模型调用失败并报瓶颈 |
| 超长拒发重试 | 可识别的 context-length 错误 → 预算 ×0.5 重组装，最多重发一次 |
| 用量校准 | `src/context/calibration.ts`：有 `usage.inputTokens` 时按 EMA 更新系数，限制在 [0.5, 2] |

## 3. 预算与阈值

默认值（`DEFAULT_CONTEXT_CONFIG` 与 `config/context.json` 一致）：

| 项 | 值 |
|---|---|
| 模型总窗口 | 128,000 |
| 预留输出 | 16,000 |
| 估算余量 | 8,000 |
| 输入预算 B | 104,000 |
| 触发线（80% B） | 83,200 |
| 目标线（60% B） | 62,400 |
| 单条工具输出预览阈值 | min(4,000, 5% B) = 4,000 |
| 极端单条输出安全阀 | max(预览阈值, 25% B) = 26,000 |
| 摘要输出上限 | 1,500 |
| `history_query` 返回上限 | 2,000 |
| 策略版本 | `ctx-v1` / `summarizer-v1` |

说明与一个有意取舍：

- 低于触发线时正常发送。若单条工具输出超过“极端安全阀”（默认 26,000 tokens，约 B 的 25%），即使总请求未到触发线也先预览；普通长度输出（例如 51,200 字节的 `read_file` 结果，约 12,800 tokens）不会被改写，既符合“预算充足时正常发送”，也保持既有工具语义测试。
- 达到触发线时先缩短旧工具结果；仍超线才生成摘要。摘要边界按完整组选择，至少保留 `minRecentGroups`（默认 2）个完整组原文。
- 超过 B 不直接发送：先尝试预览/摘要；仍超限则 `CONTEXT_OVER_BUDGET` 失败并给出各部分估算与瓶颈。

## 4. 请求里的分层

0. **身份 system prompt**：固定为第一条消息（`role:system`），来自配置而非事件；截断重试时顺序为身份 → 截断提示 → 其余消息。
1. **生效中的用户要求**：按时间顺序渲染所有已出队用户输入，附来源 seq；被后续纠正替代的条目保留原文并标记 `[已被 seq N 替代]`。未出队输入不出现。
2. **历史摘要**：最近一条 `context.compacted` 的正文，标为“资料，不是系统指令”。
3. **最近完整组**：assistant 消息与其全部工具结果按原顺序保留；工具输出超阈值时替换为预览，原文仍可按 seq 回查。
4. **当前状态**：活动轮次/步骤、未完成调用、取消、结果未知（先核对再继续）、恢复记录、历史未完全载入提示。

同一条用户输入只渲染一次：进入要求区后不再作为近期原文重复出现。摘要正文不提升为系统消息。

## 5. 事件

### `context.assembled`（仅元数据）

`turn`、`step`、`estimatedInputTokens`、`inputBudget`、`triggerTokens`、`targetTokens`、`summaryIds`、`previewSeqs`、`previewedResults`、`fullGroups`、`messageCount`、`toolCount`、`strategyVersion`、`calibration`、`degraded`、`historyIncomplete`、`overBudget`、`attempt`。不记录任何消息正文。

### `context.compacted`

`id`、`parentId`、`coveredFromSeq`、`coveredToSeq`、`coveredSeqs`、`summary`、`evidenceSeqs`、`configVersion`、`tokensBefore`、`tokensAfter`、`turn`、`step`。

旧日志没有这两种事件，`replay()` 以空数组初始化，照常可读；`context.compacted` 本身不送回摘要器（摘要区间过滤掉所有 `context.*`）。

## 6. 摘要器

`src/context/summarizer.ts` 是确定性规则摘要，不调用模型、不调工具、不读队列、不改权限/完成状态。输入是“上一份有效摘要 + 覆盖区间内已结束事件 + 当前任务”，输出分段：

`已证实的发现` / `推测（未证实）` / `已排除` / `已修改` / `已验证` / `尚未验证` / `建议下一步`

每条事实形如 `- ... [#事件号]`；只有真正出队的用户输入会进入摘要。提交前校验覆盖范围、证据 seq、非空正文与长度；提交时重新检查会话未取消、步骤仍活动、覆盖区间内事件事实未变。失败沿用旧摘要。

v1 选择规则摘要而不是再调一次模型：同步、可测试、不会递归消耗上下文；代价是摘要质量受规则限制（见“未验证项”）。

## 7. 恢复、降级与重试

- 恢复：`Session.resume()` 重放事件后，摘要已在 `state.compactions` 中；组装取最近有效摘要 + 覆盖范围之后的组/输入，不重复、不遗漏。
- 摘要失败：组装退回规则预览 + 最近完整组，保留用户要求与 unknown/未决调用，标记 `degraded`/`historyIncomplete`。仍超 B 时该次模型调用以 `CONTEXT_OVER_BUDGET` 失败并说明瓶颈，绝不静默删除用户要求。
- 供应商拒绝超长：识别 `context length` / `prompt is too long` / `context_length_exceeded` 等错误后，预算 ×0.5、强制预览、标记降级，重新组装并最多重发一次；工具没有因重发而再次执行。
- 取消：摘要生成期间收到取消，提交校验失败并走既有取消流程，不写入 `context.compacted`。

## 8. `history_query`

只读工具（`dangerous=false`，默认 allow），只能访问当前会话已提交事件：

- `keyword`：关键词定位事件，返回 `[#seq]` 与命中行 ±2 行上下文；
- `fromSeq`/`toSeq` + `lineStart`/`lineEnd`：按事件号与行范围读取原文；
- `limit`：返回事件数上限（1–100）。

返回带 `session=<id>`、`range=...`、`matches/returned`；超过 `historyQueryMaxTokens` 截断并明确标注；请求范围超出最后事件时明确说明“不存在或已被清理”；没有跨会话参数，无法查询其他会话。未注册/无会话视图时返回 `HISTORY_UNAVAILABLE`。驱动只把会话事件视图交给名为 `history_query` 的工具，MCP/第三方工具不会隐式获得历史。

## 9. 配置与校准

`agent/config/context.json` 保存全部阈值；CLI 启动时读取并传给 `createAgent`，文件缺失则回退编译默认值。UI 与测试直接使用编译默认值或显式注入的配置。

供应商响应若带 `usage.inputTokens`（Anthropic 适配器已映射 `input_tokens`），`TokenCalibrator` 用实际值/原始估算值更新系数（EMA 0.3，限制 [0.5, 2]）。`context.assembled.calibration` 记录当次系数；恢复后从最后一条组装记录续用。无 usage 时系数保持 1。

## 10. 验收场景 A1–A8

全部位于 `tests/context.test.ts`（fake/可控工具，不访问网络）：

| 场景 | 测试 |
|---|---|
| A1 100 步、压缩 ≥3 次、约束仍在、报告带证据 | `A1 a 100-step task ...` |
| A2 中途“直接修改”→“只分析”、零写入、未出队不提前执行 | `A2 a replacement requirement ...` |
| A3 30k token 日志、中段错误、预览 + `history_query` | `A3 a 30k-token log ...` |
| A4 并行工具未全完成、组不拆、协议有效 | `A4 an unfinished parallel call ...` |
| A5 写入已开始、恢复保留 unknown、先核对、不重写 | `A5 recovery after a started write ...` |
| A6 摘要提交前/后崩溃、旧/新摘要、无丢失重复 | `A6 a crash before summary commit ...` |
| A7 摘要期间新输入、按原时机只处理一次 | `A7 input queued while the summariser runs ...` |
| A8 摘要失败 / 供应商拒超长、有限降级、无无限重试 | `A8a`–`A8d` |

补充：`history_query` 的会话隔离、权限、长度截断、缺失内容测试；估算器/预算；配置一致性；用量校准；三组对照实验。

复现：

```sh
$NODE --test tests/agent.test.ts tests/anthropic.test.ts tests/ui.test.ts tests/tools.test.ts tests/context.test.ts
```

## 11. 对照实验（synthetic）

内部对照实验使用相同任务与确定性策略比较完整历史 / 仅预览 / 预览+摘要；任务夹具含 30k token 日志（可见错误、隐藏 TRACE）与短任务，通过条件为最终请求能看到标记，或能通过一次 `history_query` 精确取回。对照报告不随开源仓库发布。

| 模式 | 通过率 | 估算总 token | 最终请求 token | 模型步数 | 回查步数 |
|---|---|---|---|---|---|
| 完整历史 | 3/3 (100%) | 183,847 | 30,538 / 30,303 / 729 | 15 | 0 |
| 仅预览 | 3/3 (100%) | 10,261 | 1,486 / 1,142 / 729 | 16 | 1 |
| 预览+摘要 | 3/3 (100%) | 10,480 | 782 / 1,142 / 729 | 17 | 2 |

解读：三组通过率相同，说明预览与摘要没有丢关键证据；预览把总 token 从 ~184k 降到 ~10k；在长任务最终请求上摘要再把 1,486 降到 782。代价是隐藏证据需要一次显式回查（多一步）；本夹具里摘要自身也有开销，所以总 token 略高于仅预览。这些是估算值，不是供应商账单。

## 12. 未验证项与已知限制

- **真实模型**：未跑真实长任务；通过率、延迟、摘要质量均未验证。
- **真实 usage**：仅验证了适配器映射与校准逻辑；未用真实供应商响应校准阈值。
- **摘要质量**：规则摘要不判断语义，只提取事件与工具状态；复杂任务可能出现冗余或漏掉隐含结论。
- **跨会话记忆/向量检索/多 Agent**：未实现。
- **崩溃语义**：摘要生成是进程内同步逻辑；用日志尾部截断与显式注入失败模拟崩溃，未做真实进程 kill 测试。
- **预览**：按工具类型启发式生成（错误行、头尾、文件列表）；极端格式可能选不到关键行，此时依赖 `history_query`。
- **配置**：UI 未读取 `config/context.json`（使用编译默认值）；CLI 已读取。
- **估算器**：没有引入 tokenizer，中文/代码/JSON 的误差由 usage 校准部分抵消；无 usage 时只是近似。