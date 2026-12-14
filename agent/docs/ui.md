# 本地可视化壳（M5，范围例外）

日期：2026-12-11。需求 §1 原写“不做前端、后端服务、HTTP/RPC 层”；本次按用户明确要求新增一个**仅本地**的可视化壳。它不改变内核契约、事件格式、单驱动模型、工具/权限语义或既有 CLI 行为。

## 启动

```sh
/Applications/ChatGPT.app/Contents/Resources/cua_node/bin/node ui/server.ts
```

默认：

- 地址：`http://127.0.0.1:8787`
- 默认 scratch 工作区：`~/.lulucaw/workspace`（自动创建；`--workspace` 可覆盖）。
- 默认挂载根：`~/.lulucaw/mounts`（自动创建；`--mounts-root` 可覆盖）。
- 会话日志目录：默认 `<workspace>/../运行结果与日志中心`（启动时 `mkdir -p`，日志直接为 `<name>.jsonl`）
- 运行产物：历史 `run_outputs/` 下的非 `sessions` 产物会复制到 `运行结果与日志中心/artifacts/`（保留结构）；整个 `运行结果与日志中心/` 被仓库根 `.gitignore` 忽略，不进 git。
- 页面：`ui/index.html`（单文件，内联 CSS/JS，无 CDN、无框架）与 `ui/login.html`（未登录入口）

可选参数：

```sh
$NODE ui/server.ts --port 8788 --host 127.0.0.1 \
  --workspace /path/to/workspace --log-dir /path/to/logs \
  --allowed-hosts bjm1.duckdns.org,bjm2.duckdns.org
```

- `--port`：0–65535；0 表示由系统分配（测试用）。默认 8787。
- `--host`：监听地址；默认 `127.0.0.1`。容器内使用 `0.0.0.0`（见 `deploy/`）。
- `--workspace`：默认 scratch 工作区；默认 `~/.lulucaw/workspace`。
- `--mounts-root`：可挂载目录根；默认 `~/.lulucaw/mounts`。网页只能选择该根下的一级子目录。
- `--log-dir`：会话日志目录；默认 `<workspace>/../运行结果与日志中心`。
- `--allowed-hosts`：逗号分隔的允许 Host 列表；也可用环境变量 `LULUCLAW_ALLOWED_HOSTS`。默认只允许 loopback Host。请求 `Host` 必须属于该列表或 loopback；带 `Origin` 的写请求要求 Origin 与 Host 同源（http/https）且主机在允许列表内。
- 迁移：启动时若 `<workspace>/run_outputs/sessions/` 或 `<workspace>/.local/ui/` 存在，会将其中的 `*.jsonl` 复制到新日志目录；目标同名文件不覆盖（`COPYFILE_EXCL`），旧文件保留。`<workspace>/run_outputs/` 下除 `sessions/` 外的文件/目录会复制到 `<log-dir>/artifacts/`（保留结构），同样不覆盖旧文件。
- 停止：Ctrl+C（SIGINT/SIGTERM 会关闭 SSE、取消活动 turn、关闭日志后退出）。

公网部署配置未随开源仓库发布，请自行配置 HTTPS 与认证。

## 登录与认证

服务端默认启用应用层账密认证（`ui/auth.ts`）：

- 未登录访问 `/` 或其他页面 → `302 /login`；未登录访问 `/api/*`（包括 SSE）→ `401 AUTH_REQUIRED`。
- `/login`、`/login.html`、`/api/login`、`/favicon.ico` 公开；登录后访问 `/login` → `302 /`。
- 账号文件：`config/users.json`，格式 `{"users":[{"username":"admin","passwordHash":"scrypt$...","role":"admin"}]}`；`role` 为 `admin|user`，缺省按 `user`。仓库只提交 `config/users.example.json`，真实文件被 `.gitignore` 忽略。
- **首次启动自动创建（仅回环）**：绑定 `127.0.0.1` / `::1` / `localhost` 且文件不存在时生成 `admin` / `123`（role=admin）与 `user` / `123`（role=user），复用 scrypt 哈希写入 0600，并在 stderr 打印一行默认口令警告；绑定非回环地址且文件缺失时启动失败 `AUTH_DEFAULT_ACCOUNTS_DISABLED`，需先用 init-user 创建账号。已有文件绝不覆盖；损坏仍报 `AUTH_USERS_INVALID`。默认口令仅用于本机演示，公网部署前必须修改或停用。
- 方式二（可选）：删除 `config/users.json` 后，用 `read -s` 读取口令并执行 `LULUCLAW_NEW_USER_PASSWORD="$PASSWORD" node scripts/init-user.mjs alice admin`；口令至少 12 位，脚本写入 scrypt 哈希并保持 0600。
- 角色：cookie payload 为 `{u,role,exp}`；`GET /api/me` 返回 `{username,role}`。`role=user` 时侧栏「发现」、顶部「工作」分段、右上角后台图标、账号菜单「设置」全部隐藏，`GET /api/state` 返回 `403 FORBIDDEN`；聊天、工作区、连接我的电脑（输入框 + 菜单）仍可用。`role=admin` 保持后台入口。
- Cookie：`luluclaw_session`，值为 `base64url(payload).HMAC-SHA256`，payload `{u,role,exp}`；`HttpOnly; SameSite=Lax; Path=/; Max-Age=604800`。`X-Forwarded-Proto: https`、`LULUCLAW_SECURE_COOKIE=1` 或 `secureCookie` 选项下加 `Secure`。
- 签名密钥：优先 `LULUCLAW_AUTH_SECRET`；否则首次启动生成 `config/auth-secret`（0600）。该文件被 `.gitignore` 忽略，不要提交或泄露。
- 登录失败限流：按 IP + 用户名，15 分钟内最多 5 次失败；第 6 次返回 `429 RATE_LIMITED` 与 `Retry-After`；登录成功清零。账号不存在与密码错误返回同一 `401 INVALID_CREDENTIALS`。
- 退出：侧栏用户卡显示当前用户名与「本地版」，点击卡片/设置图标打开账号菜单，点击「退出登录」POST `/api/logout` 后回 `/login`。
- **未实现**：短信验证码、邮箱验证码、注册/扫码/快捷登录（邀请制，已记为 item 37）。
- 公网部署时 Caddy 目前还有一层 Basic Auth，加上应用登录会变成双重登录。建议在确认应用登录可用后移除 Caddy `basic_auth` 段（只改部署配置；本仓库部署文件未自动修改），并确保应用仍只经 HTTPS 暴露。
- 测试/宿主嵌入可用 `auth: false` 关闭，仅供测试；生产默认开启。
- Docker/只读根部署：不要把 `config/users.json` 或 `auth-secret` 打进镜像；应只读挂载用户文件，并通过 `LULUCLAW_AUTH_SECRET` 或可写的 secret 路径提供密钥。部署文件本次未改，具体挂载需结合现有 `deploy/` 方案调整。

## 布局（v16 WorkBuddy 风格）

WorkBuddy 风格的本地主界面，保留全部既有聊天/审批/后台/LocalMCP 功能：

