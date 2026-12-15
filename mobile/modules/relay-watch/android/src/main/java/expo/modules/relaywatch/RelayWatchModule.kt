package expo.modules.relaywatch

import android.app.ActivityManager
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import androidx.core.app.NotificationManagerCompat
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
        WatchService.recordStartError(ctx, e)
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
        WatchService.recordStartError(ctx, e)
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

    // What Settings' notification check shows: anything on this phone that
    // keeps Relay's notifications from showing.
    Function("diagnose") {
      val ctx = appContext.reactContext ?: return@Function null
      val m = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
      val blocked = ArrayList<String>()
      if (Build.VERSION.SDK_INT >= 26) {
        Notifier.ensureChannel(ctx)
        for (id in listOf(Notifier.CHANNEL_EVENTS, Notifier.CHANNEL_PROGRESS, WatchService.CHANNEL_RUNNING)) {
          val ch = m.getNotificationChannel(id) ?: continue
          if (ch.importance == NotificationManager.IMPORTANCE_NONE) blocked.add(ch.name.toString())
        }
      }
      val power = ctx.getSystemService(Context.POWER_SERVICE) as PowerManager
      val am = ctx.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
      mapOf(
        "notificationsEnabled" to NotificationManagerCompat.from(ctx).areNotificationsEnabled(),
        "blockedChannels" to blocked,
        "batteryOptimized" to !power.isIgnoringBatteryOptimizations(ctx.packageName),
        "backgroundRestricted" to (Build.VERSION.SDK_INT >= 28 && am.isBackgroundRestricted),
        "watching" to WatchService.active,
        "lastCheckAt" to WatchService.lastCheckAt.toDouble(),
        "lastReachedAt" to WatchService.lastReachedAt.toDouble(),
        "startError" to Notifier.prefs(ctx).getString(WatchService.KEY_START_ERROR, null),
      )
    }

    // Shows a sample notification on the same channel as real ones. Returns
    // false when Android won't show it.
    Function("testNotification") {
      val ctx = appContext.reactContext ?: return@Function false
      Notifier.test(ctx)
    }

    // Relay's page in Android's notification settings.
    Function("openNotificationSettings") {
      val ctx = appContext.reactContext ?: return@Function false
      val intent = if (Build.VERSION.SDK_INT >= 26) {
        Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, ctx.packageName)
      } else {
        Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${ctx.packageName}"))
      }
      open(ctx, intent)
    }

    // Asks Android to stop pausing Relay in the background (a yes/no
    // prompt), or opens the battery settings when that isn't offered.
    Function("allowBackground") {
      val ctx = appContext.reactContext ?: return@Function false
      open(ctx, Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:${ctx.packageName}"))) ||
        open(ctx, Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)) ||
        open(ctx, Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${ctx.packageName}")))
    }

    // The chat on screen right now (no notification is needed for it), or
    // null when none is or the app is in the background.
    Function("setViewing") { sessionId: String? ->
      WatchService.viewing = sessionId
      null
    }
  }

  private fun open(ctx: Context, intent: Intent): Boolean = try {
    val activity = appContext.currentActivity
    if (activity != null) activity.startActivity(intent) else ctx.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    true
  } catch (e: Exception) {
    false
  }
}
