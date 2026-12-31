package com.moh8880.wasla

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.webkit.JavascriptInterface
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.ComponentActivity
import androidx.activity.result.IntentSenderRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.lifecycle.lifecycleScope
import androidx.webkit.WebViewAssetLoader
import androidx.work.WorkInfo
import androidx.work.WorkManager
import com.google.android.gms.auth.api.identity.Identity
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject

/** الشاشة صفحة متخزنة جوه التطبيق، والنقل كله Kotlin في الخلفية. */
class MainActivity : ComponentActivity() {
    private lateinit var web: WebView
    private var ready = false
    private var signed = false
    private var sharedUris: List<Uri> = emptyList()
    private var sharedText = ""
    private var pickTo = "home"
    private val running = HashMap<String, Boolean>()

    private val consent = registerForActivityResult(ActivityResultContracts.StartIntentSenderForResult()) { if (it.resultCode == Activity.RESULT_OK) connect(false) else say("الدخول ما كملش.") }
    private val picker = registerForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { if (it.isNotEmpty()) prepare(it, "", pickTo) }
    private val notify = registerForActivityResult(ActivityResultContracts.RequestPermission()) { }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        val assets = WebViewAssetLoader.Builder().addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this)).build()
        web = WebView(this)
        web.setBackgroundColor(Color.parseColor("#0047BB"))
        web.settings.javaScriptEnabled = true
        web.settings.domStorageEnabled = true
        web.settings.allowFileAccess = false
        web.settings.allowContentAccess = false
        web.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? = assets.shouldInterceptRequest(request.url)
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = true // الصفحة ما بتخرجش بره التطبيق
        }
        web.addJavascriptInterface(Bridge(), "WaslaNative")
        setContentView(web)
        if (state == null) take(intent)
        web.loadUrl("https://appassets.androidplatform.net/assets/index.html")
    }

    override fun onNewIntent(intent: Intent) { super.onNewIntent(intent); setIntent(intent); take(intent); offerShared() }
    override fun onResume() { super.onResume(); if (signed) refresh() }
    override fun onDestroy() { web.destroy(); super.onDestroy() }

    private inner class Bridge {
        private fun ui(run: () -> Unit) = runOnUiThread { run() }
        @JavascriptInterface fun ready() = ui {
            ready = true
            watch(Jobs.UP, "up"); watch(Jobs.DOWN, "down")
            if (Build.VERSION.SDK_INT >= 33) notify.launch(Manifest.permission.POST_NOTIFICATIONS)
            connect(false)
        }
        @JavascriptInterface fun login() = ui { connect(true) }
        @JavascriptInterface fun refresh() = ui { this@MainActivity.refresh() }
        @JavascriptInterface fun download(ids: String) = ui { Jobs.download(this@MainActivity, ids) }
        @JavascriptInterface fun pick(to: String) = ui { pickTo = to; picker.launch(arrayOf("*/*")) }
        @JavascriptInterface fun sendText(text: String, to: String) = ui { prepare(emptyList(), text, to) }
        @JavascriptInterface fun sendShared(to: String) = ui { val u = sharedUris; val t = sharedText; clearShared(); prepare(u, t, to) }
        @JavascriptInterface fun cancelShared() = ui { clearShared() }
        @JavascriptInterface fun trash(id: String) = ui { onDrive("ما اتمسحش. جرّب تاني.") { it.trash(id) } }
        @JavascriptInterface fun copy(id: String, text: String) = ui {
            getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText("وصلة", text))
            say("النص اتنسخ.")
            onDrive("النص اتنسخ، بس ما اتعلمش عليه.") { it.markGot(id) }
        }
    }

    private fun js(name: String, arg: String) { if (ready) web.evaluateJavascript("W.$name($arg)", null) }
    private fun say(s: String) = js("say", JSONObject.quote(s))
    private fun clearShared() { sharedUris = emptyList(); sharedText = "" }

    private fun connect(ask: Boolean) {
        Identity.getAuthorizationClient(this).authorize(Drive.request())
            .addOnSuccessListener { r ->
                if (r.hasResolution()) {
                    val p = r.pendingIntent
                    if (ask && p != null) consent.launch(IntentSenderRequest.Builder(p.intentSender).build())
                } else {
                    signed = true; js("signed", "true")
                    Jobs.check(this)
                    if (Outbox.all(this).isNotEmpty()) Jobs.upload(this)
                    refresh(); offerShared()
                }
            }
            .addOnFailureListener { say("الدخول فشل: ${it.message}") }
    }

    @Suppress("DEPRECATION")
    private fun take(i: Intent?) {
        val uris: List<Uri> = when (i?.action) {
            Intent.ACTION_SEND -> listOfNotNull(i.getParcelableExtra<Uri>(Intent.EXTRA_STREAM))
            Intent.ACTION_SEND_MULTIPLE -> i.getParcelableArrayListExtra<Uri>(Intent.EXTRA_STREAM) ?: emptyList()
            else -> return
        }
        sharedUris = uris
        sharedText = if (uris.isEmpty()) i?.getStringExtra(Intent.EXTRA_TEXT) ?: "" else ""
        i?.action = Intent.ACTION_MAIN
    }

    private fun offerShared() { if (signed && (sharedUris.isNotEmpty() || sharedText.isNotEmpty())) js("share", sharedUris.size.toString()) }

    private fun prepare(uris: List<Uri>, text: String, to: String) {
        if (to !in listOf("home", "work", "all")) return
        say("بجهّز الملفات، خلي وصلة مفتوحة...")
        lifecycleScope.launch {
            var bad = 0
            withContext(Dispatchers.IO) {
                if (text.isNotEmpty()) try { Outbox.addText(this@MainActivity, text, to) } catch (e: Exception) { bad++ }
                for (u in uris) try { Outbox.add(this@MainActivity, u, to) } catch (e: Exception) { bad++ }
            }
            say(if (bad == 0) "الإرسال بدأ. ممكن تقفل وصلة." else "$bad ما اتقراش. الباقي بيتبعت.")
            Jobs.upload(this@MainActivity)
        }
    }

    private fun watch(job: String, fn: String) {
        if (running.containsKey(job)) return
        running[job] = false
        WorkManager.getInstance(this).getWorkInfosForUniqueWorkLiveData(job).observe(this) { all ->
            val now = all.firstOrNull { it.state == WorkInfo.State.RUNNING }
            if (now != null) {
                running[job] = true
                js(fn, JSONObject().put("name", now.progress.getString("name") ?: "").put("pct", now.progress.getInt("pct", 0)).put("id", now.progress.getString("id") ?: "").toString())
            } else if (running[job] == true) {
                running[job] = false
                js(fn, "null")
                say(when {
                    all.any { !it.state.isFinished } -> "النقل واقف مؤقتًا وهيكمل لوحده."
                    all.any { it.state == WorkInfo.State.FAILED } -> "فيه حاجة ما اتنقلتش. شوف الإشعار وجرّب تاني."
                    else -> if (job == Jobs.UP) "اتبعت." else "تم التنزيل."
                })
                refresh()
            }
        }
    }

    private fun onDrive(problem: String, run: (Drive) -> Unit) {
        lifecycleScope.launch {
            try { withContext(Dispatchers.IO) { run(Drive(applicationContext)) } } catch (e: Exception) { say(problem) }
            refresh()
        }
    }

    private fun refresh() {
        lifecycleScope.launch {
            try { js("files", withContext(Dispatchers.IO) { Drive(applicationContext).raw() }.toString()) }
            catch (e: NeedLogin) { signed = false; js("signed", "false"); say(e.message!!) }
            catch (e: Exception) { say("مش قادر أوصل لجوجل درايف. شوف النت.") }
        }
    }
}
