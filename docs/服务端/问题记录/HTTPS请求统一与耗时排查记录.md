# HTTPS 请求统一与耗时排查记录

## 当前结论与验证边界

- **已验证的代码与架构事实**：
  1. 移动端绿天服务端 JSON 业务请求统一经过 [HTTP 客户端](../../../src/services/assistantHttpClient.ts) 和 [操作诊断](../../../src/services/operationDiagnostics.ts)。业务请求与会话兑换共用[传输适配](../../../src/services/assistantTransport.ts)。Android 独立连接池和只读重试规则见[客户端传输与超时](../服务端架构与协议.md#5-移动端配合实现)。
  2. 通过服务端 JSON 响应 >= 1 KiB 自动 level 6 `gzip` 压缩（[`httpJson.ts`](../../../server/src/httpJson.ts)）、Node HTTP `keepAliveTimeout = 65_000` / `headersTimeout = 66_000` 与停机空闲连接释放（[`server.ts`](../../../server/src/server.ts)）、动态归档按文件 `lstat` 元数据缓存（[`moments.ts`](../../../server/src/moments.ts)）、原生任务只读目录查询并发单飞（[`nativeTaskService.ts`](../../../server/src/nativeTaskService.ts)）、移除连接测试 `/health` 与系统文件首进 `/api/files/info` 两次串行往返，以及为只读幂等 GET 请求增加 4s/5s 响应头停滞单次重发，已针对日志暴露的核心瓶颈落地首批 5 项优化。
- **2026-12-17 真机复核**。Wi-Fi 下再次出现成组 HTTP 超时。17 条带编号的超时在 Caddy 和绿天服务端均无匹配记录，另有 2 条慢请求到达 Caddy 前已耗时约 8 秒和 12 秒。期间聊天 WebSocket 多次正常建连、认证和对账。12:36:48 起 HTTP 逐步恢复。详见[午间多接口阻塞与恢复](#2026-12-17-午间多接口阻塞与恢复)。
- **当前优先假设**。手机端取消超时请求后，OkHttp 可能继续复用已经无法通信的 HTTP/2 连接，导致后续多个页面持续超时。已在本地复现这个机制。真机仍需区分连接复用、原生请求调度和链路异常，首次失去响应与自行恢复的触发条件尚待确认。详见[新旧鉴权对照与连接复用实验](#新旧鉴权对照与连接复用实验)。
- **2026-12-16 真机复核**。晚间 27 条 HTTP 超时记录均已进入业务请求阶段，26 条在绿天服务端查不到对应的接收记录，另 1 条到达时已过去约 375 秒。详见[晚间多接口超时](#2026-12-16-晚间多接口超时)。下午的 ChatGPT 授权异常已通过重新登录恢复，详见[模型切换与账号授权](#2026-12-16-模型切换与账号授权)。
- **验证范围与遗留边界**：
  - 基线问题分析依据 `2026-12-07` Android 真机（`0.4.2` / `0.4.1`）导出的真实诊断日志；
  - 改动已通过本地 TypeScript、ESLint、11 个受影响移动端 Jest 测试套件（177 项用例）以及 8 个服务端测试文件（113 项用例）回归验证；
  - 首刷耗时、压缩收益和重试效果尚无上线后的真机对照数据。日常使用中若再次出现等待响应头超时，再结合 Android 诊断日志和生产日志排查。
  - 2026-12-11 从 VPS 直连和通过生产 HTTPS 入口读取任务列表、动态首页，共 12 次均成功。Caddy 与绿天服务端的空闲连接时限不同，尚无证据表明与历史超时有关。详见下方生产核查记录。
  - 2026-12-16 上午 Android 0.5.0 真机上，连接测试与系统文件读取再次超时，退出并重开 App 后恢复。当时的 `response_headers` 诊断覆盖会话令牌获取和业务请求等待，无法定位两者中的具体阻塞点。晚间样本已能分别识别这两个阶段。

---

## 2026-12-17 午间多接口阻塞与恢复

- 北京时间 12:38:15 导出的 Android 0.5.1 诊断中，从 12:19:59 开始的技能查询，到 12:36:14 开始的权限、模型和额度查询，共记录 17 条带编号的超时。App 在操作开始后 4–6 毫秒进入业务请求调用，均未收到响应头。生产 Caddy 访问日志和绿天服务端接收日志均无对应编号。同期已有成功请求可以在两处按编号匹配。任务列表另有一次重试后超时，当前诊断未给任务列表请求编号，无法逐条归因。成功请求存在抽样，失败记录也可能合并。
- 12:36:36.751 和 12:36:40.450 开始的两次模型查询几乎同时到达 Caddy（12:36:48.485 和 12:36:48.477），通过 HTTP/2 分别在约 21 和 31 毫秒内完成，绿天服务端分别耗时 20 和 28 毫秒。手机端总耗时约 11.9 和 8.2 秒。12:36:54 前后，权限和模型读取降至 0.53–0.56 秒，账号额度读取用时 1.34 秒，其中约 0.99 秒在服务端。后续任务列表读到 0.48–0.53 秒，12:38 的技能查询用时 0.36 秒。
- 12:19 至 12:36 期间 8 次聊天 WebSocket 建连均完成认证与对账，耗时 1.70–2.47 秒。12:36:11 同一连接约 0.29 秒探活成功，该连接延续到 HTTP 恢复之后。手机记录的网络类型为 Wi-Fi。部分超时横跨后台，导出的总耗时可能包含计时器延迟。
- 成功的业务 HTTP 请求走 HTTP/2，聊天 WebSocket 在 Caddy 经 HTTP/1.1 升级。Android 上业务 HTTP 的 Expo Fetch 客户端与 React Native WebSocket 分别创建和取得 OkHttp 客户端。现有诊断在调用网络库前打点，Caddy 日志在 HTTP 请求结束后写入。两者之间缺少客户端请求调度、连接获取与发出请求头的时间，无法据此确认 HTTP/2 连接复用、Wi-Fi 或入口握手是具体原因，也无法确认自行恢复的触发条件。

### 新旧鉴权对照与连接复用实验

- **旧版真机记录**。12 月 13 日 0.4.7 在 Wi-Fi 下 12:21:13 完成聊天同步，12:21:19 技能查询超时，12:21:43 动态首屏重试后仍超时。12 月 16 日 0.4.9 在 Wi-Fi 下 09:07、10:35、10:39 三次聊天认证和同步均成功，紧跟的技能请求均在等待响应头时超时。后两次横跨后台。旧版已经出现相似症状，当时欠缺入口日志，无法认定为同一根因。各次导出的最近 50 条操作有重叠，网络类型和使用场景也不同，无法换算版本失败率。
- **请求入口**。对照 0.4.9（`38907e1`）与 0.5.1（`b4111de`）的 [HTTP 客户端](../../../src/services/assistantHttpClient.ts)。旧版直接带静态令牌，新版可直接使用聊天认证写入的短期令牌，缺少有效令牌时才需兑换，连接测试另行强制验证。两版的业务请求都通过 Expo Fetch 发送。17 条带编号的超时均只有一次业务调用，没有会话兑换或 401 刷新。隔离运行两版请求代码并接入本地 Node HTTP/2 测试传输，令牌可用时四个并发读取均立即进入传输层，模拟共享连接停滞后两版均超时，任务的重发也失败，独立连接成功。
- **取消与换连接**。项目安装的 React Native 0.88.2 在 `OkHttpClientProvider.createClientBuilder` 里把连接、读取和写入超时设为 0。Expo Fetch 从该客户端派生请求，取消调用时执行 `Call.cancel()`。在依赖声明的 OkHttp 4.9.2 中，[本地取消 HTTP/2 流](https://github.com/square/okhttp/blob/parent-4.9.2/okhttp/src/main/kotlin/okhttp3/internal/connection/RealConnection.kt#L649-L677)允许保留原连接。[流超时后的探活](https://github.com/square/okhttp/blob/parent-4.9.2/okhttp/src/main/kotlin/okhttp3/internal/http2/Http2Connection.kt#L490-L522)有独立的失效判定。App 的总时限可以结束本次等待，无法保证下一次换连接。
- **隔离实验**。在 JVM 上使用 OkHttp 4.9.2 和本机明文 HTTP/2 服务，先成功读取一次，再让测试端丢弃第一条连接上的后续数据，新连接始终可用。每次更换模拟令牌。原生读取超时为 0、外部 380 毫秒取消时，连续四次请求都走第一条连接，移除空闲连接后立即走第二条连接并返回 200。改成原生读取超时 220 毫秒，前三次读取超时，等待 1.25 秒后第四次自动走第二条连接并返回 200。两轮结果一致。时限仅用于加速实验。未覆盖 Android 前后台、生产 TLS 和真实网络，实验能说明连续失败如何发生，不能单独证明手机当时复用了哪条连接。

### 连接恢复改动

Android 服务端 JSON 请求与会话兑换使用独立连接池。首次请求等待响应头达到重试阈值时，先切换连接池再发出只读重试。多个请求使用同一池时，迟到的超时只针对旧池。诊断中对照同一操作的两次请求编号、响应头耗时与入口日志，检查首轮停滞后能否在业务总时限内恢复。真机阻塞频率与恢复耗时仍需新 APK 使用样本。

## 2026-12-16 晚间多接口超时

- 北京时间 22:07:20 导出的 Android 0.5.0 诊断含两个热更新版本的记录。将 19:44 起带请求编号的 40 条业务请求与生产服务日志逐条核对。13 条成功或恢复记录全部匹配 HTTP 200。27 条超时都在操作开始后 3–8 毫秒调用网络库，均未记录响应头。手机会抽样记录成功请求并合并重复失败，不能据此估算实际失败率。
- 26 条超时在绿天服务端没有匹配的 `received` 记录。唯一例外是 19:59:00 开始的技能查询，服务端到 20:05:15 才收到，20 毫秒内写完 HTTP 200。该请求跨越 App 后台时段，手机记录的总耗时包含计时器可能推迟的时间。
- 20:54 至导出时，技能查询超时 8 条，权限、模型和用量读取各超时 3 条，均无对应服务端接收记录。同期 9 次聊天重连均通过认证，21:41 技能查询曾成功。手机没有模型切换提交结果，服务端也未记录对应的模型写入请求。导出后 22:08:48 四类读取均在服务端返回 200，手机是否收到未知。
- [手机调用点](../../../src/services/assistantHttpClient.ts)位于调用 `expo/fetch` 前，[服务端接收点](../../../server/src/server.ts)位于解析请求地址后、鉴权前。故障当时生产 Caddy 尚未启用逐请求访问日志。现有证据不能确认连接复用、网络中断或代理阻塞中的哪一种导致超时。
- 22:18 在生产 Caddy 的绿天站点启用脱敏访问日志。通过本机 HTTPS 入口验证健康检查返回 200，未携带凭据的模型查询返回预期的 401，同一编号能匹配 Caddy 与绿天服务端记录。隔离测试另覆盖上游连接失败时的 502 和错误日志脱敏。尚未采集到开启日志后的真机故障样本。
- 下次复现时，在 `journalctl -u caddy -o cat` 中按手机的 `traceId` 查找 `http.log.access.lvtian`，与绿天服务端的 `received`、`closed` 对照。仅接受 UUID v4，缺失或格式不符时记为 `none`。访问记录在请求结束时写入，可用 `ts` 减去 `duration`（秒）估算入口收到请求的时间。`upstream_latency_ms` 和 `upstream_duration_ms` 分别表示上游响应头等待和上游总耗时（毫秒）。未查到记录时先确认日志配置仍生效、请求已结束且查询时段覆盖迟到请求。

## 2026-12-16 模型切换与账号授权

- Android 0.5.0 在 Wi-Fi 下于 16:07 和 16:11 两次切换模型超时。第二次跨越后台，回到前台才记录超时。16:33:39 手机再次发起切换，57.567 秒后收到 HTTP 200 并确认目标模型，服务端配置文件于 16:34:36 写入。16:46 权限、模型、技能、用量再度一起超时，聊天连接仍能认证并同步。
- 16:51 连接编号重新从 1 开始，技能、权限和模型读取均成功。此时主聊天仍返回上游认证错误。服务端直接读取 ChatGPT 额度得到 401，授权记录的到期时间尚未到达。16:56:36 更新授权后下一轮聊天完成，服务端直接查询额度返回 200 且有可用额度窗口。
- 在隔离测试中复现过三种问题。业务请求传入取消信号时，兑换的 8 秒默认时限失效。旧请求收到 401 后强制刷新会清掉已更新的会话。重连成功时正在等待兑换的请求仍等待原来的兑换。已分别恢复独立时限、按失败令牌有条件作废、用同一身份的有效新会话唤醒普通等待者。Android 挂起 JS 期间可能推迟计时器回调，回前台时按原截止时间清理。模拟测试覆盖并发取消、迟到结果和回前台，待 Android 真机验证。
- 旧版 `response_headers` 包括等待会话令牌、首次业务请求和 401 刷新。生产入口缺少同期逐请求记录。现有证据无法将 57 秒延迟归因于某一环节。后续用[请求编号与阶段耗时](../../运维与排障/故障排查与速查手册.md)对照，单独核对额度响应内的账号状态。

## 2026-12-07 基线诊断日志排查

### 1. 日志样本概况与实测基线

基于 `2026-12-07T04:28:30Z`（北京时间 `12:28:30`）导出的 Android 诊断日志（覆盖 `0.4.1` 与 `0.4.2` 运行期间记录）：

- **物理往返延迟（RTT）基线**：
  - 轻量 HTTP 读取 `server_file_info` 与 `server_file_list` 在 Wi-Fi 与蜂窝网络下耗时接近：`340–404 ms`（如 `01:52:31` 蜂窝下 `server_file_info` 耗时 `351 ms`、`server_file_list` 耗时 `345 ms`；`16:09:03` Wi-Fi 下分别为 `340 ms`、`353 ms`）。
  - 主聊天 WebSocket 切回前台短探活（`foreground_probe_alive`）耗时 `307–330 ms`（如 `16:11:05` `307 ms`、`16:11:50` `326 ms`、`16:59:35` `330 ms`），与 HTTP 单次 RTT 吻合。
- **健康 Wi-Fi 下两次 15 秒无响应头超时**：
  - `2026-12-07T03:32:00.657Z`：`automatic_task`（`task_catalog`）在 Wi-Fi 下进入 `response_headers` 阶段后等待满 `15005 ms` 超时，未收到服务端响应头，未切网。
  - `2026-12-07T03:35:37.382Z`：`moments`（`moments_first_page`）在 Wi-Fi 下进入 `response_headers` 阶段后等待满 `15010 ms` 超时（`startedAt: 03:35:22.372Z`），同样停滞在 `response_headers`，而此前与紧随其后的同网络请求均可在几百毫秒内正常返回。
- **动态首屏（`moments_first_page`）与任务查询耗时拆分**：
  - `moments_first_page`：`headersElapsedMs` 为 `488–1152 ms`，总耗时 `582–1908 ms`（如 `15:16:07` `headersElapsedMs: 1152 ms`、总耗时 `1908 ms`；减去约 `320 ms` 网络 RTT 后，服务端扫描目录、读取全文、YAML 解析与计算 SHA-256 修订哈希约占 `200–830 ms`，响应体传输占 `94–756 ms`）。
  - `task_catalog`：`headersElapsedMs` 为 `324–444 ms`，总耗时 `457–740 ms`（未压缩 JSON 响应体读取耗时约 `100–341 ms`）。
  - `task_history` 与 `task_result`：并发打开任务详情时先串联触发 `catalog()`，实测 `task_history` 响应头耗时 `344–584 ms`，`task_result` 响应头耗时 `420–991 ms`（如 `15:13:36` `headersElapsedMs: 991 ms`、总耗时 `994 ms`）。
- **系统文件入口串行 2-RTT 放大**：
  - 每次新身份进入系统文件页固定先请求 `/api/files/info`（约 `340–396 ms`），成功后再请求 `/api/files/list`（约 `345–404 ms`），首屏实际必耗 2 次完整 RTT（约 `693–800 ms`）。
- **其他排查发现的现象**：
  - 主聊天 WebSocket 连接记录中，只要离开前台超过 30 秒，回前台就会触发 `foreground_reconnect` 无条件新建连接（例如 `16:41:21` 样本中 `backgroundMs: 38458` 而 `lastServerMessageAgeMs` 仅 `1536 ms` 仍重建握手），重连期间可能增加全链路建连/并发竞争窗口。
  - 原先仍有 10 处绿天服务端请求（`AssistantClient` 的测连/权限/模型/技能/会话重置/分页历史/工具详情/后台聊天对账、`chatBackgroundPush`、`chatNotifications`）未纳入操作诊断，无法在日志中完整还原所有客户端请求的阶段耗时与失败原因。

---

## 本次已落地的 5 项优化（2026-12-07）

1. **统一剩余 10 处绿天服务端 HTTP 请求**：
   - 将 `AssistantClient.ts`（除既有通过的 `testConnection` 外，补全 `fetchPermissionMode`、`updatePermissionMode`、`fetchModelSelection`、`updateModelSelection`、`resetSession` HTTP 兜底、`fetchSkills`、`readChatResource`、`fetchBackgroundChat`）、`chatBackgroundPush.ts`（`updateDevice`）和 `chatNotifications.ts`（`readNotificationReply`）全部迁入 [`assistantHttpClient.ts`](../../../src/services/assistantHttpClient.ts)；
   - 在 [`operationDiagnostics.ts`](../../../src/services/operationDiagnostics.ts) 补齐 `remote_permission_*`、`remote_model_*` 与 `chat_*` 请求类别及 `retried` 去重签名字段。
2. **服务端 JSON 自动 `gzip` 压缩与 HTTP 长连接保活**：
   - 新增 [`server/src/httpJson.ts`](../../../server/src/httpJson.ts)，对所有 JSON HTTP 路由在体积 >= 1 KiB 且请求头 `Accept-Encoding` 支持 `gzip`（含 `*`、尊重 `q=0` 显式拒绝）时使用 level 6 压缩并附带 `Vary: Accept-Encoding`、`Content-Length`。
   - [`server/src/server.ts`](../../../server/src/server.ts) 设置 `httpServer.keepAliveTimeout = 65_000`、`headersTimeout = 66_000`（高出主流反代默认 60 秒空闲超时），并在 `stop()` 停机时调用 `closeIdleConnections()` 及 5 秒兜底 `closeAllConnections()`，避免长连接残留拖慢停机或升级。
3. **服务端 `MomentsArchive` 元数据缓存与 `NativeTaskService` 并发单飞**：
   - [`server/src/moments.ts`](../../../server/src/moments.ts) 增加基于 `lstat`（`mtimeMs`、`ctimeMs`、`size`、`ino`）的 `MomentsArchive` 内存缓存，列表按 16 并发读取并在完整扫描后清理已被外部删除的失效缓存；[`momentsHttp.ts`](../../../server/src/momentsHttp.ts) 在重写摘要或删除后主动失效对应条目的缓存，`read(id)` 校验分支仍默认强制直读磁盘。
   - [`server/src/nativeTaskService.ts`](../../../server/src/nativeTaskService.ts) 将只读 `catalog()`、`history()` 与 `getResult()` 经带身份校验的 `readCatalog()` 单飞合并，写操作（`save`/`begin`/`update`/`delete`/`close`）绕过并即时清空在途单飞句柄。
4. **移除 2 处冗余串行 RTT**：
   - `AssistantClient.testConnection` 移除前置无鉴权 `GET /health`，直接单次请求 `GET /api/info` 同时读取版本号与当前权限模式；
   - `OnlineFileBrowser` 与 `onlineFiles.ts` 移除首进系统文件页前的 `GET /api/files/info` 请求，空路径直接调用 `GET /api/files/list` 由服务端返回默认主目录。
5. **只读幂等 GET 停滞快速重试**：
   - [`assistantHttpClient.ts`](../../../src/services/assistantHttpClient.ts) 为显式开启 `stalledHeadersRetryMs` 的 `GET` 请求（任务、动态、系统文件只读、`readChatResource`、`fetchBackgroundChat` 设为 5 秒，`readNotificationReply` 设为 4 秒）增加单次响应头停滞快速重试：在总超时截止前未收到响应头时，中止首轮请求并用独立 `AbortController` 发起一次重试，同时在诊断中记入 `retried: true`。总超时、非 GET 请求、已收到响应头等待正文以及快速出错场景绝不重试。

---

## 2026-12-07 排查线索

以下线索来自当时的日志与源码排查。2026-12-11 已从待办中移除相关事项，日常使用中出现具体问题时再排查。

1. **主聊天 WebSocket 超 30 秒后台无条件强制重建**：可评估对近几秒内仍有下行收包的连接改用轻探活确认假死后再重连，减少重连抖动与并发通道切换。
2. **原生自动任务列表与详情返回体精简**：`/api/tasks?view=native` 仍返回历史已停用/已结束任务及完整字段，可评估筛选或分页机制进一步压缩体积。
3. **Caddy 反向代理协同核查**。日常使用中若再次出现等待响应头超时，结合 Android 诊断日志和生产日志核查重试结果及长连接保活参数。
4. **上游依赖接口的短时缓存与后台刷新**：评估 `/api/account-usage`、Google Workspace 连接器状态等外部依赖接口在多页入口下的响应体验。
5. **WebDAV 独立 HTTP 栈**：`WebDavProvider.ts` 当前不经过 `assistantHttpClient.ts`，若后续需要统一原生请求栈或诊断，再结合公网协议加密规则一并改造。

## 2026-12-11 生产链路核查

- 绿天服务端和 Caddy 均在运行。从 VPS 分别直连服务端和通过生产 HTTPS 入口，对任务列表和动态首页各请求三次，每条路径共六次，均返回 HTTP 200，均启用 gzip。直连总耗时 9–33 毫秒，经 HTTPS 总耗时 31–59 毫秒。本次样本覆盖 VPS 发起的请求，Android Wi-Fi、蜂窝和切网行为仍无更新后的对照数据。
- 检查了 Caddy 2.11.9 的运行配置和生产服务端产物。绿天站点的反向代理未覆盖上游空闲连接时限，使用 Caddy 默认的 2 分钟，绿天服务端配置为 65 秒。[Caddy 反向代理文档](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy)
- 自 12 月 7 日 17:39 至本次核查，Caddy 日志中有两次绿天聊天建连返回 502。两次均为服务启动后约 1–2 秒连接上游被拒绝。同时有一次动态列表的响应流关闭记录，代理记录耗时约 6 毫秒。生产 Caddy 未开启该站点的逐请求访问日志。现有记录无法回溯手机上是否再次出现 15 秒停滞，也无法将历史停滞归因于空闲连接时限。
- 服务端同期记录 11 次 WebSocket 心跳超时。当前客户端代码及已有测试确实约定在后台满 30 秒后重建连接，即使刚收到消息。服务端日志没有手机前后台状态，无法据此量化回前台重连对发消息的影响。
- 生产任务目录返回 21 条任务，其中 13 条活跃、8 条已结束。App 收到后只展示活跃任务。任务目录响应压缩后约 16.7 kB，本次样本未显示需要优先做分页或筛选。账号额度和 Google 连接器已有客户端显示缓存和服务端复用机制。WebDAV 直连第三方服务，本轮未覆盖这条链路。

## 2026-12-16 添加设备公钥后测试连接超时

- 北京时间 11:27，手机聊天连接认证失败，连接测试报告未授权。11:34:06，服务端现用授权文件写入，其中的 Ed25519 公钥经运行版本的解析器校验通过。
- 手机的 Wi-Fi 记录中，11:33、11:35 和 11:37 三次连接测试均在约 6 秒时超时。11:34 的系统文件列表请求横跨授权文件写入时刻，约 10 秒后超时。四次均记录为 `response_headers`。该阶段标记早于会话令牌获取，无法判断业务 GET 是否已发出。同期服务端日志缺少可匹配的 HTTP 请求记录。
- 11:49 重开 App 后，主聊天重新建连，约 1.6 秒通过认证、2.5 秒完成 50 条消息的同步。技能列表 HTTP 请求也返回 200。该样本确认了恢复时序，超时根因及重开是否为恢复的必要条件尚未确定。
