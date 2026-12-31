// 计划恢复不制造过去的处方周。当前周仍有效时不动它，过期后根据真实复盘重新开周。
import type { DatabaseSync } from "node:sqlite";
import {
  addDays, advanceBlockedBy, advanceSchool, auditProfileBundle, buildAssessContext, dateInZone, doctorNeed,
  gap, missingScreening, nextWeekEntry, nextWeekGoalRevert, preExportErrors, presentIssue, productInfo, profileDayState,
  reviewDataName, reviewForm, weekGoal, type SegmentEntry,
} from "@yangxia/course-core";
import type { LoadedProfileState } from "../db/bundle.ts";
import { previewResumeEvidence, recordResumeEvidence } from "../db/resume-evidence.ts";
import { newId, sha256Hex } from "../crypto/tokens.ts";
import { planState } from "../db/calendar.ts";
import { AppError } from "../db/lock.ts";
import type { TemplatesSnapshot } from "../templates/manager.ts";
import { trainingReadiness } from "../templates/readiness.ts";
import { assertConsent } from "./consent-ops.ts";
import { checkBeforeAdvance, forMutation } from "./profile-ops.ts";

type Choice = "repeat" | "advance";
interface ResumeCheck {
  resumeIssues: string[];
  resumeNotes: string[];
  resumeChoices: { value: Choice; label: string }[];
}

/** 只核对已被服务端接受、确实对应某次开练的回执。已核对日收到补传会重新进入冲突表。 */
export function unsettledStarts(db: DatabaseSync, profileId: string): string[] {
  return db.prepare(`SELECT DISTINCT e.local_day FROM day_events e
    JOIN courses c ON c.profile_id=e.profile_id AND c.id=json_extract(e.event_json,'$.courseRecordId')
      AND c.batch_id=json_extract(e.event_json,'$.batchId')
    WHERE e.profile_id=? AND json_extract(e.event_json,'$.schema')='yangxia.day/1'
      AND NOT EXISTS (SELECT 1 FROM workout_sessions s WHERE s.profile_id=e.profile_id AND s.start_event_id=e.id)
      AND NOT EXISTS (SELECT 1 FROM day_conflicts d WHERE d.profile_id=e.profile_id AND d.local_day=e.local_day AND d.keep_ids IS NOT NULL)
    ORDER BY e.local_day`).all(profileId).map(row => String(row.local_day));
}

export function resumeCheck(db: DatabaseSync, t: TemplatesSnapshot, state: LoadedProfileState, now: Date): ResumeCheck {
  return evaluateResume(db, t, state, now).check;
}

/** 复盘和开段都按实际恢复结果指路。不能仅据填报次数区分周内暂停、过周才暂停和补传。 */
export function pauseEndStatus(db: DatabaseSync, t: TemplatesSnapshot, state: LoadedProfileState, now: Date): { pauseNeedsEnd?: boolean } {
  const current = state.bundle.profile.segments?.at(-1);
  if (!state.bundle.calendar?.paused || !current || current.week !== 4 ||
      !/^(18-39|40-64)岁-(居家|纯徒手)版$/.test(current.product)) return {};
  return { pauseNeedsEnd: evaluateResume(db, t, state, now).pauseNeedsEnd };
}

