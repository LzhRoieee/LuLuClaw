# 执行控制与停止机制 v1

实现执行控制 v1 的四个上线阶段，并在 fake provider、可控工具与真实 内部基准 子集上验证。上下文管理 v1（`src/context/`）保持不变；本功能只新增 `src/execution/` 与驱动层接入。

## 1. 实现映射

| 设计职责 | 文件 | 说明 |
| --- | --- | --- |
| 唯一决策点 | `src/execution/controller.ts` | 输入任务/证据、最近动作、剩余预算、取消状态；输出 `continue / deliver / intervene / stop / timeout`、理由、依据 seq。不执行工具。 |
| 任务清单 | `src/execution/ledger.ts` | 只为可核验任务建清单：显式产物路径、`不要修改原文件`。纯问答与开放创作不建。 |
| 统一截止时间 | `src/execution/deadline.ts` | 一次 turn 的绝对截止时间；model / tool / summary 调用取“调用上限”和“距退出预留时间”的较小值。 |
| 无进展识别 | `src/execution/progress.ts` | 批次级动作签名、结果指纹、3 次重复、A→B→A→B→A、无新证据、策略调整上限、轮询豁免、未知副作用保护。 |
| 可核验检查 | `src/execution/verification.ts` | 文件存在、格式/解析、内容关键词、原文件指纹。写入改变产物版本会使旧证据失效。 |
| 配置 | `src/execution/config.ts`、`config/execution.json` | 四阶段开关、时间比例、重复阈值等，可逐项关闭。 |

驱动接入点在 `src/agent.ts`：

- 模型请求前：重新核对当前证据与剩余时间；已满足即直接交付。
- 模型返回后、工具启动前：保留停止原因，检查截断/重复/取消/超时；重复批次在此拦截。
- 同一工具批次结束后：更新证据、做一次决策。
- 模型、工具、摘要调用进行中：由调用计时器中止等待，不拖到下一步。
- 终态只由驱动写入；迟到响应不会再次触发工具或覆盖终态。

### 决策优先级

用户取消 / 硬截止 → 在途结果核对 → 已满足交付 → 预算收尾 → 无进展干预 → 正常推进。

阶段开关只控制行为，不改变判断：

- `observe`：计算并写 `execution.decision`，循环行为不变。
- `deadlines`：统一截止时间、调用计时器、可靠回执、截断恢复。
- `completion`：清单、验证、直接交付、定向修复。
- `progress`：重复/循环拦截、策略调整、副作用保护。

内嵌调用方未传 `execution` 时，默认 `enabled=true`，但 `progress=false`（最后上线阶段默认关闭）且 `totalBudgetMs=null`，因此旧行为不变；CLI 读取 `config/execution.json` 后四阶段全开。

## 2. 事件与终态

只记录元数据，不重复存提示词或工具原文。

### `execution.decision`

`turn, step, point(model-before|model-after|tools-after|terminal), stage(observe|deadlines|completion|progress), action, reason, remainingMs, deadlinePhase, progressWindow, basedOnSeqs, taskVersion`。

### `verification.result`

`turn, step, requirementId, taskVersion, artifactVersion, evidenceSeq, result(pass|fail|stale|unknown), detail?`。

- 产物版本变化时先写 `stale`，再重新检查并写新结果。
- 证据序号指向检查时所依据的事件。

### `request.record`

`turn, step, kind(model|tool|summary|verification), tool?, callId?, startedAt, endedAt, durationMs, rawStopReason, stopReason, truncated, canceled, timedOut, retries, errorCode?, usage?`。

- 只保留枚举、耗时与 usage；错误消息不入日志。

### turn 终态

`turn.ended` 新增可选 `resultKind` 与 `finalText`：

- `verified_delivery`：全部硬要求通过且无待确认副作用。
- `text_answer`：普通最终文本答复。
- `partial`：已有产物但未完成全部核验（超时/收尾）。
- `blocked`：因未满足要求、重复循环或未知副作用停止。
- `failed` / `canceled`。

旧日志缺少 `resultKind` 时按旧语义重放；新增事件只做元数据校验，不改变已有状态。

## 3. 配置

`config/execution.json`（CLI 默认加载）：

