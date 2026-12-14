# 工具集（LuLuClaw Agent）

日期：2026-12-11。工具实现遵循现有 `Tool` 接口（`name` / `description` / `inputSchema` / `dangerous` / `validate` / `execute`），提示词与实现同目录 `.txt`，由 `src/tools/builtins.ts` 一次性注册；每步工具快照语义未变。路径工具共用 `src/tools/paths.ts` 的工作区边界检查。

## 注册与默认权限

`createBuiltinTools()` 注册 14 个工具。内置权限 `rules=[]` 时：

- `dangerous=false`：默认 **allow**（echo、read_file、ls、glob、grep、list_mount_candidates）。
- `dangerous=true`：默认 **ask**（write、edit、multiedit、apply_patch、mount_directory、bash、webfetch）。
- UI 已接入 `askPermission`：SSE 推送 `permission-request`，页面弹窗显示工具名、危险标记、callId 与参数摘要，提供「允许一次 / 拒绝」；只对当前请求 ID/callId 生效，不缓存。内核仍写入既有 `permission.resolved`（`hook_allow` / `hook_deny`）。
- CLI 未注入 ask 钩子，因此危险工具在 CLI 默认策略下会被拒绝；需要时通过权限文件显式 allow。

**默认权限建议**：保留空 rules，让 UI 对危险工具逐个 ask；CLI 只在明确需要时添加精确 allow（例如 `{"tool":"write","action":"allow"}`），不要为了省事加 `{"tool":"*","action":"allow"}`，尤其不要全局放行 `bash`。`bash` 无沙箱，websearch 等外部服务未集成。

## 已集成工具

| 工具 | 参数 | 边界 / 行为 | dangerous | 上限与截断 |
| --- | --- | --- | --- | --- |
| `echo` | `{text:string}` | 严格单字段；原样返回；无网络/文件 | false | 无额外截断 |
| `read_file` | `{path:string}` | workspace 或会话挂载根内的普通 UTF-8 文件；拒绝目录/符号链接/越界/非法 UTF-8/NUL | false | `readFileMaxBytes`（默认 51200），超限失败不截断 |
| `ls` | `{path?, depth?, limit?}` | 相对 workspace 或 workspace/挂载根的绝对路径；目录在前；忽略 `node_modules/.git/.local`；符号链接只展示不跟随 | false | depth 1–10（默认 1），limit 1–1000（默认 200）；超出标注截断 |
| `glob` | `{pattern, limit?}` | Node 实现；支持 `*`、`**`、`?`；模式相对每个搜索根，拒绝绝对路径与 `..`；遍历 workspace 与会话挂载根 | false | limit 1–1000（默认 200）；超出/遍历上限标注截断 |
| `grep` | `{pattern, include?, limit?}` | 正则搜索；`include` 为 glob；跳过二进制、非法 UTF-8、>1MB 文件；忽略同名目录 | false | 默认 100（1–500）；单行显示 500 字符；超出标注截断 |
| `write` | `{path, content}` | 整文件写入；自动创建父目录；拒绝目录/符号链接/越界；临时文件 + rename | true | 内容 ≤512KB；返回字节数 |
| `edit` | `{path, oldString, newString}` | 精确替换；oldString 必须唯一，否则报错并给出出现次数；原子写 | true | 目标文件 ≤4MB；临时文件 + rename |
| `multiedit` | `{path, edits:[{oldString,newString}]}` | 顺序替换；每一步都要求唯一；全部校验通过才写 | true | 目标文件 ≤4MB；任一失败整体不落盘 |
| `apply_patch` | `{patch}` | 标准 unified diff 最小集：更新/简单新增，多文件、多 hunk；拒绝删除/重命名/二进制/引号路径/越界；解析或上下文失败整体不落盘（写阶段多文件可能部分完成）；不精确保留 `\ No newline` 标记 | true | 单文件读取 ≤4MB；不支持 `*** Begin Patch` 风格 |
| `mount_directory` | `{path:string}` | 把白名单根内的真实目录挂载到当前会话；realpath 后必须仍在根内；拒绝 `/`、`~`、含 `..`、非目录与 symlink 越界；重复挂载幂等，提交 `mount.added{path}` | true | 白名单来自 `config/mount-roots.json` 或 `LULUCLAW_MOUNT_ROOTS`；工具返回 canonical path |
| `list_mount_candidates` | `{}` | 列出白名单根及一级目录（名称 + 绝对路径），不读文件内容；用于先找路径再挂载 | false | 最多 80 项 |
| `bash` | `{command, timeoutMs?}` | `/bin/sh -c`，cwd 固定 workspace；进程组终止；非零退出码作为工具错误 | true | 默认 30s、最大 120s；stdout/stderr 各 16KB，标注截断 |
| `webfetch` | `{url}` | 仅 http/https；拒绝 localhost/回环/私网/链路本地/元数据/组播等非公网地址（含重定向与 DNS 结果）；HTML 粗转文本 | true | 20s 超时；响应 ≤1MB；文本输出 ≤500k 字符；不支持二进制 |

注意：若本机代理/DNS 把公网域名解析到私网或保留地址，`webfetch` 会按 SSRF 策略拒绝；这是预期安全行为。本机实测 `example.com` 被解析到 `198.18.0.0/15` 保留段，因此被拦截。

