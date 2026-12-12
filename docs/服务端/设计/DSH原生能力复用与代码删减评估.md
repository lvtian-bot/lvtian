# DSH 原生能力复用与代码删减评估

## 结论

先在绿天现役 DSH `0.2.3-alpha.4` 上验证技能目录和后台作业事件，再决定是否迁移更多 ACP 能力。目标是删除重复的传输和协议转换，不改变 App 与微信共用主聊天的行为，也不把升级和迁移绑在一起。本评估只做了源码和版本核对，未做迁移或运行验收。

## 优先验证的三项

### 1. 主聊天技能目录

用同一个主聊天宿主的原生 `skills.list` 替代私有进程间查询。现有 [`chatSkillCatalog.ts`](../../../server/src/chatSkillCatalog.ts) 已使用 DSH 读取技能和冷会话工作目录；可删的是请求、应答、超时与断线处理，以及对应的插件挂载和父进程客户端。App 菜单及鉴权保留。

验收：热会话、冷会话和首次启动的目录正确；工作区与用户级同名技能优先级一致；仅列出用户可调用的技能；读取不唤醒模型，也不通过另一个宿主读取主会话。

### 2. 后台作业回复归属

用 Session Remote 的 `follow` 对照当前 ACP 更新与私有归属管道。若同一宿主的有序事件能覆盖实时输出、已提交事件和冷读补账，可删 [`autonomousJobReplyBridge.ts`](../../../server/src/autonomousJobReplyBridge.ts) 的双管道归属拼合与缓冲，以及 [`autonomousJobReplyPlugin.ts`](../../../server/src/autonomousJobReplyPlugin.ts) 中相应的私有传输。保留普通、纯后台和混合轮次的产品归属判断，以及 [`backgroundJobRecovery.ts`](../../../server/src/backgroundJobRecovery.ts) 的交付核对：原生作业结算不等于已写入 App 或已发送微信。

验收：正常回复、纯后台回复、混合轮次、断线重连和服务重启的结果一致；不丢、不重发、不重跑作业；升级前排空与写盘保证不回退。

### 3. 插话与审批接入

分别验证原生 Session Remote 的 `prompt` 排队和 `steer`、SDK 的审批事件与终态。`updateQueue` 只修改已有队列项，不用于提交新的插话。语义对齐后，可删减 [`chatSupplementPlugin.ts`](../../../server/src/chatSupplementPlugin.ts) 的私有取件桥，以及 [`acpEngineManager.ts`](../../../server/src/acpEngineManager.ts) 的部分 ACP 事件与审批选项转换，不承诺整文件删除。SDK 与 Session Remote 是不同接口，不能假设功能等价。

验收：等待子代理或后台作业时仍能及时插话；App 与微信共用 `main`；多项审批不串单，取消后迟到决定不生效。保留 App 审批卡、OAuth 授权和产品层超时策略。

## 已经复用或暂不替换

- **定时任务**：规则、计时和投递已用原生 Schedule。原生投递回执不等于业务执行成功；继续按对应输入核对实际轮次，保留主聊天报告、静默策略和持久去重。参见[自动任务架构](../../自动任务/自动任务架构与接口.md)。
- **会话历史与续跑**：绿天的 `main` 跨多个 DSH 底层会话，App 持久回执与历史不应随协议替换删除。上游实验性续跑会发一条继续指令，不是从中断的外部写操作原地恢复。原生同会话压缩也不等同于绿天的新会话接力；只有决定改变产品策略后才重新评估接力代码。
- **微信与文件**：DSH 官方提供实验性 IM 宿主，未见个人微信 iLink 官方适配器。保留扫码、收发和主聊天路由；需要统一更多渠道时再评估。原生桌面文件打开和会话文件读取，不等同于 Android 端受控下载与预览。
- **新版能力**：`0.3.0-alpha.1` 增加 `sdk-preset`、DeepSeek 会话导入和远程设备管理，并改进 IM 重连、会话流式更新等。`sdk-preset` 可减少自行拼装 Web Agent 预设的需求，但该版也变更了 Agent 生命周期和会话投影接口；其余界面功能不构成删绿天代码的依据。

## 上游依据

- [现役版本 0.2.3-alpha.4](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.3-alpha.4)；[新版 0.3.0-alpha.1](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.3.0-alpha.1)
- [现役版本 Session Controller](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.3-alpha.4/packages/api/session-controller/src/index.ts)；[新版会话续跑说明](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-alpha.1/packages/experimental/session-auto-resume/README.zh.md)
- [新版原生 Schedule](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-alpha.1/packages/schedule/schedule/README.md)；[官方 IM 组合包](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-alpha.1/packages/experimental/im-bundle/README.zh.md)