- **左侧栏**（`clamp(280px, 18vw, 300px)`，浅暖灰）：顶部为品牌 Logo + 名称 + SSE 状态点，右侧侧栏收起与搜索图标；`+ 新建任务` 整行浅灰圆角按钮；导航项为 `工作区` 与 `发现`（发现仅 admin，打开后台管理）；`最近` 会话列表显示标题 + 相对时间（刚刚 / N 分钟前 / N 小时前 / 日期），当前会话高亮。会话条目固定 `flex: 0 0 auto; min-height: 36px`，列表滚动。`连接我的电脑` 不再占侧栏，只保留在输入框 `+` 菜单与已连接后的顶栏状态 chip。
- **工作区树**：可折叠分组；挂载卡片只显示名称与「已挂载」状态，无圆形文件夹 logo、无「使用」按钮。点击任一挂载卡片即切换会话工作区并直接展开该目录文件树；当前挂载高亮。agent 通过 `mount_directory` 挂载的目录以「会话挂载」根并列显示，点击展开，支持搜索/筛选/文件预览；`mount.added` / `mount.removed` 事件到达时自动刷新。
- **底部用户卡**：`logo-user` + 当前用户名 + 「本地版」；点击卡片或设置图标打开账号菜单。认证关闭的测试环境仍显示「本地用户」。
- **主区顶部**：左侧展开按钮（侧栏收起时）、居中 `聊天` / `工作` 分段、右侧 LocalMCP 状态胶囊与后台图标；`工作`/`发现` 打开后台管理。
- **空状态**：居中大标题「**噜噜，我帮你**」（桌面 28px；≤900px 20px、≤760px 22px，粗体、字距略紧，距顶部约 14vh）；没有分类 chips、没有吉祥物图片。
- **输入区**：空状态为大输入卡片 `min(760px, calc(100% - 48px))`、圆角 22px、1px 浅边框、轻微阴影、最小高度 120px；文字区 15px/1.6、内边距 14px 16px 12px；底部左侧 `+`（新建任务/连接我的电脑/选择图片）与小号权限胶囊，右侧模型名与黑色圆形发送按钮（48px，白色纸飞机）。聊天态收回到常规高度（约 64px、圆角 24px），发送按钮保持黑色圆形。输入框上方可显示待发送图片缩略图；输入框下方仍保留 `#composer-status` 中性提示。
- **消息区**：用户消息右对齐浅灰气泡，图片以缩略图显示在文字上方，点击打开全屏 lightbox；助手回复左对齐，正文 Markdown；工具/权限事件仍合并为可折叠组，保留审批弹窗与完全访问提示。聊天态消息列与输入框同为 `min(1000px, 72vw, 100%)` 居中，头像/正文与输入框左边缘对齐；`.composer` 顶部只留 4px、`.messages` 底部留 4px，消息与输入框之间不再有大块空白。
- **视觉**：白色主区、暖灰侧栏；系统字体；内联 CSS/JS，无 CDN/框架；`logo-lulu` / `logo-user` 由 `/assets/*.svg` 提供。
- **主题**：默认跟随 `prefers-color-scheme`；账号菜单「外观」可切换并持久化到 localStorage（`luluclaw.theme` = `light|dark`），显式选择会覆盖系统；再次打开菜单显示当前选择。

### 账号菜单

点击底部用户卡打开，包含：

- 头像、用户名、套餐「本地版」；套餐「本地版」与积分余额。
- 积分余额优先显示当前会话 `model.responded.usage` 的输入+输出 token 合计；没有 usage 时显示 `—`。
- `设置` 打开后台管理；`外观` 在浅色/深色间切换并持久化；`意见反馈` 显示中性提示（可发送邮件至 `feedback@luluclaw.local`）；`退出登录` 调用 `/api/logout` 后回登录页。

### 工作区（侧栏树形）

默认**不再把项目目录当工作区**；启动 workspace 是 `~/.lulucaw/workspace`（Docker `/data/workspace`），用户通过挂载根选择实际目录。

- 侧栏「工作区」是**可折叠分组**，默认收起；点分组头展开/收起，状态在本次页面会话内保留。不是右侧面板/弹窗/遮罩。
- 分组头：折叠箭头 + 粗体「工作区」+ 搜索、筛选、新建文件夹图标。
- 挂载行：只显示挂载名与副标题（当前挂载显示「N 个文件 · 已挂载」/「空目录 · 已挂载」；无会话显示「未选择挂载」）；**无圆形文件夹 logo、无「使用」按钮**。点击任一挂载行即切换当前工作区并直接加载/展开该目录文件树；当前挂载高亮。
- 会话挂载根：`session.mounts`（agent 通过 `mount_directory` 添加）与固定挂载行并列显示为「会话挂载」；点击展开，懒加载 `/api/workspace?path=<absolute>`，支持同一套搜索/筛选/文件预览。收到 `mount.added` / `mount.removed` 时自动刷新树。
- 目录/文件行：缩进 24px，目录带展开箭头+文件夹图标，文件带文件图标；名称与灰色修改时间；目录懒加载 `/api/workspace?path=`，展开状态按路径记住。
- 搜索过滤当前树；筛选在「仅目录 / 全部」间切换；加号显示内联新文件夹输入并调用 `POST /api/mounts`。
- 点击文件把主区切换为**内联只读预览**（顶部相对路径 + 返回对话），不弹窗/不遮罩；沿用 256KB/二进制提示。
- 移动端树在侧栏内全宽展开；预览占满主区。
- `POST /api/session` 可选 `workspace`：只接受默认 scratch，或挂载根下已存在的一级目录（realpath 后仍在根内）；绝对越界、`..`、符号链接越界均 400。
- 旧会话仍按日志记录的 workspace 恢复，不迁移、不改写；若旧日志仍在原目录，可用 `--log-dir` 指向该目录使其出现在最近列表。
- `GET /api/workspace?path=<relative-or-absolute>`：返回 `{path,entries,truncated}`；最多 500 项；忽略 `node_modules`、`.git`、`.local`、`run_outputs`；目录在前。相对路径基于 workspace，绝对路径必须位于 workspace 或 `session.mounts` 根内。
- `GET /api/workspace/file?path=<relative-or-absolute>`：返回 `{path,size,text,truncated}`；仅普通文件，超 256KB 截断；目录 400，二进制/非法 UTF-8 415，缺失 404。
- 路径只能落在当前 workspace 或 `session.mounts`；拒绝任何 `..` 段、白名单外绝对路径和符号链接越界；错误不暴露绝对路径。两个接口都要求登录，admin/user 均可访问。
- agent 挂载白名单：`config/mount-roots.json` 的 `{roots:[...]}`，或环境变量 `LULUCLAW_MOUNT_ROOTS`（路径分隔符/逗号分隔）；本地默认 `~/.lulucaw/mounts` + `~/Desktop/lzh/项目`，Docker 默认 `/data/mounts`。所有根与目标都做 realpath，目标必须在某个根内。
- Docker：挂载根的宿主机映射见 `deploy/` 文档；把目录放进映射目录后，在网页刷新并选择。
- 旧 `资料库` 弹层代码保留但侧栏不再提供入口。

### 登录页

`ui/login.html` 由 `/login` 返回，采用淡黄渐变 + 白色卡片，卡片顶部有小型 `logo-lulu`；登录表单、协议勾选、忘记密码与底部邀请制提示保留。`/assets/*` 仅允许白名单 SVG 且不要求登录，其他路径仍受认证保护。

交互细节：

- 搜索图标展开会话过滤输入，按标题/日志名实时过滤（无匹配显示「无匹配会话」）；收起图标真正收起侧栏（桌面为负边距收起，窄屏为抽屉），主区左上角出现展开按钮；`Esc` 依次关闭工作区、LocalMCP、权限/模型菜单、搜索、后台管理。
- 输入框右下模型按钮打开模型菜单：从 `GET /api/models` 渲染固定两项（DeepSeek V4.1 Flash 1017、DeepSeek V4 Pro），每项可点击切换，当前项显示 ✓ 与高亮；底部保留「配置服务…」。切换后按钮标签立即显示模型名称，下一轮发送使用新模型（已有会话时新建会话）。
- 输入框随内容自动增高；`Enter` 发送、`Shift+Enter` 换行（IME 组合期间不发送）；运行中 `Enter` 提交 next-step（插话），消息带「插话」标签；运行中蓝色按钮变为停止（取消本轮），「取消本步」为次要文字按钮；next-turn 队列非空时显示「继续运行」。
- 发送按钮在空输入时也可点击，用于显示「请输入内容后再发送」的校验提示。

### 提示与状态

