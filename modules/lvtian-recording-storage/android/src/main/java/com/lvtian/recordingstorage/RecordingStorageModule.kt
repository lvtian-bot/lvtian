package com.lvtian.recordingstorage

import android.app.Activity
import android.app.PendingIntent
import android.app.RecoverableSecurityException
import android.content.ContentUris
import android.content.ContentValues
import android.content.Context
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.BaseColumns
import android.provider.MediaStore
import android.provider.MediaStore.MediaColumns
import android.webkit.MimeTypeMap
import androidx.annotation.RequiresApi
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File
import java.util.Locale

private const val WRITE_REQUEST = 0x4c72

class RecordingStorageModule : Module() {
  private var approval: CompletableDeferred<Boolean>? = null

  override fun definition() = ModuleDefinition {
    Name("LvtianRecordingStorage")
    if (Build.VERSION.SDK_INT < 29) return@ModuleDefinition

    AsyncFunction("list") Coroutine { ->
      withContext(Dispatchers.IO) { store().query() }
    }
    AsyncFunction("get") Coroutine { uri: String ->
      withContext(Dispatchers.IO) { store().query(uri).singleOrNull() }
    }
    AsyncFunction("find") Coroutine { month: String, name: String ->
      withContext(Dispatchers.IO) { store().query(month = month, name = name).singleOrNull() }
    }
    AsyncFunction("copy") Coroutine { source: String, month: String, name: String ->
      withContext(Dispatchers.IO) { store().copy(source, month, name) }
    }
    AsyncFunction("modify") Coroutine { uri: String, month: String, name: String, newName: String? ->
      withContext(Dispatchers.IO) {
        val storage = store()
        try {
          storage.modify(uri, month, name, newName)
        } catch (error: SecurityException) {
          val request = when {
            Build.VERSION.SDK_INT >= 30 -> MediaStore.createWriteRequest(storage.resolver, listOf(Uri.parse(uri)))
            Build.VERSION.SDK_INT >= 29 && error is RecoverableSecurityException -> error.userAction.actionIntent
            else -> throw error
          }
          requestWrite(request)
          storage.modify(uri, month, name, newName)
        }
      }
    }
    OnActivityResult { _, (code, result) ->
      if (code == WRITE_REQUEST) approval?.complete(result == Activity.RESULT_OK)
    }
    OnDestroy { approval?.cancel() }
  }

  @RequiresApi(29)
  private fun store() = RecordingStore(requireNotNull(appContext.reactContext))

  private suspend fun requestWrite(request: PendingIntent) = withContext(Dispatchers.Main) {
    val activity = requireNotNull(appContext.currentActivity)
    check(approval == null)
    val result = CompletableDeferred<Boolean>()
    approval = result
    try {
      activity.startIntentSenderForResult(request.intentSender, WRITE_REQUEST, null, 0, 0, 0)
      check(result.await()) { "Recording change cancelled" }
    } finally {
      approval = null
    }
  }
}

@RequiresApi(29)
private class RecordingStore(private val context: Context) {
  val resolver = context.contentResolver
  private val collection = MediaStore.Audio.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
  private val root = (if (Build.VERSION.SDK_INT >= 31) Environment.DIRECTORY_RECORDINGS else Environment.DIRECTORY_MUSIC) + "/Lvtian/"
  private val monthPattern = Regex("[0-9]{4}/(0[1-9]|1[0-2])")
  private val audioExtensions = setOf(".m4a", ".aac", ".mp3")
  private val sourcePattern = Regex("meeting-[0-9]{13}-[0-9a-f]{16}[.]m4a")
  private val downloadPattern = Regex("recording-[0-9]{13}-[0-9a-f]{16}[.]tmp")

  private fun hasSupportedExtension(name: String): Boolean {
    val dot = name.lastIndexOf('.')
    return dot > 0 && name.substring(dot).lowercase(Locale.ROOT) in audioExtensions
  }

  private fun mimeType(name: String): String {
    return when (name.substringAfterLast('.').lowercase(Locale.ROOT)) {
      "aac" -> MimeTypeMap.getSingleton().getMimeTypeFromExtension("aac")?.takeIf { it.startsWith("audio/") } ?: "audio/aac"
      "mp3" -> "audio/mpeg"
      else -> "audio/mp4"
    }
  }

