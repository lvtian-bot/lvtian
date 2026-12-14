# 核对 DSH 升级兼容性

**待评估。** 2026-12-14 核对至 `60f086e`，DSH 为 `0.3.0-rc.1`。[服务端说明](../服务端/服务端架构与协议.md)和[自动任务说明](../自动任务/自动任务架构与接口.md)已更新，配置写入、数据目录和额度凭据读取已有调整。继续沿用[原生能力复用评估](../服务端/设计/DSH原生能力复用与代码删减评估.md)。

## 剩余风险

核对 TypeScript 转译后保留的运行时导入，以下 6 个包存在于[锁文件](../../server/package-lock.json)，但未列入[服务端直接依赖](../../server/package.json)。上游调整依赖关系或安装布局时，任务宿主可能无法启动。当前未复现启动失败。

- [nativeTaskClient](../../server/src/nativeTaskClient.ts)直接使用 `@deepseek-ai/` 下的 `dsh-typert-registry`、`dsh-client-connection`、`dsh-api-gateway`、`dsh-api-session-controller`。
- [nativeTaskModel](../../server/src/nativeTaskModel.ts)直接使用同一范围内的 `dsh-sandbox-policy`、`dsh-user-approval`。

[任务静默判断](../../server/src/nativeTaskQuietPolicy.ts)部分依赖工具输出格式、上下文整理提示和裁剪规则。引擎调整文本后，即使接口类型未变，也可能把无变化的任务当成需要汇报。历史现象见[后台报告问题记录](../自动任务/后台报告重复重试与主会话超限问题记录.md)。

## 下次接续

升级前核对实际安装包能否直接解析上述依赖，评估是否在服务端显式声明并同步锁文件。用已有样本覆盖无变化、真实错误、上下文整理和模型切换，核对正常静默、异常报告及后台回复归属。证据不足时保留汇报。此项与手机原生依赖及现有指南下载组件的修复待办分开处理。
