# 一次读文件请求怎样变成可回放的会话

从输入 `read:hello.txt` 到看到以 `总结：` 开头的文件内容，模型要回答两次。第一次只声明想调用哪个工具，第二次才知道文件内容。两次之间，宿主检查权限、读取文件、记录结果，决定能否继续。这条边界让我们可以替换模型，同时保留相同的授权和恢复逻辑。

## 先跑出证据

准备 Node 24 和 npm，按 [README](README.md) 安装依赖。下文所有命令均在 **`agent/`**，用全新的日志名。只需本机文件和回环端口。

```sh
mkdir -p .local
node src/cli.ts run --provider fake --workspace examples --log .local/trace.jsonl --input 'read:hello.txt'
node -e 'for (const line of require("node:fs").readFileSync(".local/trace.jsonl","utf8").trim().split("\n")) { const e = JSON.parse(line); console.log(e.seq, e.type) }'
node src/cli.ts replay --log .local/trace.jsonl
node --test --test-name-pattern 'UI read trace' tests/ui.test.ts
```

CLI 把工作区限定在 [examples](agent/examples/)，第一轮有 24 条事件。第三条命令只打印序号和类型，回放命令则会输出完整状态。最后一条运行 [UI read trace](agent/tests/ui.test.ts)，它在临时工作区放入独立的同名样例（内容为 `Hello LuLuClaw`），向真实 HTTP 服务发相同输入。内置 [FakeProvider.generate](agent/src/providers/fake.ts) 不发增量，测试用一层包装把终答分成两段交给真实的 SSE 通道。这能验证事件传输和回放。浏览器绘制与远端模型的流式协议需要另外检查。

## 谁控制下一步

```mermaid
flowchart TB
  CLI["CLI run"] --> A["AgentImpl 驱动轮次"]
  B["浏览器"] -->|HTTP| U["LocalUiServer 登录和会话归属"]
  U --> A
  A --> S["Session 队列与状态转移"]
  S -->|追加并同步| L[("JSONL 事件日志")]
  L -->|replay| S
  S -->|已提交事件| U
  U -->|SSE| B
  A --> C["上下文组装和压缩"]
  C --> P["Provider 单次生成"]
  P -->|文本或工具意图| A
  P -.->|可选文本增量| U
  A <--> E["ExecutionController 执行决策"]
  A --> R["步快照、校验和授权"]
  R --> T["内置工具或可选 MCP"]
  T -->|结果由驱动提交| A
```

[cli.ts](agent/src/cli.ts) 和 [LocalUiServer](agent/ui/server.ts) 组装依赖。[AgentImpl](agent/src/agent.ts) 的 `#runLoop` 驱动一轮轮任务，`#driveTurn` 控制步数，`#driveStep` 串起上下文、生成、执行决策和工具。模型看见的是 [ModelRequest](agent/src/types.ts) 中的消息和工具描述，执行函数留在进程内。这样可以审查每一次副作用，代价是宿主要自己处理超时、重试、并发结果和崩溃。

### 一次输入，两步生成

图中采用上面 HTTP 实验的路径。正常分支使用默认权限，拒绝分支可用后面的 CLI 命令复现。为便于阅读，省略了观测事件和多数提交。

```mermaid
sequenceDiagram
  participant H as CLI 或 UI 宿主
  participant A as AgentImpl
  participant S as Session 与日志
  participant P as FakeProvider
  participant T as read_file
  H->>A: enqueue read:hello.txt 到 next-turn
  A->>S: queue.enqueued
  A->>S: turn.started 和 step.started
  A->>P: 第一步的消息与工具快照
  P-->>A: 声明 read_file 调用
  A->>S: model.responded 和 permission.checked
  alt 允许
    A->>S: tool.started
    A->>T: 读取 hello.txt
    T-->>A: 返回文件内容
    A->>S: tool.finished 状态 ok
  else 明确拒绝
    A->>S: tool.finished 状态 denied
  end
  A->>S: step.ended 和下一次 step.started
  A->>P: 第二步含按 callId 配对的工具结果
  opt UI 测试包装器
    P-->>H: onTextDelta 经 SSE 临时显示
  end
  P-->>A: 终答和空调用列表
  A->>S: model.responded
  A->>S: step.ended 和 turn.ended
  S-->>H: 已提交事件可重放
  H->>S: replay 按 seq 还原状态
```

对照第一份 CLI 日志，关键位置如下。序号属于这次实验，修改策略或增加输入后应按事件类型定位。

