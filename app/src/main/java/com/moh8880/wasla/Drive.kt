package com.moh8880.wasla

import android.content.Context
import com.google.android.gms.auth.GoogleAuthUtil
import com.google.android.gms.auth.api.identity.AuthorizationRequest
import com.google.android.gms.auth.api.identity.Identity
import com.google.android.gms.common.api.Scope
import com.google.android.gms.tasks.Tasks
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.RandomAccessFile
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder

class NeedLogin : Exception("افتح وصلة وادخل بحساب جوجل")
class Fatal(message: String) : Exception(message)

data class Item(val id: String, val name: String, val size: Long, val dir: String, val from: String, val to: String, val got: Boolean, val kind: String)

/** كل النداءات هنا بتشتغل على thread خلفي. */
class Drive(private val ctx: Context) {
    companion object {
        const val API = "https://www.googleapis.com/drive/v3/files"
        const val UP = "https://www.googleapis.com/upload/drive/v3/files"
        const val ME = "phone"
        const val CHUNK = 8 * 1024 * 1024
        fun request(): AuthorizationRequest = AuthorizationRequest.builder()
            .setRequestedScopes(listOf(Scope("https://www.googleapis.com/auth/drive.file"))).build()
    }

    private fun token(): String {
        val r = Tasks.await(Identity.getAuthorizationClient(ctx).authorize(request()))
        if (r.hasResolution()) throw NeedLogin()
        return r.accessToken ?: throw NeedLogin()
    }

    private fun open(url: String, method: String, auth: String?, headers: Map<String, String>): HttpURLConnection {
        val c = URL(url).openConnection() as HttpURLConnection
        // HttpURLConnection ما بيدعمش PATCH، ودرايف بيقبل الـ override
        c.requestMethod = if (method == "PATCH") "POST" else method
        if (method == "PATCH") c.setRequestProperty("X-HTTP-Method-Override", "PATCH")
        c.connectTimeout = 30000; c.readTimeout = 120000; c.instanceFollowRedirects = false
        c.setRequestProperty("Accept-Encoding", "identity")
        if (auth != null) c.setRequestProperty("Authorization", "Bearer $auth")
        headers.forEach { (k, v) -> c.setRequestProperty(k, v) }
        return c
    }

    private fun call(url: String, method: String = "GET", body: String? = null, headers: Map<String, String> = emptyMap()): HttpURLConnection {
        for (attempt in 0..1) {
            val t = token()
            val c = open(url, method, t, headers)
            if (body != null) {
                c.doOutput = true
                c.setRequestProperty("Content-Type", "application/json; charset=UTF-8")
                c.outputStream.use { it.write(body.toByteArray()) }
            }
            val code = c.responseCode
            if (code in 200..299) return c
            if (code == 401 && attempt == 0) { c.disconnect(); GoogleAuthUtil.clearToken(ctx, t); continue }
            fail(c, code)
        }
        throw NeedLogin()
    }

    private fun fail(c: HttpURLConnection, code: Int): Nothing {
        val text = try { c.errorStream?.bufferedReader()?.use { it.readText() } ?: "" } catch (e: IOException) { "" }
        if (text.contains("storageQuotaExceeded")) throw Fatal("مساحة جوجل درايف خلصت")
        if (code >= 500 || code == 429 || text.contains("rateLimitExceeded", true)) throw IOException("HTTP $code")
        if (code == 401) throw NeedLogin()
        throw Fatal("جوجل درايف رفض الطلب ($code)")
    }

    private fun HttpURLConnection.json() = JSONObject(inputStream.bufferedReader().use { it.readText() })
    private fun enc(s: String) = URLEncoder.encode(s, "UTF-8")

    /** نفس شكل بيانات درايف، عشان الشاشة تعرضها زي ما هي. */
    fun raw(): JSONArray {
        val out = JSONArray()
        var page = ""
        do {
            val q = enc("trashed=false and appProperties has {key='wasla' and value='1'}")
            val r = call("$API?q=$q&pageSize=200&orderBy=${enc("createdTime desc")}&fields=${enc("nextPageToken,files(id,name,size,createdTime,description,appProperties)")}" +
                if (page.isEmpty()) "" else "&pageToken=${enc(page)}").json()
            val a = r.getJSONArray("files")
            for (i in 0 until a.length()) {
                out.put(a.getJSONObject(i))
            }
            page = r.optString("nextPageToken")
        } while (page.isNotEmpty())
        return out
    }

