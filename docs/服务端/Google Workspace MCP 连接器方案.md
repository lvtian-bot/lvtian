# Google Workspace MCP 连接器

**当前状态**：App 连接器页已列出 Gmail、Google Drive、Google 日历、Google 待办事项四个独立服务。Gmail、Google 日历、Google Tasks 已接入服务端 OAuth 授权与主聊天 MCP 工具；Google Drive 目前仅接入只读 OAuth 授权（`drive.readonly`），主聊天工具尚未接入。

## 一、产品口径与服务范围

### 1.1 产品口径（已确定）

- **连接器形态**：Gmail、Google Drive、Google 日历、Google Tasks 固定为 **4 个独立连接器**分别授权连接，不合并为单一连接器；每个连接器授权时一次性申请该服务所需的全部权限。
- **Gmail**：支持读取/整理已有邮件及**写草稿**，**不支持发邮件**（当前代码尚未接入写草稿，待补）。
- **Google 日历**：支持日程增删改查以及参会人、Meet 链接等常规字段，**仅限制不发邀请通知**（`notificationLevel: 'NONE'`）（当前 [googleWorkspaceToolPolicy.ts](../../server/src/googleWorkspaceToolPolicy.ts) 仍拒绝参会人/Meet 链接字段，待放开）。
- **Google Drive**：支持**读取、创建与删除**（当前仅接入 `drive.readonly` 授权且未接入主聊天工具，待补）。
- **Google Tasks**：支持完整增删改查（已实现）。

### 1.2 当前工具与范围配置

四项服务共用同一套 OAuth Web 授权、凭据刷新、MCP 传输与审批机制，按服务分别配置 OAuth Scope、MCP 端点与白名单工具（见 [googleWorkspaceConfig.ts](../../server/src/googleWorkspaceConfig.ts) 与 [googleWorkspaceToolPolicy.ts](../../server/src/googleWorkspaceToolPolicy.ts)）：

| 服务 (`product`) | 当前 OAuth Scope（前缀 `https://www.googleapis.com/auth/`） | 主聊天工具名 & MCP 端点 | 允许的读/写动作 | 参数与能力边界（目标口径 vs 现状） |
| --- | --- | --- | --- | --- |
| **Gmail** (`gmail`) | `gmail.messages` | `lvtian_google_gmail`<br>`https://gmailmcp.googleapis.com/mcp/v1` | 读：`search_threads`、`get_thread`、`get_message`<br>写：`update_message_labels`、`trash_message`、`untrash_message` | **目标口径**：读/整理 + 写草稿，不发邮件。<br>**当前现状**：无写草稿及发信权限与工具，待补草稿；附件需通过邮件工具请求原始 MIME |
| **Google 日历** (`calendar`) | `calendar.calendarlist.readonly`<br>`calendar.events` | `lvtian_google_calendar`<br>`https://calendarmcp.googleapis.com/mcp/v1` | 读：`list_calendars`、`list_events`、`search_events`、`get_event`、`suggest_time`<br>写：`create_event`、`update_event`、`delete_event` | **目标口径**：保留参会人、Meet 链接等常规字段，仅限制不发邀请通知（`notificationLevel: 'NONE'`）。<br>**当前现状**：写操作仍拒绝参会人/Meet 链接字段，待放开；已强制附加 `notificationLevel: 'NONE'` |
| **Google Tasks** (`tasks`) | `tasks` | `lvtian_google_tasks`<br>`https://tasksmcp.googleapis.com/mcp/v1` | 读：`list_task_lists`、`list_tasks`、`get_task`<br>写：`create_task`、`update_task`、`complete_task`、`uncomplete_task`、`delete_task`、`undelete_task` | 无 |
| **Google Drive** (`drive`) | `drive.readonly` | 尚未接入主聊天工具（待接 `https://drivemcp.googleapis.com/mcp/v1`） | — | **目标口径**：支持读取、创建与删除。<br>**当前现状**：仅接入 `drive.readonly` OAuth，主聊天工具及增删 Scope 均待补 |

说明：主聊天工具统一提供 `describe` 动作（转发至 MCP `tools/list`，按白名单过滤后返回 schema）；底层参数限制最大 `12_000` 字节，单次 MCP HTTP 响应上限 `2 MiB`，回传给模型的序列化结果上限 `192 KiB`。

## 二、模块入口与调用链路

