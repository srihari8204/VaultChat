package com.vaultchat.app.calls

import android.app.KeyguardManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.PorterDuff
import android.graphics.Rect
import android.media.AudioManager
import android.media.RingtoneManager
import android.os.Build
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import java.net.HttpURLConnection
import java.net.URL
import kotlin.concurrent.thread
import kotlin.math.abs

/**
 * Native FCM handler. Runs from a COLD START (app killed) because Android starts
 * the FirebaseMessagingService process for a data-only high-priority message and
 * calls onMessageReceived — without needing the React Native JS runtime alive.
 *
 * On type="incoming_call" it immediately:
 *   1. wakes the screen,
 *   2. posts a full-screen-intent CATEGORY_CALL notification with the caller's
 *      NAME (content title) and DP (large icon, loaded async with an initials
 *      fallback), plus Answer/Decline actions.
 * On type="call_cancelled" it cancels the ring.
 *
 * Ringing does NOT start CallForegroundService — JS starts it once a call has
 * connected — so nothing here may stop it: that would end the service keeping
 * a call already in progress alive whenever a second caller rang and gave up.
 */
class VaultCallMessagingService : FirebaseMessagingService() {

    companion object {
        const val INCOMING_CHANNEL = "vaultchat_incoming_calls"
        const val MISSED_CHANNEL = "vaultchat_missed_calls"
        const val MESSAGES_CHANNEL = "vaultchat_messages"
        const val FAMILY_CRITICAL_CHANNEL = "family-critical"   // = FAMILY_CRITICAL_CHANNEL_ID in lib/family/notify.ts
        const val INCOMING_NOTIF_ID = 0xC411
        const val MISSED_NOTIF_ID = 0xC412
        const val MSG_NOTIF_ID = 0xC413
        const val FAMILY_NOTIF_ID = 0xC414
        const val SOS_CHANNEL = "sos"                // = the channelId userSosPost sends
        const val SOS_NOTIF_ID = 0xC415
        const val GENERAL_NOTIF_ID = 0xC416
        const val PREFS = "vaultchat_call_prefs"
        const val KEY_FCM = "fcm_token"
        const val KEY_CHAT_DIR = "chat_dir"          // JSON map chatId → display name (set by JS)
        const val KEY_PENDING_LOG = "pending_call_log"   // JSON array, read once by JS (CallModule.consumePendingCallLog)
        private const val PENDING_LOG_MAX = 50

        const val ACTION_ANSWER = "com.vaultchat.app.CALL_ANSWER"
        const val ACTION_DECLINE = "com.vaultchat.app.CALL_DECLINE"

        /**
         * The ring described by the ring_* prefs ended without the app (missed, or
         * declined from the notification). JS is not running to write its call
         * log, so keep the entry here until it is. Call BEFORE clearing ring_*.
         */
        fun appendPendingLog(ctx: Context, direction: String) {
            try {
                val prefs = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
                val callId = prefs.getString("ring_callId", null) ?: return
                val callerId = prefs.getString("ring_callerId", "") ?: ""
                if (callerId.isBlank()) return
                val old = org.json.JSONArray(prefs.getString(KEY_PENDING_LOG, "[]") ?: "[]")
                val next = org.json.JSONArray()
                // Bounded: only the newest are kept if JS does not run for a long time.
                for (i in maxOf(0, old.length() - (PENDING_LOG_MAX - 1)) until old.length()) next.put(old.get(i))
                next.put(
                    org.json.JSONObject()
                        .put("callId", callId)
                        .put("callerId", callerId)
                        .put("callerName", prefs.getString("ring_name", "") ?: "")
                        .put("isVideo", prefs.getBoolean("ring_video", false))
                        .put("direction", direction)
                        .put("at", System.currentTimeMillis())
                )
                prefs.edit().putString(KEY_PENDING_LOG, next.toString()).apply()
            } catch (_: Throwable) {}
        }
    }

    override fun onNewToken(token: String) {
        // The backend register call needs the user's JWT, which lives in JS. Save
        // the token; CallModule.getFcmToken() lets JS read + POST /call/token.
        getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString(KEY_FCM, token).apply()
    }

    override fun onMessageReceived(msg: RemoteMessage) {
        val data = msg.data
        when (data["type"]) {
            "incoming_call" -> showIncoming(data)
            "call_cancelled" -> handleCancel(data["callId"])
            "message" -> showMessage(data)
            else -> showExpoPush(data)
        }
    }

