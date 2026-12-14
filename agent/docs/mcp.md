# LocalMCP 连接（P0）

日期：2026-12-12。目标：让网页端 LuLuClaw agent 通过 **MCP 客户端**调用用户电脑上的
LocalMCP 工具。LuLuClaw 不运行 LocalMCP 本体，只连接用户提供的 Connector URL。

> LocalMCP 是独立第三方项目：<https://github.com/ssesweb/local-mcp>。本文只描述接入方式，
> 不对其代码或权限模型作安全背书。

## 1. 工作方式

```text
Browser (LuLuClaw UI)
  → ui/server.ts (MCP client, Streamable HTTP JSON-RPC)
  → LocalMCP Connector URL (HTTPS, 含 secret)
  → 用户电脑上的 LocalMCP / 本地工具
```

- 传输：Streamable HTTP，JSON-RPC 2.0 `POST`。
- 请求头：`Accept: application/json, text/event-stream`。
- 初始化：`initialize` → `notifications/initialized` → `tools/list` → `tools/call`。
- 若服务端返回 `Mcp-Session-Id`，后续请求自动携带；否则按无状态处理。
- 超时：initialize / tools-list 30 秒，tools-call 120 秒；取消 turn/step 时中止请求。
- 新会话会把当前连接器的工具重新注册到新 registry；断开时从当前 registry 注销。

## 2. 准备 LocalMCP

1. 按 LocalMCP 项目文档安装桌面端或 CLI（`npm i -g localmcp-cli`）。
2. 启动 LocalMCP，打开 App，点击 Ring，复制 **Connector URL**。
3. URL 中含有 `secret-key` 一类密钥；把它当作密码，不要发群、不要截图、不要提交。

## 3. 在网页端连接

1. 打开 LuLuClaw UI：`http://127.0.0.1:8787`。
2. 左侧栏点击 **连接我的电脑**（已连接时右上角会显示 `本机已连接 · N 个工具`）。
3. 把 Connector URL 粘贴到密码输入框；可点「显示」核对，但不要在共享屏幕时显示。
4. 点击 **连接**。成功后弹窗显示：
   - 设备 host（不含完整 URL）
   - 工具数量
   - 工具名与「危险」标记
   - 工具权限说明
5. 关闭弹窗即可在聊天中使用这些工具。危险工具仍走现有权限弹窗；完全访问模式自动允许。

URL 只保存在当前服务内存和当前输入框，**不写入 localStorage、不写事件日志、不出现在错误信息**。
刷新页面或重启服务后需要重新连接（P0 不做自动重连）。

## 4. 工具映射

原名 `foo-bar` 会变成 `mcp_foo_bar`；非 `[a-z0-9_]` 字符替换为 `_`，冲突时追加 `_2`、`_3`。
description 前缀为 `[LocalMCP] `；`inputSchema` 原样透传给模型。

危险等级：

| 工具名 | dangerous |
| --- | --- |
| `list_directory` | false |
| `read_file` | false |
| `search_files` | false |
| `computer_status` | false |
| `get_file_info` | false |
| 其它（write/edit/apply_patch/shell/terminal/transfer/进程控制等） | true |
| 未知工具 | true（默认保守） |

工具执行返回：

- `content[].type === 'text'`：文本拼接；多段用换行分隔。
- `image` → `[image]`；`resource` → `[resource]`；其它类型 → `[<type>]`。
- `isError: true`：作为 `MCP_TOOL_ERROR` 工具错误结果交给内核。
- 输出超过 64 KB 时截断，并附 `[truncated: output exceeded 64KB]`。

## 5. HTTP API

### `GET /api/connector`

```json
{
  "connected": true,
  "host": "xxxx.trycloudflare.com",
  "toolCount": 2,
  "tools": [
    { "name": "mcp_read_file", "dangerous": false },
    { "name": "mcp_shell", "dangerous": true }
  ]
}
```

永不返回完整 URL、路径或 query secret。未连接时为 `connected:false`、`host:null`、空列表。

### `POST /api/connector`

请求：

```json
{ "url": "https://xxxx.trycloudflare.com/mcp?secret-key=..." }
```