- **App 端**：[ConnectorsScreen.tsx](../../src/screens/ConnectorsScreen.tsx) → [GoogleWorkspaceConnectorSection.tsx](../../src/components/connectors/GoogleWorkspaceConnectorSection.tsx) → [GoogleConnectorService.ts](../../src/services/GoogleConnectorService.ts)。
- **服务端 HTTP 与 OAuth**：[googleWorkspaceHttp.ts](../../server/src/googleWorkspaceHttp.ts)、[googleOAuthCallback.ts](../../server/src/googleOAuthCallback.ts)、[googleWorkspaceConnector.ts](../../server/src/googleWorkspaceConnector.ts)、[googleWorkspaceGrantStore.ts](../../server/src/googleWorkspaceGrantStore.ts)、[googleWorkspaceOAuth.ts](../../server/src/googleWorkspaceOAuth.ts)。
- **主聊天 ACP 工具桥**：[acpEngineManager.ts](../../server/src/acpEngineManager.ts) 启动时读取 [googleWorkspaceToolOverlay.ts](../../server/src/googleWorkspaceToolOverlay.ts)，在 ACP 子进程挂载 [googleWorkspaceToolPlugin.ts](../../server/src/googleWorkspaceToolPlugin.ts)，通过子进程私有 IPC（[googleWorkspaceToolIpc.ts](../../server/src/googleWorkspaceToolIpc.ts)）调用主进程的 [googleWorkspaceTools.ts](../../server/src/googleWorkspaceTools.ts) 执行 `@modelcontextprotocol/client` Streamable HTTP 请求。仅主代理（`main`）根会话可调用，子代理禁止调用。

### 指定原生心跳的只读工具

