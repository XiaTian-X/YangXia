package com.yangxia.app

import android.content.Intent
import android.os.Bundle
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.viewModels
import androidx.core.view.WindowCompat
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.repeatOnLifecycle
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.launch
import com.yangxia.app.ui.screens.ReminderDialog
import com.yangxia.app.ui.screens.equipmentToggle
import androidx.compose.ui.Modifier
import com.yangxia.app.network.serverBase
import com.yangxia.app.ui.screens.HttpTrustDialog
import com.yangxia.app.service.WorkoutPlaybackBus
import com.yangxia.app.service.WorkoutSessionState
import com.yangxia.app.security.ownerOrNull
import com.yangxia.app.security.sameAccess
import com.yangxia.app.day.canPlay
import com.yangxia.app.day.hasFollowList
import com.yangxia.app.day.circuitNotice
import com.yangxia.app.day.displayFollowItems
import com.yangxia.app.day.CHECK_FOLLOW
import com.yangxia.app.day.checkEnvelope
import com.yangxia.app.day.sameGroup
import com.yangxia.app.day.seniorPolicy
import com.yangxia.app.ui.AppScreen
import com.yangxia.app.data.voiceScope
import com.yangxia.app.ui.AppViewModel
import com.yangxia.app.ui.canListenHere
import com.yangxia.app.ui.screens.RelaxationPreviewScreen
import com.yangxia.app.ui.practiceTime
import com.yangxia.app.ui.screens.ConnectScreen
import com.yangxia.app.ui.screens.CheckingLoginScreen
import com.yangxia.app.ui.screens.ConsentScreen
import com.yangxia.app.ui.screens.pendingDates
import com.yangxia.app.ui.screens.receiptText
import com.yangxia.app.ui.screens.showScheduleNotice
import com.yangxia.app.ui.screens.holdsCollection
import com.yangxia.app.storage.LocalCollection
import com.yangxia.app.ui.screens.LostScreen
import com.yangxia.app.ui.screens.SettingsScreen
import com.yangxia.app.ui.screens.SummaryScreen
import com.yangxia.app.ui.screens.TodayScreen
import com.yangxia.app.ui.screens.UpgradeScreen
import com.yangxia.app.ui.screens.WorkoutScreen
import com.yangxia.app.ui.theme.YangXiaTheme
import java.time.Instant

internal fun WorkoutSessionState.previousTrainingDate(now: Instant = Instant.now()): String? =
    practiceTime(startedAtIso, originalTimezone, now)?.takeIf { it.day != it.today }?.day?.toString()

class MainActivity : ComponentActivity() {

    private val vm: AppViewModel by viewModels()
    private val qrLauncher = PairScanLauncher(this) { vm.finishScan(it) }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        // 仅在首次冷启动时消费 Deep Link，避免横竖屏切换重建重复触发
        if (savedInstanceState == null) {
            intent?.dataString?.let { raw ->
                intent?.data = null
                vm.handleDeepLink(raw)
            }
        }

