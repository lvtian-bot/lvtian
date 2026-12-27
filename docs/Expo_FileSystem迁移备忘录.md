# Expo FileSystem 文件读写说明

移动端文件系统统一使用 `expo-file-system` 的 `File`、`Directory` 与 `Paths` API（当前依赖见 `package.json` 锁定的 `expo-file-system`）。

## 实现与边界

- `FileSystemService` 使用 `File`、`Directory` 和 `Paths`，负责本地文件、聊天附件、头像、缓存文件路径、连接日志轮换（`appendConnectionLog`），以及统一经 SAF 目录选择器处理在线文件下载、录音导出与日志导出（`saveDownload`、`exportRecording`、`saveTextToUserStorage`）；Android 10+ 公共录音存储由 `sharedRecordingStorage.ts` 在 `FileSystemService` 体系内经 `lvtian-recording-storage` 调用系统 MediaStore 处理。
- 直接使用 `expo-file-system` 的模块包括 `FileSystemService.ts`、`NativeDownloadService.ts`、`displayCache.ts` 与 `sharedRecordingStorage.ts`。
- 闪念正文与目录归入展示缓存。私有目录 `.server-flash-outbox/` 只保存待提交操作。旧版队列和草稿在首次打开闪念时清理，见[闪念保存与恢复](闪念与待办/闪念与待办业务逻辑.md#12-保存和恢复)。
- `FileSystemService.writeFile` 先将正文写入同目录临时文件，与原生下载共用 `replaceWithBackup`，写入失败时不截断原件。替换失败时尝试恢复，恢复失败时保留备份和临时文件。
- `NativeDownloadService` 使用 `File.createDownloadTask`，用于服务端文件下载及 Android 整包更新；任务先写入同目录临时文件，成功后替换目标。覆盖前备份原文件，替换失败尝试恢复；同一目标的替换过程串行，防止并发回滚覆盖成功结果。原生任务取消后，等待其停止再清理残留，避免写入与清理竞态。
- Android 更新包保存在 `Paths.cache/android-updates/`。由 `FileSystemService` 限定文件名和清理范围。下载连续 90 秒无进展则超时。每次移交系统安装前，核对文件大小并用 `File.digest('SHA-256')` 分块校验，缓存损坏时重新下载，下载后校验失败则丢弃。启动时移除已安装及更早版本的包与中断残留，下载新版本时清理其他版本。缓存可能被系统回收。
- 系统文件下载使用 30 秒无进展超时。`File.createDownloadTask` 不直接提供结构化 HTTP 状态码；系统文件下载失败使用通用提示，超时仍单独提示。

## 必须保持的约束

- 私有文档目录存放用户数据和闪念操作队列；系统缓存目录可被系统清理，不能混用。
- [展示缓存](系统文件/统一文件缓存管理.md)按毫秒计算保留时间，清理时避开读写中的文件和仍在展示的图片。
- 附件可能来自 Android 的 `content://` 地址；改动文本/二进制读取、文件大小限制或头像复制逻辑时，需在 Android 真机核对 `content://` 兼容性。
- 修改应用文件读写时优先经 `FileSystemService` 封装；业务专用的影子副本和原生下载由各自服务负责，不在页面直接新增文件读写逻辑。
