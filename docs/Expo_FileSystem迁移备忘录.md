# Expo FileSystem 文件读写说明

移动端文件系统统一使用 `expo-file-system` 的 `File`、`Directory` 与 `Paths` API（当前依赖见 `package.json` 锁定的 `expo-file-system`）。

## 实现与边界

- `FileSystemService` 使用 `File`、`Directory` 和 `Paths`，负责本地文件、聊天附件、头像、缓存文件路径、连接日志轮换（`appendConnectionLog`），以及统一经 SAF 目录选择器处理在线文件下载、录音导出与日志导出（`saveDownload`、`exportRecording`、`saveTextToUserStorage`）；Android 10+ 公共录音存储由 `sharedRecordingStorage.ts` 在 `FileSystemService` 体系内经 `lvtian-recording-storage` 调用系统 MediaStore 处理。
- 直接使用 `expo-file-system` 的模块包括 `FileSystemService.ts`、`ShadowFileService.ts`、`NativeDownloadService.ts`、`displayCache.ts`、`WebDavProvider.ts`、`recordingWebDav.ts` 与 `sharedRecordingStorage.ts`。
- `ShadowFileService` 保留 `document/.shadows/` 下原有的路径哈希及文件名，不迁移、重命名或清空旧影子副本。写入完成后才报告成功。
- `FileSystemService.writeFile` 先将正文写入同目录临时文件，与原生下载共用 `replaceWithBackup`，写入失败时不截断原件。替换失败时尝试恢复，恢复失败时保留备份和临时文件。
- `NativeDownloadService` 使用 `File.createDownloadTask`，服务端与 WebDAV 下载共用；任务先写入同目录临时文件，成功后替换目标。覆盖前备份原文件，替换失败尝试恢复；同一目标的替换过程串行，防止并发回滚覆盖成功结果。原生任务取消后，等待其停止再清理残留，避免写入与清理竞态。
- 系统文件下载使用 30 秒无进展超时，WebDAV 下载使用 30 秒总超时。`File.createDownloadTask` 不直接提供结构化 HTTP 状态码；系统文件下载失败使用通用提示，超时仍单独提示。

## 必须保持的约束

- 私有文档目录存放用户数据和影子副本；系统缓存目录可被系统清理，不能混用。
- [展示缓存](系统文件/统一文件缓存管理.md)按毫秒计算保留时间，清理时避开读写中的文件和仍在展示的图片。
- 附件可能来自 Android 的 `content://` 地址；改动文本/二进制读取、文件大小限制或头像复制逻辑时，需在 Android 真机核对 `content://` 兼容性。
- 影子副本影响同步三路合并；必须保持文件位置和内容，并等待异步写入完成。
- 修改应用文件读写时优先经 `FileSystemService` 封装；业务专用的影子副本和原生下载由各自服务负责，不在页面直接新增文件读写逻辑。
