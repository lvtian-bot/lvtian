package expo.modules.lvtianrecordings

import android.content.ContentValues
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.ParcelFileDescriptor
import android.provider.MediaStore
import android.provider.MediaStore.MediaColumns
import android.util.AtomicFile
import androidx.annotation.RequiresApi
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import org.json.JSONObject
import java.io.File
import java.io.FileNotFoundException
import java.io.IOException
import java.util.concurrent.Executors

class RecordingStorage(private val context: ReactApplicationContext) : ReactContextBaseJavaModule(context) {
    companion object {
        const val NAME = "LvtianRecordingStorage"
        private const val EXTENSION = ".m4a"
        private const val PENDING = "pending"
        private const val RECORDINGS = "recordings"
        private val recordingId = Regex("[0-9]{13}-[0-9a-f]{16}")
        private val storageQueue = Executors.newSingleThreadExecutor()
    }

    private data class Media(val uri: Uri, val displayName: String, val pending: Boolean, val size: Long)

    private val indexFile = AtomicFile(File(context.noBackupFilesDir, "lvtian-recordings.json"))
    private val resolver get() = context.contentResolver

    override fun getName() = NAME

    private fun readIndex(): JSONObject = try {
        JSONObject(indexFile.readFully().toString(Charsets.UTF_8))
    } catch (error: FileNotFoundException) {
        if (indexFile.baseFile.exists()) throw error
        JSONObject().put(RECORDINGS, JSONObject())
    }

    private fun writeIndex(index: JSONObject) {
        val stream = indexFile.startWrite()
        try {
            stream.write(index.toString().toByteArray(Charsets.UTF_8))
            stream.fd.sync()
            indexFile.finishWrite(stream)
        } catch (error: Exception) {
            indexFile.failWrite(stream)
            throw error
        }
        // AtomicFile can log a failed rename without throwing it.
        check(readIndex().toString() == index.toString()) { "Could not commit the recording index" }
    }

    private fun pendingSource(id: String, sourceUri: String): File {
        require(recordingId.matches(id)) { "Invalid recording ID" }
        val uri = Uri.parse(sourceUri)
        require(uri.scheme == "file") { "Invalid recording source URI" }
        val source = File(requireNotNull(uri.path)).canonicalFile
        val expected = File(context.filesDir, "Audio/meeting-$id$EXTENSION").canonicalFile
        require(source == expected) { "Invalid recording source path" }
        return source
    }

    @Suppress("DEPRECATION")
    @RequiresApi(Build.VERSION_CODES.Q)
    private fun findMedia(uri: Uri): Media? {
        val columns = arrayOf(MediaColumns.DISPLAY_NAME, MediaColumns.IS_PENDING, MediaColumns.SIZE)
        val withPending = MediaStore.setIncludePending(uri)
        val cursor = resolver.query(withPending, columns, null, null, null)
            ?: throw IOException("Could not query shared audio")
        return cursor.use {
            if (it.moveToFirst()) Media(uri, it.getString(0), it.getInt(1) == 1, it.getLong(2)) else null
        }
    }

    private fun Media.toRecord(id: String) = Arguments.createMap().apply {
        putString("id", id)
        putString("title", displayName.removeSuffix(EXTENSION))
        putDouble("startedAt", id.substringBefore('-').toDouble())
        putString("uri", uri.toString())
    }

    @RequiresApi(Build.VERSION_CODES.Q)
    private fun indexedMedia(index: JSONObject, id: String): Media? {
        val uri = index.getJSONObject(RECORDINGS).optString(id)
        return uri.takeIf { it.isNotEmpty() }?.let { findMedia(Uri.parse(it)) }
    }

    private fun discardPendingIndex(index: JSONObject, id: String) {
        // The unpublished MediaStore row expires on its own. It may still contain audio.
        index.getJSONObject(RECORDINGS).remove(id)
        index.remove(PENDING)
        writeIndex(index)
    }

