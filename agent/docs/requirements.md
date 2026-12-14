# LuLuClaw Agent 内核需求

版本：需求草案 v1；日期：2026-12-10。本文定义后续实现的契约，**当前交付仅为文档，没有可运行内核**。文中的目录、接口、命令和测试均为待实现产物；接口声明不代表已有实现。已确定的前提不再作为开放问题。

## 1. 目标与非目标

目标是提供可直接导入的 TypeScript Agent 内核：接收输入，驱动 turn / step 循环，调用模型与工具，处理插话、权限和取消，并通过追加式 JSONL 重建会话。先以确定性的 fake provider 验证所有核心契约，再通过 Provider 接口接入现成 SDK，优先 Vercel AI SDK。

运行基线是 Node 24 原生执行 TS、ESM、显式 `.ts` 导入；仅使用可擦除的 TS 类型语法。骨架与 fake 阶段零第三方运行依赖，使用 Node 内置文件、路径、取消与测试能力。真实 SDK 的依赖仅在后续适配阶段引入；本文不锁定尚未核验的 SDK 版本或具体 API。

不做：前端、后端服务、HTTP/RPC 层、桌面壳、多会话调度、多进程并发写入、子 Agent、插件发现或容器、Cordis、数据库、关系表、沙箱、Shell 工具、文件写工具、MCP（P0 LocalMCP 客户端连接例外见 §1）、账户认证系统、长期记忆、上下文压缩、分支合并、自动重试、自研模型流协议。运行时一个进程独占一个会话文件，由一个驱动循环执行；禁止为会话再建互斥锁。串行日志写入属于提交顺序控制，不是锁住模型调用的会话锁。

**2026-12-11 用户新增范围例外**：提供一个仅绑定 `127.0.0.1` 的本地单会话可视化壳（`ui/server.ts` + `ui/index.html`），并扩展内置工具集（`ls`/`glob`/`grep`/`write`/`edit`/`multiedit`/`apply_patch`/`bash`/`webfetch`）；UI 通过 `askPermission` 钩子提供危险工具的一次性审批。UI 只通过内核现有公开 API（`createAgent`、`Session.startNew/resume`、`replay`、`enqueue`、`run`、`cancelTurn/cancelStep`、`subscribe`）驱动，新增工具仍走现有 `Tool`、registry、快照、权限与事件契约；不改变本文章节 4–9 的内核语义、事件格式、单驱动模型或工具/权限判定规则；无认证、不暴露公网、不做多会话调度、零新增依赖（Node 内置 `node:http`/SSE、`node:fs`、`node:child_process`、`node:dns`）。这是对“不做前端、后端服务、HTTP/RPC 层”的唯一例外，CLI 仍不启动服务。

**2026-12-12 P0 LocalMCP 例外**：新增 `src/mcp/client.ts` 与 `src/mcp/tools.ts`，由 UI 连接用户提供的 LocalMCP Connector URL（Streamable HTTP JSON-RPC），把远端工具适配为 `mcp_*`，仍走现有 registry、快照、权限与事件契约；不新增模型循环、数据库、账户系统或多会话调度。连接状态只在 UI 服务内存中保存，URL/secret 不写日志、不进错误信息、不持久化。详见 [mcp.md](mcp.md)。

工作区路径限制是工具行为边界，不是抵抗恶意本地进程同时替换文件的操作系统沙箱。用户须避免多个进程同时打开同一日志进行写入；跨进程锁不属于本期。

## 2. 模块清单与职责

目标布局如下；M1–M4 已实现，2026-12-11 新增 `ui/` 本地可视化壳（范围例外见 §1）。

```text
src/
  agent.ts              queue.ts             cancellation.ts
  event-log.ts          session.ts           types.ts
  permissions.ts        hooks.ts             cli.ts
  providers/provider.ts providers/fake.ts
  providers/anthropic.ts providers/provider-env.ts
  mcp/client.ts         mcp/tools.ts
  tools/registry.ts
  tools/echo.ts         tools/echo.txt
  tools/read_file.ts    tools/read_file.txt
  tools/paths.ts        tools/builtins.ts
  tools/ls/glob/grep/write/edit/multiedit/apply_patch/bash/webfetch.ts(+.txt)
ui/
  server.ts             index.html
config/permissions.json
config/permissions-allow.json
examples/hello.txt
tests/agent.test.ts
tests/anthropic.test.ts
tests/ui.test.ts
tests/tools.test.ts
README.md
docs/requirements.md
docs/m4-integration.md
docs/ui.md
docs/tools.md
docs/mcp.md
```

| 模块 | 输入 | 输出 | 职责与边界 |
| --- | --- | --- | --- |
| `agent` | Session、Provider、Registry、规则、Hooks、运行参数、控制命令 | TurnResult、已提交事件、运行状态 | 唯一 turn / step 驱动；组织权限与工具；不直接写文件或实现模型协议 |
| `queue` | 不可变队列状态、追加/移除/消费操作 | 新队列与变更描述 | 纯函数，维护 FIFO 与唯一输入 ID；不调用模型、不自行落盘 |
| `cancellation` | 当前活动、取消范围与原因 | 独立 turn / step 信号、取消结果 | 传播取消与清理监听器；不清空队列、不管理会话历史 |
| `event-log` | 路径、可序列化事件；读取请求 | 顺序追加确认、事件前缀、损坏诊断 | 处理 JSONL、串行 I/O、同步落盘和尾部修复；不推断模型行为 |
| `session` | 日志事件、待提交命令、恢复请求 | SessionState、提交后的事件 | 校验状态迁移、分配序号、归约历史/队列、恢复未完成活动；不执行工具 |
| `types` | 无运行期输入 | 公共 TS 类型与事件联合类型 | 消息、队列、取消、错误、结果的单一契约；不依赖 SDK 类型 |
| `tools/registry` | 初始化完成的 Tool、显式注册/注销、步边界选择 | 注册表版本、不可变 ToolSnapshot | 缓存定义与提示词；每步生成快照；不扫描目录、不动态安装工具 |
| `tools/*` | 已校验参数、ToolContext | 字符串输出或结构化工具错误 | `echo` / `read_file` 的具体行为；不绕过权限、不自行写会话日志 |
| `permissions` | 工具名、dangerous、规则；ask 的上下文 | allow / deny / ask 及来源 | 首个匹配、默认策略、询问结果；无全局批准缓存、无容器 |
| `hooks` | 工具描述快照或单次权限请求 | 工具名称子集或 allow / deny | 仅两类窄钩子；不允许替换驱动、改历史或绕过权限 |
| `providers` | ModelRequest（历史、工具描述、信号） | 一次 ModelResponse | 一步只发起一次模型生成；返回文本及调用意图；不执行工具、不自行循环 |
| `cli` | 参数、stdin JSONL 控制命令、信号 | stdout 结果/事件、stderr 诊断、退出码 | 组装上述模块；直接调用内核；不启动服务、不承担领域逻辑 |
| `ui` | 本地 HTTP 请求、SSE 连接、内核公开 API | 单文件 HTML、已提交事件 SSE、状态 JSON | 仅绑定 127.0.0.1 的单会话可视化壳；只调用公开 API；不直接改内核状态、不执行工具、不暴露凭据、不做认证/多会话 |