    /**
     * Pushes sent through Expo's push service also land here, because this
     * service owns MESSAGING_EVENT — and every one of them used to be dropped
     * (their fields are title / message / body=<JSON data>, with no top-level
     * "type"). Messages and calls have their own FCM pushes above and stay
     * dropped here, or each would show twice.
     */
    private fun showExpoPush(data: Map<String, String>) {
        val inner = try { org.json.JSONObject(data["body"] ?: "{}") } catch (_: Throwable) { org.json.JSONObject() }
        when (inner.optString("type")) {
            "family-emergency" -> showFamilyEmergency(data, inner)
            "sos" -> showSos(data, inner)
            "shopbook", "channel_post" -> showGeneral(data, inner)
        }
    }

    /**
     * A trusted contact pressed SOS. The text names them and says where they are;
     * "Open map" goes straight there, without unlocking VaultChat first.
     */
    private fun showSos(data: Map<String, String>, inner: org.json.JSONObject) {
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && nm.getNotificationChannel(SOS_CHANNEL) == null) {
            nm.createNotificationChannel(NotificationChannel(SOS_CHANNEL, "Emergency SOS", NotificationManager.IMPORTANCE_HIGH).apply {
                description = "A trusted contact needs help"
                enableVibration(true)
                vibrationPattern = longArrayOf(300, 600, 300, 600)
                setBypassDnd(true)
                lockscreenVisibility = Notification.VISIBILITY_PUBLIC
            })
        }
        val from = inner.optString("fromUserId", "sos")
        val launch = packageManager.getLaunchIntentForPackage(packageName)?.apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP
        } ?: Intent()
        val text = data["message"]?.ifBlank { null } ?: "A trusted contact needs help"

        wakeScreen()
        val b = NotificationCompat.Builder(this, SOS_CHANNEL)
            .setSmallIcon(applicationInfo.icon)
            .setContentTitle(data["title"]?.ifBlank { null } ?: "EMERGENCY SOS")
            .setContentText(text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(text))
            .setCategory(NotificationCompat.CATEGORY_ALARM)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setVibrate(longArrayOf(300, 600, 300, 600))
            .setAutoCancel(true)
            .setContentIntent(PendingIntent.getActivity(this, 12, launch, piFlags()))
        val lat = inner.optDouble("latitude", Double.NaN)
        val lng = inner.optDouble("longitude", Double.NaN)
        if (!lat.isNaN() && !lng.isNaN()) {
            val map = Intent(Intent.ACTION_VIEW, android.net.Uri.parse("https://maps.google.com/?q=$lat,$lng"))
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            b.addAction(applicationInfo.icon, "Open map", PendingIntent.getActivity(this, from.hashCode(), map, piFlags()))
        }
        // One per person: a second SOS updates the position instead of stacking.
        nm.notify(from, SOS_NOTIF_ID, b.build())
    }

    /** Shop Book orders and channel posts: the server's own title and text. */
    private fun showGeneral(data: Map<String, String>, inner: org.json.JSONObject) {
        val type = inner.optString("type")
        ensureMessagesChannel()
        val launch = packageManager.getLaunchIntentForPackage(packageName)?.apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP
            putExtra("vc_action", "open_push")
            putExtra("vc_push_type", type)
        } ?: Intent()
        val text = data["message"]?.ifBlank { null } ?: return
        val n = NotificationCompat.Builder(this, MESSAGES_CHANNEL)
            .setSmallIcon(applicationInfo.icon)
            .setContentTitle(data["title"]?.ifBlank { null } ?: "VaultChat")
            .setContentText(text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(text))
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setAutoCancel(true)
            .setContentIntent(PendingIntent.getActivity(this, type.hashCode(), launch, piFlags()))
            .build()
        // Posts carry no text, so one per channel is enough; every order update
        // says something different and gets its own line.
        val tag = if (type == "channel_post") inner.optString("channelId", type) else "$type:${System.currentTimeMillis()}"
        (getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager).notify(tag, GENERAL_NOTIF_ID, n)
    }

    /**
     * The Family Space emergency wake-up: the only thing that reaches a guardian
     * whose app is dead. The push is content-free, so this shows the server's
     * generic text; the real alert is decrypted when the app opens.
     */
    private fun showFamilyEmergency(data: Map<String, String>, inner: org.json.JSONObject) {
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && nm.getNotificationChannel(FAMILY_CRITICAL_CHANNEL) == null) {
            // Same settings as ensureFamilyChannels() in lib/family/notify.ts.
            nm.createNotificationChannel(NotificationChannel(FAMILY_CRITICAL_CHANNEL, "Family Space emergencies", NotificationManager.IMPORTANCE_HIGH).apply {
                enableVibration(true)
                vibrationPattern = longArrayOf(300, 600, 300, 600)
                setBypassDnd(true)
                lockscreenVisibility = Notification.VISIBILITY_PUBLIC
            })
        }

        val launch = packageManager.getLaunchIntentForPackage(packageName)?.apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP
        } ?: Intent()
        val pi = PendingIntent.getActivity(this, 11, launch, piFlags())

        wakeScreen()
        val n = NotificationCompat.Builder(this, FAMILY_CRITICAL_CHANNEL)
            .setSmallIcon(applicationInfo.icon)
            .setContentTitle(data["title"]?.ifBlank { null } ?: "Family Space")
            .setContentText(data["message"]?.ifBlank { null } ?: "Emergency alert - open VaultChat")
            .setCategory(NotificationCompat.CATEGORY_ALARM)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setVibrate(longArrayOf(300, 600, 300, 600))
            .setAutoCancel(true)
            .setContentIntent(pi)
            .build()
        // One per circle: a repeat refreshes the alert instead of stacking.
        nm.notify(inner.optString("circleId", "family"), FAMILY_NOTIF_ID, n)
    }

    /**
     * WhatsApp-style content-free doorbell (F2). The push carries ONLY
     * { type:"message", chatId } — no sender name, no body, no message type —
     * so nothing readable ever transits Google FCM. The notification's title
     * (chat/sender name) is resolved LOCALLY from the chat directory JS keeps
     * in SharedPreferences. When the app is in the FOREGROUND the in-app socket
     * path already presents the message, so we skip the status-bar notification.
     */
    private fun showMessage(data: Map<String, String>) {
        val chatId = data["chatId"] ?: return
        if (isAppForeground()) return

        val prefs = getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val title = try {
            org.json.JSONObject(prefs.getString(KEY_CHAT_DIR, "{}") ?: "{}").optString(chatId, "")
        } catch (_: Throwable) { "" }.ifBlank { "VaultChat" }

        // Per-chat unread counter → "New message" / "N new messages". Cleared by
        // CallModule.clearMessageNotifs(chatId) when JS opens the chat.
        val countKey = "msg_count_$chatId"
        val count = prefs.getInt(countKey, 0) + 1
        prefs.edit().putInt(countKey, count).apply()

        // Use the recipient's per-chat sound channel when it exists (created by
        // the JS notifee setup); otherwise the default messages channel. Posting
        // to a non-existent channel silently drops the notification on O+.
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        var channel = data["channelId"] ?: ""
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
            (channel.isBlank() || nm.getNotificationChannel(channel) == null)) {
            ensureMessagesChannel()
            channel = MESSAGES_CHANNEL
        } else if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            channel = MESSAGES_CHANNEL
        }

        val launch = packageManager.getLaunchIntentForPackage(packageName)?.apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP
            putExtra("vc_action", "open_chat")
            putExtra("vc_chat_id", chatId)
        } ?: Intent()
        // Unique request code per chat so PendingIntents don't overwrite each other.
        val pi = PendingIntent.getActivity(this, chatId.hashCode(), launch, piFlags())

        val n = NotificationCompat.Builder(this, channel)
            .setSmallIcon(applicationInfo.icon)
            .setContentTitle(title)
            .setContentText(if (count > 1) "$count new messages" else "New message")
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setAutoCancel(true)
            .setContentIntent(pi)
            .setNumber(count)
            .build()
        // Tag by chatId: one collapsed notification per chat (newest replaces).
        nm.notify(chatId, MSG_NOTIF_ID, n)
    }

    /** JS is ringing for a call in its own screen (see CallModule.setInAppRinging). */
    private fun inAppRinging(): Boolean =
        isAppForeground() && System.currentTimeMillis() <
            getSharedPreferences(PREFS, Context.MODE_PRIVATE).getLong("inapp_ring_until", 0L)

    private fun isAppForeground(): Boolean = try {
        val am = getSystemService(Context.ACTIVITY_SERVICE) as android.app.ActivityManager
        am.runningAppProcesses?.any {
            it.pid == android.os.Process.myPid() &&
            it.importance <= android.app.ActivityManager.RunningAppProcessInfo.IMPORTANCE_FOREGROUND
        } == true
    } catch (_: Throwable) { false }

    private fun ensureMessagesChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (nm.getNotificationChannel(MESSAGES_CHANNEL) == null) {
            nm.createNotificationChannel(NotificationChannel(MESSAGES_CHANNEL, "Messages", NotificationManager.IMPORTANCE_HIGH).apply {
                description = "New message notifications"
                lockscreenVisibility = Notification.VISIBILITY_PRIVATE
            })
        }
    }

    /**
     * Caller hung up / timed out. Clear the ring; if it was NEVER answered (the
     * app didn't call dismissIncoming → answered marker), turn it into a
     * "Missed call" notification with the caller's saved name + DP.
     */
    private fun handleCancel(callId: String?) {
        (getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager).cancel(INCOMING_NOTIF_ID)

        val prefs = getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val pending = prefs.getString("ring_callId", null)
        if (pending != null && (callId == null || pending == callId)) {
            val name = prefs.getString("ring_name", "VaultChat user") ?: "VaultChat user"
            val dpUrl = prefs.getString("ring_dp", "") ?: ""
            val video = prefs.getBoolean("ring_video", false)
            appendPendingLog(this, "missed")
            prefs.edit().remove("ring_callId").remove("ring_callerId").remove("ring_name").remove("ring_dp").remove("ring_video").apply()
            postMissed(name, dpUrl, video)
        }
    }

    private fun showIncoming(data: Map<String, String>) {
        val callId = data["callId"] ?: return
        val callerId = data["callerId"] ?: ""
        val name = data["callerName"]?.ifBlank { "VaultChat user" } ?: "VaultChat user"
        val dpUrl = data["callerDpUrl"] ?: ""
        val isVideo = data["isVideo"] == "true"

        // The app is open and its own incoming-call screen is already ringing for
        // this call (it arrived over the socket too). A second ring from here on
        // top of it is the "double ring". Without the marker — socket down — this
        // push is the only signal, so it still rings.
        if (inAppRinging()) return

        // Remember who is ringing so an unanswered cancel becomes a missed call.
        getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
            .putString("ring_callId", callId).putString("ring_callerId", callerId).putString("ring_name", name)
            .putString("ring_dp", dpUrl).putBoolean("ring_video", isVideo).apply()

        wakeScreen()
        ensureChannel()

        // Post the ring immediately with an initials fallback so it never waits
        // on the network; swap in the real DP when it loads.
        val fallback = initialsBitmap(name)
        notifyIncoming(callId, callerId, name, isVideo, fallback)

        if (dpUrl.isNotBlank()) {
            thread(name = "vc-dp-load") {
                val bmp = loadBitmap(absoluteUrl(dpUrl))
                // Only refresh a ring that is still ours: a slow photo used to
                // re-post the ring after it had been answered, declined or cancelled.
                val still = getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString("ring_callId", null) == callId
                if (bmp != null && still && !inAppRinging()) notifyIncoming(callId, callerId, name, isVideo, circleCrop(bmp))
            }
        }
    }

    /** Lock-screen "Missed call from X" with a tap-to-open + the caller DP. */
    private fun postMissed(name: String, dpUrl: String, isVideo: Boolean) {
        ensureMissedChannel()
        val large = if (dpUrl.isNotBlank()) (loadBitmap(absoluteUrl(dpUrl))?.let { circleCrop(it) } ?: initialsBitmap(name)) else initialsBitmap(name)
        val launch = packageManager.getLaunchIntentForPackage(packageName)?.apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP
            putExtra("vc_action", "open_calls")
        } ?: Intent()
        val pi = PendingIntent.getActivity(this, 9, launch, piFlags())
        val n = NotificationCompat.Builder(this, MISSED_CHANNEL)
            .setSmallIcon(applicationInfo.icon)
            .setContentTitle("Missed ${if (isVideo) "video " else ""}call")
            .setContentText(name)
            .setLargeIcon(large)
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setPriority(NotificationCompat.PRIORITY_DEFAULT)
            .setAutoCancel(true)
            .setContentIntent(pi)
            .build()
        (getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager).notify(MISSED_NOTIF_ID, n)
    }

    private fun ensureMissedChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (nm.getNotificationChannel(MISSED_CHANNEL) == null) {
            nm.createNotificationChannel(NotificationChannel(MISSED_CHANNEL, "Missed calls", NotificationManager.IMPORTANCE_DEFAULT).apply {
                description = "Notifications for missed VaultChat calls"
                lockscreenVisibility = Notification.VISIBILITY_PUBLIC
            })
        }
    }

    private fun notifyIncoming(callId: String, callerId: String, name: String, isVideo: Boolean, large: Bitmap) {
        val pkg = packageName

        // Full-screen intent → MainActivity, routed by JS to the incoming-call UI.
        val fullScreen = packageManager.getLaunchIntentForPackage(pkg)?.apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP
            putExtra("vc_action", "incoming_call")
            putExtra("callId", callId)
            putExtra("callerId", callerId)
            putExtra("callerName", name)
            putExtra("isVideo", isVideo)
        } ?: Intent()
        val fsPi = PendingIntent.getActivity(this, 1, fullScreen, piFlags())

        val answerIntent = Intent(fullScreen).apply { putExtra("vc_action", "answer") }
        val answerPi = PendingIntent.getActivity(this, 2, answerIntent, piFlags())

        val declinePi = PendingIntent.getBroadcast(
            this, 3,
            Intent(this, CallActionReceiver::class.java).apply {
                action = ACTION_DECLINE; putExtra("callId", callId); putExtra("callerId", callerId)
            },
            piFlags(),
        )

        val n: Notification = NotificationCompat.Builder(this, INCOMING_CHANNEL)
            .setSmallIcon(applicationInfo.icon)
            .setContentTitle(name)
            .setContentText(if (isVideo) "VaultChat video call" else "VaultChat audio call")
            .setLargeIcon(large)
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setOngoing(true)
            .setAutoCancel(false)
            .setFullScreenIntent(fsPi, true)            // shows over the lock screen
            .setContentIntent(fsPi)
            .addAction(applicationInfo.icon, "Decline", declinePi)
            .addAction(applicationInfo.icon, "Answer", answerPi)
            .setVibrate(longArrayOf(0, 800, 600, 800, 600))
            .setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE), AudioManager.STREAM_RING)
            .setTimeoutAfter(45_000)                    // the caller rings for 45 s
            .build()
        // Keep ringing until it is answered, declined or over. Without this the
        // ringtone played once and the rest of the call rang in silence.
        n.flags = n.flags or Notification.FLAG_INSISTENT

        (getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager).notify(INCOMING_NOTIF_ID, n)
    }

    private fun ensureChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (nm.getNotificationChannel(INCOMING_CHANNEL) == null) {
            val ch = NotificationChannel(INCOMING_CHANNEL, "Incoming calls", NotificationManager.IMPORTANCE_HIGH).apply {
                description = "Rings for incoming VaultChat calls"
                enableVibration(true)
                vibrationPattern = longArrayOf(0, 800, 600, 800, 600)
                setBypassDnd(true)
                lockscreenVisibility = Notification.VISIBILITY_PUBLIC
                setSound(
                    RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE),
                    android.media.AudioAttributes.Builder()
                        .setUsage(android.media.AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
                        .setContentType(android.media.AudioAttributes.CONTENT_TYPE_SONIFICATION).build(),
                )
            }
            nm.createNotificationChannel(ch)
        }
    }

    @Suppress("DEPRECATION")
    private fun wakeScreen() {
        try {
            val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
            pm.newWakeLock(
                PowerManager.FULL_WAKE_LOCK or PowerManager.ACQUIRE_CAUSES_WAKEUP or PowerManager.ON_AFTER_RELEASE,
                "VaultChat:ring",
            ).apply { acquire(10_000) }
            val km = getSystemService(Context.KEYGUARD_SERVICE) as KeyguardManager
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) km.newKeyguardLock("VaultChat").disableKeyguard()
        } catch (_: Throwable) {}
    }

    private fun absoluteUrl(url: String): String {
        if (url.startsWith("http")) return url
        val base = getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString("api_base", "") ?: ""
        return if (base.isNotBlank()) base.trimEnd('/') + "/" + url.trimStart('/') else url
    }

    private fun loadBitmap(url: String): Bitmap? = try {
        val token = getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString("access_token", null)
        val conn = (URL(url).openConnection() as HttpURLConnection).apply {
            connectTimeout = 4000; readTimeout = 4000
            if (!token.isNullOrBlank()) setRequestProperty("Authorization", "Bearer $token")
        }
        conn.inputStream.use { BitmapFactory.decodeStream(it) }
    } catch (_: Throwable) { null }

    private fun circleCrop(src: Bitmap): Bitmap {
        val size = minOf(src.width, src.height)
        val out = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(out)
        val paint = Paint().apply { isAntiAlias = true }
        canvas.drawCircle(size / 2f, size / 2f, size / 2f, paint)
        paint.xfermode = android.graphics.PorterDuffXfermode(PorterDuff.Mode.SRC_IN)
        val left = (src.width - size) / 2; val top = (src.height - size) / 2
        canvas.drawBitmap(src, Rect(left, top, left + size, top + size), Rect(0, 0, size, size), paint)
        return out
    }

    private fun initialsBitmap(name: String): Bitmap {
        val size = 256
        val bmp = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(bmp)
        val palette = intArrayOf(0xFF9D6FD0.toInt(), 0xFF7E57C2.toInt(), 0xFF5C6BC0.toInt(), 0xFF26A69A.toInt(), 0xFFEF5350.toInt())
        val bg = palette[abs(name.hashCode()) % palette.size]
        val circle = Paint().apply { isAntiAlias = true; color = bg }
        canvas.drawCircle(size / 2f, size / 2f, size / 2f, circle)
        val initial = name.trim().firstOrNull()?.uppercaseChar()?.toString() ?: "?"
        val text = Paint().apply {
            isAntiAlias = true; color = Color.WHITE; textSize = size * 0.45f
            textAlign = Paint.Align.CENTER; isFakeBoldText = true
        }
        val y = size / 2f - (text.descent() + text.ascent()) / 2f
        canvas.drawText(initial, size / 2f, y, text)
        return bmp
    }

    private fun piFlags(): Int =
        PendingIntent.FLAG_UPDATE_CURRENT or (if (Build.VERSION.SDK_INT >= 23) PendingIntent.FLAG_IMMUTABLE else 0)
}

