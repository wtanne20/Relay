package expo.modules.relaywatch

import android.content.Intent
import androidx.core.content.ContextCompat
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/**
 * Starts and stops the service that watches running chats while the app is
 * in the background (see WatchService).
 */
class RelayWatchModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("RelayWatch")

    // Returns false when Android doesn't allow starting it right now (for
    // example while the app is in the background).
    Function("start") { baseUrl: String, token: String, scheme: String, sessionId: String? ->
      val ctx = appContext.reactContext ?: return@Function false
      val intent = Intent(ctx, WatchService::class.java)
        .putExtra(WatchService.EXTRA_URL, baseUrl)
        .putExtra(WatchService.EXTRA_TOKEN, token)
        .putExtra(WatchService.EXTRA_SCHEME, scheme)
        .putExtra(WatchService.EXTRA_SESSION, sessionId)
      try {
        ContextCompat.startForegroundService(ctx, intent)
        true
      } catch (e: Exception) {
        false
      }
    }

    // Keeps watching all the time (an ongoing "Ready" notification), so tasks
    // started on the PC or by a schedule notify within seconds.
    Function("startAlways") { baseUrl: String, token: String, scheme: String ->
      val ctx = appContext.reactContext ?: return@Function false
      val intent = Intent(ctx, WatchService::class.java)
        .putExtra(WatchService.EXTRA_URL, baseUrl)
        .putExtra(WatchService.EXTRA_TOKEN, token)
        .putExtra(WatchService.EXTRA_SCHEME, scheme)
        .putExtra(WatchService.EXTRA_ALWAYS, true)
      try {
        ContextCompat.startForegroundService(ctx, intent)
        true
      } catch (e: Exception) {
        false
      }
    }

    // Checks in with the PC now and then, with the app closed, for tasks
    // that finished or need approval (scheduled and queued work).
    Function("startChecking") { baseUrl: String, token: String, scheme: String ->
      val ctx = appContext.reactContext ?: return@Function false
      try {
        NoticeWorker.schedule(ctx.applicationContext, baseUrl, token, scheme)
        true
      } catch (e: Exception) {
        false
      }
    }

    Function("stopChecking") {
      val ctx = appContext.reactContext ?: return@Function null
      try {
        NoticeWorker.cancel(ctx.applicationContext)
      } catch (e: Exception) {
        // Not scheduled.
      }
      null
    }

    Function("stop") {
      val ctx = appContext.reactContext ?: return@Function null
      Notifier.prefs(ctx).edit().putBoolean(WatchService.KEY_ALWAYS, false).apply()
      ctx.stopService(Intent(ctx, WatchService::class.java))
      null
    }

    // The chat on screen right now (no notification is needed for it), or
    // null when none is or the app is in the background.
    Function("setViewing") { sessionId: String? ->
      WatchService.viewing = sessionId
      null
    }
  }
}
