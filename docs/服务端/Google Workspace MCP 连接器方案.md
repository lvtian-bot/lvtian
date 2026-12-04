# Google Workspace MCP 连接器

## 一、产品口径与服务范围

App 在「我 → 连接器」分别管理 Gmail、Google 日历、Google Drive 与 Google Tasks 的授权。不合并授权开关。四项服务共用服务端 OAuth、凭据刷新与 MCP 调用层，每项分别配置作用域、端点和工具白名单（见 [配置](../../server/src/googleWorkspaceConfig.ts) 和 [工具策略](../../server/src/googleWorkspaceToolPolicy.ts)）。

| 服务 | OAuth Scope（省略 `https://www.googleapis.com/auth/`） | 主聊天入口 | 主要能力与边界 |
| --- | --- | --- | --- |
| Gmail | `gmail.messages`、`gmail.drafts` | `lvtian_google_gmail` | 搜索、读取、标签、回收站与恢复；读取、创建和修改草稿；不发信。更新草稿须显式确认附件列表，空列表会移除现有附件。 |
| Google 日历 | `calendar.calendarlist.readonly`、`calendar.events` | `lvtian_google_calendar` | 日历与日程查询、增删改、参会人和 Meet；写操作固定 MCP `notificationLevel: NONE`，不将建日程当成通知。 |
| Google Drive | `drive` | `lvtian_google_drive` | 搜索、读取、下载、文件与共享云端硬盘相关元数据、创建文件或文件夹、移入回收站，不永久删除。`drive.file` 无法覆盖用户要求处理的已有文件，故申请 `drive`；应用层仍只允许明列动作。 |
| Google Tasks | `tasks` | `lvtian_google_tasks` | 核对清单及任务、增删改、完成、恢复未完成及恢复删除。 |

