// 从实际末周接续。预览和确认重走同一条写路径；同一次恢复绝不顺带发布。
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  addDays, buildAssessContext, dateInZone, directResume, gap, pauseGapEvidence, preExportErrors,
  productInfo, profileDayState, reviewDataName, trainingDates, trainingWeekOf, weekGoal,
  type ProfileBundle, type SegmentEntry,
} from "@yangxia/course-core";
import type { ScheduleCalendar } from "../api/contracts.ts";
import { assertProfileAccess, type AuthActor } from "../auth/permissions.ts";
import { sha256Hex } from "../crypto/tokens.ts";
import { writeAuditLog } from "../db/audit.ts";
import { loadProfileState } from "../db/bundle.ts";
import { intents } from "../db/calendar.ts";
import { noteDayConflict } from "../db/day-data.ts";
import { AppError, withProfileLock, type ProfileRowMeta } from "../db/lock.ts";
import { readResumeReceipt, recordResumeEvidence } from "../db/resume-evidence.ts";
import type { TemplatesSnapshot } from "../templates/manager.ts";
import { assertConsent, assertNotWithdrawn } from "./consent-ops.ts";
import { invalidateAffectedCoursesInTx, invalidateCourseDayInTx, submitAssessmentInTx, submitReviewInTx } from "./profile-ops.ts";
import { evaluateResume, unsettledStarts } from "./resume.ts";
import { checkSchedule } from "./schedule-check.ts";

export const ReturnClock = z.object({
  expectedVersion: z.number().int().positive(), date: z.iso.date(), templateHash: z.string().min(1),
}).strict();
export const ReturnReceipt = z.object({ operationId: z.uuid(), confirmation: z.string().length(64) }).strict();
export const ReturnRequest = ReturnClock.extend({
  startDate: z.iso.date(), week: z.number().int().min(1).max(3), next: z.enum(["repeat", "advance"]),
  reviewJson: z.record(z.string(), z.unknown()).optional(), reviewMd: z.string().min(1).max(200000).optional(),
  intervalChecked: z.literal(true), gapClear: z.literal(true).optional(),
  operationId: z.uuid(), preview: z.boolean(), confirmation: ReturnReceipt.shape.confirmation.optional(),
}).strict();

function due(bundle: ProfileBundle, today: string): SegmentEntry | undefined {
  const s: SegmentEntry | undefined = bundle.profile.segments?.at(-1);
  if (s && !bundle.calendar?.paused && s.week < 4 && directResume(s, today, bundle)) return s;
}
function needsGap(b: ProfileBundle, t: TemplatesSnapshot, now: Date) {
  return preExportErrors(b,t,{now}).some(x => x.requirement === "gap");
}
function timing(b: ProfileBundle, t: TemplatesSnapshot, now: Date, today: string) {
  const ctx = buildAssessContext(b,t,{now});
  const week: SegmentEntry = b.profile.segments.at(-1);
  const product = productInfo(t.manifest, week.product);
  const interval = product && gap(ctx, product.code, today);
  const half = !!(interval?.long || profileDayState(b,t,today).recoveries.length);
  const train = trainingWeekOf(ctx,b.profile.segments.length - 1);
  return { half, interval, keepTraining:train.afterMax, ...(train.training ? { attempt: train.attempt } : {}) };
}

