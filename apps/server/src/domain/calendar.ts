import type { DatabaseSync } from "node:sqlite";
import { eligibleRecovery, priorRecovery, keepsRecoveryWindow } from "./friday-recovery.ts";
import { z } from "zod";
import { isDeepStrictEqual } from "node:util";
import { activityLocks, moveBlocked } from "./activity-window.ts";
import {
  addDays, adjacentFormalProblem, buildAssessContext, clockMinutes, dateInZone, hhmmInZone, dayRows, doctorNeed, planType, suggestedDay,
  formalProblem, preExportErrors, exportProfileCourse,
  scheduleWindow, timelineProblem, weekday,
} from "@yangxia/course-core";
import type { CalendarEntry, CalendarPublication, ScheduleCalendar } from "../api/contracts.ts";
import { assertProfileAccess, type AuthActor } from "../auth/permissions.ts";
import { newId } from "../crypto/tokens.ts";
import { writeAuditLog } from "../db/audit.ts";
import { loadProfileState, type LoadedProfileState } from "../db/bundle.ts";
import { actualAssignments, calendarTotals, pilotProduct, finishedActivities, hasCalendarHistory, options, knownFormal, intents, performed, planState, putEntry, requireRunning } from "../db/calendar.ts";
import { AppError, withProfileLock } from "../db/lock.ts";
import { isStart, noteDayConflict } from "../db/day-data.ts";
import type { TemplatesSnapshot } from "../templates/manager.ts";
import { trainingReadiness } from "../templates/readiness.ts";
import { assertConsent, assertNotWithdrawn } from "./consent-ops.ts";
import { invalidateAffectedCoursesInTx, invalidateCourseDayInTx, isPreEntryOnboarding, publishInTx, schedulePreview } from "./profile-ops.ts";
import { resumeCheck, resumePlan, unsettledStarts } from "./resume.ts";

const timed = { date: z.iso.date(), start: z.string().length(5), end: z.string().length(5) };
const itemSchema = z.discriminatedUnion("kind", [
  z.object({
    ...timed, kind: z.literal("formal"), day: z.string().min(1).max(12), half: z.boolean().optional(),
    picks: z.record(z.string().min(1).max(64), z.string().min(1).max(64)).optional()
  }).strict(),
  z.object({ ...timed, kind: z.literal("recovery"), relaxId: z.string().min(1).max(24), elective: z.literal("full-stretch").optional() }).strict(),
  z.object({ date: z.iso.date(), kind: z.literal("empty") }).strict()
]);
export const CalendarSchema = z.object({
  expectedVersion: z.number().int().positive(), date: z.iso.date(), templateHash: z.string().min(1),
  action: z.enum(["save", "publish", "pause", "resume"]), entries: z.array(itemSchema).min(1).max(56).optional(),
  pilotRevision: z.literal(1).optional(),
  confirmedNoFall: z.boolean().optional(), confirmReplace: z.boolean().optional(), next: z.enum(["repeat", "advance"]).optional(),
}).strict();
type Input = z.infer<typeof CalendarSchema>;
const refuse = (message: string): never => { throw new AppError(422, "CALENDAR_BLOCKED", message) };
const entryNotice = "请先按排课页的提示办理入门评估，再安排本周或更改计划状态。";
const upgradeNotice = "请先更新配套模板并联网刷新，补齐青少年练前规则。目前只能暂停计划或撤回原安排。";

export { verifiedStretchGuides } from "./friday-recovery.ts";

/** 有实际开练或发布历史时仍须能暂停。此处只管排课入口，不替代补办时对设备、归属等的核对。 */
export function entryRequiredForCalendar(db: DatabaseSync, { meta, bundle }: LoadedProfileState) {
  return isPreEntryOnboarding(bundle) && !bundle.dayEvents?.length &&
    !db.prepare("SELECT 1 FROM courses WHERE profile_id=? LIMIT 1").get(meta.id) && !hasCalendarHistory(db, meta.id);
}

