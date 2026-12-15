package expo.modules.relaywatch

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import java.util.concurrent.TimeUnit

/**
 * Keeps an eye on chats that are working while Relay is in the background,
 * the way a tracker app keeps running: Android allows it because of the
 * ongoing "working" notification. It asks Relay on the PC (over Tailscale,
 * with the app's token) which chats are running, and shows a notification
 * when one finishes, fails, is stopped or needs approval: the task's name
 * and status, with a line or two on what happened (which Relay writes just
 * after the task ends, so the watcher waits a few seconds for it). Only the
 * name and status are shown on the lock screen. An approval
 * notification also shows what the agent wants to do once the phone is
 * unlocked, with Allow and Deny buttons that answer it right there. It stops
 * itself once nothing is running.
 */
class WatchService : Service() {
  companion object {
    const val EXTRA_URL = "url"
    const val EXTRA_TOKEN = "token"
    const val EXTRA_SCHEME = "scheme"
    const val EXTRA_SESSION = "session"
    /** Keep watching while nothing runs, for tasks started anywhere (the PC, a schedule). */
    const val EXTRA_ALWAYS = "always"
    const val KEY_ALWAYS = "watch_always"
    const val ACTION_DECIDE = "expo.modules.relaywatch.DECIDE"
    const val EXTRA_CALL = "call"
    const val EXTRA_DECISION = "decision"
    private const val CHANNEL_WORKING = "relay_working"
    /** While a task runs: shows in the status bar, without a sound. */
    const val CHANNEL_RUNNING = "relay_running"
    const val KEY_START_ERROR = "watch_start_error"
    private const val ONGOING_ID = 7301
    private const val POLL_MS = 4000L
    /** How often an always-on watcher checks while nothing runs, or can't reach the PC. */
    private const val IDLE_MS = 20L * 1000
    private const val AWAY_MS = 60L * 1000
    /** How long a finished chat waits for its summary before notifying without one. */
    private const val SUMMARY_WAIT_MS = 30L * 1000
    /** Give up after this long without reaching the PC. */
    private const val UNREACHABLE_MS = 30L * 60 * 1000

    @Volatile
    var viewing: String? = null

    /** For Settings' notification check: whether the watcher runs and when it last reached the PC. */
    @Volatile
    var active = false
    @Volatile
    var lastCheckAt = 0L
    @Volatile
    var lastReachedAt = 0L

    /** Remembers why the watcher couldn't start (null clears it), for Settings to show. */
    fun recordStartError(ctx: android.content.Context, e: Throwable?) {
      val msg = e?.let { "${it.javaClass.simpleName}: ${it.message ?: ""}".trim().trimEnd(':') }
      Notifier.prefs(ctx).edit().putString(KEY_START_ERROR, msg).apply()
    }
  }

  /** [updated] is the PC's last change to the chat, as Relay writes times. */
  /** [kind] is "leader" or "worker" for a task leader's chats, else empty. */
  private data class Chat(val status: String, val title: String, val project: String, val updated: String = "", val kind: String = "")

  /** A finished chat whose notification waits for its summary. */
  private data class Waiting(val status: String, val until: Long)