| 字段 | 默认 | 作用 |
| --- | --- | --- |
| `enabled` | true | 总开关；`--execution-off` 写 false，用于对照基线。 |
| `observe` / `deadlines` / `completion` / `progress` | true（progress 内嵌默认 false） | 四阶段独立开关。 |
| `totalBudgetMs` | 870000 | 一次 turn 的绝对预算；`null` 关闭。 |
| `modelTimeoutMs` / `toolTimeoutMs` / `summaryTimeoutMs` | 600000 / 180000 / 120000 | 单次调用上限。 |
| `phaseRatios` | 0.8 / 0.95 / 0.9833 / 1 | 正常、收尾、停止新写、退出预留。 |
| `repeatThreshold` / `loopWindow` | 3 / 5 | 重复次数与循环窗口。 |
| `maxStrategyAdjustments` | 1 | 每个阻塞只允许一次策略调整。 |
| `maxRepairRounds` | 2 | 定向修复提示上限。 |
| `maxTruncationRecoveries` | 1 | 截断后的受控恢复上限。 |
| `truncationRetryMaxOutputTokens` | 16384 | 恢复调用的输出上限。 |
| `artifactMaxBytes` | 5000000 | 超过此大小的产物按 size/mtime 指纹。 |
| `maxLedgerRequirements` | 32 | 单任务清单上限。 |

## 4. 行为细节

### 截止时间

- 每个 model / tool / summary 调用都取 `min(单次上限, 距截止时间剩余)`；计时器触发后驱动不再等待。
- 阶段点：`wrap_up` 只记录并收尾；`stop_writes` 拒绝新的危险/写调用；`exit/expired` 不再发起新调用。
- 超时且已有产物时，`finalText` 列出已保存产物、已验证项、未知项，并明确“不能视为成功”；CLI 会打印该回执。
- 危险工具超时后结果记为 `unknown`（可能已产生副作用），只读工具记为 `TOOL_TIMEOUT`。

### 完成检查

- 只从指令中提取**显式产物路径**（`run_outputs/...`、`/outputs/...`、`保存/输出为 ...<ext>`）与“不要修改原文件”约束；纯问答/写作不建清单。
- 格式检查：PDF 头、Office ZIP 头、PNG/JPEG 头、JSON/JSONL/CSV 可解析、文本非空。
- 指令要求“改造/修改/原地更新”某个已存在文件时，该文件必须相对 turn 开始时的指纹发生变化，避免用种子文件冒充交付。
- 全部必需项通过且无未知副作用时，直接写 receipt 并结束 turn，不再请求模型润色。
- 模型声称完成但缺项时，只发送失败项清单（`[execution-repair]` 前缀）；该提示不计作用户更正。
- 用户 `next-step` 更正按队列顺序生效：任务版本 +1，新产物路径加入清单，已有证据保留到目标变化。
- 每次写入都会重新计算产物版本；版本变化产生 `stale` 并重验。

### 无进展

- 一次并行批次只算一条记录；签名包含工具、规范化参数、结果指纹与产物版本。写入类工具以“写入内容”作为签名，只换文件名不会重置计数。
- 相同动作/相同结果连续 3 次后，下一次执行前拦截；A→B→A→B→A 在窗口 5 内识别。
- 拦截时把已知结果与缺失条件返回模型；只允许一次策略调整，仍回同一失败状态则停止。
- 轮询工具（名称或参数含 poll/wait/status/check/interval）不参与重复判定，但仍受统一截止时间约束。
- 写/发送/支付类操作结果为 `unknown` 时，重复目标写入从第一次就拦截；必须先读取/查询目标，查询成功后解除。

### 截断与恢复

- 供应商返回 `truncated/max_tokens` 时不提交 `model.responded`，不执行任何工具调用。
- 最多一次受控恢复，携带 `recoveryAttempt=1` 与更低 `maxOutputTokens`；再次截断则 `MODEL_OUTPUT_TRUNCATED` 停止。
- 空响应/非法响应保持原有 `INVALID_MODEL_RESPONSE` 语义。

## 5. 验收用例对照

测试文件：`tests/execution.test.ts`（v1 阶段 25 项；v2 追加后总计 37 项）。