| seq | 发生了什么 | 可以推断什么 |
| --- | --- | --- |
| 1–4 | 创建会话、输入入队、开启轮次和第一步 | 队列的消费与开始事件绑定 |
| 5–8 | `context.assembled`、执行决策、请求记录、`model.responded` | 第一次响应的调用名为 `read_file`，参数为 `{"path":"hello.txt"}`，文本可为空 |
| 9–14 | 决策、`permission.checked`、`tool.started`、请求记录、`tool.finished` | 同一个 `fake-1-1` 把意图与结果配对，读文件由宿主完成 |
| 15–18 | 第一步结束，再次组装上下文 | 第二步能看到工具消息，文件内容来自已提交结果 |
| 19–24 | 第二次请求，终答、完成检查和两个结束事件 | `turn.ended` 的 `completed` 是本轮终态，模型输出本身不足以判定结束 |

### 轮次、步骤与取消

一次 turn 消费一个主输入，一次 step 消费当时所有插话。[queue.ts](agent/src/queue.ts) 的 `consumeTurnInput` 从 next-turn 取队首，下一步开始时才消费 next-step。网页 [sendCurrent](agent/ui/index.html) 空闲时提交前者，运行中提交后者。仅有插话不会启动新轮次，错过最后一步的插话可能留到以后。CLI 的 `--stdin-jsonl` 模式支持 `enqueue`、`cancel`、`run`，与 `--input` 互斥，stdout 输出已提交事件。

每步开始时冻结 [ToolRegistryImpl](agent/src/tools/registry.ts) 的工具快照与版本，本步中新接入的工具要等下一步。固定边界避免插话和注册变动改写已经发出的请求，代价是不能即时改变正在运行的调用。最多开始 200 步，最后一步仍能正常结束，需要第 201 步则失败。同一步可能因受控恢复产生多条请求记录。

[ActivityCancellation](agent/src/cancellation.ts) 分开管理 turn 和 step 的 AbortSignal。取消整轮会向当前步骤传播，取消单步允许本轮继续，迟到的批准不能重新启动已取消的调用。取消只控制后续执行，已经发生的文件修改无法自动撤回。对照 [A02、A05、A06](agent/tests/agent.test.ts) 看队列、审批等待和工具执行中的取消。

## 工具怎样得到权限

[normalizeModelResponse](agent/src/providers/provider.ts) 检查响应结构，驱动在执行前检查批次中的工具名、调用 ID 和数量。超过 `--max-parallel-tool-calls` 会拒绝整批，默认上限为 `Number.MAX_SAFE_INTEGER`，它不会把超量调用分批排队。之后逐项验证参数并用 [evaluatePermission](agent/src/permissions.ts) 按顺序取首条匹配规则。无匹配时按工具的 `dangerous` 标志决定 allow 或 ask。

ask 通过 [askPermission 钩子](agent/src/hooks.ts) 等待宿主决定，产生 `permission.resolved`。网页询问模式经 SSE 发出 `permission-request`，用户决定通过 `/api/permission` 返回。完全访问模式会自动批准 ask，CLI 无钩子时拒绝。驱动收集获准调用后并行执行，`tool.finished` 按实际完成时间记录，[insertToolMessage](agent/src/session.ts) 按原调用顺序插入消息，避免响应先后改变模型的上下文。并行并不保证两个写操作互不冲突。

在 `agent/` 重跑相同请求，只换权限和日志。

```sh
node src/cli.ts run --provider fake --workspace examples --log .local/deny.jsonl --permissions config/permissions.json --input 'read:hello.txt'
node src/cli.ts replay --log .local/deny.jsonl
```

应看到 `总结：工具未成功（PERMISSION_DENIED）`。共 22 条事件，少了 `tool.started` 和该次工具的请求记录。工具状态为 `denied`，本轮仍为 `completed`，因为 fake 能读懂错误并给出终答。**检查任务是否完成时要同时看工具结果和产物**。下一步可试 `--read-file-max-bytes 1` 并去掉拒绝规则，[read_file](agent/src/tools/read_file.ts) 会在执行阶段报告 `FILE_TOO_LARGE`，默认限制 51200 字节。

[内置工具](agent/src/tools/builtins.ts) 使用同目录的 `.txt` 描述。[路径校验](agent/src/tools/paths.ts) 与 [挂载策略](agent/src/mounts.ts) 约束文件工具的工作区和挂载根，不能约束 [Shell](agent/src/tools/bash.ts) 继承的进程权限。[MCP 工具](agent/src/mcp/tools.ts) 根据远端工具名分类，名称无法证明远端行为。只连接可信服务。扩展工具时实现校验与执行，显式注册，参考 [工具测试](agent/tests/tools.test.ts) 增加拒绝、越界、取消用例。

