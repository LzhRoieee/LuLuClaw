<h1 align="center">
  <img src="agent/ui/assets/logo-luluclaw.png" width="100" alt="LuLuClaw 标志"><br>
  LuLuClaw
</h1>

<p align="center"><strong>在浏览器里审阅并批准本地改动。</strong></p>

<p align="center">
  <img src="assets/readme/stack.svg" width="400" alt="TypeScript · Node.js 24+ · SSE · JSONL">
</p>

<p align="center">
  <a href="#核心功能">功能</a> ·
  <a href="#快速启动">启动</a> ·
  <a href="#开发与接口">接口</a> ·
  <a href="ARCHITECTURE.md">架构</a>
</p>

LuLuClaw 是用 TypeScript 和 Node.js 构建的本地 AI Agent。挂载项目后，你可以让它搜索代码、修改文件、运行测试。展开对话里的工具记录，就能核对它读了什么、准备怎么改、命令执行得怎样。

<p align="center">
  <picture>
    <source media="(max-width: 540px)" srcset="assets/readme/task10-input-mobile.png">
    <img src="assets/readme/task10-input.png" width="872" alt="示例会话：LuLuClaw 挂载本地报价表与价格图，调用 mount_directory 后开始读取文件">
  </picture>
</p>

<p align="center"><sub>示例会话 · 挂载本地报价表与两张价格图，生成可运行的花茶核价应用。</sub></p>

**报价表散在 Excel 里，实物图上的价格还要人工核对？** 这个案例把报价表 `报价表—组合花茶(1).xls` 和两张价格实物图挂进工作区，让 LuLuClaw 读取原料与单价、生成价格数据库，最后交付一个能运行的 Flask 核价网页：输入品名和配比，实时算出每包成本和报价。

<p align="center">
  <picture>
    <source media="(max-width: 540px)" srcset="assets/readme/task10-result-mobile.png">
    <img src="assets/readme/task10-result.png" width="872" alt="执行结果：LuLuClaw 完成页面模板、数据提取与测试，显示四个产物检查通过">
  </picture>
</p>
<p align="center"><sub>执行结果 · 56 项自检通过，四个交付文件均标记“检查通过”。</sub></p>

## 核心功能

| 能力 | 在项目里怎么用 |
| --- | --- |
| **工作区** | 浏览文件树、预览文本，按文件名或内容搜索。按需挂载允许范围内的项目目录。 |
| **工具授权** | 核对编辑参数和 Shell 命令后再放行。展开工具组，查看每次调用的权限决定与结果。 |
| **流式对话** | 通过 SSE 逐段显示回复。运行中发送的补充要求会排到下一步，也可以停止本轮。 |
| **模型切换** | 输入框旁可选 Flash 1017 或 Pro。✓ 标出当前选择，与当前会话模型不同时，下次发送会新建会话。 |
| **长对话** | 长工具输出先做预览，接近上下文上限时压缩旧记录。需要原文时可用 `history_query` 回查当前会话。 |
| **回放与恢复** | 回放只读 JSONL 日志。恢复会补齐中断状态，再处理待办输入，避免自动重做结果未知的写入。 |

## 快速启动

准备 **Node.js 24+、npm 和 Bash**。下面的命令在 macOS 验证过。直接运行 TypeScript，无需前端构建、数据库或额外的 MCP 服务。首次安装需联网或有完整 npm 缓存。

### 1. 安装依赖

从项目根目录执行。后续命令都在 **`agent/`** 下运行。

```sh
cd agent
node --version
npm --version
npm ci --ignore-scripts --no-audit --no-fund
```

### 2. 登录本地账号

首次启动会自动生成两个账号（scrypt 哈希写入 `config/users.json`，权限 0600）：

| 账号 | 口令 | 权限 |
| --- | --- | --- |
| `admin` | `123` | 管理员，全部功能 |
| `user` | `123` | 普通用户，不显示后台，需要自己配置模型服务 |

打开网页后用其中一种账号登录即可，网页没有自助注册入口。默认口令只适用于本机演示，公开部署前务必修改或停用这两个账号。

想用自己的账号：先删除 `config/users.json`，再运行初始化脚本（口令至少 12 位，输入不回显）：

```sh
bash -c '
  read -rs -p "本地口令 " pass || exit 1
  printf "\n" >&2
  printf "%s" "$pass" | node scripts/init-user.mjs localuser
'
```

[初始化脚本](agent/scripts/init-user.mjs) 写入带盐的 scrypt 哈希；已有账号文件不会被覆盖。

### 3. 启动网页

先用空工作区和独立日志目录。端口 `0` 让系统选择空闲端口。

```sh
mkdir -p .local/workspace .local/mounts
LULUCLAW_MOUNT_ROOTS="$PWD/.local/mounts" node ui/server.ts \
  --host 127.0.0.1 --port 0 \
  --workspace .local/workspace \
  --mounts-root .local/mounts \
  --log-dir .local/logs
```

打开终端 `LuLuClaw UI listening on` 后的完整地址。输入刚创建的账号和口令，勾选同意框后登录。协议和隐私政策入口目前为占位。**按 Ctrl+C 停服**。省略 `--port` 时默认地址为 `http://127.0.0.1:8787`。

### 4. 连接模型，打开项目

