package com.vaultchat.app.calls

import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.media.Ringtone
import android.media.RingtoneManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.google.firebase.messaging.FirebaseMessaging
import java.lang.ref.WeakReference

/**
 * JS bridge for the call subsystem.
 *
 *   startCallService(callId, callerName, callerDpUrl, isVideo)  — promote to a
 *       microphone/camera foreground service so audio survives backgrounding.
 *   stopCallService()                                           — end + release.
 *   getFcmToken()                                               — native FCM token
 *       to POST to /call/token (JS holds the JWT).
 *   setApiContext(baseUrl, accessToken)                         — lets the native
 *       FCM service fetch the caller DP for the ring notification.
 *   dismissIncoming()                                           — cancel the ring.
 *   quietIncoming()                                             — the in-app ring
 *       screen is up: silence the notification, but the call is still undecided.
 *   consumeDeclinedCall()                                       — read a decline
 *       made from the notification while the app was killed.
 *   consumePendingCallLog()                                     — rings that ended
 *       without the app (missed / declined), for the in-app call log.
 *   setOverLockScreen(active)                                   — a call screen is
 *       (not) in front; see there.
 *   forgetAccount()                                             — sign-out.
 */
class CallModule(reactContext: ReactApplicationContext) : ReactContextBaseJavaModule(reactContext) {

    override fun getName() = "VaultCalls"

    companion object {
        @Volatile private var live = WeakReference<CallModule>(null)
        @Volatile private var callScreenUp = false

        private val main = Handler(Looper.getMainLooper())
        private val ringOver = Runnable { ringOverLockScreen(false) }

        /** The ring notification appeared (or went away) while the app is in memory. */
        fun ringOverLockScreen(ringing: Boolean) {
            main.removeCallbacks(ringOver)
            // A ring that simply times out (35 s) tells no one.
            if (ringing) main.postDelayed(ringOver, 40_000L)
            try { live.get()?.applyOverLockScreen(ringing || callScreenUp) } catch (_: Throwable) {}
        }
    }

    init { live = WeakReference(this) }

    /**
     * Only a CALL may be seen over the phone's lock screen.
     *
     * The manifest gives MainActivity showWhenLocked, so a call can be answered
     * without the phone's PIN — but this app is one activity, so the attribute
     * covered every screen: lock the phone on an open chat, press the power
     * button, and the chat was there to read and write in, with no PIN asked.
     * JS turns it off whenever no call screen is in front, and the messaging
     * service turns it back on for the next ring. The manifest attribute stays:
     * it is what covers a launch from a killed app.
     */
    @ReactMethod
    fun setOverLockScreen(active: Boolean) {
        callScreenUp = active
        applyOverLockScreen(active)
    }