export function scheduleCalendar(db: DatabaseSync, t: TemplatesSnapshot, id: string, now: Date, recoveryActor?: AuthActor): ScheduleCalendar | undefined {
  const state = loadProfileState(db, id, { now });
  const { meta, bundle } = state;
  const available = options(state, t);
  const status = planState(db, id);
  if (!available && !status.managed) return;
  const entryRequired = entryRequiredForCalendar(db, state);
  const { today, ...window } = scheduleWindow(now, meta.timezone);
  const through = window.through;
  // 旧规则仍能定位历史安排、核对暂停和撤回，不能继续用它建议或生成新安排。
  const policy = available && trainingReadiness(t, available.seg.product) ? available.policy : undefined;
  const weekStart = available?.policy.start, weekEnd = weekStart && addDays(weekStart, 6);
  const locks = performed(db, id, bundle).locked;
  const published = actualAssignments(db, id, bundle, t.templateHash, today, through);
  const pilot = pilotProduct(available?.spec);
  const { refreshAfter, ...protections } = activityLocks(db,state,t,today,now,published,locks,pilot);
  if (refreshAfter !== undefined) window.millisecondsUntilRefresh = Math.min(window.millisecondsUntilRefresh, refreshAfter);
  // 仅供用户主动预填下周。给出本周已过去的活动及时段，不携带执行结果或私人提醒。
  let currentWeekActivities: CalendarEntry[] | undefined;
  if (pilot && available && window.nextStart) {
    const from = addDays(window.nextStart, -7), until = addDays(today, -1);
    const pastDrafts = intents(db, id, "draft", from, until);
    const draftDays = new Set(pastDrafts.map(r => r.entry.date));
    const completed = performed(db, id, bundle).recoveries;
    const past = intents(db, id, "published", from, until)
      .filter(r => r.product === available.seg.product && r.templateHash === t.templateHash && r.entry.kind === "recovery");
    const protectedSlots = past.filter(r => r.activityState || completed.has(r.id));
    currentWeekActivities = [
      ...pastDrafts.filter(r => r.product === available.seg.product && r.templateHash === t.templateHash &&
        r.entry.kind === "recovery" && !protectedSlots.some(a => a.entry.date === r.entry.date &&
          a.entry.relaxId === r.entry.relaxId)).map(r => r.entry),
      ...past.filter(r => completed.has(r.id) || (!draftDays.has(r.entry.date) && !r.activityState)).map(r => r.entry),
    ].filter(entry => !entry.elective).sort((a,b) => (a.date+a.start).localeCompare(b.date+b.start));
  }
  const locked = [...locks].filter(d => d >= today && d <= through);
  const draftRows = intents(db, id, "draft", today, through);
  const saved = intents(db, id, "published", today, through);
  // 留空是本人对日期的选择。模板更新只会令旧课失效，不自动把休息日当成待排的空位。
  const clearedDates = saved.filter(r => r.entry.kind === "empty").map(r => r.entry.date);
  const pending = saved.filter(r => r.entry.kind !== "empty" && !published.some(p => p.id === r.id));
  const drafted = new Set(draftRows.map(r => r.entry.date));
  const displayed = [...draftRows, ...pending.filter(r => !drafted.has(r.entry.date))];
  const drafts = displayed.map(r => r.entry);
  const unknownFormalDates = displayed.filter(r => r.entry.kind === "formal" && r.product !== available?.seg.product)
    .map(r => r.entry.date);
  const suggestions: CalendarEntry[] = [];
  const notes: string[] = [];
  if (available && !policy) {
    notes.push(upgradeNotice);
    // 同日可能另有草稿。失效的旧发布只列在核对说明里，不能混入可用课程或顶掉草稿。
    for (const { entry } of pending) {
      const label = entry.kind === "formal" ? entry.day + " 日" : "独立活动";
      notes.push(`${entry.date} · 原发布已失效 · ${entry.start}–${entry.end} ${label}`);
    }
  } else if (pending.length) notes.push("部分安排已失效，原意向仍保留。请按当前模板和实际周次重新核对。");
  const schedule = policy?.schedule;
  const occupied: [string, string][] = [];
  if (policy && schedule) {
    const known = knownFormal(db, state, t, policy);
    const from = addDays(policy.start, -1), until = addDays(policy.start, 7);
    for (const [date, day] of known) if (date >= from && date <= until) occupied.push([date, day]);
    for (let d = today < policy.start ? policy.start : today; d <= through; d = addDays(d, 1)) {
      const day = suggestedDay(policy, d);
      if (!day || locked.includes(d) || known.has(d)) continue;
      const issue = d >= policy.start && d <= weekEnd!
        ? formalProblem(policy, new Map(known).set(d, day))
        : adjacentFormalProblem(policy, known, d, day);
      if (issue) continue;
      suggestions.push({ date: d, kind: "formal", day });
      known.set(d, day);
    }
    notes.push(schedule.fixed ? (policy.reduced ? "按原减量日安排，不挪日或补课。" : "按成品指定日期上午安排，不挪日或补课。") : "正式训练和相邻日期按计划中的训练周核对。若周一仍在同一训练周内，次数不重置。");
  }
  const summary = weekStart ? calendarTotals(db, id, bundle, weekStart) : undefined;
  const duration = (r: ScheduleCalendar["recoveryOptions"][number] & { week3Seconds?: number }) => ({
    id: r.id, label: r.label, text: r.text, seconds: available && available.seg.week >= 3 ? r.week3Seconds ?? r.seconds : r.seconds
  });
  const resume = status.paused && !entryRequired ? resumeCheck(db, t, state, now)
    : { resumeIssues: status.paused ? [entryNotice] : [], resumeNotes: [] };
  notes.push(...resume.resumeNotes);
  let fridayRecovery: ScheduleCalendar["fridayRecovery"];
  if (recoveryActor && pilot && policy && !status.paused && !entryRequired) {
    const window = eligibleRecovery(db, state, t, recoveryActor, now);
    if (window && window.date >= today && window.date <= through && !locks.has(window.date) &&
        !pending.some(r => r.entry.date === window.date) &&
        !occupied.some(([date]) => date === window.date) &&
        [...draftRows, ...saved].every(r => r.entry.date !== window.date || r.templateHash === t.templateHash &&
          r.product === policy.product && keepsRecoveryWindow(r.entry))) fridayRecovery = window;
  }
  return {
    ...(pilot ? {pilot, currentWeekActivities, ...protections} : {}),
    ...(fridayRecovery ? { fridayRecovery } : {}),
    savedDraftDates: [...drafted],
    outdatedDraftDates: [...new Set(draftRows.filter(r => r.templateHash !== t.templateHash ||
      r.product !== available?.seg.product).map(r => r.entry.date))],
    stalePublished: pending.map(({ entry, product, id, batchId }) => ({
      ...entry, product: String(product), id, batchId,
    })),
    entryRequired, policy, knownFormal: occupied, clearedDates,
    withdrawableDates: [...new Set(saved.filter(r => r.entry.kind !== "empty").map(r => r.entry.date))],
    staleDates: [...new Set(pending.map(r => r.entry.date))], managed: status.managed, paused: status.paused, pauseDate: status.pauseDate, ...window,
    weekStart, weekEnd, target: policy?.target ?? 0, completed: summary?.completed ?? 0, recoveryCompleted: summary?.recoveryCompleted ?? 0,
    ...(summary?.electiveCount ? { electiveCount: summary.electiveCount, electiveCompleted: summary.electiveCompleted } : {}),
    recoveryOptions: available?.spec.relax.filter(r => schedule?.recoveries.includes(r.id)).map(duration) ?? [],
    trainingOptions: schedule?.trainingOptions.map(duration) ?? [], exclusiveGroups: schedule?.exclusiveGroups ?? [],
    published, drafts, ...(unknownFormalDates.length ? { unknownFormalDates } : {}), locked, notes, suggestions, ...resume
  };
}