仅从已配置、已登记的原生心跳根会话调用。独立的 `nativeHeartbeatWorkspacePlugin.ts` 通过原生宿主私有 IPC 使用父进程的同一个 `GoogleWorkspaceTools` / 既有授权；不会把连接目录、OAuth 凭据、HTTP Bearer 或主聊天审批权限传给原生宿主或模型。主聊天工具与原有授权/审批行为不变。配置与会话校验见 [自动任务架构](../自动任务/自动任务架构与接口.md#指定心跳的-google-workspace-只读检查)。

| 只读动作 | 服务端固定范围及回传 |
|---|---|
| Gmail `search_threads` | 固定 `is:unread`、`THREAD_VIEW_MINIMAL`，不含垃圾箱。父进程只返回标记为未读的唯一邮件封数（`unit: unread_messages`）和 ID、主题、发件人、日期；不使用 Google 估算或会话内所有邮件总数当作未读封数。按邮件 ID 去重，同一会话的新回复可单独识别。`MINIMAL` 的 Google 响应可能附带摘要，父进程会丢弃，绝不送入任务宿主或模型；不请求正文、原始邮件或附件。 |
| 日历 `list_events` | 只查主日历，固定从检查开始起的 24 小时（UTC）；仅回传标题及起止时间，不回传描述、参会人、会议链接或附件。 |
| 待办 `list_tasks` | 所有列表的未完成、未删除事项；仅回传标题、安排日期与截止日期，不回传备注或附件。 |

Google 游标由父进程保管，调用方不能传入或复用。每次最多读取 12 页、45 秒；Gmail 每页最多 10 个会话。若搜索返回的邮件子集不足，父进程在同一限时内最多补查 6 个由此次未读搜索返回的会话，固定 `get_thread` 的 `messageFormat: MINIMAL` 并校验返回的会话 ID 与邮件数量；心跳模型不能直接调用 `get_thread`。子集无法补齐、游标重复、达到分页上限或 Google 明确提示省略时，返回 `complete:false`，不能作为完整计数或无事项依据。授权失败、超时及无法识别的结果不伪装为零。Gmail 计数只覆盖 Google 搜索可访问的数据。

## 三、OAuth 授权与 HTTP 接口

### 3.1 授权流程与增量合并

1. 从「我 → 连接器」点击某项服务的「连接」或「重新授权」，服务端生成一次性授权 URL（有效期 10 分钟），由 App 打开系统浏览器完成 Google 授权。
2. 授权请求使用 OAuth 2.0 授权码流程，固定携带：
   - `scope`：`openid`、`email` 及所选服务的对应 Scope；
   - `access_type=offline`、`include_granted_scopes=true`、`prompt=consent`、`login_hint=<配置邮箱>`；
   - 随机 `state`、OIDC `nonce` 与 PKCE `S256`（`code_challenge` / `code_verifier`）。
3. 回调校验 `state`、`id_token`（签名、发行者、受众、`nonce`、`email_verified === true`、邮箱及 `sub` 与配置/既有绑定账号一致），并按实际返回 `scope` 核对已授权服务，将本次结果与已有授权合并写入。
4. 若服务端升级了某项服务的 Scope（例如早期只读授权升级至读写），未覆盖新 Scope 的旧服务状态显示为 `needs_reauth`（「需要重新授权」），其余服务保持原状态。

### 3.2 服务端接口

前三个接口沿用绿天 HTTP Bearer 鉴权，仅通过 HTTPS 对接 App：

| 请求 | 用途 |
| --- | --- |
| `GET /api/connectors/google-workspace` | 读取当前绑定账号及四项服务的授权状态（`disconnected` / `authorizing` / `connected` / `needs_reauth` / `verification_unavailable`）。 |
| `POST /api/connectors/google-workspace/connect?product=<产品>` | 为指定服务生成 10 分钟内一次有效的 Google 授权跳转链接；未配置连接器或服务端正在排空时返回 `503`。 |
| `POST /api/connectors/google-workspace/disconnect?product=<产品>` | 停用指定服务并取消其在途工具请求；最后一项停用后删除本地保存的共享授权凭据。 |
| `GET /oauth/google-workspace/callback` | 接收 Google OAuth 回调，校验并保存凭据后重定向至无查询参数的返回提示页。 |

> 注：单项断开仅清除绿天对该服务的访问登记。由于多服务共用同一个 OAuth 客户端授权，若在 Google 账号第三方权限管理页撤销授权，会同时影响同授权下的所有服务。

## 四、审批、取消与错误处理

- **双层写操作确认**：白名单写工具在执行前先经绿天主聊天审批确认工具名与参数；若 Google MCP 服务端通过 `elicitation/create` 另行下发确认表单（仅支持单字段 `approval_choice` 且含 `ALLOW_ONCE`），则转发给绿天审批卡由用户二次确认。
- **超时与取消**：审批窗口上限 6 分钟；任一步审批超时或被拒绝后，停止当前主聊天轮次并清除本轮待审批卡。在连接器断开对应服务或主聊天停止本轮时，通过 `AbortController` 与 IPC `workspace_cancel` 取消在途请求。
- **已知实现边界与技术约束**：
  - [googleWorkspaceTools.ts](../../server/src/googleWorkspaceTools.ts) 创建 MCP `Client` 时统一使用 `versionNegotiation: { mode: 'auto', probe: { timeoutMs: REQUEST_TIMEOUT_MS } }` 并把请求超时与取消信号传入 `client.connect`：不得使用 `{ pin: '2026-07-28' }`（Google 当前 MCP 端点不支持 `2026-07-28`，会触发 `-32601` 导致全部工具返回 `workspace_unavailable`），也不得将 `pin` 设为 2025 版本（`@modelcontextprotocol/client` 校验禁止）。
  - 当前 `GoogleWorkspaceTools` 的 `catch` 块将 MCP 调用期异常（含 `onInsufficientScope`、HTTP 429 限流、5xx 与超时）统一返回 `workspace_unavailable`（已发出写调用后异常则返回 `workspace_write_outcome_unknown`），尚未按错误子类型细分返回码；
  - 每次工具调用新建 MCP `Client` 并关闭，尚未做 `tools/list` 探测缓存或按服务限流；
  - 主聊天 ACP 会话与 `events.jsonl` 会记录工具调用入参与输出摘要（截断至 1000 字符），断开连接仅清除本机令牌与中止在途操作，不回溯擦除历史聊天记录。

## 五、部署、存储与 Google Cloud 配置

- **独立配置目录**：在 Linux 上通过环境变量 `LVTIAN_GOOGLE_WORKSPACE_DIR` 指定服务进程专属目录（权限 `0700`），必须位于工作区、网盘可访问目录、服务端 `dataDir` 及运维备份范围之外。
- **配置文件与凭据存储**：目录内 `runtime.json`（权限 `0600`）包含 `account`、`clientId`、`clientSecret`、`redirectUri` 四个字段。刷新令牌使用 HKDF-SHA256 派生密钥加密（AES-256-GCM）写入同目录 `workspace-grant.v1`（权限 `0600`），不传给 App、模型或聊天日志。
- **反向代理**：公网 HTTPS 回调固定为 `https://<域名>/oauth/google-workspace/callback`；反代须保留原始 `Host`、设置 `X-Forwarded-Proto: https`，且访问日志与链路跟踪不记录回调查询字符串。
- **Google Cloud 项目与政策节点**：使用绿天独立的 Google Cloud 项目 `lvtian-366f9`（不复用 `simplejournal`），配置启用 **Use this client for an AI-powered agent** 的 Web OAuth 客户端，并启用四项服务对应的官方 MCP 与产品 API（Google Tasks MCP 不要求单独启用 Tasks API）。Google AI 工具附录要求模型驱动的 Workspace 访问使用官方 MCP 的执行节点为 **2027-02-01**；生产部署需避免外部 Testing 模式，以免非基本身份范围的刷新令牌每 7 天过期。