授权范围随已开放能力调整。Gmail 的现有范围覆盖邮件整理和草稿，日历和 Tasks 的范围覆盖各自的写操作。Drive 如果只提供读取和新建，可改用 `drive.readonly` 和 `drive.file`。当前仍开放将任意已有文件移入回收站，因此使用 `drive`。 [Google Drive 授权范围](https://developers.google.com/workspace/drive/api/guides/api-specific-auth#drive-api-scopes)

说明：主聊天工具统一提供 `describe` 动作（转发至 MCP `tools/list`，按白名单过滤后返回 schema）；底层参数限制最大 `12_000` 字节，单次 MCP HTTP 响应上限 `2 MiB`，回传给模型的序列化结果上限 `192 KiB`。

## 二、模块入口与调用链路

- **App 端**：[ConnectorsScreen.tsx](../../src/screens/ConnectorsScreen.tsx) → [GoogleWorkspaceConnectorSection.tsx](../../src/components/connectors/GoogleWorkspaceConnectorSection.tsx) → [GoogleConnectorService.ts](../../src/services/GoogleConnectorService.ts)。
- **服务端 HTTP 与 OAuth**：[googleWorkspaceHttp.ts](../../server/src/googleWorkspaceHttp.ts)、[googleOAuthCallback.ts](../../server/src/googleOAuthCallback.ts)、[googleWorkspaceConnector.ts](../../server/src/googleWorkspaceConnector.ts)、[googleWorkspaceGrantStore.ts](../../server/src/googleWorkspaceGrantStore.ts)、[googleWorkspaceOAuth.ts](../../server/src/googleWorkspaceOAuth.ts)。
- **统一服务与分入口授权**：[googleWorkspaceConnector.ts](../../server/src/googleWorkspaceConnector.ts) 持有 OAuth 授权。[googleWorkspaceTools.ts](../../server/src/googleWorkspaceTools.ts) 按父服务确认的调用者裁剪动作并调用官方 MCP。主聊天仅接受用户根会话发起的调用。后台会话以真实 Schedule 投递、已登记根会话与服务端授权进入，按登记范围开放四项服务的只读操作。子代理、其他会话及普通脚本不能借用会话 IPC。
- **主聊天工具桥**：[acpEngineManager.ts](../../server/src/acpEngineManager.ts) 通过 [googleWorkspaceToolOverlay.ts](../../server/src/googleWorkspaceToolOverlay.ts) 挂载 [googleWorkspaceToolPlugin.ts](../../server/src/googleWorkspaceToolPlugin.ts)，私有进程通道见 [googleWorkspaceToolIpc.ts](../../server/src/googleWorkspaceToolIpc.ts)。`describe` 从 Google 当前工具说明中返回应用层允许的动作，后台还会再按会话授权过滤。
- **专用 Skill**：[lvtian-google-workspace](../../server/skills/lvtian-google-workspace/SKILL.md) 随服务端交付，使用 DSH 原生文件系统技能提供器注册。发现 Skill 不会授予工具权限；模型按任务加载正文，邮件分析仍归 `email-process`。

### 指定原生心跳的只读工具

仅从已配置、已登记的原生心跳根会话调用。独立的 `nativeHeartbeatWorkspacePlugin.ts` 通过原生宿主私有 IPC 使用父进程的同一个 `GoogleWorkspaceTools` / 既有授权；不会把连接目录、OAuth 凭据、HTTP Bearer 或主聊天审批权限传给原生宿主或模型。主聊天工具与原有授权/审批行为不变。配置与会话校验见 [自动任务架构](../自动任务/自动任务架构与接口.md#指定心跳的-google-workspace-只读检查)。

| 只读动作 | 服务端固定范围及回传 |
|---|---|
| Gmail `search_threads` | 固定 `is:unread`、`THREAD_VIEW_MINIMAL`，不含垃圾箱。父进程只返回标记为未读的唯一邮件封数（`unit: unread_messages`）和 ID、主题、发件人、日期；不使用 Google 估算或会话内所有邮件总数当作未读封数。按邮件 ID 去重，同一会话的新回复可单独识别。`MINIMAL` 的 Google 响应可能附带摘要，父进程会丢弃，绝不送入任务宿主或模型；不请求正文、原始邮件或附件。 |
| 日历 `list_events` | 只查主日历，固定从检查开始起的 24 小时（UTC）；仅回传标题及起止时间，不回传描述、参会人、会议链接或附件。 |
| 待办 `list_tasks` | 所有列表的未完成、未删除事项；仅回传标题、安排日期与截止日期，不回传备注或附件。 |

Google 游标由父进程保管，心跳不能传入或复用。每次最多读取 12 页、45 秒；Gmail 每页最多 10 个会话。若搜索返回的邮件子集不足，父进程在同一限时内最多补查 6 个由此次未读搜索返回的会话，固定 `get_thread` 的 `messageFormat: MINIMAL` 并校验返回的会话 ID 与邮件数量；心跳模型不能直接调用 `get_thread`。子集无法补齐、游标重复、达到分页上限或 Google 明确提示省略时，返回 `complete:false`，不能作为完整计数或无事项依据。授权失败、超时及无法识别的结果不伪装为零。Gmail 计数只覆盖 Google 搜索可访问的数据。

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

前三个接口沿用绿天 HTTP Bearer 鉴权，App 通过[共用 JSON 客户端](服务端架构与协议.md#5-移动端配合实现)调用，仅允许 HTTPS，不跟随重定向、不自动重试。状态接口遇到旧服务端 `404` 时按未连接显示；连接或断开遇到 `400`、`404`、`503` 仍按连接器不可用处理。Google 授权 URL 仍由 App 校验后交给系统浏览器，不经共用客户端跟随：

| 请求 | 用途 |
| --- | --- |
| `GET /api/connectors/google-workspace` | 读取当前绑定账号及四项服务的授权状态（`disconnected` / `authorizing` / `connected` / `needs_reauth` / `verification_unavailable`）。 |
| `POST /api/connectors/google-workspace/connect?product=<产品>` | 为指定服务生成 10 分钟内一次有效的 Google 授权跳转链接；未配置连接器或服务端正在排空时返回 `503`。 |
| `POST /api/connectors/google-workspace/disconnect?product=<产品>` | 停用指定服务并取消其在途工具请求；最后一项停用后删除本地保存的共享授权凭据。 |
| `GET /oauth/google-workspace/callback` | 接收 Google OAuth 回调，校验并保存凭据后重定向至无查询参数的返回提示页。 |

> 注：单项断开仅清除绿天对该服务的访问登记。由于多服务共用同一个 OAuth 客户端授权，若在 Google 账号第三方权限管理页撤销授权，会同时影响同授权下的所有服务。

## 四、审批、取消与错误处理

- **执行原则**。先确定对用户开放的操作，再申请所需的 OAuth 范围。用户已连接对应服务，且明确交办的动作在当前会话的工具范围内时，直接发起调用。本地执行权限沿用 DSH，四个连接器共用这套调用规则。
- **Google 请求确认**。Google 通过 `elicitation/create` 下发确认表单时，复用主聊天审批卡。直接同意对应 `ALLOW_ONCE`。Google 返回带显示名称的长期选项时，按此次表单显示，服务端校验选择属于同一审批，再由 MCP 客户端按原调用回传。长期授权由 Google 保存，拒绝时结束该次操作。旧 App 仍可按次同意或拒绝。无交互的后台会话遇到 Google 确认时结束该次操作。
- **超时与取消**。单次工具调用的审批窗口上限为 6 分钟，同时受主聊天审批超时约束。审批超时时停止当前轮次并清除待审批卡。连接器断开对应服务或主聊天停止本轮时，通过 `AbortController` 与 IPC `workspace_cancel` 取消在途请求。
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