// 只给有管理权的网页。角色未核齐时沿用原页的分步入口，不额外下发原周的明细。
export function returnCalendar(db: DatabaseSync, t: TemplatesSnapshot, actor: AuthActor,
    meta: ProfileRowMeta, now: Date, calendar: ScheduleCalendar) {
  if (calendar.entryRequired || calendar.paused || actor.sessionKind !== "web") return;
  const today = dateInZone(now, meta.timezone);
  const { bundle: b } = loadProfileState(db, meta.id, { now });
  const weeks: SegmentEntry[] = b.profile.segments ?? [];
  const prev = weeks.at(-2), current = weeks.at(-1);
  const week = due(b,today);
  const returned = current && prev && current.n === prev.n && b.resumeWeekStarts?.includes(prev.start) &&
    current.start <= today && today <= addDays(current.start,6);
  if (!week && !returned) return;
  try {
    assertConsent(db, t, meta, "收记录");
  } catch (err) {
    if (err instanceof AppError && err.code === "CONSENT_REQUIRED") return;
    throw err;
  }
  const time = timing(b,t,now,today);
  if (returned && current) {
    calendar.returnStart = current.start;
    calendar.returnHalf = time.half;
  }
  if (!week) return;
  const name = reviewDataName(week);
  const saved = !!b.reviewData[name];
  const dates = trainingDates([],b.sessions,{},today,b.timeZone);
  const end = addDays(week.start,6);
  const interval = pauseGapEvidence(week.start,today,b.sessions,b.timeZone,b.dayEvents,b.assessments);
  const blockers = checkSchedule(db,t,actor,meta.id,{ expectedVersion:meta.version,date:today,templateHash:t.templateHash },now)
    .items.filter(x => x.level !== "notice" && !(x.code === "INTERRUPTION" && x.target === "assess" && x.reason === "中断"));
  const gapRequired = needsGap(b,t,now);
  const masteryDate = b.assessments.filter(f => f.raw.kind === "培训" && f.raw.start === week.start &&
    f.raw.segment === week.n).map(f => f.raw.date as string).sort().at(-1);
  const earliest = time.interval?.long && addDays(time.interval.last,time.interval.longDays);
  const gapDate = !gapRequired && earliest ? b.assessments.filter(f => f.raw.kind === "触发" &&
    f.raw.reasons?.includes("中断") && f.raw.date >= earliest && f.raw.date <= today)
    .map(f => f.raw.date as string).sort().at(-1) : undefined;
  const received = [
    ...b.sessions.flatMap(f => Number.isFinite(Date.parse(f.raw.startedAt))
      ? [dateInZone(new Date(f.raw.startedAt),meta.timezone)] : []),
    ...(b.dayEvents ?? []).map(e => ("priorDate" in e && e.priorDate) || e.date),
  ];
  calendar.returning = {
    intervalDates: [...new Set(received.filter(d => d > end && d < today))].sort(),
    start: week.start, end, week: week.week, saved, attempt: time.attempt,
    masteryDate, lateMastery: !!masteryDate && masteryDate > addDays(week.start,13),
    unmatched: unsettledStarts(db,meta.id), blockers, gapRequired, gapDate,
    // 仅作表单显示分支。没有已保存复盘时，正数才有可能改变间隔，提交仍用实际值重算。
    gapIfTrained: saved ? undefined : needsGap({ ...b, reviewData: { ...b.reviewData, [name]:{ trainings:1 } } }, t,now),
    intervalTrainings: dates.filter(d => d > end && d < today).length, intervalSymptoms: interval.restricted,
    todayRecorded: received.includes(today) || !!b.dayEvents?.some(e => e.date === today),
  };
}

function guarded<T>(db: DatabaseSync, actor: AuthActor, id: string, grant: string | undefined,
    run: (meta: ProfileRowMeta) => T): T {
  if (actor.sessionKind !== "web") throw new AppError(403,"FORBIDDEN","请在网页排课中心办理恢复训练。");
  assertProfileAccess(db, actor, id, "manage");
  return withProfileLock(db,id,undefined,meta => {
    assertProfileAccess(db,actor,id,"manage");
    assertNotWithdrawn(meta);
    if (!grant || meta.grant_id !== grant || meta.adult_pending)
      throw new AppError(409,"GRANT_CHANGED","档案关联已变化，请刷新并核对本人身份。");
    return run(meta);
  });
}
function verifyClock(meta: ProfileRowMeta, t: TemplatesSnapshot, now: Date, input: z.infer<typeof ReturnClock>) {
  if (input.date !== dateInZone(now,meta.timezone) || input.expectedVersion !== meta.version || input.templateHash !== t.templateHash)
    throw new AppError(409,"VERSION_CONFLICT","日期、档案或模板已变化。请刷新排课中心，按最新记录重新核对。");
}

