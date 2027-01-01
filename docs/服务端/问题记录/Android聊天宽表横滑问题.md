# Android 聊天宽表横滑问题

## 当前结论与验证边界

- 2027-01-01 针对横滑聊天表格时主页面切换的干扰，已在[底栏导航](../../../src/navigation/TabNavigator.tsx)和 [Android 翻页器](../../../src/navigation/AndroidTabNavigator.tsx)关闭滑动切页，保留点击切页。表格手势模块未改动。[导航测试](../../../__tests__/MomentsNavigation.test.tsx)覆盖各主页面的滑动配置和底栏点击。未在设备上验证表格横向滚动距离及惯性。
- 2026-12-13 主聊天表格和代码块已与右滑引用分区。组件测试验证横滚区域没有引用识别器，相邻正文仍可右滑，复制和选字覆盖完整原文。设备上的方向切换、边界及排版尚待验收。
- 2026-12-13 收到从表格内直接竖滑时聊天列表完全不动的反馈。已移除宽表按下时对列表的拦截限制，改由列表外层仅在横滑时接管。模拟分发通过，旧包上具体中断位置和新 APK 的真机效果仍待核实。
- 0.4.6 正式 APK 中的表格手势视图缺少公开构造方法，渲染含竖线的主聊天 Markdown 消息时可能闪退。已为该视图添加 R8 保留规则和成品检查。旧包未通过检查，对照样本通过。小米 17 的启动闪退尚无设备异常堆栈，需覆盖升级后复核。
- 主聊天宽表的交互设计和真机验收以 Telegram Android 聊天气泡中的表格为主要参照。重点核对横滑时列表能否保持静止、松手后表格的惯性滚动、从表格上竖滑翻阅聊天，以及拖动时是否误触链接或长按菜单。绿天文件预览页仅用于排查差异。
- Android 正式版 0.4.1 的一次设备验收出现宽表右侧列不可见、横向滑动无效。已确认不是“整张表已能显示，无须横滑”的情况。
- 主聊天、工作记录及动态使用 Enriched Markdown 的原生表格排版。Android 主聊天、工作记录详情和动态在安装包支持外层协调时共用宽表手势模块，选字页仍用独立 WebView。方向判定及组件测试通过，需在集成模块的新 APK 上复核首尾列、惯性和竖滑。
- 0.4.5 仍有宽表无法左右滑动、尝试横滑时聊天列表容易上下滚动的反馈。源码核查发现，斜向起滑时列表可能先接管手势。尚未取得设备触摸轨迹和表格实际可滚动距离，不能据此解释列表静止时纯横滑也无效的情况。

## 2026-12-13 横滑表格触发引用

