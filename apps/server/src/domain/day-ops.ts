// 逐题回答只在手机内存里。服务端按可保存的结论、实际课程和已有事实再核对。
import { isDeepStrictEqual } from "node:util";
import type { DatabaseSync } from "node:sqlite";
import {
  variantDecision, timelineProblem, buildAssessContext, collectProgressIssues, offlineTiming, priorProblem, currentSegment, dateInZone, isCalendarDate, missingScreening, dayEventBlock, profileDayState, safetyOnly, validateDayEvent,
  type DayEvent, type ProfileBundle,
} from "@yangxia/course-core";
import type { TemplatesSnapshot } from "../templates/manager.ts";
import { trainingReadiness } from "../templates/readiness.ts";
import { speechUpgrade } from "../auth/client-version.ts";
import { assertProfileAccess, type AuthActor } from "../auth/permissions.ts";
import { activityOwner, sameActivityDevice } from "./activity-device.ts";
import { eligibleRecovery, priorRecovery, normalRecoveryDay } from "./friday-recovery.ts";
import { actualAssignments, finishedActivities, pilotProduct, planState } from "../db/calendar.ts";
import { loadProfileState, storedLessonTitle, type CourseDbRow, type SessionDbRow } from "../db/bundle.ts";
import { earlyCourseStart, isStart, noteDayConflict, readEvents, sessionKey } from "../db/day-data.ts";
import { AppError, withProfileLock } from "../db/lock.ts";
import { writeAuditLog } from "../db/audit.ts";
import { sha256Hex } from "../crypto/tokens.ts";
import { assertHandoverReview, assertConsent, assertNotWithdrawn } from "./consent-ops.ts";
import { invalidateAffectedCoursesInTx, invalidateCourseDayInTx } from "./profile-ops.ts";

export function productOf(bundle: ProfileBundle) {
  return String(currentSegment(bundle.profile)?.product ?? bundle.profile.product ?? "");
}

/** 同一段同一周也可能重练。无日期课按最后一遍的起日生效，不能按发课日或自然周判断。 */
export function mobileWeekStart(bundle: ProfileBundle): string | undefined {
  const start = bundle.profile.segments?.at(-1)?.start;
  return isCalendarDate(start) ? start : undefined;
}

// 只向有管理权限的人返回数量和核对摘要，不返回逐日原因或所答题目。
export function pendingMedical(bundle: ProfileBundle, t: TemplatesSnapshot, date: string) {
  const ids = profileDayState(bundle, t, date).medicalIds.slice().sort();
  return { count: ids.length, key: sha256Hex(JSON.stringify(ids)), ids };
}

export function recordMedicalDate(db: DatabaseSync, t: TemplatesSnapshot, actor: AuthActor, profileId: string,
  version: number, key: string, doctorDate: string, now: Date) {
  assertHandoverReview(db,t,assertProfileAccess(db,actor,profileId,"manage",true));
  return withProfileLock(db, profileId, version, meta => {
    if (!meta.adult_pending) assertConsent(db, t, meta, "收记录");
    const { bundle } = loadProfileState(db, profileId, { now });
    const today = dateInZone(now, bundle.timeZone);
    const pending = pendingMedical(bundle, t, today);
    if (!pending.count || pending.key !== key)
      throw new AppError(409, "MEDICAL_SCOPE_CHANGED", "待核对记录已变化，请刷新后重新核对");
    if (!/^\d{4}-\d\d-\d\d$/.test(doctorDate) || !Number.isFinite(Date.parse(doctorDate)) ||
      new Date(doctorDate).toISOString().slice(0, 10) !== doctorDate || doctorDate > today ||
      bundle.dayEvents?.some(e => {
        if (!pending.ids.includes(e.id)) return false;
        // 只有与此档案原记录核对过的补答才能用原日。后来的报告仍需逐次核对同意范围。
        const since = e.schema === "yangxia.day/1" && e.priorDate && !priorProblem(e, bundle.dayEvents ?? [])
          ? e.priorDate : e.date;
        return since > doctorDate;
      }))
      invalid("请核对医生同意的实际日期。不能早于本次待核对的情况，也不能晚于今天");
    const save = db.prepare("INSERT INTO day_clearances(profile_id,event_id,doctor_date) VALUES (?,?,?)");
    for (const id of pending.ids) save.run(profileId, id, doctorDate);
    changed(db, profileId, actor, now, "day.medical_date");
    return { ok: true, version: version + 1 };
  });
}

