package expo.modules.relaywatch

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.RemoteInput

/**
 * Shows "done / failed / needs approval" notifications for both the live
 * watcher (WatchService) and the periodic check-in (NoticeWorker), and
 * remembers what was shown so the two don't tell you the same thing twice.
 *
 * Collapsed, a notification reads at a glance, status first so a title
 * cut short still says what happened:
 *   Relay · My project
 *   Done · Morning summary
 *   3 new emails, none urgent; rain after 4 PM.
 * The lock screen shows only the title until the phone is unlocked.
 */
object Notifier {
  const val CHANNEL_EVENTS = "tasks"
  /** The agent's progress updates: they pop up like the rest. */
  const val CHANNEL_PROGRESS = "agent_updates"
  const val PREFS = "relay_watch"
  /** A notice the watcher already showed within this window isn't repeated. */
  private const val TOLD_WINDOW_MS = 6L * 60 * 60 * 1000

  fun prefs(ctx: Context) = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

  fun ensureChannel(ctx: Context) {
    if (Build.VERSION.SDK_INT < 26) return
    val m = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    if (m.getNotificationChannel(CHANNEL_EVENTS) == null) {
      m.createNotificationChannel(
        NotificationChannel(CHANNEL_EVENTS, "Task updates", NotificationManager.IMPORTANCE_HIGH),
      )
    }
    if (m.getNotificationChannel(CHANNEL_PROGRESS) == null) {
      m.createNotificationChannel(
        NotificationChannel(CHANNEL_PROGRESS, "Agent updates", NotificationManager.IMPORTANCE_HIGH).apply {
          description = "How a long task is going, when the agent says"
        },
      )
    }
  }

  /** Where answers to the agent's questions go (the PC Relay runs on). */
  fun saveServer(ctx: Context, url: String, token: String) {
    prefs(ctx).edit().putString(KEY_ANSWER_URL, url.trimEnd('/')).putString(KEY_ANSWER_TOKEN, token).apply()
  }

  fun server(ctx: Context): Pair<String, String>? {
    val p = prefs(ctx)
    val url = p.getString(KEY_ANSWER_URL, null) ?: return null
    val token = p.getString(KEY_ANSWER_TOKEN, null) ?: return null
    return url to token
  }

  private const val KEY_ANSWER_URL = "answer_url"
  private const val KEY_ANSWER_TOKEN = "answer_token"

  fun updateId(sessionId: String) = "$sessionId:update".hashCode()
  fun questionId(questionId: String) = "question:$questionId".hashCode()