  private val http = OkHttpClient.Builder()
    .connectTimeout(15, TimeUnit.SECONDS)
    .readTimeout(20, TimeUnit.SECONDS)
    .pingInterval(30, TimeUnit.SECONDS)
    .build()
  private val lock = Any()
  private var thread: HandlerThread? = null
  private var handler: Handler? = null
  private var baseUrl = ""
  private var token = ""
  private var scheme = "relay"
  private val chats = HashMap<String, Chat>()
  private val sockets = HashMap<String, WebSocket>()
  private val approvals = HashSet<String>()
  private val waiting = HashMap<String, Waiting>()
  /** Each task leader's steps (by step number, latest round), for its steps notification. */
  private val steps = HashMap<String, java.util.TreeMap<Int, Notifier.Step>>()
  /** Approval notifications still showing: tool call id -> notification id. */
  private val asking = HashMap<String, Int>()
  private var idlePolls = 0
  private var always = false
  private var lastReached = System.currentTimeMillis()
  /** When the current run of working chats began (0 while none works), for the timer. */
  private var workingSince = 0L

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onCreate() {
    super.onCreate()
    channels()
    val t = HandlerThread("relay-watch").also { it.start() }
    thread = t
    handler = Handler(t.looper)
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val type = if (Build.VERSION.SDK_INT >= 34) ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING else 0
    try {
      ServiceCompat.startForeground(this, ONGOING_ID, ongoing("Watching your chats"), type)
      active = true
      recordStartError(this, null)
    } catch (e: Exception) {
      // Android refused (for example, started from the background, or Relay
      // is set to "Restricted" battery use). Settings shows why.
      recordStartError(this, e)
      stopSelf()
      return START_NOT_STICKY
    }
    if (intent?.action == ACTION_DECIDE) {
      val session = intent.getStringExtra(EXTRA_SESSION) ?: ""
      val call = intent.getStringExtra(EXTRA_CALL) ?: ""
      val decision = intent.getStringExtra(EXTRA_DECISION) ?: ""
      handler?.post { decide(session, call, decision) }
      return START_NOT_STICKY
    }
    var url = intent?.getStringExtra(EXTRA_URL)
    var tok = intent?.getStringExtra(EXTRA_TOKEN)
    val prefs = Notifier.prefs(this)
    if (intent == null && prefs.getBoolean(KEY_ALWAYS, false)) {
      // Android restarted the always-on watcher: pick up where it was.
      Notifier.server(this)?.let { (u, t) -> url = u; tok = t }
    }
    if (url.isNullOrBlank() || tok.isNullOrBlank()) {
      if (baseUrl.isEmpty()) stopSelf()
      return START_NOT_STICKY
    }
    synchronized(lock) {
      baseUrl = url!!.trimEnd('/')
      token = tok!!
      scheme = intent?.getStringExtra(EXTRA_SCHEME) ?: prefs.getString("watch_scheme", null) ?: "relay"
      prefs.edit().putString("watch_scheme", scheme).apply()
      // A chat's own start never turns always-on watching off.
      if (intent?.getBooleanExtra(EXTRA_ALWAYS, false) == true || (intent == null && prefs.getBoolean(KEY_ALWAYS, false))) {
        always = true
        prefs.edit().putBoolean(KEY_ALWAYS, true).apply()
      }
      Notifier.saveServer(this, baseUrl, token)
      idlePolls = 0
      lastReached = System.currentTimeMillis()
      // The chat that just started counts as running even if it finishes
      // before the first check.
      intent?.getStringExtra(EXTRA_SESSION)?.let { id ->
        if (chats[id]?.status != "running") chats[id] = Chat("running", chats[id]?.title ?: "", chats[id]?.project ?: "")
      }
    }
    handler?.removeCallbacksAndMessages(null)
    handler?.post { poll() }
    return if (always) START_STICKY else START_REDELIVER_INTENT
  }

  override fun onDestroy() {
    active = false
    handler?.removeCallbacksAndMessages(null)
    thread?.quitSafely()
    synchronized(lock) {
      sockets.values.forEach { it.close(1000, null) }
      sockets.clear()
    }
    super.onDestroy()
  }

  override fun onTimeout(startId: Int) {
    stopSelf()
  }

