package com.lvtian.notifications

import android.app.Notification
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import android.service.notification.StatusBarNotification
import java.io.File
import java.security.MessageDigest

// 系统可能在 JS 尚未启动时绑定监听服务。授权范围和待发记录由同一数据库管理，不进入系统备份。
internal class NotificationStore private constructor(private val context: Context) : SQLiteOpenHelper(
  context, File(context.noBackupFilesDir, "phone-notifications.db").absolutePath, null, 1
) {
  companion object {
    private var instance: NotificationStore? = null
    @Synchronized fun get(context: Context): NotificationStore =
      instance ?: NotificationStore(context.applicationContext).also { instance = it }

    private val sensitive = Regex(
      """验证码|校验码|动态码|口令|密码|\b(otp|passcode|password|verification code|security code|login code)\b""",
      RegexOption.IGNORE_CASE
    )
  }

  override fun onCreate(db: SQLiteDatabase) {
    db.execSQL("CREATE TABLE current_scope(id INTEGER PRIMARY KEY, scope TEXT NOT NULL, since INTEGER NOT NULL)")
    db.execSQL("CREATE TABLE enabled(scope TEXT PRIMARY KEY)")
    db.execSQL("""CREATE TABLE sources(scope TEXT NOT NULL, package TEXT NOT NULL, label TEXT NOT NULL,
      selected_at INTEGER, PRIMARY KEY(scope, package))""")
    db.execSQL("""CREATE TABLE pending(id INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL,
      package TEXT NOT NULL, posted INTEGER NOT NULL, digest TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
      UNIQUE(scope, digest))""")
    db.execSQL("CREATE INDEX delivery ON pending(scope, id)")
  }

  override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) = Unit

  private fun change(block: (SQLiteDatabase) -> Unit) {
    val db = writableDatabase
    db.beginTransaction()
    try {
      block(db)
      db.setTransactionSuccessful()
    } finally { db.endTransaction() }
  }

  @Synchronized fun activate(scope: String) {
    val db = writableDatabase
    db.execSQL("""INSERT OR REPLACE INTO current_scope(id,scope,since)
      SELECT 1,?,? WHERE NOT EXISTS(SELECT 1 FROM current_scope WHERE id=1 AND scope=?)""",
      arrayOf(scope, System.currentTimeMillis(), scope))
  }

  @Synchronized fun enabled(scope: String): Boolean =
    readableDatabase.rawQuery("SELECT 1 FROM enabled WHERE scope=?", arrayOf(scope)).use { it.moveToFirst() }

  @Synchronized fun enable(scope: String, value: Boolean) = change { db ->
    require(scope.isNotEmpty())
    if (value) {
      db.execSQL("INSERT OR IGNORE INTO enabled(scope) VALUES(?)", arrayOf(scope))
    } else {
      for (table in listOf("enabled", "pending", "sources")) db.delete(table, "scope=?", arrayOf(scope))
    }
  }

  @Synchronized fun select(scope: String, pkg: String, value: Boolean) = change { db ->
    if (value) {
      db.execSQL("UPDATE sources SET selected_at=? WHERE scope=? AND package=? AND selected_at IS NULL",
        arrayOf(System.currentTimeMillis(), scope, pkg))
    } else {
      db.execSQL("UPDATE sources SET selected_at=NULL WHERE scope=? AND package=?", arrayOf(scope, pkg))
      db.delete("pending", "scope=? AND package=?", arrayOf(scope, pkg))
    }
  }

  @Synchronized fun sources(scope: String): List<Map<String, Any>> =
    readableDatabase.rawQuery("SELECT package,label,selected_at FROM sources WHERE scope=? ORDER BY label,package",
      arrayOf(scope)).use { rows ->
      buildList {
        while (rows.moveToNext()) add(mapOf("packageName" to rows.getString(0), "appName" to rows.getString(1),
          "selected" to !rows.isNull(2)))
      }
    }

  // 先查来源和选中时间。未选应用只保留包名和显示名供选择，连标题和正文都不提取。
  @Synchronized fun capture(item: StatusBarNotification): Boolean {
    val pkg = item.packageName
    if (pkg == context.packageName || item.user != android.os.Process.myUserHandle()) return false
    val db = writableDatabase
    val (scope, since) = db.rawQuery("""SELECT c.scope,c.since FROM current_scope c
      JOIN enabled e ON e.scope=c.scope WHERE c.id=1""", null).use {
      if (!it.moveToFirst()) return false
      it.getString(0) to it.getLong(1)
    }
    val selectedAt = db.rawQuery("SELECT selected_at FROM sources WHERE scope=? AND package=?", arrayOf(scope, pkg)).use {
      if (!it.moveToFirst()) {
        val pm = context.packageManager
        val label = runCatching { pm.getApplicationLabel(pm.getApplicationInfo(pkg, 0)).toString() }.getOrDefault(pkg)
        db.execSQL("INSERT OR IGNORE INTO sources(scope,package,label) VALUES(?,?,?)", arrayOf(scope, pkg, label.take(128)))
        return true
      }
      if (it.isNull(0)) return false
      it.getLong(0)
    }
    if (item.postTime < maxOf(selectedAt, since)) return false
    val n = item.notification
    if (n.flags and Notification.FLAG_GROUP_SUMMARY != 0) return false
    val extras = n.extras ?: return false
    fun text(key: String) = extras.getCharSequence(key)?.toString()?.trim().orEmpty()
    val title = text(Notification.EXTRA_TITLE)
    val body = text(Notification.EXTRA_BIG_TEXT).ifEmpty { text(Notification.EXTRA_TEXT) }
    if (title.isEmpty() && body.isEmpty() || sensitive.containsMatchIn(title) || sensitive.containsMatchIn(body)) return false
    val digest = MessageDigest.getInstance("SHA-256")
      .digest(listOf(item.key, item.postTime.toString(), title, body).joinToString("\u0000").toByteArray())
      .joinToString("") { "%02x".format(it) }
    db.execSQL("INSERT OR IGNORE INTO pending(scope,package,posted,digest,title,body) VALUES(?,?,?,?,?,?)",
      arrayOf(scope, pkg, item.postTime, digest, title.take(256), body.take(2048)))
    return true
  }

  @Synchronized fun batch(scope: String): List<Map<String, Any>> =
    readableDatabase.rawQuery("""SELECT p.id,p.package,s.label,p.posted,p.digest,p.title,p.body,s.selected_at
      FROM pending p JOIN sources s ON s.scope=p.scope AND s.package=p.package
      JOIN current_scope c ON c.scope=p.scope JOIN enabled e ON e.scope=p.scope
      WHERE p.scope=? AND p.posted>=s.selected_at ORDER BY p.id LIMIT 16""", arrayOf(scope)).use { rows ->
      buildList {
        while (rows.moveToNext()) add(mapOf(
          "id" to rows.getString(0), "packageName" to rows.getString(1), "appName" to rows.getString(2),
          "timestamp" to rows.getLong(3).toDouble(), "key" to rows.getString(4),
          "title" to rows.getString(5), "text" to rows.getString(6), "selectedAt" to rows.getLong(7).toDouble()
        ))
      }
    }

  @Synchronized fun acknowledge(scope: String, ids: List<String>) = change { db ->
    for (id in ids) db.delete("pending", "scope=? AND id=?", arrayOf(scope, id))
  }
}