- 聊天页顶部**没有**绿色/红色横幅；新建/继续会话、LocalMCP 连接/断开不再显示顶部提示条。
- `session.created` / `session.recovered` 不再渲染成聊天区的绿色事件行，只保留在后台管理事件中；会话名仍显示在侧栏与后台。
- 校验/错误/普通提示统一显示在输入框下方的 `#composer-status`：纯文本、`--muted` 颜色、无边框/底色，不占大块空间。
- 普通提示约 4 秒后淡出，错误约 8 秒后淡出；同时写入 `console.warn` / `console.error` 留痕。
- LocalMCP 连接状态只体现在「连接我的电脑」弹窗和顶栏状态 chip；连接失败显示在弹窗内的中性小字。
- 完全访问模式不再显示顶部橙色提示条；输入区权限模式按钮仍显示「请求批准 / 完全访问」并可切换。权限审批弹窗保留。

所有模型/工具文本都通过 `textContent` 写入 DOM，不使用 `innerHTML`；页面 CSP 为 `default-src 'none'`，仅允许内联样式/脚本与同源 SSE。

## LocalMCP 连接

- 输入框 `+` 菜单的「连接我的电脑」与顶栏状态胶囊打开同一个弹窗；弹窗内 URL 使用 `type=password`，可切换显示。
- 连接成功后弹窗显示 host、工具数量、工具名与危险标记；顶栏显示 `本机已连接 · N 个工具`。
- URL 只保存在服务内存与当前输入框，不写 localStorage，不写事件日志；错误信息由服务端脱敏。
- 断开后注销当前 registry 中的 `mcp_*` 工具；新会话会重新注册当前连接器的工具。
- 工具调用仍走内核现有权限逻辑：安全工具默认 allow，危险工具默认 ask，完全访问模式自动 allow。
- 详细协议、安全边界与 P0 限制见 [`mcp.md`](mcp.md)。

## Markdown 渲染

助手正文由内置、无第三方依赖的 Markdown 渲染器生成；用户消息保持纯文本。支持：

- `#`~`######` 标题、段落与换行、`---` 分隔线、`>` 引用。
- `**粗体**`、`*斜体*`、`` `行内代码` ``。
- 有序 / 无序列表（至少两级；嵌套列表挂在父项内）。
- GFM 管道表格：表头 `<th>`、表体 `<td>`，支持 `:---` / `:---:` / `---:` 左/中/右对齐。
- 围栏代码块（`` ```lang ``）：保留缩进与换行、等宽字体、横向滚动、右上角语言标签与「复制」按钮（复制原文）。
- 链接 `[文本](url)`：仅允许 `http:` / `https:`，生成 `target="_blank" rel="noopener noreferrer"` 的 `<a>`。

安全：渲染器只创建白名单 DOM 节点并用 `textContent` 写入文本，**不调用 `innerHTML`**；原始 HTML（如 `<script>`、`<img onerror=...>`）只作为文本显示，非 http(s) 链接（如 `javascript:`）不会生成 `<a>`。已用 `<img src=x onerror=...>`、`<script>` 与 `javascript:` 链接验证不会执行。

排版：助手正文最大宽约 760px、行高 1.65、段落间距 11px，标题字号随层级递减；表格容器与代码块横向滚动，窄屏不撑破页面；行内代码/代码块使用等宽字体和浅灰背景，深色模式复用现有配色变量。

## 真实模型与会话标题

- 前端只暴露 `anthropic`（真实模型），Provider 下拉没有 `fake` 选项；默认 model 为 `deepseek-v4.1-flash-1017`。CLI 与 benchmark 仍可使用 fake，但页面不暴露。新用户未配置 provider 时先走「模型服务配置」引导。
- 模型列表来自 `config/models.json`（`{id, name, hint}`），固定两项；服务端 `GET /api/models` 返回两项。模型菜单显示 `name` 与 `hint`，选中项带 ✓；选中后按钮显示配置的 `name`（而非原始 id）。新会话使用所选 model；已有会话切换模型时提示「下次发送将新建会话」，该请求的 `session.created` 使用新 model。
- `GET /api/sessions` 返回 `{ name, title, providerId, size, modifiedAt }`。前端过滤 `providerId=fake` 的旧会话；若页面加载到的当前会话是 fake，则视为未连接（清空显示），首次发送按 `ensureSession` 逻辑新建 anthropic 会话。
- 服务端 `#listSessions` 对每个 `.jsonl` 只读文件头（readline，最多 300 行或 256 KiB）：`providerId` 取 `session.created.data.providerId`；`title` 取第一条 `queue.enqueued` 且 `target=next-turn` 的 `data.input.text` 前 7 个 Unicode 字符（`Array.from` 计数，中文/emoji 按字符；不足 7 字全用，不加省略号）；找不到时回退为日志名。读取失败的文件跳过，不影响列表。
- 当前会话标题直接由前端 SSE 历史中第一条 next-turn 输入计算，会话重置时清空重算；新会话发出第一条消息后标题立即更新，会话列表在下一次刷新时同步（列表主标题显示 title，logName 只出现在 tooltip 与后台管理）。

## 模型服务配置（首用引导）

- 发送前先请求 `GET /api/provider`。未配置时不会发出消息，草稿保留，弹出「连接模型服务」配置框（宽 420px，移动端自适应）。
- 配置框字段固定为 Base URL（OpenAI / Anthropic 兼容，占位 `https://api.deepseek.com/v1`）、API Key（password，可显示/隐藏；已保存时只显示 `sk-…abcd` 掩码，不回显完整值）和模型下拉。模型只允许两项：`deepseek-v4.1-flash-1017`（DeepSeek V4.1 Flash 1017，默认）与 `deepseek-v4-pro`（DeepSeek V4 Pro）。
- 不再调用 `/models`，也没有手动模型名入口；Base URL/key 非空且 URL 为 http(s) 后按钮可用（发送触发的配置框显示「保存并继续」，保存后原草稿自动发送）。旧配置里的 flash/手填 model 读取时归一为 1017；`POST /api/provider` 对非两项返回 400。`/api/provider/probe` 端点保留但 UI 不再使用。
- 登录后首次加载首页就会查询 provider：`configured=false` 时直接弹出配置框（按钮「稍后」可关闭，草稿保持），不必等到发送；关闭后发送仍会再次触发。已配置用户不弹。模型菜单底部「配置服务…」可重新打开。配置保存在 `~/.lulucaw/provider/<username>.json`（0600），文件内容 `{baseUrl, apiKey, model}`；不进入仓库、事件日志、SSE 或 stdout/stderr。
- 全局回退仅对 `admin` 生效：admin 无个人配置时读取 `LULUCLAW_PROVIDER_*` / `~/.config/luluclaw-agent/provider.env`（`source:global`）；`role=user` 只读个人配置，没有则 `configured=false`，发送时正常弹配置框，不会静默使用管理员 key。全局 env 的 model 若不在两项内，显示时归一为 1017；模型菜单与 `config/models.json` 均只保留两项。
- `GET /api/provider` → `{configured, source, baseUrl, model, models?, apiKeyMask?}`，永不返回 key；`POST /api/provider` 保存/更新；`DELETE /api/provider` 清除；`POST /api/provider/probe` 不落盘。
- Base URL 规范化：去掉末尾 `/`；只允许 http/https，拒绝本机/内网/云元数据地址。保存的 model 必须属于固定两项。`/api/provider/probe` 仅作为兼容端点保留（10s 超时、1MB 响应上限），配置框不依赖它。
- Provider 在创建/恢复会话时按当前登录用户名解析；探测错误只返回分类文案，不包含 key。

## 与参考图的已知差异

- 侧栏按指定为 `clamp(280px, 18vw, 300px)`（桌面约 280–300px），浅暖灰底；参考图比例接近，但未做逐像素还原。
- 导航只放真实入口：`工作区`、`发现`（后台管理，仅 admin）；`连接我的电脑` 放在输入框 `+` 菜单，参考图的插件/更多等未提供，避免伪造入口。
- 品牌与头像使用提供的 `logo-lulu.svg` / `logo-user.svg`，无 ChatGPT 名称/logo；用户名来自 `/api/me`。
- 空状态只保留「噜噜，我帮你」大标题与超大输入卡片，不含 chips 与吉祥物图片。
- 输入卡片空状态 22px 圆角、最小高度 120px（≤760px 为 140px）、文字区 15px/1.6；聊天态收回约 64px/24px，并与消息列同宽对齐；移动端输入区改为多行网格（`+`、权限胶囊、输入框、右侧控件），避免右侧控件挤压文本区域。
- 空状态与对话状态共用同一套消息流、Markdown、工具折叠与审批弹窗。
- 后台管理为沿用既有四页签观测面板的全屏覆盖层，参考图无对应界面。
- 字体、图标为系统字体/内联 SVG 近似，未做逐像素还原。

