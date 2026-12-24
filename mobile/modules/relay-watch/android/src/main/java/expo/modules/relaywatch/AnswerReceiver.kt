package expo.modules.relaywatch

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.RemoteInput
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.util.concurrent.TimeUnit

/**
 * Answers a question from the agent straight from its notification: a
 * quick-reply button or the Reply box. The answer goes to Relay on the PC
 * (`POST /sessions/{id}/answer`), where it becomes the agent's tool result,
 * and the notification says it was sent.
 */
class AnswerReceiver : BroadcastReceiver() {
  companion object {
    const val ACTION_ANSWER = "expo.modules.relaywatch.ANSWER"
    const val EXTRA_SESSION = "session"
    const val EXTRA_QUESTION = "question"
    const val EXTRA_ANSWER = "answer"
    const val EXTRA_NID = "nid"
    const val EXTRA_TYPED = "typed"

    private val http = OkHttpClient.Builder()
      .connectTimeout(15, TimeUnit.SECONDS)
      .readTimeout(20, TimeUnit.SECONDS)
      .build()

    /** A button's intent; [answer] is null for the Reply box. */
    fun intent(ctx: Context, session: String, question: String, answer: String?, nid: Int, slot: Int): PendingIntent {
      val i = Intent(ctx, AnswerReceiver::class.java)
        .setAction(ACTION_ANSWER)
        .putExtra(EXTRA_SESSION, session)
        .putExtra(EXTRA_QUESTION, question)
        .putExtra(EXTRA_ANSWER, answer)
        .putExtra(EXTRA_NID, nid)
      // The Reply box needs a mutable intent to carry what was typed.
      val mutable = if (answer == null && Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else PendingIntent.FLAG_IMMUTABLE
      return PendingIntent.getBroadcast(ctx, nid * 10 + slot, i, mutable or PendingIntent.FLAG_UPDATE_CURRENT)
    }
  }

  override fun onReceive(ctx: Context, intent: Intent) {
    if (intent.action != ACTION_ANSWER) return
    val session = intent.getStringExtra(EXTRA_SESSION).orEmpty()
    val question = intent.getStringExtra(EXTRA_QUESTION).orEmpty()
    val nid = intent.getIntExtra(EXTRA_NID, 0)
    val answer = intent.getStringExtra(EXTRA_ANSWER)
      ?: RemoteInput.getResultsFromIntent(intent)?.getCharSequence(EXTRA_TYPED)?.toString()
    val text = answer?.trim().orEmpty()
    if (text.isEmpty() || session.isEmpty() || question.isEmpty()) return
    val pending = goAsync()
    Thread {
      try {
        val result = send(ctx, session, question, text)
        Notifier.clearQuestion(ctx, question)
        val done = NotificationCompat.Builder(ctx, Notifier.CHANNEL_EVENTS)
          .setSmallIcon(Notifier.icon(ctx))
          .setContentTitle("Relay")
          .setContentText(result)
          .setSilent(true)
          .setAutoCancel(true)
          .setTimeoutAfter(5000)
          .build()
        try {
          (ctx.getSystemService(Context.NOTIFICATION_SERVICE) as android.app.NotificationManager).notify(nid, done)
        } catch (e: SecurityException) {
          // Notifications are turned off for Relay.
        }
      } finally {
        pending.finish()
      }
    }.start()
  }

  private fun send(ctx: Context, session: String, question: String, answer: String): String {
    val (url, token) = Notifier.server(ctx) ?: return "Open Relay to answer"
    val body = JSONObject().put("question_id", question).put("answer", answer).toString()
    val req = Request.Builder()
      .url("$url/sessions/${Uri.encode(session)}/answer")
      .header("Authorization", "Bearer $token")
      .post(body.toRequestBody("application/json".toMediaType()))
      .build()
    return try {
      http.newCall(req).execute().use { res ->
        when {
          res.isSuccessful -> "Answered: $answer"
          res.code == 409 -> "The agent isn't waiting for that anymore"
          else -> "Couldn't answer (${res.code}). Open Relay to try again"
        }
      }
    } catch (e: Exception) {
      "Can't reach your PC. Open Relay to try again"
    }
  }
}
