package com.wavemusic.app

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.media.AudioAttributes
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.net.Uri
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.provider.Settings
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import io.flutter.embedding.engine.plugins.FlutterPlugin
import io.flutter.embedding.engine.plugins.activity.ActivityAware
import io.flutter.embedding.engine.plugins.activity.ActivityPluginBinding
import io.flutter.plugin.common.BasicMessageChannel
import io.flutter.plugin.common.BinaryCodec
import io.flutter.plugin.common.EventChannel
import io.flutter.plugin.common.MethodChannel
import java.nio.ByteBuffer

/**
 * Channels:
 *  - wave/frames   (binary, background task queue): audio frames -> C++ engine, zero copy
 *  - wave/audio    (method, background task queue): engine control + stats
 *  - wave/platform (method, main thread): foreground service, battery, multicast lock
 *  - wave/events   (event): notification actions, audio focus, route changes -> Dart
 */
class WaveAudioPlugin : FlutterPlugin, ActivityAware {
    private lateinit var context: Context
    private var activity: Activity? = null
    private var framesChannel: BasicMessageChannel<ByteBuffer>? = null
    private var audioChannel: MethodChannel? = null
    private var platformChannel: MethodChannel? = null
    private var eventChannel: EventChannel? = null
    private var events: EventChannel.EventSink? = null
    private val main = Handler(Looper.getMainLooper())
    private var multicastLock: WifiManager.MulticastLock? = null
    private var focusRequest: AudioFocusRequest? = null
    private var deviceCallback: AudioDeviceCallback? = null
    private val stats = DoubleArray(8)

    private val actionReceiver = object : BroadcastReceiver() {
        override fun onReceive(c: Context, intent: Intent) {
            when (intent.action) {
                PlaybackService.ACTION_LEAVE -> emit("leave")
                PlaybackService.ACTION_MUTE -> emit("toggleMute")
            }
        }
    }

    override fun onAttachedToEngine(binding: FlutterPlugin.FlutterPluginBinding) {
        context = binding.applicationContext
        val messenger = binding.binaryMessenger
        val queue = messenger.makeBackgroundTaskQueue()

        framesChannel = BasicMessageChannel(messenger, "wave/frames", BinaryCodec.INSTANCE_DIRECT, queue).also {
            it.setMessageHandler { message, reply ->
                if (message != null) NativeEngine.nativeEnqueue(message, message.remaining())
                reply.reply(null)
            }
        }

        audioChannel = MethodChannel(messenger, "wave/audio", io.flutter.plugin.common.StandardMethodCodec.INSTANCE, queue).also {
            it.setMethodCallHandler { call, result ->
                when (call.method) {
                    "start" -> { requestFocus(); watchRoutes(); result.success(NativeEngine.nativeStart()) }
                    "stop" -> { NativeEngine.nativeStop(); abandonFocus(); unwatchRoutes(); result.success(null) }
                    "setVolume" -> { NativeEngine.nativeSetVolume((call.arguments as Number).toFloat()); result.success(null) }
                    "setMuted" -> { NativeEngine.nativeSetMuted(call.arguments as Boolean); result.success(null) }
                    "setDelay" -> { NativeEngine.nativeSetDelay((call.arguments as Number).toDouble()); result.success(null) }
                    "setLatency" -> { NativeEngine.nativeSetLatency((call.arguments as Number).toDouble()); result.success(null) }
                    "setClockOffset" -> { NativeEngine.nativeSetClockOffset((call.arguments as Number).toDouble()); result.success(null) }
                    "resync" -> { NativeEngine.nativeResync(); result.success(null) }
                    "getOutputLatencyMs" -> result.success(NativeEngine.nativeOutputLatencyMs())
                    "getStats" -> {
                        NativeEngine.nativeStats(stats)
                        result.success(mapOf(
                            "bufferMs" to stats[0], "droppedFrames" to stats[1].toInt(), "underruns" to stats[2].toInt(),
                            "outputLatencyMs" to stats[3], "syncErrorMs" to stats[4], "rate" to stats[5],
                            "framesReceived" to stats[6].toInt(), "playing" to (stats[7] > 0.5),
                        ))
                    }
                    else -> result.notImplemented()
                }
            }
        }

        platformChannel = MethodChannel(messenger, "wave/platform").also {
            it.setMethodCallHandler { call, result ->
                when (call.method) {
                    "startBackground" -> {
                        askNotificationPermission()
                        val args = call.arguments as Map<*, *>
                        PlaybackService.start(context, args["title"] as String, args["text"] as String)
                        result.success(null)
                    }
                    "updateNotification" -> {
                        val args = call.arguments as Map<*, *>
                        PlaybackService.update(context, args["text"] as String, args["muted"] as Boolean)
                        result.success(null)
                    }
                    "stopBackground" -> { PlaybackService.stop(context); result.success(null) }
                    "isBatteryExempt" -> {
                        val pm = context.getSystemService(Context.POWER_SERVICE) as PowerManager
                        result.success(pm.isIgnoringBatteryOptimizations(context.packageName))
                    }
                    "requestBatteryExemption" -> { requestBatteryExemption(); result.success(null) }
                    "acquireMulticast" -> { acquireMulticast(); result.success(null) }
                    "releaseMulticast" -> { multicastLock?.let { l -> if (l.isHeld) l.release() }; result.success(null) }
                    "deviceModel" -> result.success("${Build.MANUFACTURER.replaceFirstChar { c -> c.uppercase() }} ${Build.MODEL}".take(40))
                    else -> result.notImplemented()
                }
            }
        }

        eventChannel = EventChannel(messenger, "wave/events").also {
            it.setStreamHandler(object : EventChannel.StreamHandler {
                override fun onListen(arguments: Any?, sink: EventChannel.EventSink) { events = sink }
                override fun onCancel(arguments: Any?) { events = null }
            })
        }

        val filter = IntentFilter().apply {
            addAction(PlaybackService.ACTION_LEAVE)
            addAction(PlaybackService.ACTION_MUTE)
        }
        ContextCompat.registerReceiver(context, actionReceiver, filter, ContextCompat.RECEIVER_NOT_EXPORTED)
    }

