# LuLuClaw Agent 内核（M1–M5）

TypeScript Agent 内核，按 `docs/requirements.md` 的契约实现。fake 链路保持零额外运行依赖；M4 只新增 Anthropic 官方 SDK。当前覆盖：

- M1：类型契约、双队列、双层取消、JSONL 事件日志、会话提交与恢复。
- M2：工具注册表与步快照、`echo` / `read_file`、权限三态、两个窄钩子、示例配置。
- M3：agent 驱动循环、确定性 fake provider、CLI `run` / `replay`、A01–A17 验收测试。
- M4：Anthropic 兼容端点适配器、真实模型单次生成、两个真实任务实测（见 `docs/m4-integration.md`）。
- M5：仅本地 `127.0.0.1` 的单会话可视化壳（`ui/`），SSE 实时过程、流式文字、取消、状态与 fake/anthropic 切换；内核契约不变。
- M6：上下文管理 v1（分层预算组装、工具预览、`history_query`、结构化摘要与恢复），见 [`docs/context-management.md`](docs/context-management.md)。
- M7：执行控制与停止机制 v1/v2（统一决策点、截止时间与回执、完成检查、无进展干预；v2 增加截断恢复、预算分离、有界拆解与失败切换），见 [`docs/execution-control.md`](docs/execution-control.md)。配置在 `config/execution.json`，`--execution-off` 可关闭控制器用于对照；`config/execution-b.json` 是只启用截断恢复的 B 变体。

## 环境

- Node 24（本机实测 `v24.22.3`）。Node 原生执行 `.ts`，无需构建步骤。
- ESM，相对导入必须带显式 `.ts` 后缀；只使用可擦除类型语法。
- 依赖只有 M4 的 `@anthropic-ai/sdk@1.19.0`；fake 测试与内核模块本身不依赖网络或 SDK。
- 测试使用 `node:test` 与 `node:assert`。

本机 PATH 可能没有 `node`，可直接用：

```sh
/Applications/ChatGPT.app/Contents/Resources/cua_node/bin/node --version
```

下文用 `$NODE` 代指 Node 可执行文件。

## 本地可视化界面（M5）

```sh
$NODE ui/server.ts
# http://127.0.0.1:8787
```

- 默认 anthropic provider，model 默认 `deepseek-v4.1-flash-1017`；前端不暴露 `fake`（CLI/benchmark 仍保留）。
- 若尚未连接会话，或切换后的 Provider/Model 与当前会话不一致，点「运行」会自动新建会话；新会话名称自动生成，不覆盖已有日志。
- 输入任务后点「运行」提交 next-turn；「发送插话」提交 next-step；支持取消本轮/本步、查看 replay 状态、新会话/继续会话。
- 危险工具（write/edit/multiedit/apply_patch/bash/webfetch）默认 ask：页面弹窗显示工具名、危险标记、callId 与参数摘要，允许/拒绝只对当前请求生效。
- 默认只监听 `127.0.0.1`；应用层账密认证默认开启（首次启动自动生成 `admin/123` 与 `user/123`，见下文「创建本地账号」）；会话日志写入仓库根目录的 `运行结果与日志中心/<name>.jsonl`（默认 `<workspace>/../运行结果与日志中心`，启动时创建）；旧 `run_outputs/sessions/` 与 `.local/ui/` 日志会复制过来（同名不覆盖、旧文件保留），`run_outputs/` 下非会话产物复制到 `运行结果与日志中心/artifacts/`（保留结构）；该文件夹已被根 `.gitignore` 忽略。公网部署配置未随开源仓库发布，请自行配置 HTTPS 与认证。
- 页面为单文件 HTML（内联 CSS/JS，无 CDN/框架），事件经 `GET /api/events` SSE 推送。
- **流式输出**：UI 的 anthropic 请求默认 `stream: true`，模型正文通过 SSE `model-delta` 增量显示（thinking 与工具参数增量不显示），`model.responded` 到达后用完整 Markdown 替换；增量不写 JSONL，重放/恢复语义不变。设置 `LULUCLAW_UI_STREAM=off` 可退回一次性响应；CLI 与测试默认非流式。
- **身份提示词**：`config/system-prompt.md`（可编辑；缺失/空文件回退内置默认，上限 4KB）在每条模型请求最前面作为 system 消息注入，计入上下文预算但不写事件；`LULUCLAW_SYSTEM_PROMPT=off` 可关闭。`GET /api/system-prompt` 返回全文。
- 详细接口、边界与已知限制见 [`docs/ui.md`](docs/ui.md)。

