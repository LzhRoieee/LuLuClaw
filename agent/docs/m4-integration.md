# M4 真实 Provider 接入记录

日期：2026-12-10。以下结果为本机实际运行记录；未伪造成功，也未在日志或文档中写入任何凭据值。

## SDK 与运行环境

- SDK：`@anthropic-ai/sdk`，**精确版本 `1.19.0`**（`package.json` 与 `package-lock.json` 固定）。
- Node：`v24.22.3`，ESM 原生执行 TypeScript。
- 端点：Anthropic 兼容端点，`POST {LULUCLAW_PROVIDER_BASE_URL}/v1/messages`。
- 认证：`x-api-key` + `anthropic-version: 2023-06-01`（SDK 负责发送）。
- model id：**`deepseek-v4.1-flash-1017`**（用户指定并实测 200；通过 `--model` 或 `LULUCLAW_PROVIDER_MODEL` 传入，未写死在适配器）。
- 凭据文件：仓库外 `~/.config/luluclaw-agent/provider.env`，本机实测权限 `-rw-------`（600）。只包含变量名：
  - `LULUCLAW_PROVIDER_PROTOCOL`
  - `LULUCLAW_PROVIDER_BASE_URL`
  - `LULUCLAW_PROVIDER_API_KEY`

## 端点探测结论（任务下发时已实测，本轮未重复猜测）

- `POST /v1/messages` 可用，`x-api-key` 认证被接受，`anthropic-version: 2023-06-01`。
- `model=deepseek-v4.1-flash-1017` → HTTP 200，正常返回文本。
- `model=deepseek-v3.2` → HTTP 403 `AccessDenied`（模型存在但当前密钥无权限）。
- `deepseek-v3.2-exp` / `deepseek-v3.1` / `deepseek-r1` / `deepseek-chat` / `deepseek-v3` / `qwen3-max` → HTTP 400 `Model not exist.`
- `GET /v1/models` → 404，不支持模型列表。
- 200 响应的 `content` 可能先含 `type:"thinking"` 块（signature/thinking 可为空），再含 `type:"text"`；`usage` 可能包含 `cache_creation_input_tokens`、`cache_read_input_tokens`、`prompt_tokens_details`。适配器只映射 `text` 与 `tool_use`，`thinking` 类及其他未知块被忽略，不报错、不计入最终文本。

## 适配器实现

文件：`src/providers/anthropic.ts`；凭据加载与脱敏：`src/providers/provider-env.ts`。

- 每个 step 只调用一次 `client.messages.create`；不使用 SDK 的工具执行器、不开启多步 Agent 循环、不自动重试。
- 默认 SDK client 由 `createAnthropicSdkClient` 创建：显式 `apiKey` / `baseURL`、`maxRetries: 0`、`authToken: null`、`credentials: null`。
- 请求转换：`system` 文本合并为顶层 `system`；user/assistant/tool 消息转为 Anthropic content blocks；连续 tool_result 与后续 user 文本合并为一个 user 回合；工具描述转为 `{name, description, input_schema}`。
- 响应转换：拼接 `text` 块；`tool_use` 转为内核 `ToolCall`；无 text/tool_use 或结构非法时报 `INVALID_MODEL_RESPONSE`。
- callId 规范化：保留非空 provider id；缺失时生成 `anth-<turn>-<step>-<index>`；同一响应内重复 id 依次追加 `-1`、`-2`。
- 取消：请求前、调用中、响应后均检查 `AbortSignal`；SDK abort 类错误归一为 `PROVIDER_CANCELED`。
- 错误映射：SDK/API 错误归一为 `PROVIDER_ERROR`，消息包含 HTTP status 与 request id（若可得），并对已知 API key、`Authorization: Bearer`、`sk-*`、`x-api-key` 形式脱敏。
- 输出预算：`max_tokens` 默认 **32768**。实测 thinking 块也占用输出预算；当 `stop_reason=max_tokens` 且响应只有 thinking/空内容时，适配器返回 `INVALID_MODEL_RESPONSE`，消息明确写出“输出被 max_tokens 截断”并建议提高上限。CLI 可用 `--max-tokens <正整数>` 覆盖，UI 的 anthropic 会话复用默认 32768。
- 非流式请求超时：SDK 对可能超过 10 分钟的非流式请求要求显式 timeout；32768 约需 15.4 分钟。适配器每次调用显式传 `timeout=20 分钟`（`NONSTREAMING_TIMEOUT_MS`），实际运行截止时间仍由内核取消/CLI 宿主控制。
- 本轮两个真实任务均为 HTTP 200，因此没有真实错误响应可记录；403/400 映射由 `tests/anthropic.test.ts` 的注入 mock 覆盖。

## 真实任务 1

命令（日志必须是新文件）：

```sh
/Applications/ChatGPT.app/Contents/Resources/cua_node/bin/node src/cli.ts run \
  --provider anthropic --model deepseek-v4.1-flash-1017 \
  --workspace . --log .local/m4-task1.jsonl \
  --input '读 examples/hello.txt 并告诉我文件内容'
```

省略 `--permissions` / `--max-parallel-tool-calls` / `--read-file-max-bytes`，实际使用内置默认：空 rules、并行不限制、51200 字节。

- 退出码：**0**
- 实测耗时（`/usr/bin/time -p`）：**real 1.68s**
- stdout（原文）：

