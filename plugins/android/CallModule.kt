package com.vaultchat.app.calls

import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.media.Ringtone
import android.media.RingtoneManager
import android.os.Build
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.BaseActivityEventListener
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.modules.core.DeviceEventManagerModule
import com.google.firebase.messaging.FirebaseMessaging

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
 *   consumeDeclinedCall()                                       — read a decline
 *       made from the notification while the app was killed.
 *   consumePendingCallLog()                                     — rings that ended
 *       without the app (missed / declined), for the in-app call log.
 *   forgetAccount()                                             — sign-out.
 */
class CallModule(reactContext: ReactApplicationContext) : ReactContextBaseJavaModule(reactContext) {

    override fun getName() = "VaultCalls"

    // A notification tapped while the app is already running arrives as
    // onNewIntent, and React Native does not call setIntent() for it — so the
    // activity kept its original launch intent, getInitialCallIntent() saw
    // nothing and the tap only brought the app forward. Adopt the new intent
    // and tell JS to read it. The same goes for the ring notification and its
    // Answer button as for a message.
    private val tapListener = object : BaseActivityEventListener() {
        override fun onNewIntent(intent: Intent) = onTapIntent(intent)
    }

    private fun onTapIntent(intent: Intent) {
        val action = intent.getStringExtra("vc_action")
        if (action != "open_chat" && action != "incoming_call" && action != "answer" &&
            action != "open_calls" && action != "open_push") return
        reactApplicationContext.currentActivity?.intent = intent
        try {
            if (reactApplicationContext.hasActiveReactInstance()) {
                reactApplicationContext
                    .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                    .emit("vc_notification_tap", null)
            }
        } catch (_: Throwable) { /* JS also re-reads the intent on resume */ }
    }

    init { reactContext.addActivityEventListener(tapListener) }

    // Required on modules that emit events, or RN warns on every emit.
    @ReactMethod fun addListener(eventName: String) {}
    @ReactMethod fun removeListeners(count: Int) {}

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
        reactApplicationContext.getSharedPreferences(VaultCallMessagingService.PREFS, Context.MODE_PRIVATE)
            .edit().remove("ring_callId").apply()
    }

    /**
     * Let the ringing screen, and only that screen, show on top of the phone's
     * lock screen. The ring notification opens the app full-screen there, but the
     * activity stayed behind the keyguard. JS turns this off again before it
     * leaves the screen, so nothing else in the app is ever shown while locked.
     * `unlock`: the call was answered, so ask for the phone's PIN / fingerprint
     * now; the call connects meanwhile.
     */
    @ReactMethod
    fun setRingOverLockScreen(active: Boolean, unlock: Boolean) {
        val activity = reactApplicationContext.currentActivity ?: return
        activity.runOnUiThread {
            try {
                val km = reactApplicationContext.getSystemService(Context.KEYGUARD_SERVICE) as android.app.KeyguardManager
                if (unlock && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && km.isKeyguardLocked) {
                    km.requestDismissKeyguard(activity, null)
                }
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
                    activity.setShowWhenLocked(active)
                    activity.setTurnScreenOn(active)
                } else {
                    @Suppress("DEPRECATION")
                    val flags = android.view.WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or
                        android.view.WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON
                    if (active) activity.window.addFlags(flags) else activity.window.clearFlags(flags)
                }
            } catch (_: Throwable) {}
        }
    }

    /**
     * JS started (or stopped) ringing in its own incoming-call screen. While it
     * is, VaultCallMessagingService must not ring a second time on top of it.
     * The marker expires by itself so a crashed screen can never mute later calls.
     */
    @ReactMethod
    fun setInAppRinging(active: Boolean) {
        val prefs = reactApplicationContext.getSharedPreferences(VaultCallMessagingService.PREFS, Context.MODE_PRIVATE)
        if (active) {
            prefs.edit().putLong("inapp_ring_until", System.currentTimeMillis() + 60_000L).apply()
            // The push may have beaten the socket: take its ring down too.
            (reactApplicationContext.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager)
                .cancel(VaultCallMessagingService.INCOMING_NOTIF_ID)
        } else {
            prefs.edit().remove("inapp_ring_until").apply()
        }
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

    /** "callId|callerId|epochMs" of a decline made from the notification, once. */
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
        val json = prefs.getString(VaultCallMessagingService.KEY_PENDING_LOG, null)
        if (json != null) prefs.edit().remove(VaultCallMessagingService.KEY_PENDING_LOG).apply()
        promise.resolve(json)
    }

    /**
     * Sign-out: drop everything kept here for the account that is leaving — chat
     * names, the last caller, unread counts, rings not yet handed to JS. The
     * next account on this phone must not inherit them.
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
        val intent = reactApplicationContext.currentActivity?.intent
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
        // Missed-call notification, or a Shop Book / channel one: open that screen.
        if (action == "open_calls" || action == "open_push") {
            val map = Arguments.createMap()
            map.putString("action", action)
            map.putString("pushType", intent.getStringExtra("vc_push_type"))
            intent.removeExtra("vc_action")
            intent.removeExtra("vc_push_type")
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
}