可选参数：`--port 8788`、`--host <addr>`、`--allowed-hosts <h1,h2>`、`--workspace <dir>`、`--log-dir <dir>`；允许 Host 也可用 `LULUCLAW_ALLOWED_HOSTS` 环境变量。

## 创建本地账号

首次以回环地址（`127.0.0.1` / `::1` / `localhost`）启动 UI 且 `config/users.json` 不存在时，服务会**自动生成**两个本地演示账号：

- `admin` / `123`，role=`admin`：管理员，可使用后台、发现与全部功能。
- `user` / `123`，role=`user`：普通用户，无后台入口，需要自己配置模型服务。

密码使用现有 scrypt 哈希后写入 `config/users.json`（0600），不会明文落盘；启动时会打印一行警告。绑定 `0.0.0.0` 等非回环地址且文件缺失时启动直接失败，请先用 init-user 创建账号。默认口令**仅适用于本机演示，公开部署前必须修改或停用**。已有 `users.json` 绝不覆盖；文件损坏仍会报错。

### 方式一：直接使用默认账号

无需额外命令，首次启动后直接登录 `admin/123` 或 `user/123`。

### 方式二（可选）：用 init-user 创建自己的账号

先删除默认文件（如要替代默认账号），再创建自定义账号；口令至少 12 位：

```sh
cd agent
rm -f config/users.json
read -s -p "密码（至少 12 位）: " PASSWORD; echo
LULUCLAW_NEW_USER_PASSWORD="$PASSWORD" node scripts/init-user.mjs alice admin
unset PASSWORD
chmod 600 config/users.json
```

脚本复用 scrypt 哈希，写入/替换 `config/users.json` 中的同名账号（0600），不会把密码写到命令行参数或日志。

## 快速开始（fake）

```sh
# 一轮 fake + echo；权限文件把 echo 显式设为 allow
$NODE src/cli.ts run --provider fake --workspace . --log .local/hello.jsonl \
  --permissions config/permissions.json \
  --max-parallel-tool-calls 2 --read-file-max-bytes 65536 --input '你好'
# stdout: 总结：你好

# 只读重放
$NODE src/cli.ts replay --log .local/hello.jsonl

# read_file 示例（空 rules，安全工具默认 allow）
$NODE src/cli.ts run --provider fake --workspace . --log .local/read.jsonl \
  --permissions config/permissions-allow.json \
  --max-parallel-tool-calls 2 --read-file-max-bytes 65536 \
  --input 'read:examples/hello.txt'
# stdout: 总结：Hello LuLuClaw
```

日志文件必须不存在（新运行），否则用 `run --resume --log <path>`；内核不会覆盖已有日志。

## 真实 Provider（M4）

```sh
$NODE src/cli.ts run --provider anthropic --model deepseek-v4.1-flash-1017 \
  --workspace . --log .local/real.jsonl \
  --input '读 examples/hello.txt 并告诉我文件内容'
```

- 端点与凭据优先从环境变量 `LULUCLAW_PROVIDER_PROTOCOL`、`LULUCLAW_PROVIDER_BASE_URL`、`LULUCLAW_PROVIDER_API_KEY` 读取（三者都非空时生效）；否则回退到仓库外 `~/.config/luluclaw-agent/provider.env`（权限 600）。
- 从旧版升级时，把旧配置目录中的 `provider.env` 移到 `~/.config/luluclaw-agent/provider.env`。
- model id 由 `--model` 或 `LULUCLAW_PROVIDER_MODEL` 传入；已确认值 `deepseek-v4.1-flash-1017`。
- 密钥不会写入仓库、文档、事件日志、stdout/stderr、错误信息或测试；错误消息会脱敏，只保留状态码与 request id。
- 适配器每次 step 只调用一次 `messages.create`，`maxRetries: 0`，转发 AbortSignal，不使用 SDK 的自动工具执行或多步 Agent 循环。响应中的 `thinking` 等非 text/tool_use 块会被忽略。
- 流式（`stream: true`）由 UI 显式启用：`text_delta` 经 `onTextDelta`/`model-delta` 显示，`thinking_delta` 丢弃，`tool_use` 的 `input_json_delta` 只用于组装调用；CLI 与测试默认非流式（构造器 `stream` 默认 `false`）。
- `max_tokens` 默认 32768（thinking 会占用输出预算）；可用 `--max-tokens <正整数>` 覆盖。若响应被截断且只有 thinking，错误消息会明确提示提高上限。非流式请求每次显式传 20 分钟 timeout，以通过 SDK 对长请求的检查。

## 省略可选参数（Q1–Q3 默认值）

```sh
$NODE src/cli.ts run --provider fake --workspace . --log .local/defaults.jsonl --input '你好'
```

省略时实际生效并写入 `session.created`：

