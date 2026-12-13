# 绿天 (Lvtian) 待办与演进记录

产品定位与技术铁律见 [AGENTS.md](../AGENTS.md)；历史已完成事项见 [TODO-ARCHIVE.md](TODO-ARCHIVE.md)。

待办记录的任务代表团队或 AI 协作时的待处理工作。如果实现过程中会带来更大的问题，或成本大于收益，必须向用户提出探讨。

## 记录与自主演进规则

1. **三分类机制**：所有任务分为三类：新功能、Bug 修复、暂不考虑。
2. **有序追加**：新增任务一律追加到对应分类末尾。
3. **完成打标**：代码实现并通过本地验证后，立即标记 `[x]`，用 `✅ YYYY-MM-DD` 记录完成日期并简述结果。后续验证事项可写入说明。完成口径见 [项目规范](../AGENTS.md#44-待办)。
4. **发版归档**：版本发布时，将随本次版本交付的 `[x]` 项移入 [历史归档](TODO-ARCHIVE.md) 的对应版本。
5. **顽固问题建档（闭环核心）**：核心大问题（顽固 Bug、反复出现的冲突、异常崩溃）的完整档案——现象、根因、已尝试方案与结果（成败均记录）、防复发约束——必须记录在所属模块的问题记录文档（`docs/<模块>/<模块>问题记录.md`，缺则先建），TODO 条目只登记任务并链接档案；问题根治后技术约束沉淀进模块技术文档，条目标记完成。

---

## 新功能

- [ ] 跟进 Harness 技能指南下载组件的 tar 安全修复。上游支持修复版本后，复验指南下载和解压。[引擎兼容性核对](服务端/服务端架构与协议.md)

- [ ] 用成熟库替代 expo-audio 原生补丁。待找到能检测麦克风中途被抢占的正式版方案，跟进 react-native-audio-api [PR #1488](https://github.com/software-mansion/react-native-audio-api/pull/1488)。移除补丁前须在真机上验证锁屏时被抢占后能及时停止并保存已有录音。通知栏停止可选。[录音中断与保存](分享与原生插件/原生定制替代方案.md#录音中断与保存)
- [ ] 暂时保留聊天键盘补丁，跟进 react-native-keyboard-controller [#1557](https://github.com/kirillzyusko/react-native-keyboard-controller/issues/1557) 和 [#1824](https://github.com/kirillzyusko/react-native-keyboard-controller/issues/1824)。待正式版聊天列表支持按固定底栏高度逐帧避让，真机验证动画同步和历史消息阅读位置后移除。[聊天键盘避让](分享与原生插件/原生定制替代方案.md#聊天键盘避让)

## Bug 修复

- [ ] 核实 Android 16 KB 内存页兼容性。[发布版 Lint](https://github.com/lvtian-bot/lvtian/actions/runs/48951497327) 提示 react-native-fs2 的 `arm64-v8a/libfs2.so` 未按 16 KB 对齐。先检查正式 APK 中的实际文件，再评估影响和修复方式。

## 暂不考虑

- [ ] 将聊天消息收藏到闪念或分享到外部应用。
