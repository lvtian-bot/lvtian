# DSH 原生能力复用与代码删减评估

## Web 迁移后复核

**2026-12-15，绿天 `d095c9f`，DSH [0.3.0-rc.1](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.3.0-rc.1)。** 主聊天与自动任务已共用 Web 宿主。建议先按 Web 的工具事件精简旧协议兼容代码，同时迁出已弃用的分页入口。DSH 负责执行，绿天需在工作区独立保留完整会话与附件。以下建议尚未实施。

[主聊天接入 DSH Web](../主聊天接入%20DSH%20Web.md)记录了真实宿主的隔离验证。[当前接入](../../../server/src/webChatSession.ts)已通过同一连接创建和恢复会话，按请求编号识别前台轮次，使用原生模型选择、审批、提问、撤回、停止、图片读取和用量投影。下方旧 ACP 的方法缺失记录仅适用于当时的接入方式。

### 优先精简的代码

| 位置 | 现状 | 建议与验证条件 |
| --- | --- | --- |
| [主聊天工具状态](../../../server/src/webEngineManager.ts) | Web 用 `tool/call` 和 `tool/result` 报告开始、结束。管理器仍处理无编号、首条即终态、反复局部更新及 `rawOutput` 等旧形态，还在 `toolProgress` 中保留原始结果直到整轮释放 | 按 Web 类型区分开始、完成和失败，用已有进行中工具表按编号匹配。可望删除通用进度表、整对象序列化比较和备用编号。先让[旧协议替身](../../../server/test/fixtures/chatContract.mjs)在测试侧转换，保留并行、失败、迟到、重复、超时和长等待回归用例 |
| [自动任务分页](../../../server/src/nativeTaskClient.ts) | 仍调用已弃用的 `session.page`。[上游控制器](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/api/session-controller/src/index.ts#L339-L359)把它与 `session.events` 转交同一实现 | 改用 `session.events`，保留固定读取位置、反向游标、跨页完整性和投递归属检查。主要收益是降低升级风险，当前几乎不减行数 |
| [任务静默判断](../../../server/src/nativeTaskQuietPolicy.ts) | 本地重复维护工具输出裁剪长度 8,192、4,096、1,024 和分隔串 | 优先使用[原生裁剪包](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/compaction/compaction-tool-result-pruner/src/index.ts)公开的 `DEFAULTS` 和 `PRUNE_MARKER`，直接导入前补齐直接依赖。仍核对来源、替换范围、错误和完整轮次。实际配置或结果不匹配时照常汇报 |

[任务服务](../../../server/src/nativeTaskService.ts)查一条任务的历史或结果前会筛选整个目录。可试用[原生 `schedule.view`](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/schedule/schedule/src/index.ts#L488-L497)按 ID 取一条，仍须验证目标会话属于绿天。列表和创建后的核对仍需目录。批量汇报先比较现有并发共享读取与逐条调用的次数，暂不为此增加另一套缓存。

### 与长期历史一起验证

- **附件和工具记录**。按[会话存储方案](../../TODO/将完整会话记录保存在工作区.md)，绿天在工作区保存工具详情、聊天图片和直接收发的附件。项目交付文档保留在原处，聊天只存链接。归档附件由绿天独立读取，DSH 编号仅作关联。[DSH 通用文件存储](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/attachment/attachment-local/src/file-store.ts)可供执行时去重，原生图片可能重新编码。移除重复的工具进度状态前，须确保正式结果已交给绿天保存。
- **授权和生命周期**。[会话附件接口](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/api/session-controller/README.zh.md)读取已知图片引用，无法证明图片属于指定 App 消息。引用须由服务端从已授权历史解析。更换宿主、切换任务开关或缺少原生会话时，仍要能回看归档内容。
- **原生会话与 App 历史**。DSH 的压缩 JSONL、可选 SQLite 和 `session.events` 管理原生会话。绿天 `main` 跨旧 ACP 和多个 Web 会话，包含尚未投给模型的输入、撤回、序号、微信归属、工作记录和报告回执。原生输入还可能含接力材料、引用原文和运行时指令，不宜直接作为手机历史。见[存储实测和对照](长期聊天历史的存储成本.md)。

### 需要先验证的两条进程间通道

1. **后台最终回复**。[前台订阅](../../../server/src/webChatSession.ts)仅从本轮提交前持续到本轮退出。要替换[后台插件](../../../server/src/autonomousJobReplyPlugin.ts)和[专用管道](../../../server/src/autonomousJobReplyBridge.ts)，需在主聊天空闲时持续订阅，按原生序号补读缺口，识别纯后台、混合轮和最后一步，并在安全停机前证明已处理完相应事件且回复已落盘。[原生作业接口](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/api/job-controller/README.zh.md)提供作业状态和输出，模型最终汇报仍要从会话读取。[重启对账](../../../server/src/backgroundJobRecovery.ts)当前在宿主内筛选，再回传有限的结果。先对比断线补读量、绑定轮换、写盘失败、升级排空和微信只投一次，再判断能否净删代码。
2. **中途补充**。[现有插件](../../../server/src/chatSupplementPlugin.ts)已在原生等待和收尾时调用 `agent.steer`。Web 的 `prompt(mode: 'steer')` 可替代部分取件过程，但[原生收件箱](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/core/agent-loop/src/agent.ts#L166-L187)在原轮中止后可能把输入排到下一轮。原生确认只代表入箱。需按实际领取及 `user/message` 确认轮次，保留[手机与微信消息的归属、正文和图片分界](../../../server/src/chatExecution.ts)。验证等待工具退出、停止与输入同时发生、撤回和重启，避免两轮回复混在同一条消息中。

### 当前保留的产品逻辑

| 能力 | 保留理由 |
| --- | --- |
| [模型与技能目录](../../../server/src/chatCatalog.ts) | [原生模型目录](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/api/settings-controller/src/models.ts)解析每个模型，一项失败可令整家提供商失效。绿天仅解析所选路由的档位，提供商独立超时并保留可用列表。[原生技能目录](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/api/session-controller/src/skill-catalog.ts)要求会话编号，活跃会话调用 `workingDirectory.ensure`，可能恢复到起始目录。首次聊天前和无副作用的菜单预取仍需要现有只读方式。只替换一项也无法删除共用通道 |
| 自动任务和停机 | 直接在主聊天创建原生规则会绕过绿天登记，也可能继承主聊天的记忆范围。保留交办、幂等、结果归属和静默判断。[升级等待](../../../server/src/nativeTaskUpgradeDrain.ts)仍依赖 Schedule 内部状态，当前版本未找到等价的可撤销暂停接口，升级时应复验 |
| 审批、提问和快捷回复 | 已复用原生请求。手机需要多设备一次性回答、断线快照、停止失效和历史展示。[延时提问](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/interaction/tool-ask-user/src/index.ts)会改变超时后的行为。回复后的可选短句也有独立用途 |
| 接力、引用和工作记录 | 原生上下文压缩、会话标题和 [Markdown 引用](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/session/message-quotes/README.zh.md)服务于单个会话或客户端展示。绿天还需要跨会话接力、按可信消息 ID 引用原文，以及逐轮标题、摘要和工具分组 |
| 关键回执写盘 | [原生原子替换](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/util/atomic-write/src/index.ts)可用于不要求强制刷盘的异步文件。它不提供 `fsync`，不能直接替换要求刷盘的任务登记和恢复记录 |

### 本次验证范围

- 对照仓库源码、锁文件和同一提交的安装包。用合成事件经过当前 `WebChatSession`，确认忽略无关后台轮次及压缩替换，样本工具只产生一次开始和一次完成，12,000 字符的原始工具结果完整到达更新回调。另用替身核对原生 `page` 和 `events` 传递同一请求和取消信号。
- 在隔离目录调用原生附件服务。两份同内容、不同名的 192 KiB 文件共用同一存储对象，重建服务后均能原样读回。一张 68 字节 PNG 经原生图片服务读回为 44 字节 WebP。重复提交同一图片得到相同引用。
- 调用原生模型目录，用两个模拟提供商各提供两个模型。第一家仅第二个模型的详情解析失败，第一家整个分组消失，第二家正常。对比原生裁剪服务和当前规则，含非 BMP 字符的 8,191、8,192、8,193、11,500 码点样本结果一致。
- [自动任务服务](../../../server/test/nativeTaskService.test.mjs)和[后台恢复](../../../server/test/backgroundJobRecovery.test.mjs)中选取 25 项用例，全部通过。覆盖静默、错误、上下文整理、模型切换、投递归属、跨页、后台和前台混合轮次。未在运行中的宿主更改配置或替换通道。

## ACP 迁移前的评估

绿天在 DSH `0.2.3-alpha.4` 上完成了三项隔离验证。当时保留主聊天技能目录查询、后台回复通道、插话取件和审批转换。当时主聊天使用 ACP，App 和微信共用同一会话。对照 `0.3.0-alpha.1` 与 [0.3.0-rc.1](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.3.0-rc.1) 的发布包，ACP 仍未提供下列三项所需的完整接口。

`0.3.0-rc.1` 已复用原生数据目录解析及部分文件原子替换，详见[主聊天数据目录与受管配置补丁](../服务端架构与协议.md#41-dsh-web-常驻引擎与会话)和[自动任务架构](../../自动任务/自动任务架构与接口.md)。额度查询通过 [DSH 原生凭据解析器](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/credentials/credentials-local/src/index.ts) 只读解析当前文件。直接启动凭据服务可能触发文件迁移，且监听重载失败后可能继续使用上一次成功读取的数据。只读查询不执行迁移，解析失败即停止本次查询。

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

在主聊天 ACP 进程内同时启用官方 SDK 服务并开启审批请求。SDK 能看到三项审批的申请和决定事件，但没有收到可应答的请求，三张审批卡均经 ACP 发给 App 测试客户端。SDK 只接管其持有的会话及运行中的进程内子代理。当时保留 ACP 引擎管理器的审批转换、超时和停止处理，以及 Google 授权选项。

使用真实 DSH 和合成模型，现有插话、微信双向消息、审批及 Google 连接器定向测试共 24 项通过。首次运行因模拟引擎不支持 `session/set_config_option` 超时，隔离 `HOME` 和 `DSH_HOME` 后通过。未接入真实微信、Google 账号或手机。

## ACP 阶段已复用或暂不替换的能力

- **定时任务**：规则、计时和投递已用原生 Schedule。原生投递回执不等于业务执行成功；继续按对应输入核对实际轮次，保留主聊天报告、静默策略和持久去重。参见[自动任务架构](../../自动任务/自动任务架构与接口.md)。
- **会话历史与续跑**：绿天的 `main` 跨多个 DSH 底层会话，App 持久回执与历史不应随协议替换删除。上游实验性续跑会发一条继续指令，不是从中断的外部写操作原地恢复。原生同会话压缩也不等同于绿天的新会话接力；只有决定改变产品策略后才重新评估接力代码。
- **微信与文件**：DSH 官方提供实验性 IM 宿主，未见个人微信 iLink 官方适配器。保留扫码、收发和主聊天路由；需要统一更多渠道时再评估。原生桌面文件打开和会话文件读取，不等同于 Android 端受控下载与预览。
- **新版能力**：`0.3.0-alpha.1` 增加 `sdk-preset`、DeepSeek 会话导入和远程设备管理，并改进 IM 重连、会话流式更新等。`sdk-preset` 可减少自行拼装 Web Agent 预设的需求，但该版也变更了 Agent 生命周期和会话投影接口；其余界面功能不构成删绿天代码的依据。

## 上游依据

- [评估时版本 0.2.3-alpha.4](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.3-alpha.4)；[新版 0.3.0-alpha.1](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.3.0-alpha.1)
- [评估时版本 Session Controller](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.3-alpha.4/packages/api/session-controller/src/index.ts)；[新版会话续跑说明](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-alpha.1/packages/experimental/session-auto-resume/README.zh.md)
- [新版原生 Schedule](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-alpha.1/packages/schedule/schedule/README.md)；[官方 IM 组合包](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-alpha.1/packages/experimental/im-bundle/README.zh.md)