export function currentDay(db: DatabaseSync, profileId: string, bundle: ProfileBundle, t: TemplatesSnapshot, date: string) {
  const state = profileDayState(bundle, t, date);
  // 冲突核对只能修正历史统计，不能使同日恢复开练。
  if (db.prepare("SELECT 1 FROM day_conflicts WHERE profile_id=? AND local_day=?").get(profileId, date)) state.blocked = true;
  state.conflict = !!bundle.dayConflict;
  // 恢复备份或换登录方式后，用原编号证明已完成核对。不能用相同种类的另一次记录解锁。
  const active = new Set([...state.pendingIds, ...state.fallIds, ...state.medicalIds, ...state.recoveries.map(r => r.id)]);
  const conflicts = db.prepare("SELECT local_day,keep_ids FROM day_conflicts WHERE profile_id=?").all(profileId);
  const resolvedDays = new Set(conflicts.filter(r => r.keep_ids != null).map(r => r.local_day));
  const pendingDays = new Set(conflicts.filter(r => r.keep_ids == null).map(r => r.local_day));
  const conflictIds = (bundle.dayEvents ?? []).filter(e => isStart(e) && pendingDays.has(e.date)).map(e => e.id);
  const proofIds = (bundle.dayEvents ?? []).filter(e => e.date <= date && !active.has(e.id) &&
    (e.symptoms.chest || (e.schema === "yangxia.day/1" &&
      (e.pending || e.medical || e.fall === "fall" || e.recovery || (isStart(e) && resolvedDays.has(e.date))))))
    .map(e => e.id);
  // 无开练编号的旧端总结也能单独产生待核。只给与网页相同的内部记录编号，不带课程、原因和时刻。
  if (conflicts.length) {
    const legacy = db.prepare(`SELECT id,started_at FROM workout_sessions WHERE profile_id=?
      AND start_event_id IS NULL ORDER BY id`).all(profileId);
    for (const row of legacy) {
      const marked = dateInZone(new Date(String(row.started_at)), bundle.timeZone);
      const key = sessionKey({ id: String(row.id), start_event_id: null });
      if (pendingDays.has(marked)) conflictIds.push(key);
      else if (marked <= date && resolvedDays.has(marked)) proofIds.push(key);
    }
  }
  return { ...state, proofIds, conflictIds };
}

function changed(db: DatabaseSync, profileId: string, actor: AuthActor, now: Date, action: string) {
  db.prepare("UPDATE profiles SET version=version+1, updated_at=? WHERE id=?").run(now.toISOString(), profileId);
  writeAuditLog(db, {
    actorUserId: actor.userId, actorSessionId: actor.sessionId, profileId, action,
    fields: ["day_events"], ruleOrReason: "daily_record", now
  });
}

function invalid(message: string): never {
  throw new AppError(422, "DAY_EVENT_INVALID", message);
}

