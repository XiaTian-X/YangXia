import type { DatabaseSync } from "node:sqlite";
import {
  addDays, collectProgressIssues, bodyChangeIssue, buildAssessContext, cleanText, doctorNeed, dateInZone, pauseGapEvidence, pausedWithoutTraining, reviewDataName, reviewForm,
  week1Decision, weekDaySummary, weekGapEvidence, type AssessContext, type ProfileBundle, type SegmentEntry,
} from "@yangxia/course-core";
import { calendarTotals, intents, performed, pilotProduct } from "../db/calendar.ts";
import { trainingReadiness } from "../templates/readiness.ts";
import { isStart } from "../db/day-data.ts";
import type { LoadedProfileState } from "../db/bundle.ts";
import { AppError } from "../db/lock.ts";
import { pauseEndStatus } from "./resume.ts";
import { endReceipt, pilotEnd, planEndCorrection } from "./end-revision.ts";
import { crossSegmentReview } from "./cross-review.ts";
import type { TemplatesSnapshot } from "../templates/manager.ts";

type Obj = Record<string, any>;

/** 排课中心和手机共用原周与遍次。第七天按档案当地日计算，不根据自然周翻页催办。 */
export function currentReview(ctx: AssessContext, date: string) {
  const weeks: SegmentEntry[] = ctx.profile.segments;
  const current = weeks.at(-1);
  if (!current) return;
  const saved = !!ctx.reviewData[reviewDataName(current)];
  const due = date >= addDays(current.start, 6);
  if (!saved && !due) return;
  return { current, saved, due, mastery: week1Decision(ctx, weeks.length - 1) };
}

export function savedReview(db: DatabaseSync, id: string, s: SegmentEntry) {
  return db.prepare("SELECT * FROM reviews WHERE profile_id=? AND segment=? AND week=? AND start_date=?")
    .get(id, s.n, s.week, s.start) as {
      id: string; review_json: string; review_md: string; archived_segment: number | null;
      legacy_md_path: string | null; legacy_json_path: string | null; readonly_legacy: number;
    } | undefined;
}

// 索引始终按周的实际开始日期定位。同一周可能重练多次。
export function weekBundle(bundle: ProfileBundle, i: number): ProfileBundle {
  const segments = bundle.profile.segments.slice(0, i + 1);
  return { ...bundle, profile: { ...bundle.profile, segments, product: segments.at(-1).product } };
}

export function historicalPauseGap(bundle: ProfileBundle,i:number) {
  const from=bundle.profile.segments[i], to=bundle.profile.segments[i+1];
  if(!to || !(bundle.pausedWeekStarts?.includes(from.start) || bundle.resumeWeekStarts?.includes(from.start)) || to.start<=addDays(from.start,7)) return;
  return pauseGapEvidence(from.start,to.start,bundle.sessions,bundle.timeZone,bundle.dayEvents,bundle.assessments);
}

export function repeatBlocked(bundle: ProfileBundle, i: number): string | null {
  const ss: SegmentEntry[] = bundle.profile.segments;
  const from = ss[i], to = ss[i + 1];
  if (!to || to.n !== from.n || to.week <= from.week) return "没有紧接着的同段推周安排";
  const resumed = (bundle.pausedWeekStarts?.includes(from.start) || bundle.resumeWeekStarts?.includes(from.start)) && to.start>addDays(from.start,7);
  if (i + 2 !== ss.length || (!resumed && to.start !== addDays(from.start, 7))) return "已有多周或跨段安排，须逐周核对";
  if (bundle.sessions.some(s => !Number.isFinite(Date.parse(s.raw.startedAt)) ||
      dateInZone(new Date(s.raw.startedAt), bundle.timeZone) >= to.start) ||
      bundle.dayEvents?.some(e => isStart(e) && e.date >= to.start)) return "后续已有开练或练习记录，保留实际经过";
  // 归属按被评周，撤回仍保护实际办理日。指出补评来源，避免去新周找一份不存在的评估。
  const later = bundle.assessments.filter(a => a.raw.date >= to.start);
  if (!bundle.reviewData[reviewDataName(to)] && later.length && later.every(({ raw }) =>
      raw.kind === "培训" && raw.segment === from.n && raw.start === from.start)) {
    return `${later[0].raw.date} 补做的掌握评估属于 ${from.start} 开始的原周。补评时新周已开始，不能撤回新周安排。请在原周核对并更正实际记录。`;
  }
  if (bundle.reviewData[reviewDataName(to)] || later.length)
    return "后续已有复盘或评估，保留原记录";
  if (to.priorGoal || (bundle.profile.progressLog ?? []).some((e: Obj) => e.date >= to.start) ||
      (bundle.profile.addOnLog ?? []).some((e: Obj) => e.date >= to.start))
    return "后续已有进度、目标或加减项变更，须核对原依据";
  return null;
}

