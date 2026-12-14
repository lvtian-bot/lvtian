# DSH 原生能力复用与代码删减评估

## 结论

绿天在 DSH `0.2.3-alpha.4` 上完成了三项隔离验证。保留主聊天技能目录查询、后台回复通道、插话取件和审批转换。主聊天继续使用 ACP，App 和微信共用同一会话。对照 `0.3.0-alpha.1` 与 [0.3.0-rc.1](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.3.0-rc.1) 的发布包，ACP 仍未提供下列三项所需的完整接口。

`0.3.0-rc.1` 已复用原生数据目录解析及部分文件原子替换，详见[主聊天数据目录与受管配置补丁](../服务端架构与协议.md#41-执行模型acp-常驻引擎)和[自动任务架构](../../自动任务/自动任务架构与接口.md)。额度查询通过 [DSH 原生凭据解析器](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/credentials/credentials-local/src/index.ts) 只读解析当前文件。直接启动凭据服务可能触发文件迁移，且监听重载失败后可能继续使用上一次成功读取的数据。只读查询不执行迁移，解析失败即停止本次查询。

## 优先验证的三项

### 1. 主聊天技能目录
**原验证方案**

用同一个主聊天宿主的原生 `skills.list` 替代私有进程间查询。现有 [`chatCatalog.ts`](../../../server/src/chatCatalog.ts) 已使用 DSH 读取技能和冷会话工作目录；替换技能查询时须保留模型目录仍在使用的进程通道、超时与断线处理。App 菜单及鉴权保留。

验收：热会话、冷会话和首次启动的目录正确；工作区与用户级同名技能优先级一致；仅列出用户可调用的技能；读取不唤醒模型，也不通过另一个宿主读取主会话。

**2026-12-12 隔离验证结果**

- 启动真实 `acp` 配置，使用临时工作区和模拟模型。进程里已有技能注册表 `ctx.skills`，未挂载会话技能目录 `sessionSkillCatalog`。握手后直接请求 `skills.list` 返回 `-32601`（方法不存在）。注册表能列出技能，但绿天父进程仍需通道向主聊天子进程发起查询。
- 在同一个 ACP 进程额外挂载官方 `SessionSkillCatalog`，直接调用其 `list` 方法。已有会话切换工作区后能读到对应技能，重启后也能读取且没有激活会话。首次聊天前没有会话 ID，无法按接口约定查询，传入不存在的 ID 返回 `session/not-found`。
- 恢复会话后移走当前工作目录，再查询官方目录。查询触发 `workingDirectory.ensure`，将会话切回初始工作区。App 连接后会自动预取技能，这样可能在用户没有操作时改变后续任务的工作目录。

保留现有只读查询。若后续版本能通过主聊天现有连接直接查询、支持首次聊天前列出技能且查询不改变工作目录，再评估移除桥接。[主聊天技能目录回归测试](../../../server/test/chatSkillCatalogAcp.test.mjs)覆盖鉴权、首次查询、同名优先级、调用权限、实际调用、切换目录、目录暂时移走及重启后读取。

### 2. 后台作业回复归属

**2026-12-12 隔离验证结果**

保留 [`autonomousJobReplyBridge.ts`](../../../server/src/autonomousJobReplyBridge.ts) 和 [`autonomousJobReplyPlugin.ts`](../../../server/src/autonomousJobReplyPlugin.ts)。主聊天 ACP 连接调用 `session/follow` 返回 `-32601`。在同一进程额外挂载官方 Session Controller 后，可以在进程内通过 `follow` 区分普通、纯后台和混合轮次，按序补读断线期间的事件，重启后也能在不激活会话的情况下读取历史。此时 ACP 连接仍不提供该接口。

后台汇报生成期间收到新提问时，单靠 ACP 消息编号无法识别哪一段属于后台。关闭现有通道后，实测后台正文被拼进新提问的回复。另接 Session Remote 同时保留 ACP 输出，仍需跨通道匹配。若以后主聊天能通过同一连接获取来源、工具、正文与轮次终态，再评估删减。届时仍须保留 [`backgroundJobRecovery.ts`](../../../server/src/backgroundJobRecovery.ts) 对绿天写盘回执的核对，并验证升级等待、写盘失败和微信投递。详见[对照记录](../问题记录/后台作业主动回复未进入主聊天.md#复验记录2026-12-12)。

### 3. 插话与审批接入

**2026-12-12 隔离验证结果**

绿天已通过 [`chatSupplementPlugin.ts`](../../../server/src/chatSupplementPlugin.ts) 调用原生 `agent.steer`。在主聊天等待 `wait_agent` 或 `job_output` 时，ACP 调用 `session/steer` 均返回方法不存在（`-32601`），再次调用 `session/prompt` 均因已有请求进行中被拒绝（`-32602`）。

在同一 ACP 子进程加装官方 Session Controller，绕过绿天收件队列，先用 `prompt(mode: 'queue')` 提交下一轮消息，再用 `prompt(mode: 'steer')` 并发提交两次同 ID 的插话。两种等待均提前结束，插话只进入当前轮一次，排队消息进入下一轮，后台作业继续运行。但绿天只保存了开轮提问，两轮回复都追加到这个提问的同一条回复。保留服务端按原消息 ID 保存、分配和交付补充消息的流程。`updateQueue` 仅用于已有队列项。

在独立 SDK 会话同时发起三项模拟审批，先拒绝第二项，撤销第三项并补发迟到的同意，再允许第一项。每项只产生一次决定，第三项保持取消，轮次正常完成。撤销由引擎侧信号触发，当前 SDK 的 `session/cancel` 和 `session/steer` 均返回未知方法。

在主聊天 ACP 进程内同时启用官方 SDK 服务并开启审批请求。SDK 能看到三项审批的申请和决定事件，但没有收到可应答的请求，三张审批卡均经 ACP 发给 App 测试客户端。SDK 只接管其持有的会话及运行中的进程内子代理。保留 [`acpEngineManager.ts`](../../../server/src/acpEngineManager.ts) 的审批转换、超时和停止处理，以及 Google 授权选项。

使用真实 DSH 和合成模型，现有插话、微信双向消息、审批及 Google 连接器定向测试共 24 项通过。首次运行因模拟引擎不支持 `session/set_config_option` 超时，隔离 `HOME` 和 `DSH_HOME` 后通过。未接入真实微信、Google 账号或手机。

## 已经复用或暂不替换

- **定时任务**：规则、计时和投递已用原生 Schedule。原生投递回执不等于业务执行成功；继续按对应输入核对实际轮次，保留主聊天报告、静默策略和持久去重。参见[自动任务架构](../../自动任务/自动任务架构与接口.md)。
- **会话历史与续跑**：绿天的 `main` 跨多个 DSH 底层会话，App 持久回执与历史不应随协议替换删除。上游实验性续跑会发一条继续指令，不是从中断的外部写操作原地恢复。原生同会话压缩也不等同于绿天的新会话接力；只有决定改变产品策略后才重新评估接力代码。
- **微信与文件**：DSH 官方提供实验性 IM 宿主，未见个人微信 iLink 官方适配器。保留扫码、收发和主聊天路由；需要统一更多渠道时再评估。原生桌面文件打开和会话文件读取，不等同于 Android 端受控下载与预览。
- **新版能力**：`0.3.0-alpha.1` 增加 `sdk-preset`、DeepSeek 会话导入和远程设备管理，并改进 IM 重连、会话流式更新等。`sdk-preset` 可减少自行拼装 Web Agent 预设的需求，但该版也变更了 Agent 生命周期和会话投影接口；其余界面功能不构成删绿天代码的依据。

## 上游依据

- [评估时版本 0.2.3-alpha.4](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.3-alpha.4)；[新版 0.3.0-alpha.1](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.3.0-alpha.1)
- [评估时版本 Session Controller](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.3-alpha.4/packages/api/session-controller/src/index.ts)；[新版会话续跑说明](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-alpha.1/packages/experimental/session-auto-resume/README.zh.md)
- [新版原生 Schedule](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-alpha.1/packages/schedule/schedule/README.md)；[官方 IM 组合包](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-alpha.1/packages/experimental/im-bundle/README.zh.md)