function retire(db: DatabaseSync, id: string, date: string, status: "draft" | "published", now: Date) {
  if (status === "published") {
    const courses = db.prepare(`SELECT id FROM courses WHERE profile_id=? AND status='active' AND assignment_id IN
      (SELECT id FROM calendar_entries WHERE profile_id=? AND local_day=? AND status='published')`).all(id, id, date);
    for (const row of courses) invalidateCourseDayInTx(db, id, String(row.id), "已按日期调整安排", now.toISOString());
  }
  db.prepare("UPDATE calendar_entries SET status='retired' WHERE profile_id=? AND local_day=? AND status=?").run(id, date, status);
}

function confirm(input: Input) {
  if (!input.confirmReplace) throw new AppError(409, "CONFIRM_REPLACE", "请先核对要撤回的日期和未同步设备，再确认。");
}

function sameEntry(left: CalendarEntry, right: CalendarEntry) {
  // 表单可能省略整量标记或传入空轮换。只有语义相同的项目才能沿用原编号。
  const shape = (e: CalendarEntry) => [e.kind,e.date,e.start,e.end,e.day,e.relaxId,e.elective,!!e.half,e.picks ?? {}];
  return isDeepStrictEqual(shape(left),shape(right));
}

export function validatePilotEntries(db: DatabaseSync,t: TemplatesSnapshot,actor:AuthActor,id:string,raw:unknown,now:Date) {
  if (actor.sessionKind !== "web") throw new AppError(403,"FORBIDDEN","请在管理端办理排课。");
  const meta=assertProfileAccess(db,actor,id,"manage");
  assertNotWithdrawn(meta);
  const input=CalendarSchema.parse(raw);
  const state=loadProfileState(db,id,{now});
  if (input.action!=="publish" || input.pilotRevision!==1 || !pilotProduct(options(state,t)?.spec) ||
      input.expectedVersion!==meta.version || input.date!==dateInZone(now,meta.timezone) ||
      t.templateHash!==input.templateHash || entryRequiredForCalendar(db,state)) refuse("请刷新并重新核对本周安排。");
  applyEntries(db,t,actor,state,{...input,confirmReplace:true},now,true);
}