export function checkReturnStarts(db: DatabaseSync, t: TemplatesSnapshot, actor: AuthActor, id: string,
    grant: string | undefined, input: z.infer<typeof ReturnClock>, now: Date) {
  return guarded(db,actor,id,grant,meta => {
    verifyClock(meta,t,now,input);
    assertConsent(db,t,meta,"收记录");
    if (!due(loadProfileState(db,id,{now}).bundle,input.date))
      throw new AppError(409,"RETURN_CHANGED","原周已变化，请刷新后在每周状态中核对。");
    const dates = unsettledStarts(db,id);
    if (!dates.length) return { ok:true,version:meta.version,dates };
    for (const d of dates) noteDayConflict(db,id,d);
    db.prepare("UPDATE profiles SET version=version+1,updated_at=? WHERE id=?").run(now.toISOString(),id);
    writeAuditLog(db,{actorUserId:actor.userId,actorSessionId:actor.sessionId,profileId:id,action:"return.check_starts",
      fields:["day_conflicts"],ruleOrReason:"unsettled",now});
    return { ok:true, version:meta.version+1, dates };
  });
}

export function returnReceipt(db: DatabaseSync, actor: AuthActor, id: string, grant: string | undefined,
    input: z.infer<typeof ReturnReceipt>) {
  return guarded(db,actor,id,grant,meta => {
    const match = readResumeReceipt(db,meta,actor.userId,input.operationId);
    if (!match || match.receipt.confirmation !== input.confirmation)
      return { ok:true, found:false, currentVersion:meta.version, version:meta.version };
    const { start,week,attempt,gapRecorded } = match.receipt;
    return { ok:true, found:true, currentVersion:meta.version, version:match.version, start,week,attempt,gapRecorded };
  });
}