    private fun applyOverLockScreen(active: Boolean) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O_MR1) return
        val act: android.app.Activity = getCurrentActivity() ?: return
        act.runOnUiThread {
            try {
                act.setShowWhenLocked(active)
                act.setTurnScreenOn(active)
            } catch (_: Throwable) {}
        }
    }

    // ── Device-default ringtone for the in-app incoming-call screen ──
    private var ringtone: Ringtone? = null

    @ReactMethod
    fun playSystemRingtone() {
        try {
            stopRingtoneInternal()
            val uri = RingtoneManager.getActualDefaultRingtoneUri(reactApplicationContext, RingtoneManager.TYPE_RINGTONE)
                ?: RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE)
            ringtone = RingtoneManager.getRingtone(reactApplicationContext, uri)?.apply {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) isLooping = true
                play()
            }
        } catch (_: Throwable) {}
    }

    @ReactMethod
    fun stopSystemRingtone() { stopRingtoneInternal() }

    private fun stopRingtoneInternal() {
        try { ringtone?.stop() } catch (_: Throwable) {}
        ringtone = null
    }

    @ReactMethod
    fun startCallService(callId: String, callerName: String, callerDpUrl: String, isVideo: Boolean) {
        CallForegroundService.start(reactApplicationContext, callId, callerName, isVideo)
    }

    @ReactMethod
    fun stopCallService() {
        CallForegroundService.stop(reactApplicationContext)
    }

    @ReactMethod
    fun dismissIncoming() {
        (reactApplicationContext.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager)
            .cancel(VaultCallMessagingService.INCOMING_NOTIF_ID)
        // Mark the ring as handled so a later call_cancelled doesn't post a
        // "missed call" for a call we actually answered.
        VaultCallMessagingService.forgetRing(
            reactApplicationContext.getSharedPreferences(VaultCallMessagingService.PREFS, Context.MODE_PRIVATE))
    }

    /**
     * The in-app ring screen has taken over the ringing. The notification goes,
     * or both would ring at once — but who is calling is kept, so a call that
     * then ends unanswered while the app is behind something else still becomes
     * a "Missed call".
     */
    @ReactMethod
    fun quietIncoming() {
        (reactApplicationContext.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager)
            .cancel(VaultCallMessagingService.INCOMING_NOTIF_ID)
    }

    @ReactMethod
    fun getFcmToken(promise: Promise) {
        try {
            FirebaseMessaging.getInstance().token
                .addOnSuccessListener { promise.resolve(it) }
                .addOnFailureListener { promise.reject("fcm_token", it) }
        } catch (e: Throwable) {
            promise.reject("fcm_token", e)
        }
    }

    @ReactMethod
    fun setApiContext(baseUrl: String, accessToken: String) {
        reactApplicationContext
            .getSharedPreferences(VaultCallMessagingService.PREFS, Context.MODE_PRIVATE)
            .edit()
            .putString("api_base", baseUrl)
            .putString("access_token", accessToken)
            .apply()
    }

    /** "callId|callerId|epochMs" of a decline the caller has not been told about, once. */
    @ReactMethod
    fun consumeDeclinedCall(promise: Promise) {
        val prefs = reactApplicationContext.getSharedPreferences(VaultCallMessagingService.PREFS, Context.MODE_PRIVATE)
        val id = prefs.getString("declined_call", null)
        if (id != null) prefs.edit().remove("declined_call").apply()
        promise.resolve(id)
    }

    /**
     * Rings that ended while JS was not running (see
     * VaultCallMessagingService.appendPendingLog), as a JSON array string, or
     * null. Read once: JS moves them into the in-app call log.
     */
    @ReactMethod
    fun consumePendingCallLog(promise: Promise) {
        val prefs = reactApplicationContext.getSharedPreferences(VaultCallMessagingService.PREFS, Context.MODE_PRIVATE)
        // A ring nobody cancelled (a group's never is, and a 1:1 cancel push can
        // be lost) ends when its notification times out, which tells no one.
        val rangAt = prefs.getLong("ring_at", 0L)
        if (rangAt > 0L && System.currentTimeMillis() - rangAt > 60_000L) {
            VaultCallMessagingService.appendPendingLog(reactApplicationContext, "missed", rangAt)
            VaultCallMessagingService.forgetRing(prefs)
        }
        val json = prefs.getString(VaultCallMessagingService.KEY_PENDING_LOG, null)
        if (json != null) prefs.edit().remove(VaultCallMessagingService.KEY_PENDING_LOG).apply()
        promise.resolve(json)
    }

    /**
     * Sign-out: drop everything kept here for the account that is leaving — chat
     * names, the access token, the last caller, unread counts, calls not yet
     * handed to JS. The next account on this phone must not inherit them.
     */
    @ReactMethod
    fun forgetAccount() {
        try {
            val prefs = reactApplicationContext.getSharedPreferences(VaultCallMessagingService.PREFS, Context.MODE_PRIVATE)
            val editor = prefs.edit()
            for (key in prefs.all.keys) {
                if (key != VaultCallMessagingService.KEY_FCM && key != "api_base") editor.remove(key)
            }
            editor.apply()
        } catch (_: Throwable) {}
    }

    /**
     * If the app was launched (cold or warm) by tapping the full-screen call
     * notification, return its extras so JS can route straight to the incoming /
     * active call screen. Consumed once (extras cleared) so a later reload doesn't
     * re-trigger the call UI.
     */
    @ReactMethod
    fun getInitialCallIntent(promise: Promise) {
        val intent = getCurrentActivity()?.intent
        val action = intent?.getStringExtra("vc_action")
        if (intent == null || action == null) {
            promise.resolve(null)
            return
        }
        // Reopened from the recents list after the process was killed: Android
        // hands the activity the last intent it was given, extras included, so a
        // call that rang hours ago opened the ringing screen again.
        if ((intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0) {
            promise.resolve(null)
            return
        }
        // Message-notification tap (F2): route straight to the chat.
        if (action == "open_chat") {
            val map = Arguments.createMap()
            map.putString("action", action)
            map.putString("chatId", intent.getStringExtra("vc_chat_id"))
            intent.removeExtra("vc_action")
            intent.removeExtra("vc_chat_id")
            promise.resolve(map)
            return
        }
        // Games turn/invite tap: route to the exact table, not the games hub.
        if (action == "open_game") {
            val map = Arguments.createMap()
            map.putString("action", action)
            map.putString("game", intent.getStringExtra("vc_game"))
            map.putString("room", intent.getStringExtra("vc_room"))
            intent.removeExtra("vc_action")
            intent.removeExtra("vc_game")
            intent.removeExtra("vc_room")
            promise.resolve(map)
            return
        }
        // Missed-call notification: the call log.
        if (action == "open_calls") {
            val map = Arguments.createMap()
            map.putString("action", action)
            intent.removeExtra("vc_action")
            promise.resolve(map)
            return
        }
        // A push that came through Expo (Shop Book, channel, vehicle, alert):
        // its own data decides where the tap goes (lib/push.ts routePushTap).
        if (action == "open_push") {
            val map = Arguments.createMap()
            map.putString("action", action)
            map.putString("pushData", intent.getStringExtra("vc_push_data"))
            intent.removeExtra("vc_action")
            intent.removeExtra("vc_push_data")
            promise.resolve(map)
            return
        }
        val callId = intent.getStringExtra("callId")
        if (callId == null) {
            promise.resolve(null)
            return
        }
        val map = Arguments.createMap()
        map.putString("action", action)                               // "incoming_call" | "answer"
        map.putString("callId", callId)
        map.putString("callerId", intent.getStringExtra("callerId"))
        map.putString("callerName", intent.getStringExtra("callerName"))
        map.putBoolean("isVideo", intent.getBooleanExtra("isVideo", false))
        map.putBoolean("isGroup", intent.getBooleanExtra("isGroup", false))
        // Consume so it fires only once.
        intent.removeExtra("vc_action")
        intent.removeExtra("callId")
        promise.resolve(map)
    }

    /**
     * F2 content-free push support: JS keeps a local chatId → display-name
     * directory so the native message notification can show the sender/chat
     * name WITHOUT any name ever riding inside the push payload.
     */
    @ReactMethod
    fun setChatDirectory(json: String) {
        reactApplicationContext
            .getSharedPreferences(VaultCallMessagingService.PREFS, Context.MODE_PRIVATE)
            .edit().putString(VaultCallMessagingService.KEY_CHAT_DIR, json).apply()
    }

    /** Clear a chat's message notification + unread counter (chat opened). */
    @ReactMethod
    fun clearMessageNotifs(chatId: String) {
        try {
            val ctx = reactApplicationContext
            (ctx.getSystemService(Context.NOTIFICATION_SERVICE) as android.app.NotificationManager)
                .cancel(chatId, VaultCallMessagingService.MSG_NOTIF_ID)
            ctx.getSharedPreferences(VaultCallMessagingService.PREFS, Context.MODE_PRIVATE)
                .edit().remove("msg_count_$chatId").apply()
        } catch (_: Throwable) {}
    }

    /**
     * Put the call into a Picture-in-Picture window instead of ending it.
     *
     * Back on a call screen used to tear the call down, because the React
     * navigator's default back is "pop the screen" and the screen's unmount
     * hangs up. Every other calling app shrinks to a floating window and keeps
     * talking, which is what users expect from the gesture.
     *
     * Requires android:supportsPictureInPicture on MainActivity; without it the
     * OS refuses and we resolve false so JS can fall back to leaving the call
     * up rather than silently doing nothing.
     */
    @ReactMethod
    fun enterPip(promise: Promise) {
        try {
            val act: android.app.Activity? = getCurrentActivity()
            if (act == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.O) { promise.resolve(false); return }
            val params = android.app.PictureInPictureParams.Builder()
                .setAspectRatio(android.util.Rational(9, 16))
                .build()
            promise.resolve(act.enterPictureInPictureMode(params))
        } catch (_: Throwable) { promise.resolve(false) }
    }

    /**
     * Set or clear FLAG_SECURE on the activity window, directly.
     *
     * WHY THIS EXISTS RATHER THAN USING expo-screen-capture
     * ----------------------------------------------------
     * A window with FLAG_SECURE cannot be captured — MediaProjection runs, the
     * consent is granted, the VirtualDisplay is created, and the encoder
     * receives NOTHING. Measured on device as `encoded: 0  sent: 0  size: ?x?`
     * on both handsets, with `dumpsys window` showing
     * `fl=LAYOUT_IN_SCREEN SECURE` on MainActivity at that exact moment.
     *
     * expo-screen-capture could not clear it: its prevent/allow pairs are keyed,
     * so releasing the default key leaves a prevention taken under any other key
     * in force. Screen share needs the flag GONE, not reference-counted down.
     *
     * The window flag is therefore set here, on the UI thread, where it is
     * unambiguous. The caller is responsible for putting it back — the engine
     * re-asserts it on every exit path from a share, including a share that ends
     * because the call died.
     */
    /**
     * Let the live call service carry mediaProjection, so screen capture is
     * legal. Called around the share; safe to call twice.
     */
    @ReactMethod
    fun allowScreenCapture(promise: Promise) {
        try {
            CallForegroundService.allowProjection(reactApplicationContext)
            promise.resolve(true)
        } catch (_: Throwable) { promise.resolve(false) }
    }

    @ReactMethod
    fun setWindowSecure(secure: Boolean, promise: Promise) {
        try {
            val act: android.app.Activity? = getCurrentActivity()
            if (act == null) { promise.resolve(false); return }
            act.runOnUiThread {
                try {
                    if (secure) {
                        act.window.addFlags(android.view.WindowManager.LayoutParams.FLAG_SECURE)
                    } else {
                        act.window.clearFlags(android.view.WindowManager.LayoutParams.FLAG_SECURE)
                    }
                } catch (_: Throwable) { }
            }
            promise.resolve(true)
        } catch (_: Throwable) { promise.resolve(false) }
    }

    /**
     * Android 14 turned USE_FULL_SCREEN_INTENT into a user-granted permission
     * for apps that are not the default dialer. Declaring it in the manifest is
     * no longer enough — measured on device as FSI_REQUESTED_BUT_DENIED on the
     * ring notification, which is why the lock screen showed a heads-up banner
     * instead of a full-screen call UI.
     */
    @ReactMethod
    fun canUseFullScreenIntent(promise: Promise) {
        try {
            if (Build.VERSION.SDK_INT < 34) { promise.resolve(true); return }
            val nm = reactApplicationContext.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            promise.resolve(nm.canUseFullScreenIntent())
        } catch (_: Throwable) { promise.resolve(true) }   // unknown → do not nag
    }

    /** Opens the per-app "Full screen intents" toggle. No-op below Android 14. */
    @ReactMethod
    fun openFullScreenIntentSettings(promise: Promise) {
        try {
            if (Build.VERSION.SDK_INT < 34) { promise.resolve(false); return }
            val i = android.content.Intent(
                android.provider.Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT,
                android.net.Uri.parse("package:" + reactApplicationContext.packageName),
            ).addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)
            reactApplicationContext.startActivity(i)
            promise.resolve(true)
        } catch (_: Throwable) { promise.resolve(false) }
    }
}
