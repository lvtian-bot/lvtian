package com.lvtian.notifications

import android.app.NotificationManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.os.Build
import android.provider.Settings
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.lang.ref.WeakReference

class PhoneNotificationsModule : Module() {
  companion object {
    @Volatile private var observer = WeakReference<PhoneNotificationsModule>(null)

    internal fun changed() {
      observer.get()?.sendEvent("onPendingChanged")
    }
  }

  private val context: Context get() = requireNotNull(appContext.reactContext).applicationContext
  private val store get() = NotificationStore.get(context)

  private fun permitted(): Boolean {
    val component = ComponentName(context, PhoneNotificationService::class.java)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
      val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
      return manager.isNotificationListenerAccessGranted(component)
    }
    val names = Settings.Secure.getString(context.contentResolver, "enabled_notification_listeners")
    return names?.split(':')?.any { ComponentName.unflattenFromString(it) == component } == true
  }

  override fun definition() = ModuleDefinition {
    Name("LvtianPhoneNotifications")
    Events("onPendingChanged")
    OnStartObserving("onPendingChanged") { observer = WeakReference(this@PhoneNotificationsModule) }
    OnStopObserving("onPendingChanged") {
      if (observer.get() === this@PhoneNotificationsModule) observer.clear()
    }

    Function("permitted") { permitted() }
    Function("openSettings") {
      context.startActivity(Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    }
    AsyncFunction("activate") { scope: String ->
      store.activate(scope)
      if (store.enabled(scope) && permitted()) PhoneNotificationService.scan()
      Unit
    }
    AsyncFunction("enabled") { scope: String -> store.enabled(scope) }
    AsyncFunction("enable") { scope: String, value: Boolean ->
      if (!value || permitted()) {
        store.enable(scope, value)
        if (value) PhoneNotificationService.scan()
      }
      Unit
    }
    AsyncFunction("sources") { scope: String -> store.sources(scope) }
    AsyncFunction("select") { scope: String, pkg: String, value: Boolean ->
      store.select(scope, pkg, value)
    }
    AsyncFunction("batch") { scope: String ->
      if (permitted()) store.batch(scope) else emptyList()
    }
    AsyncFunction("acknowledge") { scope: String, ids: List<String> ->
      store.acknowledge(scope, ids)
    }
  }
}