export function submitDayEvent(db: DatabaseSync, t: TemplatesSnapshot, actor: AuthActor, profileId: string,
  raw: unknown, offline: boolean, now: Date, client: { singleActivity: boolean; teenSafety: boolean; speech: boolean; recovery?: boolean }) {
  assertProfileAccess(db, actor, profileId, "submit_session");
  return withProfileLock(db, profileId, undefined, meta => {
    assertConsent(db, t, meta, "收记录");
    if (meta.age === "a06") invalid("这份计划没有手机跟练");
    const errors = validateDayEvent(raw);
    if (errors.length) invalid(errors[0].message);
    const e = raw as DayEvent;
    if (/^(session|safety)-/.test(e.id)) invalid("记录编号使用了保留前缀");
    const { bundle, activeCourseRows } = loadProfileState(db, profileId, { now });
    // 取课和开练都要核对手机能力。已发生的练习、离线事实、原课整理和不适报告仍按原规则接收。
    if (!offline && !client.speech && e.schema === "yangxia.day/1" && (e.courseRecordId || e.guide === "warmup")) {
      const row = activeCourseRows.find(r => r.id === (e.courseRecordId ?? e.guideCourseRecordId));
      if (row && JSON.parse(row.course_json).coaching?.speech !== undefined)
        throw new AppError(426, "UPGRADE_REQUIRED", speechUpgrade);
    }
    const spec = trainingReadiness(t, productOf(bundle));
    // 升级后的手机也可能补传旧题的答复。只有填答时和传送时都支持新题，才可核销原待办。
    let record = e;
    if (e.schema === "yangxia.day/1" && e.checkedIds?.length) {
      if (e.teenSafetyChecked && meta.age !== "a13") invalid("这份成品没有青少年补答核对");
      if (meta.age === "a13" && (!e.teenSafetyChecked || !client.teenSafety || spec?.age !== "a13")) {
        const { checkedIds, priorId, priorDate, teenSafetyChecked, ...facts } = e;
        record = facts;
      }
    }
    const today = dateInZone(now, bundle.timeZone);
    const recheck = () => {
      if (record === e || e.schema !== "yangxia.day/1") return {};
      const pending = profileDayState(bundle, t, today).pendingIds;
      return e.checkedIds?.some(id => pending.includes(id)) ? { recheckRequired: true } : {};
    };
    const saved = db.prepare("SELECT event_json FROM day_events WHERE profile_id=? AND id=?").get(profileId, e.id);
    if (saved) {
      const previous = JSON.parse(String(saved.event_json));
      if (!isDeepStrictEqual(previous, e) && !isDeepStrictEqual(previous, record) &&
          !(e.schema === "yangxia.activity/1" && Object.values(e.symptoms).some(Boolean) && isDeepStrictEqual(previous, safetyOnly(e))))
        throw new AppError(409, "DAY_EVENT_CHANGED", "这条记录已经保存，不能用同一编号提交不同内容");
      return { status: "duplicate", safetyOnly: e.schema === "yangxia.activity/1" && previous.schema === "yangxia.day/1",
        ...(isDeepStrictEqual(previous, record) ? recheck() : {}) };
    }
    if (e.date > today || (!offline && e.date !== today)) invalid("请按档案当地日期重新同步");
    const state = currentDay(db, profileId, bundle, t, e.date);
    const symptoms = Object.values(e.symptoms).some(Boolean);
    let reason = dayEventBlock(state, e);
    if (e.schema === "yangxia.day/1") {
      const age = meta.age;
      if (!offline && e.allowedVariants?.includes("hot") && age !== "a13")
        invalid("这份成品没有天热少一组的版本");
      if(e.courseRecordId || e.guide || e.recoveryAssignmentId) {
        const plan=planState(db,profileId);
        const assignments=actualAssignments(db,profileId,bundle,t.templateHash,e.date,e.date);
        const events=(bundle.dayEvents??[]).filter(x=>x.schema==="yangxia.day/1" && x.date===e.date);
        const active = assignments.filter(a => a.activityState === "started" && a.id !== e.recoveryAssignmentId);
        if (active.length) {
          // 原手机可能未收到上一项的开始回执。只核对已发生的另一次离线完成，
          // 不代为结束上一项，也不改变在线开练、正式课或下方的原时段检查。
          const lateCompletion = offline && e.recoveryAssignmentId && !e.courseRecordId && !e.guide && !symptoms &&
            client.singleActivity && actor.sessionKind !== "web" && plan.managed && pilotProduct(spec) &&
            active.length === 1 && sameActivityDevice(db, profileId, e.date, active[0].id, actor);
          if (!lateCompletion) reason="请先结束正在进行的活动。";
        }
        if(plan.paused || meta.has_conflict || bundle.extraIssues?.length) reason="计划暂停或有冲突，请先同步并核对";
        if(e.guide || e.recoveryAssignmentId) {
          if(!offline) assertConsent(db,t,meta,"出课");
          if(!spec || missingScreening(t.manifest,bundle.profile).length || (!offline && offlineTiming(buildAssessContext(bundle,t,{now})).recheckOn<=today))
            reason="先联网复核档案和课程";
        }
        if(e.recoveryAssignmentId) {
          const item=assignments.find(a=>a.id===e.recoveryAssignmentId && a.kind==="recovery");
          if(item?.activityState==="started" && !sameActivityDevice(db,profileId,e.date,item.id,actor))
            reason="请回到原设备完成这次活动。";
          if (item && !item.elective && (item.relaxId === "stretch" || item.relaxId === "ride") &&
              priorRecovery(db, profileId, e.date, "ordinary", t.templateHash)) reason = "已有恢复选修记录，不能重复计入。";
          // 仅在开始回执与原设备均吻合时，才把本人的完成确认记到选修。迟到报告照收。
          if (item?.elective && (!client.recovery || !client.singleActivity || actor.sessionKind !== "mobile_account" ||
              item.activityState !== "started" || e.decision !== "照常" || symptoms || !normalRecoveryDay(state) ||
              eligibleRecovery(db, { meta, bundle }, t, actor, now)?.date !== e.date))
            reason = "请在原手机核对这次恢复选修的开始记录和当天状态。";
          const restricted=state.decision==="按非训练日过" || e.decision==="按非训练日过";
          // 当天本人改答后，原训练日的活动时长不再适用。只重核这次实际选择的项目。
          const checkItems=restricted && item ? [item] : assignments;
          if(!spec || timelineProblem(checkItems,spec,bundle.profile.segments.at(-1)?.week??1,finishedActivities(assignments)) ||
              (state.starts.length && (state.starts.length!==state.starts[0].parts || state.starts.some(s=>!state.completedStartIds.includes(s.id)))) ||
              !item || item.completed || item.activityState==="skipped" || (state.allowedRelax && !state.allowedRelax.includes(item.relaxId!)) || (restricted && (state.starts.length || !state.allowedRelax?.includes(item.relaxId!) || e.decision!=="按非训练日过")) ||
              (!restricted && (state.decision!=="照常" || e.decision!=="照常"))) reason="请核对今天尚未完成且允许的独立活动";
        } else {
          const row=activeCourseRows.find(r=>r.id===(e.courseRecordId??e.guideCourseRecordId));
          if(plan.managed && (!row || !assignments.some(a=>a.id===row.assignment_id && a.batchId===row.batch_id)))
            reason="这节课不属于今天的有效安排，请重新同步";
          // 已发生的离线事实及原练习的整理仍按原规则核对，不能把新周起日套到历史记录上。
          if (!offline && !plan.managed && row && (e.courseRecordId || e.guide === "warmup")) {
            const start = mobileWeekStart(bundle);
            if (!start) reason = "无法核对训练周的开始日期，请先到网页排课中心核对。";
            else if (today < start) reason = `训练周从 ${start} 开始。请到当天在「今天」点「刷新」，重新核对当天状态。`;
          }
          if(e.guide) {
            const start=state.starts.find(s=>s.courseRecordId===row?.id);
            if(!row || e.decision!==variantDecision(row.variant) || (state.allowedVariants && !state.allowedVariants.includes(row.variant)) ||
              (e.allowedVariants && !e.allowedVariants.includes(row.variant)) ||
              (e.guide==="stretch" && (!start || !state.completedStartIds.includes(start.id) || state.starts.some(s=>s.part>row.part) ||
                events.some(g=>g.schema==="yangxia.day/1" && g.guide==="stretch" && g.guideCourseRecordId===row.id))) ||
                (e.guide==="warmup" && ((state.recoveries.length && !row.half) || row.part!==state.completedStartIds.length+1 ||
                  state.starts.some(s=>s.batchId!==row.batch_id || s.variant!==row.variant || s.half!==!!row.half ||
                    (!state.completedStartIds.includes(s.id) && (s.courseRecordId!==row.id || state.closedStartIds.includes(s.id)))))))
              reason="请核对当前正式课、部分和整理顺序";
          }
        }
      }
      const mismatch = priorProblem(e, bundle.dayEvents ?? []);
      if (mismatch) invalid(mismatch);
      if (!offline && (e.allowedRelax ?? []).concat(e.relaxIds ?? []).some(id => !spec?.relax.some(x => x.id === id)))
        invalid("放松项目不在这份成品中");
      // 即使后来改答成非训练日，也不能在同日选修之外再开一份临时拉伸或慢骑。
      if (e.relaxIds?.some(k => k === "ride" || k === "stretch") &&
          (actualAssignments(db, profileId, bundle, t.templateHash, e.date, e.date).some(a => a.elective) ||
           priorRecovery(db, profileId, e.date, "ordinary", t.templateHash)))
        reason = "周五已有恢复选修，不能再叠加临时拉伸或慢骑。";
      if (!offline && e.relax?.length && !e.relaxIds?.length) invalid("请按实际做过的放松项目登记");
      if (!offline && e.recovery && e.recovery !== (age === "a65" ? "senior" : age === "a13" ? "teen" : "adult"))
        invalid("病后恢复条件与成品不符");
      if (!offline && e.fall && age !== "a65") invalid("这份成品没有这项跌倒记录");
      if (!offline && e.checkedIds?.length && !e.priorId) invalid("请按原日期逐条补答待核问题");
      if (e.checkedIds?.some(id => !bundle.dayEvents?.some(old => old.id === id && old.date <= e.date &&
        old.schema === "yangxia.day/1" && old.pending))) invalid("要补完的安全问题与记录不符");
      // 单纯的旧核销请求不产生新的“照常”记录。合并补传中的其他事实仍按原规则保存。
      if (record !== e && e.decision === "照常" && !isStart(e) && !e.allowedVariants && !e.allowedRelax)
        return { status: "accepted", ...recheck() };
      if (e.recoveredIds?.some(id => !bundle.dayEvents?.some(old => old.id === id && old.date < e.date &&
        old.schema === "yangxia.day/1" && old.recovery && old.recovery !== "senior"))) invalid("恢复要对应之前的停练记录");
      if (!offline && age === "a65" && e.decision === "按非训练日过") invalid("这份成品不单设放松日");
      if (!offline && e.relax?.some(k => !spec?.relax.some(x => x.id === k || (k === "walk" && ["walk30", "slow", "stroll", "mindful"].includes(x.id)))))
        invalid("放松项目不在这份成品中");
    }
    if (isStart(e)) {
      const row = db.prepare("SELECT * FROM courses WHERE profile_id=? AND id=?").get(profileId, e.courseRecordId) as CourseDbRow | undefined;
      if (!row || !row.batch_id || row.batch_id !== e.batchId || row.variant !== e.variant || !!row.half !== e.half ||
        row.part !== e.part || row.parts !== e.parts) invalid("开练记录与已发布的版本或部分不符");
      const guide = JSON.parse(row.course_json).coaching?.seniorGuide;
      if (meta.age === "a65" && (typeof guide?.soloAllowed !== "boolean" || !e.supervision ||
          (state.familyRequired !== false && e.supervision !== "family") ||
          (e.supervision === "solo" && !guide.soloAllowed)))
        reason = "这次还不能按所选方式练。请核对陪护条件，旧课须重新发布";
      if (!offline && meta.age !== "a65" && e.supervision) invalid("这份课没有长者陪护核对");
      if (!offline) assertConsent(db, t, meta, "出课");
      if (!offline && offlineTiming(buildAssessContext(bundle, t, {now})).recheckOn <= today) reason = "请先联网复核档案和课程";
      // 离线开练按原日和原批次判断。保留已发生的事实，明确提前的只进入核对，不能作进阶依据。
      if (offline && earlyCourseStart(db, bundle.profile, row, e.date)) reason = "开练早于这节课的训练周起日";
      if (missingScreening(t.manifest, bundle.profile).length) reason = "先到网页补齐筛查";
      if (row.status !== "active" || !spec || meta.has_conflict || bundle.extraIssues?.length || !JSON.parse(row.checks_json).some((c: { kind: string }) => c.kind === "readiness"))
        reason = "课程或规则已经变化，请同步后核对";
    }
    // 实时拒绝不会创建占位。断网时已经发生的事要保留，不能把迟到的不适当作无效输入丢掉。
    if (reason && (!offline || !(isStart(e) || (e.schema === "yangxia.day/1" && (e.relaxIds?.length || e.guide || e.recoveryAssignmentId)))) && !symptoms) throw new AppError(409, "DAY_BLOCKED", reason);
    if (reason && isStart(e)) noteDayConflict(db, profileId, e.date);
    db.prepare("INSERT INTO day_events(profile_id,id,local_day,event_json) VALUES (?,?,?,?)")
      .run(profileId, e.id, e.date, JSON.stringify(reason && e.schema === "yangxia.activity/1" ? safetyOnly(e) : record));
    // 离线实际记录和不适照收，失效或不匹配的记录不能把新安排标为完成。
    if (!reason && e.schema==="yangxia.day/1" && e.recoveryAssignmentId) {
      const owner = client.singleActivity && actor.sessionKind !== "web" ? activityOwner(e.recoveryAssignmentId,actor) : null;
      db.prepare(`UPDATE calendar_entries SET completed_event_id=?,
          intent=CASE WHEN ? IS NULL THEN intent ELSE json_set(intent,'$._activityOwner',?) END
          WHERE profile_id=? AND id=? AND local_day=? AND status='published' AND completed_event_id IS NULL`)
        .run(e.id,owner,owner,profileId,e.recoveryAssignmentId,e.date);
    }
    if (symptoms || (e.schema === "yangxia.day/1" && (e.medical || e.fall || e.recovery === "senior"))) {
      for (const row of activeCourseRows) invalidateCourseDayInTx(db, profileId, row.id, "新记录需要重新核对训练安排", now.toISOString());
    }
    // 补传与补答都可能改变已复盘周。只登记新增冲突，避免把原有的到期复核等问题误当成迟报。
    if (symptoms || (e.schema === "yangxia.day/1" && (e.medical || e.fall || e.recovery))) {
      const errors = (b: ProfileBundle) => collectProgressIssues(b,t,{now}).filter(x => x.level === "error")
        .map(({path,message}) => ({path,message}));
      const old = new Set(errors(bundle).map(x => JSON.stringify(x)));
      const issues = errors(loadProfileState(db,profileId,{now}).bundle).filter(x => !old.has(JSON.stringify(x)));
      if (issues.length && !meta.has_conflict) {
        db.prepare("UPDATE profiles SET has_conflict=1, conflict_json=? WHERE id=?").run(JSON.stringify({
          kind:"late_session_conflict", dayEventId:e.id, staleCourse:false, detectedAt:now.toISOString(), issues
        }), profileId);
      }
    }
    invalidateAffectedCoursesInTx(db, profileId, t, now);
    changed(db, profileId, actor, now, "day.record");
    return { status: "accepted", safetyOnly: !!reason && e.schema === "yangxia.activity/1", ...recheck() };
  });
}