| 设计用例 | 测试 | 观察到的行为 |
| --- | --- | --- |
| 1. 全过后模型还想优化 | `case 1` | 写入批次通过检查后立即交付，provider 只收到 1 次请求，不再写/等回复。 |
| 2. 文件存在但部分内容不合格 | `case 2` | `req:alpha` 通过、`req:beta` 失败；修复提示只列 beta，修复后重验并交付。 |
| 3. 验证后文件又被改写 | `case 3` | 事件回调在 pass 后改写文件；下一次检查先写 `stale`，重验通过后交付，模型请求仍为 1 次。 |
| 4. 重复读取与工具循环 | `case 4a/4b/4c` | 第 4 次相同读取执行前被拦截；策略调整一次后仍重复则停止；ABABA 被识别。 |
| 5. 正常轮询与并行批量读取 | `case 5a/5b` | 6 次轮询 + 3 个并行读取均不误判；轮询循环仍被统一截止时间结束。 |
| 6. 首响应超时/流中断/工具挂起 | `case 6a/6b/6c` | 分别记录 model timeout、model error、tool timeout；挂起工具被中止且并行兄弟完成。 |
| 7. 推理耗尽/工具参数截断 | `case 7a/7b/7c` | 一次受控恢复；截断的工具调用 0 次执行；第二次截断不再请求。 |
| 8. 用户取消与迟到响应 | `case 8` | 终态唯一 canceled，迟到响应不产生工具，turn.ended 之后无事件。 |
| 9. 写结果未知后恢复 | `case 9` | 第二次相同写入被拦截；查询后解除；turn 只有一次，剩余预算单调下降。 |
| 10. 普通问答与开放创作 | `case 10` | 只产生 `text_answer`，无清单/验证/交付干预。 |
| 原地修改不认旧文件 | `in-place modification...` | 种子文件未变化时验证失败；写入新内容后才通过。 |
| 只换文件名不重置 | `renaming the target...` | 相同内容写到不同文件名仍计为重复，第 4 次被拦截。 |
| 截止时间分段 | `deadline phases scale...` | normal/wrap_up/stop_writes/exit 按比例切换，调用预算不超过剩余时间。 |
| 产物路径提取 | `output-path extraction...` | `/outputs/`、`run_outputs/` 与“保存到”路径统一归一化。 |
| 阶段 1 只记录 | `stage 1 logs...` | 三个决策点均有 `execution.decision`，行为与旧版一致。 |
| 控制器关闭 | `stage 1 keeps legacy...` | 无决策、无 request.record，旧语义完全保留。 |
| 截止阶段关闭时截断 | `with the deadline stage off...` | 截断响应按旧语义继续执行工具，不受 stage 2 守卫生效。 |

## 6. 对照实验

方法：固定 `deepseek-v4.1-flash-1017`、同一工具/权限/提示/900 秒外部时限；同一任务先跑控制器关闭（`--execution-off`），再跑全开（`config/execution.json`）。on 组内部预算 870 秒。产物通过以任务官方 evaluator（`checks.yaml` + 共享 `evaluate.py`，只读文件）为准，本地静态 scorer 作为交叉核对；不执行任务自带 shell 脚本。逐题对比记录属于内部验证材料，未随开源仓库发布。

| 任务 | off 交付/通过 | on 交付/通过 | off 超时 | on 停止 | off 步数/token | on 步数/token | 重复写入 off/on | on 最后验证→退出 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 159 | 是/是 | 是/是 | 否 | delivered 105s | 6 / 16736+17695 | 4 / 4869+18110 | 0/0 | 0.010s |
| 161 | 是/是 | 是/是 | 否 | delivered 83s | 22 / 18656+26585 | 15 / 11690+14981 | 0/0 | 0.008s |
| 194 | 否/是 | 否/否 | 是（900s） | truncation_stop 402s | 55 / 87948+152771 | 8 / 8737+17449 | 1/0 | —（无产物） |
| 151 | 否/否 | 否/否 | 是（900s） | stop_writes 847s | 30 / 34931+139142 | 21 / 32806+140892 | 0/0 | —（无产物） |
| 80 | 否/是 | 否/否（partial 1.45/3） | 是（900s） | stop_writes 851s | 129 / 132274+143233 | 38 / 61399+145652 | 0/0 | —（无产物） |