/** 历史周的掌握结论按当时记录核对。截到原周的表单会把迟到感受当成本周依据，不能用于判定撤回。 */
export function historicalRepeat(bundle: ProfileBundle, i: number, t: TemplatesSnapshot, now: Date, symptoms: boolean) {
  const gap = historicalPauseGap(bundle, i);
  const ctx = buildAssessContext(bundle, t, { now });
  const decision = week1Decision(ctx, i);
  const retainedAttempt = !!decision && pausedWithoutTraining(ctx, bundle.profile.segments[i]);
  const afterMax = gap?.trained && !gap.restricted && !symptoms && !retainedAttempt && decision?.next === "afterMax";
  const reason = repeatBlocked(bundle, i) ?? (afterMax ? "已用完培训次数，进入第 2 周并保留培训提示" : null);
  // 只回读紧接原周的同段重练。暂停保遍或后补实练时，不能用原遍次加一来推断。
  const ss: SegmentEntry[] = bundle.profile.segments;
  const currentAttempt = decision && i + 2 === ss.length && ss[i + 1].n === ss[i].n
    ? week1Decision(ctx, i + 1)?.attempt : undefined;
  return { gap, retainedAttempt, reason, currentAttempt };
}

const labels: Record<string, string> = {
  weight: "体重", cardioMinutes: "有氧分钟", checkinDays: "打卡天数", trainings: "训练次数", minimumTrainings: "最低可行次数", symptoms: "不适", falls: "摔倒", nearFalls: "差点摔倒", dizzy: "头晕",
  weightDrop: "体重明显下降", sickDays: "生病天数", half: "半量", tired: "没力气", sickOrMeds: "生病或换药", steadyCheck: "稳态自查",
};
const show = (v: unknown) => v === true ? "有" : v === false ? "无" : v === undefined ? "未记录" : String(v);
export function reviewChanges(before: Obj, after: Obj, templates: TemplatesSnapshot) {
  const changes = Object.keys(labels).filter(k => before[k] !== after[k])
    .map(k => `${labels[k]}从${show(before[k])}改为${show(after[k])}`);
  for (const k of new Set([...Object.keys(before.habits ?? {}), ...Object.keys(after.habits ?? {})])) {
    const a = before.habits?.[k], b = after.habits?.[k];
    if (a !== b) changes.push(`${k}达标天数从${show(a)}改为${show(b)}`);
  }
  const moves = (record: Obj) => new Map<string, Obj>((record.moves ?? []).map((m: Obj) => [m.move, m]));
  const past = moves(before), current = moves(after);
  const fields = [["spare", "余力次数"], ["allAtTop", "每组达到上限"], ["allDone", "每组做满"], ["easyTwice", "连续两次轻松"]];
  const answer = (v: unknown) => v === true ? "是" : v === false ? "否" : show(v);
  for (const id of new Set([...past.keys(), ...current.keys()])) {
    const old = past.get(id), now = current.get(id);
    const exercise = templates.manifest.exercises.find(e => e.id === id);
    const name = exercise?.short || exercise?.name || id;
    if (!now) changes.push(`移除${name}的原动作表现`);
    else if (!old) {
      const values = fields.filter(([k]) => now[k] !== undefined).map(([k, label]) => label + " " + answer(now[k]));
      changes.push(`新增${name}的动作表现（${values.join("、")}）`);
    } else for (const [k, label] of fields) {
      if (old[k] !== now[k]) changes.push(`${name} · ${label}从${answer(old[k])}改为${answer(now[k])}`);
    }
  }
  return changes;
}