- `maxParallelToolCalls = Number.MAX_SAFE_INTEGER`（不限制并行）。
- `readFileMaxBytes = 51200`（超限失败，不截断）。
- 权限 `rules = []`（安全工具默认 allow，危险工具默认 ask）。
- `maxSteps = 200` 固定，不可调高。

## Resume / stdin-jsonl

```sh
# 先恢复未完成活动与可修复尾部，再处理待消费 next-turn
$NODE src/cli.ts run --resume --log .local/hello.jsonl
$NODE src/cli.ts run --resume --log .local/hello.jsonl --input '你好'

# anthropic 会话恢复时需再次提供 model
$NODE src/cli.ts run --resume --log .local/real.jsonl --model deepseek-v4.1-flash-1017

# 持续控制：stdout 只输出已提交事件 JSONL，人类终答不混入
printf '%s\n' \
  '{"op":"enqueue","target":"next-step","text":"请简短回答"}' \
  '{"op":"enqueue","target":"next-turn","text":"你好"}' |
  $NODE src/cli.ts run --provider fake --workspace . --log .local/stdin.jsonl \
    --permissions config/permissions-allow.json \
    --max-parallel-tool-calls 2 --read-file-max-bytes 65536 --stdin-jsonl
```

stdin 命令：`enqueue`（`next-turn` / `next-step`）、`cancel`（`step` / `turn`，cause 为 `user` / `shutdown` / `superseded`；step 不接受 `shutdown`）、`run`。非法命令会以 shutdown 取消活动 turn，排空提交后退出码 2；SIGINT 退出码 130。

### 退出码

| 码 | 含义 |
| --- | --- |
| 0 | 正常完成 / replay 成功；残留 next-step 仅 stderr 提示 |
| 1 | turn failed、内核或 I/O 错误、日志损坏 |
| 2 | 参数 / 配置 / stdin 命令错误 |
| 130 | 用户取消、superseded 或 SIGINT |

## 内置工具

| 工具 | 类型 | 说明 |
| --- | --- | --- |
| `echo` / `read_file` | 安全 | 回显、读取工作区 UTF-8 文本 |
| `ls` / `glob` / `grep` | 安全 | 列目录、glob 文件、正则内容搜索（Node 实现） |
| `write` / `edit` / `multiedit` | 危险 | 整写、唯一精确替换、顺序多替换（原子落盘） |
| `apply_patch` | 危险 | 标准 unified diff 最小集 |
| `bash` | 危险 | `/bin/sh -c`，cwd=workspace；**无沙箱**，默认 ask |
| `webfetch` | 危险 | http/https 抓取；拒绝私网/回环/元数据地址（SSRF 防护） |

危险工具在空 rules 默认策略下 ask；UI 有一次性审批弹窗，CLI 需在权限文件显式 allow。完整参数、上限、未集成清单见 [`docs/tools.md`](docs/tools.md)。

## 目录

```text
src/
  types.ts          公共类型、事件联合、错误类
  queue.ts          纯函数双队列（追加 / 按 ID 移除 / 消费）
  cancellation.ts   turn/step AbortController 与原因传播
  event-log.ts      串行 JSONL 追加、fsync、尾部诊断、截断
  session.ts        串行提交、seq、纯 replay、恢复计划
  agent.ts          唯一 turn/step 驱动、权限与工具编排
  permissions.ts    配置加载、首个匹配三态判定
  hooks.ts          selectTools / askPermission 窄钩子
  cli.ts            run / replay 组装与 provider 选择
  providers/
    provider.ts     Provider 接口与响应规范化
    fake.ts         确定性 fake provider
    anthropic.ts    Anthropic 兼容端点适配器（M4，支持可选流式）
    provider-env.ts 仓库外凭据文件加载与脱敏
  tools/
    registry.ts     显式注册、版本、只读步快照、提示词加载
    paths.ts        工作区路径/符号链接/原子写共享边界
    builtins.ts     echo/read_file + 12 个扩展工具的注册入口
    echo.ts/.txt    最小 echo 工具
    read_file.ts/.txt 工作区文本读取边界
    ls/glob/grep/write/edit/multiedit/apply_patch/bash/webfetch（各含 .txt）
ui/
  server.ts         本地 127.0.0.1 HTTP + SSE 服务（M5）
  index.html        单文件页面，内联 CSS/JS，无 CDN
config/
  permissions.json        read_file deny 验收示例
  permissions-allow.json  空 rules
  system-prompt.md        身份 system prompt（可编辑，默认注入，≤4KB）
examples/hello.txt        Hello LuLuClaw（无尾换行）
tests/
  agent.test.ts           A01–A17 与队列/默认值补充用例
  anthropic.test.ts       适配器无网络测试
  auth.test.ts            默认账号、文件权限与回环限制
  provider.test.ts        模型服务探测/持久化/安全边界
  execution.test.ts       执行控制决策与截止时间
  ui.test.ts              本地 UI 接口/SSE/取消/安全/审批测试
  tools.test.ts           14 个内置工具的参数、边界、截断与安全测试
  context.test.ts         上下文预算/预览/摘要/恢复/A1–A8
docs/
  requirements.md         唯一契约依据
  m4-integration.md       SDK、model、两个真实任务结果
  ui.md                   本地可视化壳接口与边界
  tools.md                工具清单、未集成项与无沙箱警告
  context-management.md   上下文管理 v1：映射、阈值、配置、A1–A8、未验证项
  execution-control.md    执行控制 v1/v2：决策点、截止时间与回执
  mcp.md                  LocalMCP 连接与 MCP 工具桥接
```

