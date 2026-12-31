package com.moh8880.wasla

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.content.Intent
import android.content.res.ColorStateList
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.text.format.Formatter
import android.view.Gravity
import android.view.View
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.activity.result.IntentSenderRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.lifecycle.lifecycleScope
import androidx.work.WorkInfo
import androidx.work.WorkManager
import com.google.android.gms.auth.api.identity.Identity
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

class MainActivity : ComponentActivity() {
    private val teal = Color.parseColor("#0B4F5C")
    private val muted = Color.parseColor("#5B6F75")
    private val names = mapOf("phone" to "الموبايل", "home" to "كمبيوتر البيت", "work" to "كمبيوتر الشغل", "all" to "كل الأجهزة")
    private lateinit var status: TextView
    private lateinit var login: Button
    private lateinit var body: LinearLayout
    private lateinit var getAll: Button
    private lateinit var inbox: LinearLayout
    private lateinit var sent: LinearLayout
    private val running = HashMap<String, Boolean>()

    private val consent = registerForActivityResult(ActivityResultContracts.StartIntentSenderForResult()) { if (it.resultCode == Activity.RESULT_OK) connect() else say("الدخول ما كملش.") }
    private val picker = registerForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { if (it.isNotEmpty()) chooseTarget(it) }
    private val notify = registerForActivityResult(ActivityResultContracts.RequestPermission()) { }

    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        val root = column().apply { layoutDirection = View.LAYOUT_DIRECTION_RTL; setPadding(dp(20), dp(20), dp(20), dp(32)) }
        root.addView(text("وصلة", 26f, teal, true))
        status = text("", 15f, muted); root.addView(status)
        login = button("ادخل بحساب جوجل", true) { connect() }; root.addView(login)
        body = column().apply { visibility = View.GONE }; root.addView(body)
        body.addView(button("ابعت ملفات", true) { picker.launch(arrayOf("*/*")) })
        body.addView(text("وصلّك", 20f, Color.BLACK, true).apply { setPadding(0, dp(24), 0, 0) })
        getAll = button("نزّل الكل", true) { Jobs.download(this, null) }; body.addView(getAll)
        body.addView(text("الملفات بتنزل في: Download/Wasla", 13f, muted))
        inbox = column(); body.addView(inbox)
        body.addView(button("تحديث", false) { refresh() })
        body.addView(text("اللي بعته", 20f, Color.BLACK, true).apply { setPadding(0, dp(24), 0, 0) })
        sent = column(); body.addView(sent)
        setContentView(ScrollView(this).apply { addView(root) })

