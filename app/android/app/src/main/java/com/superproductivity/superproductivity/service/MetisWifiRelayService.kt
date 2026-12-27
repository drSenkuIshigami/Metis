package com.superproductivity.superproductivity.service

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.IBinder
import android.util.Log
import androidx.core.app.NotificationCompat
import com.superproductivity.plugins.webdavhttp.MetisPhoneWorkspace
import com.superproductivity.superproductivity.CapacitorMainActivity
import com.superproductivity.superproductivity.R

/**
 * Opt-in foreground service keeping the paired LAN Wi-Fi relay reachable while
 * Metis is backgrounded. Defaults OFF (see [ReminderReliabilityPrefs]) and
 * always exposes an immediate Stop action in its quiet ongoing notification.
 */
class MetisWifiRelayService : Service() {

    companion object {
        private const val TAG = "MetisWifiRelayService"
        private const val CHANNEL_ID = "metis_wifi_relay_channel"
        private const val NOTIFICATION_ID = 4401

        const val ACTION_START = "com.superproductivity.ACTION_START_WIFI_RELAY"
        const val ACTION_STOP = "com.superproductivity.ACTION_STOP_WIFI_RELAY"

        @Volatile
        var isRunning: Boolean = false
            private set

        @Volatile
        var isStartPending: Boolean = false
            private set

        fun start(context: Context) {
            val appContext = context.applicationContext
            if (isRunning) return
            val intent = Intent(appContext, MetisWifiRelayService::class.java).apply {
                action = ACTION_START
            }
            isStartPending = true
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    appContext.startForegroundService(intent)
                } else {
                    appContext.startService(intent)
                }
            } catch (e: Exception) {
                isStartPending = false
                Log.w(TAG, "Unable to start Wi-Fi relay service", e)
            }
        }

        fun stop(context: Context) {
            val appContext = context.applicationContext
            if (!isRunning && !isStartPending) return
            val intent = Intent(appContext, MetisWifiRelayService::class.java).apply {
                action = ACTION_STOP
            }
            try {
                if (isStartPending && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    appContext.startForegroundService(intent)
                } else {
                    appContext.startService(intent)
                }
            } catch (e: Exception) {
                Log.w(TAG, "Unable to stop Wi-Fi relay service", e)
            }
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        ensureChannel()
        val action = intent?.action

        // Always satisfy startForeground contract first when start was requested
        if (action == ACTION_STOP) {
            if (isStartPending) {
                try {
                    startForeground(NOTIFICATION_ID, buildNotification())
                } catch (_: Exception) {
                }
            }
            isStartPending = false
            isRunning = false
            MetisPhoneWorkspace.stopAllRelays(stopService = false)
            stopForeground(STOP_FOREGROUND_REMOVE)
            stopSelf(startId)
            return START_NOT_STICKY
        }

        isStartPending = false
        try {
            startForeground(NOTIFICATION_ID, buildNotification())
            isRunning = true
        } catch (e: Exception) {
            isRunning = false
            Log.w(TAG, "startForeground failed for Wi-Fi relay service", e)
            stopSelf(startId)
            return START_NOT_STICKY
        }

        if (!ReminderReliabilityPrefs.isKeepWifiRelayAlive(this) || !MetisPhoneWorkspace.hasActiveRelays()) {
            isRunning = false
            stopForeground(STOP_FOREGROUND_REMOVE)
            stopSelf(startId)
            return START_NOT_STICKY
        }

        return START_NOT_STICKY
    }

    override fun onDestroy() {
        isStartPending = false
        isRunning = false
        super.onDestroy()
    }

    private fun ensureChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val nm = getSystemService(NotificationManager::class.java) ?: return
        if (nm.getNotificationChannel(CHANNEL_ID) != null) return
        val channel = NotificationChannel(
            CHANNEL_ID,
            getString(R.string.wifi_relay_channel_name),
            NotificationManager.IMPORTANCE_LOW
        ).apply {
            description = getString(R.string.wifi_relay_channel_desc)
            setShowBadge(false)
        }
        nm.createNotificationChannel(channel)
    }

    private fun buildNotification(): Notification {
        val openIntent = Intent(this, CapacitorMainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val openPending = PendingIntent.getActivity(
            this, NOTIFICATION_ID, openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val stopIntent = Intent(this, MetisWifiRelayService::class.java).apply {
            action = ACTION_STOP
        }
        val stopPending = PendingIntent.getService(
            this, NOTIFICATION_ID + 1, stopIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_sync)
            .setContentTitle(getString(R.string.wifi_relay_notif_title))
            .setContentText(getString(R.string.wifi_relay_notif_text))
            .setOngoing(true)
            .setSilent(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setContentIntent(openPending)
            .addAction(0, getString(R.string.wifi_relay_stop), stopPending)
            .build()
    }
}
