# 绿天 (Lvtian) 待办与演进记录

产品定位与技术铁律见 [AGENTS.md](../AGENTS.md)；历史已完成事项见 [TODO-ARCHIVE.md](TODO-ARCHIVE.md)。

待办记录的任务代表团队或 AI 协作时的待处理工作。如果实现过程中会带来更大的问题，或成本大于收益，必须向用户提出探讨。

## 记录与自主演进规则

简单事项直接记在清单里。复杂事项以待办名称链接到 `docs/TODO/<待办名称>.md`，一项一份文档。资料整理、完成标记和发版归档见[待办规则](../AGENTS.md#44-待办)。需长期跟踪的故障按[问题记录与技术沉淀](../AGENTS.md#45-问题记录与技术沉淀)在模块内建档。

---

**架构优化进展**　闪念、聊天交付、服务端主聊天执行职责调整、聊天协议共用和手机端聊天模块拆分已完成本地验证。主聊天历史和直接附件已改为随工作区保存。DSH 已升级到 `0.4.0-rc.2`（已适配 `auxiliary-model-session-title`、`@deepseek-ai/dsh-llm/types` 及移除 `workflow` 工具后的测试）。

## 新功能

- [ ] 跟进 Harness 技能指南下载组件的 tar 安全修复。上游支持修复版本后，复验指南下载和解压。[引擎兼容性核对](服务端/服务端架构与协议.md)
- [ ] 用成熟库替代 expo-audio 原生补丁。待找到能检测麦克风中途被抢占的正式版方案，跟进 react-native-audio-api [PR #1488](https://github.com/software-mansion/react-native-audio-api/pull/1488)。移除补丁前须在真机上验证锁屏时被抢占后能及时停止并保存已有录音。通知栏停止可选。[录音中断与保存](分享与原生插件/原生定制替代方案.md#录音中断与保存)
- [ ] 暂时保留聊天键盘补丁，跟进 react-native-keyboard-controller [#1557](https://github.com/kirillzyusko/react-native-keyboard-controller/issues/1557) 和 [#1824](https://github.com/kirillzyusko/react-native-keyboard-controller/issues/1824)。待正式版聊天列表支持按固定底栏高度逐帧避让，真机验证动画同步和历史消息阅读位置后移除。[聊天键盘避让](分享与原生插件/原生定制替代方案.md#聊天键盘避让)
- [ ] [个人 Agent 记忆机制研究](TODO/个人%20Agent%20记忆机制研究.md)：研究 Harness 如何从原始会话形成情景记忆，再选择、修正和遗忘。已有研究稿，下一步用脱敏样本比较漏记和误记，尚未实施。

## Bug 修复

- [x] 关闭底栏主页面左右滑动切页，避免干扰聊天表格横向滚动。✅ 2027-01-01 Android 和 iOS 保留底栏点击和切页动画。导航与聊天手势组件测试通过，未做真机验证。[列表手势](技术架构.md#5-跨模块设计模式与工程约定)

## 暂不考虑

- [ ] 将聊天消息收藏到闪念或分享到外部应用。
