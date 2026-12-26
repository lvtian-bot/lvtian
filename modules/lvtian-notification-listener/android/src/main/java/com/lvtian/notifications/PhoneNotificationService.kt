package com.lvtian.notifications

import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import java.lang.ref.WeakReference
import java.util.concurrent.Executors

class PhoneNotificationService : NotificationListenerService() {
  companion object {
    private val worker = Executors.newSingleThreadExecutor()
    @Volatile private var bound = WeakReference<PhoneNotificationService>(null)

    internal fun scan() {
      val service = bound.get() ?: return
      runCatching { service.activeNotifications }.getOrNull()?.forEach { service.enqueue(it) }
    }
  }

  override fun onListenerConnected() {
    super.onListenerConnected()
    bound = WeakReference(this)
    scan()
  }

  override fun onListenerDisconnected() {
    if (bound.get() === this) bound.clear()
    super.onListenerDisconnected()
  }

  override fun onNotificationPosted(sbn: StatusBarNotification) = enqueue(sbn)

  private fun enqueue(item: StatusBarNotification) {
    val context = applicationContext
    worker.execute {
      // 单条通知的附加字段可能无法反序列化，不影响监听服务继续处理其他通知。
      runCatching {
        if (NotificationStore.get(context).capture(item)) PhoneNotificationsModule.changed()
      }
    }
  }
}