**结论**

- 短任务（159/161）上，完成检查与直接交付有效：两种模式官方 evaluator 均通过，on 组步数分别从 6→4、22→15，输入 token 明显下降，最后验证到退出约 0.01s。
- 194 是截断触发的早停：off 在 900s 内产出并通过 docx；on 在 402s 因两次 `max_tokens` 截断停止（尚余 7.8 分钟），恢复请求把输出上限降到 16384，反而更容易再次截断。属于结果意义上的误停，但不是硬截止或供应商硬失败；详见专项报告。
- 80 是预算收尾过早：off 在 900s 超时但产物 3/3 通过；on 在 851s、尚余约 19.5s 时因 `stop_writes` 拒绝新的写入而停止，两个报告缺失、`feedforge/index.html` 未变化，官方 partial 1.45/3（通过的 1.45 来自种子文件本身）。停止回执准确报告“已保存产物：无”。
- 151 两种模式都未产出 PDF；on 在 847s 以 stop_writes 停止并给出回执，off 在 900s 被外部杀死。该题没有观察到误停（off 也未通过）。
- 重复副作用：off 在 194 有 1 次重复写入，on 为 0；其余为 0。
- 时限内“交付且产物通过”的比例：off 2/5，on 2/5；但产物通过率 off 4/5、on 2/5。on 消除了外部超时（0/5），代价是长任务在收尾窗口前被内部截止提前结束。
- token：on 在 159/161 明显更低；194/151 输出 token 接近，输入更低；80 输入更低但产物未完成。无 usage 的失败请求按未知处理。

### 复跑命令

```sh
# 全开（需要 config/execution.json 与 provider 环境）
$NODE src/cli.ts run --provider anthropic --model deepseek-v4.1-flash-1017 \
  --workspace <dir> --log <log> --input '<task>'
# 关闭控制器（对照基线）
$NODE src/cli.ts run --provider anthropic --model deepseek-v4.1-flash-1017 \
  --workspace <dir> --log <log> --input '<task>' --execution-off

# 扫描工具（只读 <log>）
$NODE src/cli.ts replay --log <log>

# 执行控制测试（37 项）
$NODE --test tests/execution.test.ts
```

## 7. 未验证项与限制

- UI 未修改；本功能的 CLI/内核接入已测，界面展示依赖另一项并行工作。
- 对照实验规模为 5 个任务，不足以证明所有 内部基准 任务的泛化效果。
- 官方 evaluator 只覆盖确定性的文件/格式/关键词检查；若任务使用 LLM judge 或外部服务，本实验未覆盖。
- PDF/DOCX/XLSX 只校验文件头与存在性，不抽取正文；内容关键词要求目前只能通过显式注入的 `file_contains` 检查验证。
- 摘要调用的超时是“停止等待”，不会强制中断不支持取消的摘要实现；迟到结果被丢弃。
- 当前 provider 适配器是非流式接口，只记录请求边界与总耗时；首响应等待与流式空闲分开控制尚未实现。
- 产物路径提取是保守启发式：未写明显式路径的任务不会建立清单，因此也不会提前交付。
- 轮询按工具名/参数豁免重复判定，并受统一截止时间约束；尚未按任务标识维护独立的预期轮询间隔。
- `stop_writes` 在 870s 内部预算的约 98.3%（≈855s）触发，比 900s 外部时限早约 45s；80 的 off 组正是利用最后窗口完成产物，on 组因此损失了一次可通过的结果。v2 需要重新分配收尾窗口。
- thinking 与正文共享 `max_tokens` 时，把恢复上限从 32768 降到 16384 会更早截断；194 的 on 组因此没有获得第二次有效响应。v2 不应机械减半，除非供应商支持独立推理额度。
- 恢复后从日志重建的是未知副作用与截止时间语义；跨 turn 的重复历史只恢复副作用保护，不重放旧决策。
---

# 执行控制 v2

