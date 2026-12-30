// 当天活动的单次状态。安排 ID 随修订更换，过期编号不能操作重发项。
// 短期设备核对不写入档案。重启或身份不明时回到旧的整日保护。
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { buildAssessContext, dateInZone, missingScreening, offlineTiming, profileDayState, timelineProblem } from "@yangxia/course-core";
import { assertProfileAccess, type AuthActor } from "../auth/permissions.ts";
import { actualAssignments, finishedActivities, intents, options, pilotProduct, requireRunning, type Assignment } from "../db/calendar.ts";
import { loadProfileState, type LoadedProfileState } from "../db/bundle.ts";
import { AppError, withProfileLock } from "../db/lock.ts";
import type { TemplatesSnapshot } from "../templates/manager.ts";
import { assertConsent, assertNotWithdrawn } from "./consent-ops.ts";
import { activityOwner, originalDeviceActive, sameActivityDevice } from "./activity-device.ts";
import { currentDay } from "./day-ops.ts";
import { eligibleRecovery, priorRecovery, normalRecoveryDay } from "./friday-recovery.ts";

export const ActivityAction = z.object({
  expectedVersion:z.number().int().positive(), date:z.iso.date(), assignmentId:z.string().uuid(),
  action:z.enum(["start","skip","handoff"]),
}).strict();

type DeviceCheck = { date:string; version:number; session:string; at:number; template:string };
const checks = new WeakMap<DatabaseSync,Map<string,DeviceCheck>>();

export function moveBlocked(state: LoadedProfileState, t: TemplatesSnapshot, date: string, rows: Assignment[]) {
  const s = profileDayState(state.bundle,t,date);
  const lesson = rows.find(a=>a.date===date && a.kind==="formal");
  const unavailable = s.allowedVariants && lesson && !state.activeCourseRows.some(course=>
    course.assignment_id===lesson.id && course.batch_id===lesson.batchId && s.allowedVariants!.includes(course.variant));
  return !!(unavailable || s.blocked || s.pendingIds.length || s.medicalIds.length || s.fallIds.length || s.recoveries.length ||
    s.starts.length || s.allowedVariants?.length === 0 || state.meta.has_conflict || state.bundle.dayConflict);
}

export function activityLocks(db: DatabaseSync, state: LoadedProfileState, t: TemplatesSnapshot, date: string,
  now:Date, rows: Assignment[], locked:Set<string>, pilot:boolean) {
  const protectedActivities = rows.filter(a=>a.kind==="recovery" && (a.completed || a.activityState));
  const today = protectedActivities.filter(a=>a.date===date);
  const missing=intents(db,state.meta.id,"published",date,date).some(r=>r.activityState && !today.some(a=>a.id===r.id));
  if(missing) locked.add(date);
  const check = checks.get(db)?.get(state.meta.id);
  const movingTodayBlocked = pilot && moveBlocked(state,t,date,rows);
  const s = profileDayState(state.bundle,t,date);
  const allowInitialHalfToday = !rows.some(e=>e.date===date && e.kind==="formal") &&
    s.recoveries.length>0 && s.recoveries.every(r=>r.kind!=="senior" && r.date<date) && !s.blocked &&
    !s.starts.length && !s.pendingIds.length && !s.medicalIds.length && !s.fallIds.length &&
    !s.allowedVariants && !state.meta.has_conflict && !state.bundle.dayConflict;
  // 仅允许在本次同步窗口内保留原活动、调整其余项目。正式课开练锁不由此解除。
  if (today.length) {
    locked.add(date);
    const remaining = rows.some(a => a.date === date && !a.completed && !a.activityState);
    if (pilot && remaining && !missing && !movingTodayBlocked && today.some(a=>a.completed || a.activityState==="skipped") &&
        today.every(a=>a.activityState!=="started") && check?.date===date && check.version===state.meta.version &&
        check.template===t.templateHash && check.at <= +now && +now-check.at < 10*60_000 &&
        !state.bundle.sessions.some(s=>dateInZone(new Date(s.raw.startedAt),state.meta.timezone)===date) &&
        !db.prepare("SELECT 1 FROM day_conflicts WHERE profile_id=? AND local_day=?").get(state.meta.id,date) &&
        db.prepare("SELECT 1 FROM auth_sessions WHERE id=? AND revoked_at IS NULL AND expires_at>? AND absolute_expires_at>?")
          .get(check.session,now.toISOString(),now.toISOString())) locked.delete(date);
  }
  // 网页在原机核对窗口结束时重读。该提示不延长有效期，提交时仍须在事务里重验。
  const refreshAfter = today.length && check && !locked.has(date) ? check.at + 10 * 60_000 - +now : undefined;
  return {allowInitialHalfToday:allowInitialHalfToday && !locked.has(date), protectedActivities:protectedActivities.map(a=>a.id), movingTodayBlocked, refreshAfter};
}

