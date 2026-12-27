package com.yangxia.app.ui.screens

import com.yangxia.app.consent.ConsentStep
import com.yangxia.app.day.Readiness

// 短句用于在播界面。语音、网络、展开状态与待传记录均不能决定是否显示。
internal const val EMERGENCY_ACTION = "突发胸痛、胸闷等急症，在中国大陆立即拨打 120。"
private const val OTHER_REGIONS = "其他地区拨当地急救电话。"
internal const val EMERGENCY_NOTICE = "突发胸痛、胸闷、胸口压迫感或呼吸困难，在中国大陆立即拨打 120。" +
    OTHER_REGIONS + "不等症状缓解，不等保存、登录或同步，不自行驾车。"
internal fun adultEmergency(age: String?) = age == "a18" || age == "a40"

internal fun emergencyAction(age: String?): String = when (age) {
    "a13" -> "突发胸痛、胸闷或喘不上气，大陆立即打 120，同时喊大人。"
    "a65" -> "突发胸痛、胸闷或喘不上气，大陆立即打 120。站着先扶稳。"
    else -> EMERGENCY_ACTION
}

/** 当天视图可能还未取到。只给条件式行动，不从待传状态、回执或旧日期推断本人正在发病。 */
internal fun transferEmergency(age: String, paused: Boolean = false): String = when (age) {
    "a13" -> "若现在突发胸痛、胸闷、喘不上气或有人晕倒，立即停下呼救。在中国大陆打 120，同时喊大人。"
    "a65" -> "若现在突发胸痛、胸闷、喘不上气或有人晕倒，立即停下呼救。在中国大陆打 120。站着先扶稳，有稳固座位再坐。"
    else -> "若现在突发胸痛、胸闷或呼吸困难，立即停下呼救。在中国大陆立即拨打 120。"
} + OTHER_REGIONS + if (paused) "安全后再核对健康信息。" else "安全后再同步。"

internal const val FALL_PROTECTION = "若摔倒，按《安全须知》处理，出现急症不要自己起来。"
internal const val SUGAR_PROTECTION = "不等吃糖后再看。意识不清或不能安全吞咽时，马上呼救，不喂食、不喂水。"
internal const val SENIOR_EMERGENCY = "若有人晕倒，或突发胸痛、胸闷、胸口发紧、喘不上气、说话不清或一侧没力气，马上停下呼救。在中国大陆立即打 120。" +
    OTHER_REGIONS + "站着先扶稳，有稳固座位再坐下。"

internal fun emergencyNotice(age: String?): String = when (age) {
    "a06" -> "孩子突发胸口疼、喘不上气或晕倒，马上停止活动。在中国大陆先打 120，再联系家长。" +
        OTHER_REGIONS + "运动时胸口疼或晕倒，即使缓解也要去医院检查。"
    "a13" -> "运动时突发胸痛、胸闷、喘不上气或晕倒，马上停下呼救。在中国大陆立即打 120，同时喊身边的大人。" +
        OTHER_REGIONS + "不等家长回复。运动时胸痛或晕倒，即使缓解也要告诉家长，去医院检查。"
    "a65" -> SENIOR_EMERGENCY + "不等家人赶到。" + FALL_PROTECTION + SUGAR_PROTECTION
    else -> EMERGENCY_NOTICE
}

// 旧服的正文原样保留。章节摘要与已发布旧句都能识别，不能泛化成“几分钟”而覆盖中暑等其他处理。
internal fun ConsentStep.legacyEmergencyHelp(): String? {
    if (scope != "训练" || kind != "风险告知") return null
    val plain = text.replace(Regex("[*\\s]"), "")
    val age = when {
        version == "R1-063rybi" || "胸口疼休息几分钟不缓解" in plain -> "a06"
        version == "R1-0vas41h" || "胸痛、胸闷休息几分钟不缓解" in plain -> "a13"
        version == "R1-0so73cv" || Regex("胸痛、胸闷[、或]胸口发紧[（，]坐下(?:休息)?几分钟仍?不缓解").containsMatchIn(plain) -> "a65"
        LEGACY_ADULT_WAIT in plain -> "adult"
        else -> return null
    }
    val audience = when (age) {
        "a06" -> "儿童家长版"
        "a13" -> "青少年"
        "a65" -> "长者和陪护人"
        else -> "成人"
    }
    return "$audience · 急救提示已更新。以下旧文的胸痛等待说法已失效。" + emergencyNotice(age) +
        "旧文仅供查阅。请管理人更新配套模板和服务，再回「今天」刷新、阅读新版。"
}

private const val LEGACY_ADULT_WAIT = "胸痛、胸闷坐下休息几分钟仍不缓解"
internal fun String.currentEmergencyNotice() = replace("$LEGACY_ADULT_WAIT，马上打 120。", EMERGENCY_NOTICE)

/** 摔倒、差点摔倒是单独的事件字段，不在问卷里。只合并显示，不改任何报告或判定。 */
internal data class StopAdvice(val first: String?, val questions: Set<String>)
internal fun Readiness.stopAdvice(reported: Set<String>): StopAdvice {
    val remaining = reported - setOf("fall", "near")
    if (age != "a65" || "fall" !in reported && "near" !in reported) return StopAdvice(null, remaining)
    // 胸部、言语和晕倒警示不能由低血糖提示中的一个急救号码代替。先完整显示，再列其他就医和病后要求。
    val glucose = setOf("glucoseChest", "glucoseSpeech", "glucoseDizzy", "glucoseSymptoms")
    val first = buildString {
        append(SENIOR_EMERGENCY)
        append(FALL_PROTECTION)
        if (reported.any { it in glucose }) append(SUGAR_PROTECTION)
        if ("chest" in reported || "glucoseChest" in reported) append("不要自己走去医院或开车去。")
        if ("glucoseDizzy" in reported) append("头晕不缓解或反复出现，尽快去医院。")
        append("今天停练。安全后告诉家人，问医生。")
        if ("fall" in reported) append("还要核对摔倒触发评估。")
    }
    return StopAdvice(first, remaining - glucose - setOf("chest", "glucose"))
}

/** 本地核心尚未返回或无法核验时的停练退路。急救依据来自对应成品，不根据未确认的症状猜测病因。 */
internal fun Readiness.stopFallback(ids: Set<String>): List<String> = buildList {
    val fall = "fall" in ids || "near" in ids
    val glucose = ids.any { it in setOf("glucoseChest", "glucoseSpeech", "glucoseDizzy", "glucoseSymptoms") }
    val head = age == "a13" && ("hit-head" in ids || "head-medical" in ids)
    if (ids.any { it in setOf("chest", "illChest", "dizzyMedical", "otherMedical") } || glucose || fall)
        add(emergencyNotice(age))
    if (head) add("撞头后当天不练。昏迷过或抽搐，马上打 120。呕吐、特别想睡、头痛加重或说话糊涂，马上去医院。告诉家长，按《安全须知》核对恢复要求。")
    if ("calf" in ids) add("停练，尽快去医院。")
    if (age == "a65" && "dizzy" in ids) add("站着先扶稳，有稳固座位再坐下。")
    if (glucose && !fall && ids.none { it in setOf("dizzyMedical", "chest", "glucoseChest", "glucoseSpeech", "otherMedical") })
        add("只有意识清醒、能安全吞咽时才可以吃糖，按医生教的办法处理。")
    if (questions.any { it.id in ids && it.medical }) add("按《安全须知》就医，不能继续练。")
    if (questions.any { it.id in ids && it.recovery != null }) add("还要核对病后恢复条件。")
}