function applyEntries(db: DatabaseSync, t: TemplatesSnapshot, actor: AuthActor, state: LoadedProfileState, input: Input, now: Date, previewOnly=false, recoveryClient=false) {
  const { meta, bundle } = state;
  const id = meta.id;
  requireRunning(db, id);
  const available = options(state, t);
  if (!available || !input.entries?.length) return refuse("请核对当前成品与排课内容，旧版模板须更新后使用周课表。");
  const { spec, policy, seg } = available;
  const { today, through } = scheduleWindow(now, meta.timezone);
  const publish = input.action === "publish";
  const withdrawalOnly = !trainingReadiness(t, seg.product);
  if (withdrawalOnly && (!publish || input.entries.some(e => e.kind !== "empty"))) refuse(upgradeNotice);
  if (publish && !bundle.calendar && unsettledStarts(db, id).length)
    refuse("旧课有开练记录未匹配到练习记录。请先暂停计划、同步所有设备，再到“每周状态与其他运动”和本人核对。");
  const { locked } = performed(db, id, bundle);
  const pilot=pilotProduct(spec);
  const partial=pilot && input.pilotRevision===1;
  const published=actualAssignments(db,id,bundle,t.templateHash,today,through);
  const protection=activityLocks(db,state,t,today,now,published,locked,partial);
  const preserve=new Set<string>();
  const unchanged=new Set<CalendarEntry>();
  const byDate = new Map<string, typeof input.entries>();
  for (const entry of input.entries) byDate.set(entry.date, [...byDate.get(entry.date) ?? [], entry]);
  const formal = knownFormal(db, state, t, policy);
  const end = addDays(policy.start, 6);
  const actionDates = [...byDate.keys()];
  const dayIntents = (status: "draft" | "published") => intents(db, id, status, today, through)
    .filter(row => byDate.has(row.entry.date));
  const currentDraft = dayIntents("draft");
  const currentPublished = dayIntents("published");
  const originals = [...currentDraft, ...currentPublished];
  const choosingRecovery = input.entries.some(e => "elective" in e && e.elective);
  if (choosingRecovery || originals.some(r => r.entry.elective)) {
    if (previewOnly) refuse("全身拉伸选修由本人单独选择，不能交给模型调换。");
    if (!partial || !recoveryClient)
      throw new AppError(426, "UPGRADE_REQUIRED", "本日涉及周五恢复选修，请刷新新版网页，核对后再办理。");
    if (choosingRecovery) assertConsent(db, t, meta, "出课");
    const window = choosingRecovery ? eligibleRecovery(db, state, t, actor, now) : undefined;
    for (const [date, items] of byDate) {
      const day = originals.filter(r => r.entry.date === date);
      const existing = day.some(r => r.entry.elective);
      if (!items.some(e => "elective" in e && e.elective)) {
        if (existing && items.some(e => e.kind === "formal" || e.kind === "recovery" && (e.relaxId === "stretch" || e.relaxId === "ride")))
          refuse("请先移除原恢复选修，核对后再安排主课、普通拉伸或慢骑。");
        continue;
      }
      if (!window || window.date !== date || formal.has(date) ||
          day.some(r => !keepsRecoveryWindow(r.entry) || r.templateHash !== t.templateHash || r.product !== seg.product ||
            (r.weekStart !== null && !published.some(a => a.id === r.id))))
        refuse("这个周五暂不能选择全身拉伸。请核对本人当前训练周、当天状态和原有安排。");
      // 从首次选修草稿到首次发布，都不得顺带删除或挪动原活动，包括被草稿遮住的原发布。
      if (!currentPublished.some(r => r.entry.date === date && r.entry.elective) &&
          day.some(r => !items.some(e => sameEntry(r.entry, e))))
        refuse("添加恢复选修时请保留周五原活动及时段，如需调整请先单独核对并发布。");
    }
  }
  if (actionDates.some(d => d < today || d > through)) refuse("只能选择今天至本周日。档案当地周六 18:00 起可预排下周。");
  const releasing = publish && input.entries.some(i => i.kind !== "empty");
  if (releasing) {
    assertConsent(db, t, meta, "出课");
    if (meta.has_conflict || !doctorNeed(buildAssessContext(bundle, t, { now })).ok) refuse("请先核对记录冲突和医生同意。");
    const error = preExportErrors(bundle, t, { now })[0];
    if (error) refuse(error.message);
  }
  for (const [date, entries] of byDate) {
    if (locked.has(date)) refuse(`${date} 已开练或已经记录，不能覆盖。`);
    const empty = entries[0].kind === "empty";
    const replacing = publish && intents(db, id, "published", date, date).some(r => r.entry.kind !== "empty");
    if (withdrawalOnly && !replacing) refuse(upgradeNotice);
    // 尚未放行只能存意向。允许明确撤回旧课，但不能借新留空提前切换整份档案的发布方式。
    if (publish && date < policy.start && !(empty && replacing))
      refuse(`${date} 早于本训练周。请从 ${policy.start} 起选择日期，原意向可以保留。`);
    if (publish && date > end && !(empty && replacing))
      refuse(`${date} 对应的处方周尚未放行，请先保存意向并完成复盘。`);
    if (entries.some(e => e.kind === "recovery" && !e.elective && (e.relaxId === "stretch" || e.relaxId === "ride")) &&
        priorRecovery(db, id, date, "ordinary", t.templateHash)) refuse("这天已有恢复选修记录。请保留原记录，不重复安排拉伸或慢骑。");
    const original=published.filter(a=>a.date===date);
    const frozen=finishedActivities(original);
    for (const item of original) {
      const same=entries.find(entry=>sameEntry(entry,item));
      if (item.activityState==="started" || (item.completed || item.activityState==="skipped") && (!same || !partial))
        refuse(date+" 已有活动记录，请保留原项目及时段。");
      if (same && partial && publish) {
        preserve.add(item.id);
        unchanged.add(same);
      }
    }
    const previous = bundle.profile.segments.at(-2);
    if (publish && date === today && previous?.n === seg.n && bundle.resumeWeekStarts?.includes(previous.start) &&
        entries.some(e => e.kind !== "empty" && !unchanged.has(e) && e.start.replace(":", "") < hhmmInZone(now,meta.timezone)))
      refuse(date + " 的开始时间已过。请修改当天时段或另选日期，未选的草稿会保留。");
    if(pilot && date===today && moveBlocked(state,t,today,published)) {
      const old=original.find(a=>a.kind==="formal"), replacement=entries.find(e=>e.kind==="formal");
      const moved=old && input.entries.some(e=>e.kind==="formal" && e.date!==today && e.day===old.day);
      // 病后首次发布由原有半量校验把关，不能误作把别日的课移到今天。
      // 草稿可先占建议时段，既不签发课程，也不代替使用者选择半量。发布时仍须显式选择。
      const recoveryFirst = !old && replacement && (!publish || replacement.half) && protection.allowInitialHalfToday &&
        !published.some(e=>e.kind==="formal" && e.day===replacement.day);
      if (moved || !recoveryFirst && !empty && (old && !replacement || replacement && (!old || !sameEntry(old,replacement))))
        refuse("今天已有训练限制或需要核对的记录，不能更换主课。");
    }
    const reason = timelineProblem(entries, spec, seg.week, frozen);
    if (reason) refuse(`${date} · ${reason}`);
    const session = entries.find(e => e.kind === "formal");
    formal.delete(date);
    if (session) {
      if (!policy.days.includes(session.day) && (publish || date <= end)) refuse(`${date} 的训练日不属于本周训练单。`);
      const plan = t.plans!.products[seg.product];
      if (!plan.segments[planType(seg)]?.days.includes(session.day)) refuse("请选择成品中的训练日");
      // 意向里也只写可核对的动作编号，不能把轮换字段用作备注。
      if (session.picks && Object.keys(session.picks).length) {
        const rows = dayRows(plan, t.rules!, bundle.profile, planType(seg), seg.week, session.day);
        for (const [name, pick] of Object.entries(session.picks)) {
          if (!rows.some(r => r.trim.kind === "rotate" && r.trim.group === name && r.moves.includes(pick)))
            refuse(`${date} 的轮换选择不属于所选训练日，请重选。`);
        }
      }
      if (policy.schedule.fixed && !(policy.reduced ? policy.schedule.reduced : policy.schedule.standard).includes(weekday(date))) refuse(`${date} 不在成品指定日期。`);
      if (publish) {
        const preview = schedulePreview(db, t, id, now, session)[session.day];
        if (partial && !preview?.budgetMinutes) refuse(`${date} 暂时不能核对课程用时，请刷新并重新选择。`);
        if (previewOnly && !unchanged.has(session)) {
          const exp = exportProfileCourse(bundle, t, {
            week: seg.week, day: session.day, picks: session.picks, half: session.half, now,
          });
          if (!exp.course || !exp.envelope || exp.issues.some(issue => issue.level === "error"))
            refuse(`${date} 的正式课未通过出课核对，请按页面提示重新选择。`);
        }
        const minutes = preview?.budgetMinutes ?? 0;
        if (clockMinutes(session.end) - clockMinutes(session.start) < minutes) refuse(`${date} 至少预留约 ${minutes} 分钟，另为手动环节留时间。`);
      }
      formal.set(date, session.day);
    }
    if (replacing) confirm(input);
  }
  if (publish) {
    const issue = formalProblem(policy, formal);
    if (issue && releasing) refuse(issue);
    if (previewOnly) return;
    if (state.activeCourseRows.some(r => !r.assignment_id)) {
      confirm(input);
      for (const row of state.activeCourseRows) if (!row.assignment_id)
        invalidateCourseDayInTx(db, id, row.id, "旧课未绑定日期，已改用周课表", now.toISOString());
    }
  }
  // 先撤销全部受影响日期再重发，任何一天拒绝时整笔事务回滚。
  for (const date of byDate.keys()) {
    // 旧青少年模板只允许撤回发布。留空标记不表示放弃另存的意向。
    if (!withdrawalOnly) retire(db, id, date, "draft", now);
    if (publish && partial) {
      // 只撤下有变化的项目。不能因为修改散步重发未改的正式课，更不能改掉已完成证据。
      for (const row of intents(db,id,"published",date,date)) {
        if (preserve.has(row.id)) continue;
        const course=state.activeCourseRows.find(c=>c.assignment_id===row.id);
        if(course) invalidateCourseDayInTx(db,id,course.id,"已按日期调整安排",now.toISOString());
        db.prepare("UPDATE calendar_entries SET status='retired' WHERE profile_id=? AND id=?").run(id,row.id);
      }
    } else if (publish) retire(db, id, date, "published", now);
  }
  for (const entry of input.entries) {
    if (unchanged.has(entry)) continue;
    const key = putEntry(db, id, entry, seg.product, t.templateHash, publish ? policy.start : undefined);
    if (!publish || entry.kind !== "formal") continue;
    const result = publishInTx(db, t, actor, meta, { ...entry, date: today, week: seg.week, confirmedNoFall: input.confirmedNoFall }, now, key);
    db.prepare("UPDATE calendar_entries SET batch_id=? WHERE id=?").run(result.batchId, key);
  }
}

