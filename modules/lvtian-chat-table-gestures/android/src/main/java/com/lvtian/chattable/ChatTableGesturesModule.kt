package com.lvtian.chattable

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class ChatTableGesturesModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("LvtianChatTableGestures")
    View(ChatTableGestureView::class) {}
  }
}