    @RequiresApi(Build.VERSION_CODES.Q)
    private fun createPendingMedia(title: String): Uri {
        val folder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) Environment.DIRECTORY_RECORDINGS
            else Environment.DIRECTORY_MUSIC
        val values = ContentValues().apply {
            put(MediaColumns.DISPLAY_NAME, title + EXTENSION)
            put(MediaColumns.MIME_TYPE, "audio/mp4")
            put(MediaColumns.RELATIVE_PATH, "$folder/Lvtian/")
            put(MediaColumns.IS_PENDING, 1)
        }
        val collection = MediaStore.Audio.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
        return resolver.insert(collection, values) ?: throw IOException("Could not create shared audio")
    }

    @RequiresApi(Build.VERSION_CODES.Q)
    private fun publish(source: File, uri: Uri) {
        val size = source.length()
        check(size > 0L) { "Recording file is missing or empty" }
        val target = resolver.openFileDescriptor(uri, "rwt") ?: throw IOException("Could not open shared audio")
        ParcelFileDescriptor.AutoCloseOutputStream(target).use { output ->
            val copied = source.inputStream().use { input -> input.copyTo(output) }
            check(copied == size) { "Could not copy the full recording" }
            output.fd.sync()
        }
        check(resolver.openFileDescriptor(uri, "r")?.use { it.statSize } == size) {
            "Could not verify the shared recording size"
        }
        val values = ContentValues().apply { put(MediaColumns.IS_PENDING, 0) }
        check(resolver.update(uri, values, null, null) == 1) { "Could not publish shared audio" }
    }

    private fun respond(promise: Promise, operation: () -> Any?) = storageQueue.execute {
        try {
            promise.resolve(operation())
        } catch (error: Exception) {
            promise.reject("ERR_RECORDING_STORAGE", error)
        }
    }

    @ReactMethod
    fun pendingRecording(promise: Promise) = respond(promise) {
        check(Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q)
        val index = readIndex()
        val pending = index.optJSONObject(PENDING) ?: return@respond null
        val id = pending.getString("id")
        val sourceUri = pending.getString("sourceUri")
        if (pendingSource(id, sourceUri).length() <= 0L) {
            val media = indexedMedia(index, id)
            if (media == null || media.pending || media.size <= 0L) {
                discardPendingIndex(index, id)
                return@respond null
            }
        }
        Arguments.createMap().apply {
            putString("id", id)
            putString("title", pending.getString("title"))
            putString("sourceUri", sourceUri)
        }
    }

    @ReactMethod
    fun save(id: String, sourceUri: String, title: String, promise: Promise) = respond(promise) {
        check(Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q)
        val source = pendingSource(id, sourceUri)
        val index = readIndex()
        val pending = index.optJSONObject(PENDING)
        check(pending == null || pending.getString("id") == id) { "Another recording is waiting to be saved" }
        val recordings = index.getJSONObject(RECORDINGS)
        var media = indexedMedia(index, id)
        val published = media?.takeUnless { it.pending || it.size <= 0L }
        if (pending == null && published != null) return@respond published.toRecord(id)
        if (published == null && source.length() <= 0L) {
            if (pending != null) discardPendingIndex(index, id)
            return@respond null
        }

        if (pending == null) {
            index.put(PENDING, JSONObject().put("id", id).put("title", title).put("sourceUri", sourceUri))
            writeIndex(index)
        }
        if (media == null) {
            val uri = createPendingMedia(title)
            try {
                recordings.put(id, uri.toString())
                writeIndex(index)
            } catch (error: Exception) {
                // This row has never been published, so it cannot create a visible duplicate.
                runCatching { resolver.delete(uri, null, null) }
                throw error
            }
            media = findMedia(uri) ?: throw IOException("Shared recording could not be found after creation")
        }
        if (media.pending) publish(source, media.uri)

        val saved = findMedia(media.uri)
        check(saved != null && !saved.pending && saved.size > 0L) { "Could not verify published audio" }
        check(!source.exists() || source.delete()) { "Could not remove the temporary recording" }
        index.remove(PENDING)
        writeIndex(index)
        saved.toRecord(id)
    }

    @RequiresApi(Build.VERSION_CODES.Q)
    private fun getRecord(index: JSONObject, id: String): Media? {
        if (index.optJSONObject(PENDING)?.optString("id") == id) return null
        return indexedMedia(index, id)?.takeUnless { it.pending || it.size <= 0L }
    }

    @ReactMethod
    fun list(promise: Promise) = respond(promise) {
        check(Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q)
        val index = readIndex()
        Arguments.createArray().apply {
            for (id in index.getJSONObject(RECORDINGS).keys()) {
                getRecord(index, id)?.let { pushMap(it.toRecord(id)) }
            }
        }
    }

    @ReactMethod
    fun get(id: String, promise: Promise) = respond(promise) {
        check(Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q)
        getRecord(readIndex(), id)?.toRecord(id)
    }

    @ReactMethod
    fun rename(id: String, title: String, promise: Promise) = respond(promise) {
        check(Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q)
        val media = getRecord(readIndex(), id) ?: throw IOException("Recording file is missing")
        val values = ContentValues().apply { put(MediaColumns.DISPLAY_NAME, title + EXTENSION) }
        check(resolver.update(media.uri, values, null, null) == 1) { "Could not rename shared audio" }
        null
    }

    @ReactMethod
    fun delete(id: String, promise: Promise) = respond(promise) {
        check(Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q)
        val index = readIndex()
        val recordings = index.getJSONObject(RECORDINGS)
        val uri = recordings.optString(id)
        if (uri.isNotEmpty()) {
            resolver.delete(Uri.parse(uri), null, null)
            recordings.remove(id)
            writeIndex(index)
        }
        null
    }
}