function reportDay(db: DatabaseSync, {bundle,meta}: LoadedProfileState, conflict:Obj) {
  const event = bundle.dayEvents?.find(e => e.id === conflict.dayEventId);
  const session = conflict.sessionId && db.prepare("SELECT started_at FROM workout_sessions WHERE profile_id=? AND id=?")
    .get(meta.id, conflict.sessionId);
  return event ? ("priorDate" in event && event.priorDate) || event.date :
    session ? dateInZone(new Date(String(session.started_at)), meta.timezone) : conflict.reviewStart;
}

export function conflictStart(db: DatabaseSync, state: LoadedProfileState, now: Date): string | undefined {
  const { meta, bundle } = state;
  const ss: SegmentEntry[] = bundle.profile.segments;
  if (!meta.has_conflict) return;
  const conflict = JSON.parse(meta.conflict_json ?? "{}");
  const hit = ss.find(s => conflict.issues?.some((x: Obj) => x.path?.includes(reviewDataName(s))));
  if (hit) return hit.start;
  if (ss.some(s => s.start === conflict.reviewStart)) return conflict.reviewStart;
  const day = reportDay(db,state,conflict);
  if (!day) return;
  // 间隔的冲突定位原周，不能把间隔实练或不适改记到原七天。
  const today = dateInZone(now,meta.timezone);
  return ss.find((s,i) => s.start <= day && (day <= addDays(s.start,6) ||
    ((bundle.pausedWeekStarts?.includes(s.start) || bundle.resumeWeekStarts?.includes(s.start)) &&
      day < (ss[i + 1]?.start ?? today))))?.start;
}

/** 先定位到需更正的实际周。旧版已保存事实的档案直接续办，避免再填写同一周。 */
export function pendingEndRepair(db: DatabaseSync, state: LoadedProfileState, t: TemplatesSnapshot, now: Date) {
  const { meta, bundle } = state;
  const last = pilotEnd(bundle,t);
  if (!last) return;
  // 当天收到时尚不属于间隔。跨日后按实际记录核对，不能只靠上传当时写入的冲突标记。
  if (!meta.has_conflict) {
    const weeks: SegmentEntry[] = bundle.profile.segments;
    const gap = weeks.find((s,i) => s.n === last.n && weekGapEvidence({ ...bundle, now },i)?.restricted);
    if (!gap) return;
    const mismatch = collectProgressIssues(bundle,t,{now}).filter(i => i.level === "error" && i.code === "CONCLUSION_MISMATCH");
    if (!mismatch.length) return;
    const repair = planEndCorrection(db,meta,bundle,bundle,t,now,gap.start);
    if (!repair || repair.state === "unchanged" || !mismatch.every(i => repair.mismatchPaths.includes(i.path))) return;
    return { canRepair:repair.state === "update",start:gap.start,
      message:repair.state === "update" ? "间隔中的实际记录影响段末结论，请核对。原周复盘不用重填。" : repair.message };
  }
  const conflict = JSON.parse(meta.conflict_json ?? "{}");
  const focus = conflictStart(db, state, now);
  // 间隔补传会直接改变段末去向，但原七天的真实复盘不需要伪造一次更正。
  const date = reportDay(db,state,conflict);
  const lateGap = date && conflict.kind === "late_session_conflict" && !conflict.reviewStart &&
    !!focus && date > addDays(focus,6) && (bundle.resumeWeekStarts?.includes(focus) || bundle.pausedWeekStarts?.includes(focus)) &&
    !!(conflict.sessionId || conflict.dayEventId);
  if (!focus || (!lateGap && conflict.reviewStart !== focus) || !conflict.issues?.length ||
      !conflict.issues.every((i: Obj) => i.path?.endsWith(" conclusion"))) return;
  const repair = planEndCorrection(db,meta,bundle,bundle,t,now,focus);
  // 历史冲突既有原始路径也有当时给网页的日期标题。此处只定位，提交时仍按每份原件和实际错误逐项核对。
  if (!repair || repair.state === "unchanged" || !conflict.issues.every((i: Obj) =>
    repair.mismatchPaths.some(path => path === i.path || cleanText(path) === i.path))) return;
  return { canRepair:repair.state === "update", start:focus,
    message:repair.state === "update" ? lateGap
      ? "已收到补传记录。请按实际日期核对段末结论，原周复盘不用重填。"
      : "原周更正已保存。请核对更新后的段末结论，不用重填复盘。" : repair.message };
}