    fun list(): List<Item> {
        val a = raw()
        return (0 until a.length()).map { i ->
                val f = a.getJSONObject(i)
                val p = f.getJSONObject("appProperties")
                Item(f.getString("id"), f.getString("name"), f.optString("size", "0").toLongOrNull() ?: 0L, f.optString("description"),
                    p.optString("from"), p.optString("to"), p.optString("got_$ME") == "1", p.optString("kind"))
        }
    }

    fun incoming() = list().filter { it.from != ME && (it.to == ME || it.to == "all") && !it.got }

    private fun folder(): String {
        val q = enc("trashed=false and appProperties has {key='waslaFolder' and value='1'}")
        val a = call("$API?q=$q&fields=${enc("files(id)")}").json().getJSONArray("files")
        if (a.length() > 0) return a.getJSONObject(0).getString("id")
        val b = JSONObject().put("name", "وصلة").put("mimeType", "application/vnd.google-apps.folder").put("appProperties", JSONObject().put("waslaFolder", "1"))
        return call("$API?fields=id", "POST", b.toString()).json().getString("id")
    }

    fun startUpload(name: String, type: String, size: Long, to: String, desc: String, kind: String): String {
        val b = JSONObject().put("name", name).put("parents", JSONArray().put(folder())).put("description", desc)
            .put("appProperties", JSONObject().put("wasla", "1").put("from", ME).put("to", to).apply { if (kind.isNotEmpty()) put("kind", kind) })
        val c = call("$UP?uploadType=resumable&fields=id", "POST", b.toString(), mapOf("X-Upload-Content-Type" to type, "X-Upload-Content-Length" to size.toString()))
        return c.getHeaderField("Location") ?: throw IOException("no session")
    }

    /** بيرجع true لما الملف يكمل، و false لو جلسة الرفع انتهت ولازم تبدأ من جديد. */
    fun resumeUpload(session: String, file: File, progress: (Int) -> Unit): Boolean {
        val size = file.length()
        var pos = 0L
        var query = true
        RandomAccessFile(file, "r").use { raf ->
            val buf = ByteArray(CHUNK)
            while (true) {
                val c = open(session, "PUT", null, emptyMap())
                c.doOutput = true
                if (query) {
                    c.setRequestProperty("Content-Range", "bytes */$size"); c.setFixedLengthStreamingMode(0); c.outputStream.close()
                } else {
                    val n = minOf(CHUNK.toLong(), size - pos).toInt()
                    raf.seek(pos); raf.readFully(buf, 0, n)
                    c.setRequestProperty("Content-Range", "bytes $pos-${pos + n - 1}/$size"); c.setFixedLengthStreamingMode(n)
                    c.outputStream.use { it.write(buf, 0, n) }
                }
                val code = c.responseCode
                query = false
                when {
                    code in 200..299 -> { c.disconnect(); return true }
                    code == 308 -> {
                        pos = c.getHeaderField("Range")?.substringAfterLast('-')?.toLongOrNull()?.plus(1) ?: 0L
                        c.disconnect()
                        if (size > 0) progress((pos * 100 / size).toInt())
                    }
                    code == 404 || code == 410 -> { c.disconnect(); return false }
                    else -> fail(c, code)
                }
            }
        }
    }

    fun download(item: Item, part: File, progress: (Int) -> Unit) {
        if (part.length() > item.size) part.delete()
        val pos = if (part.exists()) part.length() else 0L
        if (item.size == 0L) { part.writeBytes(ByteArray(0)); return }
        if (pos < item.size) {
            val c = call("$API/${item.id}?alt=media", headers = if (pos > 0) mapOf("Range" to "bytes=$pos-") else emptyMap())
            val append = c.responseCode == 206
            var done = if (append) pos else 0L
            var last = -1
            c.inputStream.use { input -> FileOutputStream(part, append).use { out ->
                val buf = ByteArray(256 * 1024)
                while (true) {
                    val n = input.read(buf); if (n < 0) break
                    out.write(buf, 0, n); done += n
                    val p = (done * 100 / item.size).toInt(); if (p != last) { last = p; progress(p) }
                }
            } }
        }
        if (part.length() != item.size) throw IOException("incomplete")
    }

    fun markGot(id: String) { call("$API/$id?fields=id", "PATCH", JSONObject().put("appProperties", JSONObject().put("got_$ME", "1")).toString()).disconnect() }
    fun trash(id: String) { call("$API/$id?fields=id", "PATCH", JSONObject().put("trashed", true).toString()).disconnect() }
}