  private fun poll() {
    val req = Request.Builder()
      .url("$baseUrl/recent?limit=50")
      .header("Authorization", "Bearer $token")
      .build()
    var reached = false
    try {
      http.newCall(req).execute().use { res: Response ->
        if (res.isSuccessful) {
          val body = res.body?.string() ?: ""
          update(JSONObject(body).optJSONArray("sessions"))
          reached = true
        }
      }
    } catch (e: Exception) {
      // The PC is asleep or out of reach; try again shortly.
    }
    summaries()
    val now = System.currentTimeMillis()
    var running: List<Chat> = emptyList()
    var finishing = 0
    lastCheckAt = now
    if (reached) lastReachedAt = now
    synchronized(lock) {
      if (reached) lastReached = now
      running = chats.values.filter { it.status == "running" }
      finishing = waiting.size
      if (running.isEmpty() && finishing == 0) idlePolls++ else idlePolls = 0
    }
    if (!always && ((reached && idlePolls >= 2) || now - lastReached > UNREACHABLE_MS)) {
      stopSelf()
      return
    }
    val idle = running.isEmpty() && finishing == 0
    val text = when {
      !reached -> "Can't reach your PC right now"
      idle -> "Ready to tell you when a task finishes"
      running.isEmpty() && finishing > 0 -> "Wrapping up"
      running.size == 1 -> "Working: ${running[0].title.ifBlank { "a chat" }}"
      else -> "${running.size} chats working"
    }
    val working = running.isNotEmpty() || finishing > 0
    if (!working) workingSince = 0L else if (workingSince == 0L) workingSince = now
    try {
      manager().notify(ONGOING_ID, ongoing(text, if (working) workingSince else 0L))
    } catch (e: Exception) {
      // Notifications are turned off for Relay; keep watching anyway.
    }
    val next = when {
      always && !reached -> AWAY_MS
      always && idle -> IDLE_MS
      else -> POLL_MS
    }
    handler?.postDelayed({ poll() }, next)
  }

  private fun update(list: org.json.JSONArray?) {
    if (list == null) return
    val finished = ArrayList<Pair<String, Chat>>()
    synchronized(lock) {
      for (i in 0 until list.length()) {
        val s = list.optJSONObject(i) ?: continue
        val id = s.optString("id")
        if (id.isEmpty()) continue
        val now = Chat(s.optString("status"), s.optString("title"), s.optString("project_name"), s.optString("updated_at"), s.optString("kind"))
        val before = chats[id]
        if (before?.status == "running" && now.status != "running") finished.add(id to now)
        chats[id] = now
        if (now.status == "running") watch(id) else sockets.remove(id)?.close(1000, null)
      }
    }
    finished.forEach { (id, c) -> finish(id, c.status) }
  }

  /** Waits for Relay's summary of a chat that just finished (see [summaries]). */
  private fun finish(id: String, status: String) {
    synchronized(lock) {
      // A worker's result shows in its leader's steps notification instead.
      if (chats[id]?.kind == "worker") return
      if (status != "running") steps.remove(id)
      waiting[id] = Waiting(status, System.currentTimeMillis() + SUMMARY_WAIT_MS)
    }
  }

  /**
   * Notifies about finished chats once Relay has written their summary (a
   * notice newer than the chat's last change), or without one when it takes
   * too long or Relay on the PC is too old to write one.
   */
  private fun summaries() {
    val pending = synchronized(lock) { waiting.toMap() }
    for ((id, w) in pending) {
      val c = synchronized(lock) { chats[id] } ?: continue
      var ready = false
      var summary: String? = null
      var title = c.title
      // The chat's own status may still read "running" for a moment after
      // its stream said it ended; its notice is only trusted after that.
      if (c.status != "running" && c.updated.isNotEmpty()) {
        val req = Request.Builder()
          .url("$baseUrl/notices?session=${Uri.encode(id)}")
          .header("Authorization", "Bearer $token")
          .build()
        try {
          http.newCall(req).execute().use { res ->
            if (res.isSuccessful) {
              val body = JSONObject(res.body?.string() ?: "{}")
              if (!body.has("session_id")) {
                ready = true // An older Relay: no summaries to wait for.
              } else {
                val n = body.optJSONArray("notices")?.optJSONObject(0)
                if (n != null && n.optString("status") == w.status && n.optString("at") >= c.updated) {
                  ready = true
                  summary = if (n.isNull("summary")) null else n.optString("summary")
                  title = n.optString("title").ifBlank { c.title }
                }
              }
            }
          }
        } catch (e: Exception) {
          // Try again on the next check.
        }
      }
      if (!ready && System.currentTimeMillis() < w.until) continue
      synchronized(lock) { waiting.remove(id) }
      tell(id, c.copy(title = title), w.status, summary = summary)
    }
  }