## 为什么写日志后才更新页面

[Session.commit](agent/src/session.ts) 把提交串行化，先以 `applyEvent` 模拟状态转移，再由 [JsonlEventLog.append](agent/src/event-log.ts) 逐条追加并同步文件，最后发布状态并通知监听器。事件带会话 ID、连续 seq 和类型。写入失败会封闭后续写入。逐条同步增加磁盘开销，多条事件也可能只落盘一个前缀，因此恢复必须能再次中断。

- `replay` 只读并校验事件，忽略末尾没有换行的片段，报告 `diagnostics.truncatedBytes`。已经换行的坏记录会报 `LOG_CORRUPT`。
- `run --resume` 的 `Session.recover` 可修复未提交尾部。[planRecovery](agent/src/session.ts) 为悬而未决的审批补拒绝，未启动的调用记为 `not_started`，已启动却缺结果的记为 `unknown`，活动步骤和轮次记为 `interrupted`。恢复阶段不重新调用模型或工具。恢复后再处理队列中未消费的任务。
- 崩溃可能发生在写文件成功、回执落盘之前。重试可能重复写入，所以先核查实际文件再决定是否发新任务。可运行 [A07、A08](agent/tests/agent.test.ts)，测试在临时目录构造断点，不必破坏自己的日志。

## 历史超过窗口怎么办

完整日志留给回放，每次请求只拿所需片段。[computeBudget](agent/src/context/config.ts) 按 [默认配置](agent/config/context.json) 从 128000 减去 16000 输出预留与 8000 安全余量，得到 104000 的输入预算，另设 inputLimit 时取较小值。触发线为 83200，目标线为 62400。目标值用于预算记录，不能保证每次压到该数值。估算会参考返回的用量校准，具体模型仍可能拒绝。

1. [buildConversationView](agent/src/context/units.ts) 将助手意图与工具结果成组。[assembleContext](agent/src/context/assembler.ts) 优先保留要求、当前活动和近期组，短历史可直接使用。身份提示词在请求前部，占预算，不作为单独对话事件写入。可编辑 [system-prompt.md](agent/config/system-prompt.md)，上限 4096 字节，空文件回退内置值，`LULUCLAW_SYSTEM_PROMPT=off` 可禁用。
2. [buildToolPreview](agent/src/context/preview.ts) 对长工具结果保留有用片段。仍超触发线或预算时，`planCompaction` 选择已结算的旧组，默认保留最近两组。[generateRuleSummary](agent/src/context/summarizer.ts) 生成带证据序号的规则摘要，校验后提交 `context.compacted`。丢失细节是压缩的代价，摘要失败可以降级，必要要求仍放不下会失败。
3. [history_query](agent/src/context/history.ts) 可在当前会话用 `{"keyword":"Hello"}` 搜索，再按 `fromSeq`、`toSeq` 和行范围取证，输出也有预算。只查已提交内容，无法找回未写入的流式片段。fake 不会自己发起回查，查看 [A3、A6、A8](agent/tests/context.test.ts) 的长日志、摘要崩溃和预算降级实验。

## 谁决定重试、换方法或结束

[ExecutionController](agent/src/execution/controller.ts) 在生成前后及工具完成后评估剩余时间、进展和交付证据。`execution.decision` 说明决策原因，`request.record` 描述单次开销。CLI 读取 [execution.json](agent/config/execution.json)，整轮预算 900 秒，模型、工具、摘要分别设有 600、180、120 秒上限，还受剩余时间影响。临近截止会收尾、限制写入。网页直接使用[内核默认值](agent/src/execution/config.ts)，默认未设整轮时限、未开启 progress，外部请求和工具仍可有各自超时。不要把 CLI 配置直接套到网页上。

| 信号 | 决策与代价 |
| --- | --- |
| 模型拒绝过长的输入 | 驱动按 0.5 倍预算强化预览，能装下才重发一次。上下文会损失细节。 |
| 输出被截断，尤其工具参数不完整 | 默认不执行截断调用。`#handleTruncation` 先缩小请求，再改为最小动作，默认比例 0.7 和 0.5，保留输出上限。每轮至多两次恢复，受剩余时间和交付预留限制。耗尽时按已有产物和失败原因收尾。 |
| 重复动作或交付证据不足 | [ProgressTracker](agent/src/execution/progress.ts) 跟踪重复，[TaskLedger](agent/src/execution/ledger.ts) 和 [验证逻辑](agent/src/execution/verification.ts) 检查可识别要求和文件变化，可要求修复或改换策略。[TaskPlan](agent/src/execution/decomposition.ts) 做有界拆解，普通问答无需拆分。启发式检查不能证明内容正确。 |

