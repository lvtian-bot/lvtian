# Google Workspace MCP 连接器方案

**状态：Gmail、日历和 Tasks 已实现授权升级及主聊天工具接入，待 Google 测试账号联调。** App 连接器页面逐项显示 Gmail、Google Drive、Google 日历与 Google Tasks。Drive 目前提供只读授权，主聊天工具待接入。

## 一、交付范围：四项同一版

一次开发、一轮联调、同一版交付 **Gmail、Google 日历、Drive、Tasks**，不以日历先上线、再为其余服务另立开发任务。手机从「我 → 连接器」找到要使用的 Google 服务，点「连接」进入系统浏览器授权，返回 App 查看该项状态；随后在主聊天使用已授权能力。共用 OAuth、凭据刷新、MCP 传输、工具权限、审批和故障处理；仅按产品分别配置范围、端点和工具。四项并行验证；局部故障可隔离，但不能把只有日历可用称作完成四项交付。

| 服务 | 同版验收的使用场景 | 授权与验收要点 |
| --- | --- | --- |
| Gmail | 搜索邮件、读会话及必要附件、标记已读或未读、归档、移到垃圾箱 | 申请 `gmail.messages`，用 Google 测试账号核对授权、附件正文读取和工具执行。授权限于读取和处理已有邮件，不申请发信权限。验证单封邮件与整个会话的操作边界。 |
| Google 日历 | 查看日历列表，查询、新建、修改、删除日程 | 申请 `calendar.calendarlist.readonly` 和 `calendar.events`。验证全日、时区、分页和重复事件。日程规划创建的日程不添加参会人。 |
| Drive | 搜索、读取支持的文件内容；确认后在测试目录创建支持的文件 | 核对格式、大小、实际上传能力、文件权限及 `drive.file` 可见范围；不承诺完整网盘/备份替代。 |
| Tasks | 查看清单，查询、新增、编辑、删除待办，标记完成及恢复未完成 | 申请 `tasks`。重点核对清单归属、完成状态和日期。未给日期的任务不自动补截止日。 |

四项服务的交付范围以官方 MCP 实际支持的操作为准。若某项核心动作不被支持，标清结果和替代用户流程，提请确认是否调整这一版的交付条件。独立的企业微信同步、自动排程和日历浏览页不纳入本次。

## 二、政策与当前仓库