/** 只为有管理权的网页核对原周已发布的各项。汇总另算，不能用同名、同日或草稿替代完成编号。 */
function reviewActivities(db: DatabaseSync, state: LoadedProfileState, t: TemplatesSnapshot, week: SegmentEntry) {
  const { meta, bundle } = state;
  const spec = trainingReadiness(t, week.product);
  if (!spec?.schedule || !pilotProduct(spec) || spec.age !== meta.age) return;
  const choices = new Set([...spec.schedule.recoveries, ...spec.schedule.trainingOptions.map(item => item.id)]);
  const rows = intents(db, meta.id, "published", week.start, addDays(week.start, 6)).filter(row => row.entry.kind === "recovery");
  if (!rows.length) return;
  const completed = performed(db, meta.id, bundle).recoveries;
  const result = [];
  for (const row of rows) {
    const { date, relaxId, start, end } = row.entry;
    if (row.product !== week.product || row.weekStart !== week.start || row.templateHash !== t.templateHash ||
        !relaxId || !choices.has(relaxId) || date < week.start || date > addDays(week.start, 6)) return;
    result.push({ date, relaxId, start, end, ...(row.entry.elective ? { elective: row.entry.elective } : {}),
      status: completed.has(row.id) ? "completed" as const : row.activityState ?? "scheduled" as const });
  }
  return result;
}