// 预览与提交共用同一个核对函数。候选档案留在服务端，不能从请求体带入下一周。
export function evaluateResume(db: DatabaseSync, t: TemplatesSnapshot, state: LoadedProfileState, now: Date, direct = false) {
  const { meta } = state;
  const last = state.bundle.profile.segments?.at(-1);
  const expired = last && state.bundle.resumeWeekStarts?.includes(last.start);
  const bundle = expired ? previewResumeEvidence(db, state, now) : state.bundle;
  const candidates = new Map<Choice, LoadedProfileState["bundle"]["profile"]>();
  const today = dateInZone(now, meta.timezone);
  const pause = planState(db, meta.id);
  const issues = new Set<string>();
  const resumeNotes: string[] = [];
  const resumeChoices: ResumeCheck["resumeChoices"] = [];
  const result = (pauseNeedsEnd = false) => ({ check: { resumeIssues: [...issues], resumeNotes, resumeChoices }, candidates, pauseNeedsEnd });
  if (direct && (pause.paused || !expired || last.week >= 4)) {
    issues.add("原周或计划状态已变化，请返回排课中心重新核对。");
    return result();
  }
  if (!direct && (!pause.paused || !pause.pauseDate || pause.pauseDate > today)) {
    issues.add("未找到有效的计划暂停记录，请刷新后核对。");
    return result();
  }
  // 暂停时未收到练习记录的开练也记成当天冲突。三处核对共用同一入口，另有复盘冲突时仍单列。
  const unmatched = unsettledStarts(db, meta.id).length > 0;
  const dayIssue = (unmatched ? "有开练记录未匹配到练习记录。" : "开练记录有冲突。") +
    "请先同步所有设备，再到“每周状态与其他运动”和本人逐日核对实际练习。";
  if (meta.has_conflict) issues.add("请先同步所有设备，在周复盘中核对冲突。");
  if (bundle.dayConflict) issues.add(dayIssue);
  try {
    assertConsent(db, t, meta, "出课");
  } catch (err) {
    if (!(err instanceof AppError)) throw err;
    issues.add(err.message);
  }
  const current: SegmentEntry | undefined = bundle.profile.segments?.at(-1);
  const info = current && productInfo(t.manifest, current.product);
  if (!current || !info || !trainingReadiness(t, current.product)?.schedule || !t.plans?.products[current.product]) {
    issues.add("请先核对当前成品及配套周课表规则。");
    return result();
  }
  const ctx = buildAssessContext(bundle, t, { now });
  const day = profileDayState(bundle, t, today);
  if (missingScreening(t.manifest, bundle.profile).length) issues.add("请在家庭与档案中补齐安全筛查。");
  if (!doctorNeed(ctx).ok) issues.add("请先核对本次所需的医生同意。");
  if (day.blocked) issues.add("今天仍有开练限制，请按当天要求处理后再核对。");
  if (unmatched) issues.add(dayIssue);
  for (const issue of preExportErrors(bundle, t, { now }))
    issues.add(issue.code === "DAY_CONFLICT" ? dayIssue : presentIssue(issue).message);
  const interruption = gap(ctx, info.code, today);
  if (interruption) resumeNotes.push(`按${interruption.fromStart ? "起始日期" : "练习或复盘"} ${interruption.last} 核对，已间隔 ${interruption.days} 天。`);
  if (day.recoveries.length || (interruption && interruption.days > interruption.remindDays))
    resumeNotes.push("按成品核对恢复条件，回来第一次只用半量。");
  if (today < addDays(current.start, 7)) {
    resumeNotes.push(`保留 ${current.start} 起的第 ${current.week} 周和已经用过的次数。`);
    return result();
  }
  const review = bundle.reviewData[reviewDataName(current)];
  if (!review) {
    issues.add(`请先到周复盘据实保存 ${current.start} 起第 ${current.week} 周的记录。`);
    return result();
  }
  const form = reviewForm(bundle, t, { now, symptoms: !!advanceBlockedBy(review) });
  if ("error" in form) {
    issues.add(form.error);
    return result();
  }
  if (form.pauseGap?.restricted || form.pauseGap?.trained)
    resumeNotes.push("原周结束后另有训练或不适记录。请按实际日期分别核对，不能计入前七天的复盘。");
  if (issues.size) return result();
  const noTraining = !direct && review.trainings === 0 && form.minTrainings === 0 && bundle.pausedWithinWeek?.includes(current.start);
  const options: ResumeCheck["resumeChoices"] = [];
  if (noTraining) {
    options.push({ value: "repeat", label: "保留本周" });
  } else {
    for (const option of form.next) {
      if (option.allowed && option.value !== "end") options.push({ value: option.value, label: option.label });
    }
  }
  if (!options.length) {
    issues.add("请先办理段末或周期末评估、换版或开下一段，再恢复计划。");
    return result(form.next.some(o => o.value === "end" && o.allowed));
  }
  const blocked = new Set<string>();
  for (const option of options) {
    const entry = nextWeekEntry(bundle.profile, option.value, today)!;
    const profile = structuredClone(bundle.profile);
    profile.segments.push(entry);
    if (entry.phase === "稳定" && entry.week > current.week && (entry.week - 1) % 4 === 0)
      advanceSchool(profile, t, today);
    try {
      checkBeforeAdvance(db, meta.id, bundle.profile, profile, t, now);
    } catch (err) {
      if (!(err instanceof AppError)) throw err;
      blocked.add(err.message);
      continue;
    }
    const candidate = { ...bundle, profile };
    const revert = weekGoal(entry) !== "保持" && nextWeekGoalRevert(buildAssessContext(candidate, t, { now }));
    if (revert) entry.goal = "保持";
    const errors = auditProfileBundle(forMutation(candidate, t, now), t, { now }).filter(i => i.level === "error");
    if (errors.length) {
      for (const issue of errors) blocked.add(presentIssue(issue).message);
      continue;
    }
    candidates.set(option.value, profile);
    if (revert) resumeNotes.push(`${option.label}后按成品规则改回保持。`);
    if (!noTraining) resumeChoices.push(option);
  }
  if (!candidates.size) {
    for (const reason of blocked) issues.add(reason);
  } else if (noTraining) {
    resumeNotes.push(`本周没有正式训练。恢复后从 ${today} 继续第 ${current.week} 周。${form.training ? "不消耗本次培训尝试。" : ""}`);
  } else {
    resumeNotes.push(`根据原周复盘选择进度，新的一周从 ${today} 起算。`);
    for (const reason of blocked) resumeNotes.push(reason);
  }
  return result();
}

/** 只在单档案事务内调用。恢复与新周、历史暂停区间一次写入，任何一项失败全部回滚。 */
export function resumePlan(db: DatabaseSync, t: TemplatesSnapshot, state: LoadedProfileState, now: Date, actorId: string, next?: Choice) {
  const { meta } = state;
  const { check, candidates } = evaluateResume(db, t, state, now);
  if (check.resumeIssues.length) throw new AppError(409, "RESUME_BLOCKED", check.resumeIssues.join(" "), check);
  if ((next || check.resumeChoices.length) && !check.resumeChoices.some(o => o.value === next))
    throw new AppError(422, "RESUME_CHOICE", "请按已保存的周复盘选择允许的进度。");
  const profile = candidates.get(next ?? "repeat");
  if (profile && state.bundle.resumeWeekStarts?.includes(state.bundle.profile.segments.at(-1).start))
    recordResumeEvidence(db, state, { profile, actorId, operationId: newId(), templateHash: t.templateHash,
      now, version: meta.version + 1, requestHash: sha256Hex(JSON.stringify([meta.version, next])), receipt: { action: "resume" } });
  if (profile) db.prepare("UPDATE profiles SET profile_json=? WHERE id=?").run(JSON.stringify(profile), meta.id);
  db.prepare("UPDATE plan_pauses SET resumed_on=?, resumed_at=? WHERE profile_id=? AND resumed_at IS NULL")
    .run(dateInZone(now, meta.timezone), now.toISOString(), meta.id);
}