  /** Opens the chat in Relay. */
  private fun openChat(ctx: Context, scheme: String, sessionId: String): PendingIntent {
    val open = Intent(Intent.ACTION_VIEW, Uri.parse("$scheme://session/${Uri.encode(sessionId)}"))
      .setPackage(ctx.packageName)
      .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
    return PendingIntent.getActivity(ctx, sessionId.hashCode(), open, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
  }

  /**
   * An update the agent sent while it works ("Copied 40 of 100 files"),
   * with a progress bar when it gave a percentage. Each one pops up; a
   * chat's updates replace each other instead of piling up.
   */
  fun tellUpdate(ctx: Context, scheme: String, sessionId: String, project: String, title: String, message: String, progress: Int?) {
    remember(ctx, sessionId, "update")
    if (WatchService.viewing == sessionId) return
    ensureChannel(ctx)
    val heading = if (progress != null) "$progress% · ${title.ifBlank { "A chat" }}" else heading(title, "update")
    val b = NotificationCompat.Builder(ctx, CHANNEL_PROGRESS)
      .setSmallIcon(icon(ctx))
      .setContentTitle(heading)
      .setContentText(message)
      .setStyle(NotificationCompat.BigTextStyle().bigText(message))
      .setSubText(project.ifBlank { null })
      .setPriority(NotificationCompat.PRIORITY_HIGH)
      .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
      .setPublicVersion(
        NotificationCompat.Builder(ctx, CHANNEL_PROGRESS)
          .setSmallIcon(icon(ctx))
          .setContentTitle(heading)
          .setSubText(project.ifBlank { null })
          .build(),
      )
      .setAutoCancel(true)
      .setContentIntent(openChat(ctx, scheme, sessionId))
    if (progress != null) b.setProgress(100, progress.coerceIn(0, 100), false)
    notify(ctx, updateId(sessionId), b)
  }

  /**
   * A question from the agent, with its quick replies as buttons and a
   * Reply box (when there's room for it) that answer it right there. The
   * lock screen shows only that there is a question.
   */
  fun tellQuestion(
    ctx: Context,
    scheme: String,
    sessionId: String,
    project: String,
    title: String,
    message: String,
    replies: List<String>,
    questionId: String,
  ) {
    if (recentlyTold(ctx, questionId, "question")) return
    remember(ctx, questionId, "question")
    remember(ctx, sessionId, "question")
    if (WatchService.viewing == sessionId) return
    ensureChannel(ctx)
    val heading = heading(title, "question")
    val nid = questionId(questionId)
    val b = NotificationCompat.Builder(ctx, CHANNEL_EVENTS)
      .setSmallIcon(icon(ctx))
      .setContentTitle(heading)
      .setContentText(message)
      .setStyle(NotificationCompat.BigTextStyle().bigText(message))
      .setSubText(project.ifBlank { null })
      .setCategory(NotificationCompat.CATEGORY_MESSAGE)
      .setPriority(NotificationCompat.PRIORITY_HIGH)
      .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
      .setPublicVersion(
        NotificationCompat.Builder(ctx, CHANNEL_EVENTS)
          .setSmallIcon(icon(ctx))
          .setContentTitle(heading)
          .setSubText(project.ifBlank { null })
          .build(),
      )
      .setAutoCancel(true)
      .setContentIntent(openChat(ctx, scheme, sessionId))
    replies.take(3).forEachIndexed { i, r ->
      b.addAction(0, r, AnswerReceiver.intent(ctx, sessionId, questionId, r, nid, i))
    }
    // Android shows three buttons; a typed answer takes the last one.
    if (replies.size < 3) {
      val input = RemoteInput.Builder(AnswerReceiver.EXTRA_TYPED).setLabel("Your answer").build()
      b.addAction(
        NotificationCompat.Action.Builder(0, "Reply", AnswerReceiver.intent(ctx, sessionId, questionId, null, nid, 9))
          .addRemoteInput(input)
          .setAllowGeneratedReplies(false)
          .build(),
      )
    }
    notify(ctx, nid, b)
  }

  /** One of a task leader's steps, as its latest delegation event has it. */
  data class Step(val n: Int, val status: String, val goal: String, val error: String?)

  private fun working(s: Step) = s.status == "running" || s.status == "checking" || s.status == "verifying"

  /** "Working", "Passed": the same few words the app's steps panel uses. */
  private fun phase(s: Step) = when (s.status) {
    "queued" -> "waiting"
    "running" -> "working"
    "checking" -> "running checks"
    "verifying" -> "reviewing"
    "passed" -> "passed"
    "failed" -> "not done"
    "stopped" -> "stopped"
    else -> s.status
  }

  private fun mark(s: Step) = when {
    s.status == "passed" -> "✓"
    s.status == "failed" -> "✗"
    s.status == "queued" -> "○"
    s.status == "stopped" -> "–"
    else -> "◐"
  }

  /**
   * A task leader's steps as one quiet notification that updates in place,
   * like the steps panel in the app:
   *   1 of 3 done · Task leader
   *   Step 2 working: Write README.md explaining…
   * Expanded, one line per step with a tick, a half circle (working), an
   * empty circle (waiting) or a cross. It sounds only when it first shows
   * and when a step fails, and the leader's "Done" replaces it.
   */
  fun tellSteps(ctx: Context, scheme: String, leaderId: String, project: String, title: String, steps: List<Step>) {
    if (steps.isEmpty() || WatchService.viewing == leaderId) return
    ensureChannel(ctx)
    val done = steps.count { it.status == "passed" }
    val now = steps.firstOrNull { working(it) } ?: steps.lastOrNull { it.status == "queued" } ?: steps.last()
    val failedNow = now.status == "failed"
    val heading = "$done of ${steps.size} done · $title"
    val line = buildString {
      append("Step ${now.n} ${phase(now)}: ${now.goal}")
      if (failedNow && !now.error.isNullOrBlank()) append(" (${now.error})")
    }
    val inbox = NotificationCompat.InboxStyle().setBigContentTitle(heading)
    steps.takeLast(6).forEach { inbox.addLine("${mark(it)}  ${it.goal}") }
    if (steps.size > 6) inbox.setSummaryText("${steps.size - 6} earlier steps")
    val b = NotificationCompat.Builder(ctx, CHANNEL_PROGRESS)
      .setSmallIcon(icon(ctx))
      .setContentTitle(heading)
      .setContentText(line)
      .setStyle(inbox)
      .setSubText(project.ifBlank { null })
      .setPriority(NotificationCompat.PRIORITY_DEFAULT)
      .setOnlyAlertOnce(!failedNow)
      .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
      .setPublicVersion(
        NotificationCompat.Builder(ctx, CHANNEL_PROGRESS)
          .setSmallIcon(icon(ctx))
          .setContentTitle(heading)
          .setSubText(project.ifBlank { null })
          .build(),
      )
      .setAutoCancel(true)
      .setContentIntent(openChat(ctx, scheme, leaderId))
    if (steps.any { working(it) || it.status == "queued" }) b.setProgress(steps.size, done, false)
    notify(ctx, updateId(leaderId), b)
  }

  /** Takes a question away once it's answered (anywhere) or no longer waits. */
  fun clearQuestion(ctx: Context, questionId: String) {
    remember(ctx, questionId, "question")
    cancel(ctx, questionId(questionId))
  }

  fun cancel(ctx: Context, nid: Int) {
    (ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager).cancel(nid)
  }

  private fun notify(ctx: Context, nid: Int, b: NotificationCompat.Builder) {
    val m = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    try {
      m.notify(nid, b.build())
    } catch (e: SecurityException) {
      // Notifications are turned off for Relay.
    }
  }

  private fun key(sessionId: String, status: String) = "told:$sessionId:$status"

  /** Whether this was shown recently (by either path). */
  fun recentlyTold(ctx: Context, sessionId: String, status: String): Boolean {
    val at = prefs(ctx).getLong(key(sessionId, status), 0L)
    return System.currentTimeMillis() - at < TOLD_WINDOW_MS
  }

  private fun remember(ctx: Context, sessionId: String, status: String) {
    val p = prefs(ctx)
    val now = System.currentTimeMillis()
    val e = p.edit().putLong(key(sessionId, status), now)
    // Forget old entries so the file stays small.
    for ((k, v) in p.all) {
      if (k.startsWith("told:") && v is Long && now - v > TOLD_WINDOW_MS) e.remove(k)
    }
    e.apply()
  }

  /**
   * Shows one notification per chat and status (a repeat replaces it).
   * [decorate] can add to it, given the builder and the notification's id;
   * the watcher uses it to put Allow / Deny on approval requests.
   */
  fun tell(
    ctx: Context,
    scheme: String,
    sessionId: String,
    project: String,
    title: String,
    status: String,
    summary: String? = null,
    decorate: ((NotificationCompat.Builder, Int) -> Unit)? = null,
  ) {
    remember(ctx, sessionId, status)
    // The task ended: its progress notification has had its say.
    if (status == "done" || status == "error" || status == "stopped") cancel(ctx, updateId(sessionId))
    if (WatchService.viewing == sessionId) return
    ensureChannel(ctx)
    val heading = heading(title, status)
    val body = summary?.trim()?.ifBlank { null } ?: fallback(status)
    val open = Intent(Intent.ACTION_VIEW, Uri.parse("$scheme://session/${Uri.encode(sessionId)}"))
      .setPackage(ctx.packageName)
      .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
    val nid = "$sessionId:$status".hashCode()
    val b = NotificationCompat.Builder(ctx, CHANNEL_EVENTS)
      .setSmallIcon(icon(ctx))
      .setContentTitle(heading)
      .setContentText(body)
      .setStyle(NotificationCompat.BigTextStyle().bigText(body))
      .setSubText(project.ifBlank { null })
      .setPriority(NotificationCompat.PRIORITY_HIGH)
      .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
      .setPublicVersion(
        NotificationCompat.Builder(ctx, CHANNEL_EVENTS)
          .setSmallIcon(icon(ctx))
          .setContentTitle(heading)
          .setSubText(project.ifBlank { null })
          .build(),
      )
      .setAutoCancel(true)
      .setContentIntent(
        PendingIntent.getActivity(ctx, sessionId.hashCode(), open, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT),
      )
    decorate?.invoke(b, nid)
    val m = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    try {
      m.notify(nid, b.build())
    } catch (e: SecurityException) {
      // Notifications are turned off for Relay.
    }
  }

  /** A sample on the task channel, from Settings. False when Android won't show it. */
  fun test(ctx: Context): Boolean {
    ensureChannel(ctx)
    val m = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    if (!androidx.core.app.NotificationManagerCompat.from(ctx).areNotificationsEnabled()) return false
    if (Build.VERSION.SDK_INT >= 26 && m.getNotificationChannel(CHANNEL_EVENTS)?.importance == NotificationManager.IMPORTANCE_NONE) return false
    val b = NotificationCompat.Builder(ctx, CHANNEL_EVENTS)
      .setSmallIcon(icon(ctx))
      .setContentTitle("Done · Test")
      .setContentText("This is how Relay tells you a task finished.")
      .setPriority(NotificationCompat.PRIORITY_HIGH)
      .setAutoCancel(true)
    return try {
      m.notify("relay:test".hashCode(), b.build())
      true
    } catch (e: SecurityException) {
      false
    }
  }

  /** "Done · Morning summary": how it ended, then the task's name. */
  fun heading(name: String, status: String): String {
    val label = when (status) {
      "done" -> "Done"
      "error" -> "Failed"
      "stopped" -> "Stopped"
      "approval" -> "Needs approval"
      "update" -> "Update"
      "question" -> "Question"
      else -> status
    }
    return "$label · ${name.ifBlank { "A chat" }}"
  }

  /** The body when Relay on the PC sent no summary (an older version). */
  private fun fallback(status: String) = when (status) {
    "error" -> "Tap to see what went wrong."
    "approval" -> "Tap to answer."
    else -> "Tap to see the reply."
  }

  fun icon(ctx: Context): Int {
    val res = ctx.resources.getIdentifier("notification_icon", "drawable", ctx.packageName)
    return if (res != 0) res else ctx.applicationInfo.icon
  }
}