  /** Opens the chat's live stream to hear about approvals right away. */
  private fun watch(id: String) {
    if (sockets.containsKey(id)) return
    val ws = baseUrl.replaceFirst(Regex("^http", RegexOption.IGNORE_CASE), "ws")
    val req = Request.Builder()
      .url("$ws/sessions/${Uri.encode(id)}/ws")
      .header("Authorization", "Bearer $token")
      .build()
    sockets[id] = http.newWebSocket(req, object : WebSocketListener() {
      override fun onMessage(webSocket: WebSocket, text: String) {
        val ev = try { JSONObject(text) } catch (e: Exception) { return }
        val approval = when (ev.optString("type")) {
          "approval_request" -> ev.optJSONObject("approval")
          "hello" -> {
            ask(id, ev.optJSONObject("pending_question"))
            ev.optJSONObject("pending_approval")
          }
          "notify" -> {
            if (ev.optString("kind") == "update") {
              val progress = if (ev.has("progress") && !ev.isNull("progress")) ev.optInt("progress") else null
              val c = synchronized(lock) { chats[id] } ?: Chat("running", "", "")
              // Pops up right away, with a progress bar when there's a percentage.
              Notifier.tellUpdate(
                this@WatchService, scheme, id, c.project,
                ev.optString("title").ifBlank { c.title }, ev.optString("message"), progress,
              )
            }
            null
          }
          "question" -> {
            ask(id, ev.optJSONObject("question"))
            null
          }
          "delegation" -> {
            ev.optJSONObject("delegation")?.let { step(id, it) }
            null
          }
          "question_answered" -> {
            val q = ev.optString("id")
            if (q.isNotEmpty()) Notifier.clearQuestion(this@WatchService, q)
            null
          }
          "approval_resolved" -> {
            // Answered somewhere else (the app, the PC): take the question away.
            val done = ev.optString("tool_call_id")
            val nid = synchronized(lock) { asking.remove(done) }
            if (nid != null) manager().cancel(nid)
            null
          }
          "status" -> {
            val st = ev.optString("status")
            if (st != "running" && st.isNotEmpty()) {
              var c: Chat? = null
              synchronized(lock) {
                val before = chats[id]
                if (before?.status == "running") {
                  c = before.copy(status = st)
                  chats[id] = c!!
                }
              }
              if (c != null) {
                finish(id, st)
                // Check for the summary soon instead of at the next poll.
                handler?.postDelayed({ summaries() }, 2500)
              }
            }
            null
          }
          else -> null
        }
        val call = approval?.optString("tool_call_id")
        if (call.isNullOrEmpty()) return
        var c: Chat? = null
        synchronized(lock) {
          if (approvals.add(call)) c = chats[id]
        }
        c?.let { tell(id, it, "approval", approval) }
      }

      override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
        synchronized(lock) {
          if (sockets[id] === webSocket) sockets.remove(id)
        }
      }

      override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
        synchronized(lock) {
          if (sockets[id] === webSocket) sockets.remove(id)
        }
      }
    })
  }

  private fun tell(id: String, c: Chat, status: String, approval: JSONObject? = null, summary: String? = null) {
    val call = approval?.optString("tool_call_id").orEmpty()
    if (status != "approval" || call.isEmpty()) {
      Notifier.tell(this, scheme, id, c.project, c.title, status, summary)
      return
    }
    val heading = Notifier.heading(c.title, "approval")
    Notifier.tell(this, scheme, id, c.project, c.title, status) { b, nid ->
      val (question, gist) = describe(approval!!)
      b.setContentText(question)
        .setStyle(NotificationCompat.BigTextStyle().bigText(if (gist.isEmpty()) question else "$question\n$gist"))
        .setCategory(NotificationCompat.CATEGORY_REMINDER)
        // The lock screen shows only the chat; what it wants to do shows
        // once the phone is unlocked.
        .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
        .setPublicVersion(
          NotificationCompat.Builder(this, Notifier.CHANNEL_EVENTS)
            .setSmallIcon(icon())
            .setContentTitle(heading)
            .setSubText(c.project.ifBlank { null })
            .build(),
        )
        .addAction(0, "Deny", decideIntent(id, call, "deny", nid))
        .addAction(0, "Allow", decideIntent(id, call, "approve", nid))
      synchronized(lock) { asking[call] = nid }
    }
  }

  /** A task leader's step moved: one notification shows all its steps. */
  private fun step(leaderId: String, d: JSONObject) {
    val n = d.optInt("step", 0)
    if (n <= 0) return
    val goal = d.optJSONObject("brief")?.optString("goal").orEmpty()
    val st = Notifier.Step(n, d.optString("status"), goal, d.optString("error").takeIf { !d.isNull("error") })
    val (c, list) = synchronized(lock) {
      val m = steps.getOrPut(leaderId) { java.util.TreeMap() }
      m[n] = st
      (chats[leaderId] ?: Chat("running", "", "")) to m.values.toList()
    }
    Notifier.tellSteps(this, scheme, leaderId, c.project, c.title.ifBlank { "Task leader" }, list)
  }

  /** Shows a question from the agent, with its quick replies. */
  private fun ask(id: String, q: JSONObject?) {
    val qid = q?.optString("id").orEmpty()
    if (qid.isEmpty()) return
    val c = synchronized(lock) { chats[id] } ?: Chat("running", "", "")
    val arr = q!!.optJSONArray("replies")
    val replies = (0 until (arr?.length() ?: 0)).map { arr!!.optString(it) }.filter { it.isNotBlank() }
    Notifier.tellQuestion(this, scheme, id, c.project, q.optString("title").ifBlank { c.title }, q.optString("message"), replies, qid)
  }

  /** The question and its gist (the command, file or address) for a call. */
  private fun describe(approval: JSONObject): Pair<String, String> {
    val args = try { JSONObject(approval.optString("arguments")) } catch (e: Exception) { JSONObject() }
    return when (approval.optString("name")) {
      "run_command" -> "Run a command?" to args.optString("command")
      "write_file" -> "Write a file?" to args.optString("path")
      "edit_file" -> "Edit a file?" to args.optString("path")
      "fetch_url" -> "Open a web page?" to args.optString("url")
      else -> "Allow ${approval.optString("name")}?" to ""
    }.let { (q, g) -> q to g.take(300) }
  }

  private fun decideIntent(session: String, call: String, decision: String, nid: Int): PendingIntent {
    val i = Intent(this, WatchService::class.java)
      .setAction(ACTION_DECIDE)
      .putExtra(EXTRA_SESSION, session)
      .putExtra(EXTRA_CALL, call)
      .putExtra(EXTRA_DECISION, decision)
    val code = nid * 2 + if (decision == "approve") 1 else 0
    val flags = PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
    return if (Build.VERSION.SDK_INT >= 26) {
      PendingIntent.getForegroundService(this, code, i, flags)
    } else {
      PendingIntent.getService(this, code, i, flags)
    }
  }

  /** Answers an approval from its notification's buttons. */
  private fun decide(session: String, call: String, decision: String) {
    val (url, tok) = synchronized(lock) { baseUrl to token }
    val nid = synchronized(lock) { asking.remove(call) }
    val result = if (url.isEmpty() || session.isEmpty() || call.isEmpty()) {
      "Open Relay to answer"
    } else {
      val body = JSONObject().put("tool_call_id", call).put("decision", decision).toString()
      val req = Request.Builder()
        .url("$url/sessions/${Uri.encode(session)}/approval")
        .header("Authorization", "Bearer $tok")
        .post(body.toRequestBody("application/json".toMediaType()))
        .build()
      try {
        http.newCall(req).execute().use { res ->
          when {
            res.isSuccessful -> if (decision == "approve") "Allowed" else "Denied"
            res.code == 409 -> "Already answered"
            else -> "Couldn't answer (${res.code}). Open Relay to try again"
          }
        }
      } catch (e: Exception) {
        "Can't reach your PC. Open Relay to try again"
      }
    }
    if (nid == null) {
      // The service restarted and lost track of the notification; nothing to update.
      if (baseUrl.isEmpty()) stopSelf()
      return
    }
    val done = NotificationCompat.Builder(this, Notifier.CHANNEL_EVENTS)
      .setSmallIcon(icon())
      .setContentTitle("Relay")
      .setContentText(result)
      .setSilent(true)
      .setAutoCancel(true)
      .setTimeoutAfter(4000)
      .build()
    try {
      manager().notify(nid, done)
    } catch (e: SecurityException) {
      // Notifications are turned off for Relay.
    }
    if (baseUrl.isEmpty()) stopSelf()
  }

  /**
   * The watcher's own notification, which Android requires while it runs.
   * Idle ("Ready"), it sits quietly at the bottom of the shade. While a task
   * works ([since] > 0) it moves to a channel that shows in the status bar,
   * with a running timer and a busy bar, still without a sound.
   */
  private fun ongoing(text: String, since: Long = 0L): Notification {
    val launch = packageManager.getLaunchIntentForPackage(packageName)
    val pi = launch?.let { PendingIntent.getActivity(this, 0, it, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT) }
    val working = since > 0L
    val b = NotificationCompat.Builder(this, if (working) CHANNEL_RUNNING else CHANNEL_WORKING)
      .setSmallIcon(icon())
      .setContentTitle(if (working) "Relay is working" else "Relay")
      .setContentText(text)
      .setOngoing(true)
      .setOnlyAlertOnce(true)
      .setSilent(true)
      .setPriority(if (working) NotificationCompat.PRIORITY_DEFAULT else NotificationCompat.PRIORITY_LOW)
      // Show right away instead of after Android's usual 10-second delay.
      .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
      .setContentIntent(pi)
    if (working) {
      b.setCategory(NotificationCompat.CATEGORY_PROGRESS)
        .setProgress(0, 0, true)
        .setWhen(since)
        .setShowWhen(true)
        .setUsesChronometer(true)
    }
    return b.build()
  }

  private fun icon(): Int {
    val res = resources.getIdentifier("notification_icon", "drawable", packageName)
    return if (res != 0) res else applicationInfo.icon
  }

  private fun manager() = getSystemService(NOTIFICATION_SERVICE) as NotificationManager

  private fun channels() {
    if (Build.VERSION.SDK_INT < 26) return
    val m = manager()
    if (m.getNotificationChannel(CHANNEL_WORKING) == null) {
      m.createNotificationChannel(
        NotificationChannel(CHANNEL_WORKING, "Chats working", NotificationManager.IMPORTANCE_LOW).apply {
          description = "Shown while Relay watches a chat that is working"
          setShowBadge(false)
        },
      )
    }
    if (m.getNotificationChannel(CHANNEL_RUNNING) == null) {
      m.createNotificationChannel(
        NotificationChannel(CHANNEL_RUNNING, "Tasks running", NotificationManager.IMPORTANCE_DEFAULT).apply {
          description = "Shown in the status bar while a task works, with how long it has been going"
          setSound(null, null)
          enableVibration(false)
          setShowBadge(false)
        },
      )
    }
    Notifier.ensureChannel(this)
  }
}
