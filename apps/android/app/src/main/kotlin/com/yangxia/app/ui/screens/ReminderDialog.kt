package com.yangxia.app.ui.screens

import android.Manifest
import android.app.NotificationManager
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import com.yangxia.app.service.RelaxTimerService
import com.yangxia.app.ui.theme.YangXiaColors

private fun Context.appSettings(action: String) = Intent(action, Uri.fromParts("package", packageName, null))

@Composable
private fun SettingsButton(label: String, intent: Intent, fallback: String) {
    val context = LocalContext.current
    var unavailable by remember { mutableStateOf(false) }
    OutlinedButton(onClick = {
        unavailable = try {
            context.startActivity(intent)
            false
        } catch (_: ActivityNotFoundException) {
            true
        } catch (_: SecurityException) {
            true
        }
    }) { Text(label) }
    if (unavailable) Text(fallback, color = YangXiaColors.WarnInk)
}

@Composable
internal fun AlarmSettingsButton() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        SettingsButton(
            "闹钟和提醒设置",
            LocalContext.current.appSettings(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM),
            "打不开设置，请在系统设置里查找养夏的闹钟和提醒权限。",
        )
    }
}

@Composable
internal fun ReminderDialog(askedNotifications: Boolean, onAsk: () -> Unit, onClose: () -> Unit) {
    val context = LocalContext.current
    val manager = context.getSystemService(NotificationManager::class.java)
    var notifications by remember { mutableStateOf(manager.areNotificationsEnabled()) }
    var alarms by remember { mutableStateOf(RelaxTimerService.canScheduleEnd(context)) }
    val request = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) {
        notifications = manager.areNotificationsEnabled()
    }
    LifecycleEventEffect(Lifecycle.Event.ON_RESUME) {
        notifications = manager.areNotificationsEnabled()
        alarms = RelaxTimerService.canScheduleEnd(context)
    }
    AlertDialog(
        onDismissRequest = onClose,
        containerColor = YangXiaColors.Surface,
        title = { Text("跟练提醒") },
        text = {
            Column(
                Modifier.fillMaxWidth().verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text("可以先跳过，以后在连接页或设置里调整。")
                Text(if (notifications) "应用通知已开启" else "应用通知未开启", fontWeight = FontWeight.Bold)
                Text("展开跟练通知可暂停或继续，部分小米手机需长按通知。也可点通知回养夏操作。散步计时可在通知栏结束。")
                Text("跟练通知可能显示档案代号和课程名，请留意锁屏通知设置。")
                if (Build.VERSION.SDK_INT >= 33 && !notifications && !askedNotifications) {
                    Button(onClick = {
                        onAsk()
                        request.launch(Manifest.permission.POST_NOTIFICATIONS)
                    }) { Text("开启通知") }
                } else {
                    SettingsButton(
                        "通知设置",
                        Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                            .putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName),
                        "请在系统设置里打开养夏的通知设置。",
                    )
                }

                HorizontalDivider()
                Text(if (alarms) "散步可安排到点提醒" else "散步提醒可能延迟", fontWeight = FontWeight.Bold)
                if (!alarms) {
                    Text("允许“闹钟和提醒”，养夏就能为散步计时安排一次系统提醒。")
                    AlarmSettingsButton()
                }
                HorizontalDivider()
                Text("息屏与省电", fontWeight = FontWeight.Bold)
                Text("有些手机在息屏后会暂停养夏。先试一次。若播报中断或提醒延迟，可在应用信息里把养夏的省电策略改为“无限制”，这可能增加耗电。")
                SettingsButton(
                    "查看应用信息", context.appSettings(Settings.ACTION_APPLICATION_DETAILS_SETTINGS),
                    "请在系统设置的应用列表里找到养夏，查看电量或省电设置。",
                )
                SettingsButton(
                    "系统电池优化设置", Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS),
                    "请在系统设置里查找电池优化。",
                )
            }
        },
        confirmButton = { Button(onClick = onClose) { Text("继续使用") } },
    )
}
