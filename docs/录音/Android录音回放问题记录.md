# Android 录音点击播放无反应

## 当前结论

2026-12-01，#127 修复了录音启动后在振动或静音模式下点击播放无反应的问题，并随 v0.3.9 兼容的生产热更新发布。Expo Audio 58.0.12 会把录音启动时省略的 `playsInSilentMode` 设置为 `false`，之后的播放请求可能在申请音频焦点前结束。修复显式启用该选项，录音导航回归用例覆盖启动参数。

## 2026-12-01 排查

- #125、#126 的生产热更新发布后，小米 17 出现点击播放时按钮无变化的情况。排查期间尚未核实当时的铃声模式、录音文件状态及已应用的热更新版本。
- 基线为 Android v0.3.9 正式 APK 与 #126 合并后的 `main`。当时生产接口向该 APK 返回 Android 更新组 `6b9592d3-ee09-447f-8aca-3c0c746a6d52`。这只核对了生产接口可取更新。
- 录音选项经 Expo JS 展开为 MPEG-4 容器、AAC、单声道。MediaRecorder 成功停止并释放后才提供可保存 URI。保存使用 Expo FileSystem 的本地文件移动。历史条目筛选存在且非空的文件，非空无法证明有可播放的音轨。
- 播放器以 `null` 创建，订阅状态后通过 `replace` 交入本地文件 URI。Expo 将 `file:` 交给 Media3 的本地数据源。`currentStatus` 的 `error` 固定为 `null`，解码错误只通过事件报给 JS。若系统拒绝或延迟音频焦点，原生 `play()` 也可能返回而不开始播放。现在的按钮依据 `status.playing` 更新，无法凭按钮状态区分这些情形。
- 云电脑没有外接 Android 或 KVM。官方 Android 14 模拟器以软件 CPU 模式开机并安装了正式 APK，但系统进程被看门狗重启，随后在打开 App 时再次出现系统界面无响应，未能从绿天入口完成录音。独立的 Android `MediaExtractor` 和 `MediaPlayer` 对同一合成对照文件识别出 AAC 音轨，时长 2.523 秒，播放位置从 0 推进到 972 毫秒。这项结果只覆盖系统播放器和合成文件。
- 仓库的 GitHub Actions runner 提供 `/dev/kvm`。在独立诊断分支使用官方 Android 16 镜像，按原版离线录音、应用生产 OTA、回听旧录音和录制并回听新录音的顺序测试。生产应用代码和发布工作流无需修改。记录按钮是否变为暂停、进度、原生音频状态、测试音文件解码和 Android 输出，并用系统 `MediaPlayer` 对照同一录音。
- Android 16 模拟器成功安装 SHA-256 与公开发布文件一致的 APK。直接启动 Activity 和点击桌面图标都会在 React Native 初始化期间退出。日志显示 SoLoader 查找 `lib/x86_64/libreactnative.so`，而公开 APK 的 31 个原生库均在 `lib/arm64-v8a`。这个启动阻断发生在打开录音页前。后续诊断尝试在模拟器的原生库目录放入原包中的 ARM64 库副本，保留 APK 与应用代码原样。[CI 启动日志](https://github.com/lvtian-bot/lvtian/actions/runs/46584276320/job/142426211804)
- 模拟器加载原包 ARM64 库后，从闪念点击麦克风成功进入原生 `MediaRecorder`。日志显示后台录音服务启动、`MPEG4Writer` 创建音轨并写入首帧时间戳。原自动化等待动画停止，录音正在更新波形与计时，结束按钮尚未被点击。[CI 录音启动日志](https://github.com/lvtian-bot/lvtian/actions/runs/46584890179/job/142428254014)
- `AudioMode` 有两个没有默认实参的可空构造参数。Expo 的 Record 转换器在没有无参或全量可选构造函数时，分配对象时跳过 Kotlin 构造，只写入输入中有值的字段。未传 `playsInSilentMode` 时，对象上的布尔值是 `false`，随后覆盖 `AudioModule` 初始的 `true`。停止录音只重置录音器状态。#127 显式传入 `playsInSilentMode: true` 并保留 `allowsBackgroundRecording: true`，通过 v0.3.9 兼容的生产热更新发布。[Expo 上游修复](https://github.com/expo/expo/commit/e70e9edece38af1d2bb76aa76b5a395ad56fb72c)
