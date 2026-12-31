package com.moh8880.wasla

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.net.Uri
import android.os.Environment
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.webkit.MimeTypeMap
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.ForegroundInfo
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import androidx.work.workDataOf
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.util.UUID
import java.util.concurrent.TimeUnit

/** الملفات المستنية ترفع: نسخة من كل ملف جنبها json فيه بياناته، عشان الرفع يكمل حتى لو التطبيق اتقفل. */
object Outbox {
    fun dir(ctx: Context) = File(ctx.filesDir, "outbox").apply { mkdirs() }
    fun all(ctx: Context): List<File> = dir(ctx).listFiles { f -> f.name.endsWith(".json") }?.sortedBy { it.lastModified() } ?: emptyList()
    fun data(meta: File) = File(meta.path.removeSuffix(".json") + ".bin")
    fun read(meta: File) = JSONObject(meta.readText())
    fun save(meta: File, o: JSONObject) {
        val tmp = File(meta.path + ".tmp"); tmp.writeText(o.toString())
        if (!tmp.renameTo(meta)) throw IOException("save")
    }
    fun remove(meta: File) { data(meta).delete(); meta.delete() }

    fun addText(ctx: Context, text: String, to: String) {
        // النص القصير بيظهر جاهز للنسخ، والطويل بيتبعت كملف
        val short = text.length <= 4000
        val id = UUID.randomUUID().toString()
        File(dir(ctx), "$id.bin").writeText(text)
        save(File(dir(ctx), "$id.json"), JSONObject().put("name", "نص.txt").put("type", "text/plain").put("to", to)
            .put("desc", if (short) text else "").put("kind", if (short) "text" else ""))
    }

    fun add(ctx: Context, uri: Uri, to: String) {
        // تطبيق تاني ممكن يبعت مسار لملفات وصلة الداخلية، فبنقبل content بس ومش من عندنا
        if (uri.scheme != "content" || uri.authority?.startsWith(ctx.packageName) == true) throw IOException("uri")
        var name = "file"
        ctx.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { if (it.moveToFirst()) it.getString(0)?.let { n -> name = n } }
        val type = ctx.contentResolver.getType(uri) ?: "application/octet-stream"
        val id = UUID.randomUUID().toString()
        val bin = File(dir(ctx), "$id.bin")
        try {
            (ctx.contentResolver.openInputStream(uri) ?: throw IOException("open")).use { i -> bin.outputStream().use { o -> i.copyTo(o, 256 * 1024) } }
            save(File(dir(ctx), "$id.json"), JSONObject().put("name", name).put("type", type).put("to", to))
        } catch (e: Exception) { bin.delete(); throw e }
    }
}

object Jobs {
    const val UP = "upload"; const val DOWN = "download"; const val CHECK = "check"
    private val net = Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()
    fun upload(c: Context) = WorkManager.getInstance(c).enqueueUniqueWork(UP, ExistingWorkPolicy.APPEND_OR_REPLACE, OneTimeWorkRequestBuilder<UploadWorker>().setConstraints(net).build())
    fun download(c: Context, ids: String) = WorkManager.getInstance(c).enqueueUniqueWork(DOWN, ExistingWorkPolicy.APPEND_OR_REPLACE,
        OneTimeWorkRequestBuilder<DownloadWorker>().setConstraints(net).setInputData(workDataOf("ids" to ids)).build())
    fun check(c: Context) = WorkManager.getInstance(c).enqueueUniquePeriodicWork(CHECK, ExistingPeriodicWorkPolicy.KEEP,
        PeriodicWorkRequestBuilder<CheckWorker>(15, TimeUnit.MINUTES).setConstraints(net).build())
}

