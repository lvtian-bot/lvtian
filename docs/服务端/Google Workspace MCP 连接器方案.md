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

主聊天与定时任务的工具均提供 `describe`，通过 MCP `tools/list` 返回已开放动作的参数说明。授权检查通过后，两处可复用同一服务、同一份授权下最近成功获取的说明，命中时直接返回内存缓存。缓存最多 60 秒，Google 返回更短有效期时按其设置执行，显式为 0 时每次查询。重新授权或断开相应服务后，旧缓存失效。实际邮件、文件、日程和任务的读写照常调用 Google。单次调用参数上限为 `12_000` 字节，MCP HTTP 响应上限为 `2 MiB`，回传给模型的序列化结果上限为 `192 KiB`。

## 二、模块入口与调用链路

- **App 端**：[ConnectorsScreen.tsx](../../src/screens/ConnectorsScreen.tsx) → [GoogleWorkspaceConnectorSection.tsx](../../src/components/connectors/GoogleWorkspaceConnectorSection.tsx) → [GoogleConnectorService.ts](../../src/services/GoogleConnectorService.ts)。
- **服务端 HTTP 与 OAuth**：[googleWorkspaceHttp.ts](../../server/src/googleWorkspaceHttp.ts)、[googleOAuthCallback.ts](../../server/src/googleOAuthCallback.ts)、[googleWorkspaceConnector.ts](../../server/src/googleWorkspaceConnector.ts)、[googleWorkspaceGrantStore.ts](../../server/src/googleWorkspaceGrantStore.ts)、[googleWorkspaceOAuth.ts](../../server/src/googleWorkspaceOAuth.ts)。
- **统一服务**。主聊天与原生定时任务共用 OAuth 授权和四项服务的工具范围。账号连接和凭据刷新由同一个服务处理，工具服务统一调用官方 MCP。 [账号连接服务](../../server/src/googleWorkspaceConnector.ts) · [工具服务](../../server/src/googleWorkspaceTools.ts)
- **共用工具定义**。主聊天与原生任务宿主加载同一个 DSH 工具插件，通过私有进程通道调用父服务。父服务验证主聊天来自用户根会话，定时任务来自当前运行的原生 Schedule 投递。 [工具插件](../../server/src/googleWorkspaceToolPlugin.ts) · [私有进程通道](../../server/src/googleWorkspaceToolIpc.ts)
- **专用 Skill**：[lvtian-google-workspace](../../server/skills/lvtian-google-workspace/SKILL.md) 随服务端交付，不写入工作区。Gmail、日历、Drive、Tasks 中至少一项处于 `connected` 时才列出并允许加载这份内置技能，断开最后一项后移除。已有授权在服务重启后先核验，核验失败时隐藏。宿主只接收是否可用，不接收账户或凭据。连接状态改变会刷新[技能目录](服务端架构与协议.md#41-dsh-web-常驻引擎与会话)，无需重启。具体工具仍逐项校验授权，邮件分析仍归 `email-process`。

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

App 按绿天服务地址与访问令牌的组合标识保存上次获取的四项授权状态。进入页面可先显示该状态，联网后后台核对。列表显示各项服务的授权状态，右箭头位置固定。等待核对或暂时无法操作时，右箭头使用禁用色。点开可管理的服务时，操作弹窗显示本轮核对返回的账号邮箱。缓存仅用于展示，账号邮箱和授权中的临时状态不写入缓存。页面以本轮核对结果提供连接、重新授权和断开操作。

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
- **Google 请求确认**。Google 通过 `elicitation/create` 下发确认表单时，主聊天复用已有审批卡。直接同意对应 `ALLOW_ONCE`。Google 返回带显示名称的长期选项时，按此次表单显示，服务端校验选择属于同一审批，再由 MCP 客户端按原调用回传。长期授权由 Google 保存，拒绝时结束该次操作。旧 App 仍可按次同意或拒绝。定时任务遇到 Google 本人确认要求时结束该次操作，返回 `workspace_google_approval_required` 供任务结果报告。
- **超时与取消**。单次工具调用的审批窗口上限为 6 分钟，同时受主聊天审批超时约束。审批超时时停止当前轮次并清除待审批卡。连接器断开对应服务或主聊天停止本轮时，通过 `AbortController` 与 IPC `workspace_cancel` 取消在途请求。
- **已知实现边界与技术约束**：
  - [googleWorkspaceTools.ts](../../server/src/googleWorkspaceTools.ts) 创建 MCP `Client` 时统一使用 `versionNegotiation: { mode: 'auto', probe: { timeoutMs: REQUEST_TIMEOUT_MS } }` 并把请求超时与取消信号传入 `client.connect`：不得使用 `{ pin: '2026-07-28' }`（Google 当前 MCP 端点不支持 `2026-07-28`，会触发 `-32601` 导致全部工具返回 `workspace_unavailable`），也不得将 `pin` 设为 2025 版本（`@modelcontextprotocol/client` 校验禁止）。
  - MCP 调用可区分 Google 授权范围不足（`workspace_google_insufficient_scope`）、身份验证失败（`workspace_google_authentication_failed`）、拒绝访问（`workspace_google_access_denied`）、限流（`workspace_google_rate_limited`）、服务错误（`workspace_google_server_error`）、超时（`workspace_google_timeout`）和 JSON-RPC 错误（`workspace_google_protocol_error`）。无法识别的连接异常返回 `workspace_unavailable`。探测协议版本时遇到 Google 限流，立即结束该次调用。
  - 写操作已发起后遇到异常，保留 `workspace_write_outcome_unknown`，有明确原因时通过 `cause` 补充错误码。绿天应先查询实际状态，避免再次写入。工具层错误结果保持原有处理，不向模型转发 Google 异常的原文。
  - 主聊天 Web 会话与 `events.jsonl` 会记录工具调用入参与输出摘要（截断至 1000 字符），断开连接仅清除本机令牌与中止在途操作，不回溯擦除历史聊天记录。

## 五、部署、存储与 Google Cloud 配置

- **独立配置目录**：在 Linux 上通过环境变量 `LVTIAN_GOOGLE_WORKSPACE_DIR` 指定服务进程专属目录（权限 `0700`），必须位于工作区、网盘可访问目录、服务端 `dataDir` 及运维备份范围之外。
- **配置文件与凭据存储**：目录内 `runtime.json`（权限 `0600`）包含 `account`、`clientId`、`clientSecret`、`redirectUri` 四个字段。刷新令牌使用 HKDF-SHA256 派生密钥加密（AES-256-GCM）写入同目录 `workspace-grant.v1`（权限 `0600`），不传给 App、模型或聊天日志。
- **反向代理**：公网 HTTPS 回调固定为 `https://<域名>/oauth/google-workspace/callback`；反代须保留原始 `Host`、设置 `X-Forwarded-Proto: https`，且访问日志与链路跟踪不记录回调查询字符串。
- **Google Cloud 项目与政策节点**：使用绿天独立的 Google Cloud 项目 `lvtian-366f9`（不复用 `simplejournal`），配置启用 **Use this client for an AI-powered agent** 的 Web OAuth 客户端，并启用四项服务对应的官方 MCP 与产品 API（Google Tasks MCP 不要求单独启用 Tasks API）。Google AI 工具附录要求模型驱动的 Workspace 访问使用官方 MCP 的执行节点为 **2027-02-01**；生产部署需避免外部 Testing 模式，以免非基本身份范围的刷新令牌每 7 天过期。
