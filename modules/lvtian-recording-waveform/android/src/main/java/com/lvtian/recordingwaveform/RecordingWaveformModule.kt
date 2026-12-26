package com.lvtian.recordingwaveform

import android.content.Context
import android.media.AudioFormat
import android.media.MediaCodec
import android.media.MediaExtractor
import android.media.MediaFormat
import android.media.MediaMetadataRetriever
import android.net.Uri
import android.os.SystemClock
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.atomic.AtomicInteger
import kotlin.math.abs
import kotlin.math.ceil

class RecordingWaveformModule : Module() {
  private val requestNumber = AtomicInteger()
  private val activeRequest = AtomicInteger()
  private val decoding = Dispatchers.IO.limitedParallelism(1)

  override fun definition() = ModuleDefinition {
    Name("LvtianRecordingWaveform")

    Function("begin") {
      requestNumber.incrementAndGet().also(activeRequest::set)
    }

    Function("cancel") { request: Int ->
      activeRequest.compareAndSet(request, 0)
      Unit
    }

    AsyncFunction("read") Coroutine { request: Int, source: String ->
      val context = requireNotNull(appContext.reactContext).applicationContext
      withContext(decoding) {
        val uri = Uri.parse(source)
        require(uri.scheme == "content" || uri.scheme == "file") { "Expected a local recording URI" }
        decode(context, uri) { activeRequest.get() == request }
      }
    }
  }
}

private const val PEAK_COUNT = 120
private const val BUFFER_WAIT_US = 10_000L
private const val STALL_TIMEOUT_MS = 5_000L

private fun readDurationUs(context: Context, uri: Uri, format: MediaFormat): Long {
  if (format.containsKey(MediaFormat.KEY_DURATION)) {
    val duration = format.getLong(MediaFormat.KEY_DURATION)
    if (duration > 0) return duration
  }
  val retriever = MediaMetadataRetriever()
  return try {
    retriever.setDataSource(context, uri)
    val durationMs = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)?.toLongOrNull() ?: 0L
    if (durationMs > 0) durationMs * 1_000L else 0L
  } catch (_: Exception) {
    0L
  } finally {
    runCatching { retriever.release() }
  }
}

private fun decode(context: Context, uri: Uri, isCurrent: () -> Boolean): List<Double>? {
  if (!isCurrent()) return null
  val extractor = MediaExtractor()
  try {
    extractor.setDataSource(context, uri, null)
    val audioTrack = (0 until extractor.trackCount).firstOrNull { index ->
      extractor.getTrackFormat(index).getString(MediaFormat.KEY_MIME)?.startsWith("audio/") == true
    } ?: return null
    val format = extractor.getTrackFormat(audioTrack)
    val duration = readDurationUs(context, uri, format)
    if (duration <= 0) return null
    extractor.selectTrack(audioTrack)

    val codec = MediaCodec.createDecoderByType(requireNotNull(format.getString(MediaFormat.KEY_MIME)))
    try {
      codec.configure(format, null, null, 0)
      codec.start()
      return collectPeaks(extractor, codec, format, duration, isCurrent)
    } finally {
      codec.release()
    }
  } finally {
    extractor.release()
  }
}