export function recordActivityAction(db: DatabaseSync, t: TemplatesSnapshot, actor:AuthActor, id:string,
  input:z.infer<typeof ActivityAction>, now:Date, recoveryClient=false) {
  if (actor.sessionKind==="web") throw new AppError(403,"FORBIDDEN","请在原手机核对当天安排。");
  assertProfileAccess(db,actor,id,"submit_session");
  return withProfileLock(db,id,input.expectedVersion,meta=>{
    assertProfileAccess(db,actor,id,"submit_session");
    assertNotWithdrawn(meta);
    assertConsent(db,t,meta,"出课");
    requireRunning(db,id);
    const date = dateInZone(now,meta.timezone);
    const state = loadProfileState(db,id);
    const available = options(state,t);
    const entries=actualAssignments(db,id,state.bundle,t.templateHash,date,date);
    const item=entries.find(a=>a.id===input.assignmentId);
    if (!available || !pilotProduct(available.spec) || !item || item.completed || date!==input.date ||
        meta.has_conflict || state.bundle.dayConflict)
      throw new AppError(409,"CALENDAR_CHANGED","今天的安排有变化，请刷新后重试。");
    if (item.elective && !recoveryClient)
      throw new AppError(426, "UPGRADE_REQUIRED", "请更新养夏后再办理周五恢复选修。");
    if (item.elective && (actor.sessionKind !== "mobile_account" || meta.owner_user_id !== actor.userId ||
        meta.is_managed || actor.boundProfileId !== null))
      throw new AppError(403, "FORBIDDEN", "请本人登录自己的账号办理周五恢复选修。");
    if (input.action!=="skip" && (missingScreening(t.manifest,state.bundle.profile).length ||
        offlineTiming(buildAssessContext(state.bundle,t,{now})).recheckOn<=date))
      throw new AppError(409,"DAY_BLOCKED","请先完成当天复核。");
    const other = item.activityState==="started" && !sameActivityDevice(db,id,date,item.id,actor);
    if (other && input.action!=="skip")
      throw new AppError(409,"DAY_BLOCKED","请回到原来开始的设备核对活动。");
    if (other) {
      // 仅在原登录确已失效时可结束旧计时，不记完成，不把旧设备的改排资格转给新会话。
      if (originalDeviceActive(db, id, date, item.id, actor, now))
        throw new AppError(409,"DAY_BLOCKED","请在原手机结束计时并同步。");
    }
    if (input.action==="handoff") {
      if (entries.some(a=>a.kind==="recovery" && (a.completed || a.activityState) && !sameActivityDevice(db,id,date,a.id,actor)))
        throw new AppError(409,"DAY_BLOCKED","无法核实原活动设备，请保留当天安排。");
      const remainingActivity = item.kind==="recovery" && !item.activityState && !entries.some(a=>a.kind==="formal");
      if ((item.kind!=="formal" && !remainingActivity) || moveBlocked(state,t,date,entries) || entries.some(a=>a.activityState==="started"))
        throw new AppError(409,"DAY_BLOCKED","请先结束进行中的活动并同步。已有开练或停练限制时不能改日。");
      let active = checks.get(db);
      if (!active) checks.set(db,active=new Map());
      active.set(id,{session:actor.sessionId,date,version:meta.version,at:+now,template:t.templateHash});
      return;
    }
    if (item.kind!=="recovery" || item.activityState==="skipped")
      throw new AppError(409,"CALENDAR_CHANGED","这次活动已结束，请刷新。");
    const s=currentDay(db,id,state.bundle,t,date);
    if (input.action==="start") {
      if (!item.elective && (item.relaxId === "stretch" || item.relaxId === "ride") && priorRecovery(db, id, date, "ordinary", t.templateHash))
        throw new AppError(409, "DAY_BLOCKED", "今天已有恢复选修记录，不能重复开始拉伸或慢骑。");
      if (item.elective && (!normalRecoveryDay(s) || eligibleRecovery(db, state, t, actor, now)?.date !== item.date))
        throw new AppError(409, "DAY_BLOCKED", "当前不能开始全身拉伸选修。请在今天刷新并核对原安排和当天状态。");
      const rest=s.decision==="按非训练日过";
      const allowed=s.allowedRelax?.includes(item.relaxId!);
      if (s.conflict || Object.values(s.symptoms).some(Boolean) || s.pendingIds.length || s.medicalIds.length || s.recoveries.length || s.fallIds.length ||
          s.starts.some(a=>!s.completedStartIds.includes(a.id) || a.parts!==s.starts.length) ||
          (rest ? !allowed || s.starts.length : s.decision!=="照常" || s.blocked) || allowed===false ||
          timelineProblem(rest?[item]:entries,available.spec,available.seg.week,finishedActivities(entries)) ||
          entries.some(a=>a.id!==item.id && a.activityState==="started")) {
        throw new AppError(409,"DAY_BLOCKED","当前不能开始这次活动，请核对今天的安排。");
      }
      if (item.activityState==="started") return;
    }
    const next = input.action==="start" ? "started" : "skipped";
    db.prepare(`UPDATE calendar_entries SET intent=json_set(intent,'$.activityState',?,'$._activityOwner',?)
      WHERE id=? AND profile_id=? AND status='published'`).run(next,other ? null : activityOwner(item.id,actor),item.id,id);
    db.prepare("UPDATE profiles SET version=version+1,updated_at=? WHERE id=?").run(now.toISOString(),id);
  });
}