````text
文件 `examples/hello.txt` 的内容是：

```
Hello LuLuClaw
```

只有这一行，没有其他内容。
````

- stderr：仅 `/usr/bin/time` 的 `real/user/sys`，无错误。
- 事件计数：`session.created=1, queue.enqueued=1, turn.started=1, step.started=2, model.responded=2, permission.checked=1, tool.started=1, tool.finished=1, step.ended=2, turn.ended=1`
- 1 turn / 2 step；step 1 调用 `read_file`（`examples/hello.txt`），权限 `allow`（默认安全工具），结果 `ok`，输出 `Hello LuLuClaw`；step 2 无工具调用，turn `completed`。
- 第一个 `model.responded` 带一个 `read_file` 调用（本轮中间文本为空）；最终文本无 thinking 内容。

## 真实任务 2

命令：

```sh
/Applications/ChatGPT.app/Contents/Resources/cua_node/bin/node src/cli.ts run \
  --provider anthropic --model deepseek-v4.1-flash-1017 \
  --workspace . --log .local/m4-task2.jsonl \
  --input '读 README.md，用三句话说明这个内核有哪些模块'
```

- 退出码：**0**
- 实测耗时：**real 3.72s**
- stdout（原文）：

````text
README.md 描述的 LuLuClaw Agent 内核（M1–M4）大致分四个模块组：

**第一句（基础设施层）**：`types.ts`、`queue.ts`、`cancellation.ts`、`event-log.ts`、`session.ts` 构成内核底座——公共类型与事件联合、纯函数双队列、turn/step 双层 AbortController 取消、串行 JSONL 追加 + fsync 与尾部修复、以及串行提交 / seq / 纯 replay 与恢复计划。

**第二句（编排与宿主层）**：`agent.ts` 是唯一的 turn/step 驱动，配合 `permissions.ts`（首个匹配的三态判定）、`hooks.ts`（`selectTools` / `askPermission` 两个窄钩子）与 `cli.ts`（`run` / `replay` 组装、provider 选择、stdin-jsonl 控制与退出码）把契约串成可运行进程。

**第三句（扩展点与配套）**：`providers/`（`provider.ts` 接口与规范化、确定性 `fake.ts`、M4 的 `anthropic.ts` 兼容端点适配器、`provider-env.ts` 仓库外凭据加载与脱敏）与 `tools/`（`registry.ts` 显式注册与只读步快照、`echo`、`read_file`）是两类显式扩展点，外围还有 `config/`、`examples/`、`tests/`（A01–A17 与适配器无网络测试）和 `docs/`（requirements 契约、m4-integration）。
````

- stderr：仅 `/usr/bin/time` 的 `real/user/sys`，无错误。
- 事件计数与任务 1 相同：`turn.started=1, step.started=2, model.responded=2, permission.checked=1, tool.started=1, tool.finished=1`。
- 1 turn / 2 step；`read_file` 读取 `README.md`，结果 `ok`（5997 字符）；step 2 为纯文本总结，turn `completed`。

## 测试

```sh
/Applications/ChatGPT.app/Contents/Resources/cua_node/bin/node --test tests/agent.test.ts tests/anthropic.test.ts
```

实际结果：**60/60 通过，0 失败**（fake/M1–M3 48 个保持通过；适配器无网络测试 12 个）。完整汇总以测试输出为准。

适配器测试覆盖：消息与工具描述转换、连续 tool_result 合并、thinking/未知块忽略、callId 缺失/重复规范化、AbortSignal 传递与取消、API 错误 status/request id 映射与密钥脱敏、空响应/非法块校验、SDK client 的 baseURL 与 `maxRetries=0`、凭据文件 600 权限校验。

## 安全核对

- `~/.config/luluclaw-agent/provider.env` 本机权限 `-rw-------`；未输出、未复制其值。
- 用环境文件中的实际 API key 扫描 `.local/` 日志、两个任务的 stdout/stderr、仓库跟踪文件：**0 处命中**。
- 事件日志包含 `LULUCLAW_PROVIDER_API_KEY` 字符串是因为任务 2 读取了 README 中的变量名，不包含值。
- 错误消息脱敏由 `redactSecrets` 覆盖已知 key、`Authorization: Bearer`、`sk-*`、`x-api-key`。
- `.local/` 与 `node_modules/` 在 `.gitignore` 中；提交前会再次确认。

## 复现前提

1. 仓库外凭据文件存在且权限不向 group/others 开放，包含上述三个变量。
2. 工作区中存在 `examples/hello.txt` 与 `README.md`。
3. 日志路径必须是新文件；重复运行前删除旧 `.local` 日志或换路径。
4. 命令中不出现密钥；model id 通过 `--model` 传入。

## 剩余问题

- model id 由用户确认（端点不提供模型列表）；若端点变更需更新运行参数，不适配器硬编码。
- 内核接口不暴露 token usage；适配器当前忽略 `usage`。
- 不保留/回传 thinking 块（DeepSeek 兼容端点当前 signature 为空）；只映射 text/tool_use。
- `max_tokens` 默认 32768；可用 CLI `--max-tokens <n>` 覆盖。thinking 会占用输出预算，过大思考仍可能触发 `stop_reason=max_tokens`。
- 无自动重试（契约要求）；瞬时 5xx 会直接映射为 `PROVIDER_ERROR`，需调用方显式重跑。