package com.wavemusic.app

import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat

/**
 * Foreground service (type mediaPlayback) that keeps Wave alive with the screen
 * off: holds a partial wake lock and a low-latency Wi-Fi lock, and shows a
 * notification with Mute and Leave actions.
 */
class PlaybackService : Service() {
    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null
    private var title = "Wave Music"
    private var text = "Connecting…"
    private var muted = false

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                releaseLocks()
                ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
                stopSelf()
                return START_NOT_STICKY
            }
            ACTION_UPDATE -> {
                text = intent.getStringExtra("text") ?: text
                muted = intent.getBooleanExtra("muted", muted)
                (getSystemService(NOTIFICATION_SERVICE) as NotificationManager).notify(NOTIF_ID, build())
                return START_NOT_STICKY
            }
        }
        title = intent?.getStringExtra("title") ?: title
        text = intent?.getStringExtra("text") ?: text
        createChannel()
        val type = if (Build.VERSION.SDK_INT >= 29) ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK else 0
        ServiceCompat.startForeground(this, NOTIF_ID, build(), type)
        acquireLocks()
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        releaseLocks()
        super.onDestroy()
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        // The user swiped the app away: the Flutter engine is gone, so stop cleanly.
        sendBroadcast(Intent(ACTION_LEAVE).setPackage(packageName))
        releaseLocks()
        stopSelf()
    }

    private fun build(): Notification {
        val open = PendingIntent.getActivity(
            this, 0, packageManager.getLaunchIntentForPackage(packageName),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val leave = PendingIntent.getBroadcast(
            this, 1, Intent(ACTION_LEAVE).setPackage(packageName), PendingIntent.FLAG_IMMUTABLE,
        )
        val mute = PendingIntent.getBroadcast(
            this, 2, Intent(ACTION_MUTE).setPackage(packageName), PendingIntent.FLAG_IMMUTABLE,
        )
        return NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_wave)
            .setContentTitle(title)
            .setContentText(text)
            .setContentIntent(open)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setCategory(NotificationCompat.CATEGORY_TRANSPORT)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .addAction(0, if (muted) "Unmute" else "Mute", mute)
            .addAction(0, "Leave", leave)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .build()
    }

    private fun createChannel() {
        val nm = getSystemService(NOTIFICATION_SERVICE) as NotificationManager
        if (nm.getNotificationChannel(CHANNEL) == null) {
            nm.createNotificationChannel(
                NotificationChannel(CHANNEL, "Wave playback", NotificationManager.IMPORTANCE_LOW).apply {
                    description = "Shown while Wave Music is playing"
                    setShowBadge(false)
                },
            )
        }
    }

    @SuppressLint("WakelockTimeout")
    private fun acquireLocks() {
        if (wakeLock == null) {
            val pm = getSystemService(POWER_SERVICE) as PowerManager
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "WaveMusic:playback").apply {
                setReferenceCounted(false)
                acquire()
            }
        }
        if (wifiLock == null) {
            val wm = applicationContext.getSystemService(WIFI_SERVICE) as WifiManager
            @Suppress("DEPRECATION")
            val mode = if (Build.VERSION.SDK_INT >= 29) WifiManager.WIFI_MODE_FULL_LOW_LATENCY else WifiManager.WIFI_MODE_FULL_HIGH_PERF
            wifiLock = wm.createWifiLock(mode, "WaveMusic:wifi").apply {
                setReferenceCounted(false)
                acquire()
            }
        }
    }

    private fun releaseLocks() {
        wakeLock?.let { if (it.isHeld) it.release() }
        wakeLock = null
        wifiLock?.let { if (it.isHeld) it.release() }
        wifiLock = null
    }

    companion object {
        const val CHANNEL = "wave_playback"
        const val NOTIF_ID = 4242
        const val ACTION_STOP = "com.wavemusic.app.STOP"
        const val ACTION_UPDATE = "com.wavemusic.app.UPDATE"
        const val ACTION_LEAVE = "com.wavemusic.app.LEAVE"
        const val ACTION_MUTE = "com.wavemusic.app.MUTE"

        fun start(context: Context, title: String, text: String) {
            val i = Intent(context, PlaybackService::class.java).putExtra("title", title).putExtra("text", text)
            ContextCompat.startForegroundService(context, i)
        }

        fun update(context: Context, text: String, muted: Boolean) {
            val i = Intent(context, PlaybackService::class.java).setAction(ACTION_UPDATE)
                .putExtra("text", text).putExtra("muted", muted)
            try { context.startService(i) } catch (_: Exception) { /* service not running */ }
        }

        fun stop(context: Context) {
            try {
                context.startService(Intent(context, PlaybackService::class.java).setAction(ACTION_STOP))
            } catch (_: Exception) {
                context.stopService(Intent(context, PlaybackService::class.java))
            }
        }
    }
}