- **连接模型**　首次登录尚未配置时会弹出“连接模型服务”。点“稍后”可以先看界面，之后从模型菜单打开“配置服务…”。填写可信服务商的 HTTPS Base URL 和 API Key，选择 **DeepSeek V4.1 Flash 1017** 或 **DeepSeek V4 Pro**，点“保存并继续”。如果弹窗由发送触发，保存后会立即发送草稿，可能计费。
- **选择项目**　把不含敏感信息的项目副本放进 `.local/mounts/` 的一级子目录，再从侧栏工作区选择它。上面的启动命令把工具挂载白名单也限定在这个目录。
- **试一句**　“找到运费计算逻辑和对应测试，列出哪些金额会触发免邮。先别修改文件。”

网页实际使用 [Anthropic Messages](agent/src/providers/anthropic.ts)。只有 OpenAI Chat Completions 接口的服务无法直接使用。网页不探测远端模型列表，保存成功也不代表远端鉴权成功。

<details>
<summary><strong>配置优先级与常见错误</strong></summary>

- 网页优先读当前账号的[个人配置](agent/ui/provider-config.ts)。普通用户不使用全局配置，仅管理员在无个人配置时可回退到全局。菜单选择优先于已存默认值，切换不会改写默认值。旧配置中不再支持的模型名会在读取时回退至 Flash 1017。
- 网页仅接受 `deepseek-v4.1-flash-1017` 和 `deepseek-v4-pro`。遇到 `PROVIDER_MODEL_INVALID` 时重新选择。遇到 401 或 404 时核对权限、Messages 根地址和模型可用性。流式不兼容时可在启动命令前加 `LULUCLAW_UI_STREAM=off`。
- CLI 真实生成用 `--provider anthropic`，不读网页个人配置。`--model` 优先于[模型环境变量](agent/src/cli.ts)，恢复真实会话也要指定模型。
- 全局配置优先读取协议（`anthropic`）、服务地址和 API Key 三个环境变量。三项不全时，整组读取用户目录中的 `provider.env`。具体路径与变量名见 [provider-env.ts](agent/src/providers/provider-env.ts)。文件每行一个 `变量名=值`，权限设为 0600。

</details>

## 实际案例：花茶核价 Web 应用

任务来自一份真实报价表：里面是花茶原料的品名与单价，另有两张价格实物图。要求读取报价表、构建价格数据库，并交付一个能运行的 Flask 网页，输入品名和配比就实时算出组合花茶价格。

```text
请基于上传的报价表 `报价表—组合花茶(1).xls` 和两张价格实物图（price-1.jpg、price-2.jpg），
开发一个花茶核价的 Web 应用……
- 后端主程序保存为 run_outputs/pricing-app/app.py
- 网页模板保存为 run_outputs/pricing-app/templates/index.html
- 价格数据库保存为 run_outputs/pricing-app/data.json
- 项目说明保存为 run_outputs/pricing-app/README.md
```

执行时先把本地目录挂进工作区，再读取表格和图片、提取价格、生成应用并自测：

<p align="center"><img src="assets/readme/task10-mount.png" width="300" alt="工作区侧栏显示 task10-demo 已挂载，展开 uploads 可见报价表和两张价格图"></p>
<p align="center"><sub>工作区挂载 · task10-demo 里的报价表与价格图直接可读。</sub></p>

最终交付：

- `app.py`：Flask 后端，价格计算与配比逻辑
- `templates/index.html`：核价页面
- `data.json`：从报价表提取的原料品名与单价
- `README.md`：启动与使用说明
- 自检 56 项全部通过，四个产物状态均为“检查通过”

[查看生成的 README →](examples/case-tea-pricing-README.md)

## 权限与隐私

> **只在可信机器上单人使用，保持回环监听。** 登录会按账号过滤会话，但进程和主机权限仍然共享。Shell 通过 `/bin/sh -c` 执行，继承环境变量，可以越过工作区。这里没有操作系统沙箱。

- 默认空规则下，读取和搜索通常直接放行，写入、挂载、执行命令和网页抓取需要询问。网页“完全访问”会自动同意询问，CLI 没有审批窗口，询问会被拒绝。
- 文件内容、工具结果和附件可能发给模型服务。日志可包含正文和绝对路径。个人模型密钥以明文保存在 `~/.lulucaw/provider/`，文件权限为 0600。不要分享该目录、日志、`config/users.json` 或首次启动生成的 `config/auth-secret`。

## 开发与接口

在 `agent/` 执行 `npm test`。测试使用临时目录、模拟响应和本机回环服务，无需真实模型。建议在没有全局模型变量的环境中运行。

| 入口 | 用途 |
| --- | --- |
| [网页服务](agent/ui/server.ts) | 登录后用 `POST /api/session` 新建或恢复会话，`POST /api/input` 提交输入，`POST /api/cancel` 取消。 |
| [浏览器客户端](agent/ui/index.html) | 订阅 `GET /api/events`。临时的 `model-delta` 用于流式显示，已提交的 `kernel` 事件用于还原会话。 |
| [CLI](agent/src/cli.ts) · [执行循环](agent/src/agent.ts) · [工具注册](agent/src/tools/builtins.ts) | 跟踪一次输入怎样变成工具调用、授权决定和最终答复。 |

**[查看架构与时序图 →](ARCHITECTURE.md)**　从一次读文件请求追踪上下文预算、执行控制、日志回放与中断恢复。

## 许可证

MIT License，见 [LICENSE](LICENSE)。