## 关键语义

- **提交**：事件完整写入并 fsync 后才发布状态；日志故障封闭写入，`run` 拒绝。
- **队列**：`turn.started` 原子消费 next-turn 队首；`step.started` 原子消费当时全部 next-step，并同时冻结注册表版本与工具快照。
- **200 步硬上限**：第 200 步自然完成可成功；需要第 201 步时在开始前 `turn.ended(failed, STEP_LIMIT_EXCEEDED)`，不发第 201 次模型请求、不消费下一批 next-step。
- **批次上限**：整批先做结构、工具名、唯一 callId、数量检查；超限整批失败，零工具执行。
- **取消**：turn 与 step 独立控制器，turn 向当前 step 传播；step 取消后 turn 可继续；turn 取消保留双队列。
- **权限**：数组顺序首个匹配；无匹配时安全 allow、危险 ask；无钩子时 ask 立即 deny。
- **恢复**：恢复只补缺失事件，不调用 Provider、不执行工具、不重跑已消费输入；未开始调用记 `not_started`，已开始无结果记 `unknown`。
- **尾部修复**：只截断最后无 LF 片段；完整坏行（即使位于尾部）一律 `LOG_CORRUPT`。

## 扩展点

1. **Provider**：实现 `Provider.generate(ModelRequest): Promise<ModelResponse>`，只做一次生成，不执行工具、不驱动循环，传 `AbortSignal`。当前有 `fake` 与 `anthropic` 两个实现。
2. **Tool**：实现 `Tool`（`name` / `description` / `inputSchema` / `dangerous` / `validate` / `execute`），显式 `registry.register`，不要绕过权限或直接写会话日志。
3. **Hooks**：构造 agent 时显式传入 `selectTools`（同步，仅名称子集）与 `askPermission`（异步，必须配合取消）。
4. **CLI 宿主**：当前 CLI 不提供交互式权限询问；宿主可注入 `askPermission`。权限文件、limits 与 workspace 都可显式传入，省略时使用 Q1–Q3 默认值。

## 测试

```sh
$NODE --test tests/agent.test.ts tests/anthropic.test.ts tests/ui.test.ts tests/tools.test.ts tests/context.test.ts
```

`agent.test.ts` 覆盖 A01–A19 与默认值/队列/快照/流式显示回调/身份提示词补充；`anthropic.test.ts` 用注入的 mock client 覆盖消息与工具转换、callId 规范化、取消传播、错误映射与脱敏、空响应校验，以及流式 text/tool/thinking/取消/错误解析，不访问网络；`ui.test.ts` 用 Node 内置 http 客户端覆盖本地 UI 的 SSE、`model-delta` 日志边界、最终文本、取消、replay 一致性、安全边界、身份提示词接口与危险工具一次性审批；`tools.test.ts` 覆盖 12 个内置工具的参数、工作区边界、符号链接、截断、bash 超时/取消与 webfetch SSRF 防护；`context.test.ts` 覆盖上下文预算/预览/`history_query`/摘要/恢复与 A1–A8、身份提示词预算与加载，另含三组对照实验。

## 安全边界

- 凭据只在仓库外的 `~/.config/luluclaw-agent/provider.env`；仓库内只出现变量名。测试与文档使用占位值或环境变量名。
- 适配器错误只包含状态码、request id 与脱敏后的服务端消息；不包含请求头、API key 或完整请求体。
- `read_file` 是工具行为边界，不抵抗持续恶意替换文件的外部进程（需求第 1 节）。
- 没有前端、HTTP 服务、桌面壳、沙箱、长期记忆或自动重试；上下文管理 v1 只在单会话内做预算组装、工具预览、`history_query` 与结构化摘要，不做跨会话记忆。