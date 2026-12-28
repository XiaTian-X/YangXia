package com.yangxia.app.service

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import com.yangxia.app.R
import java.util.UUID

/** 只为正在试听的本地音轨提供息屏控制。不接收文件、档案、位置，也不接收外部播放命令。 */
class RelaxationPreviewService : Service() {
    companion object {
        private const val CHANNEL = "relaxation_preview"
        internal const val ID = 482
        private var lease: Lease? = null

        internal fun available(context: Context): Boolean = runCatching {
            val manager = context.getSystemService(NotificationManager::class.java)
            manager.areNotificationsEnabled() && manager.getNotificationChannel(CHANNEL)?.importance !=
                NotificationManager.IMPORTANCE_NONE
        }.getOrDefault(false)
    }

    /** 一次点击对应一个不透明句柄。旧通知、旧服务或迟到的启动命令均不能控制下一次播放。 */
    internal class Lease(private val context: Context, val turn: PreviewPlayback.Turn) {
        val key: Uri = Uri.parse("preview:" + UUID.randomUUID())
        var service: RelaxationPreviewService? = null

        fun request() {
            if (available(context)) {
                lease = this
                // 从可见页面请求，服务接到后才提升前台。若其间已取消，不为旧请求补发通知。
                val intent = Intent(context, RelaxationPreviewService::class.java).setData(key)
                if (runCatching { context.startService(intent) }.getOrNull() != null) return
                lease = null
            }
            turn.ready(background = false)
        }

        fun close() {
            if (lease !== this) return
            lease = null
            service?.apply {
                ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
                stopSelf()
            }
            service = null
        }
    }

    class Exit : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            val token = lease ?: return
            if (token.key == intent.data && token.turn.live) RelaxationPreview.exitFromNotification()
        }
    }

    override fun onBind(intent: Intent?) = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val token = lease
        if (token == null || token.key != intent?.data || !token.turn.live) {
            if (token?.service !== this) stopSelfResult(startId)
            return START_NOT_STICKY
        }

        val foreground = runCatching {
            val channel = NotificationChannel(CHANNEL, "放松试听", NotificationManager.IMPORTANCE_LOW).apply {
                setSound(null, null)
                enableVibration(false)
                setShowBadge(false)
            }
            getSystemService(NotificationManager::class.java).createNotificationChannel(channel)
            check(available(this))
            val quit = PendingIntent.getBroadcast(
                this, 0, Intent(this, Exit::class.java).setData(token.key), PendingIntent.FLAG_IMMUTABLE,
            )
            val notification = NotificationCompat.Builder(this, CHANNEL)
                .setSmallIcon(R.mipmap.ic_launcher)
                .setContentTitle("养夏 · 正在试听")
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .setSilent(true).setOnlyAlertOnce(true).setOngoing(true)
                .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
                .addAction(0, "退出试听", quit)
                .setDeleteIntent(quit)
                .build()
            startMediaPlaybackForeground(ID, notification)
            token.service = this
        }.isSuccess
        if (!foreground) {
            lease = null
            stopSelfResult(startId)
        }
        token.turn.ready(background = foreground)
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        lease?.takeIf { it.service === this }?.let {
            lease = null
            it.service = null
            it.turn.interrupted()
        }
        super.onDestroy()
    }
}