  private fun item(uri: String): Uri {
    val result = ContentUris.withAppendedId(collection, ContentUris.parseId(Uri.parse(uri)))
    require(result.toString() == uri)
    return result
  }

  private fun checkName(name: String) {
    require(hasSupportedExtension(name) && '/' !in name && '\\' !in name)
  }

  fun query(uri: String? = null, month: String? = null, name: String? = null): List<Map<String, Any>> {
    val columns = arrayOf(BaseColumns._ID, MediaColumns.RELATIVE_PATH, MediaColumns.DISPLAY_NAME,
      MediaColumns.SIZE, MediaColumns.DATE_MODIFIED)
    val filter = "${MediaColumns.IS_PENDING} = 0 AND ${MediaColumns.RELATIVE_PATH} LIKE ?" +
      if (month != null && name != null) " AND ${MediaColumns.DISPLAY_NAME} = ?" else ""
    val arguments = if (month != null && name != null) {
      require(monthPattern.matches(month))
      arrayOf("$root$month/%", name)
    } else {
      arrayOf("$root%")
    }
    val rows = mutableListOf<Map<String, Any>>()
    val target = if (uri == null) collection else item(uri)
    val cursor = requireNotNull(resolver.query(target, columns, filter, arguments, null))
    cursor.use {
      while (it.moveToNext()) {
        val path = it.getString(1) ?: continue
        if (!path.startsWith(root)) continue
        val folder = path.removePrefix(root).removeSuffix("/")
        if (!monthPattern.matches(folder) || (month != null && month != folder)) continue
        val display = it.getString(2) ?: continue
        val size = it.getLong(3)
        if (size <= 0 || !hasSupportedExtension(display) || (name != null && name != display)) continue
        rows.add(mapOf(
          "uri" to ContentUris.withAppendedId(collection, it.getLong(0)).toString(),
          "month" to folder, "name" to display, "size" to size, "modifiedAt" to it.getLong(4) * 1000L
        ))
      }
    }
    return rows
  }

  fun copy(source: String, month: String, name: String): String {
    require(monthPattern.matches(month))
    checkName(name)
    val local = Uri.parse(source)
    require(local.scheme == "file")
    val input = File(requireNotNull(local.path)).canonicalFile
    require((input.parentFile == File(context.filesDir, "Audio").canonicalFile && sourcePattern.matches(input.name)) ||
      (input.parentFile == context.cacheDir.canonicalFile && downloadPattern.matches(input.name)))
    val size = input.length()
    require(size > 0)
    val values = ContentValues().apply {
      put(MediaColumns.DISPLAY_NAME, name)
      put(MediaColumns.MIME_TYPE, mimeType(name))
      put(MediaColumns.RELATIVE_PATH, "$root$month/")
      put(MediaColumns.IS_PENDING, 1)
    }
    val uri = requireNotNull(resolver.insert(collection, values))
    try {
      val copied = input.inputStream().use { stream ->
        requireNotNull(resolver.openOutputStream(uri, "w")).use { output -> stream.copyTo(output) }
      }
      check(copied == size && input.length() == size)
      val publish = ContentValues().apply { put(MediaColumns.IS_PENDING, 0) }
      check(resolver.update(uri, publish, null, null) == 1)
      val row = query(uri.toString(), month, name).single()
      check(row["size"] == size)
      return uri.toString()
    } catch (error: Exception) {
      runCatching { resolver.delete(uri, null, null) }
      throw error
    }
  }

  fun modify(uri: String, month: String, name: String, newName: String?) {
    val target = item(uri)
    check(query(uri, month, name).size == 1) { "Recording changed" }
    val changed = if (newName == null) {
      resolver.delete(target, null, null)
    } else {
      checkName(newName)
      val values = ContentValues().apply { put(MediaColumns.DISPLAY_NAME, newName) }
      resolver.update(target, values, null, null)
    }
    check(changed == 1) { "Recording change failed" }
  }
}