## 会话归属与首次登录

- 新会话在 `session.created.owner` 记录创建者 username；历史日志没有 owner，按 legacy 处理：仅 admin 可见/可恢复。`SessionState.owner` 重放后保留。
- `GET /api/sessions` 只返回当前用户的会话：普通用户仅 owner=自己的日志；admin 仅 owner=admin 或 legacy（owner 缺失）的日志，不返回其他普通用户会话。
- `POST /api/session` resume 前读取日志头校验 owner；越权恢复统一返回 404 `SESSION_NOT_FOUND`，不暴露日志是否存在。
- 当前已附加会话也带 owner：`GET /api/session` 对其他用户返回 `null`；`/api/input`、`/api/run`、`/api/cancel`、`/api/state`、`/api/workspace*`、`/api/attachments*`、`/api/permission*` 越权访问返回 403。`POST /api/detach` 是例外：当前会话属于其他用户时不做任何事、返回 `{session:null}`，不关闭他人会话；属于调用者时才 detach。
- 新建会话时若全局槽被其他用户的**运行中**会话占用，返回 409 `SESSION_IN_USE`「另一位用户正在运行会话」，不杀掉运行；其他用户会话空闲时允许关闭并替换全局槽。
- SSE 按连接用户过滤：非当前会话 owner 的连接只收到 `{session:null}`，不回放 `kernel` 历史、模型增量、权限请求或工具事件。
- 首次登录且没有自己的会话时，进入新的 scratch 空草稿，不自动打开服务端“全局最新”会话；不会看到 admin 历史。已有自己的会话时，刷新/重登沿用当前会话恢复逻辑。
- admin 仍可看到并恢复改造前的历史会话（legacy 视为 admin 所有）；新用户配置自己的 provider 后才能创建/恢复自己的会话。

## 会话操作

- **Provider**：前端只提供 `anthropic`（真实模型），不显示 fake；加载到旧 fake 会话时视为未连接，首次发送自动新建 anthropic 会话。fake 仍保留在 CLI/测试中。
- **Model**：在 `Medium` 菜单中选择 anthropic 时显示，默认 `deepseek-v4.1-flash-1017`；可改。
- **新建任务（草稿）**：`+ 新建任务` 只调用 `POST /api/detach`（自己的空闲会话会关闭；他人的会话只返回 null 不关闭）并清空界面，**不创建日志**；首次发送时才 `ensureSession` 新建日志。自己的会话运行中拒绝 detach；其他用户运行中新建返回 409 `SESSION_IN_USE` 并提示「另一位用户正在运行会话」，不重置草稿。
- **新会话 / 继续会话**：首次发送自动创建日志（自动命名，同名不覆盖）；点击侧栏历史会话即 resume。运行中不允许切换会话。
- **空会话过滤**：`GET /api/sessions` 只返回含 `queue.enqueued` 或 `turn.started` 的日志；只创建未发送的 `session.created` 日志不会出现在「最近」，避免 `ui-2026…` 占位。
- **默认新任务草稿**：初始加载无当前会话时，直接显示新任务草稿（标题 + 大输入框），不再应用 `stage-blank` 留白；`blankStart` 初值已停用为 false，样式保留但不用于首次加载。点击「新建任务」仍进入草稿态，点击最近会话进入该会话，首次发送才创建会话日志。刷新时如果服务端仍有当前会话，直接恢复该会话；不会自动打开历史会话。
- **运行**：提交一条 next-turn 并自动驱动。若尚未连接会话，或当前 Provider/Model 与已连接会话不一致，会先自动新建会话（自动日志名，不覆盖），再把任务提交给新会话；不再显示顶部提示条。
- **切换 Provider/Model**：已有会话时提示“下次发送将新建会话”；实际新会话在下一次发送时创建。
- **插话**：运行中提交 next-step，在下一个步边界被消费。
- **取消本轮 / 取消本步**：调用 `cancelTurn` / `cancelStep`，原因 `{kind:'user'}`。
- **危险工具审批**：内核 `askPermission` 钩子接入页面弹窗，SSE 推送 `permission-request`，显示工具名、危险标记、callId 与参数摘要；「允许一次 / 拒绝」POST `/api/permission`。只对当前请求生效，不缓存；拒绝/取消后工具不执行，批准后执行一次；审批结果仍由内核写 `permission.resolved`（`hook_allow`/`hook_deny`）。
- **继续运行**：取消/失败后，显式驱动已有 next-turn 队列。
- **最终答案**：completed turn 优先通过 `finalMessageId` 找到并渲染模型响应；若 `finalMessageId` 缺失或对应文本不存在而 `turn.ended.finalText` 非空（执行控制「已验证交付」/收据），直接把 `finalText` 渲染为 LuLuClaw 助手消息，并以 `turn-final-<turn>` 记入 `assistantTexts`，SSE 重放/刷新恢复同样显示且只显示一次。

## 权限模式

服务端维护内存状态 `permissionMode`，默认 `ask`；重启回到 `ask`（安全默认）。

- **请求批准（ask）**：危险工具仍按规则进入 ask，SSE 推送 `permission-request`，页面弹窗「允许一次 / 拒绝」。
- **完全访问（full）**：`#askPermission` 直接返回 `allow`，内核记录 `permission.resolved(hook_allow)`；不产生 pending，也不推送 `permission-request`。该旁路只作用于原本要 ask 的调用；显式 `deny` 规则仍在内核判定阶段生效，不能被绕过。
- 接口：`GET /api/permission-mode` → `{mode}`；`POST /api/permission-mode` body `{mode:"ask"|"full"}`，非法值返回 400；成功后通过 SSE 广播 `permission-mode {mode}`，并刷新 session info（含 `permissionMode`）。
- 前端：输入框左下（`+` 旁）的小号胶囊显示当前模式，带黄色三角警告图标；请求批准为中性灰，完全访问为浅黄色。点击胶囊向上弹出菜单，两项均带说明与当前勾选；切换到完全访问前弹一次确认框。切换模式不显示横幅或状态提示；完全访问时也不显示顶部橙色横幅。模式写入 localStorage，页面加载时以服务端为准；后台管理头部也显示当前模式并可直接切换。

## 图片附件

- 输入框支持直接粘贴剪贴板图片，或从 `+` 菜单选择图片；最多 4 张，每张 ≤10 MB，仅允许 png/jpeg/webp/gif。待发送区显示缩略图与删除按钮，可只发图片不发文字。
- 上传：`POST /api/attachments`，请求体为图片原始字节，`content-type` 决定扩展名，`x-file-name` 传原名。服务端保存到当前会话日志目录的 `attachments/<uuid>.<ext>`，返回 `{id, mediaType, name, size}`；`GET /api/attachments/<id>` 按会话鉴权读取。错误只返回脱敏信息，不回显文件内容。
- 发送：`POST /api/input` 的 `attachments` 只传 `[{id}]`。`queue.enqueued` / 用户消息内核事件只记录 `{id, mediaType, name, size}` 元数据，**不写 base64**。Agent 在构造模型请求时通过 `resolveAttachment` 读取图片并注入 `ModelMessage.images`；Anthropic 适配器转换为 `{type:"image", source:{type:"base64", ...}}`，fake provider 忽略图片。
- 历史重放使用同一批附件元数据重新生成缩略图；图片缓存仅用于进程内读取，缺失或读取失败时跳过该图，不让整轮请求失败。

## 后台管理

