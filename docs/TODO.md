# 绿天 (Lvtian) 待办与演进记录

产品定位与技术铁律见 [AGENTS.md](../AGENTS.md)；历史已完成事项见 [TODO-ARCHIVE.md](TODO-ARCHIVE.md)。

待办记录的任务代表团队或 AI 协作时的待处理工作。如果实现过程中会带来更大的问题，或成本大于收益，必须向用户提出探讨。

## 记录与自主演进规则

简单事项直接记在清单里。复杂事项以待办名称链接到 `docs/TODO/<待办名称>.md`，一项一份文档。资料整理、完成标记和发版归档见[待办规则](../AGENTS.md#44-待办)。需长期跟踪的故障按[问题记录与技术沉淀](../AGENTS.md#45-问题记录与技术沉淀)在模块内建档。

---

## 新功能

- [ ] 跟进 Harness 技能指南下载组件的 tar 安全修复。上游支持修复版本后，复验指南下载和解压。[引擎兼容性核对](服务端/服务端架构与协议.md)
- [ ] 用成熟库替代 expo-audio 原生补丁。待找到能检测麦克风中途被抢占的正式版方案，跟进 react-native-audio-api [PR #1488](https://github.com/software-mansion/react-native-audio-api/pull/1488)。移除补丁前须在真机上验证锁屏时被抢占后能及时停止并保存已有录音。通知栏停止可选。[录音中断与保存](分享与原生插件/原生定制替代方案.md#录音中断与保存)
- [ ] 暂时保留聊天键盘补丁，跟进 react-native-keyboard-controller [#1557](https://github.com/kirillzyusko/react-native-keyboard-controller/issues/1557) 和 [#1824](https://github.com/kirillzyusko/react-native-keyboard-controller/issues/1824)。待正式版聊天列表支持按固定底栏高度逐帧避让，真机验证动画同步和历史消息阅读位置后移除。[聊天键盘避让](分享与原生插件/原生定制替代方案.md#聊天键盘避让)
- [ ] [优化绿天工作区默认模板](TODO/优化绿天工作区默认模板.md)：参照本地工作区的模板区更新默认模板，按建议稿精简内置系统指令。待开发。
- [ ] [个人 Agent 记忆机制研究](TODO/个人%20Agent%20记忆机制研究.md)：研究 Harness 如何从原始会话形成情景记忆，再选择、修正和遗忘。已有研究稿，下一步用脱敏样本比较漏记和误记，尚未实施。

## Bug 修复

- [x] 核实并消除 Android 16 KB 内存页兼容隐患。已核对 0.4.8 正式 APK 中仅 `react-native-fs2` 的 `arm64-v8a/libfs2.so` 为 4 KB 对齐；已将 Android 10+ 公共下载并入 `lvtian-recording-storage`、卸载 `react-native-fs2` 与 `react-native-nitro-modules`、补充 APK 16 KB 对齐检查门禁，并同步移除 `lvtian-socket-diagnostics`；真机下载保存与连接日志导出待新 APK 核对。✅ 2026-12-14

- [x] 录音页先合并当前本机录音和上次的云端列表，后台核对后更新。断网和目录不完整时保留缓存，账号和录音目录分别隔离。见[统一文件缓存管理](系统文件/统一文件缓存管理.md)。✅ 2026-12-14

## 暂不考虑

- [ ] 将聊天消息收藏到闪念或分享到外部应用。