// 复盘只给选择所需的课程、部分及记录顺序。摘要绑定档案版本和候选集合，不公开原始逐日状态。
export function dayConflicts(db: DatabaseSync, profileId: string, version: number, zone?: string) {
  const pending = db.prepare("SELECT local_day FROM day_conflicts WHERE profile_id=? AND keep_ids IS NULL ORDER BY local_day").all(profileId);
  if (!pending.length) return [];
  const starts = readEvents(db, profileId).filter(isStart);
  const rows = db.prepare("SELECT * FROM workout_sessions WHERE profile_id=? ORDER BY created_at,id").all(profileId) as unknown as SessionDbRow[];
  const profile = JSON.parse(String(db.prepare("SELECT profile_json FROM profiles WHERE id=?").get(profileId)!.profile_json));
  const lookup = db.prepare("SELECT * FROM courses WHERE profile_id=? AND id=?");
  function early(id: string | null, date: string, batchId?: string) {
    if (!id) return;
    const course = lookup.get(profileId, id) as CourseDbRow | undefined;
    if (!course || batchId && course.batch_id !== batchId) return;
    return earlyCourseStart(db, profile, course, date);
  }
  return pending.map(c => {
    const date = String(c.local_day);
    const options = rows.flatMap(row => {
      const start = starts.find(s => s.id === row.start_event_id);
      const actual = dateInZone(new Date(row.started_at), zone);
      if ((start?.date ?? actual) !== date) return [];
      const record = JSON.parse(row.session_json);
      const availableFrom = early(start?.courseRecordId ?? row.course_record_id, actual < date ? actual : date, start?.batchId);
      return [{
        id: sessionKey(row), name: String(record.course.name), part: start?.part ?? 1,
        group: start ? start.batchId + "." + start.variant : sessionKey(row),
        ...(availableFrom ? { availableFrom } : {}),
        title: storedLessonTitle(db, profileId, row.id, record)
      }];
    });
    // 没有总结时也不能要求实际练过的人确认“当天未练”。混合或证据不足时仍须逐项核对。
    const waiting = options.length ? [] : starts.filter(s => s.date === date).map(s => early(s.courseRecordId, date, s.batchId));
    const availableFrom = waiting[0] && waiting.every(d => d === waiting[0]) ? waiting[0] : undefined;
    // 继续用原名核对升级前已经打开的确认卡。显示用的标题不能参与选项身份。
    const originals = options.map(({ title: _, ...original }) => original);
    const key = sha256Hex(JSON.stringify([profileId, version, date, originals, ...(availableFrom ? [availableFrom] : [])]));
    return { date, key, ...(availableFrom ? { availableFrom } : {}),
      options: options.map(({ title, ...o }) => ({ ...o, name: title })) };
  });
}