/** Handles the Decline action without opening the app. */
class CallActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        (context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager)
            .cancel(VaultCallMessagingService.INCOMING_NOTIF_ID)
        // For the in-app call log: declined, not missed.
        VaultCallMessagingService.appendPendingLog(context, "declined")
        // Persist a "declined" marker the JS reads on next launch to notify the
        // caller over the socket: the fallback for when tellCaller() below fails
        // (no network, or an access token that has expired).
        // Also drop the ring marker: it was left behind, so the caller's cancel
        // push then posted "Missed call" for a call the user had declined.
        // Who called and when go with it: the end signal is addressed to a person,
        // and one sent long afterwards could cut off a newer call with them.
        context.getSharedPreferences(VaultCallMessagingService.PREFS, Context.MODE_PRIVATE)
            .edit().putString(
                "declined_call",
                "${intent.getStringExtra("callId")}|${intent.getStringExtra("callerId") ?: ""}|${System.currentTimeMillis()}",
            )
            .remove("ring_callId").remove("ring_callerId").remove("ring_name").remove("ring_dp").remove("ring_video").apply()
        tellCaller(context.applicationContext, intent.getStringExtra("callId"), intent.getStringExtra("callerId"))
    }

    /** The app is not running, so nothing else can stop the caller's ringing now. */
    private fun tellCaller(context: Context, callId: String?, callerId: String?) {
        val prefs = context.getSharedPreferences(VaultCallMessagingService.PREFS, Context.MODE_PRIVATE)
        val base = prefs.getString("api_base", null)
        val token = prefs.getString("access_token", null)
        if (callId.isNullOrBlank() || callerId.isNullOrBlank() || base.isNullOrBlank() || token.isNullOrBlank()) return
        val pending = goAsync()      // a receiver may not use the network on its own thread
        thread {
            try {
                val conn = (URL(base.trimEnd('/') + "/call/decline").openConnection() as HttpURLConnection).apply {
                    requestMethod = "POST"; doOutput = true
                    connectTimeout = 4000; readTimeout = 4000
                    setRequestProperty("Authorization", "Bearer $token")
                    setRequestProperty("Content-Type", "application/json")
                }
                val body = org.json.JSONObject().put("callId", callId).put("callerId", callerId).toString()
                conn.outputStream.use { it.write(body.toByteArray()) }
                // Told: the app must not send a second "end" when it next opens.
                if (conn.responseCode == 200) prefs.edit().remove("declined_call").apply()
                conn.disconnect()
            } catch (_: Throwable) {
            } finally { pending.finish() }
        }
    }
}