依赖方向：`cli → agent → session/event-log、queue、cancellation、permissions、hooks、providers、tools/registry`；`ui → agent`（以及 Session、replay、EventLog 的公开入口），UI 不修改内核内部状态；各模块可依赖 `types`。工具实现仅依赖公共契约和 Node 内置模块；Provider 仅看到工具描述，不获得执行函数。

## 3. 借鉴来源对照

### 3.1 路径约定与证据范围

下表中的 `证据A/`、`证据B/` 是私有参考实现源码位置的匿名前缀，`文件:起行–止行` 是本次只读源码副本的行号，均于 2026-12-10 核对；不是对远程最新版的描述。

- 证据 A：私有参考实现 A（未随仓库发布）的只读源码副本。
- 证据 B：私有参考实现 B（未随仓库发布）的只读源码副本。
- 结构输入：未随仓库发布的私有实现草案，仅用于模块划分参考，不作为源码行为证据。

“本项目裁剪/新增”是本文要求，不能反向归因给参考项目。特别是双层取消、首个匹配、硬上限失败和原子消费事件均须按本文实现。

### 3.2 每个模块的取舍

| 模块 | 来源、已核验事实及源码定位 | 本项目采用与裁剪 |
| --- | --- | --- |
| agent | 参考实现 A：turn / step 开始结束及 next-step 续跑，`证据A/agent-loop/src/agent.ts:314–384`；参考实现 B：200 步保护，`证据B/session/prompt.ts:516–524` | 采用双层循环和 200 数值；超限显式 failed，不能照搬 参考实现 B 的 `break` |
| queue | 参考实现 A：初始双队列和事件归约，`证据A/agent-loop/src/inbox.ts:93–120`；先取 next-step 全部、再取 next-turn 一条，`:194–206`；变更写事件，`:299–309` | 采用双队列和事件事实；本项目将 turn 输入消费与 turn 开始合并为一个事件，历史中 turn 输入先于该 turn 首步插话 |
| cancellation | 参考实现 A：取消原因提取，`证据A/agent-loop/src/agent.ts:85–108`；取消默认可清队列，`:189–198`；向模型与工具传信号，`:461–480`、`:568–575` | 采用结构化原因与信号传播；独立 step 控制器、取消保留队列是本项目新增，不声称参考已实现 |
| event-log | 参考实现 A JSONL：一事件一行，`证据A/session-persistence-jsonl/src/format.ts:309–325`；扫描与安全字节位置，`:382–477`；同句柄串行写入说明及 append，`证据A/session-persistence-jsonl/src/storage.ts:81–84`、`:187–200` | 采用顺序 JSONL、字节前缀恢复；不用格式迁移目录、压缩、后台工作线程或存储租约 |
| session | 参考实现 A：队列投影归约，`证据A/agent-loop/src/inbox.ts:93–120`；恢复阶段回填 interrupted claim，`证据A/agent-loop/src/index.ts:615–625` | 采用事实归约和恢复阶段；用原子消费事件消除 claim 间隙，已消费输入不自动回队重跑 |
| types | 参考实现 A：Agent、取消、队列、Session 等类型作为模块边界导入，`证据A/agent-loop/src/agent.ts:7–38`；参考实现 B：工具 Context / Info，`证据B/tool/tool.ts:16–43` | 将必要契约集中于 types，避免引入品牌类型包、Zod 和 SDK 类型 |
| tools/registry | 参考实现 B：显式 register 和工具集合，`证据B/tool/registry.ts:93–132`；参考实现 A：preStep 捕获 ToolStep，`证据A/agent-loop/src/agent.ts:286–311`，执行使用该快照，`:570–575` | 采用显式注册＋步快照；定义只初始化一次，更新只影响未来 step |
| tools/* | 参考实现 B：Tool 定义、参数校验、执行包装，`证据B/tool/tool.ts:28–43`、`:49–70`；read 与同目录提示词，`证据B/tool/read.ts:9`、`:22–51` | 采用实现/说明同目录和执行前校验；echo 为本项目最小示例，read_file 不复制媒体、目录和外部目录能力 |
| permissions | 参考实现 B 旧版：ask 请求、插件决策和挂起结果，`证据B/permission/index.ts:100–152`；新版：三态规则，`证据B/permission/next.ts:29–45`，使用 `findLast`，`:284–290` | 采用三态和调用级询问；本项目明确从前往后首个匹配，不能沿用 `findLast` |
| hooks | 参考实现 A：pre-step waterfall，`证据A/agent-loop/src/agent.ts:298–311`；参考实现 B：tool.definition，`证据B/tool/registry.ts:166–179`；permission.ask，`证据B/permission/index.ts:133–142` | 只保留工具子集选择与权限询问两个函数，不复制事件插件体系 |
| providers | 参考实现 B：从 `ai` 导入 SDK，`证据B/session/llm.ts:5–14`；输入含工具和 abort，`:68–85`；调用 streamText、传 abortSignal，`:268–303` | 采用现成 SDK 与适配层；内核只收完整的单步响应，fake 为本项目新增 |
| cli | 参考实现 B：run 命令及消息参数，`证据B/cli/cmd/run.ts:221–230`；格式选项，`:263–267` | 仅借鉴薄命令入口和 JSON 输出思路；直接调用模块，replay 为本项目命令，不使用其 yargs / SDK 客户端 / Server（依赖见该文件 `:1–11`） |

### 3.3 明确不借鉴的做法

| 不采用 | 已核验证据 | 原因与替代 |
| --- | --- | --- |
| 会话互斥锁/会话级等待门闩 | 参考实现 B 通过 start/resume 和 callbacks 限制同会话并发，`证据B/session/prompt.ts:277–292`、`:333–342`；源码称 loop lock scope，`:439–440`。这里不是声称其使用 Mutex 类 | 单驱动已建立所有权；重入 run 直接报错，输入可随时排队，不串行锁住整次模型调用 |
| 关系表存会话 | `证据B/session/session.sql.ts:1–11`、`:42–61` 定义 Session/Message/Part 表和外键；`证据B/session/index.ts:332` 写 SessionTable | JSONL 是唯一持久状态，不维护第二套真相 |
| Cordis 插件容器 | `证据A/agent-loop/src/index.ts:9`、`:283–289` 使用 Service 和 inject | 模块直接导出、构造时传依赖，减少生命周期与注入层 |
| 自写模型流协议 | 本次重点源码仅证明参考实现 B 入口使用 SDK：`证据B/session/llm.ts:5–14`、`:268–303`；参考实现 A 有请求/流处理中间层：`证据A/agent-loop/src/agent.ts:461–480`，不足以据此断言其底层协议实现 | 该项是范围排除，不虚构对参考的判断；本项目把传输、流解析交给 SDK |
| 每轮重解析工具 | 参考实现 B 在循环内 resolveTools：`证据B/session/prompt.ts:978–987`；registry.tools 对选中工具调用 init、definition 钩子：`证据B/tool/registry.ts:139–179` | 初始化时读提示词/校验定义；每步只复制与选择已注册定义，模型声明与执行共用同一快照 |

补充差异：参考实现 A 扫描器的 recoverable 模式可在坏行之后继续扫描并按后续 turn/end 判断，见 `证据A/session-persistence-jsonl/src/format.ts:479–522`；本项目采用第 5 节更严格的“仅无换行尾片段可自动修复”，不复制这套复杂恢复判定。

## 4. 核心语义契约

### 4.1 术语与驱动入口

- Session：一个 JSONL 文件及其纯归约状态。
- Turn：恰好消费一条 next-turn 输入所启动的工作单元，turn 编号从 1 连续递增。
- Step：一次模型请求及该响应的整批工具处理；step 编号在每个 turn 内从 1 开始，已取消步也计数。
- Commit：事件完整写入且同步落盘成功后，才能发布新状态和输出；历史不是尚未提交的内存消息。
- 工具调用意图、工具实际开始、工具结束是三个不同事实。

```ts
type QueueTarget = 'next-turn' | 'next-step';
interface QueuedInput { readonly id: string; readonly text: string }
type CancelCause = {
  readonly kind: 'user' | 'shutdown' | 'superseded';
  readonly message: string;
};
interface Failure { readonly code: string; readonly message: string }
interface TurnResult {
  readonly turn: number;
  readonly status: 'completed' | 'canceled' | 'failed' | 'interrupted';
  readonly finalText?: string;
  readonly error?: Failure;
  readonly cause?: CancelCause;
}
interface Agent {
  enqueue(text: string, target?: QueueTarget): Promise<string>;
  remove(target: QueueTarget, ids: readonly string[]): Promise<readonly QueuedInput[]>;
  run(): Promise<readonly TurnResult[]>;
  cancelTurn(cause: CancelCause): Promise<boolean>;
  cancelStep(cause: CancelCause): Promise<boolean>;
}
```

`enqueue` 默认 next-turn；返回已持久化的输入 ID，但不自动启动 run。`run` 在正常情况下持续消费 next-turn 直到为空，然后返回本次驱动产生的结果；只有 next-step 时不凭空创建 turn。运行中的 enqueue 可供后续边界消费。重复调用 run 立即以 `AGENT_BUSY` 拒绝，不建立第二个循环。turn 失败或取消后，本次 run 停止并返回相应结果，剩余队列保留；调用方显式再次 run 才继续。日志 I/O 故障使 run 拒绝并封闭会话写入，不能伪造一个已落盘的失败结果。

### 4.2 双队列与步边界

1. next-turn 按 FIFO 追加；`turn.started` 原子移除队首一条并将其加入 user 历史。不存在已出队但没有事件记录的中间态。
2. 每步边界先检查 turn 取消和步数上限，再在串行状态命令中读取当时全部 next-step 输入、捕获注册表版本、执行同步工具选择钩子、冻结工具快照，最终用一个 `step.started` 事件原子消费这批输入并加入 user 历史。该事件同时记录所选工具描述与版本。
3. “本步开始”的线性化点是上述状态命令在提交序列中的位置；命令之间不能插入其他状态命令。写盘等待期间到达的 enqueue 排在其后，属于后续 step；Provider 只能在 step.started 提交成功后调用。同步钩子失败则整条 step 开始命令不提交，next-step 保留，turn 失败。
4. 同一 turn 的初始 user 输入排在其第一步 next-step 输入之前；next-step 内仍为 FIFO。此排序是本文约定，见第 3 节与参考的差异。
5. 工具调用完成后必有下一步来处理结果；无工具调用的响应是终答候选。若此时有已提交的 next-step，则继续下一步；否则提交 turn.completed。完成判断与 turn 结束提交也必须在同一个串行状态命令中，防止“已看到插话仍提前结束”。
6. 在 turn 结束之后提交的 next-step 继续留队，等下一条 next-turn 启动 turn 后消费；不提升目标、不丢弃、不隐式取消旧步。待处理队列可通过 replay 查看。

队列公开操作只含追加和按 ID 移除；不支持任意 splice、移动或替换。ID 全会话唯一且不可复用，文本必须为非空字符串（仅空白也拒绝），保留原始文本。remove 只移除指定队列中仍待处理的 ID，返回移除对象，按原队列顺序；已消费/不存在的 ID 忽略。一次操作中重复 ID 先去重；无变化不写事件。追加写 `queue.enqueued`，显式移除写 `queue.removed`，消费写在 turn.started / step.started 中；这四种事件完整覆盖队列变化。

### 4.3 取消与异常

turn 和 step 各有独立 AbortController。每个新 step 创建新控制器，将当前 turn 的取消转发到它；模型、权限询问和工具只拿当前 step 信号。turn 已取消时禁止创建下一步；监听器随 step 结束移除。

| 原因 | 含义 | 合法范围与传播 |
| --- | --- | --- |
| user | 用户显式中断 | turn 或 step；turn 向当前 step 传播相同原因 |
| shutdown | 宿主关闭/CLI SIGINT | 只接受 cancelTurn；step 范围报参数错误；停止本次 run |
| superseded | 宿主明确宣布当前工作被新要求替代 | turn 或 step；只是原因标签，不自动清队列或插入替代输入 |

取消方法在入口捕获活动编号，立即触发相应信号，并排入 `cancel.requested` 事件；返回 true 代表命中活动且请求已提交，false 代表目标不存在或已经取消，此时不写事件。不得把等待写盘期间结束的 step 的取消套到下一步。首次原因生效，重复取消不覆盖；若先 step 取消再 turn 取消，step 保留首次原因，turn 记录自己的原因。turn 传播不另写一条用户 step 取消请求。

取消不能撤销已发生的外部副作用。已提交结果保留；模型响应在取消后才返回则不提交；工具取消后才返回正常结果也不能标为成功。已开始工具须配合信号退出，驱动等其全部 settle 后才结束 step / 开始下一步，不能靠 Promise.race 遗弃仍活动的工具。无法保证任意不合作工具立刻终止；本期内置工具和测试工具必须合作取消。

单步取消：为尚无结果的调用补 `canceled` 结果，提交 step.ended(canceled)，turn 信号保持未取消；即使没有插话也允许下一步继续，由历史中的取消结果/步状态提供上下文。若取消发生在模型返回前，没有工具意图就不虚构工具调用。新 step 使用新信号，仍消耗步数。turn 取消：结束当前步并提交 turn.ended(canceled)，保留所有未消费队列，停止 run。

Provider 错误、钩子错误、响应格式错误、未知工具、重复 callId、工具调用数量超限属于 turn 失败；参数错误、权限拒绝、文件不存在及工具业务执行错误作为该调用的失败结果供模型下一步处理。错误均有稳定 code；不得把普通错误伪装成取消。持久化错误优先停止执行，任何未可靠记录的结果留待下次恢复识别。

### 4.4 安全上限

- 每 turn 硬上限为 **200 个已开始 step**，不可配置为更高值。第 200 步自然完成可成功；若仍须续步，则在第 201 步开始前提交 turn.ended(failed, `STEP_LIMIT_EXCEEDED`)，不发第 201 次模型请求，不消费下一批 next-step。
- `maxParallelToolCalls` 是正安全整数，并同时作为单步调用总数和并发数上限。**默认不限制**（`Number.MAX_SAFE_INTEGER`），对齐参考实现 B：其源码没有数值上限，只在提示词里鼓励并行（`证据B/session/prompt/anthropic.txt:57–58`），`parallel_tool_calls` 仅是 OpenAI responses  provider 的布尔选项（`证据B/provider/sdk/copilot/responses/openai-responses-language-model.ts:284`）。可显式传小值。每步只处理模型返回的一批，数量先整体检查；超过上限即 `TOOL_CALL_LIMIT_EXCEEDED`，本批一个工具也不执行，不能截断或分批绕过。
- 整批先做结构、工具名、唯一 callId 和数量检查，再记录调用意图。结构/数量不合法时记录错误及实际数量，不将无效调用加入可执行历史。
- 合法批次中的参数/权限失败只影响相应调用。允许的工具最多同时运行上述上限数量，结果事件按实际完成提交；给模型组装 tool 消息时按原调用顺序排列。

## 5. 事件日志与持久化

### 5.1 格式与事件清单

UTF-8 JSONL，每条记录必须以 LF 结束。第一条为 `session.created`，之后所有记录使用相同信封；每条记录只放 JSON 数据，不放 Error、函数、AbortSignal、SDK 对象或密钥。下表字段均为必需，除非标记 `?`。事件名是本项目格式，不要求与参考相同。

```ts
interface EventEnvelope<T extends string, D> {
  readonly version: 1;
  readonly sessionId: string;
  readonly seq: number;
  readonly at: string; // UTC ISO 时间，仅展示；排序只用 seq
  readonly type: T;
  readonly data: D;
}
```

seq 从 1 开始连续递增；sessionId 创建一次。输入 ID、消息 ID 为会话内唯一字符串；callId 在整个会话内唯一，Provider 适配器负责转换为内核 ID。恢复后编号不能重用。所有事件先校验结构和引用，再追加；未知版本/事件类型、缺失字段、重复编号或非法引用拒绝读取，不能静默跳过。

| type | data 字段 | 状态作用 |
| --- | --- | --- |
| `session.created` | `workspace`（规范绝对路径）、`owner?`（UI 登录用户名；历史日志缺失时仅 admin 可见）、`providerId`、`limits:{maxSteps:200,maxParallelToolCalls,readFileMaxBytes}`、`permissionRules` | 建立状态；必须 seq=1，后续不可重复 |
| `queue.enqueued` | `target`、`input:{id,text}` | 追加唯一待处理输入，亦是输入接收事实 |
| `queue.removed` | `target`、`inputIds`、`reason:'caller'` | 显式删除这些待处理 ID，禁止引用不在队列的 ID |
| `turn.started` | `turn`、`inputId` | 要求无活动 turn、ID 为 next-turn 队首；原子消费并加入 user 历史 |
| `step.started` | `turn`、`step`、`inputIds`、`registryVersion`、`tools:ToolDescriptor[]` | 消费当时完整 next-step 队列；追加 user 历史；建立活动步与描述快照 |
| `model.responded` | `turn`、`step`、`messageId`、`text`、`calls:ToolCall[]` | 每步至多一条；记录合法响应和调用意图，追加 assistant 消息 |
| `permission.checked` | `turn`、`step`、`callId`、`decision`、`ruleIndex:number\|null`、`source:'rule'\|'default'` | 记录规则检查；下标从 0 开始 |
| `permission.resolved` | `turn`、`step`、`callId`、`decision:'allow'\|'deny'`、`reason` | 仅用于 ask 最终决策；reason 为 `hook_allow/hook_deny/no_hook/hook_error/canceled/recovery` 之一 |
| `tool.started` | `turn`、`step`、`callId`、`toolName` | 权限最终 allow 后、execute 前提交；标记“可能执行过” |
| `tool.finished` | `turn`、`step`、`callId`、`status`、`output?`、`error?`、`cause?`、`origin:'runtime'\|'recovery'` | status 为 `ok/error/denied/canceled/unknown/not_started`；追加一个且仅一个调用结果 |
| `cancel.requested` | `scope:'turn'\|'step'`、`turn`、`step?`、`cause` | 记录显式取消范围，step 范围必须有 step |
| `step.ended` | `turn`、`step`、`status:'completed'\|'canceled'\|'failed'\|'interrupted'`、`error?`、`cause?` | 关闭活动步；所有已声明调用必须已有终态 |
| `turn.ended` | `turn`、`status:'completed'\|'canceled'\|'failed'\|'interrupted'`、`finalMessageId?`、`error?`、`cause?` | 关闭 turn；completed 必须指向当前 turn 最后一步无 calls 的响应 |
| `session.recovered` | `interruptedTurn:number\|null`、`lastValidSeqBeforeRecovery`、`truncatedBytes` | 记录本次恢复事实；既无尾部修复也无未完成活动时不追加 |

`tool.finished(ok)` 必有 output，其余必有 error；canceled 可附 cause。unknown 表示已开始但真实效果未知，not_started 表示意图存在但没有开始记录。denied 不得存在 tool.started；ok 必须存在 tool.started。恢复产生的 unknown 不能描述为失败或已回滚。step/turn 的 failed 必有 error，canceled 必有 cause，interrupted 用 `PROCESS_INTERRUPTED` 错误，无需伪造用户取消原因。恢复期间待关闭活动允许补齐中间事件后再结束。

### 5.2 提交与读取

Session 以短状态命令串行校验、分配 seq、调用 EventLog、归约和发布；串行区不能等待模型、工具或异步权限询问。EventLog 内所有 append/read/close 同一顺序链，防止交错字节和读半条记录。提交前深复制事件数据，完整写入处理短写，文件同步成功后才 resolve；失败不更新内存投影并拒绝后续写入。新文件使用独占创建，已存在时必须显式 resume，不能覆盖。

内核只发布已提交事件；监听器只做观察，抛错不能回滚事实或直接修改 Session。业务控制仍通过 Agent API 排入状态命令。权限 allow 及 tool.started 必须提交后才执行工具；外部副作用与 JSONL 不构成事务，因此无法提供 exactly-once 保证。

```ts
interface LogReadResult {
  readonly events: readonly AgentEvent[];
  readonly committedBytes: number;
  readonly truncatedBytes: number;
}
interface EventLog {
  append(event: AgentEvent): Promise<void>;
  read(): Promise<LogReadResult>;
  close(): Promise<void>;
}
declare function replay(events: readonly AgentEvent[]): SessionState;
interface Session {
  readonly state: Readonly<SessionState>;
  commit(event: AgentEventDraft): Promise<AgentEvent>;
  recover(): Promise<void>;
}
```

`AgentEvent` 是上表信封的可判别联合；`AgentEventDraft` 只有 type/data，信封由 Session 生成。SessionState 至少含 sessionId、workspace、limits、permissionRules、lastSeq、两个队列、按事件归约的 messages、turn/step 状态、调用与权限状态、恢复诊断。公共 state 不能暴露可变数组、Map 或内部对象。实现可选择函数或类导出，行为必须符合契约。

### 5.3 尾部损坏与重放规则

1. 读取原始字节，仅把完整 LF 行送入 UTF-8/JSON 解码；最后没有 LF 的片段视为未提交尾部，即使它恰好是合法 JSON。返回最后有效行末字节位置和尾部字节数。
2. 完整行的无效 UTF-8、坏 JSON、空行、结构错误、序号断裂、非法状态迁移都报 `LOG_CORRUPT`；头部损坏也直接失败。未知格式报 `LOG_VERSION_UNSUPPORTED`。不把中部坏行之后的内容当作可丢弃尾部，也不修复一个带 LF 的坏行。
3. replay 是只读纯归约，不加载 Provider/工具、不询问权限、不写文件；有效前缀可产生 active turn/step 状态，需在输出中明确标为未恢复。相同事件序列必得到相同状态，与时钟和机器无关。
4. 写入恢复只截断上述未提交尾部，在新追加之前完成截断并同步；保留所有有效前缀。replay 只报告截断建议，不执行。
5. user 历史只由 turn.started / step.started 产生，不能在 queue.enqueued 时提前进入模型上下文；输入消费和入历史同一事件，因此重放不会丢输入或重复消费。model.responded 与 tool.finished 归约消息，状态结束事件不删除已提交消息。
6. 模型上下文按已消费 user、assistant、tool 的逻辑顺序组装。并行工具结果按声明顺序投影；若已有取消/恢复结果，作为明确错误工具结果传给 Provider。无工具的取消步由适配器从步状态添加简短系统上下文说明，不虚构 assistant 文本。

### 5.4 恢复未完成活动

resume 先扫描、截断可修复尾部并归约；运行驱动前必须串行完成恢复：对尚未解决的 ask 写 deny/recovery；对已声明但无终态的工具，有 tool.started 则写 unknown，无开始记录则写 not_started；关闭活动 step 为 interrupted，再关闭活动 turn 为 interrupted，最后追加 session.recovered。仅有 turn 没有 step 时直接关闭 turn。

恢复只补缺失事件，重复执行必须幂等；若恢复过程再次崩溃，再次打开按已提交前缀继续补齐，不重复 tool.finished 或结束事件。已完成 turn、已提交消息、已提交工具结果和未消费队列完全保留。已消费输入仍在历史中，不重新排队；未消费 next-step 留待新的 turn。关闭未完成 turn 是状态修复，不是重试任务。

**恢复过程不得调用 Provider、执行工具或自动重跑可能有副作用的工具。** `run --resume` 完成恢复后可处理仍在 next-turn 的新工作；用户要重试旧任务必须显式提交新输入。对 unknown 结果必须向调用方展示不确定性，不能承诺工具没有发生过副作用。

## 6. 工具系统

### 6.1 接口与不可变快照

```ts
type JsonValue = null | boolean | number | string |
  readonly JsonValue[] | { readonly [key: string]: JsonValue };
interface ToolDescriptor {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: { readonly [key: string]: JsonValue };
  readonly dangerous: boolean;
}
interface ToolContext {
  readonly workspace: string;
  readonly turn: number;
  readonly step: number;
  readonly callId: string;
  readonly signal: AbortSignal;
  readonly readFileMaxBytes: number;
}
interface Tool extends ToolDescriptor {
  validate(args: JsonValue): void; // 失败抛 INVALID_TOOL_ARGS
  execute(args: JsonValue, context: ToolContext): Promise<string>;
}
type ToolSnapshot = ReadonlyMap<string, Readonly<Tool>>;
interface ToolRegistry {
  register(tool: Tool): void;
  unregister(name: string): boolean;
  snapshot(): ToolSnapshot;
}
```

工具名称匹配 `[a-z][a-z0-9_]*`，重复注册报 `DUPLICATE_TOOL`，显式注销后可重新注册，版本递增；dangerous 必填，不能因遗漏被当安全工具。元数据和 schema 注册时深复制/冻结，函数绑定固定；更新注册表不改已有快照。ReadonlyMap 类型声明本身不能提供运行期不可变性，禁止通过暴露原始 Map 让调用者 set/delete；实现应提供只读视图或隔离副本。工具闭包不得依赖会在本步外变更的注册元数据。

模型可见描述与执行器查找必须来自同一快照；模型调用本步不存在的工具即失败，不回退到当前注册表。初始化时一次性读取同目录 `.txt` 为 description；缺失/空提示词阻止启动，不在每轮重读。通过模块相对 URL 定位文本，用 Node 文件 API 读取，不依赖打包器的 txt import。schema 是提供模型的 JSON Schema 数据，validate 是本地运行校验，初版不引入第三方校验库。

工具无权限引擎入口；agent 统一做 validate → permission → tool.started → execute → tool.finished。工具不能自行降级执行、写模型历史或发起嵌套工具调用。

### 6.2 内置工具

| 工具 | 输入与输出 | 边界 |
| --- | --- | --- |
| echo | 严格对象 `{text:string}`，不接受额外字段；原样返回 text，允许空字符串 | dangerous=false；不执行字符串、不访问网络/文件；执行前后检查 signal |
| read_file | 严格对象 `{path:string}`，非空、无 NUL；返回文件完整 UTF-8 文本，保留换行 | dangerous=false；只读普通文件，不列目录、不处理媒体、不写文件；失败返回明确错误 |
| ls | `{path?, depth?, limit?}`；列目录项，目录在前 | dangerous=false；相对 workspace；忽略 node_modules/.git/.local；depth 默认1、limit 默认200；符号链接只展示不跟随 |
| glob | `{pattern, limit?}`；Node 实现 `*`/`**`/`?` | dangerous=false；模式相对 workspace，拒绝 `..`/绝对路径；limit 默认200；无斜杠模式匹配任意层级 |
| grep | `{pattern, include?, limit?}`；正则内容搜索，输出 `path:line:text` | dangerous=false；跳过二进制/非 UTF-8/>1MB 文件；忽略同名目录；limit 默认100 |
| write | `{path, content}`；整文件写入 | dangerous=true（默认 ask）；路径须在 workspace；创建父目录；拒绝目录/符号链接；≤512KB；临时文件+rename |
| edit | `{path, oldString, newString}`；精确唯一替换 | dangerous=true；oldString 必须恰好出现一次，否则报出现次数；原子写 |
| multiedit | `{path, edits:[{oldString,newString}]}` | dangerous=true；顺序应用，全部校验通过才写；任一失败整体不落盘 |
| apply_patch | `{patch}`；标准 unified diff 最小集 | dangerous=true；只允许 workspace 内文本更新/简单新增；拒绝删除/重命名/二进制/引号路径；解析或上下文失败整体不落盘（多文件写阶段可能部分完成） |
| bash | `{command, timeoutMs?}`；`/bin/sh -c`，cwd=workspace | dangerous=true；默认30s、上限120s；stdout/stderr 各16KB截断；非零退出码为工具错误；超时/取消先 SIGTERM 后 SIGKILL。**无沙箱，可越出 workspace** |
| webfetch | `{url}`；http/https 抓取并粗转文本 | dangerous=true；拒绝 localhost/回环/私网/链路本地/元数据/组播等非公网目标（含重定向与 DNS 结果）；20s、响应≤1MB；HTML 去 script/style/标签 |

危险工具在空 rules 默认策略下为 **ask**；无钩子时拒绝。UI 实现一次性 `askPermission`：显示工具名、危险标记、callId 与参数摘要，用户允许/拒绝只对当前请求生效，不缓存；最终仍写 `permission.resolved`（`hook_allow` / `hook_deny`）。CLI 不注入 ask 钩子，危险工具需权限文件显式 allow。完整参数、上限、未集成清单与无沙箱警告见 `docs/tools.md`。

read_file 路径相对 workspace 解析，也允许指向工作区内的绝对路径。workspace 初始化时 realpath；候选先做路径段包含检查，再 realpath 后重新验证确属 workspace 内，不能以简单字符串前缀比较（`work-other` 不属于 `work`）。拒绝 `..` 越界和指向工作区外的符号链接；权限 allow 也不能绕过这一限制。

为使本期边界可验证，拒绝候选相对路径中任一符号链接组件；打开时拒绝最终符号链接并校验文件句柄为普通文件。对持续恶意替换父目录的外部进程不提供沙箱保证，见第 1 节。禁止设备、管道、目录；路径错误不得回退读取别处或枚举外部目录。典型 code：`PATH_OUTSIDE_WORKSPACE`、`SYMLINK_NOT_ALLOWED`、`FILE_NOT_FOUND`、`NOT_REGULAR_FILE`、`FILE_TOO_LARGE`、`INVALID_UTF8`。

`readFileMaxBytes` 为正安全整数，**默认 51200 字节（50 KB）**，取自参考实现 B `证据B/tool/read.ts:19` 的 `MAX_BYTES = 50 * 1024`；可显式覆盖。有意差异：参考实现 B 超限是截断并提示 `offset` 续读（`证据B/tool/read.ts:194–226`），本项目按契约**超限失败、不静默截断**。读取至多上限加 1 字节以检测增长文件；非法 UTF-8 或含 NUL 视为不支持的文本。执行前、读取过程中、返回前检查取消信号，及时关闭句柄。

## 7. 权限

```ts
type PermissionDecision = 'allow' | 'deny' | 'ask';
interface PermissionRule {
  readonly tool: string;
  readonly action: PermissionDecision;
}
interface PermissionConfig {
  readonly version: 1;
  readonly rules: readonly PermissionRule[];
}
```

初版 tool 只支持精确工具名和单独的 `*`，不支持正则、路径模式或参数匹配；非法 pattern、action、未知配置字段启动即报 `INVALID_PERMISSION_CONFIG`。按数组顺序**首个匹配生效**。无匹配：dangerous=true 得 ask，dangerous=false 得 allow。不要在默认规则末尾添加 `* allow`，否则危险工具也会被显式放行。

配置文件示例 `config/permissions.json`（待实现阶段创建）：

```json
{
  "version": 1,
  "rules": [
    { "tool": "read_file", "action": "deny" },
    { "tool": "echo", "action": "allow" }
  ]
}
```

此例用于权限拒绝验收。**日常默认策略已决定（Q3）：内置空 rules**，即安全工具 allow、危险工具 ask。这对本项目两个内置工具的效果，等价于 参考实现 B 默认里的 `read: { "*": "allow" }`（`证据B/agent/agent.ts:57–74`）。参考实现 B 默认还含 `"*": "allow"` 加敏感模式 ask（`.env`、destructive bash 等，`证据B/agent/agent.ts:58–100`），依赖路径 pattern 与**末条匹配**（`证据B/permission/next.ts:284–290`）；本项目契约只支持精确工具名与 `*`、首个匹配，故这部分**本期不落地**，列为后续扩展。若将 `{ "tool":"*", "action":"ask" }` 放首位，后面的精确 allow 不再命中。显式传入的文件不存在/解析失败必须启动失败，不静默换成空规则。

allow 才能执行；deny 记录 denied/`PERMISSION_DENIED` 工具结果、execute 次数为 0；ask 调用 askPermission 钩子。无钩子时立即 deny（reason=no_hook），抛错时 deny（hook_error），收到取消则结束询问并记录 canceled，不继续执行。询问只对当前 callId 生效，禁止隐式“永远允许”或跨调用缓存。批次内询问按调用顺序进行，避免多个交互同时争用 stdin；批准的调用也须在实际 execute 前再次检查 signal。

启动时复制并固定规则，写入 session.created；本期不支持热更新。resume 使用已记录的工作区、限制和规则，传入不一致值则 `SESSION_CONFIG_MISMATCH`，不得以新配置悄悄改变旧会话。密钥不放权限配置或日志。

## 8. Provider

### 8.1 接口签名与适配边界

```ts
interface ToolCall {
  readonly id: string;
  readonly name: string;
  readonly args: JsonValue;
}
type ModelMessage =
  | { readonly role: 'system' | 'user'; readonly text: string }
  | { readonly role: 'assistant'; readonly text: string; readonly calls: readonly ToolCall[] }
  | { readonly role: 'tool'; readonly callId: string; readonly status: string; readonly text: string };
interface ModelRequest {
  readonly sessionId: string;
  readonly turn: number;
  readonly step: number;
  readonly turnInput: QueuedInput;
  readonly messages: readonly ModelMessage[];
  readonly tools: readonly ToolDescriptor[];
  readonly signal: AbortSignal;
}
interface ModelResponse {
  readonly text: string;
  readonly calls: readonly ToolCall[];
}
interface Provider {
  readonly id: string;
  generate(request: ModelRequest): Promise<ModelResponse>;
}
```

response 允许 text 为空，但 calls 为空时 text 必须非空；空响应报 `INVALID_MODEL_RESPONSE`。有 calls 的响应文本是中间输出，不作为最终答案。Provider 禁止执行工具、驱动下一步、访问 Session 或自动修补无效参数；错误通过结构化 Failure 归一为 `PROVIDER_ERROR` 等。工具参数必须是 JSON 值，不能残留半段流式 JSON。

真实接入位置为未来 `providers/<sdk-adapter>.ts`，构造函数注入 SDK client / model 配置。SDK 负责 HTTP、认证、流解析；适配器负责消息/工具描述转换、单次生成、传递 AbortSignal、规范化 callId/错误、汇总完整响应。不得把 Tool.execute 交给会自动执行工具的 SDK；不得开启 SDK 内部多步 Agent 循环；本期关闭自动重试。SDK 可能在内部消费流，但内核接口不承诺 token streaming。首个厂商/模型及凭据环境变量名待确认（Q4），不影响 fake 阶段。

### 8.2 fake provider 固定行为

fake 不调用网络，不依赖随机数或墙钟；响应由当前 turn 的已提交上下文决定，避免只用“step==1”导致取消后无法继续。

1. 当前 turn 尚无 fake 的工具意图时：若 turnInput.text 以字面前缀 `read:` 开头，调用 read_file，path 为前缀后的原始字符串（空字符串交给工具参数校验失败）；否则调用 echo，text 为完整 turnInput.text。只返回一个调用，id 为 `fake-<turn>-1`，text 为空。工具不可用仍返回该意图，供内核按未知工具失败，不能绕过注册快照。
2. 已有该调用且已有结果：不再调用工具；输出 `总结：` 加成功 output，或 `总结：工具未成功（<error.code>）`。若本 turn 已消费 next-step 文本，追加 `\n补充：`，按消费顺序用 ` | ` 拼接全部插话。
3. 若前步在生成前被取消、没有提交工具意图，下一步仍按第 1 条；若意图已有且结果 canceled，按第 2 条总结，不自动重复工具。
4. 已总结之后仍被插话推动的新步，按第 2 条重新生成包含最新补充的总结。已有意图却无结果时不得请求 Provider，应先由驱动补齐取消/恢复结果；否则为状态不变量错误。

正常一轮固定两步（先工具，后总结）。`你好` 的终答是 `总结：你好`；`read:examples/hello.txt` 读取示例文本后原样总结。取消、权限拒绝、插话会影响状态/文字，但不引入不确定行为。并发、阻塞和超限验收通过测试专用 Provider/Tool 实现注入，不增加生产 fake 的隐藏命令。

## 9. 窄钩子

```ts
interface PermissionRequest {
  readonly turn: number;
  readonly step: number;
  readonly call: ToolCall;
  readonly tool: ToolDescriptor;
  readonly signal: AbortSignal;
}
interface Hooks {
  selectTools?(input: {
    readonly turn: number;
    readonly step: number;
    readonly tools: readonly ToolDescriptor[];
  }): readonly string[];
  askPermission?(request: PermissionRequest): Promise<'allow' | 'deny'>;
}
```

selectTools 每步一次、同步执行，仅返回已注册工具名称子集；无钩子则全选，返回顺序决定描述顺序。重复/未知名称或非数组报 `INVALID_HOOK_RESULT`；不得返回 Promise、修改 description/schema/dangerous、添加工具或调用 Agent/Session 修改状态。同步约束保证队列消费和工具冻结共用一个明确边界。

askPermission 可异步等待，但必须配合取消，不能在信号取消后放行；失败按第 7 节拒绝。两类钩子都由构造参数显式传入，无发现机制、容器、注册总线、执行前后任意插件链。事件观察不是第三种可改行为的钩子。

## 10. CLI 与运行方式

### 10.1 命令契约

| 命令 | 输入 | 输出与退出 |
| --- | --- | --- |
| `run --provider fake --workspace <dir> --log <path> [--permissions <file>] [--max-parallel-tool-calls <n>] [--read-file-max-bytes <n>] --input <text>` | 新文件；省略参数时用内置默认（空 rules、并行不限制、51200 字节）；提交一条 next-turn 后驱动 | 默认 stdout 只打印 completed turn 的 finalText 加换行；stderr 诊断 |
| `run --resume --log <path> [--input <text>]` | 读取并使用日志配置，先 recover；可追加新输入 | 显示恢复诊断，随后仅处理待消费 next-turn；无输入和待处理 next-turn 时不调用模型 |
| `run ... --stdin-jsonl` | 与 --input 互斥；持续接收下述控制命令 | stdout 输出已提交事件 JSONL；stderr 只放诊断；不混入人类终答行 |
| `replay --log <path>` | 只读扫描、纯归约 | stdout 输出一个 JSON 状态对象（含队列、活动、消息、工具状态和尾部诊断）；不修复，不运行模型/工具 |

路径参数相对 CLI 当前目录解析，日志路径由调用方显式指定；不扫描全盘、不覆盖已有文件。新日志父目录不存在时只创建该指定目录链；resume 时 workspace 不存在则失败。CLI 用 Node 内置参数/行输入能力即可，不引入框架。

退出码：0 表示正常完成（或只读 replay 成功；残留 next-step 必须在 stderr 提示）；1 表示 turn failed、内核/I/O 错误、日志损坏；2 表示参数/配置/输入命令错误；130 表示 turn 用户取消或 SIGINT；superseded 的 turn 取消也以 130 表示本次工作未完成。单步取消后 turn 最终完成可为 0。权限拒绝本身是工具结果，若 fake 正常总结则仍为 0；必须检查日志判断未执行。

stdin-jsonl 每行一种命令，严格校验字段：

```jsonl
{"op":"enqueue","target":"next-turn","text":"你好"}
{"op":"enqueue","target":"next-step","text":"请简短回答"}
{"op":"cancel","scope":"step","cause":{"kind":"user","message":"跳过当前步"}}
{"op":"cancel","scope":"turn","cause":{"kind":"user","message":"停止本轮"}}
{"op":"run"}
```

enqueue 成功后若驱动闲置，CLI 自动调用一次 run；next-step 单独到达不启动 turn。运行中仍持续读 stdin，不能 await 整个 run 后才读下一行。显式 run 用于取消/失败后继续已有队列；活动时该命令报 AGENT_BUSY。EOF 等待已启动驱动和提交收敛后退出；取消后已停下的待处理队列不因 EOF 自动执行。非法命令写 stderr，停止接收，取消活动 turn（shutdown），排空提交后以 2 退出。SIGINT 转为 turn shutdown，停止接收输入并等待合作取消、日志关闭，以 130 退出。生产 CLI 不实现交互权限询问，ask 缺少钩子按拒绝；宿主或验收测试可注入钩子。

### 10.2 可复现示例（实现完成后执行）

以下路径适用于当前机器；本任务没有执行这些命令。示例中的 2 和 65536 是显式测试取值；产品默认值已决定为并行不限制与 51200 字节（见 4.4、6.2 节）。后续实现须交付第 7 节的 `config/permissions.json`、空 rules 的 `config/permissions-allow.json` 以及 UTF-8 内容为 `Hello LuLuClaw`、无尾换行的 `examples/hello.txt`。

```sh
/Applications/ChatGPT.app/Contents/Resources/cua_node/bin/node src/cli.ts run --provider fake --workspace . --log .local/hello.jsonl --permissions config/permissions.json --max-parallel-tool-calls 2 --read-file-max-bytes 65536 --input '你好'
/Applications/ChatGPT.app/Contents/Resources/cua_node/bin/node src/cli.ts replay --log .local/hello.jsonl
/Applications/ChatGPT.app/Contents/Resources/cua_node/bin/node src/cli.ts run --provider fake --workspace . --log .local/read.jsonl --permissions config/permissions-allow.json --max-parallel-tool-calls 2 --read-file-max-bytes 65536 --input 'read:examples/hello.txt'
```

第一个命令 stdout 精确为 `总结：你好\n`；日志应有 1 turn、2 step、1 次 echo 开始/完成；replay 显示空队列、无活动 turn。第三个命令 stdout 为 `总结：Hello LuLuClaw\n`。日志文件已存在时须换新路径或显式 resume，不删除旧记录来伪造新运行。确定性比较排除 sessionId、时间戳等展示元数据，以历史内容和事件类型/顺序判定。

## 11. 验收标准

实现阶段使用 Node 内置 `node:test` 与断言；验收入口为下列命令（当前尚无测试文件，不宣称已通过）：

```sh
/Applications/ChatGPT.app/Contents/Resources/cua_node/bin/node --test tests/agent.test.ts
```

每条验收应对应同名或可定位的测试用例。测试只在各自临时目录写入，使用可控 gate/Promise 同步模型/工具，不靠 sleep 猜插话时机；每项除返回值还应断言持久事件及执行计数。

| 编号 | 可执行场景/操作 | 判定方法 |
| --- | --- | --- |
| A01 一轮跑通 | fake + echo；enqueue 你好，run，关闭，再 replay | 终答精确匹配；1 turn / 2 step / 1 tool；历史与实时状态一致 |
| A02 双队列 FIFO | next-turn 入 A、B；next-step 入 C、D，再 run | 两 turn 各消费一条；C/D 只在第一 turn 首步消费；ID 无重复/丢失 |
| A03 运行中插话 | gate 阻塞第一步模型，确认 step.started 后入 next-step，再释放 | 当前请求看不到插话；下一步看到且只消费一次；若终答时已有插话不得提前结束 |
| A04 工具快照 | 第一步开始后注销/重新注册同名测试工具，随后释放模型调用旧名 | 本步用旧执行函数和旧 schema；下步用新版本；提示词初始化计数不随步数增加 |
| A05 turn 取消 | 分别在模型等待、工具执行、权限询问时 cancelTurn(user) | 信号传播；tool 不再开始；已有结果保留；当前 turn canceled，无后续 step；待处理双队列不变 |
| A06 step 取消 | 阻塞可取消工具，cancelStep(user)，确认退出再继续 | turn 信号未取消；结果 canceled；新步信号正常、step+1、最终可 completed；旧工具无并发遗留 |
| A07 重放恢复 | 构造真实写出的前缀，截在 turn.started、step.started、ask、tool.started、tool.finished 后分别打开 resume | 补齐 unknown/not_started/结束事件；模型和工具恢复执行计数均为 0；已提交历史/队列保持；二次 recover 无新增结束事件 |
| A08 尾部与中部损坏 | 有效日志后追加无 LF 片段；另将一条完整中间行变坏 | replay 不写；resume 仅截尾并可续写；中部坏行、带 LF 坏尾行和坏头均拒绝，原文件不被修剪 |
| A09 权限拒绝 | 第 7 节规则让 read_file deny；危险测试工具无匹配且无 hook；冲突规则依次排列 | execute=0；denied 结果及规则下标正确；危险默认 ask→no_hook deny；首个匹配胜出 |
| A10 询问钩子 | ask 分别返回 allow/deny、抛错、等待时取消 | allow 恰执行一次，其余不执行；每个 ask 恰一最终决策；取消后迟到 allow 不生效 |
| A11 200 步上限 | 测试 Provider 每次只请求一个合法 echo，持续不终答 | 正好 200 次生成；第 201 次=0；turn failed/STEP_LIMIT_EXCEEDED；下一批插话仍待处理 |
| A12 工具批次超限 | 上限 2，Provider 一次返回 3 个调用 | turn failed/TOOL_CALL_LIMIT_EXCEEDED；本批权限询问、tool.started、execute 均为 0；无静默截断 |
| A13 文件边界 | 读工作区普通文本、`../` 外部文件、相似前缀目录、符号链接、目录、超大/非法 UTF-8 文件 | 仅合法文本返回；其余错误码对应；没有外部文件内容或静默截断 |
| A14 日志串行与故障 | 并发发 enqueue；在写入/同步层注入失败 | 成功事件 seq 连续、无交错；失败不发布状态；后续执行停止；重新打开仅见有效前缀 |
| A15 CLI | 子进程执行第 10 节命令与 stdin-jsonl gate 测试 | stdout/stderr 分离、退出码正确、输入在 run 等待时仍被接收；replay 不调用 Provider |
| A16 非法状态与响应 | 重入 run、未知工具、重复 callId、缺 schema/提示词、无效配置、空终答 | 对应明确错误；不执行可疑调用；不忽略事件或使用未初始化工具 |
| A17 完成边界竞争 | 控制 enqueue 分别排在完成判断命令前/后 | 前者续当前 turn，后者保留 next-step 等新 turn；两次重放与实时投影一致 |

实现阶段需记录命令、Node 版本、通过/失败数量、实际输出和剩余问题；不得把本文预期当成测试结果。本次文档交付只做章节、引用和契约一致性检查。

## 12. 里程碑与交付顺序

| 阶段 | 交付 | 进入下一阶段条件 |
| --- | --- | --- |
| M0 需求与结构 | 本文、开放问题、后续目标目录 | 确定范围；4 项开放问题已由用户决定并并入契约 |
| M1 类型与状态基础 | types、queue、cancellation、event-log、session；最小 Node 原生 TS 工程说明 | 队列纯归约、提交故障、尾部恢复和取消信号的基础验证通过 |
| M2 工具与策略 | registry、echo/read_file 及 txt、permissions、两个 hooks、示例配置/文件 | 快照一致、权限拒绝、工作区边界验证通过 |
| M3 fake 闭环 | agent、fake、CLI run/replay、验收用例 | A01–A17 全部通过；不安装运行依赖即可复现 |
| M4 真实 SDK | Provider 适配器、明确依赖及环境变量说明、显式启用的真实联调 | Q4 已决定；fake 验收保持通过；单次生成、工具调用、取消/错误均映射到同一契约 |
| M5 本地可视化壳（范围例外） | `ui/server.ts`、`ui/index.html`、UI 接口与边界文档、无浏览器接口测试 | 仅本地 127.0.0.1 单会话；只调用公开 API；内核契约与既有测试保持不变 |

先结构与契约，后实现；先 fake 全链路，后真实 SDK。除 §1 的本地可视化壳范围例外外，不新增前端/服务里程碑。M4 不以“接通 API”替代内核验收；真实调用所需凭据不能写入仓库或日志。默认值已决定（见第 13 节），实现不得再擅自改动。

## 13. 开放问题

共 **4 项，均已决定**（2026-12-10）。Q1–Q3 采用参考实现 B 默认配置，Q4 采用 Anthropic 兼容端点 + DeepSeek。不重开范围、语言、运行方式或参考来源讨论。

| 编号 | 决定 | 实施边界 |
| --- | --- | --- |
| Q1 | 并行不限制（`Number.MAX_SAFE_INTEGER`），对齐参考实现 B 无数值上限 | 参数可选；验收仍显式用 2 证明整批失败 |
| Q2 | 51200 字节（参考实现 B `tool/read.ts:19`） | 参数可选；验收显式用 65536；超限失败而非截断 |
| Q3 | 内置空 rules：安全 allow、危险 ask | `--permissions` 可选；deny 验收配置仍交付；参考实现 B 的路径 pattern ask 本期不落地 |
| Q4 | Anthropic 兼容端点（阿里云 MaaS），model id `deepseek-v4.1-flash-1017`（实测 200）；凭据走仓库外环境文件 | M4 在 M3 通过后做；适配器须处理响应中的 thinking 内容块 |

以上决定已并入本文契约；如后续修改必须同步更新契约与验收，不能由实现悄悄偏离。
