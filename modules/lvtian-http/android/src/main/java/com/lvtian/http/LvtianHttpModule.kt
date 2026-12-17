package com.lvtian.http

import expo.modules.kotlin.AppContext
import expo.modules.kotlin.Promise
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.sharedobjects.SharedObject
import kotlinx.coroutines.CompletableDeferred
import okhttp3.Call
import okhttp3.Callback
import okhttp3.ConnectionPool
import okhttp3.Headers.Companion.toHeaders
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.Response
import okio.BufferedSink
import java.io.IOException
import java.io.InterruptedIOException
import java.net.ConnectException
import java.net.UnknownHostException
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import javax.net.ssl.SSLException

private fun newPool() = ConnectionPool(5, 60, TimeUnit.SECONDS)

// 建连失败时允许 OkHttp 换地址，已经开始发送的写请求禁止自动重放。
private class WriteBody(text: String) : RequestBody() {
  private val bytes = text.toByteArray()
  override fun isOneShot() = true
  override fun contentType() = null
  override fun contentLength() = bytes.size.toLong()
  override fun writeTo(sink: BufferedSink) {
    sink.write(bytes)
  }
}

class LvtianHttpModule : Module() {
  private val pools = AtomicReference(newPool())
  private val client by lazy {
    OkHttpClient.Builder()
      .followRedirects(false)
      .followSslRedirects(false)
      .pingInterval(25, TimeUnit.SECONDS)
      .connectTimeout(10, TimeUnit.SECONDS)
      .build()
  }

  override fun definition() = ModuleDefinition {
    Name("LvtianHttp")

    Class("Exchange", Exchange::class) {
      Constructor { timeoutMs: Int -> Exchange(appContext, pools, timeoutMs.toLong()) }
      AsyncFunction("start") { exchange: Exchange, url: String, method: String,
                               headers: Map<String, String>, body: String?, promise: Promise ->
        exchange.start(client, url, method, headers, body, promise)
      }
      AsyncFunction("text") Coroutine { exchange: Exchange -> exchange.content.await() }
      Function("cancel") { exchange: Exchange, timedOut: Boolean -> exchange.cancel(timedOut) }
    }

    OnDestroy {
      client.dispatcher.cancelAll()
      pools.get().evictAll()
    }
  }
}

// 每次调用捕获自己的连接池，迟到的超时只能淘汰当时使用的那一代。
private class Exchange(
  context: AppContext,
  private val pools: AtomicReference<ConnectionPool>,
  private val timeoutMs: Long
) : SharedObject(context) {
  private val pool = pools.get()
  val content = CompletableDeferred<String>()
  @Volatile private var call: Call? = null
  @Volatile private var cancelled = false

  fun start(client: OkHttpClient, url: String, method: String, headers: Map<String, String>,
            body: String?, promise: Promise) {
    val request = Request.Builder()
      .url(url)
      .headers(headers.toHeaders())
      .method(method, if (method == "POST") WriteBody(body.orEmpty()) else null)
      .build()
    val pending = client.newBuilder()
      .connectionPool(pool)
      .readTimeout(timeoutMs, TimeUnit.MILLISECONDS)
      .writeTimeout(timeoutMs, TimeUnit.MILLISECONDS)
      .build()
      .newCall(request)
    call = pending
    if (cancelled) pending.cancel()
    pending.enqueue(object : Callback {
      override fun onFailure(call: Call, e: IOException) {
        if (!cancelled) retirePool()
        val category = when (e) {
          is UnknownHostException -> "UnknownHost"
          is ConnectException -> "Connection refused"
          is SSLException -> "tls"
          is InterruptedIOException -> "timeout"
          else -> "network"
        }
        promise.reject("ERR_HTTP", category, null)
      }

      override fun onResponse(call: Call, response: Response) {
        response.use {
          val fields = response.headers.names().associateWith { response.header(it) }
          promise.resolve(mapOf("status" to response.code, "headers" to fields))
          try {
            content.complete(response.body?.string().orEmpty())
          } catch (e: IOException) {
            if (!cancelled) retirePool()
            content.completeExceptionally(IOException("Response interrupted"))
          }
        }
      }
    })
  }

  private fun retirePool() {
    // 只切换后续调用。旧池的空闲连接自动回收，在途请求仍可正常读完。
    if (pools.get() === pool) pools.compareAndSet(pool, newPool())
  }

  fun cancel(timedOut: Boolean) {
    if (timedOut) retirePool()
    cancelled = true
    call?.cancel()
  }
}