v2 在 v1 之上修复“连续截断就结束”，把推理、可见输出、时间与 token 预算分开管理，并加入有界拆解与失败切换。v1 的行为、事件和旧日志兼容性保持不变；v2 字段全部可选。

## 8. 实现映射（v2）

| 设计职责 | 文件 | 说明 |
| --- | --- | --- |
| 截断分类与恢复 | `src/agent.ts` `#generateOnce` / `#handleTruncation`、`src/execution/controller.ts` | 记录截断阶段、输出上限、可用/校验通过的调用；第一次缩小请求并保留输出上限，第二次切换最小动作策略，仍失败则明确收尾。 |
| 预算分离 | `src/execution/controller.ts` `availableActionMs` / `recoveryBudgetMs` / `noteSpend` | 总余量扣除交付预留；恢复请求最多使用可用时间的 25%；失败请求、压缩与工具等待计入实耗；无 usage 记未知。 |
| 推理额度 | `src/types.ts` `Provider.capabilities`、`ModelRequest.reasoningBudget` | 只有供应商声明支持独立推理额度时才下发；否则缩小输入/限定输出形式，不修改无效参数。 |
| 动态拆解 | `src/execution/decomposition.ts` | 由可核验清单生成内部子目标；最多两层、每层 4 个；只在多产物、首次截断、输出压力或无进展时创建；不发起规划请求。 |
| 失败分类与切换 | `src/execution/failure.ts` | 七类失败对应首选/替代动作；阻塞键为“失败类+能力”，不含文件名或子目标 id；每阻塞最多两次方法改变；新证据或新检查通过才解除。 |
| 配置 | `config/execution.json`（C）、`config/execution-b.json`（B） | v2 字段可逐项关闭；B 仅启用阶段 1。 |

### 截断恢复

- 截断元数据写入 `request.record`：`outputCap, reasoningCap, truncationStage, usableCalls, callNames, validatedCalls, reservedMs`；不记录参数原文。
- 第一次恢复 `shrink_request_keep_cap`：按配置比例缩小上下文（默认 0.7、预览化），保留原 `max_tokens`；恢复请求时间上限为可用时间的 25%。
- 第二次截断 `minimal_action_keep_cap`：进一步缩小（0.5），并切换为“只输出一个最小完整调用/先建骨架再分段”的实质不同动作。
- 第二次之后仍截断：`truncation_wrap_up`，回执列出已尝试策略、产物与缺项，不再原样重试。
- `allowValidatedTruncatedCalls`（默认 false）只会在截断响应中的所有调用都通过 `validate` 时放行；残缺调用仍禁止执行。
- 供应商声明 `capabilities.reasoningBudget=true` 时，恢复请求下发 `reasoningBudget`；否则不下发，只缩小请求。

### 预算

- `availableActionMs = remaining − max(deliveryReserveMs, remaining × deliveryReserveRatio)`；与既有收尾窗口取较大值，不重复扣减。
- `recoveryBudgetMs = min(available × truncationRecoveryBudgetRatio, modelTimeoutMs)`；超时按统一截止时间收尾。
- `noteSpend` 累计模型/工具/摘要调用耗时；模型无 usage 时 `usageUnknown` 递增，不视为免费。
- 可见输出截断先缩小请求、保留输出空间；输入超窗仍走上下文管理 v1 的压缩路径。

### 拆解与失败切换

- 子目标字段：用户要求、输入依据（evidence seq）、下一步、可观察完成条件、产物版本；与父目标一起写入 `execution.decision` 的可选字段。
- 多产物任务在 turn 开始时创建一层子目标；单产物首次截断时展开“准备→最小生成→合并→重验”四个阶段（第二层）。
- 失败类：推理截断、正文/参数超长、工具参数截断、记录缺失、参数校验失败、网络瞬断、写入结果未知、验收未通过、工具失败、未知。
- 每个阻塞键最多两次改变方法；第三次同类失败以 `methods_exhausted` 收尾，回执列出已尝试方法与替代动作。
- 改名、换路径、套娃子目标不会改变阻塞键；新证据调用 `resetAll`，新检查通过由清单同步解除。
- 截断响应内的写操作默认不执行；只读调用放行需单独开启 `allowValidatedTruncatedCalls`。

