import type { DatabaseSync } from "node:sqlite";
import {
  addDays, directResume, assessRules, buildAssessContext, dateInZone, hasSymptoms, isCalendarDate, maxWeek, preExportErrors,
  productInfo, type DayState, type SegmentEntry,
} from "@yangxia/course-core";
import { canPerformOnProfile, isTeenMemberAccount, type AuthActor } from "../auth/permissions.ts";
import type { LoadedProfileState } from "../db/bundle.ts";
import { pilotProduct } from "../db/calendar.ts";
import type { TemplatesSnapshot } from "../templates/manager.ts";
import { conflictStart, currentReview, savedReview } from "./review-history.ts";

/** 只在已核权的「今天」里指回原周。收件、已存复盘和撤回是三件事，手机不判定联办资格。 */
export function previousReviewNotice(
  db: DatabaseSync, state: LoadedProfileState, t: TemplatesSnapshot, now: Date,
) {
  const { meta, bundle } = state;
  if (!meta.has_conflict || meta.adult_pending || meta.withdraw_requested_at || meta.review_incomplete) return;
  const conflict = JSON.parse(meta.conflict_json ?? "{}");
  if (conflict.kind !== "late_session_conflict") return;
  const weeks: SegmentEntry[] = bundle.profile.segments;
  const current = weeks.at(-1);
  if (!current || current.n < 2) return;
  const focus = conflictStart(db, state, now);
  const original = weeks.find(s => s.start === focus);
  if (!original || original.n + 1 !== current.n || !isCalendarDate(original.start)) return;
  const info = productInfo(t.manifest, original.product);
  const next = productInfo(t.manifest, current.product);
  if (!info || !pilotProduct(info) || info.phase !== "起始" || info.age !== meta.age ||
      next?.age !== info.age || next.venue !== info.venue) return;
  const event = bundle.dayEvents?.find(e => e.id === conflict.dayEventId);
  const session = typeof conflict.sessionId === "string" && db.prepare(
    "SELECT started_at,has_symptoms FROM workout_sessions WHERE profile_id=? AND id=?"
  ).get(meta.id, conflict.sessionId);
  // 只有能对上原始事件和原周时才写「已收到」，不从冲突、上传日期或课程名称推断不适。
  const report = event && hasSymptoms(event.symptoms) ? ("priorDate" in event && event.priorDate) || event.date :
    session && session.has_symptoms === 1 ? dateInZone(new Date(String(session.started_at)), bundle.timeZone) : undefined;
  const receipt = report && report >= original.start && report <= addDays(original.start, 6)
    ? `${report} 的不适记录已收到。`
    : conflict.reviewStart === original.start && savedReview(db, meta.id, original)
      ? "原周复盘已保存，段末结论仍需核对。" : "";
  const start = weeks.find(s => s.n === current.n)?.start;
  const issued = db.prepare("SELECT 1 FROM courses WHERE profile_id=? AND segment=? LIMIT 1").get(meta.id, current.n);
  const limit = start && start <= dateInZone(now, bundle.timeZone)
    ? `第 ${current.n} 段已到开始日期，不能撤回。`
    : issued ? `第 ${current.n} 段已发过课，不能撤回。` : "";
  return `${receipt}第 ${original.n} 段第 ${original.week} 周（${original.start} 起）仍需核对。${limit}` +
    "先停练，安全后同步所有设备。用浏览器打开原站点，在「更多」核对账号，右上角核对档案代号。" +
    "点网页底栏「排课」→「去核对周复盘」。没看到时展开「其他待办与提醒」。办理后回「今天」刷新。";
}

/** 仅在完整取回今天时给本人定位原周。提示不能代替网页的授权、复盘或放行核对。 */
export function mobileReviewGuide(
  db: DatabaseSync, actor: AuthActor, state: LoadedProfileState, t: TemplatesSnapshot, now: Date, day: DayState,
) {
  const { meta, bundle } = state;
  if (actor.sessionKind !== "mobile_account" || actor.boundProfileId !== null ||
      meta.is_managed !== 0 || meta.owner_user_id !== actor.userId || meta.member_user_id !== null ||
      meta.identity_state !== "active" || meta.adult_pending || meta.review_incomplete || meta.withdraw_requested_at ||
      !canPerformOnProfile(actor, meta, "manage") || isTeenMemberAccount(db, actor)) return;
  if (day.blocked || day.conflict || day.pendingIds.length || day.medicalIds.length || day.fallIds.length ||
      day.recoveries.length || bundle.calendar?.paused) return;

  // 独立提示缺少依据时省略。不要让旧档的复盘问题阻止本次取课或补传。
  try {
    const date = day.date;
    const review = currentReview(buildAssessContext(bundle, t, { now }), date);
    if (!review?.due) return;
    const { current, saved, mastery } = review;
    const { start, week, product } = current;
    const info = productInfo(t.manifest, product);
    if (!info || !pilotProduct(info) || info.age !== meta.age || info.phase !== "起始" ||
        (current.phase ?? "起始") !== info.phase || !t.plans?.products[product] || !assessRules(t.rules) ||
        !isCalendarDate(start) || !Number.isInteger(week) || week < 1 || week > maxWeek(info.phase, t.rules)) return;
    // 历史缺项、冲突及段末只指向排课中心，不能把它们当成本周可直接推进的依据。
    const errors = preExportErrors(bundle, t, { now });
    // 仅提示本人回到同一网页。四份起始期只有中断时可在接续页合办，其余限制仍先核对。
    const returning = week < 4 && directResume(current,date,bundle) && !meta.has_conflict &&
      errors.every(i => i.requirement === "gap");
    const check = meta.has_conflict || !day.recheckOn || day.recheckOn <= date ||
      (saved && week === maxWeek(info.phase, t.rules)) || errors.length > 0;
    const kind = returning ? "return" : check ? "check" : saved ? "decide" : "review";
    return { kind, start, week, date, ...(mastery ? { attempt: mastery.attempt } : {}) };
  } catch {
    return;
  }
}
