package com.siow.mobile.data

import android.content.ContentValues
import android.content.Context
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import com.siow.mobile.util.Files
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.Call
import java.io.File
import java.io.IOException
import java.util.concurrent.ConcurrentHashMap

/**
 * Reliable attachment downloader. Streams the authenticated file URL to the
 * public Downloads collection (MediaStore on API 29+, public Downloads/Siow on
 * older versions) with an atomic `.part` step, sanitized filename and
 * Content-Length/size verification. Never follows redirects (the shared
 * OkHttp client has redirects disabled) and never downgrades to plaintext.
 */
class DownloadManager(
    private val context: Context,
    private val scope: CoroutineScope,
    private val apiProvider: () -> ApiClient?,
) {
    data class DownloadState(
        val id: String,
        val loaded: Long = 0,
        val total: Long = 0,
        val running: Boolean = true,
        val error: String? = null,
        val savedName: String? = null,
    )

    private val _states = MutableStateFlow<Map<String, DownloadState>>(emptyMap())
    val states: StateFlow<Map<String, DownloadState>> = _states.asStateFlow()
    private val calls = ConcurrentHashMap<String, Call>()

    fun state(id: String): DownloadState? = _states.value[id]

    fun download(att: Attachment, onDone: (Boolean, String?) -> Unit = { _, _ -> }) {
        val id = att.id
        if (_states.value[id]?.running == true) return
        val api = apiProvider()
        if (api == null) {
            onDone(false, "@err_not_connected")
            return
        }
        _states.update { it + (id to DownloadState(id = id, total = att.size)) }
        scope.launch {
            val result = withContext(Dispatchers.IO) { runDownload(api, att) }
            _states.update { m ->
                val cur = m[id] ?: DownloadState(id)
                m + (id to cur.copy(running = false, error = result.second, savedName = result.first))
            }
            onDone(result.first != null, result.second)
        }
    }

    fun cancel(id: String) {
        calls.remove(id)?.cancel()
    }

    private fun runDownload(api: ApiClient, att: Attachment): Pair<String?, String?> {
        val name = Files.sanitizeFilename(att.filename)
        val client = ApiClient.downloadHttp
        val url = api.fileUrl(att.url)
        val request = okhttp3.Request.Builder()
            .url(url)
            .header("User-Agent", ApiClient.USER_AGENT)
            .build()
        val call = client.newCall(request)
        calls[att.id] = call
        var mediaUri: Uri? = null
        var legacyPart: File? = null
        try {
            val res = call.execute()
            res.use { r ->
                if (!r.isSuccessful) {
                    return null to "HTTP ${r.code}"
                }
                val body = r.body ?: return null to "empty response"
                val headerLen = r.header("Content-Length")?.toLongOrNull()
                val expected = if (headerLen != null && headerLen > 0) headerLen else att.size.takeIf { it > 0 }
                val total = expected ?: 0L
                _states.update { m ->
                    val cur = m[att.id] ?: DownloadState(att.id)
                    m + (att.id to cur.copy(total = total))
                }
                var copied = 0L
                val buf = ByteArray(64 * 1024)
                val input = body.byteStream()
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    val resolver = context.contentResolver
                    val values = ContentValues().apply {
                        put(MediaStore.Downloads.DISPLAY_NAME, name)
                        put(MediaStore.Downloads.MIME_TYPE, att.mime.ifEmpty { "application/octet-stream" })
                        put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/Siow")
                        put(MediaStore.Downloads.IS_PENDING, 1)
                    }
                    val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                        ?: return null to "cannot create download"
                    mediaUri = uri
                    resolver.openOutputStream(uri)?.use { out ->
                        while (true) {
                            val n = input.read(buf)
                            if (n < 0) break
                            out.write(buf, 0, n)
                            copied += n
                            report(att.id, copied, total)
                        }
                        out.flush()
                    } ?: return null to "cannot open download"
                    if (expected != null && expected > 0 && copied != expected) {
                        throw IOException("incomplete download ($copied/$expected)")
                    }
                    val done = ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0) }
                    resolver.update(uri, done, null, null)
                    mediaUri = null
                    return name to null
                } else {
                    @Suppress("DEPRECATION")
                    val dir = File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), "Siow")
                    if (!dir.exists() && !dir.mkdirs()) return null to "cannot create download folder"
                    val target = uniqueFile(dir, name)
                    val part = File(dir, target.name + ".part")
                    legacyPart = part
                    part.outputStream().use { out ->
                        while (true) {
                            val n = input.read(buf)
                            if (n < 0) break
                            out.write(buf, 0, n)
                            copied += n
                            report(att.id, copied, total)
                        }
                        out.flush()
                    }
                    if (expected != null && expected > 0 && copied != expected) {
                        throw IOException("incomplete download ($copied/$expected)")
                    }
                    if (!part.renameTo(target)) throw IOException("cannot finalize download")
                    legacyPart = null
                    return target.name to null
                }
            }
        } catch (e: IOException) {
            val cancelled = call.isCanceled()
            return null to if (cancelled) "@err_cancelled" else (e.message ?: "@err_network")
        } catch (e: Throwable) {
            return null to (e.message ?: "@err_network")
        } finally {
            calls.remove(att.id)
            mediaUri?.let { runCatching { context.contentResolver.delete(it, null, null) } }
            legacyPart?.let { runCatching { it.delete() } }
        }
    }

    private fun report(id: String, loaded: Long, total: Long) {
        _states.update { m ->
            val cur = m[id] ?: return@update m
            // Throttle UI updates to roughly every 1% or 100 KB.
            if (total > 0) {
                val prevPct = if (cur.total > 0) (cur.loaded * 100 / cur.total) else -1
                val pct = loaded * 100 / total
                if (pct == prevPct && loaded - cur.loaded < 100 * 1024) return@update m
            }
            m + (id to cur.copy(loaded = loaded, total = if (total > 0) total else cur.total))
        }
    }

    private fun uniqueFile(dir: File, name: String): File {
        var f = File(dir, name)
        if (!f.exists()) return f
        val base = name.substringBeforeLast('.', name)
        val ext = name.substringAfterLast('.', "")
        var i = 1
        while (f.exists() && i < 1000) {
            val candidate = if (ext.isEmpty()) "$base ($i)" else "$base ($i).$ext"
            f = File(dir, candidate)
            i++
        }
        return f
    }

    fun clearFinished() {
        _states.update { m -> m.filterValues { it.running } }
    }
}