    override fun onDetachedFromEngine(binding: FlutterPlugin.FlutterPluginBinding) {
        try { context.unregisterReceiver(actionReceiver) } catch (_: Exception) {}
        framesChannel?.setMessageHandler(null)
        audioChannel?.setMethodCallHandler(null)
        platformChannel?.setMethodCallHandler(null)
        eventChannel?.setStreamHandler(null)
        NativeEngine.nativeStop()
        PlaybackService.stop(context)
    }

    private fun emit(event: String, extra: Map<String, Any?> = emptyMap()) {
        main.post { events?.success(mapOf("event" to event) + extra) }
    }

    // ---------------------------------------------------------------- audio focus

    private val focusListener = AudioManager.OnAudioFocusChangeListener { change ->
        when (change) {
            AudioManager.AUDIOFOCUS_LOSS -> emit("focusLost")
            AudioManager.AUDIOFOCUS_LOSS_TRANSIENT -> NativeEngine.nativeSetMuted(true) // phone call: silence, keep timeline
            AudioManager.AUDIOFOCUS_GAIN -> { emit("focusGained"); NativeEngine.nativeResync() }
        }
    }

    private fun requestFocus() {
        val am = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
        val req = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
            .setAudioAttributes(
                AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA)
                    .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC).build(),
            )
            .setWillPauseWhenDucked(false)
            .setOnAudioFocusChangeListener(focusListener, main)
            .build()
        focusRequest = req
        am.requestAudioFocus(req)
    }

    private fun abandonFocus() {
        val am = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
        focusRequest?.let { am.abandonAudioFocusRequest(it) }
        focusRequest = null
    }

    /** Bluetooth/wired changes alter output latency; the engine re-measures and we resync. */
    private fun watchRoutes() {
        val am = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
        if (deviceCallback != null) return
        val cb = object : AudioDeviceCallback() {
            override fun onAudioDevicesAdded(added: Array<out AudioDeviceInfo>) { main.postDelayed({ emit("routeChanged") }, 800) }
            override fun onAudioDevicesRemoved(removed: Array<out AudioDeviceInfo>) { main.postDelayed({ emit("routeChanged") }, 800) }
        }
        deviceCallback = cb
        am.registerAudioDeviceCallback(cb, main)
    }

    private fun unwatchRoutes() {
        val am = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
        deviceCallback?.let { am.unregisterAudioDeviceCallback(it) }
        deviceCallback = null
    }

    // ---------------------------------------------------------------- misc platform

    private fun acquireMulticast() {
        val wm = context.applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
        val lock = multicastLock ?: wm.createMulticastLock("wave-mdns").also { it.setReferenceCounted(false); multicastLock = it }
        if (!lock.isHeld) lock.acquire()
    }

    @SuppressLint("BatteryLife")
    private fun requestBatteryExemption() {
        val pm = context.getSystemService(Context.POWER_SERVICE) as PowerManager
        if (pm.isIgnoringBatteryOptimizations(context.packageName)) return
        val intent = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:${context.packageName}"))
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        try {
            context.startActivity(intent)
        } catch (_: Exception) {
            context.startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        }
    }

    private fun askNotificationPermission() {
        val act = activity ?: return
        if (Build.VERSION.SDK_INT >= 33 &&
            ContextCompat.checkSelfPermission(act, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            ActivityCompat.requestPermissions(act, arrayOf(Manifest.permission.POST_NOTIFICATIONS), 4711)
        }
    }

    override fun onAttachedToActivity(binding: ActivityPluginBinding) { activity = binding.activity }
    override fun onDetachedFromActivityForConfigChanges() { activity = null }
    override fun onReattachedToActivityForConfigChanges(binding: ActivityPluginBinding) { activity = binding.activity }
    override fun onDetachedFromActivity() { activity = null }
}