侧栏「后台管理」、顶部「工作」分段或右上角图标均可打开全屏覆盖层；「关闭」或 `Esc` 回到对话，分段控件回到「聊天」。顶部固定显示 sessionId、provider、model、logName、SSE 连接状态、权限模式与进程运行状态（运行中 / 空闲 / 未连接）。面板打开期间每 2 秒轮询 `GET /api/state` 刷新；所有数据来自现有 `/api/session`、`/api/events`（SSE）与 `/api/state`，未新增服务端内核接口，内核未改动。

1. **实时事件**：SSE 事件表（seq、type、摘要），包含内核事件与 `session` / `permission-request` / `permission-done` / `ui-error` 控制事件。支持暂停/继续（暂停期间事件仍缓存，继续时补渲染）、清空视图（只重置显示起点，不丢数据）、按类型过滤；过滤下拉除动态事件类型外，固定提供「工具调用」（`tool.started` + `tool.finished`）与「模型」（`model.responded`）快捷项。点击任意事件行展开该事件的完整 JSON（pretty print，可复制），再次点击收起；事件页签打开且未暂停时，新事件自动滚动到底部。`tool.started` / `tool.finished` 摘要若能从对应 `model.responded` 推导出声明序号，会带 `#k`，否则不带。
2. **回合详情**：顶部为「公共提示词 · 工具定义（每次请求发送给模型）」，先显示说明「身份提示词作为第一条 system 消息发送；模型通过本次请求的 tools 数组获知工具名称、用途与参数 schema。」；其上方有「系统提示词」只读折叠块（`id="admin-system-prompt"`，内容来自 `GET /api/system-prompt`，每次请求置顶，不写事件）。随后列出当前会话使用的工具定义（取每个 `registryVersion` 最新的 `step.started.data.tools`；版本不同时按版本分组并标注最新/历史及出现轮次/步骤）。每个工具显示名称、`dangerous` 标记、完整 description（可滚动、可复制）与可折叠的 `inputSchema` 格式化 JSON（可复制）；工具条目默认折叠，可逐个展开/收起，工具栏提供「全部展开 / 全部收起」，点击 step 内的工具 chip 会跳到对应定义。工具定义之后是「会话首条输入」，取该会话最早一条 next-turn 用户输入，全文可复制；没有输入时显示「本会话暂无输入」。下方按 turn → step 分组，最新一轮默认展开，轮次与步骤均可折叠；仅使用当前 `adminEvents`（会话重置时清空），轮次内容按需惰性构建。每个 turn 标题行显示「第 N 轮」、状态、起止时间、耗时与步数，标题下先显示**该轮全部用户输入**（`turn.started.inputId` + 各 `step.started.inputIds` 经 `queue.enqueued` 解析，多段逐条、可复制），再进入 step；step 内只保留所选工具（名称 chips + description 首行 tooltip，并标注「定义见上方公共提示词」）、`registryVersion`、`model.responded.text` 全文（无文本显示「（无文本，仅工具调用）」）、工具调用与 `step.ended` 状态，不再重复提示词。工具调用按 `model.responded.data.calls` 声明顺序排列，先显示「调用顺序：① read_file → ② grep」（无调用显示「本步无工具调用」）；每张卡片头部始终显示「第 k / n 个」「#k」、工具名、状态、耗时与 callId 摘要，**点击头部可隐藏/展开**下方详情（`声明于 model.responded #seq · 时间`、开始/结束/耗时、完整输入参数 JSON、`permission.checked` / `permission.resolved`、完整输出或错误；未完成显示「无终态」，声明与实际开始顺序不一致时提示），复制按钮位于详情内。卡片默认展开；工具栏「全部收起 / 全部展开」按钮可批量切换，当前会话内的折叠状态会被记住，切换页签不重置。所有长文本用 `<pre>` 最大高度滚动，不截断，全部通过 `textContent` 写入。
3. **会话状态**：展示 `/api/state` 的 `replay` 投影：next-turn / next-step 队列长度、活动 turn/step、消息数、lastSeq、committed / truncated bytes、unrecovered（是否存在活动 turn/step）、turns 摘要（turn、status、steps、finalText）与 recoveries JSON。
4. **工具与权限**：工具调用列表按 turn → step → 声明序号排序，每行以 `T{turn} S{step} #{k}` 标明顺序（另有 turn/step、callId、name、status 列）；权限判定（decision、source、ruleIndex）、待批准请求（客户端已收到但尚未决定的 `permission-request`，状态「等待批准」，含参数摘要）。
5. **原始 JSON**：当前 `/api/state` 响应与最近 50 条事件的原始 JSON（格式化），各有一个「复制」按钮；优先 Clipboard API，失败回退 `document.execCommand('copy')`。

## Provider 凭据

anthropic 会话仍只从仓库外读取：

- anthropic 凭据优先从三个环境变量读取：`LULUCLAW_PROVIDER_PROTOCOL`、`LULUCLAW_PROVIDER_BASE_URL`、`LULUCLAW_PROVIDER_API_KEY`；三者都存在且非空时直接使用，不再读取文件。
- 否则回退到仓库外文件：`~/.config/luluclaw-agent/provider.env`（要求不向 group/others 开放，实际使用 600）。变量名同上。
- model 来自页面输入（默认值见上），不是凭据。
- 页面 HTML/JS、HTTP JSON、SSE、事件日志、错误信息不会包含 API key；服务端对所有 JSON/SSE 响应再次执行 `redactSecrets`，适配器错误本身也已脱敏。
- 日志会记录用户输入与模型输出（与 CLI 相同），但不会记录 provider 凭据。

## 接口

所有接口同源；POST 必须 `Content-Type: application/json`。错误统一为：

```json
{"error":{"code":"...","message":"..."}}
```

| 方法 | 路径 | 请求 | 响应 |
| --- | --- | --- | --- |
| GET | `/` / `/index.html` | — | 单文件 HTML |
| GET | `/api/session` | — | `{session: info \| null}`；非当前会话 owner 返回 null |
| POST | `/api/session` | `{mode:"new"\|"resume", name?, provider?:"fake"\|"anthropic", model?}` | `{session: info}`；其他用户运行中返回 409 `SESSION_IN_USE` |
| POST | `/api/detach` | `{}` | `{session:null}`；不属于调用者的当前会话不会被关闭 |
| GET | `/api/sessions` | — | `{sessions:[{name,title,providerId,size,modifiedAt}]}`（最多 100 个；仅当前用户/legacy admin；title 为首条 next-turn 输入前 7 字，回退日志名） |
| GET | `/api/events` | — | SSE：`session`、`kernel`、`model-delta`、`permission-mode`、`ui-error`、`permission-request`、`permission-done` 事件 |
| GET | `/api/state` | — | `{session, state:{lastSeq,messages,turns,toolCalls,permissions,queues,active,recoveries,diagnostics,unrecovered}}` |
| POST | `/api/input` | `{target:"next-turn"\|"next-step", text}` | `{id, started, session}`；next-turn 提交后若空闲自动驱动 |
| POST | `/api/run` | `{}` | `{started, session}`；显式继续已有 next-turn 队列 |
| POST | `/api/cancel` | `{scope:"turn"\|"step"}` | `{canceled, session}` |
| POST | `/api/permission` | `{id, decision:"allow"\|"deny"}` | `{resolved:true, id, decision}`；不存在/已处理返回 `409 PERMISSION_NOT_PENDING` |
| GET | `/api/permission-mode` | — | `{mode:"ask"\|"full"}` |
| POST | `/api/permission-mode` | `{mode:"ask"\|"full"}` | `{mode}`；非法值返回 400 `INVALID_PERMISSION_MODE` |
| GET | `/api/system-prompt` | — | `{text}`：身份 system prompt（任意已登录用户可读；不写事件日志） |

`session info` 包含：`sessionId`、`providerId`、`model`、`logName`、`workspace`、`limits`、`permissionRules`、`permissionMode`、`running`、`active`、`queues`（长度）、`lastSeq`、`diagnostics`（committed/truncated bytes）。

SSE 的 `session` 事件带 `{session, reset}`；`reset:true` 表示随后会重放该会话历史，页面据此清空并重建时间线。`kernel` 事件就是内核已提交事件原样信封。`ui-error` 只用于驱动层异常（例如日志 I/O），不替代内核 `turn.ended(failed)`。

