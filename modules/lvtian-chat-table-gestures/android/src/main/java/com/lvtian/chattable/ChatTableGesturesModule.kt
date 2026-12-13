package com.lvtian.chattable

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class ChatTableGesturesModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("LvtianChatTableGestures")
    Constant("supportsViewport") { true }
    View(ChatTableGestureView::class) {
      Prop("isViewport") { view: ChatTableGestureView, enabled: Boolean -> view.isViewport = enabled }
    }
  }
}