- 成功：200，返回与 GET 相同结构。
- URL 非法：400 `INVALID_CONNECTOR_URL`。
- 连接/初始化失败：502 `MCP_CONNECT_FAILED`，错误信息已脱敏。
- 成功后广播 SSE `connector` 事件，并替换旧连接器（先注销旧工具，再注册新工具）。

URL 校验：

- 必须是 `https:`；带 userinfo（`user:pass@`）拒绝。
- 拒绝字面量回环/私网/链路本地/组播地址（IPv4/IPv6），防止 SSRF。
- 仅测试/本机开发可用 `LULUCLAW_ALLOW_LOCAL_MCP=1` 放行 localhost/loopback 的 `http:`。
- 不跟随重定向（`redirect: 'error'`）。

### `DELETE /api/connector`

注销工具、关闭客户端、清空内存状态，广播 SSE。

## 6. UI 状态

- 侧栏：`连接我的电脑`。
- 弹窗：密码形式 URL、显示/隐藏、连接/断开、host、工具数量、工具列表、危险标记。
- 顶栏：连接后显示 `本机已连接 · N 个工具`；点击回到弹窗。
- 错误只显示服务端脱敏后的消息；输入框内容在失败后保留，便于修正，但不会持久化。

## 7. P0 限制

- 单用户、单会话；连接器状态属于当前 UI 服务，不跨进程/多实例共享。
- 不自动重连；页面刷新后重新连接。
- URL 仅内存保存；服务重启即丢失。
- 不做 OAuth；授权以 LocalMCP 的 Connector URL 和其自身权限模型为准。
- 不代理 LocalMCP 的远程工作台或隧道管理；只做 MCP 工具桥接。
- LocalMCP 的工具可能读写本机文件、执行 shell；LuLuClaw 的 dangerous 标记只是第二道提示，
  不能替代 LocalMCP 自身的权限控制。

## 8. 安全建议

- 只连接自己信任的 LocalMCP 实例。
- 不要把 Connector URL 发到聊天、日志、截图或工单。
- 在 LocalMCP 中尽量限制可访问目录；不要授予整个 home 目录。
- 发现 URL 泄露后立即在 LocalMCP 中撤销/轮换链接。
- 公网 UI 部署时，连接器 URL 经 Basic Auth 后的浏览器提交；仍应只在可信会话中使用。
- 连接失败的错误已去除完整 URL、路径和 query secret；不要把原始 URL 补进日志。

## 9. 测试

`tests/tools.test.ts`：

- URL 校验（http、userinfo、loopback/私网/链路本地、localhost 开关）
- mock MCP：initialize / notifications / tools-list / tools-call（JSON 与 SSE）
- `Mcp-Session-Id`、`MCP-Protocol-Version`、`Accept`
- 401 错误脱敏、超时、AbortSignal
- 工具名 sanitize/冲突、dangerous 映射、isError、图片/资源占位、64KB 截断

`tests/ui.test.ts`：

- GET/POST/DELETE `/api/connector`
- 连接/断开 SSE 广播
- 新会话注册工具并通过 agent 实际调用
- 失败连接不泄露 URL/secret
- UI 静态控件断言

运行：

```sh
cd agent
/Applications/ChatGPT.app/Contents/Resources/cua_node/bin/node \
  --test tests/agent.test.ts tests/anthropic.test.ts tests/ui.test.ts tests/tools.test.ts
```

## 10. 排错

- `INVALID_CONNECTOR_URL`：检查协议、是否带 `user:pass@`、host 是否为私网 IP。
- `MCP_CONNECT_FAILED: HTTP 401`：URL 过期/错误，或 LocalMCP 未启动。
- `MCP_CONNECT_FAILED: ... timed out`：本地服务未响应、隧道断开或网络被代理拦截。
- 工具列表为空：LocalMCP 未暴露工具，或 `tools/list` 返回空。
- 工具调用报 `MCP_TOOL_ERROR`：LocalMCP 自身返回 `isError: true`，按其返回文本排查。
- 危险工具没有弹窗：可能是完全访问模式；或在 LocalMCP 侧已授权。