### 统一路径边界

所有路径工具复用 `paths.ts`：

1. 相对路径基于 canonical workspace；绝对路径必须位于 workspace 或已挂载的会话 root 内。
2. 先做词法包含检查，再逐段 `lstat`，拒绝任一符号链接组件；存在文件做 realpath 复核。
3. 写入拒绝目录与符号链接；缺失路径的现有祖先必须是普通目录。
4. 原子写使用同目录临时文件、fsync 后 rename。
5. `glob`/`grep` 会同时遍历 workspace 与 `session.mounts`；workspace 内仍显示相对路径，挂载文件显示绝对路径。
6. 这是工具边界，不是抵抗恶意本地进程持续替换文件的 OS 沙箱。

## 无沙箱警告

`bash` **没有沙箱**。命令以当前用户权限运行，可以读取/修改 workspace 之外的文件、访问网络、启动其它进程。它标记为 `dangerous=true`，默认 ask，只在用户明确批准后执行。不要把 UI 暴露到公网。

## 未集成（延后）

| 工具 | 原因 |
| --- | --- |
| `websearch` | 依赖百度 API 配置与密钥，未提供凭据约定 |
| `codesearch` | 依赖 Exa MCP 外部服务 |
| `lsp` | 需要语言服务器进程与协议管理 |
| `task` | 需要子 Agent 架构，本期明确不做 |
| `skill` / `memory_search` | 需要技能与记忆系统 |
| `todo` / `question` / `plan_*` | 需要会话级 UI 状态与交互协议 |
| `media` / `external-directory` / `scheduler` / `batch` | 平台、外部目录、并发或调度架构相关；`batch` 的并行能力已由现有「同一步多个工具调用」覆盖 |

## 示例

```sh
# fake provider 只用于确定性链路；危险工具在 CLI 默认 ask 会被拒绝，
# 除非权限文件显式 allow。
$NODE src/cli.ts run --provider fake --workspace . --log .local/tools.jsonl \
  --permissions config/permissions-allow.json --input 'read:README.md'
```

UI 中使用真实模型时，模型调用 `write`/`edit`/`bash` 等会弹出审批框；批准仅影响当前请求。

## 实测记录

2026-12-11 用真实模型 `deepseek-v4.1-flash-1017` 在临时 workspace 跑通 `grep` → `read_file` → `edit`：只有 edit 触发 ask，审批 `hook_allow`；turn completed、4 steps、real 3.74s；`demo.txt` 从 `foo\nkeep` 变为 `bar\nkeep`。临时 workspace 与日志已清理；

## 测试

```sh
$NODE --test tests/tools.test.ts
```

覆盖参数校验、工作区越界、符号链接、目录/文件类型、截断、默认 ask、mount 白名单/幂等/非目录/`..` 拒绝、list_mount_candidates、挂载根内 read/ls/glob/grep/write/edit、挂载事件重放与恢复、bash 超时/取消、webfetch 私网/元数据拒绝、HTML 转文本、patch 冲突与整体不落盘。UI 审批由 `tests/ui.test.ts` 覆盖（未批准不执行、允许执行一次、拒绝记录 denied、第二次重新询问）。


## 模型服务配置

模型服务不是工具，但会决定 Agent 使用哪个 provider：

- 每用户配置保存到 `~/.lulucaw/provider/<username>.json`（0600），内容 `{baseUrl, apiKey, model}`；普通用户名直接映射文件名，非常规用户名使用 SHA-256 前缀避免路径注入。
- 全局回退只对 `role=admin` 生效：admin 无个人配置时读取 `LULUCLAW_PROVIDER_PROTOCOL/BASE_URL/API_KEY` 或 `~/.config/luluclaw-agent/provider.env`；该文件必须 0600。`role=user` 只能使用自己的 `~/.lulucaw/provider/<username>.json`，没有时返回未配置，不回退全局 key。
- 保存时 model 只允许 `deepseek-v4.1-flash-1017` 或 `deepseek-v4-pro`，其他值 400；旧配置中的 `deepseek-v4.1-flash`/手填值读取时归一为 1017。全局 env 的 model 不在两项内也归一为 1017。
- `POST /api/provider/probe` 仍保留为兼容端点（`{base}/models`，404 时最多补一次 `/v1/models`，10s 超时、1MB 响应上限），但配置框不再调用；拒绝 http(s) 之外、本机/内网/169.254.169.254 等地址。
- API Key 只用于构造 provider 的 Authorization；不写事件日志、SSE、stdout/stderr 或任何错误响应。`GET /api/provider` 最多返回首尾掩码。
- 保存使用同目录临时文件、`0600` + rename；provider 按当前登录用户名在创建/恢复会话时解析。

测试：`tests/provider.test.ts` 覆盖 URL/SSRF 校验、probe 成功、`/v1` 回退、401、404、超时、每用户隔离、0600 持久化、GET 掩码、固定两项模型、旧 model 归一、非法 model 拒绝、admin 全局 env 回退、user 无全局回退与 user 配置优先；`tests/ui.test.ts` 覆盖 HTTP 端点。