        watch(Jobs.UP, "بيترفع"); watch(Jobs.DOWN, "بينزل")
        if (Build.VERSION.SDK_INT >= 33) notify.launch(Manifest.permission.POST_NOTIFICATIONS)
        connect(false)
        if (state == null) shared(intent)
    }

    override fun onNewIntent(intent: Intent) { super.onNewIntent(intent); setIntent(intent); shared(intent) }
    override fun onResume() { super.onResume(); if (body.visibility == View.VISIBLE) refresh() }

    private fun connect(ask: Boolean = true) {
        Identity.getAuthorizationClient(this).authorize(Drive.request())
            .addOnSuccessListener { r ->
                if (r.hasResolution()) {
                    val p = r.pendingIntent
                    if (ask && p != null) consent.launch(IntentSenderRequest.Builder(p.intentSender).build()) else say("ادخل بحساب جوجل عشان تبدأ.")
                } else {
                    login.visibility = View.GONE; body.visibility = View.VISIBLE; say("")
                    Jobs.check(this); if (Outbox.all(this).isNotEmpty()) Jobs.upload(this); refresh()
                }
            }
            .addOnFailureListener { say("الدخول فشل: ${it.message}") }
    }

    @Suppress("DEPRECATION")
    private fun shared(i: Intent?) {
        val uris: List<Uri> = when (i?.action) {
            Intent.ACTION_SEND -> listOfNotNull(i.getParcelableExtra<Uri>(Intent.EXTRA_STREAM))
            Intent.ACTION_SEND_MULTIPLE -> i.getParcelableArrayListExtra<Uri>(Intent.EXTRA_STREAM) ?: emptyList()
            else -> return
        }
        i.action = Intent.ACTION_MAIN
        if (uris.isEmpty()) say("المشاركة دي مفيهاش ملفات.") else chooseTarget(uris)
    }

    private fun chooseTarget(uris: List<Uri>) {
        val keys = listOf("home", "work", "all")
        AlertDialog.Builder(this).setTitle("تبعت ${uris.size} ملف لمين؟")
            .setItems(keys.map { names[it] }.toTypedArray()) { _, n -> prepare(uris, keys[n]) }
            .setNegativeButton("إلغاء", null).show()
    }

    private fun prepare(uris: List<Uri>, to: String) {
        say("بجهّز الملفات، خلي وصلة مفتوحة...")
        lifecycleScope.launch {
            var bad = 0
            withContext(Dispatchers.IO) { for (u in uris) try { Outbox.add(this@MainActivity, u, to) } catch (e: Exception) { bad++ } }
            say(if (bad == 0) "الرفع بدأ. ممكن تقفل وصلة." else "$bad ملف ما اتقراش. الباقي بيترفع.")
            if (bad < uris.size) Jobs.upload(this@MainActivity)
        }
    }

    private fun watch(job: String, title: String) {
        WorkManager.getInstance(this).getWorkInfosForUniqueWorkLiveData(job).observe(this) { all ->
            val now = all.firstOrNull { it.state == WorkInfo.State.RUNNING }
            if (now != null) {
                running[job] = true
                now.progress.getString("name")?.let { say("$title: $it (${now.progress.getInt("pct", 0)}%)") }
            } else if (running[job] == true) {
                running[job] = false
                val last = all.lastOrNull()?.state
                say(if (last == WorkInfo.State.SUCCEEDED) "تم." else if (last == WorkInfo.State.FAILED) "النقل وقف. شوف الإشعار وجرّب تاني." else "مستني النت، والنقل هيكمل لوحده.")
                refresh()
            }
            if (job == Jobs.DOWN) getAll.isEnabled = all.none { !it.state.isFinished }
        }
    }

    private fun refresh() {
        lifecycleScope.launch {
            val list = try { withContext(Dispatchers.IO) { Drive(applicationContext).list() } }
                catch (e: NeedLogin) { login.visibility = View.VISIBLE; say(e.message!!); return@launch }
                catch (e: Exception) { say("مش قادر أوصل لجوجل درايف. شوف النت."); return@launch }
            val new = list.filter { it.from != Drive.ME && (it.to == Drive.ME || it.to == "all") && !it.got }
            inbox.removeAllViews(); sent.removeAllViews()
            getAll.text = if (new.isEmpty()) "نزّل الكل" else "نزّل الكل (${new.size})"
            getAll.visibility = if (new.isEmpty()) View.GONE else View.VISIBLE
            if (new.isEmpty()) inbox.addView(text("مفيش ملفات جديدة", 15f, muted))
            new.forEach { f -> inbox.addView(row(f, "من ${names[f.from]}", "نزّل") { Jobs.download(this@MainActivity, f.id) }) }
            list.filter { it.from == Drive.ME }.forEach { f ->
                val got = if (f.gotBy.isEmpty()) "لسه ما نزلش" else "نزل على " + f.gotBy.joinToString(" و") { names[it] ?: it }
                sent.addView(row(f, "إلى ${names[f.to]} · $got", "امسح") { confirmTrash(f) })
            }
        }
    }

    private fun confirmTrash(f: Item) {
        AlertDialog.Builder(this).setMessage("تنقل \"${f.name}\" لسلة مهملات الدرايف؟").setNegativeButton("لأ", null).setPositiveButton("انقله") { _, _ ->
            lifecycleScope.launch {
                try { withContext(Dispatchers.IO) { Drive(applicationContext).trash(f.id) } } catch (e: Exception) { say("ما اتمسحش. جرّب تاني.") }
                refresh()
            }
        }.show()
    }

    private fun row(f: Item, meta: String, action: String, run: () -> Unit) = LinearLayout(this).apply {
        gravity = Gravity.CENTER_VERTICAL; setPadding(0, dp(8), 0, dp(8))
        addView(column().apply {
            addView(text(if (f.dir.isEmpty()) f.name else f.dir + "/" + f.name, 16f, Color.BLACK))
            addView(text(Formatter.formatShortFileSize(context, f.size) + " · " + meta, 13f, muted))
        }, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        addView(button(action, false, run), LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT))
    }

    private fun say(s: String) { status.text = s }
    private fun dp(n: Int) = (n * resources.displayMetrics.density).toInt()
    private fun column() = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
    private fun text(s: String, size: Float, color: Int, bold: Boolean = false) = TextView(this).apply {
        text = s; textSize = size; setTextColor(color); if (bold) setTypeface(typeface, android.graphics.Typeface.BOLD)
    }
    private fun button(s: String, main: Boolean, run: () -> Unit) = Button(this).apply {
        text = s; isAllCaps = false; textSize = if (main) 17f else 14f; setOnClickListener { run() }
        if (main) { setTextColor(Color.WHITE); backgroundTintList = ColorStateList.valueOf(teal) } else setTextColor(teal)
    }
}