export function changeCalendar(db: DatabaseSync, t: TemplatesSnapshot, actor: AuthActor, id: string, input: Input, now: Date, recoveryClient = false, verifyOnly = false) {
  if (actor.sessionKind !== "web") throw new AppError(403, "FORBIDDEN", "请在管理端办理排课。");
  // 先核身份，不能让无管理权的请求从版本冲突中获知档案状态。
  assertProfileAccess(db, actor, id, "manage");
  return withProfileLock(db, id, input.expectedVersion, meta => {
    assertProfileAccess(db, actor, id, "manage");
    assertNotWithdrawn(meta);
    const today = dateInZone(now, meta.timezone);
    if (input.date !== today || input.templateHash !== t.templateHash)
      throw new AppError(409, "VERSION_CONFLICT", "档案当地日期或模板已变化，请刷新后核对原日期。");
    const state = loadProfileState(db, id, { now });
    if (entryRequiredForCalendar(db, state)) refuse(entryNotice);
    if (verifyOnly) {
      if (input.action !== "publish") throw new AppError(422, "PREVIEW_ACTION", "只能预览这次发布。");
      // 与真正写入走相同核对，包括选修、拆课、替换、活动锁与实际生成。预览不留下任何课程或草稿变化。
      db.exec("SAVEPOINT calendar_preview");
      applyEntries(db, t, actor, state, input, now, false, recoveryClient);
      invalidateAffectedCoursesInTx(db, id, t, now);
      db.exec("ROLLBACK TO calendar_preview; RELEASE calendar_preview");
      return { ok: true, version: meta.version };
    }
    if (input.action === "pause") {
      requireRunning(db, id);
      if (meta.age === "a06" || (!state.bundle.calendar && !options(state, t)))
        refuse("这份档案暂不支持周课表暂停，请核对所选成品和配套模板。");
      if (state.activeCourseRows.length || intents(db, id, "published", today, "9999-12-31").some(r => r.entry.kind !== "empty")) confirm(input);
      db.prepare("INSERT INTO plan_pauses(id,profile_id,local_day,started_at,week_start) VALUES(?,?,?,?,?)")
        .run(newId(), id, today, now.toISOString(), state.bundle.profile.segments?.at(-1)?.start ?? null);
      // 取得回执后可能改答、退出，不能假定已练或自动清掉回执。复用当天事实核对及补传重核。
      for (const date of unsettledStarts(db, id)) noteDayConflict(db, id, date);
      for (const row of state.activeCourseRows) invalidateCourseDayInTx(db, id, row.id, "训练计划已暂停", now.toISOString());
      const facts = performed(db, id, state.bundle);
      const started = new Set(state.bundle.dayEvents?.filter(isStart).map(e => e.batchId));
      const drafts = intents(db, id, "draft", today, "9999-12-31");
      for (const row of intents(db, id, "published", today, "9999-12-31")) {
        // 已散步不等于其余时段已完成。恢复时不得让尚未开始的活动自动生效。
        if (facts.recoveries.has(row.id) || row.activityState==="skipped" || (row.batchId && started.has(row.batchId))) continue;
        if (!row.activityState && !drafts.some(d => d.entry.date === row.entry.date)) putEntry(db, id, row.entry, String(row.product), String(row.templateHash));
        db.prepare("UPDATE calendar_entries SET status='retired' WHERE id=?").run(row.id);
      }
    } else if (input.action === "resume") {
      resumePlan(db, t, state, now, actor.userId, input.next);
    } else applyEntries(db, t, actor, state, input, now, false, recoveryClient);
    db.prepare("UPDATE profiles SET version=version+1,updated_at=? WHERE id=?").run(now.toISOString(), id);
    if (input.action !== "save") invalidateAffectedCoursesInTx(db, id, t, now);
    writeAuditLog(db, {
      actorUserId: actor.userId, actorSessionId: actor.sessionId, profileId: id,
      action: "calendar." + input.action, fields: ["calendar"], ruleOrReason: "calendar", now
    });
    const result = { ok: true, version: meta.version + 1 };
    if (input.action !== "publish") return result;
    const dates = new Set(input.entries!.map(e => e.date));
    const entries = intents(db, id, "published", today, scheduleWindow(now, meta.timezone).through)
      .filter(r => r.entry.kind !== "empty" && dates.has(r.entry.date))
      .map(r => ({ id: r.id, date: r.entry.date, batchId: r.batchId }));
    const batches = new Set(entries.flatMap(e => e.batchId ? [e.batchId] : []));
    const courses = db.prepare(`SELECT id,batch_id,snapshot_hash FROM courses
      WHERE profile_id=? AND status='active' AND assignment_id<>''`).all(id)
      .filter(r => batches.has(String(r.batch_id)))
      .map(r => ({ id: String(r.id), batchId: String(r.batch_id), snapshotHash: String(r.snapshot_hash) }));
    return { ...result, publication: { entries, courses } satisfies CalendarPublication };
  });
}
