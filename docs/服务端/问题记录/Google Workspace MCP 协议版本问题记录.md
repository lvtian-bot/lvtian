# Google Workspace MCP 协议版本问题记录

## 结论与验证范围

主聊天调用内置 Google Workspace 连接器的 Gmail、Tasks 工具时，固定返回 `workspace_unavailable`。已查明直接原因：`server/src/googleWorkspaceTools.ts` 创建 MCP 客户端时把 `versionNegotiation` 固定为 `pin: '2026-07-28'`，而 Google Workspace 四个 MCP 端点（`gmailmcp`、`calendarmcp`、`tasksmcp`、`drivemcp`）均拒绝 `2026-07-28`，在 `initialize` 阶段即返回 JSON-RPC 错误 `-32601 Method not supported`，连接失败后被上层 `catch` 统一归为 `workspace_unavailable`。

**重要约束（已通过 SDK 源码核对）**：当前 `@modelcontextprotocol/client`（2.4.0）明确禁止把 `pin` 设为 2025 协议版本（直接改 `pin: '2025-06-18'` 会抛出 `TypeError`）。正确修法是改为 `mode: 'legacy'`、省略 `versionNegotiation`（默认即 `'legacy'`），或使用 `mode: 'auto'`。

2026-12-02 用未鉴权请求逐个验证：
- `gmailmcp`、`calendarmcp`、`tasksmcp`、`drivemcp` 四个端点对 `protocolVersion: "2026-07-28"` 全部返回 `-32601 Method not supported`，对 `"2025-06-18"` 全部正常返回 `protocolVersion: "2025-06-18"`（`serverInfo` 为 `StatelessServer` / `ESF`）。
- 进一步用 `gmailmcp` 探测：`2025-11-25` 与 `2025-03-26` 也均可正常建连并协商为对应版本；`server/discover` 探测返回 `-32602 Invalid params`（符合 `'auto'` 模式自动回退 legacy 握手的条件）。
- 协议协商先于鉴权，带无效 Bearer 令牌结果一致。

**尚未验证**：修改 `versionNegotiation` 并同步调整 `server/test/googleWorkspaceTools.test.mjs` 后的端到端调用、真实邮件读取，以及 2025 协议下写入审批（`elicitation/create` 与 `inputRequired` 交互）的实际行为。

## 现象

- 主聊天调用 `lvtian_google_gmail` 的 `describe` 与 `search_threads`，均返回 `{"error":"workspace_unavailable"}`。
- 同一连接器的 `lvtian_google_calendar` 返回 `workspace_not_authorized`。两者错误码不同：前者是调用异常，后者是日历未授权。
- 连接器配置与授权正常：`/var/lib/lvtian-credentials/google-workspace/` 目录 0700、`runtime.json` 0600，属主与服务进程一致，配置校验通过；Gmail 已包含在授权范围内，否则会与日历一样返回 `workspace_not_authorized`。
- 网络正常：`https://gmailmcp.googleapis.com/mcp/v1` 可直连，DNS 与建连合计约 0.5 秒。

## 复现与证据

无需令牌，协议协商在鉴权前生效：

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

## 根因

`server/src/googleWorkspaceTools.ts` 创建 MCP 客户端时固定了 2026 现代协议版本（同时开启了 2026-07-28 的 `inputRequired` 配置）：

```ts
const client = new Client(
  { name: '绿天', version: '1.0.0' },
  {
    versionNegotiation: { mode: { pin: '2026-07-28' }, probe: { timeoutMs: REQUEST_TIMEOUT_MS } },
    capabilities: { elicitation: { form: {} } },
    inputRequired: { maxRounds: 1 },
  },
);
```

编译产物 `server/dist/googleWorkspaceTools.js` 中为同一配置，服务端实际运行的是构建产物，修改源码后必须重新构建。

此外，`@modelcontextprotocol/client`（2.4.0）校验逻辑明确限制 `{ pin }` 只能用于 `2026-07-28` 及以上现代版本：若将 `pin` 直接改为 `'2025-06-18'`，构造函数会直接抛出 `TypeError`（要求对 2025 时代服务端省略 `versionNegotiation` 或改用 `mode: 'legacy'`）。

## 建议修法

1. 将 `versionNegotiation` 改为 `mode: 'legacy'`（或省略 `versionNegotiation`，SDK 默认即 `'legacy'`，优先以 `2025-11-25` 握手并按服务端支持协商），或改为 `mode: 'auto'`（探针收到 `-32602` 后自动回退 legacy）。
2. 检查并更新 `server/test/googleWorkspaceTools.test.mjs`（当前测试桩模拟了 `server/discover` 返回 `supportedVersions: ['2026-07-28']` 与 `input_required` 挑战）。
3. 核对 2025 协议下写入审批交互（确认服务端返回 `elicitation/create` 还是 `tools/call` 挑战，避免 `inputRequired` 仅在 2026-07-28 生效导致审批路径遗漏）。
4. 修改源码后重新构建服务端并重启部署，使新构建产物生效。

## 验证标准

1. `lvtian_google_gmail` 的 `describe` 返回工具清单，不再返回 `workspace_unavailable`。
2. `search_threads` 能读取真实未读邮件。
3. `lvtian_google_calendar` 仍返回 `workspace_not_authorized`，确认日历未授权状态未被误改。
4. 写入类工具触发人工审批时，审批卡片、同意执行与拒绝/超时取消均按预期工作。

## 遗留

- 日历、Drive、Tasks 尚未通过该连接器授权，需分别走一次 OAuth。
- 尚未验证切换至 `legacy`/`auto` 模式后 Google MCP 真实返回写入审批的协议形态（`elicitation/create` 等），需在修复时一并验证。