- [Google AI 工具附录](https://workspace.google.com/terms/ai-tools/) 要求由 AI Agent、AI Harness 或模型驱动的 Workspace 数据访问使用 Google MCP；[官方公告](https://workspaceupdates.googleblog.com/2026/11/mcp-servers-cli-standardized-usage-tiers-now-available.html) 的执行节点是 **2027-02-01**。非 AI 驱动的独立确定性集成不因此自动迁移。已登录的 `gcloud` 是项目管理入口，不是 Workspace CLI，也不是用户授权。
- `gcloud` 只读核实 `lvtian-366f9`（显示名 `lvtian`）处于 ACTIVE，旧凭据关联项目编号 `971506484727` 对应 `simplejournal`。当时只查了日历，绿天项目未列出已启用的 Calendar API/MCP；其余服务和写权限待确认。使用绿天自己的 Cloud 项目，不改 SimpleJournal。
- 官方授权沿用 [App 连接页](../../src/screens/ConnectorsScreen.tsx) 和服务端鉴权接口，使用 [Workspace 连接客户端](../../src/services/GoogleConnectorService.ts) 与 [Workspace HTTP 路由](../../server/src/googleWorkspaceHttp.ts)。[主聊天 ACP](../../server/src/acpEngineManager.ts) 使用授权接口所用的同一连接器实例。在服务器完成 Google Workspace 配置后，ACP 启动时自动加载三个服务的工具。Google 凭据和远程调用由绿天服务端持有。
- Google 已在 [官方工具目录](https://developers.google.com/workspace/guides/mcp-server-tools) 列出四项正式发布的服务及工具。以实际目标项目和试点账号成功调用为准，不以公告、`tools/list` 或 OAuth 回跳替代验收。

## 三、共用设计

1. **Cloud 与 OAuth**：经确认后在 `lvtian-366f9` 一次核对并启用四项 MCP 服务，以及 Gmail、日历和 Drive 对应的产品 API。Google Tasks MCP 不要求单独启用 Tasks API。配置独立 OAuth Web 客户端并选择 **Use this client for an AI-powered agent**；登记绿天服务端精确 HTTPS 回调。首版一个部署实例中的一个绑定账号，受众、项目权限和审批按实际 OAuth 范围核查；Gmail/Drive 的高权限范围可能触发额外验证。比较个人模式和自定义方案；外部 Testing 模式下非基本身份范围的刷新令牌一般七天过期，不能作为长期部署方案。部署方一次配置，手机用户不填项目 ID、密钥或授权码。[官方配置指南](https://developers.google.com/workspace/guides/configure-mcp-servers)
2. **授权与连接状态**：共用 [OAuth Web 授权码流程](https://developers.google.com/identity/protocols/oauth2/web-server)，一次性短时 `state` 与 PKCE S256、校验 OIDC 声明签名/发行者/受众/有效期/nonce，以 `sub` 绑定账号；请求离线访问，核对实际授予范围。使用 Google 增量授权按上表申请所选服务的权限，在回调核对实际权限并保留此前已连接的服务。采用按产品记账的工具权限和状态，升级写范围需用户同意，不默认把四项所有读写权限一起索要。共用 OAuth 时 Google 端撤销可能影响同一授权下其他产品；必须向用户区分单项停用和整个 Google 账号授权撤销，不假设 Google 支持仅撤销某一项。刷新单飞且原子更新；区分撤销、权限不足、暂时不可用和限流。凭据仅在服务端私有加密存储，隔离 App、模型、工具进程、工作区、备份和文件接口，代理与应用日志不存授权查询字符串。
3. **产品适配与 ACP**：主聊天 ACP 通过[本地工具插件](../../server/src/googleWorkspaceToolPlugin.ts)及子进程私有 IPC 调用[服务端 Workspace 工具](../../server/src/googleWorkspaceTools.ts)。当前接入 Gmail、日历和 Tasks 的官方 `/mcp/v1`，通过 MCP SDK 发现工具及请求参数，按服务限制可调用的操作。写操作先用绿天审批确认参数。Google 如另行要求审批，展示 Google 的预览并提交单次授权。任一步审批超时，主聊天都会停止本轮并清除该轮待审批卡，重连后也能看到停止状态。断开连接或停止对话时取消在途操作。写入结果未知时先读回核实。Drive 工具待联调。
4. **内容保护与生命周期**：按 [官方安全指南](https://developers.google.com/workspace/guides/configure-mcp-security) 筛查提示和工具返回，外部邮件、事件、附件、文件等当不可信数据；回传模型只给任务所需字段。不记录完整请求响应，不把 Workspace 数据写入长期记忆、索引、调试附件等。使用真实数据前验证模型供应商数据用途、禁训练和留存边界，并排查 ACP 会话、聊天记录、结果、导出和备份是否自动落盘工具原文或含 Workspace 数据的回复。断开或撤销后停止访问、废弃在途结果、清除应清数据与令牌；不能证明留存控制时不上真实数据。附录的 30 天上限指其定义的 Google Technical Information，不是用户数据通用保留期。保留最小脱敏诊断；标准层级每项目每产品每天最多 5,000 个请求，另有速率限制，按服务做节流与探测缓存，不默认升级付费层级。[配额说明](https://developers.google.com/workspace/guides/quota-usage-tiers)

## 四、授权接口与部署

授权接口先支持一台服务实例绑定一个 Google 账号。从「我 → 连接器」查看各项状态，点对应服务的「连接」直接打开系统浏览器，授权后返回绿天查看结果。发起时按交付范围申请该服务的权限，将此前选择连接的服务保留在同一份授权中。旧的只读授权在对应服务显示「重新授权」，逐项升级时保留其他服务状态。已有授权失效或暂时无法验证时，该服务同时提供「重新授权」和「断开连接」。服务端无法处理逐项授权请求时，用户点击连接后看到「暂不可用」。服务端验证 Google 签发的身份令牌和账号，使用实际返回的权限按服务对账；App 授权状态反映各项服务的授权结果。Gmail、日历和 Tasks 授权成功后即可从主聊天调用。真实 Google 授权和工具执行以测试账号联调为准。

| 请求 | 用途 |
| --- | --- |
| `GET /api/connectors/google-workspace` | 读取账号和各项服务的授权状态。 |
| `POST /api/connectors/google-workspace/connect?product=gmail` | 为指定服务创建十分钟内一次有效的授权请求。 |
| `POST /api/connectors/google-workspace/disconnect?product=gmail` | 停用指定服务。最后一项停用后删除绿天存储的共享授权凭据。 |
| `GET /oauth/google-workspace/callback` | 由同机 HTTPS 反代接收 Google 回调，处理后跳到无授权参数的返回提示页。 |

逐项连接和断开需要使用同版服务端。滚动更新期间，旧服务端仍可返回既有授权状态，逐项操作暂不可用。

前三个请求沿用绿天 HTTP Bearer 鉴权，App 使用 HTTPS。测试部署需要针对绿天配置一个启用 AI 智能体属性的 OAuth Web 客户端，登记回调 `https://<域名>/oauth/google-workspace/callback`。反代保持配置中的原始 Host，覆盖 `X-Forwarded-Proto: https`，且访问日志和链路跟踪不保留回调查询字符串。

在 Linux 上通过 `LVTIAN_GOOGLE_WORKSPACE_DIR` 指定服务进程拥有的独立目录，权限为 `0700`。目录内的 `runtime.json` 仅服务进程可读，权限为 `0600`，字段为 `account`、`clientId`、`clientSecret` 和 `redirectUri`。该目录需位于网盘可访问根目录、代理工作区及服务数据目录之外，运维备份排除该目录。刷新令牌存入同目录的加密文件，数据不进入 App 或聊天；重启后首次取状态时验证刷新令牌。单项断开会停用绿天对此服务的访问。要撤销 Google 账号端的同意，可在 Google 账号的第三方连接管理页面操作。

隔离测试环境沿用同一套连接器配置，使用测试账号和测试数据联调。当前 ACP 会话会保留工具交互。启用真实账号前仍需验证模型路由的数据用途和留存、会话存储及备份范围、断开后相关数据清理。Google MCP 尚无独立的 Gmail 附件读取工具，邮件工具可以请求原始 MIME，必要附件能否在结果大小限制内读取还需实测。

## 五、同一轮实施和验收

| 工作 | 通过条件 |
| --- | --- |
| 联调前置检查 | 同轮用受控账号发现四套官方工具并验证最小权限。记录四项的权限、官方能力及实测差异；从任何一个服务取得的握手结果只用于验证共用传输，不作为其他三项开工门槛。 |
| 共用连接能力 | 手机能授权所选服务并看到各自状态；授权拒绝、错账号、回调重放、部分授权、服务端重启与刷新、重新授权、单项停用以及整体断开均经过测试。断开后不再调用；凭据和工具正文不进入日志、工作区、导出或未经允许的留存。 |
| 四项产品验收 | 同一版在真实主聊天中完成上表场景；写入只用隔离测试数据，有确认、有结果读回。验证权限不足、限流和内容注入，单项故障不影响其他已连接项。任何核心场景失败列为交付缺口，不把日历通过视为四项通过。 |
| 切换 | App 连接器页面的日历授权归入 Google Workspace。按四项验收结果切换 Agent 入口。出问题时回滚部署。SimpleJournal、企业微信同步和定时任务不改。 |