export function reviewWorkspace(db: DatabaseSync, state: LoadedProfileState, t: TemplatesSnapshot, now: Date,
  opts: { symptoms?: boolean; startDate?: string; focusConflict?: boolean; actorId?:string; receiptOperationId?:string; webActivities?:boolean }) {
  const { bundle, meta } = state;
  const ss: SegmentEntry[] = bundle.profile.segments ?? [];
  const endRepair = pendingEndRepair(db,state,t,now);
  const focus = conflictStart(db, state, now) ?? endRepair?.start;
  const start = opts.startDate ?? (opts.focusConflict ? focus : undefined) ?? ss.at(-1)?.start;
  const i = ss.findIndex(s => s.start === start);
  if (i < 0) throw new AppError(422, "REVIEW_WEEK_UNKNOWN", "找不到对应的训练周，请刷新后核对开始日期");
  const s = ss[i], row = savedReview(db, meta.id, s);
  const saved = row ? { record: JSON.parse(row.review_json) as Obj, md: row.review_md, legacy: !!row.readonly_legacy } : null;
  const form = reviewForm(weekBundle(bundle, i), t, { now, symptoms: opts.symptoms ?? saved?.record.symptoms });
  if ("error" in form) throw new AppError(422, "REVIEW_FORM_UNAVAILABLE", form.error);
  const historical = i !== ss.length - 1;
  let repeatIssue: string | null;
  let currentAttempt: number | undefined;
  if (historical) {
    const check = historicalRepeat(bundle, i, t, now, form.symptomsLocked || opts.symptoms === true);
    currentAttempt = check.currentAttempt;
    form.pauseGap = check.gap;
    if (check.retainedAttempt) form.retainedAttempt = true;
    repeatIssue = check.reason;
    form.next = []; form.training = null; form.cardio = [];
  } else repeatIssue = repeatBlocked(bundle, i);
  const history = row ? db.prepare("SELECT * FROM review_versions WHERE review_id=? ORDER BY profile_version DESC").all(row.id).map(r => ({
    record: JSON.parse(String(r.review_json)) as Obj, md: String(r.review_md), changedAt: String(r.changed_at),
    replaced: r.replaced_week_json ? JSON.parse(String(r.replaced_week_json)) as SegmentEntry : null,
  })) : [];
  const courses = db.prepare("SELECT segment, week, status, count(*) AS n FROM courses WHERE profile_id=? GROUP BY segment, week, status")
    .all(meta.id);
  const sessionDays = bundle.sessions.filter(s => Number.isFinite(Date.parse(s.raw.startedAt)))
    .map(s => dateInZone(new Date(s.raw.startedAt), meta.timezone));
  const weeks = ss.map(e => ({
    n: e.n, week: e.week, start: e.start, saved: !!bundle.reviewData[reviewDataName(e)],
    sessions: sessionDays.filter(d => d >= e.start && d <= addDays(e.start, 6)).length,
    // 掌握评估允许跨日补做，按被评的那一遍归属。其他评估仍按实际日期列出。
    assessments: bundle.assessments.filter(({ raw }) => raw.kind === "培训"
      ? raw.segment === e.n && raw.start === e.start
      : raw.date >= e.start && raw.date <= addDays(e.start, 6)).map(a => String(a.raw.kind)),
    progress: (bundle.profile.progressLog ?? []).filter((p: Obj) => p.date >= e.start && p.date <= addDays(e.start, 6))
      .map((p: Obj) => `${p.date} ${p.move} · ${p.rule}`) as string[],
    active: Number(courses.find(c => c.segment === e.n && c.week === e.week && c.status === "active")?.n ?? 0),
    retired: Number(courses.find(c => c.segment === e.n && c.week === e.week && c.status === "invalidated")?.n ?? 0),
  }));
  const evidence = weekDaySummary(bundle, s.start);
  const issues: { path: string; message: string }[] = meta.has_conflict ? JSON.parse(meta.conflict_json ?? "{}").issues ?? [] : [];
  const end = pilotEnd(bundle, t);
  const activities = opts.webActivities && opts.actorId && !meta.withdraw_requested_at && !meta.adult_pending
    ? reviewActivities(db, state, t, s) : undefined;
  const calendar = { ...calendarTotals(db,meta.id,bundle,s.start), ...(activities ? {activities} : {}) };
  const context = buildAssessContext(bundle, t, { now });
  const changeRequired = bodyChangeIssue(context)?.requirement ??
    (bundle.profile.screening?.recheckPending ? "changeScreen" as const : undefined);
  const returnDue = !historical && !bundle.calendar?.paused && s.week < 4 && !!bundle.resumeWeekStarts?.includes(s.start);
  const returnWeek = bundle.resumeWeekStarts?.includes(s.start) && !bundle.pausedWeekStarts?.includes(s.start) && (historical || returnDue);
  // 当第八天的迟传在接续前曾触发原周计数冲突，按七天重算后可能已无需改动数字。
  // 不主动清除锁，由本人核对原件后照正式保存路径重新检查。
  const returnRecheck = returnDue && saved && !saved.legacy && focus === s.start && issues.length > 0 &&
    JSON.parse(meta.conflict_json ?? "{}").kind === "late_session_conflict" &&
    issues.every(i => i.path?.includes(reviewDataName(s))) &&
    !collectProgressIssues(bundle,t,{now}).some(i => i.level === "error" && i.path.includes(reviewDataName(s)));
  return { form, calendar, ...(returnRecheck ? { returnRecheck:true } : {}), ...(returnWeek ? { returnWeek } : {}), ...(returnDue ? { returnDue } : {}), version: meta.version, saved, history, weeks, historical, focus, issues, changeRequired, doctorRequired: !doctorNeed(context).ok,
    hasEndAssessment: !!end && s.n === end.n, endRepair,
    crossSegment: historical ? crossSegmentReview(db, meta, bundle, t, now, s, focus) : undefined,
    endReceipt:bundle.extraIssues?.length ? undefined : endReceipt(db, meta, s.start, opts.actorId, opts.receiptOperationId),
    ...(!historical && pauseEndStatus(db, t, state, now)),
    evidence: { symptoms: evidence.symptoms, falls: evidence.falls, nearFalls: evidence.nearFalls, dizzy: evidence.dizzy, minimumTrainings: evidence.minimumTrainings },
    repeatBlocked: repeatIssue, ...(currentAttempt !== undefined ? { currentAttempt } : {}) };
}