        setContent {
            YangXiaTheme {
                val currentScreen by vm.screen.collectAsState()
                val creds by vm.creds.collectAsState()
                val profiles by vm.profiles.collectAsState()
                val courses by vm.courses.collectAsState()
                val day by vm.dayScreen.collectAsState()
                val weekGuide by vm.repo.review.collectAsState()
                val offline by vm.repo.offline.collectAsState()
                val pendingSessions by vm.pendingSessions.collectAsState()
                val pendingDays by vm.pendingDays.collectAsState()
                val receipts by vm.repo.receipts.collectAsState()
                val uploadCount by vm.uploadCount.collectAsState()
                val scheduleNotice by vm.repo.scheduleNotice.collectAsState()
                val access by vm.repo.access.collectAsState()
                val limits by vm.collectionLimits.collectAsState()
                val clockSkew by vm.clockSkewAlert.collectAsState()
                val devicePrefs by vm.devicePrefs.collectAsState()
                val shortSetting by vm.shortSetting.collectAsState()
                val voiceSetting by vm.voiceSetting.collectAsState()
                val playbackEditor by vm.playbackEditor.collectAsState()
                val sampleError by vm.sampleError.collectAsState()
                val workoutState by vm.workoutState.collectAsState()
                val manualSets = rememberSaveable(workoutState.startEventId) { mutableIntStateOf(workoutState.manualSets) }
                LaunchedEffect(workoutState.startEventId, workoutState.manualSets) {
                    if (workoutState.manualSets > manualSets.intValue) manualSets.intValue = workoutState.manualSets
                }
                LaunchedEffect(workoutState.startEventId, manualSets.intValue) {
                    if (workoutState.startEventId.isNotBlank() && manualSets.intValue != workoutState.manualSets) {
                        WorkoutPlaybackBus.updateManualSets(this@MainActivity, workoutState.startEventId, manualSets.intValue)
                    }
                }
                val motionRawMap by vm.motionRawMap.collectAsState()
                val motionMetaMap by vm.motionMetaMap.collectAsState()
                val summarySets by vm.summarySetsDone.collectAsState()
                val gripPrompt by vm.gripPrompt.collectAsState()
                val busy by vm.busy.collectAsState()
                val error by vm.error.collectAsState()
                val message by vm.message.collectAsState()
                val dlDialog by vm.deepLinkDialog.collectAsState()
                val focusCourseId by vm.focusCourseId.collectAsState()
                val revertibleItems by vm.revertibleItems.collectAsState()
                val activeConsent by vm.activeConsent.collectAsState()
                val consentView by vm.consentView.collectAsState()
                val settingsConsent by vm.settingsConsent.collectAsState()
                val settingsRead by vm.settingsRead.collectAsState()
                val withdrawLeft by vm.withdrawLeft.collectAsState()
                val withdrawalCount by vm.withdrawalCount.collectAsState()
                val upgradeMin by vm.upgradeMin.collectAsState()
                val lostKind by vm.lostKind.collectAsState()
                val problem by vm.repo.tokenStore.problem.collectAsState()
                val httpTrust by vm.repo.httpTrust.state.collectAsState()
                val review by vm.httpReview.collectAsState()
                val pendingTotal by vm.pendingTotal.collectAsState()
                // 锁定信号先于导航到达时直接遮住旧内容。保留本人刚结束的这一节总结。
                val storageLocked = problem != null || lostKind == "storage"
                val screen = when {
                    !storageLocked || currentScreen == AppScreen.SUMMARY -> currentScreen
                    currentScreen == AppScreen.CHECKING || currentScreen == AppScreen.WORKOUT -> AppScreen.CHECKING
                    else -> AppScreen.LOST
                }

                var tailscale by remember(screen) {
                    mutableStateOf((screen == AppScreen.CONNECT || screen == AppScreen.SETTINGS) &&
                        vm.repo.tokenStore.isAllowTailscaleCleartext())
                }
                val toggleTailscale: (Boolean) -> Unit = {
                    vm.setAllowTailscale(it)
                    tailscale = vm.repo.tokenStore.isAllowTailscaleCleartext()
                }

                // 跟练页与未处理的练完总结页上侧滑返回只退回桌面，不销毁当前 Activity 或丢失未保存的总结。
                BackHandler(enabled = screen == AppScreen.WORKOUT || screen == AppScreen.SUMMARY) {
                    moveTaskToBack(true)
                }

                // 跟练界面保持屏幕常亮并切深色状态栏图标，离开后恢复浅色暖纸状态栏图标
                LaunchedEffect(screen) {
                    val controller = WindowCompat.getInsetsController(window, window.decorView)
                    if (screen == AppScreen.WORKOUT) {
                        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                        controller.isAppearanceLightStatusBars = false
                    } else {
                        window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                        controller.isAppearanceLightStatusBars = true
                    }
                }

                val activeProfile = profiles.firstOrNull {
                    it.profileId == devicePrefs.activeProfileId.ifBlank { creds?.boundProfileId.orEmpty() }
                } ?: profiles.firstOrNull()
                // 页面、账号和队列是分别订阅的。切换期间也不展示上一档或旧授权的开练时段。
                val activeOwner = activeProfile?.let { creds?.ownerOrNull(it.profileId) }
                val authorizedId = activeProfile?.profileId?.takeIf { id ->
                    creds?.let { access?.sameAccess(it, id) } == true && (activeConsent.first.required?.profileId ?: id) == id
                }
                val ownSessions = pendingSessions.filter { it.profileId == authorizedId && it.owner == activeOwner }
                val collection = remember(limits, authorizedId, activeOwner) {
                    if (authorizedId == null || activeOwner == null) LocalCollection.CHECKING
                    else limits?.forOwner(authorizedId, activeOwner) ?: LocalCollection.CHECKING
                }
                val online = shortSetting?.takeIf { (key, _) ->
                    key.profileId == activeProfile?.profileId && key == creds?.voiceScope(key.profileId) && collection == LocalCollection.OPEN
                }?.second
                val collectionHeld = collection != LocalCollection.OPEN || activeConsent.first.required.holdsCollection()
                val update = online?.update(devicePrefs.shortTimbre)?.takeUnless { collectionHeld || devicePrefs.forceOfflineVoice }
                val uploadMessage = if (collectionHeld) null else uploadCount?.forOwner(authorizedId, activeOwner)
                val details = authorizedId?.takeUnless { collectionHeld }?.let { receiptText(receipts, it, activeOwner) }
                val localDay = day.view?.takeIf { it.profileId == authorizedId && it.cache.owner == activeOwner }
                val isOffline = activeProfile?.profileId in offline || creds?.let { !httpTrust.allows(it.serverUrl) } == true
                val listening by vm.listening.collectAsState()
                val mayListen = screen == AppScreen.TODAY && !collectionHeld && review == null &&
                    dlDialog == null && withdrawLeft == null && !storageLocked && activeConsent.first.required == null &&
                    activeConsent.first.firstLook == null && localDay?.canListenHere(activeProfile, creds) == true
                listening?.let { visit ->
                    if (mayListen && visit.identity == localDay?.identity) {
                        val exit = { vm.endListening(visit) }
                        // 仅覆盖今天页，保留原选中时段及未采用的输入。进程重建时不会自动进入。
                        androidx.compose.ui.window.Dialog(
                            onDismissRequest = exit,
                            properties = androidx.compose.ui.window.DialogProperties(
                                dismissOnClickOutside = false, usePlatformDefaultWidth = false,
                            ),
                        ) {
                            RelaxationPreviewScreen(visit.key, null, exit)
                        }
                    } else LaunchedEffect(visit) { vm.endListening(visit) }
                }

                // 补传失败不隐藏已核实归属的队列。切档、过期、失权或待确认时不显示原档数量。
                val entryForActive = activeProfile?.takeIf { !collectionHeld && activeConsent.first.firstLook == null }?.let {
                    day.entry?.forProfile(creds, it.profileId, android.os.SystemClock.elapsedRealtime())
                }
                val prefs = vm.repo.prefsStore
                val reminder by prefs.reminderSetup.collectAsState(initial = null)
                var openReminders by rememberSaveable { mutableStateOf(false) }
                LaunchedEffect(storageLocked) { if (storageLocked) openReminders = false }
                val firstVisit = screen == AppScreen.CONNECT ||
                    (screen == AppScreen.TODAY && !collectionHeld && activeConsent.first.required == null && !WorkoutPlaybackBus.isActiveWorkout())
                val manualVisit = openReminders && (screen == AppScreen.CONNECT || screen == AppScreen.SETTINGS)
                if (!storageLocked && review == null && dlDialog == null && withdrawLeft == null &&
                    (manualVisit || (firstVisit && reminder?.seen == false))) {
                    ReminderDialog(
                        askedNotifications = reminder?.askedNotifications == true,
                        onAsk = { vm.viewModelScope.launch { prefs.markNotificationAsked() } },
                        onClose = {
                            openReminders = false
                            vm.viewModelScope.launch { prefs.finishReminderSetup() }
                        },
                    )
                }

                Box(modifier = Modifier.fillMaxSize().safeDrawingPadding()) {
                    when (screen) {
                        AppScreen.CHECKING -> CheckingLoginScreen()
                        AppScreen.CONNECT -> ConnectScreen(
                            form = vm.connection,
                            trust = httpTrust,
                            onReviewHttp = vm::reviewHttp,
                            allowTailscale = tailscale,
                            busy = busy,
                            error = error,
                            message = message,
                            onToggleTailscale = toggleTailscale,
                            onOpenReminders = { openReminders = true },
                            onLoginPassword = { url, user, pw -> vm.loginWithPassword(url, user, pw) },
                            onLoginPairCode = { url, code -> vm.loginWithPairCode(url, code) },
                            onRequestQrScan = {
                                if (vm.beginScan()) {
                                    try { qrLauncher.launch() } catch (_: RuntimeException) { vm.finishScan("") }
                                }
                            },
                        )

                        AppScreen.TODAY -> TodayScreen(
                            voiceUpdate = update?.let { if (it.timbre == "male") "男声口令有更新" else "女声口令有更新" },
                            dismissVoiceUpdate = { update?.let { vm.shortAction(it, com.yangxia.app.data.OnlineShortAction.DISMISS) } },
                            profiles = profiles,
                            activeProfile = activeProfile,
                            isMobileBound = creds?.sessionKind == "mobile_bound",
                            courses = courses,
                            pendingSessions = ownSessions,
                            clockSkewAlert = clockSkew?.takeIf { it.profileId == authorizedId && it.owner == activeOwner },
                            busy = busy,
                            error = error,
                            message = message?.takeUnless { text ->
                                val saved = vm.dayWrites.justSaved
                                saved != null && saved.receipt == text &&
                                    (activeProfile?.profileId != saved.profileId || activeOwner != saved.owner)
                            } ?: uploadMessage?.takeIf { details == null },
                            onSelectProfile = { vm.switchProfile(it) },
                            onRefresh = { vm.refreshAll() },
                            onSyncPending = { vm.syncPendingNow() },
                            onOpenSettings = { vm.openSettings() },
                            focusCourseId = focusCourseId,
                            entryAction = entryForActive.takeUnless { busy || error != null },
                            dayActions = com.yangxia.app.ui.screens.DayActions(
                                day.copy(view = localDay, pendingDayCount = if (entryForActive != null) day.pendingDayCount else 0),
                                vm.repo.dayRules, vm::saveDay, vm::answerDay, vm::startCourse, vm::syncPendingNow, vm::prepareCourse,
                                isOffline,
                                vm::appendSafety, vm.repo::requireDay, vm.repo::watchCalendar, writes = vm.dayWrites,
                                activity = vm::activityAction, webAddress = creds?.serverUrl.orEmpty(),
                                reload = { vm.refreshAll() },
                                reviewWeek = if (busy || error != null || activeConsent.first.firstLook != null ||
                                    activeConsent.first.required != null || entryForActive != null) null
                                    else weekGuide?.forProfile(creds, activeProfile, day.view, android.os.SystemClock.elapsedRealtime()),
                                webAccount = creds?.username.orEmpty(),
                                preview = if (mayListen && localDay != null && applicationInfo.flags and
                                    android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE != 0)
                                    ({ slot -> vm.beginListening(localDay, slot) }) else null,
                                listening = listening.takeIf { mayListen },
                                lessonVolume = devicePrefs.voiceVol, forceOfflineVoice = devicePrefs.forceOfflineVoice,
                                speechPlan = vm::speechPlan, speechDevice = devicePrefs,
                                scheduleNotice = scheduleNotice?.takeIf {
                                    !busy && error == null && localDay?.showScheduleNotice(it, isOffline) == true
                                },
                            ),
                            localCollection = collection,
                            pendingNotice = authorizedId?.let { pendingDates(pendingDays, it, activeOwner) },
                            receiptNotice = details?.let { listOfNotNull(it, uploadMessage).joinToString("\n") },
                            firstLook = activeConsent.first.firstLook.takeIf { authorizedId != null },
                            consentRequired = activeConsent.first.required,
                            suggestConsent = activeConsent.second,
                            onOpenConsent = { vm.openConsent() },
                            onSuggestLater = { vm.suggestLater() },
                            onOpenSuggested = { vm.openSuggested() },
                        )

                        AppScreen.WORKOUT -> WorkoutScreen(
                            state = workoutState,
                            motionRawMap = motionRawMap,
                            motionMetaMap = motionMetaMap,
                            onTogglePause = equipmentToggle(workoutState),
                            onPrevStage = { WorkoutPlaybackBus.jumpStage(this@MainActivity, -1) },
                            onNextStage = { WorkoutPlaybackBus.jumpStage(this@MainActivity, +1) },
                            onFinish = { vm.finishWorkoutEarly() },
                            onGripStop = vm::stopForGrip,
                            manualSets = manualSets,
                        )

                        AppScreen.SUMMARY -> {
                            val c = workoutState.course
                            val draft = vm.summaryFor(workoutState)
                            if (c != null && draft != null) {
                                val current = day.view?.takeIf { view ->
                                    !storageLocked && view.profileId == workoutState.profileId && view.cache.owner == workoutState.originalOwner && courses.any { row ->
                                        row.profileId == workoutState.profileId && row.status == "active" &&
                                            row.courseRecordId == workoutState.courseRecordId &&
                                            row.snapshotHash == workoutState.courseSnapshotHash &&
                                            view.canPlay(row, workoutState.startEventId)
                                    }
                                }
                                // 播放服务已结束，保存前的手动项和继续按钮仍须响应新暂停或撤课。
                                if (current?.state?.calendar != null) {
                                    LaunchedEffect(current.profileId, current.cache.owner) {
                                        lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
                                            vm.repo.watchCalendar(current.profileId)
                                        }
                                    }
                                }
                                // 进入总结后仍可能跨日。定期按开练时区核对，首次跨日后不因回拨恢复继续按钮。
                                val time by androidx.compose.runtime.produceState(
                                    practiceTime(workoutState.startedAtIso, workoutState.originalTimezone), draft,
                                ) {
                                    while (true) {
                                        val next = practiceTime(workoutState.startedAtIso, workoutState.originalTimezone)
                                        if (next != null && next.day != next.today) draft.leftTrainingDay = true
                                        value = next
                                        kotlinx.coroutines.delay(1000)
                                    }
                                }
                                val previousDate = time?.takeIf { it.day != it.today || draft.leftTrainingDay }?.day?.toString()
                                val (envelope, next, followKnown) = remember(current, courses, workoutState.courseRecordId, workoutState.courseSnapshotHash) {
                                    val row = courses.firstOrNull {
                                        it.profileId == current?.profileId && it.courseRecordId == workoutState.courseRecordId &&
                                            it.snapshotHash == workoutState.courseSnapshotHash && it.status == "active"
                                    }
                                    if (row == null || current == null) Triple(null, null, false)
                                    else {
                                        val here = runCatching { checkEnvelope(row, courses, current.spec) }.getOrNull()
                                        val later = if (here == null || row.part >= row.parts) null else courses.singleOrNull {
                                            it.status == "active" && it.sameGroup(row) && it.part == row.part + 1
                                        }?.let { runCatching { checkEnvelope(it, courses, current.spec) }.getOrNull() }
                                        // 旧包可能没有随课另做清单。解码得到的空列表不能证明全做完了。
                                        val known = here != null && row.hasFollowList() && here.circuitNotice(row = row) != CHECK_FOLLOW
                                        Triple(here, later, known)
                                    }
                                }
                                SummaryScreen(
                                    draft = draft,
                                    error = error,
                                    profileCode = if (storageLocked) "本次练习" else workoutState.profileCode,
                                    trainingDate = previousDate,
                                    timeLabel = time?.heading ?: "原训练日期待核对，保存后请联网刷新。",
                                    followItems = envelope?.displayFollowItems(followKnown).orEmpty(),
                                    followKnown = followKnown,
                                    course = c,
                                    initialSetsDone = summarySets,
                                    manualSets = manualSets.takeIf { current != null },
                                    balancePolicy = current?.seniorPolicy(c)?.retaining(workoutState.supervision),
                                    stopReason = listOfNotNull(
                                        workoutState.stopReason,
                                        if (storageLocked) "本机登录信息暂时不可用。请保存这次记录，恢复登录后再同步。" else null,
                                        if (time == null) "无法核对开练日期，先保存实际练习，不继续原课。" else null,
                                    ).takeIf { it.isNotEmpty() }?.joinToString("\n"),
                                    gripText = if (current == null) null else workoutState.remainingGripText(),
                                    gripPrompt = if (current == null) null else gripPrompt,
                                    onAdvanceGrip = vm::advanceGrip,
                                    onCloseGrip = vm::closeGrip,
                                    onSymptom = { vm.recordSymptom(draft, it) },
                                    busy = busy,
                                    elapsedSec = workoutState.plan?.timeline?.let { com.yangxia.app.player.LiveViewMath.playedSeconds(it, workoutState.playedEventIndices) } ?: 0.0,
                                    revertible = revertibleItems,
                                    onSubmit = { syms, feel, note, perItem -> vm.submitSummary(syms, feel, note, perItem, draft = draft) },
                                    onDiscard = { vm.discardSummary(draft) },
                                    nextPartMinutes = next?.minutes,
                                    endedEarly = workoutState.plan?.timeline?.let { workoutState.early || workoutState.elapsedSec < it.totalDuration - 0.5 } ?: false,
                                    nextPartAsks = next != null,
                                    onSubmitAndContinue = if (next == null || workoutState.gripStopped || workoutState.endedAtIso == null) null
                                        else { syms, feel, note, perItem -> vm.submitSummary(syms, feel, note, perItem, continueNextPart = true, draft = draft) },
                                )
                            } else {
                                LaunchedEffect(workoutState.startEventId) {
                                    if (vm.screen.value == AppScreen.SUMMARY && vm.summaryFor(vm.workoutState.value) == null) vm.backToToday()
                                }
                            }
                        }

                        AppScreen.SETTINGS -> SettingsScreen(
                            voiceSetting = voiceSetting?.takeIf {
                                it.profileId == activeProfile?.profileId && it.scope == creds?.voiceScope(it.profileId)?.key
                            },
                            onUseRecording = vm::useRecording,
                            onlineShort = online.takeUnless { collectionHeld },
                            onOnlineShort = vm::shortAction,
                            placeView = day.view?.takeIf { it.profileId == activeProfile?.profileId && it.spec.age in setOf("a13","a18","a40") },
                            serverUrl = serverBase(creds?.serverUrl.orEmpty()) ?: "地址格式无效",
                            trust = httpTrust,
                            onReviewHttp = vm::reviewHttp,
                            profileCode = activeProfile?.code,
                            playbackEditor = playbackEditor?.takeIf { it.profileId == activeProfile?.profileId },
                            sampleError = sampleError,
                            pendingSessionCount = withdrawalCount?.takeIf { it.first == authorizedId && it.second == activeOwner }?.third ?: 0,
                            withdrawalPending = collection == LocalCollection.WITHDRAWAL_PENDING,
                            allowTailscale = tailscale,
                            devicePrefs = devicePrefs,
                            busy = busy,
                            message = message,
                            error = error,
                            onBack = { vm.backToToday() },
                            onToggleTailscale = toggleTailscale,
                            onUpdateDevicePrefs = { vm.updateDevicePrefs(it) },
                            onStopSample = vm::stopVoiceSample,
                            onTestOfflineVoice = { vm.testOfflineVoiceSample() },
                            onOpenReminders = { openReminders = true },
                            onLogout = { vm.logout() },
                            consent = settingsConsent?.takeIf { it.profileId == authorizedId && collection != LocalCollection.WITHDRAWAL_PENDING },
                            consentRead = settingsRead?.takeIf { it.profileId == authorizedId },
                            onRetryConsent = vm::retrySettingsConsent,
                            assistantUpdate = activeConsent.first.suggested?.takeIf {
                                it.profileId == authorizedId && activeConsent.first.required == null
                            },
                            onOpenSuggested = vm::openSuggested,
                            changeNotice = {
                                val account = creds
                                val target = activeProfile
                                if (account != null && target != null) {
                                    com.yangxia.app.ui.screens.ChangeNoticeButton(vm.repo, account, target.profileId, target.code)
                                }
                            },
                            onReadConsent = { vm.readConsent() },
                            onMenuConsent = { vm.openMenuConsent() },
                            onWithdraw = { vm.withdraw() },
                            onReconfirm = { vm.backToToday(); vm.openConsent() },
                            withdrawLeft = withdrawLeft?.pending?.count,
                            onWithdrawForce = withdrawLeft.let { dialog -> { if (dialog != null) vm.withdraw(dialog) } },
                            onWithdrawCancel = { vm.cancelWithdraw() },
                            totalPending = pendingTotal,
                            connection = creds?.username?.let { "账号 $it" } ?: "扫码绑定，仅此档案",
                        )

                        AppScreen.CONSENT -> {
                            val v = consentView
                            if (v != null) {
                                ConsentScreen(
                                    profileId = v.profileId,
                                    profileCode = v.profileCode, step = v.steps[v.index], index = v.index, total = v.steps.size,
                                    mode = v.mode, big = v.big, busy = busy, error = error, firstRecord = v.firstRecord,
                                    assistantUpdate = v.assistantUpdate, returnToSettings = v.backTo == AppScreen.SETTINGS,
                                    onConfirm = { vm.confirmConsentStep(v) }, onBack = { vm.closeConsent() },
                                )
                            } else {
                                LaunchedEffect(Unit) { if (vm.screen.value == AppScreen.CONSENT && vm.consentView.value == null) vm.backToToday() }
                            }
                        }

                        AppScreen.UPGRADE -> UpgradeScreen(
                            versionName = BuildConfig.VERSION_NAME, versionCode = BuildConfig.VERSION_CODE, minVersionCode = upgradeMin,
                            pendingCount = pendingTotal, busy = busy, message = message ?: uploadMessage, error = error, loggedIn = creds != null,
                            onUpload = { vm.syncPendingNow() }, onRetry = { vm.retryAfterUpgrade() }, onBack = { vm.backToToday() },
                        )

                        AppScreen.LOST -> LostScreen(
                            kind = if (storageLocked) "storage" else lostKind, busy = busy, onContinue = vm::leaveLost, onLogout = vm::logout,
                            reason = if (storageLocked) problem?.message ?: "请重新读取本机登录信息，并到网页的设备管理核对这次登录。"
                                else if (lostKind == "upgrade") error else null,
                            message = message,
                            onForgetHttp = if (httpTrust.remembered) ({ vm.reviewHttp(forget = true) }) else null,
                        )
                    }
                }

                review?.takeIf { !storageLocked && it.screen == screen && dlDialog == null && withdrawLeft == null }
                    ?.let { HttpTrustDialog(it, vm::resolveHttp) }

                // M8 Deep Link 弹窗（防误练他人档案二次确认 / 正在跟练拦截 / 无效链接提示）
                dlDialog?.takeUnless { storageLocked || screen == AppScreen.CHECKING }?.let { dlg ->
                    AlertDialog(
                        onDismissRequest = { vm.dismissDeepLinkDialog() },
                        title = { Text(dlg.title) },
                        text = { Text(dlg.message) },
                        confirmButton = {
                            if (dlg.confirmTarget != null) {
                                TextButton(onClick = { vm.confirmDeepLinkSwitch() }) {
                                    Text("确认切换")
                                }
                            } else {
                                TextButton(onClick = { vm.dismissDeepLinkDialog() }) {
                                    Text("知道了")
                                }
                            }
                        },
                        dismissButton = if (dlg.confirmTarget != null) {
                            {
                                TextButton(onClick = { vm.dismissDeepLinkDialog() }) {
                                    Text("取消")
                                }
                            }
                        } else null,
                    )
                }
            }
        }
    }

    private val connectivity by lazy { getSystemService(android.net.ConnectivityManager::class.java) }
    private val network = object : android.net.ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: android.net.Network) { runOnUiThread { vm.reconnect() } }
    }

    override fun onStart() {
        super.onStart()
        connectivity.registerDefaultNetworkCallback(network)
    }

    override fun onPause() {
        vm.stopVoiceSample()
        super.onPause()
    }

    override fun onStop() {
        connectivity.unregisterNetworkCallback(network)
        super.onStop()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        val raw = intent.dataString
        intent.data = null
        setIntent(intent)
        if (!raw.isNullOrBlank()) {
            vm.endListening()
            vm.handleDeepLink(raw)
        }
    }
}