### 流式输出（v20）

- Anthropic 请求默认 `stream: true`（`LULUCLAW_UI_STREAM=off` 可关闭，退回一次性响应）；provider 解析 `message_start` / `content_block_*` / `message_delta` / `message_stop` / `error`。
- 只有 `text_delta` 通过 `AgentOptions.onModelDelta` → SSE `model-delta` `{turn, step, text}` 推给页面；`thinking_delta` 丢弃，工具参数 `input_json_delta` 只在适配器内组装成最终 `calls`，不逐字显示。
- `model-delta` **不是内核事件**：只发给当前 SSE 客户端，不写 `#history`、不写 JSONL、不参与 replay；`model.responded` 仍是唯一已提交的完整事实。
- 页面把同一 turn/step 的增量累积到一个助手气泡（纯文本 + 闪烁光标）；同 step 的 `model.responded` 到达后移除该气泡，按 Markdown 渲染最终文本（沿用 messageId 去重）。`step.ended` / `turn.ended` / `ui-error` 会清理未完成气泡；取消时保留已显示文本并标注「已取消」，后续增量不再追加。
- 历史重放只走 `kernel` 事件，不会生成流式气泡。流失败/错误事件不会返回半截响应，内核按既有错误路径提交 `turn.ended(failed)`。

### 身份系统提示词（v21）

- 内容来自 `config/system-prompt.md`（可编辑，随仓库提交）；`loadSystemPrompt()` 读取时 `trim`，文件缺失或为空回退内置 `DEFAULT_SYSTEM_PROMPT`，超过 4KB 拒绝启动；只读本地文件，不联网。
- 服务启动时读取一次并传给 `createAgent`，因此同一会话内稳定。`assembleContext` 把它作为**第一条 system 消息**注入每条模型请求（短会话与分层组装都生效），token 估算计入预算；不写入任何事件，replay 不会产生它。
- `LULUCLAW_SYSTEM_PROMPT=off`（也接受 `0`/`false`）关闭注入；CLI 默认也加载该提示词。
- `GET /api/system-prompt` 返回 `{text}`，登录用户均可读取；后台管理「公共提示词」顶部有只读折叠块展示全文（后台页签仍仅 admin 可见）。

## 本地日志与会话

- 默认位置：`<workspace>/../运行结果与日志中心/`（即仓库根的 `运行结果与日志中心/`），启动时自动创建；会话日志直接为 `<name>.jsonl`。
- 历史产物：`run_outputs/` 下非 `sessions` 的内容复制到 `运行结果与日志中心/artifacts/`，保留目录结构。
- 迁移：启动时把旧 `<workspace>/run_outputs/sessions/*.jsonl` 与 `<workspace>/.local/ui/*.jsonl` 复制到默认位置；目标同名不覆盖，旧文件保留。
- 忽略：仓库根 `.gitignore` 含 `运行结果与日志中心/`，`agent/.gitignore` 保留 `run_outputs/`。
- 名称规则：1–64 字符，`[A-Za-z0-9]` 开头，只含字母/数字/`.`/`_`/`-`；可省略 `.jsonl` 后缀。
- 服务端固定拼接 `<log-dir>/<name>.jsonl`；拒绝 `../`、绝对路径与其它目录访问。
- 新会话使用 `JsonlEventLog.openNew`（`wx`），同名已存在返回 `409 SESSION_EXISTS`，不覆盖。
- 继续会话使用 `Session.resume`，会先恢复未完成活动/可修复尾部；客户端 provider 字段被忽略，以日志记录的 provider 为准（anthropic 仍需 model）。
- 同一时刻只允许一个活动驱动；运行中创建/继续会话返回 `409 AGENT_BUSY`。

## 安全边界

- 默认仅监听 `127.0.0.1`；`--host` 可改绑定地址（容器内为 `0.0.0.0`）。`--allowed-hosts` / `LULUCLAW_ALLOWED_HOSTS` 控制 Host 白名单，默认 loopback-only；公网部署时由 Caddy 反向代理并设置每个用户的域名。
- 校验 HTTP `Host`：默认只允许 `127.0.0.1` / `localhost` / `::1`；配置 `--allowed-hosts` / `LULUCLAW_ALLOWED_HOSTS` 后额外允许列表内主机，列表外返回 `403 HOST_NOT_ALLOWED`，防止 DNS rebinding。
- 带 `Origin` 的写请求要求 Origin 协议为 http/https、与请求 `Host` 同源，且主机在允许列表内；否则返回 `403 ORIGIN_NOT_ALLOWED`。无 Origin 的非浏览器客户端（curl/node）可用。
- POST 必须是 `application/json`，请求体上限 64 KiB；不设置 CORS 响应头。
- 工作区由会话记录固定；客户端只能在默认 scratch 或挂载根一级目录中选择，不能指定任意宿主机路径。已有会话恢复时沿用日志中的 workspace。
- UI 自身仍无认证/ TLS；默认只绑本机。公网部署必须通过 `deploy/` 的 Caddy（TLS + Basic Auth）反向代理，app 容器不发布宿主端口。

## 已知限制

- 单会话、单驱动；不支持多会话并行或切换运行中的会话。
- LocalMCP 连接为 P0：单用户单会话、URL 仅保存在内存、不自动重连；刷新或重启后需重新连接。
- 无认证/授权与 HTTPS 由 UI 本身提供；请只在本机使用。公网仅通过 `deploy/` 的 Caddy（Basic Auth + 自动 HTTPS）暴露，且 app 容器不发布端口。
- SSE 提供 `model-delta` 纯显示增量；已提交事件仍按 step/工具粒度推送，增量不进入事件日志。
- 危险工具 `ask` 由页面弹窗处理；若页面关闭/断线，审批请求会保持 pending，可通过取消本轮结束（重连后会重放 pending 请求）。
- `bash` 工具没有沙箱，批准后可越出 workspace；只应在可信本机使用。
- `GET /api/state` 读取的是已提交日志；正在提交中的事件可能在下一次读取/SSE 中出现。
- 日志不自动清理；页面只列最近 100 个名称，不提供删除。
- UI 测试使用 Node 内置 `http` 客户端，不依赖浏览器；未做跨浏览器视觉回归。

## 测试

```sh
$NODE --test tests/ui.test.ts
```