export function resolveDayConflict(db: DatabaseSync, t: TemplatesSnapshot, actor: AuthActor, profileId: string,
  expectedVersion: number, key: string, keep: string[], now: Date) {
  assertHandoverReview(db,t,assertProfileAccess(db,actor,profileId,"manage",true));
  return withProfileLock(db, profileId, expectedVersion, meta => {
    assertNotWithdrawn(meta);
    const issue = dayConflicts(db, profileId, meta.version, meta.timezone).find(c => c.key === key);
    if (!issue) throw new AppError(409, "DAY_CONFLICT_CHANGED", "待核对的记录变了，请刷新");
    const selected = issue.options.filter(o => keep.includes(o.id));
    if (selected.some(o => o.availableFrom)) invalid("提前开练的记录会保留，不计入训练。请取消勾选后再核对。");
    if (selected.length !== keep.length || new Set(selected.map(o => o.group)).size > 1 ||
      new Set(selected.map(o => o.part)).size !== keep.length) invalid("只能保留同一次训练，每部分最多保留一条");
    // 核对前同日待选记录不计实练。保留后要再核对推周与段末，不能仅凭当天冲突已解锁恢复旧课。
    const errors = (b: ProfileBundle) => collectProgressIssues(b,t,{now}).filter(i => i.level === "error");
    const before = keep.length ? new Set(errors(loadProfileState(db,profileId,{now}).bundle)
      .map(i => JSON.stringify([i.path,i.message]))) : undefined;
    db.prepare("UPDATE day_conflicts SET keep_ids=? WHERE profile_id=? AND local_day=?")
      .run(JSON.stringify(keep), profileId, issue.date);
    if (before) {
      const { bundle,activeCourseRows } = loadProfileState(db,profileId,{now});
      const added = errors(bundle).filter(i => !before.has(JSON.stringify([i.path,i.message])));
      if (added.length) {
        const at = now.toISOString();
        const row = db.prepare("SELECT id FROM workout_sessions WHERE profile_id=? AND coalesce(start_event_id,'legacy:'||id)=?")
          .get(profileId,keep[0]);
        if (!meta.has_conflict) db.prepare("UPDATE profiles SET has_conflict=1,conflict_json=? WHERE id=?").run(
          JSON.stringify({kind:"late_session_conflict",sessionId:row?.id,detectedAt:at,
            issues:added.map(({path,message}) => ({path,message}))}),profileId);
        for (const course of activeCourseRows)
          invalidateCourseDayInTx(db,profileId,course.id,"核对后保留的练习影响后续安排，请先核对原周。",at);
      }
    }
    invalidateAffectedCoursesInTx(db, profileId, t, now);
    changed(db, profileId, actor, now, "day.resolve");
    return { ok: true, version: meta.version + 1 };
  });
}
