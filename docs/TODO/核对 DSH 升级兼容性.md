# 核对 DSH 升级兼容性

**当前版本已复核，后续升级时再验证。** 2026-12-15 核对至 `d095c9f`，DSH 为 `0.3.0-rc.1`。主聊天和自动任务已共用 Web 宿主。见[原生能力复用评估](../服务端/设计/DSH原生能力复用与代码删减评估.md#web-迁移后复核)。

## 已验证的依赖

迁移前记录的 6 个包现已全部列入[服务端直接依赖](../../server/package.json)和[锁文件](../../server/package-lock.json)。已从同一提交的服务端安装目录验证实际运行时导入路径均可解析，版本一致。

- [nativeTaskClient](../../server/src/nativeTaskClient.ts)直接使用 `@deepseek-ai/` 下的 `dsh-typert-registry`、`dsh-client-connection`、`dsh-api-gateway`、`dsh-api-session-controller`。
- [nativeTaskModel](../../server/src/nativeTaskModel.ts)直接使用同一范围内的 `dsh-sandbox-policy`、`dsh-user-approval`。

## 升级时仍需核对

[任务客户端](../../server/src/nativeTaskClient.ts)已在 rc.1 改用 `session.events`，升级时复验[跨页读取](../自动任务/自动任务架构与接口.md#验证入口)。[升级等待](../../server/src/nativeTaskUpgradeDrain.ts)依赖 Schedule 内部状态，需要核对停止接收、等待写盘和取消升级后恢复调度。

[任务静默判断](../../server/src/nativeTaskQuietPolicy.ts)部分依赖工具输出格式、上下文整理提示和裁剪规则。引擎调整文本后，即使接口类型未变，也可能把无变化的任务当成需要汇报。历史现象见[后台报告问题记录](../自动任务/后台报告重复重试与主会话超限问题记录.md)。

## 下次接续

本次对现有版本运行 25 项任务和后台恢复定向测试，全部通过。升级候选版本应重跑这些样本，并在隔离 Web 宿主验证跨页投递、正常静默、异常报告、上下文整理、模型切换、后台回复归属和停机恢复。证据不足时保留汇报。此项与手机原生依赖及现有指南下载组件的修复待办分开处理。