### 新增/扩展事件字段

- `request.record`：`outputCap, reasoningCap, truncationStage, usableCalls, callNames, validatedCalls, reservedMs`。
- `execution.decision`：`strategy, previousStrategy, methodChanges, subgoalId, parentId, reservedMs, actualMs, usageUnknown, truncationStage`。
- 旧日志缺少这些字段时按旧语义重放。

## 9. v2 八组验收测试

测试文件：`tests/execution.test.ts`（37 项，其中 v1 25 项、v2 12 项覆盖 8 组场景 + 80 窗口）。

| 场景 | 测试 | 观察到的行为 |
| --- | --- | --- |
| 普通问答/一次性短操作 | `v2 plain Q&A gets no plan...` | 不建清单、不建计划，所有决策 `subgoalId=null`。 |
| 194 回放：剩余 468s | `v2 194 replay...` | 第一次缩请求保上限，第二次切换最小动作；剩余预算下恢复上限 ≤25%；不在两次截断后原样退出。 |
| 纯推理截断，有/无独立额度 | `v2 reasoning budget is sent only...` | 支持时下发 32000/16000；不支持时不下发；两种情况都不机械减半输出上限。 |
| 工具参数截断/提交后掉线 | `v2 truncation records stage...`、v1 `case 7b/9` | 记录阶段/可用调用/校验结果；截断调用 0 次执行；未知写入不重放。 |
| 已验证两章、第三章失败 | `v2 only the failed chapter...` | 修复提示只列第三章；修复后全部必要项重新通过并交付。 |
| 改名/套娃/重启 | `v2 names and nesting do not reset...` | 阻塞键与路径/子目标无关；第三次同类失败才 `methods_exhausted`；新证据重置计数。 |
| 收尾不足/取消/迟到 | `v2 a write requested in the wrap-up window...`、`v2 80 window...`、v1 `case 8` | stop_writes 内写入 0 次执行，回执明确 partial/failed；取消终态唯一，迟到响应不触发工具。 |
| 三种方法均失败 | `v2 three failed methods exit...` | 3 次执行后有限退出，回执列出已尝试方法与替代动作。 |

## 10. A/B/C 对照

- **A**：#35 v1 全开（已有 159/161/194/151/80 off/on 结果）。
- **B**：仅阶段 1 截断恢复（`config/execution-b.json`；拆解关闭、无交付预留、失败切换关闭）。
- **C**：完整 v2（`config/execution.json`；阶段 1+2+3）。
- 固定模型、任务、工具、权限、提示、外部 900 秒；官方 evaluator 事后评分；顺序 194 → 151 → 80 → 159 → 161。

内部对比记录（未随开源仓库发布）按 mode `b`/`c`/`c2` 保存。C 行除 80 外使用 870s 总预算；80 的 C2 使用修复后的 900s 总预算。配置现已统一为 900s，但 194/151/159/161 的 C 结果未用 900s 重跑。

| 任务 | A off | A on（v1） | B（仅截断修复） | C（完整 v2） | C2（900s 窗口） |
| --- | --- | --- | --- | --- | --- |
| 194 | 900s 超时，通过 | 402s 截断失败，0/1 | 482s 交付并通过，9 步 | 802s 交付并通过，18 步 | — |
| 151 | 900s 超时，0/1 | 847s stop_writes，0/1 | 861s deadline_exit，partial，PDF 缺失 | 870s model_timeout，0/1 | — |
| 80 | 900s 超时，3/3 | 851s stop_writes，partial 1.45/3 | 850s stop_writes，partial 0.53 | 827s stop_writes，partial 0.53 | 855s stop_writes，partial 0.53，82 步 |
| 159 | 通过，104s | 通过，105s | 通过，85s，3 步 | 通过，93s，4 步 | — |
| 161 | 通过，153s，22 步 | 通过，83s，15 步 | 通过，110s，17 步 | 通过，218s，24 步 | — |

**194 结论（已修复）**：B 证明截断修复本身有效——保留 32768 输出上限、缩小输入、给恢复 125s，一次恢复（111s）后产出并通过；C 也通过，但拆解把首次截断后的动作引向“准备骨架”，步数从 9 增到 18、输出 token 从 44.6k 增到 90.8k。当前单产物拆解对 194 偏重，需在真实对照后决定是否默认开启。

