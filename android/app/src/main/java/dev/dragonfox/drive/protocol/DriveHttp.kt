package dev.dragonfox.drive.protocol

import android.os.Build
import dev.dragonfox.drive.BuildConfig
import org.json.JSONObject
import java.io.IOException
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okio.BufferedSink
import java.net.URI
import java.util.concurrent.TimeUnit
import java.util.Locale

class StatusException(val status: Int, message: String) : IOException(message)

internal fun androidUserAgent(androidRelease: String?): String {
    val release = androidRelease?.takeIf { it.length <= 64 && it.matches(Regex("[A-Za-z0-9][A-Za-z0-9._-]*")) }
    val platform = if (release == null) "Android" else "Android $release"
    return "DragonFoxDrive/${BuildConfig.VERSION_NAME} ($platform)"
}

internal class DriveHttp(address: String) {
    private val userAgent = androidUserAgent(Build.VERSION.RELEASE)
    val base: String

    init {
        val uri = URI(address.trim()).normalize()
        val scheme = uri.scheme?.lowercase(Locale.ROOT)
        val host = uri.host?.lowercase(Locale.ROOT)
        require(!host.isNullOrEmpty() && uri.rawUserInfo == null && uri.rawQuery == null && uri.rawFragment == null) {
            "请输入完整的服务器地址"
        }
        require(scheme == "https" || (scheme == "http" && host in setOf("localhost", "127.0.0.1", "[::1]"))) {
            "服务器需要使用 HTTPS（本机回环地址可使用 HTTP）"
        }
        base = uri.toASCIIString().trimEnd('/')
    }

    private val client = OkHttpClient.Builder()
        .followRedirects(false).followSslRedirects(false).retryOnConnectionFailure(false)
        .connectTimeout(15, TimeUnit.SECONDS).readTimeout(60, TimeUnit.SECONDS).writeTimeout(60, TimeUnit.SECONDS)
        .build()

    fun request(
        method: String, path: String, token: String? = null, body: ByteArray? = null,
        binary: Boolean = false, expectedBytes: Int? = null, checkRead: (() -> Unit)? = null,
        relayHeaders: Map<String, String> = emptyMap(), expectedStatus: Int? = null, onSent: ((Int) -> Unit)? = null
    ): ByteArray {
        val request = Request.Builder().url(base + path).header("User-Agent", userAgent)
        if (token != null) request.header("Authorization", "Bearer $token")
        if (relayHeaders.isNotEmpty()) {
            require(path.startsWith("/api/external-libraries/") && path.endsWith("/object"))
            for ((name, value) in relayHeaders) {
                require(name in setOf("X-DF-Target", "X-DF-Authorization", "x-amz-content-sha256", "x-amz-date"))
                request.header(name, value)
            }
        }
        val data = body ?: if (method in setOf("POST", "PUT", "PATCH")) ByteArray(0) else null
        val payload = data?.let { bytes ->
            object : RequestBody() {
                override fun contentType() = (if (binary) "application/octet-stream" else "application/json").toMediaType()
                override fun contentLength() = bytes.size.toLong()
                override fun writeTo(sink: BufferedSink) {
                    var offset = 0
                    while (offset < bytes.size) {
                        val count = minOf(64 * 1024, bytes.size - offset)
                        sink.write(bytes, offset, count)
                        offset += count
                        onSent?.invoke(offset)
                    }
                }
            }
        }
        val call = client.newCall(request.method(method, payload).build())
        if (path == probePath) call.timeout().timeout(probeTimeout(method), TimeUnit.SECONDS)
        call.execute().use { response ->
            if (!response.isSuccessful) {
                val json = runCatching { JSONObject(response.peekBody(4096).string()) }.getOrNull()
                // External errors must never trigger Drive session renewal or catalog conflict handling.
                if (relayHeaders.isNotEmpty() && response.code != 401) {
                    val code = json?.optString("storage_error").orEmpty()
                    if (code.isNotEmpty()) throw ExternalStorageException(method, if (code in relayStorageCodes) code else "relay")
                }
                val detail = if (relayHeaders.isEmpty()) json?.optString("error") else null
                throw StatusException(response.code, "HTTP " + response.code + if (detail.isNullOrBlank()) "" else " · " + detail)
            }
            if (expectedStatus != null && response.code != expectedStatus) throw IOException("Unexpected HTTP status ${response.code}")
            fun invalidLength(message: String): Nothing {
                if (relayHeaders.isNotEmpty()) throw ExternalStorageException(method, "invalid_data")
                throw IOException(message)
            }
            val responseBody = response.body ?: if (expectedBytes != null && expectedBytes > 0) {
                invalidLength("Missing encrypted chunk")
            } else return ByteArray(0)
            if (expectedBytes == null) return responseBody.bytes()
            val declared = responseBody.contentLength()
            if (declared >= 0 && declared != expectedBytes.toLong()) invalidLength("Invalid encrypted chunk length")
            val output = ByteArray(expectedBytes)
            val stream = responseBody.byteStream()
            var offset = 0
            while (offset < output.size) {
                checkRead?.invoke()
                val count = stream.read(output, offset, minOf(16 * 1024, output.size - offset))
                if (count < 0) invalidLength("Truncated encrypted chunk")
                offset += count
            }
            if (stream.read() != -1) invalidLength("Oversized encrypted chunk")
            return output
        }
    }

    fun post(path: String, payload: JSONObject): JSONObject =
        JSONObject(request("POST", path, body = payload.toString().toByteArray()).decodeToString())
}