export function returnTraining(db: DatabaseSync, t: TemplatesSnapshot, actor: AuthActor, id: string,
    grant: string | undefined, input: z.infer<typeof ReturnRequest>, now: Date) {
  return guarded(db,actor,id,grant,meta => {
    const { preview, confirmation: sent, ...body } = input;
    const requestHash = sha256Hex(JSON.stringify([id,grant,actor.userId,body]));
    const match = readResumeReceipt(db,meta,actor.userId,input.operationId);
    if (match) {
      if (preview || match.requestHash !== requestHash || match.receipt.confirmation !== sent)
        throw new AppError(409,"RETURN_RECORDED","这次恢复已办理，请重新核对原记录。");
      const { assessmentId, ...outcome } = match.receipt;
      return outcome;
    }
    verifyClock(meta,t,now,input);
    assertConsent(db,t,meta,"收记录");
    assertConsent(db,t,meta,"出课");
    let state = loadProfileState(db,id,{now});
    const s = due(state.bundle,input.date);
    if (!s || s.start !== input.startDate || s.week !== input.week)
      throw new AppError(409,"RETURN_CHANGED","当前训练周已变化，请回到排课中心刷新核对。");
    if (meta.has_conflict || state.bundle.dayConflict || unsettledStarts(db,id).length)
      throw new AppError(409,"RETURN_CONFLICT","先在原手机「今天」立即同步，再核对开练记录和原周复盘。");
    const saved = !!state.bundle.reviewData[reviewDataName(s)];
    if (saved ? input.reviewJson || input.reviewMd !== undefined : !input.reviewJson || !input.reviewMd)
      throw new AppError(422,"RETURN_REVIEW","请核对原周复盘。已保存的复盘如需更正，请在周复盘中单独办理。");
    if (preview) db.exec("SAVEPOINT return_preview");
    const active = state.activeCourseRows;
    // 确认与原周实例、角色、两层日期安排及当前批次绑定。标识仅留在服务端核对。
    const basis = [s,meta.owner_user_id,meta.is_managed,meta.member_user_id,
      ...(["draft","published"] as const).map(status => intents(db,id,status,input.date,"9999-12-31")
        .sort((a,b) => a.id.localeCompare(b.id))),
      active.map(c => [c.id,c.batch_id,c.snapshot_hash]).sort(([a],[b]) => String(a).localeCompare(String(b))),
    ];
    if (!saved) {
      submitReviewInTx(db,t,actor,meta,{startDate:s.start,week:s.week,expectedVersion:meta.version,
        reviewJson:input.reviewJson!,reviewMd:input.reviewMd!},now,false,true);
      state = loadProfileState(db,id,{now});
    }
    const gapRecorded = needsGap(state.bundle,t,now);
    if (gapRecorded !== !!input.gapClear)
      throw new AppError(422,"RETURN_GAP","间隔已变化，请根据实际练习日期重新核对中断评估。");
    let assessmentId: string | undefined;
    if (gapRecorded) {
      assessmentId = submitAssessmentInTx(db,t,actor,state.meta,{templateHash:t.templateHash,expectedVersion:meta.version,
        record:{kind:"触发",date:input.date,reasons:["中断"]}},now,true).id;
      state = loadProfileState(db,id,{now});
    }
    const { check,candidates } = evaluateResume(db,t,state,now,true);
    const profile = candidates.get(input.next);
    if (!profile || check.resumeIssues.length) throw new AppError(422,"RETURN_BLOCKED",
      check.resumeIssues.join(" ") || check.resumeNotes.join(" ") || "这项进度暂不可用，请核对原周复盘和掌握评估。");
    const next: SegmentEntry = profile.segments.at(-1);
    const { half,attempt,keepTraining } = timing({...state.bundle,profile},t,now,input.date);
    const goalReverted = weekGoal(next) !== weekGoal(s) ? "按成品规则改回保持" : undefined;
    const version = meta.version+1;
    const outcome = { ok:true, start:next.start, end:addDays(next.start,6),week:next.week,attempt,half,gapRecorded,
      goalReverted,goal:weekGoal(next),keepTraining,retired:active.length };
    const confirmation = sha256Hex(JSON.stringify([requestHash,outcome,basis]));
    if (!preview && confirmation !== sent)
      throw new AppError(409,"RETURN_CONFIRM","恢复预览已失效，请核对原周、新周和会撤下的课程。");
    const result = { ...outcome, confirmation, version };
    recordResumeEvidence(db,state,{profile,actorId:actor.userId,now,operationId:input.operationId,
      templateHash:t.templateHash,requestHash,version,receipt:{...result,assessmentId}});
    db.prepare("UPDATE profiles SET profile_json=?,version=?,updated_at=? WHERE id=?")
      .run(JSON.stringify(profile),version,now.toISOString(),id);
    // 同周次重练的无日期旧课可能逐字相同。仍须停用预览中列明的整批原课，
    // 防止把上一遍的开练资格带入新周。保留原始记录和另存的日期意向。
    for (const row of active) if (!row.assignment_id)
      invalidateCourseDayInTx(db,id,row.id,"已从新起日恢复训练，原来未绑定日期的课已停用",now.toISOString());
    invalidateAffectedCoursesInTx(db,id,t,now);
    const after = loadProfileState(db,id,{now});
    if (after.activeCourseRows.length || !after.bundle.resumeWeekStarts?.includes(s.start) || after.meta.has_conflict)
      throw new AppError(409,"RETURN_VERIFY","原课程或接续记录未能核实。请重新核对，本次未保存。");
    writeAuditLog(db,{actorUserId:actor.userId,actorSessionId:actor.sessionId,profileId:id,action:"return.training",
      fields:["reviews","segments",...(gapRecorded?["assessments"]:[])],ruleOrReason:"return",now});
    if (preview) {
      db.exec("ROLLBACK TO return_preview; RELEASE return_preview");
      return { ...outcome, confirmation };
    }
    return result;
  });
}