**151 结论（未解决）**：A off/on、B、C 四种模式都未产出 PDF。B 在 861s 以 deadline_exit 收尾并保留脚本；C 在 870s 因一次模型调用耗尽预算（model_timeout）失败。该题瓶颈是 PDF 生成/字体/脚本探索与超长推理，截断修复和预算分离没有改善；不应据此扩大 v2 默认启用范围。

**80 结论（未解决）**：A off 的 report 写入发生在启动后 **864.7s 与 889.7s**（两个 Markdown），随后 900s 被外部杀死但 3/3 通过。C2 把 stop_writes 对齐到 855.3s，仍比第一次 report 写入早约 9.4s；C2 最后 10 个工具全部在改 `feedforge/index.html`，**从未开始写两个 report**，也没有干预/失败切换。因此 80 的失败不是窗口修复没生效，而是：(a) 控制器在 95% 预算处禁止新写，早于该模型实际写 report 的时间；(b) C2 的模型把剩余时间继续用于 UI 改造，未按子目标写报告。要同时保住 80 和退出回执，需要把 stop_writes 推迟到约 890s（仅留 <10s 退出）或在运行中主动提示子目标顺序；两者都超出当前设计的安全收尾假设。

**窗口修复**：C 的总预算改为 900s（`config/execution.json`），phase 比例不变，因此 stop_writes≈855s、exit≈885s、预留 15s；`config/execution-c2.json` 是 80 固定窗口运行配置。新增测试 `v2 80 window...`：854s 的写入允许执行，855s 起 `deadline_stop_writes` 拦截。C2 结果证明窗口按预期生效，但不是 80 的充分条件。

**159/161 结论（回归通过）**：159 的 B/C/A-on 全部通过，B 最省（3 步/85s/4.7k+14.5k token），C 与 A-on 接近；161 也全部通过，但 B（17 步/110s/19k+19.2k）和 C（24 步/218s/30.2k+39.3k）明显慢于 A-on（15 步/83s/11.7k+15k）。单轮样本不能判定这是 v2 开销还是采样波动；没有出现通过率回退，但 161 的成本需要多轮复核。

**A/B/C 汇总**：A-off 交付 2/5、官方通过 4/5、外部超时 3/5；A-on 交付 2/5、通过 2/5、超时 0/5；B 与 C 均交付 3/5、通过 3/5、超时 0/5（新增 194，未解决 151/80）。重复写入：A-off 在 194 有 1 次，A-on/B/C/C2 均为 0。C2 是 80 的单题固定窗口验证（0/1）。

## 11. v2 未验证项与限制

- 单次差异不作因果结论；本轮每个任务只做一轮 B/C 配对，未做多次复核。
- 独立推理额度只在 fake provider 上验证；真实兼容端点未声明支持，因此真实运行不会下发该参数。
- 动态拆解是内部子目标元数据，不发起规划请求；当前子目标提示只进入修复/截断恢复提示，未在每个正常步骤注入，因此对 80 这类多产物任务的作用仍需进一步验证。
- 失败切换的阈值（2 次）与恢复 25% 比例是实验起点，未做参数扫描。
- 进程重启后的失败计数通过事件恢复；跨 turn 的父/子目标语义只保留在事件中，不自动续跑。
- 80 未解决：A-off 在启动后 864.7s/889.7s 才写两个报告，而控制器在 95% 预算（855s）停止新写；C2 最后 10 个工具仍在改 index.html，未开始写报告。把 stop_writes 推到 ~890s 只留 <10s 退出，是否接受这一风险需要产品决策。
- 151 未解决：四种模式均未产出 PDF；瓶颈在 PDF/字体/脚本探索，v2 的截断与预算机制没有改善。
- C 的 900s 配置只对 80-C2 实际运行；194/151/159/161 的 C 结果是 870s 预算，未在 900s 下复跑。
- 161 的 B/C 成本高于 A-on（尤其 C：218s/24 步/30.2k+39.3k）；单轮样本不足以判定是 v2 开销还是采样波动。