- 现象为横向浏览表格时出现引用草稿。旧实现将右滑识别器挂在整条气泡，表格手势在列表外层独立判断。右滑浏览与右滑引用都能满足位移条件，不能靠增加距离消除冲突。未取得误触当次的设备事件序列。
- [显示分区](../../../src/utils/markdownSwipeRegions.ts)使用已有 markdown-it 块解析，只对可交互且已结束流式输出的消息划分。表格、围栏及缩进代码所在的顶层块不挂引用识别器。包含引用式链接定义时保留完整 Markdown，避免拆分后丢失链接。工作记录与动态不提供引用，保留整段可选正文。没有修改原生模块。
- [组件回归](../../../__tests__/ChatTableGestures.test.tsx)检查手势所在区域，[聊天测试](../../../__tests__/ChatScreen.test.tsx)检查切换选字前后各块节点保留、选区和复制原文。模拟器验收入口见[列表手势](../../技术架构.md#5-跨模块设计模式与工程约定)。真机还需复核字体大小、长消息折叠、含代码的排版及快速斜滑。

## 2026-12-13 从表格内直接竖滑无法翻阅聊天

- 触发操作为手指落在表格内直接竖滑，区别于横滑已锁定后不抬手改为竖滑。设备上的安装版本、表格横向滚动范围和触摸轨迹尚未核实。
- 0.4.7 的[手势模块](../../../modules/lvtian-chat-table-gestures/android/src/main/java/com/lvtian/chattable/ChatTableGestureView.kt)在按下宽表时先阻止列表拦截。判为纵向后取消表格触摸、解除拦截限制，列表要等后续移动才有机会接手。方向测试没有验证外层列表实际滚动，暂不能确定手势在哪一步中断。
- 修复后，气泡负责命中宽表，列表外层在分发移动事件前判方向，竖滑不丢弃越过系统阈值的首次移动。同步防止链接按下或停止表格惯性时子控件提前锁住列表。横滑仍取消原触摸，保留表格滚动和松手惯性。
- Kotlin 方向测试和聊天组件测试通过。JVM 模拟列表与气泡之间的事件分发，覆盖上下慢拖、快划、横纵位移相等、斜向横滑、取消、多指、窄表及代码块。模拟中可见列表收到首次竖向移动，未验证实际 Android 滚动距离、右滑引用和长按响应。
- 复核时让列表停在可向两边滚动的位置，对照普通正文、窄表和宽表，从单元格中间分别向上、向下慢拖和快划，检查列表位移。再验证宽表左右滑动、略斜的横滑、惯性和长按，检查有无误触气泡引用。

## 2026-12-12 从 0.4.5 覆盖升级到 0.4.6 后启动闪退

- 小米 17 启动图后退出。首屏加载已有消息就可能触发视图创建，无需滑动表格。[聊天气泡](../../../src/components/ChatMarkdownBubble.tsx)在主聊天 Markdown 正文含竖线时挂载手势视图。
- 从 0.4.6 的 DEX 中追踪 `LvtianChatTableGestures` 的模块定义，注册的视图为 `Lhf0;`，父类为 `android.view.ViewGroup`。Android dexdump 显示该类为抽象类，没有任何方法。Expo 的 `ViewDefinitionBuilder.createViewFactory` 通过反射查找构造方法，找不到时抛出异常。该视图不继承 ExpoView，未受到 Expo 默认规则保护。
- [构建配置](../../../app.config.js)保留视图类和公开的单参数构造方法。[成品检查](../../../.github/scripts/check-chat-table-apk.sh)在发布前核对实际 DEX。组件测试模拟了原生视图，无法识别压缩后的缺失。真机复核应保留聊天缓存，检查冷启动、含竖线的正文、宽表横滑和竖向翻阅。

## 2026-12-12 主聊天手势修复

- [手势模块](../../../modules/lvtian-chat-table-gestures/android/src/main/java/com/lvtian/chattable/ChatTableGestureView.kt)在按下时沿触点查找可横滑且直接子节点为网格容器的系统横向滚动视图。Enriched Markdown 1.2.0 的代码块直接子节点是文本。升级依赖后需复核此区别。未命中走原有事件分发。
- 超过系统阈值时比较两个方向的位移。横向占优则取消原点击和长按，按手指位移滚动，松手由系统执行惯性滚动。纵向占优或相等时释放列表拦截限制。方向确定后，滑到边缘也不转为竖滑。
- [方向测试](../../../modules/lvtian-chat-table-gestures/android/src/test/java/com/lvtian/chattable/TableDragTest.kt)覆盖两个方向同时越过阈值、按住抖动、边缘反向和慢拖。[气泡测试](../../../__tests__/ChatTableGestures.test.tsx)检查正文完整性和接入范围。模拟事件分发仅验证逻辑，不能代替 Android 实机验收。

## 2026-12-12 核查 0.4.5 与 Telegram Android

- 预览页的表格横滑自然。文件预览的 `PreviewScreen` 用单个 WebView 承载整篇内容，`src/preview-web/index.ts` 为每张表加横向滚动容器，`index.html` 限制容器宽度并让表格按内容展开。网页内同时处理整页纵滑和表格横滑。聊天气泡外还有原生纵向列表，单独给表格嵌入 WebView 仍需处理列表拦截。尚未用同一份表格对照两处，预览页反馈也不能代替聊天「选择」页的验证。
- 按 `v0.4.5`（`677715a`）及锁定的依赖核查。主聊天的 `ChatScreen` 使用纵向倒序列表，`TabNavigator` 已关闭横滑切页。`ChatMarkdownBubble` 将整段正文交给 Enriched Markdown 1.2.0，`TableContainerView.kt` 将表格放入系统横向滚动控件。早期单独包裹表格的手势组件已随 `9ac9dfd` 移除。
- [Android 父容器](https://github.com/aosp-mirror/platform_frameworks_base/blob/master/core/java/android/view/ViewGroup.java#L2468-L2495)先判断是否拦截。[纵向列表](https://github.com/aosp-mirror/platform_frameworks_base/blob/master/core/java/android/widget/ScrollView.java#L610-L651)可滚动时，纵向位移超过阈值就可能接管，无须大于横向位移。[横向控件](https://github.com/aosp-mirror/platform_frameworks_base/blob/master/core/java/android/widget/HorizontalScrollView.java#L546-L575)收到移动且横向位移超过阈值后才会阻止父层拦截。按源码模拟时，同一次移动在两个方向同时越过阈值，列表先接管；横向先单独越过阈值，表格可保持横滑。此推演未在设备上验证。
- Telegram Android 的[聊天富文本表格](https://github.com/TelegramMessenger/Telegram-Android/blob/4a0740dc2a41e53bbb563eee9dafdcf3999bb8d7/TMessagesProj/src/main/java/org/telegram/messenger/RichMessageLayout.java#L4650-L4755)自行维护横向偏移。有可滚动距离且横向位移超过系统阈值时，阻止父层拦截并取消单元格点击，[聊天气泡](https://github.com/TelegramMessenger/Telegram-Android/blob/4a0740dc2a41e53bbb563eee9dafdcf3999bb8d7/TMessagesProj/src/main/java/org/telegram/ui/Cells/ChatMessageCell.java#L4419-L4425)同时取消长按。表格此处没有比较横纵位移大小，不能据此认定照搬即可解决斜滑。
- 复核时用同一条生成完毕的六列宽表，分别在聊天和「选择」页测试。待列表静止后，从普通单元格中间开始纯横滑、略带斜度横滑及竖滑。确认首尾列能互相滑到、横滑不带动列表、竖滑仍能翻阅聊天。若纯横滑无效，优先核实表格内容和可见宽度、横向偏移是否变化、手势是否被取消，再决定修改位置。

## 2026-12-07 排查与修正

- 核对正式渠道确有聊天宽表版本，并保留正常浏览、选择正文和工作记录详情三个渲染场景。选择正文的 WebView 已有独立横向容器，本次未改其交互。工作记录详情继续使用普通原生滚动容器，不依赖聊天页的手势根节点。
- 真机复核使用六列宽表，检查能否横滑显示最后一列，以及从表格中竖滑能否滚动聊天列表。