private fun collectPeaks(
  extractor: MediaExtractor,
  codec: MediaCodec,
  inputFormat: MediaFormat,
  durationUs: Long,
  isCurrent: () -> Boolean
): List<Double>? {
  val peaks = DoubleArray(PEAK_COUNT)
  val info = MediaCodec.BufferInfo()
  var sampleRate = if (inputFormat.containsKey(MediaFormat.KEY_SAMPLE_RATE)) inputFormat.getInteger(MediaFormat.KEY_SAMPLE_RATE) else 0
  var channels = if (inputFormat.containsKey(MediaFormat.KEY_CHANNEL_COUNT)) inputFormat.getInteger(MediaFormat.KEY_CHANNEL_COUNT) else 0
  var encoding = AudioFormat.ENCODING_PCM_16BIT
  var inputEnded = false
  var firstTimestamp: Long? = null
  var lastProgress = SystemClock.elapsedRealtime()

  while (isCurrent()) {
    if (!inputEnded) {
      val inputIndex = codec.dequeueInputBuffer(0)
      if (inputIndex >= 0) {
        val buffer = requireNotNull(codec.getInputBuffer(inputIndex))
        val count = extractor.readSampleData(buffer, 0)
        if (count < 0) {
          codec.queueInputBuffer(inputIndex, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
          inputEnded = true
        } else {
          codec.queueInputBuffer(inputIndex, 0, count, extractor.sampleTime, 0)
          extractor.advance()
        }
        lastProgress = SystemClock.elapsedRealtime()
      }
    }

    val outputIndex = codec.dequeueOutputBuffer(info, BUFFER_WAIT_US)
    if (outputIndex == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
      val outputFormat = codec.outputFormat
      sampleRate = outputFormat.getInteger(MediaFormat.KEY_SAMPLE_RATE)
      channels = outputFormat.getInteger(MediaFormat.KEY_CHANNEL_COUNT)
      if (outputFormat.containsKey(MediaFormat.KEY_PCM_ENCODING)) {
        encoding = outputFormat.getInteger(MediaFormat.KEY_PCM_ENCODING)
      }
      lastProgress = SystemClock.elapsedRealtime()
    } else if (outputIndex >= 0) {
      try {
        if (info.size > 0 && info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG == 0 && sampleRate > 0 && channels > 0) {
          val pcm = requireNotNull(codec.getOutputBuffer(outputIndex)).order(ByteOrder.nativeOrder())
          pcm.position(info.offset)
          pcm.limit(info.offset + info.size)
          val origin = firstTimestamp ?: info.presentationTimeUs.also { firstTimestamp = it }
          measurePeaks(pcm, encoding, channels, sampleRate, info.presentationTimeUs - origin, durationUs, peaks)
        }
        if (info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0) {
          return if (firstTimestamp != null) peaks.toList() else null
        }
      } finally {
        codec.releaseOutputBuffer(outputIndex, false)
      }
      lastProgress = SystemClock.elapsedRealtime()
    }
    check(SystemClock.elapsedRealtime() - lastProgress < STALL_TIMEOUT_MS) { "Audio decoder stopped responding" }
  }
  return null
}

private fun measurePeaks(
  pcm: ByteBuffer,
  encoding: Int,
  channels: Int,
  sampleRate: Int,
  startUs: Long,
  durationUs: Long,
  peaks: DoubleArray
) {
  val sampleSize = when (encoding) {
    AudioFormat.ENCODING_PCM_16BIT -> 2
    AudioFormat.ENCODING_PCM_FLOAT -> 4
    else -> error("Unsupported PCM encoding")
  }
  val frameCount = pcm.remaining() / (sampleSize * channels)
  var frame = 0
  while (frame < frameCount) {
    val timeUs = (startUs + frame * 1_000_000.0 / sampleRate).coerceAtLeast(0.0)
    val bucket = (timeUs / durationUs * peaks.size).toInt().coerceAtMost(peaks.lastIndex)
    // One output buffer usually lies wholly within a bucket. Only recompute the position at its boundary.
    val endFrame = if (bucket == peaks.lastIndex) frameCount else
      ceil((durationUs.toDouble() * (bucket + 1) / peaks.size - startUs) * sampleRate / 1_000_000)
        .toInt().coerceIn(frame + 1, frameCount)
    val sampleCount = (endFrame - frame) * channels
    val peak = if (sampleSize == 2) {
      var amplitude = 0
      repeat(sampleCount) { amplitude = maxOf(amplitude, abs(pcm.getShort().toInt())) }
      amplitude / 32768.0
    } else {
      var amplitude = 0f
      repeat(sampleCount) { amplitude = maxOf(amplitude, abs(pcm.getFloat())) }
      amplitude.toDouble()
    }
    peaks[bucket] = maxOf(peaks[bucket], peak.coerceIn(0.0, 1.0))
    frame = endFrame
  }
}