在 `agent/` 运行以下定向实验。[执行测试](agent/tests/execution.test.ts) 用可控时钟和模拟截断，观察第二次恢复是否换方法，以及残缺写入有没有真正执行。

```sh
node --test --test-name-pattern 'A07|A08|A3 a 30k|v2 bounded recovery|v2 opt-in' tests/agent.test.ts tests/context.test.ts tests/execution.test.ts
```

## 网页如何选择模型

[配置窗口与输入区](agent/ui/index.html) 处理两种状态。首次登录没有配置时，`openProviderConfig` 直接提供 DeepSeek V4.1 Flash 1017 和 DeepSeek V4 Pro，空状态栏不占高度。没有手填入口，保存直接提交到 `/api/provider`。后端仍保留独立的 `/api/provider/probe` 接口，网页配置流程不调用它。这样无需依赖服务商的模型列表接口，代价是要在首次请求时才知道远端能否生成。

[ProviderConfigManager](agent/ui/provider-config.ts) 的 `validModel` 拒绝不支持的 ID，`normalizeStoredModel` 将旧配置中不支持的模型名读作 `deepseek-v4.1-flash-1017`。保存的模型是默认值。[服务端](agent/ui/server.ts) 的 `#buildProvider` 优先采用会话请求显式指定的模型，在创建真实适配器前再次检查允许列表。这个约束只适用于网页的真实服务路径。

输入区 `renderModelOptions` 用 ✓ 标记当前选项。`ensureProviderConfigured` 在发送前重新检查配置，但不让保存的默认模型覆盖刚选的值。若 `selectionMatchesSession` 发现模型已变，`ensureSession` 新建会话并带上所选 ID。切换模型会改变后续请求的会话上下文，原会话仍保留在历史中。

在 `agent/` 执行下列离线实验，观察 [旧配置回退](agent/tests/provider.test.ts) 和 [网页回归测试](agent/tests/ui.test.ts)。预期旧值回退到 Flash 1017，列表只含两个模型，保存或创建会话时传入已移除的 ID 会收到 HTTP 400 和 `PROVIDER_MODEL_INVALID`。可以再按 [首次启动步骤](README.md) 打开配置窗口，检查下拉选项和无提示时的间距，点“稍后”即可，无需真实密钥。

```sh
node --test --test-name-pattern 'provider models are restricted|UI models API|UI provider endpoints|UI provider fallback' tests/provider.test.ts tests/ui.test.ts
```

## 同一份答案，两个传输通道

真实 [AnthropicProvider.generate](agent/src/providers/anthropic.ts) 将 system、消息和工具 schema 转为 Messages 请求，将 `tool_use` 与 `tool_result` 按 ID 对应。每次 generate 发一次 SDK 请求，关闭 SDK 自动重试，传递取消信号。重试由上层决策。扩展 provider 时实现 [Provider](agent/src/types.ts)，在 [适配器测试](agent/tests/anthropic.test.ts) 检查调用 ID、流式解析和取消，避免让 SDK 接管执行循环。

- UI 默认流式，文本增量经 `onTextDelta` 到 `GET /api/events` 的 `model-delta`，前端 [handleModelDelta](agent/ui/index.html) 临时追加纯文本。思考片段丢弃，工具参数碎片供解析。完整 `model.responded` 通过 `kernel` 事件替换临时内容，按 Markdown 显示。网络中断可能丢失尚未提交的文字。
- [服务端](agent/ui/server.ts) 在 SSE 连接时发送会话重置、允许查看的历史与待审批信息。登录由 [AuthManager](agent/ui/auth.ts) 校验。新网页会话把 owner 写入创建事件，列表、恢复和会话事件按归属过滤，无 owner 的旧日志仅管理员可见。[UI isolates sessions](agent/tests/ui.test.ts) 覆盖跨账号访问。[ProviderConfigManager](agent/ui/provider-config.ts) 的个人设置与管理员回退另由 [配置测试](agent/tests/provider.test.ts) 覆盖。
- 有真实兼容服务时可在浏览器网络面板观察 events 的事件类型，再用 replay 核对只留下完整答案。不要外发网络抓包。无密钥实验验证了本地路径与模拟响应，未验证特定远端的兼容性、长任务成本或断网体验。当前服务共享活动会话槽、连接器及宿主资源，账号过滤不能替代独立进程和文件隔离。