覆盖：静态页与安全响应头、结构静态断言（侧栏/新建任务/工作区/发现/后台管理/消息区/输入区/大输入卡片/黑色发送键/无 chips/无吉祥物/无完全访问横幅/分段控件/搜索/模型菜单/麦克风禁用/五个页签/回合详情/工具定义/系统提示词区块与 `/api/system-prompt`/会话首条输入/调用顺序/声明序号/折叠按钮/权限模式按钮与确认框/Markdown 渲染器/会话条目不压缩/顶部无会话名/工具调用分组/无终态/快捷过滤/无 fake 选项）、权限模式 API 默认 ask、非法值 400、切换广播与 session info、full 下危险工具自动 allow 且无 pending、切回 ask 后恢复 permission-request 与拒绝执行、`/api/sessions` 的 title 与 providerId（中文/emoji/不足 7 字/回退日志名/坏行容错）、fake 会话字段、会话日志写入 `运行结果与日志中心/<name>.jsonl`、旧 `run_outputs/sessions` 与 `.local/ui` 日志迁移、`run_outputs` 历史产物迁移到 `artifacts/`（同名不覆盖、旧文件保留）、仓库根与 agent `.gitignore` 断言、Host/Origin 白名单（允许列表内通过、列表外 403、https 同源、无 Origin 非浏览器客户端可用）、`--host 0.0.0.0` 绑定、`LULUCLAW_ALLOWED_HOSTS` 环境变量、provider 环境变量优先于文件且缺失时回退、fake 任务 SSE 全流程与最终文本、next-step 消费、state/replay 一致、resume、同名不覆盖、路径穿越拒绝、turn/step 取消、跨域写拒绝、响应与 SSE 密钥脱敏、anthropic 默认 model 与 provider 记录、LocalMCP 连接 API（URL 校验/GET/POST/DELETE/SSE 广播/失败脱敏）、新会话注册并执行 `mcp_*` 工具、连接弹窗静态控件、无 `#banner`/`showBanner` 残留、`#composer-status` 中性状态与 4s/8s 淡出、会话创建/恢复不渲染聊天行、登录页静态字段、未登录 302/401、错误密码与不存在账号同错、成功登录/`/api/me`/退出、Cookie 属性与 Secure、篡改 Cookie 拒绝、连续 5 次失败后第 6 次 429、限流按 IP+用户名隔离、`logo-lulu`/`logo-user` 静态资源与未登录 `/assets/*`、WorkBuddy 侧栏/新建任务/工作区/发现/相对时间/无 chips/无吉祥物/大输入卡片/黑色发送键/无完全访问横幅/账号菜单/积分与主题控件、`/api/mounts` 与 `POST /api/session workspace` 校验、默认 scratch/一级挂载选择、`/api/workspace` 列表与文件预览、路径越界/符号链接/二进制/非法 UTF-8/超 256KB 截断、admin/user 角色与 `/api/state` 403、detach 不新增日志、空会话过滤、首次发送后才出现标题、首次加载默认新任务草稿、`stage-blank` 不再用于初始状态、新建/会话切换、图片附件上传/读取/元数据无 base64/超限与类型拒绝、Anthropic user image block、模型列表 API 与菜单静态控件、菜单两项/当前 ✓/切换后 session model 与标签、completed turn.ended finalText 无 finalMessageId 的助手正文渲染与重放、权限胶囊左侧布局/向上菜单/无状态提示、会话 mounts 作为工作区根、挂载卡片无 logo/无「使用」/点击切换、mount.added 自动刷新、provider probe 成功/401/404/超时（兼容端点）、固定两项模型、旧 model 归一、非两项保存/会话 400、BJM provider 配置持久化 0600、GET 不返回 key、DELETE 清除、admin 全局回退、user 无个人配置为 false、user 个人配置优先于全局。

视觉与真实模型检查使用 headless Chrome 在 1440×900 与 2000×1025 两种视口实际渲染并截图：

