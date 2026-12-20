# 绿天 (Lvtian) 待办与演进记录

产品定位与技术铁律见 [AGENTS.md](../AGENTS.md)；历史已完成事项见 [TODO-ARCHIVE.md](TODO-ARCHIVE.md)。

待办记录的任务代表团队或 AI 协作时的待处理工作。如果实现过程中会带来更大的问题，或成本大于收益，必须向用户提出探讨。

## 记录与自主演进规则

简单事项直接记在清单里。复杂事项以待办名称链接到 `docs/TODO/<待办名称>.md`，一项一份文档。资料整理、完成标记和发版归档见[待办规则](../AGENTS.md#44-待办)。需长期跟踪的故障按[问题记录与技术沉淀](../AGENTS.md#45-问题记录与技术沉淀)在模块内建档。

---

**架构优化进展**　闪念、聊天交付、服务端主聊天执行职责调整、聊天协议共用和手机端聊天模块拆分已完成本地验证。主聊天历史和直接附件已改为随工作区保存。DSH 已升级到 `0.3.0-rc.3`，服务端测试与升级前基线一致。

## 新功能

- [x] ✅ 2026-12-20 子智能体管理与详情记录过滤。详情页仅保留真实委派（`agent-message`）、追问（`user`）和无 `source` 旧记录，过滤 `AGENTS.md`（`agent-instructions`）及系统注入消息。新增经鉴权的 `POST /api/subagents/stop`，校验目标为子会话后调用 DSH `subagents/interruptByUser`，不影响主聊天及其他并行任务；详情页仅对「运行中」提供「停止」按钮（确认弹窗、停止中状态、1 秒加快轮询及失败重试）。已通过 DSH `0.3.0-rc.3` 服务端构建与单测（26/26），移动端测试待 PR CI 全量确认。详见[子智能体执行记录](服务端/服务端架构与协议.md#子智能体执行记录)。
- [ ] 跟进 Harness 技能指南下载组件的 tar 安全修复。上游支持修复版本后，复验指南下载和解压。[引擎兼容性核对](服务端/服务端架构与协议.md)
- [ ] 用成熟库替代 expo-audio 原生补丁。待找到能检测麦克风中途被抢占的正式版方案，跟进 react-native-audio-api [PR #1488](https://github.com/software-mansion/react-native-audio-api/pull/1488)。移除补丁前须在真机上验证锁屏时被抢占后能及时停止并保存已有录音。通知栏停止可选。[录音中断与保存](分享与原生插件/原生定制替代方案.md#录音中断与保存)
- [ ] 暂时保留聊天键盘补丁，跟进 react-native-keyboard-controller [#1557](https://github.com/kirillzyusko/react-native-keyboard-controller/issues/1557) 和 [#1824](https://github.com/kirillzyusko/react-native-keyboard-controller/issues/1824)。待正式版聊天列表支持按固定底栏高度逐帧避让，真机验证动画同步和历史消息阅读位置后移除。[聊天键盘避让](分享与原生插件/原生定制替代方案.md#聊天键盘避让)
- [ ] [个人 Agent 记忆机制研究](TODO/个人%20Agent%20记忆机制研究.md)：研究 Harness 如何从原始会话形成情景记忆，再选择、修正和遗忘。已有研究稿，下一步用脱敏样本比较漏记和误记，尚未实施。
- [x] ✅ 2026-12-20 清理旧版聊天记录迁移代码。已移除旧日志解析、自动导入与旧格式导出（`legacyChat.ts`、`export-legacy`），保留工作区归属校验、降级保护和 SQLite 备份恢复，不删除历史数据。已通过新建会话、归属隔离、备份恢复与回滚检查测试。见[工作区会话存储](服务端/工作区会话存储.md#备份恢复与回退)。
- [x] [录音上传、转写和总结迁至绿天服务器](录音/本地录音.md#转文字与总结)。✅ 2026-12-19 新录音分块续传，音频和文稿沿用原网盘命名存入服务账号的 `~/Recordings/YYYY/MM/`。手机通过 HTTPS 设置千问密钥与模型，手动启动后由服务端完成处理。不自动备份。已通过本地分块校验、断网恢复、任务恢复、模拟千问和界面测试。未连接真实千问或 Android 真机。

## 代码精简

- [x] ✅ 2026-12-20 共享账户用量协议。已将 7 个类型定义移至 [accountUsageProtocol.d.ts](../shared/accountUsageProtocol.d.ts)，服务端与手机端复用并保留手机端校验和缓存；服务端构建与 `accountUsage.test.mjs` 通过，手机端 `accountUsage` 无类型错误（工作区 `node_modules` 缺 `expo-crypto` 和 `@noble/ed25519` 类型声明，待 PR CI 全量确认）。
- [x] ✅ 2026-12-20 合并[权限配置](../server/src/dshConfigManager.ts)的重复逻辑。切换预判与实际修改共用 `applyPermissionPatch`，权限与模型配置共用 `writeDshProfilePatches` 原子写入。已通过 `dshPermissionAndHandover.test.mjs` 全部测试。
- [x] ✅ 2026-12-20 替换测试中的 ACP SDK。将[聊天测试替身](../server/test/fixtures/chatContract.mjs)及 5 个测试文件改为直接模拟 Web 会话接口，真实子进程权限校验改为原生 NDJSON-RPC 读写；移除 `server/package.json` 中的 `@agentclientprotocol/sdk` 并更新锁文件（保留 `@deepseek-ai/dsh-acp` 传递依赖）。

## Bug 修复

- [x] ✅ 2026-12-17 「子智能体」进入时先显示上次列表或加载提示，刷新失败可重试。[子智能体执行记录](服务端/服务端架构与协议.md#子智能体执行记录)
- [x] ✅ 2026-12-19 [录音列表去除旧网盘来源并稳定刷新](录音/本地录音.md#云端副本)。录音只使用本机与当前绿天服务器。移除录音网盘设置、文稿读取、传输和联动删除，刷新保留已有列表与标题。已验证旧缓存隔离、空服务器、断网、刷新和闪念独立同步。
- [x] ✅ 2026-12-19 [恢复手动同步到服务器的录音识别](录音/本地录音.md#云端副本)。按年月和文件名合并 M4A，沿用原文与总结匹配规则。已验证目录扫描、同名配对、版本保护、重启和下载重名处理。

## 暂不考虑

- [ ] 将聊天消息收藏到闪念或分享到外部应用。
