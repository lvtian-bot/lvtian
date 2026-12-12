# Google Workspace MCP 协议版本问题记录

## 结论与验证范围

主聊天调用 Gmail、Tasks 工具曾返回 `workspace_unavailable`。旧客户端固定使用 `2026-07-28`，当时 Google 的四个 MCP 端点都拒绝该版本。现已改用自动协商。协议回退测试和三个服务的无鉴权工具列表查询通过。真实账号下的读写、审批和跨服务授权仍缺少验收记录。

## 2026-12-02 协议探测

- 主聊天调用 `lvtian_google_gmail` 的 `describe` 与 `search_threads`，均返回 `{"error":"workspace_unavailable"}`。
- 同一连接器的 `lvtian_google_calendar` 返回 `workspace_not_authorized`。两者错误码不同：前者是调用异常，后者是日历未授权。
- 连接器配置与授权正常：`/var/lib/lvtian-credentials/google-workspace/` 目录 0700、`runtime.json` 0600，属主与服务进程一致，配置校验通过；Gmail 已包含在授权范围内，否则会与日历一样返回 `workspace_not_authorized`。
- 网络正常：`https://gmailmcp.googleapis.com/mcp/v1` 可直连，DNS 与建连合计约 0.5 秒。

### 复现与证据

四个端点均接受 `2025-11-25` 和 `2025-06-18`。不带凭据与使用无效凭据时的结果一致，可直接对比不同版本的握手响应。

```bash
curl -sS -X POST https://gmailmcp.googleapis.com/mcp/v1 \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2026-07-28","capabilities":{},"clientInfo":{"name":"probe","version":"0"}}}'
# {"error":{"code":-32601,"message":"Method not supported"},"id":1,"jsonrpc":"2.0"}

curl -sS -X POST https://gmailmcp.googleapis.com/mcp/v1 \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"0"}}}'
# result 中 protocolVersion 为 2025-06-18
```

`calendarmcp.googleapis.com`、`tasksmcp.googleapis.com`、`drivemcp.googleapis.com` 对 `2026-07-28` 与 `2025-06-18` 的表现与 Gmail 一致；向 `gmailmcp.googleapis.com/mcp/v1` 发送 `method: "server/discover"` 返回 `{"error":{"code":-32602,"message":"Invalid params"},"id":1,"jsonrpc":"2.0"}`，发送 `2025-11-25` 或 `2025-03-26` 均可协商成功并返回对应 `protocolVersion`。

## 2026-12-03 修复与验证

- 原源码及服务端运行的编译产物都固定了协议版本。当时的 `@modelcontextprotocol/client` 2.4.0 只允许固定到 `2026-07-28` 或更新版本，直接固定到 `2025-06-18` 会抛出 `TypeError`。
- [工具服务](../../../server/src/googleWorkspaceTools.ts) 改用 `mode: 'auto'`，保留新版协议支持，探测不兼容时回退到旧版握手。探测使用请求超时，`client.connect` 接收超时和取消信号。
- 定向严格类型检查通过，两组连接器测试共 21 项通过。[协议测试](../../../server/test/googleWorkspaceTools.test.mjs) 覆盖新版握手、`-32602` 和 `-32601` 回退，以及 HTTP 401 不回退。审批和超时测试覆盖 ACP 引擎进程间通信。
- 使用编译产物向真实端点发起无鉴权 `describe`，Gmail、日历和 Tasks 分别返回 6、8、9 项白名单工具。Drive 仅验证了协议协商。

## 尚需验证

- 在真实授权下用 `search_threads` 读取 Gmail 未读邮件。日历未授权时应继续返回 `workspace_not_authorized`。当时日历、Drive 和 Tasks 均未通过此连接器授权，需分别验证授权与服务间隔离。
- 确认 2025 协议下写入请求实际采用的审批方式（`elicitation/create` 或 `inputRequired`），在设备上验证审批卡片、同意执行、拒绝与超时取消。