- `docs/ui-screenshots/v13-mcp-modal-2000x1025.png` / `v13-mcp-modal-1440x900.png`：LocalMCP 连接弹窗（密码 URL、显示切换、未连接状态、连接/关闭按钮）
- `docs/ui-screenshots/v13-mcp-tools-2000x1025.png`：已连接弹窗，显示 host、5 个工具以及 `write_file` / `run_command` 的「危险」标记
- `docs/ui-screenshots/v13-mcp-connected-2000x1025.png` / `v13-mcp-connected-1440x900.png`：关闭弹窗后顶栏显示「本机已连接 · 5 个工具」
- `docs/ui-screenshots/v14-no-banner-continue-2000x1025.png`：继续已有会话后，聊天顶部没有绿色提示条
- `docs/ui-screenshots/v14-no-banner-error-2000x1025.png`：空输入发送时，仅在输入框下方显示灰色小字
- `docs/ui-screenshots/v15-login-2000x1025.png` / `v15-login-1440x900.png` / `v15-login-390x844.png`：LuLuClaw 账密登录页；淡黄渐变、白色卡片、账号/密码/忘记密码/协议/快捷登录与页脚，移动端 390×844 适配
- `docs/ui-screenshots/v17-main-2000x1025.png` / `v17-main-1440x900.png` / `v17-main-390x844.png`：主区空状态；`噜噜，我帮你` 大标题、无 chips、无吉祥物，超宽 28px 圆角大输入框、黑色圆形纸飞机发送键；390 宽下输入区两行布局不溢出
- `docs/ui-screenshots/v17-chat-2000x1025.png`：已有消息时输入框收回常规高度（约 64px、圆角 24px），黑色发送键保留
- `docs/ui-screenshots/v17-full-access-2000x1025.png`：完全访问模式下顶部无橙色提示条，仅输入区权限模式按钮显示「完全访问」
- `docs/ui-screenshots/v18-admin-sidebar-2000x1025.png`：admin 登录后可见「发现」、顶部「工作」、右上角后台图标与账号菜单「设置」
- `docs/ui-screenshots/v18-user-sidebar-2000x1025.png`：user 登录后上述后台入口全部不可见；聊天与工作区仍可用
- `docs/ui-screenshots/v18-new-task-2000x1025.png`：点击新建任务后进入空对话草稿，左侧没有新增空会话
- `docs/ui-screenshots/v18-after-send-2000x1025.png`：首次发送后才创建会话，左侧新增「帮我读一下 R」等首条输入前 7 字标题
- `docs/ui-screenshots/v24-default-session-2000x1025.png` / `v24-default-session-390x844.png`：无 current session 时刷新/首次进入直接显示新任务草稿（标题 + 大输入框），不再留白
- `docs/ui-screenshots/v19-blank-2000x1025.png`（历史对照）：v19 曾使用 `stage-blank` 全空主区；v24 已取消首次加载留白
- `docs/ui-screenshots/v19-new-task-2000x1025.png`：点击新建任务后显示「噜噜，我帮你」与 v17 大输入框
- `docs/ui-screenshots/v19-session-2000x1025.png`：点击最近会话后直接进入消息流与聊天态输入框
- `docs/ui-screenshots/v26-workspace-collapsed-2000x1025.png`：工作区树默认收起；侧栏仅显示「工作区」分组头
- `docs/ui-screenshots/v26-workspace-tree-2000x1025.png`：展开工作区树并选择 demo 挂载；40px 挂载行、缩进文件行、右侧时间
- `docs/ui-screenshots/v26-workspace-preview-2000x1025.png`：点击 README.txt 后主区内联只读预览，顶部相对路径与返回对话
- `docs/ui-screenshots/v25-workspace-*`（历史对照）：v25 为右侧内联面板；v26 已改为侧栏树形
- `docs/ui-screenshots/v23-workspace-*`（历史对照）：v23 为全屏弹窗版文件浏览
- `docs/ui-screenshots/v20-stream-generating-2000x1025.png`：真实模型流式生成中，助手气泡为纯文本 + 闪烁光标，顶部仍显示处理中
- `docs/ui-screenshots/v20-stream-done-2000x1025.png`：同一轮完成后，流式气泡被替换为按 Markdown 渲染的最终回复
- `docs/ui-screenshots/v21-system-prompt-2000x1025.png`：后台管理「回合详情」顶部「系统提示词」只读折叠块，显示身份提示词全文，位于工具定义之前
- `docs/ui-screenshots/v22-chat-2000x1025.png` / `v22-chat-1440x900.png`：聊天态消息列与输入框同宽对齐，消息与输入框间距收紧
- `docs/ui-screenshots/v22-main-2000x1025.png` / `v22-main-1440x900.png`：主页空状态更紧凑的标题与输入框（28px 标题、760px 卡片、120px 最小高度）
- `docs/ui-screenshots/v16-main-2000x1025.png` / `v16-main-1440x900.png` / `v16-main-390x844.png`（历史对照）：v16 曾包含分类 chips 与 logo-lulu 吉祥物；v17 已移除
- `docs/ui-screenshots/v16-account-menu-2000x1025.png`：账号菜单展开；robot 头像、admin/本地版、套餐、积分余额（空会话为 —）、设置、外观、意见反馈、退出登录
- `docs/ui-screenshots/v16-login-2000x1025.png`：登录页顶部加入 logo-lulu
- `docs/ui-screenshots/v33-provider-spacing-1440x900.png`：配置框 API Key → 模型间距 11px，与 Base URL → API Key 一致；空状态提示不占位。
- `docs/ui-screenshots/v32-provider-fixed-models-1440x900.png`：发送触发的「连接模型服务」只有 Base URL、API Key、固定模型下拉（1017/Pro），按钮「保存并继续」，无手动模型入口。
- `docs/ui-screenshots/v35-turn-final-text-1440x900.png`：会话 `3e6f6c3d`（「我们有一个每日」）底部显示 `已验证交付：artifact:run_outputs/docs/公众号自动发送配置说明.md（检查通过）…`，该 turn 无 finalMessageId；刷新重放仍只有一条。
- `docs/ui-screenshots/v34-model-menu-1440x900.png`：模型菜单列出两项并给当前 1017 打 ✓；`v34-model-switched-1440x900.png`：点 V4 Pro 后输入框标签立即变 DeepSeek V4 Pro，下一轮请求使用 `deepseek-v4-pro`。
- `docs/ui-screenshots/v32-model-menu-1440x900.png`：全站模型菜单只显示 DeepSeek V4.1 Flash 1017 与 DeepSeek V4 Pro 两项。
- `docs/ui-screenshots/v31-admin-history-1440x900.png`：admin 登录仍可看到并恢复原有 legacy 历史会话。
- `docs/ui-screenshots/v31-user-first-login-1440x900.png`：普通用户首次登录无自己的会话，「最近」为空、聊天区为空，并自动弹出「连接模型服务」配置框（可「稍后」关闭）。
- `docs/ui-screenshots/v30-provider-config-1440x900.png`：无 provider 配置时发送「你好」，草稿保留并弹出配置框；两项为空时提交按钮禁用。
- `docs/ui-screenshots/v30-provider-config-mobile-390x844.png`：390×844 下配置框宽 354px，左右各 18px，无横向溢出。
- `docs/ui-screenshots/v30-provider-models-1440x900.png`：探测成功后显示模型下拉，按钮变「保存并继续」。
- `docs/ui-screenshots/v30-provider-reply-1440x900.png`：保存后原草稿自动发送，真实 provider 返回回复；已配置用户第二次发送不再弹框。
- `docs/ui-screenshots/v29-typing-align-1440x900.png` / `v29-typing-align-2000x1025.png`：「LuLuClaw 正在处理…」与 `.chat-stream` 同宽并 `padding-left:40px`，指示器左缘与上一条助手正文首字对齐；1440 与 2000 视口均无横向溢出。
- `docs/ui-screenshots/v28-workspace-cards-1440x900.png` / `v28-workspace-switch-demo-1440x900.png`：挂载卡片无 logo、无「使用」按钮，点击 demo 即切换工作区并展开 README.txt 文件树。
- `docs/ui-screenshots/v28-workspace-agent-mounts-1440x900.png` / `v28-workspace-agent-tree-1440x900.png` / `v28-workspace-agent-preview-1440x900.png`：真实模型 `list_mount_candidates → mount_directory → ls`，批准一次挂载后侧栏出现 LuLuClaw 会话挂载根，展开并预览 `.gitignore`。
- `docs/ui-screenshots/v27-perm-ask-1440x900.png` / `v27-perm-menu-ask-1440x900.png` / `v27-perm-full-1440x900.png`：权限胶囊位于输入框左下，请求批准为中性、完全访问为浅黄色，菜单向上展开并勾选当前项；切换不出现横幅/状态提示。
- `docs/ui-screenshots/v27-model-menu-1440x900.png`：模型菜单显示 `DeepSeek V4.1 Flash 1017` 与「1M 上下文」，新会话使用该 model。
- `docs/ui-screenshots/v27-image-pending-1440x900.png` / `v27-image-sent-1440x900.png` / `v27-image-replay-1440x900.png`：粘贴图片后出现缩略图，发送后用户气泡显示图片，刷新重放仍显示；真实模型适配器请求中可见 base64 image block。
- `docs/ui-screenshots/v27-perm-mobile-390x844.png`：390×844 下权限胶囊与向上菜单均在视口内，无横向溢出。
- `docs/ui-screenshots/v12-chat-collapsed-2000x1025.png` / `v12-chat-expanded-2000x1025.png` / `v12-chat-collapsed-1440x900.png` / `v12-chat-expanded-1440x900.png`：临时服务含 24 条历史会话与一次 4 个工具调用的会话。侧栏 25 行全部完整高度（39px）、可点击、列表滚动；顶部无会话名；工具调用默认折叠为 `工具调用 × 4 · read_file, ls, read_file +1 / 完成`，展开后显示 8 条逐条权限/工具行，箭头 ▸/▾ 正常切换
- `docs/ui-screenshots/v11-markdown-2000x1025.png` / `v11-markdown-1440x900.png`：助手长 Markdown（标题、粗体/斜体/行内代码、两级列表、对齐表格、引用、代码块、分隔线）实际渲染；代码块有语言标签与复制按钮，表格与代码横向滚动；`<img onerror>`、`<script>` 与 `javascript:` 链接只显示为文本且未执行
- `docs/ui-screenshots/v10-perm-full-2000x1025.png` / `v10-perm-ask-2000x1025.png`：真实模型分别写入 `perm-test-full.txt` 与 `perm-test-ask.txt`。完全访问显示橙色模式按钮（v10 当时还有持久警告条；v17 已删除该横幅），write 自动 allow 并落盘、无弹窗；请求批准显示工具权限弹窗（write 参数完整），拒绝后文件不存在
- `docs/ui-screenshots/v9-tool-prompt-overview-2000x1025.png` / `v9-tool-prompt-readfile-2000x1025.png`：真实模型执行「读 examples/hello.txt 并告诉我内容」，顶部显示「公共提示词 · 工具定义」说明与 registryVersion 11 的 11 个工具（默认折叠、危险标记）；展开 read_file 后可见完整 description 与完整 `inputSchema`（`{"type":"object","properties":{"path":{"type":"string"}},"required":["path"]}`），复制按钮可用；下方为「会话首条输入」
- `docs/ui-screenshots/v8-collapse-overview-2000x1025.png` / `v8-collapse-expanded-2000x1025.png` / `v8-collapse-collapsed-2000x1025.png`（历史对照）：v8 时期顶部为会话首条输入、工具卡片折叠状态与跨页签记忆
- `docs/ui-screenshots/v7-order-overview-2000x1025.png` / `v7-order-cards-2000x1025.png` / `v7-order-tools-2000x1025.png`：真实模型一步并行读取 `package.json` 与 `README.md`，回合详情显示「调用顺序：① read_file → ② read_file」、「第 1/2 个」「第 2/2 个」、声明 seq/时间、起止时间与耗时，卡片按声明顺序排列；工具与权限页签显示 `T1 S1 #1` / `T1 S1 #2`
- `docs/ui-screenshots/v6-turns-overview-2000x1025.png` / `v6-turns-tools-2000x1025.png` / `v6-turns-overview-1440x900.png`：真实模型执行「读 examples/hello.txt 并告诉我内容」后的「回合详情」，含本轮提示词、工具列表、read_file 输入 `{"path":"examples/hello.txt"}`、`Hello LuLuClaw` 输出与 allow 权限
- `docs/ui-screenshots/v4-chat-1440x900.png` / `v4-chat-2000x1025.png`：真实 anthropic 会话（输入「用一句话介绍你自己」），顶栏与列表标题均为「用一句话介绍你」，列表不出现 fake 旧会话
- `docs/ui-screenshots/v3-empty-1440x900.png` / `v3-empty-2000x1025.png`：v3 比例微调后的空状态
- `docs/ui-screenshots/v2-empty-*` / `v2-chat-*` / `v2-admin-*`：v2 结构与后台管理（历史对照）

v12 浏览器验证使用临时服务（24 条 anthropic 历史会话 + 4 工具调用会话）：2000/1440 下侧栏 25 条会话全部完整高度（最小 39px）、无垂直裁切、可点击且列表滚动；导航项 39px、用户卡 52px 未被压缩；顶部 `#session-title` 为 `display:none` 且无可见文本，顶层仅剩聊天/工作分段与后台图标；工具组默认收起，组头为「工具调用 × 4 · read_file, ls, read_file +1 / 完成」，展开后 8 条逐条事件，箭头 ▸/▾ 正常。v11 验证 Markdown 表格/代码/列表/链接及 XSS 文本化；v10 验证权限模式；v9/v8/v7/v6/v4/v3/v2 截图保留为历史对照。