object Notes {
    fun show(ctx: Context, id: Int, n: Notification) {
        if (android.os.Build.VERSION.SDK_INT < 33 || ctx.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED)
            ctx.getSystemService(NotificationManager::class.java).notify(id, n)
    }
    fun build(ctx: Context, title: String, text: String, pct: Int? = null): Notification {
        val channel = if (pct == null) "news" else "progress"
        ctx.getSystemService(NotificationManager::class.java).createNotificationChannel(
            NotificationChannel(channel, if (pct == null) "ملفات جديدة" else "النقل الشغال", if (pct == null) NotificationManager.IMPORTANCE_DEFAULT else NotificationManager.IMPORTANCE_LOW))
        val open = PendingIntent.getActivity(ctx, 0, Intent(ctx, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
        return Notification.Builder(ctx, channel).setSmallIcon(R.drawable.arrows).setContentTitle(title).setContentText(text)
            .setContentIntent(open).setAutoCancel(pct == null).setOngoing(pct != null).setOnlyAlertOnce(true)
            .apply { if (pct != null) setProgress(100, pct, false) }.build()
    }
}

abstract class Transfer(ctx: Context, p: WorkerParameters, private val noteId: Int) : CoroutineWorker(ctx, p) {
    protected val ctx: Context = ctx.applicationContext
    private fun info(title: String, text: String, pct: Int) = ForegroundInfo(noteId, Notes.build(ctx, title, text, pct), ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
    protected suspend fun foreground(title: String) {
        // من الخلفية أندرويد ممكن يرفض، والنقل يكمل عادي من غير إشعار ثابت
        try { setForeground(info(title, "", 0)) } catch (e: CancellationException) { throw e } catch (e: Exception) { }
    }
    protected fun report(title: String, name: String, pct: Int, id: String = "") {
        if (isStopped) throw IOException("stopped")
        setProgressAsync(workDataOf("name" to name, "pct" to pct, "id" to id))
        Notes.show(ctx, noteId, Notes.build(ctx, title, name, pct))
    }
    protected fun problem(text: String) = Notes.show(ctx, noteId + 10, Notes.build(ctx, "وصلة", text))
}

class UploadWorker(c: Context, p: WorkerParameters) : Transfer(c, p, 1) {
    override suspend fun doWork(): Result = withContext(Dispatchers.IO) {
        if (Outbox.all(ctx).isEmpty()) return@withContext Result.success()
        foreground("بيترفع")
        val drive = Drive(ctx)
        var retry = false
        for (meta in Outbox.all(ctx)) {
            try {
                val o = Outbox.read(meta); val bin = Outbox.data(meta); val name = o.getString("name")
                report("بيترفع", name, 0)
                var done = false
                for (i in 0..1) {
                    if (!o.has("session")) { o.put("session", drive.startUpload(name, o.getString("type"), bin.length(), o.getString("to"), o.optString("desc"), o.optString("kind"))); Outbox.save(meta, o) }
                    if (drive.resumeUpload(o.getString("session"), bin) { report("بيترفع", name, it) }) { done = true; break }
                    o.remove("session"); Outbox.save(meta, o)
                }
                if (done) Outbox.remove(meta) else retry = true
            } catch (e: CancellationException) { throw e
            } catch (e: NeedLogin) { problem(e.message!!); return@withContext Result.failure()
            } catch (e: Fatal) { problem(e.message!!); return@withContext Result.failure()
            } catch (e: Exception) { retry = true; break }
        }
        if (retry) Result.retry() else Result.success()
    }
}

class DownloadWorker(c: Context, p: WorkerParameters) : Transfer(c, p, 2) {
    override suspend fun doWork(): Result = withContext(Dispatchers.IO) {
        foreground("بينزل")
        val drive = Drive(ctx); val only = (inputData.getString("ids") ?: "").split(",").filter { it.isNotEmpty() }.toSet()
        val tmp = File(ctx.filesDir, "inbox").apply { mkdirs() }
        var bad = 0
        try {
            for (f in drive.list().filter { it.from != Drive.ME && (it.to == Drive.ME || it.to == "all") && it.kind != "text" && if (only.isEmpty()) !it.got else it.id in only }) try {
                val part = File(tmp, f.id.filter { it.isLetterOrDigit() || it == '-' || it == '_' })
                report("بينزل", f.name, 0, f.id)
                drive.download(f, part) { report("بينزل", f.name, it, f.id) }
                publish(f, part); part.delete()
                drive.markGot(f.id)
            } catch (e: Fatal) { bad++ }
            if (bad == 0) Result.success() else { problem("$bad ملف ما نزلش. افتح وصلة وجرّب تاني."); Result.failure() }
        } catch (e: CancellationException) { throw e
        } catch (e: NeedLogin) { problem(e.message!!); Result.failure()
        } catch (e: Fatal) { problem(e.message!!); Result.failure()
        } catch (e: Exception) { if (runAttemptCount < 8) Result.retry() else { problem("التنزيل وقف. افتح وصلة وجرّب تاني."); Result.failure() } }
    }

    private fun clean(s: String) = s.replace(Regex("[<>:\"/\\\\|?*\\x00-\\x1f]"), "_").trim().ifEmpty { "_" }

    private fun publish(f: Item, part: File) {
        val sub = f.dir.split('/', '\\').filter { it.isNotBlank() && it != "." && it != ".." }.joinToString("") { "/" + clean(it) }
        val type = MimeTypeMap.getSingleton().getMimeTypeFromExtension(f.name.substringAfterLast('.', "").lowercase()) ?: "application/octet-stream"
        val v = ContentValues().apply {
            put(MediaStore.Downloads.DISPLAY_NAME, clean(f.name)); put(MediaStore.Downloads.MIME_TYPE, type)
            put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/Wasla" + sub); put(MediaStore.Downloads.IS_PENDING, 1)
        }
        val r = ctx.contentResolver
        val uri = r.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, v) ?: throw IOException("insert")
        try {
            (r.openOutputStream(uri) ?: throw IOException("open")).use { o -> part.inputStream().use { it.copyTo(o, 256 * 1024) } }
            r.update(uri, ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0) }, null, null)
        } catch (e: Exception) { r.delete(uri, null, null); throw e }
    }
}

class CheckWorker(c: Context, p: WorkerParameters) : CoroutineWorker(c, p) {
    override suspend fun doWork(): Result = withContext(Dispatchers.IO) {
        try {
            val prefs = applicationContext.getSharedPreferences("wasla", Context.MODE_PRIVATE)
            val now = Drive(applicationContext).incoming()
            val seen = prefs.getStringSet("seen", emptySet())!!
            val fresh = now.count { it.id !in seen }
            if (fresh > 0) Notes.show(applicationContext, 3, Notes.build(applicationContext, "ملفات جديدة: $fresh", "افتح وصلة ودوس نزّل الكل"))
            prefs.edit().putStringSet("seen", now.map { it.id }.toSet()).apply()
        } catch (e: CancellationException) { throw e } catch (e: Exception) { }
        Result.success()
    }
}
