// 事务级核心业务操作（供 REST API 与阶段 3 Agent 工具共同调用，保证规则 100% 同源）：
// 全部写入走单档案 BEGIN IMMEDIATE 锁 + 乐观锁 + engine.ts 门禁 + 脱敏审计 + 过重旧课自动作废。
import { isDeepStrictEqual } from "node:util";
import { isLessonProduct, normalizeSession, validateSession } from "@yangxia/course-core";
import { planState, recheckFormal, requireRunning } from "../db/calendar.ts";
import { retireIntakeReceipts } from "./prepare-store.ts";
import type { DatabaseSync } from "node:sqlite";
import {
  ASSESS_FORMAT,
  advanceBlockedBy, advanceSchool, annualFrom, preserveSwitchScreening, retainProgressConditions,
  activeAddOns, choiceGroups, uncoveredChoiceGroups, type ChoiceGroup,
  addOnIssues, addDays, bodyStateOn,
  ageAt,
  assessRules,
  param,
  productInfo,
  auditProfileBundle,
  bodyChangeIssue, needsChangeAssessment, pauseForScreening, reviewedChanges,
  buildAssessContext,
  checkRecord,
  checkSheet,
  courseTimeIssues,
  sheetMark,
  doctorNeed,
  cleanText,
  collectProgressIssues, checkProgressLog,
  currentSegment,
  DECLARATION,
  detectInvalidatedCourses,
  evaluateAssessment,
  exportProfileCourse,
  availableCourseVariants,
  missingScreening,
  profileDayState,
  sameJson,
  firstSegmentTraining,
  trainingRules,
  generateProfileSheet,
  isValidTimeZone,
  dateInZone,
  estimateCourseSeconds,
  exportCourse, planDays, planType,
  positionedFollow,
  nextSegmentOptions,
  dayContext,
  trainingWeekOf,
  nextWeekEntry,
  nextWeekGoalRevert,
  openNextSegment,
  prepareSessionImport,
  PROFILE_FORMAT,
  progressOn,
  REVIEW_FORMAT,
  reviewDataName, weekDaySummary, type SegmentEntry,
  reviewForm,
  reviewName,
  validateProfile,
  weekGoal,
  type NextChoice,
  type Course,
  type CourseDeliveryEnvelope,
  type InvalidatedCourse,
  type Issue,
} from "@yangxia/course-core";
import type { DayPreview } from "../api/contracts.ts";
import { verifiedDayFigures } from "./friday-recovery.ts";
import type { AuthActor } from "../auth/permissions.ts";
import { withInitialMembership } from "./membership.ts";
import { isTeenMemberAccount } from "../auth/permissions.ts";
import { previewResumeEvidence, recordResumeEvidence } from "../db/resume-evidence.ts";
import { newId, sha256Hex } from "../crypto/tokens.ts";
import { writeAuditLog } from "../db/audit.ts";
import { loadProfileState, sessionFileName, type CourseDbRow, type SessionDbRow } from "../db/bundle.ts";
import { retainAssessmentFlags } from "../db/end-history.ts";
import { planEndCorrection, projectedEnd, recordEndCorrection, witnessEnd } from "./end-revision.ts";
import { conflictStart, historicalRepeat, reviewChanges, savedReview, weekBundle } from "./review-history.ts";
import { checkWithdrawal, crossSegmentReview, segmentArchived } from "./cross-review.ts";
import { pauseEndStatus } from "./resume.ts";
import { earlyCourseStart, isStart, noteDayConflict, readEvents } from "../db/day-data.ts";
import { AppError, withProfileLock, type ProfileRowMeta } from "../db/lock.ts";
import type { TemplatesSnapshot } from "../templates/manager.ts";
import { trainingReadiness } from "../templates/readiness.ts";
import { assertHandoverReview, assertConsent, assertNotWithdrawn, insertConsentInTx, type ConfirmInput } from "./consent-ops.ts";

type Obj = Record<string, any>;

// 先补齐互相依赖的资料，出课、加量、推周和开段仍查全部错误。
const needsFollowup = (i:Issue) => i.code==="TRANSITION_REQUIRED" || i.code==="REASSESS_REQUIRED";

// 新报告的身体条件与补录原有事实分开核对。未确认的条件仍由训练单选择保守版本。
export function addedHealthCondition(before: Obj, conditions: Obj | undefined): boolean {
  return ["a18", "a40"].includes(before.age) && ["高血压", "骨质疏松"].some(
    key => conditions?.[key] === true && before.conditions?.[key] !== true);
}

function pendingRecheck(i: Issue) {
  return i.code === "screening_missing" && i.requirement === "changeScreen";
}

function onlyErrors(issues: Issue[]): Issue[] {
  return issues.filter((i) => i.level === "error");
}

function onlyWarnings(issues: Issue[]): Issue[] {
  return issues.filter((i) => i.level === "warning");
}

/** 只接受当前成品可选的器材。旧档未修改器材时继续按原记录核对。 */
export function checkEquipmentChoices(groups: ChoiceGroup[], choices: unknown): asserts choices is string[] {
  const allowed = new Set(groups.flatMap(g => g.options.map(o => o.value)));
  if (!Array.isArray(choices) || choices.some(c => !allowed.has(c)) || new Set(choices).size !== choices.length ||
      uncoveredChoiceGroups(groups, choices).length) {
    throw new AppError(422, "EQUIPMENT_CHOICES_REQUIRED", "请按新场地核对器材，每组至少选一项，不能重复或沿用其他成品的选项");
  }
}

function currentWeekStart(profile: Obj): string | null {
  const segs = Array.isArray(profile.segments) ? (profile.segments as Obj[]) : [];
  const last = segs[segs.length - 1];
  return typeof last?.start === "string" ? last.start : null;
}

// 旧档没有变更日志时，原有测量（含早于开段的入门评估）仍按当时的选择解释。
function initialBodyLog(profile: Obj, bundle: Bundle) {
  const first = [profile.startDate, ...bundle.assessments.filter(a => a.raw.body).map(a => a.raw.date)].sort()[0];
  return profile.bodyLog ?? (profile.body === "停记"
    ? [{ date: first, body: "记" }, { date: profile.bodyStopDate, body: "停记" }]
    : [{ date: first, body: profile.body ?? "不记" }]);
}

function retainBodyHistory(bundle: Bundle, before: Obj, today: string, save?: (path: string, raw: Obj) => void) {
  const after = bundle.profile;
  const changed = ["a18", "a40"].includes(before.age) && (after.body ?? "不记") !== (before.body ?? "不记");
  const stopping = changed && before.body === "记";
  if (changed) {
    after.bodyLog = [...initialBodyLog(before, bundle), { date: today, body: after.body ?? "不记" }];
    if (after.body === "停记") after.bodyStopDate = today;
  } else if (before.bodyLog && !sameJson(before.bodyLog, after.bodyLog)) {
    throw new AppError(422, "BODY_HISTORY", "保留原来的记数选择记录。更改选择时系统按档案今天追加");
  }
  if (stopping) for (const file of bundle.assessments) {
    if (file.raw.date !== today || !file.raw.body) continue;
    file.raw.bodyBeforeStop = true;
    save?.(file.name, file.raw);
  }
  if (!Array.isArray(after.segments)) return;
  after.segments = after.segments.map((s: Obj) => {
    if (!s || typeof s !== "object") return s;
    const old = before.segments?.find((x: Obj) => x.n === s.n && x.start === s.start && x.product === s.product);
    if (s.priorGoal !== old?.priorGoal || (old?.priorGoal && s.goal !== "保持"))
      throw new AppError(422, "BODY_HISTORY", "停止记录前的目标只供历史核对，不能改回");
    if (!stopping || s.phase !== "稳定" || addDays(s.start, 6) < today || weekGoal(s) === "保持") return s;
    return { ...s, goal: "保持", ...(old && s.start <= today ? { priorGoal: old.goal } : {}) };
  });
}

// 只从事务开始时已保存的事实保留历史依据。整档替换和复盘附带的修改也走这里。
export function retainConditionHistory(bundle: Bundle, before: Obj, t: TemplatesSnapshot, now: Date, save?: (path: string, raw: Obj) => void) {
  const after = bundle.profile;
  if (t.plans && t.rules) retainProgressConditions(before, after, t.plans, t.rules);
  if (after.screening && typeof after.screening.date==="string") {
    const due=annualFrom(before,t.manifest,t.rules,after.screening.date);
    if (due) after.screening={...after.screening,annualFrom:due};
    else if ("annualFrom" in after.screening) {
      after.screening={...after.screening};
      delete after.screening.annualFrom;
    }
  }
  const priorProfile={...before};
  preserveSwitchScreening(priorProfile,t);
  if (Array.isArray(after.segments)) after.segments=after.segments.map((s:Obj)=>{
    if (!s || typeof s!=="object") return s;
    const old=priorProfile.segments?.find((e:Obj)=>e.n===s.n && e.start===s.start && e.product===s.product);
    if (s.screenedOn===old?.screenedOn) return s;
    const copy={...s};
    delete copy.screenedOn;
    if (old?.screenedOn) copy.screenedOn=old.screenedOn;
    return copy;
  });
  const old = before.conditions ?? {}, next = after.conditions ?? {};
  const today = dateInZone(now, after.timezone ?? before.timezone);
  retainBodyHistory(bundle, before, today, save);
  delete after.boneKnownSince;
  if (next.骨质疏松 === true) {
    if (old.骨质疏松 === true && before.boneKnownSince) after.boneKnownSince = before.boneKnownSince;
    else if (after.age === "a40" && old.骨质疏松 !== true) {
      after.boneKnownSince = today;
      // 当天先取得的其他意见也不能自动涵盖刚报告的新事项。
      if (before.screening?.doctorCleared && before.screening.doctorDate===after.screening?.doctorDate)
        after.screening={...after.screening,doctorCleared:false};
    }
    else if (after.age === "a18" && old.骨质疏松 !== true && after.screening?.doctorCleared === true) {
      // 满 40 岁还没换版时，原告知没有这次变更的日期。保留旧医生日期，但不自动沿用旧同意。
      const rules = assessRules(t.rules);
      const date = after.screening.doctorDate;
      if (rules && ageAt(after, today, rules.assess).age === "a40" &&
          (date < today || (before.screening?.doctorCleared === true && date === before.screening.doctorDate))) {
        after.screening = { ...after.screening, doctorCleared: false };
      }
    }
  }

  if (old.高血压 === false && next.高血压 !== false) {
    // 只给确实需要原上限的旧测量保留依据。低于上限的旧测量可能来自更早的其他条件。
    const rules = assessRules(t.rules);
    const segments: Obj[] = before.segments ?? [];
    for (const file of bundle.assessments) {
      const seg = file.raw.segment ? segments.find(s => s.n === file.raw.segment) : segments[0];
      const code = productInfo(t.manifest, file.raw.product ?? seg?.product ?? before.product)?.code;
      const cap = rules && code ? param(rules.assess, "高血压静蹲上限", code)?.number : undefined;
      if (cap !== undefined && Array.isArray(file.raw.tests) && file.raw.tests.some((x: Obj) => x?.id === "wallsit-test" && x.value > cap)) {
        file.raw.wallSitWithoutHypertension = true;
        save?.(file.name, file.raw);
      }
    }
  }

  if (!Array.isArray(after.addOnLog)) return;
  const prior: Obj[] = Array.isArray(before.addOnLog) ? before.addOnLog : [];
  const lostCompany = old.家里没有别人 === false && next.家里没有别人 !== false;
  const fresh: Obj[] = [];
  after.addOnLog = after.addOnLog.map((entry: Obj) => {
    if (!entry || typeof entry !== "object") return entry;
    const e = { ...entry };
    delete e.hadCompany;
    const prev = prior.find(x => x.date === e.date && x.item === e.item && x.action === e.action);
    if (!prev) fresh.push(e);
    if (prev && e.action === "加" && e.item === "step" && (prev.hadCompany || lostCompany)) e.hadCompany = true;
    return e;
  });
  const ctx = buildAssessContext(bundle, t, { now });
  if (lostCompany && activeAddOns(ctx, today).includes("step")) {
    after.addOnLog.push({ date: today, action: "减", item: "step", why: "家里有人这一项不再满足，去掉上下台阶" });
    after.addOnLog.sort((a: Obj, b: Obj) => String(a?.date).localeCompare(String(b?.date)));
  }
  // 同日只能在已知不适之前加。后来才练出不适不能倒查当天较早的合法操作。
  if (fresh.length) {
    const issues = addOnIssues(ctx, { newEntries: fresh });
    if (issues.length) throw new AppError(422, "PROFILE_VALIDATION_FAILED", "加项未通过规则校验", { issues });
  }
}

function updateConditionHistory(db: DatabaseSync, id: string, before: Obj, bundle: Bundle, t: TemplatesSnapshot, now: Date) {
  retainConditionHistory(bundle, before, t, now, (path, raw) => {
    retainAssessmentFlags(db, id, path, raw);
  });
}

function keepWeekHistory(before: Obj, after: Obj) {
  // 后续复盘、练习和评估都按原周归属。已排周只能通过核对证据的专门操作撤回。
  if (before.startDate!==after.startDate || !Array.isArray(after.segments) || before.segments?.some((s: Obj, i: number) => {
    const next = after.segments[i];
    return !next || ["n", "week", "start", "product", "type", "phase"].some(k => s[k] !== next[k]);
  })) throw new AppError(422, "REVIEW_HISTORY", "请保留原有周次和日期。需要更正时按开始日期进入周复盘核对");
}

// 推进前用已保存的周次检查最新记录。候选档案里这一周已变成历史，会误把新证据当成推进后补传。
export function checkBeforeAdvance(db: DatabaseSync, id: string, before: Obj, after: Obj, t: TemplatesSnapshot, now: Date) {
  const last = Array.isArray(before.segments) ? before.segments.at(-1) : null;
  const next = Array.isArray(after.segments) ? after.segments.at(-1) : null;
  const advances = last && next && (next.n > last.n || next.week > last.week);
  const newAdds = (after.addOnLog ?? []).slice((before.addOnLog ?? []).length);
  const oldLog = before.progressLog ?? [];
  const nextLog = after.progressLog ?? [];
  const changesLoad = !sameJson(oldLog, nextLog.slice(0, oldLog.length)) ||
    nextLog.slice(oldLog.length).some((entry: Obj) => !["退回", "减量"].includes(entry.rule)) ||
    newAdds.some((e: Obj) => e.action === "加");
  if (advances || changesLoad) {
    const state = loadProfileState(db, id, { now });
    // 正式换版有独立的新档筛查及医生意见核对。原档推周、加量不能靠随附修改补同意。
    if (before.age === after.age && !doctorNeed(buildAssessContext(state.bundle, t, { now })).ok)
      throw new AppError(422, "DOCTOR_REQUIRED", "请先核对本次所需的医生同意，再推进或增加训练量。仍可只保存本周复盘。");
    const today = dateInZone(now, state.bundle.timeZone);
    const day = profileDayState(state.bundle, t, today);
    if (newAdds.some((e:Obj)=>e.action==="加") && (day.blocked || day.medicalIds.length || day.fallIds.length || day.recoveries.length))
      throw new AppError(409,"DAY_REVIEW_REQUIRED","先处理当天限制和恢复要求，再加项");
    if (day.conflict || day.pendingIds.length) {
      throw new AppError(409, "DAY_REVIEW_REQUIRED", "先核对同日重复开练或补完安全问题，再推进或增加训练量");
    }
  }
  if (!last || last.week !== 1 || (currentWeekStart(after) === last.start && after.segments.at(-1)?.week === 1)) return;
  const ctx = buildAssessContext(loadProfileState(db, id, { now }).bundle, t, { now });
  const issues = onlyErrors(ctx.assessments
    .filter(a => a.raw.kind === "培训" && a.raw.start === last.start && a.raw.segment === last.n)
    .flatMap(a => checkRecord(ctx, a, last.product, false)));
  if (issues.length) throw new AppError(422, "MASTERY_CHANGED", "本周掌握评估与最新记录不符，请先重新评估", { issues });
}

// 服务端生成的计划失效时只转历史。声明、红线和非计划文档仍由整档检查，CLI 的逐字核对不变。
type Bundle = Parameters<typeof auditProfileBundle>[0];
function expiredSheets(bundle: Bundle, t: TemplatesSnapshot, now: Date) {
  const plans = bundle.docs.filter(d => d.kind === "plan" && !d.archived && !d.legacyReadonly && sheetMark(d.text));
  if (!plans.length) return [];
  const ctx = buildAssessContext(bundle, t, { now });
  const paused = bundle.calendar?.paused || !doctorNeed(ctx).ok || bodyChangeIssue(ctx) ||
    missingScreening(t.manifest, bundle.profile).length > 0 || bundle.dayConflict;
  return plans.filter(d => paused || checkSheet(ctx, d.name, d.text).length > 0);
}

export function forMutation(bundle: Bundle, t: TemplatesSnapshot, now: Date): Bundle {
  const expired = new Set(expiredSheets(bundle, t, now));
  return {
    ...bundle,
    courses: bundle.courses.filter(c => c.archived),
    docs: bundle.docs.map(d => expired.has(d) ? { ...d, legacyReadonly: true } : d),
  };
}

function retireExpiredSheets(db: DatabaseSync, id: string, bundle: Bundle, t: TemplatesSnapshot, now: Date) {
  const expired = expiredSheets(bundle, t, now);
  for (const d of expired) {
    const oldPath = d.name.replace(/\.md$/, "") + "-历史-" + newId() + ".md";
    db.prepare("UPDATE documents SET legacy_path = ?, readonly_legacy = 1, updated_at = ? WHERE profile_id = ? AND doc_type = 'plan' AND legacy_path = ?")
      .run(oldPath, now.toISOString(), id, d.name);
  }
  return expired.length;
}

function diffTopKeys(before: Obj, after: Obj): string[] {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  const changed: string[] = [];
  for (const k of keys) {
    if (JSON.stringify(before[k]) !== JSON.stringify(after[k])) changed.push(k);
  }
  return changed;
}

/**
 * 作废一节课（要在事务里调）：一天拆成几部分的，整天几部分一起作废（决定 8 A：要当天练完，不能只剩一部分能练）。
 * 返回实际作废的课程记录 id。
 */
export function invalidateCourseDayInTx(db: DatabaseSync, profileId: string, rowId: string, reason: string, nowIso: string): string[] {
  const row = db
    .prepare("SELECT id, status, segment, week, day, half, parts, assignment_id, batch_id FROM courses WHERE id = ? AND profile_id = ?")
    .get(rowId, profileId) as CourseDbRow | undefined;
  if (!row) return [];
  const ids = row.status === "active"
    ? (db.prepare("SELECT id FROM courses WHERE profile_id = ? AND segment = ? AND week = ? AND day = ? AND half = ? AND assignment_id=? AND status = 'active'")
        .all(profileId, row.segment, row.week, row.day, row.half, row.assignment_id) as { id: string }[]).map((r) => r.id)
    : [];
  const upd = db.prepare("UPDATE courses SET status = 'invalidated', invalidated_reason = ?, updated_at = ? WHERE id = ? AND status = 'active'");
  for (const cid of ids) upd.run(reason, nowIso, cid);
  return ids;
}

function gymConflictHint(issues: Issue[]) {
  const first = issues.filter(i => i.code === "GYM_SWAP_EVIDENCE" && i.reviewStart)
    .sort((a, b) => a.reviewStart!.localeCompare(b.reviewStart!))[0];
  return first ? {
    reviewStart: first.reviewStart,
    message: first.message + "。请先同步所有设备，再到网页「评估与复盘」核对。缺少依据时保持停课，保留实际记录。",
  } : {};
}

// 旧版正文没有分开播报的标记。必须先核对发布时的信封，不能把丢失标记的新版当旧版下发。
function originalDelivery(row: CourseDbRow) {
  const { envelope } = courseRowToEnvelope(row);
  const { id, source } = envelope.course;
  return id === row.course_id && source?.segment === row.segment && source.week === row.week && source.day === row.day &&
    row.variant === (source.variant ?? "") && !!row.half === !!source.half &&
    sha256Hex(JSON.stringify(envelope)) === row.snapshot_hash;
}

// 旧整课也有通用练前检查，单看检查名不能证明发布时包含新题和同批减组课。
function currentTeenCourse(row: CourseDbRow, active: CourseDbRow[], templates: TemplatesSnapshot) {
  if (row.template_hash !== templates.templateHash) return false;
  return row.variant !== "hot" || (row.part === 1 && row.parts === 1 && !row.half && active.some(r =>
    r.batch_id === row.batch_id && r.assignment_id === row.assignment_id && r.day === row.day &&
    r.week === row.week && r.segment === row.segment && !r.half && !r.variant));
}

/** 在已有事务内检测当前档案的全部活跃课程，将命中作废条件的置 invalidated 并返回清单。 */
export function invalidateAffectedCoursesInTx(
  db: DatabaseSync,
  profileId: string,
  templates: TemplatesSnapshot,
  now: Date,
  stats?: { retiredSheets: number; progressConflict?: boolean },
): InvalidatedCourse[] {
  const state = loadProfileState(db, profileId, { now });
  const retired = retireExpiredSheets(db, profileId, state.bundle, templates, now);
  if (stats) stats.retiredSheets = retired;
  // 只收到开练、尚未交练习也会影响加量。升级前已存的替代同样在启动、恢复和取课时复核。
  const b = state.bundle;
  const lost = b.publishedProgress && templates.plans && templates.rules
    ? checkProgressLog(b.profile, templates.plans, templates.rules, b.sessions, b.reviewData, now,
      b.assessments, b.timeZone, b.dayEvents, b.publishedProgress, b).filter(i => i.code === "GYM_SWAP_EVIDENCE")
    : [];
  if (lost.length && !state.meta.has_conflict) {
    db.prepare("UPDATE profiles SET has_conflict=1, conflict_json=? WHERE id=?").run(JSON.stringify({
      kind: "late_session_conflict", staleCourse: false, detectedAt: now.toISOString(),
      ...gymConflictHint(lost),
      issues: lost.map(({path, message}) => ({path, message})),
    }), profileId);
    if (stats) stats.progressConflict = true;
  }
  if (!state.activeCourseItems.length) return [];
  // 旧库或拆课的展示文件名可能相同。只用行 ID 定位，把数据库实际改过的每一行各报告一次。
  const candidates = state.activeCourseItems.map(c => ({ ...c, name: c.rowId }));
  const invalid = lost.length
    ? candidates.map(c => ({ name: c.name, courseId: String(c.raw.id ?? ""), reason: "器械替代记录影响已记进度，请先核对复盘和加量依据" }))
    : detectInvalidatedCourses(state.bundle, templates, candidates, { now });
  const missing = missingScreening(templates.manifest, state.bundle.profile).length > 0;
  const product = String(currentSegment(state.bundle.profile)?.product ?? "");
  const ready = trainingReadiness(templates, product);
  const conflicts=recheckFormal(db,state,templates);
  for (const row of state.activeCourseRows) {
    if (row.batch_id && !originalDelivery(row))
      invalid.push({ name: row.id, courseId: row.course_id, reason: "这节课与发布原件不一致，请核对后重新发布" });
    if (state.meta.age === "a13" && (ready?.age !== "a13" || !currentTeenCourse(row, state.activeCourseRows, templates)))
      invalid.push({ name: row.id, courseId: row.course_id, reason: "青少年练前规则或课程版本已变化，请核对配套模板后重新发布" });
    if(row.assignment_id) {
      const conflict=conflicts.get(row.assignment_id);
      if(conflict) invalid.push({name:row.id,courseId:row.course_id,reason:conflict});
      const slot=db.prepare("SELECT status,week_start,template_hash,product,batch_id FROM calendar_entries WHERE profile_id=? AND id=?")
        .get(profileId,row.assignment_id);
      if(slot?.status!=="published" || slot.week_start!==currentWeekStart(b.profile) || slot.template_hash!==templates.templateHash ||
          slot.product!==product || slot.batch_id!==row.batch_id || b.calendar?.paused)
        invalid.push({name:row.id,courseId:row.course_id,reason:"周历的处方周、模板或批次已变化，请重新核对日期"});
    }
    if (missing || !ready || !row.batch_id || !JSON.parse(row.checks_json).some((c: { kind: string }) => c.kind === "readiness")) {
      invalid.push({ name: row.id, courseId: row.course_id, reason: missing ? "筛查有新问题，请补齐后重发" : "请配套更新模板，重新发布带练前自查的课程" });
    }
  }
  const byRow = new Map(state.activeCourseItems.map(c => [c.rowId, c]));
  const out: InvalidatedCourse[] = [];
  for (const inv of invalid) {
    for (const id of invalidateCourseDayInTx(db, profileId, inv.name, inv.reason, now.toISOString())) {
      const item = byRow.get(id)!;
      const reason = id === inv.name ? inv.reason : "同批的其他部分或版本作废了：" + inv.reason;
      out.push({ name: item.name, courseId: String(item.raw.id ?? ""), reason });
    }
  }
  return out;
}

function uniqueSessionPath(db: DatabaseSync, profileId: string, suggested: string): string {
  const exists = (p: string) =>
    !!db.prepare("SELECT 1 FROM workout_sessions WHERE profile_id = ? AND legacy_path = ?").get(profileId, p);
  if (!exists(suggested)) return suggested;
  const stem = suggested.replace(/\.json$/i, "");
  for (let i = 2; i < 1000; i++) {
    const cand = `${stem}_${i}.json`;
    if (!exists(cand)) return cand;
  }
  return `${stem}_${newId().slice(0, 8)}.json`;
}

export function uniqueAssessmentPath(db: DatabaseSync, profileId: string, date: string, kind: string, preferred?: string): string {
  const base = preferred && /^评估\/[0-9]{4}-[0-9]{2}-[0-9]{2}-[\u4e00-\u9fa5a-zA-Z0-9_-]+\.json$/.test(preferred)
    ? preferred
    : `评估/${date}-${kind}.json`;
  const exists = (p: string) =>
    !!db.prepare("SELECT 1 FROM assessments WHERE profile_id = ? AND logical_path = ?").get(profileId, p);
  if (!exists(base)) return base;
  const stem = base.replace(/\.json$/i, "");
  for (let i = 2; i < 100; i++) {
    const cand = `${stem}-${i}.json`;
    if (!exists(cand)) return cand;
  }
  return `${stem}-${newId().slice(0, 6)}.json`;
}

/** 普通表单、旧建档和工具均不签发当日实测凭据。只报事实的触发评估仍可提交。 */
export function assertNonEntryRoute(age: unknown, record: Obj) {
  if (age!=="a18" && age!=="a40") return;
  if(record.kind==="入门" || record.entryEvidence!==undefined)
    throw new AppError(422,"ENTRY_PREPARATION_REQUIRED","请在网页“家庭与档案”继续建档或打开本档案的设置，选择“继续入门评估”，先核对前提和实际日期。");
  if(record.kind==="触发" && Array.isArray(record.tests) && record.tests.length)
    throw new AppError(422,"ENTRY_PREPARATION_REQUIRED","带运动测试的换版请从“换场地或年龄段”办理。补报事实可在触发评估中单独提交。");
}

export interface CreateProfileInput {
  profile: Obj;
  timezone?: string;
  isManaged?: boolean;
  memberUserId?: string | null;
  memberVerified?: boolean;
  initialAssessment?: Obj;
  /** 建档时看过告知、确认了的（S1b）：谁、在哪、版本都由服务端按会话推，不信客户端。助手、迁移不带。 */
  consents?: ConfirmInput[];
  // 仅来自服务端已验收据，不在通用建档或助手参数中开放。
  preparedEntry?: { times: Record<string,string>; dates:Record<string,string>; noticeVersion: string };
  preparation?: { id: string; expectedVersion: number };
}

export function createProfileOp(
  db: DatabaseSync,
  templates: TemplatesSnapshot,
  actor: AuthActor,
  input: CreateProfileInput,
  dataDir: string,
  now = new Date(),
) {
  if (actor.sessionKind === "mobile_bound") {
    throw new AppError(403, "FORBIDDEN", "扫码绑定设备不能新建档案");
  }
  if (isTeenMemberAccount(db, actor)) {
    throw new AppError(403, "FORBIDDEN", "青少年账号无权新建档案");
  }
  const isManaged = input.isManaged === true;
  if (isManaged && actor.role !== "admin") {
    throw new AppError(403, "FORBIDDEN", "只有管理员可以创建家庭代管档案");
  }
  if (!isManaged && input.memberUserId) {
    throw new AppError(400, "INVALID_INPUT", "独立档案不能关联代管成员账号");
  }

  const profile: Obj = { ...input.profile, schema: PROFILE_FORMAT };
  const tz = input.timezone ?? profile.timezone ?? "Asia/Shanghai";
  if (!isValidTimeZone(tz)) {
    throw new AppError(422, "INVALID_TIMEZONE", `非法 IANA 时区：${tz}`);
  }
  profile.timezone = tz;
  delete profile.boneKnownSince;
  if (Array.isArray(profile.segments) && profile.segments.some((s: Obj) => s?.priorGoal !== undefined))
    throw new AppError(422, "PROFILE_VALIDATION_FAILED", "新建档案不能带停止记录前的历史目标");
  if (Array.isArray(profile.addOnLog) && profile.addOnLog.some((e: Obj) => e?.hadCompany !== undefined)) {
    throw new AppError(422, "PROFILE_VALIDATION_FAILED", "新建档案不能带历史加项条件");
  }
  // 阶段 9：新建的档案都写培训期截止点（一律是建档那天，客户端、助手带的值不算：挪到以后就跳过了培训期），
  // 第一段照规则判定（没写的；v1.0.0 导入的旧档案不走这里，整份按没有培训期）
  if (!trainingRules(templates.rules, templates.plans)) delete profile.trainingSince;
  if (trainingRules(templates.rules, templates.plans) && Array.isArray(profile.segments) && profile.segments[0]) {
    const segs = profile.segments as Obj[];
    profile.trainingSince = typeof profile.startDate === "string" ? profile.startDate : segs[0].start;
    if (segs[0].training === undefined && templates.plans) {
      const base = typeof input.initialAssessment?.base === "number" ? (input.initialAssessment.base as number) : undefined;
      segs[0] = { ...segs[0], training: firstSegmentTraining({ manifest: templates.manifest, plans: templates.plans, rules: templates.rules! }, profile, base, undefined) };
    }
  }

  const extraAssessments: { name: string; raw: Obj }[] = [];
  let initialAssessRecord: Obj | null = null;
  let initialAssessPath: string | null = null;

  if (input.initialAssessment) {
    if (!input.preparedEntry) assertNonEntryRoute(profile.age, {kind:"入门"});
    const rawA: Obj = { ...input.initialAssessment, schema: ASSESS_FORMAT };
    delete rawA.conclusion;
    const draftBundle = {
      profile,
      timeZone: tz,
      sessions: [],
      reviewData: {},
      courses: [],
      assessments: [],
      docs: [],
    };
    const kind = String(rawA.kind ?? "入门");
    initialAssessPath = `评估/${rawA.date}-${kind}.json`;
    const ev = evaluateAssessment(draftBundle, templates, kind, { name: initialAssessPath, raw: rawA }, { now, allowEntryEvidence: !!input.preparedEntry });
    if (ev.error) {
      throw new AppError(422, "ASSESSMENT_INVALID", ev.error);
    }
    const evErrs = onlyErrors(ev.issues);
    if (evErrs.length) {
      throw new AppError(422, "ASSESSMENT_INVALID", "入门评估未通过校验", { issues: ev.issues });
    }
    initialAssessRecord = { ...rawA, conclusion: ev.conclusion ?? {} };
    extraAssessments.push({ name: initialAssessPath, raw: initialAssessRecord });
  }

  const auditIssues = auditProfileForMutation(
    {
      profile,
      timeZone: tz,
      sessions: [],
      reviewData: {},
      courses: [],
      assessments: extraAssessments,
      docs: [],
    },
    templates,
    now,
  );
  const errs = onlyErrors(auditIssues);
  if (errs.length) {
    throw new AppError(422, "PROFILE_VALIDATION_FAILED", "档案未通过规则校验", { issues: auditIssues });
  }

  return withInitialMembership(db, dataDir, actor, profile.age, input, now, () => {
    const dup = db.prepare("SELECT 1 FROM profiles WHERE code = ?").get(profile.code);
    if (dup) {
      // 通用错误提示，避免探测该代号是否属于其他家庭成员
      throw new AppError(409, "PROFILE_CODE_CONFLICT", "该档案代号不可用，请更换其他代号");
    }

    const id = input.preparation?.id ?? newId();
    const nowIso = now.toISOString();
    db.prepare(
      `INSERT INTO profiles
        (id, code, owner_user_id, is_managed, member_user_id, timezone, profile_json, version, has_conflict, updated_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?)`,
    ).run(
      id,
      String(profile.code),
      actor.userId,
      isManaged ? 1 : 0,
      isManaged ? (input.memberUserId ?? null) : null,
      tz,
      JSON.stringify(profile),
      nowIso,
      nowIso,
    );

    if (initialAssessRecord && initialAssessPath) {
      db.prepare(
        `INSERT INTO assessments (id, profile_id, kind, assess_date, logical_path, assessment_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        newId(),
        id,
        String(initialAssessRecord.kind),
        String(initialAssessRecord.date),
        initialAssessPath,
        JSON.stringify(initialAssessRecord),
        nowIso,
      );
    }

    // 先有健康信息的确认，才收筛查这些健康信息（S1b）；不够就整个不建
    const meta = db.prepare("SELECT * FROM profiles WHERE id = ?").get(id) as unknown as ProfileRowMeta;
    for (const c of input.consents ?? []) {
      const recorded = input.preparedEntry;
      insertConsentInTx(db, templates, actor, meta, c, now, recorded ? {
        confirmedAt: recorded.times[c.kind], confirmedOn:recorded.dates[c.kind], preparationVersion: recorded.noticeVersion,
      } : undefined);
    }
    if (input.preparedEntry) {
      assertConsent(db, templates, meta, "出课");
      if (!input.preparation) retireIntakeReceipts(db,actor.userId);
    }
    assertConsent(db, templates, meta, "收筛查");

    writeAuditLog(db, {
      actorUserId: actor.userId,
      actorSessionId: actor.sessionId,
      profileId: id,
      action: "profile.create",
      fields: Object.keys(profile),
      ruleOrReason: isManaged ? "managed_create" : "self_create",
      now,
    });

    return {
      id,
      version: 1,
      profile,
      warnings: onlyWarnings(auditIssues),
    };
  });
}

export function isPreEntryOnboarding(bundle: {
  profile: Obj;
  assessments: Bundle["assessments"];
  sessions: unknown[];
  courses: unknown[];
  reviewData: Record<string, unknown>;
}): boolean {
  const segs = bundle.profile.segments;
  return (
    // 首周仍未入门时可以先补安全事实，不能让补办与入门互相等待。
    bundle.assessments.every(({ raw }) => bundle.profile.age === "a65" && raw?.kind === "触发" &&
      Array.isArray(raw.reasons) && raw.reasons.includes("身体变化") && !raw.product && !raw.tests?.length) &&
    bundle.sessions.length === 0 &&
    bundle.courses.length === 0 &&
    Object.keys(bundle.reviewData).length === 0 &&
    Array.isArray(segs) &&
    segs.length === 1 &&
    segs[0]?.n === 1 &&
    segs[0]?.week === 1 &&
    segs[0]?.phase !== "稳定"
  );
}

export function auditProfileForMutation(
  bundle: Parameters<typeof auditProfileBundle>[0],
  templates: TemplatesSnapshot,
  now: Date,
): Issue[] {
  const issues = auditProfileBundle(
    forMutation(bundle, templates, now),
    templates,
    { now },
  );
  if (!isPreEntryOnboarding(bundle)) return issues;
  // 建档那一刻还没有入门评估：按报错代号放过这一条（不再按报错文字过滤）
  return issues.filter((i) => !(i.level === "error" && i.code === "ENTRY_ASSESSMENT_MISSING"));
}

export interface UpdateProfileInput {
  conditionChange?: "changed" | "correction";
  screeningReviewed?: boolean;
  expectedVersion?: number;
  patch?: Obj;
  replaceProfile?: Obj;
  timezone?: string;
  memberUserId?: string | null;
  ruleOrReason?: string;
}

export function updateProfileOp(
  db: DatabaseSync,
  templates: TemplatesSnapshot,
  actor: AuthActor,
  profileId: string,
  input: UpdateProfileInput,
  now = new Date(),
  // 服务器生成的增量修改也在同一事务读取历史、重查条件。
  patchInLock?: (meta: ProfileRowMeta) => Obj,
) {
  return withProfileLock(db, profileId, input.expectedVersion, (meta) => {
    const patch = patchInLock ? patchInLock(meta) : input.patch;
    const before = JSON.parse(meta.profile_json) as Obj;
    const candidate: Obj = input.replaceProfile
      ? { ...input.replaceProfile, schema: PROFILE_FORMAT }
      : { ...before, ...(patch ?? {}), schema: PROFILE_FORMAT };
    if (patch?.household !== undefined && !input.replaceProfile) {
      if (!Array.isArray(candidate.household) || (candidate.household.length && !candidate.household.includes(candidate.age))) {
        throw new AppError(422, "HOUSEHOLD_INCOMPLETE", "家庭人数须含本人，同龄每人记一次");
      }
      delete candidate.householdNeedsReview;
    } else if (before.householdNeedsReview) candidate.householdNeedsReview = true;
    if (!sameJson(before.household ?? [], candidate.household ?? [])) {
      // 同一事务，更新未通过时原菜单仍有效。旧人数下的菜单不能继续当新菜单使用。
      db.prepare("UPDATE documents SET readonly_legacy=1 WHERE profile_id=? AND doc_type='menu'").run(profileId);
    }
    if (patch && "choices" in patch && templates.plans && !sameJson(before.choices, patch.choices)) {
      checkEquipmentChoices(choiceGroups(templates.plans, templates.manifest, candidate.product), patch.choices);
    }
    // 培训期截止点只由服务端写（建档、开下一段）：改档案、整份替换都保留原值，不能挪、不能删
    if (before.trainingSince !== undefined) candidate.trainingSince = before.trainingSince;
    else delete candidate.trainingSince;

    const nextTz = input.timezone ?? candidate.timezone ?? meta.timezone;
    if (!isValidTimeZone(nextTz)) {
      throw new AppError(422, "INVALID_TIMEZONE", `非法 IANA 时区：${nextTz}`);
    }
    // 收紧条件后可能有几项同时超限。网页一次只能改一项，允许逐项减量，
    // 本次改的项目必须合规，其他项只能保留原有问题。出课仍查全部限制。
    const priorLog = before.progressLog ?? [];
    const appended = Array.isArray(candidate.progressLog) ? candidate.progressLog.slice(priorLog.length) : [];
    const reducing = !input.replaceProfile && input.memberUserId === undefined && nextTz === meta.timezone &&
      Object.keys(patch ?? {}).every(k => k === "progress" || k === "progressLog") &&
      appended.length > 0 && appended.every((e: Obj) => e?.rule === "减量") &&
      sameJson(priorLog, candidate.progressLog.slice(0, priorLog.length));
    const heldChange = ["progress", "progressLog", "segments", "addOnLog"].some(k => !sameJson(before[k], candidate[k])) &&
      planState(db, profileId).paused;
    // 暂停中仅纠正收紧条件后原有的超限项，不能改动历史值、推进周次或顺带调整其他动作。
    const priorErrors = () => onlyErrors(auditProfileForMutation(loadProfileState(db, profileId, { now }).bundle, templates, now));
    const heldIssues = heldChange && reducing ? priorErrors() : [];
    if (heldChange) {
      const validReduction = reducing && templates.plans && templates.rules &&
        appended.every((e: Obj) => Object.keys(e).every(k => ["date","move","field","to","rule"].includes(k)) &&
          heldIssues.some(i => i.code === "PROGRESS_RANGE" && i.path.endsWith(`progress.${e.move}.${e.field}`))) &&
        sameJson(candidate.progress, progressOn(candidate, templates.plans, templates.rules, "9999-12-31", now, nextTz));
      if (!validReduction) requireRunning(db, profileId);
    }
    candidate.timezone = nextTz;
    if (nextTz !== meta.timezone && readEvents(db, profileId).some(e =>
      e.date >= [dateInZone(now, meta.timezone), dateInZone(now, nextTz)].sort()[0])) {
      throw new AppError(409, "DAY_TIMEZONE_LOCKED", "当天已有状态或活动，等原时区和新时区都过了这一天再修改时区");
    }
    if (candidate.age !== before.age) throw new AppError(422,"USE_CHANGE_PLAN","跨年龄请用换版入口核对新角色和告知");
    if (candidate.body !== before.body && ["a18","a40"].includes(before.age)) assertConsent(db,templates,meta,"收记录");
    // 旧空档不能用昨天打开的重筛表或整档替换抹掉今天刚到期的年度要求。
    if (["a18","a40"].includes(before.age) && before.screening &&
        (input.screeningReviewed || candidate.screening?.date!==before.screening.date ||
          !sameJson(before.screening.answers,candidate.screening?.answers)) &&
        candidate.screening?.date!==dateInZone(now,nextTz))
      throw new AppError(409,"DAY_CHANGED","档案所在地日期已变化。请重新打开筛查，按今天的实际情况核对。");
    const added = addedHealthCondition(before, candidate.conditions);
    if (added) assertConsent(db, templates, meta, "收筛查");
    if (input.conditionChange && (!added || actor.sessionKind !== "web" || input.expectedVersion !== meta.version ||
        !patch?.conditions || input.replaceProfile))
      throw new AppError(422, "CONDITION_SOURCE", "请在网页核对当前档案及训练条件的变化。");
    const report = added && input.conditionChange !== "correction";
    const reviewed = actor.sessionKind === "web" && input.screeningReviewed === true &&
      input.expectedVersion === meta.version && !!patch?.screening && !input.replaceProfile &&
      patch.screening.date === dateInZone(now, nextTz);
    // 同日发生变化时，日期本身不能证明本次重筛在报告之后。只承认服务端按原档计算的覆盖次数。
    const previous = reviewed || !sameJson(before.screening, candidate.screening)
      ? loadProfileState(db, profileId, { now }).bundle : null;
    const pending = before.screening?.recheckPending ||
      (previous && bodyChangeIssue(buildAssessContext(previous, templates, { now }))?.requirement === "changeScreen");
    if ((added && (input.screeningReviewed || (report && !sameJson(candidate.screening, before.screening)))) ||
        ((report || pending) && candidate.conditions?.有氧问过医生 === true && before.conditions?.有氧问过医生 !== true))
      throw new AppError(422, "SCREEN_SEPARATELY", "报告变化后请单独重筛，再核对本次医生意见。");
    if (pending && !reviewed && !sameJson(candidate.screening, before.screening))
      throw new AppError(422, "SCREEN_AGAIN", "请到家庭与档案打开筛查，逐项重新核对全部答案。");
    if (reviewed && previous) {
      // 旧档可能只有触发评估，没有上报时写入的暂停标记。重筛也要作废此前的有氧意见。
      if (pending) pauseForScreening(candidate);
      candidate.screening = { ...candidate.screening,
        reviewedChanges: reviewedChanges(previous.assessments, candidate.screening.date) };
      delete candidate.screening.recheckPending;
      if (needsChangeAssessment(before, previous.assessments)) candidate.screening.fallReviewPending = before.screening.fallReviewPending;
      else delete candidate.screening.fallReviewPending;
    } else if (candidate.screening?.reviewedChanges !== before.screening?.reviewedChanges ||
               !sameJson(candidate.screening?.fallReviewPending, before.screening?.fallReviewPending)) {
      throw new AppError(422, "SCREEN_AGAIN", "同日变化记录由完整重筛时自动核对。");
    }
    if (!sameJson(before.screening, candidate.screening)) {
      assertConsent(db, templates, meta, "收筛查");
      const wasYes = new Set((before.screening?.answers ?? []).filter((a: Obj) => a.answer === "是").map((a: Obj) => a.item));
      const addedYes = (candidate.screening?.answers ?? []).some((a: Obj) => a.answer === "是" && !wasYes.has(a.item));
      const upgrading = missingScreening(templates.manifest, before).length > 0;
      if (addedYes || upgrading || (reviewed && pending) || (candidate.screening?.date > before.screening?.doctorDate &&
        candidate.screening?.doctorDate === before.screening?.doctorDate)) {
        if ((addedYes || upgrading) && candidate.screening?.date !== dateInZone(now, nextTz)) {
          throw new AppError(422, "SCREEN_AGAIN", "有新增的“是”，请今天重新核对全部筛查项并填写实际筛查日期");
        }
        // 历史评估仍需原同意日期作为依据。仅保留日期，不能把旧同意用于新的放行。
        candidate.screening.doctorCleared = false;
        if (before.screening?.doctorDate) candidate.screening.doctorDate = before.screening.doctorDate;
        else delete candidate.screening.doctorDate;
        delete candidate.screening.doctorAdvice;
      }
    }

    if (candidate.code !== meta.code) {
      const dup = db.prepare("SELECT 1 FROM profiles WHERE code = ? AND id != ?").get(candidate.code, profileId);
      if (dup) {
        throw new AppError(409, "PROFILE_CODE_CONFLICT", "该档案代号不可用，请更换其他代号");
      }
    }

    if (input.memberUserId !== undefined) throw new AppError(400, "USE_MEMBER_CHANGE", "请从家庭与档案的关联入口核对本人账号");

    keepWeekHistory(before, candidate);
    if (report) pauseForScreening(candidate);
    if (meta.has_conflict && (!Array.isArray(candidate.progressLog ?? []) ||
        !sameJson(before.progressLog ?? [], (candidate.progressLog ?? []).slice(0, before.progressLog?.length ?? 0))))
      throw new AppError(422, "REVIEW_HISTORY", "冲突核对期间保留实际进度记录");
    checkBeforeAdvance(db, profileId, before, candidate, templates, now);
    const state = loadProfileState(db, profileId, { now, profile: candidate });
    state.bundle.timeZone = nextTz;
    updateConditionHistory(db, profileId, before, state.bundle, templates, now);
    // 在改档案本身的门禁中，旧活跃课程（如刚刚降级或改筛查导致的过重旧课）将由下方 detectInvalidatedCourses 自动作废，
    // 建档后、做入门评估前的初始周允许更新筛查/医生同意/条件，避免 65+ 等需先获医生同意再测入门的死锁；
    // 其余全部规则（格式、条件、医生同意日期结构、进度、文档红线等）仍 100% 强制执行。
    const auditIssues = auditProfileForMutation(state.bundle, templates, now);
    const preparing = !input.replaceProfile && !input.memberUserId && nextTz===meta.timezone &&
      Object.keys(patch??{}).every(k => ["screening","conditions","choices","wake","bedtime","body","bodyStopDate","household"].includes(k) ||
        (k === "boneKnownSince" && report)); // 日期由 updateConditionHistory 重算
    // 停止采集不应被此前尚未解决的冲突卡住。只接受原有错误，仍保留告警与停课。
    const stopOnly = preparing && before.body === "记" && ["不记", "停记"].includes(candidate.body) &&
      Object.entries(patch ?? {}).every(([k, v]) => k === "body" || k === "bodyStopDate" || sameJson(before[k], v));
    const priorIssues = stopOnly ? priorErrors() : heldIssues;
    const errs = onlyErrors(auditIssues).filter(i => {
      if (pendingRecheck(i) && (preparing || reducing)) return false;
      if ((stopOnly || (heldChange && i.code !== "PROGRESS_RANGE")) && priorIssues.some(old => old.path === i.path && old.message === i.message)) return false;
      if (needsFollowup(i)) return !preparing && !reducing;
      if (i.code !== "PROGRESS_RANGE") return true;
      if (preparing) return false;
      return !reducing || appended.some((e: Obj) => i.path.endsWith(`progress.${e.move}.${e.field}`));
    });
    if (errs.length) {
      throw new AppError(422, "PROFILE_VALIDATION_FAILED", "档案更新未通过规则校验", { issues: auditIssues });
    }

    // 旧端补传也会把原有超限写入冲突。逐项消去本次确实修好的超限，保留其余待核事项。
    let conflict = (stopOnly || heldChange) && meta.has_conflict ? meta.conflict_json : null;
    if (heldChange && conflict) {
      const prior = JSON.parse(conflict);
      if (prior.kind === "late_session_conflict" && Array.isArray(prior.issues) && prior.issues.length) {
        const remaining = prior.issues.filter((old: Obj) => !heldIssues.some(i => i.code === "PROGRESS_RANGE" &&
          i.path === old.path && i.message === old.message && appended.some((e: Obj) => i.path.endsWith(`progress.${e.move}.${e.field}`))));
        conflict = remaining.length ? JSON.stringify({ ...prior, issues: remaining }) : null;
      }
    }
    const nowIso = now.toISOString();
    const nextVersion = meta.version + 1;
    db.prepare(
      `UPDATE profiles
       SET code = ?, timezone = ?, profile_json = ?, version = ?, has_conflict = ?, conflict_json = ?, updated_at = ?
       WHERE id = ?`,
    ).run(String(candidate.code), nextTz, JSON.stringify(candidate), nextVersion,
      conflict ? 1 : 0, conflict, nowIso, profileId);

    const invalidatedCourses = invalidateAffectedCoursesInTx(db, profileId, templates, now);
    const changedFields = diffTopKeys(before, candidate);

    writeAuditLog(db, {
      actorUserId: actor.userId,
      actorSessionId: actor.sessionId,
      profileId,
      action: "profile.update",
      fields: changedFields,
      ruleOrReason: "profile_update",
      now,
    });

    return {
      id: profileId,
      version: nextVersion,
      profile: candidate,
      invalidatedCourses,
      warnings: onlyWarnings(auditIssues),
    };
  });
}

/** 专供移动端与青少年/代管成员修改档案级播放偏好（只允许改 playback 三字段，受安全下限约束）。 */
export function updatePlaybackOp(
  db: DatabaseSync,
  actor: AuthActor,
  profileId: string,
  input: {
    expectedVersion?: number;
    playback: { breathLead?: number | "all"; breathAfter?: "quiet" | "pluck"; countTiming?: "on-up" | "on-rep" };
  },
  now = new Date(),
) {
  return withProfileLock(db, profileId, input.expectedVersion, (meta) => {
    const profile = JSON.parse(meta.profile_json) as Obj;
    const prev = (profile.playback && typeof profile.playback === "object" ? profile.playback : {}) as Obj;
    const nextPlayback: Obj = { ...prev };
    if (input.playback.breathLead !== undefined) nextPlayback.breathLead = input.playback.breathLead;
    if (input.playback.breathAfter !== undefined) nextPlayback.breathAfter = input.playback.breathAfter;
    if (input.playback.countTiming !== undefined) nextPlayback.countTiming = input.playback.countTiming;

    const candidate = { ...profile, playback: nextPlayback };
    const allPbIssues = validateProfile(candidate, { now, timeZone: meta.timezone }).filter((i) =>
      i.path.startsWith("playback"),
    );
    const pbErrors = onlyErrors(allPbIssues);
    if (pbErrors.length) {
      throw new AppError(422, "PLAYBACK_INVALID", "播放偏好不合规", { issues: pbErrors });
    }

    const nowIso = now.toISOString();
    const nextVersion = meta.version + 1;
    db.prepare("UPDATE profiles SET profile_json = ?, version = ?, updated_at = ? WHERE id = ?").run(
      JSON.stringify(candidate),
      nextVersion,
      nowIso,
      profileId,
    );

    writeAuditLog(db, {
      actorUserId: actor.userId,
      actorSessionId: actor.sessionId,
      profileId,
      action: "profile.playback_update",
      fields: Object.keys(input.playback).map((k) => `playback.${k}`),
      ruleOrReason: "playback_prefs",
      now,
    });

    return {
      version: nextVersion,
      playback: nextPlayback,
      warnings: onlyWarnings(allPbIssues),
    };
  });
}

/** 只把本人核对过的报告关联到实际触发评估。报告日不等于摔倒或生病当天。 */
export function outstandingReports(bundle: Bundle, t: TemplatesSnapshot, now: Date) {
  const state = profileDayState(bundle, t, dateInZone(now, bundle.timeZone));
  return [
    ...state.fallIds.map(id => ({ id, reason: "摔倒" })),
    ...state.recoveries.filter(r => r.kind === "senior" && !bundle.assessments.some(a =>
      a.raw.kind === "触发" && a.raw.reasons?.includes("生病住院") && a.raw.dayEventIds?.includes(r.id)))
      .map(r => ({ id: r.id, reason: "生病住院" })),
  ];
}

function checkLinks(db: DatabaseSync, t: TemplatesSnapshot, meta: ProfileRowMeta, bundle: Bundle, record: Obj, ids: string[], now: Date) {
  assertConsent(db, t, meta, "收记录");
  const pending = outstandingReports(bundle, t, now);
  if (record.kind !== "触发" || !Array.isArray(ids) || !ids.length || new Set(ids).size !== ids.length ||
    ids.some(id => !pending.some(p => p.id === id && record.reasons?.includes(p.reason))) ||
    record.doctorCleared !== true || typeof record.doctorDate !== "string" ||
    record.doctorDate > record.date || record.doctorDate < record.eventDate) {
    throw new AppError(422, "TRIGGER_LINK", "请核对本人报告、实际发生日期和对应的医生同意");
  }
  // 只同步本次明确记录的同意。旧的评估不能覆盖后来的筛查或撤销。
  const sc = bundle.profile.screening;
  if (sc && record.doctorDate >= sc.date && (!sc.doctorDate || record.doctorDate > sc.doctorDate)) {
    sc.doctorCleared = true;
    sc.doctorDate = record.doctorDate;
    db.prepare("UPDATE profiles SET profile_json=? WHERE id=?").run(JSON.stringify(bundle.profile), meta.id);
  }
}

// 真实摔倒日期可能推翻已经保存的复盘和后续推进。先保留经核对的关联，
// 把复盘与原有进度的冲突留给逐周更正。新评估本身仍须通过整档核对。
function linkedReviewHold(record: Obj, path: string, errors: Issue[], now: Date): string | null {
  if (!record.dayEventIds?.length || !record.reasons?.includes("摔倒") ||
      !errors.some(i => i.code === "REVIEW_FALL_COUNT")) return null;
  if (errors.some(i => !(i.code === "REVIEW_FALL_COUNT" || i.path.startsWith("segments[") ||
      i.path.startsWith("档案.json progress") || (i.code === "CONCLUSION_MISMATCH" && !i.path.startsWith(path))))) return null;
  return JSON.stringify({ kind: "late_session_conflict", detectedAt: now.toISOString(), issues: errors,
    message: "已关联摔倒报告。请按实际日期核对复盘和后续安排，核对通过前停课。" });
}

export function linkExistingAssessment(db: DatabaseSync, t: TemplatesSnapshot, actor: AuthActor, profileId: string,
  expectedVersion: number, assessmentId: string, ids: string[], now: Date) {
  return withProfileLock(db, profileId, expectedVersion, meta => {
    const row = db.prepare("SELECT logical_path,assessment_json FROM assessments WHERE id=? AND profile_id=? AND kind='触发' AND archived_segment IS NULL").get(assessmentId, profileId);
    if (!row) throw new AppError(404, "ASSESSMENT_NOT_FOUND", "找不到这份触发评估");
    const record = JSON.parse(String(row.assessment_json));
    checkLinks(db, t, meta, loadProfileState(db, profileId, { now }).bundle, record, ids, now);
    record.dayEventIds = [...new Set([...(record.dayEventIds ?? []), ...ids])];
    db.prepare("UPDATE assessments SET assessment_json=? WHERE id=?").run(JSON.stringify(record), assessmentId);
    const after = loadProfileState(db, profileId, { now }).bundle;
    const issues = onlyErrors(auditProfileForMutation(after, t, now));
    const hold = linkedReviewHold(record, String(row.logical_path), issues, now);
    if (issues.length && !hold) throw new AppError(422, "ASSESSMENT_VALIDATION_FAILED", "关联后未通过核对", { issues });
    db.prepare("UPDATE profiles SET version=version+1,updated_at=?,has_conflict=?,conflict_json=? WHERE id=?")
      .run(now.toISOString(), hold ? 1 : meta.has_conflict, hold ?? meta.conflict_json, profileId);
    invalidateAffectedCoursesInTx(db, profileId, t, now);
    writeAuditLog(db, {
      actorUserId: actor.userId, actorSessionId: actor.sessionId, profileId, action: "assessment.link",
      fields: ["dayEventIds"], ruleOrReason: "reported_event", now
    });
    return { ok: true, version: meta.version + 1, reviewRequired: !!hold };
  });
}

export interface SubmitAssessmentInput {
  templateHash?: string;
  expectedVersion?: number;
  record: Obj;
  logicalPath?: string;
}

export function submitAssessmentOp(
  db: DatabaseSync,
  templates: TemplatesSnapshot,
  actor: AuthActor,
  profileId: string,
  input: SubmitAssessmentInput,
  now = new Date(),
) {
  return withProfileLock(db, profileId, input.expectedVersion, meta =>
    submitAssessmentInTx(db, templates, actor, meta, input, now));
}

// 恢复训练联办在外层持有同一档案锁，整笔操作只增加一次版本。
export function submitAssessmentInTx(db: DatabaseSync, templates: TemplatesSnapshot, actor: AuthActor,
    meta: ProfileRowMeta, input: SubmitAssessmentInput, now: Date, deferVersion = false) {
    const profileId = meta.id;
    const state = loadProfileState(db, profileId, { now });
    const rawRecord: Obj = { ...input.record, schema: ASSESS_FORMAT };
    if (input.templateHash !== undefined && input.templateHash !== templates.templateHash)
      throw new AppError(409, "ASSESSMENT_TEMPLATE_CHANGED", "计划模板已更新，本次评估未保存。请按最新模板重新核对。");
    delete rawRecord.conclusion;
    const kind = String(rawRecord.kind ?? "");
    const changed = kind === "触发" && Array.isArray(rawRecord.reasons) && rawRecord.reasons.includes("身体变化");
    if (kind === "触发" && Array.isArray(rawRecord.reasons) && rawRecord.reasons.includes("看完医生回来") &&
        (changed || state.bundle.profile.screening?.recheckPending))
      throw new AppError(422, "SCREEN_AGAIN", "请先单独登记身体变化并完成重筛，再另办看完医生回来。");

    if (rawRecord.dayEventIds !== undefined) checkLinks(db, templates, meta, state.bundle, rawRecord, rawRecord.dayEventIds, now);
    if (meta.adult_pending) assertHandoverReview(db,templates,meta);
    else if (changed) assertConsent(db, templates, meta, "收记录");
    else if (kind === "段末" || kind === "周期末") assertConsent(db, templates, meta, "出课");
    // 本人撤回了、还没删的：不再收新的身体测量；触发评估（摔倒、生病这类）照收
    else if (kind !== "触发") assertNotWithdrawn(meta);
    assertNonEntryRoute(meta.age,rawRecord);
    if (kind === "触发" && Array.isArray(rawRecord.reasons) && rawRecord.reasons.some((x: string) => x === "跨段" || x === "换场地")) {
      const target = productInfo(templates.manifest, rawRecord.product);
      if (target && target.age !== meta.age) throw new AppError(422, "USE_CHANGE_PLAN", "请从换场地或年龄段入口先核对新角色告知");
    }
    if (kind === "触发" && Array.isArray(rawRecord.reasons) && rawRecord.reasons.includes("看完医生回来") && rawRecord.doctorCleared === true &&
        typeof rawRecord.doctorDate === "string" && rawRecord.doctorDate >= state.bundle.profile.screening.date &&
        rawRecord.doctorDate >= (state.bundle.profile.screening.doctorDate ?? "") && rawRecord.doctorDate <= rawRecord.date) {
      if (!meta.adult_pending) assertConsent(db, templates, meta, "收记录");
      state.bundle.profile.screening = {...state.bundle.profile.screening, doctorCleared:true, doctorDate:rawRecord.doctorDate};
      db.prepare("UPDATE profiles SET profile_json=? WHERE id=?").run(JSON.stringify(state.bundle.profile),profileId);
    }
    // 旧档一直选择“记”却没有变更日志。沿用原规则 bodyStateOn 对整段历史的解释。
    if ((rawRecord.goal === "减脂" || rawRecord.goal === "增肌") && state.bundle.profile.body === "记" && !state.bundle.profile.bodyLog?.length) {
      assertConsent(db,templates,meta,"收记录");
      state.bundle.profile.bodyLog = initialBodyLog(state.bundle.profile, state.bundle);
      db.prepare("UPDATE profiles SET profile_json=? WHERE id=?").run(JSON.stringify(state.bundle.profile),profileId);
    }
    const logicalPath = uniqueAssessmentPath(db, profileId, String(rawRecord.date ?? ""), kind, input.logicalPath);
    const ev = evaluateAssessment(state.bundle, templates, kind, { name: logicalPath, raw: rawRecord }, { now, handover: !!meta.adult_pending });
    if (ev.error) {
      throw new AppError(422, "ASSESSMENT_VALIDATION_FAILED", ev.error);
    }
    const errs = onlyErrors(ev.issues);
    if (errs.length) {
      throw new AppError(422, "ASSESSMENT_VALIDATION_FAILED", "评估记录未通过校验", { issues: ev.issues });
    }

    const finalRecord: Obj = { ...rawRecord, conclusion: ev.conclusion ?? {} };
    if (changed && meta.age === "a65" && rawRecord.reasons.length === 1 && rawRecord.fallRisk?.askedOn === rawRecord.date &&
        rawRecord.date === state.bundle.profile.startDate && rawRecord.date === dateInZone(now, meta.timezone) &&
        isPreEntryOnboarding(state.bundle)) finalRecord.beforeEntryChange = true;
    const nextState = loadProfileState(db, profileId, {
      now,
      extraAssessments: [{ name: logicalPath, raw: finalRecord }],
    });
    const fullAudit = auditProfileBundle(
      forMutation(nextState.bundle, templates, now),
      templates,
      { now },
    );
    // 到换版或中断重开边界后，仍须先保存复盘和评估。该时间门禁对开课、推周及开段继续有效。
    const beforeEntry = changed && isPreEntryOnboarding(nextState.bundle);
    const handoverEnd = meta.adult_pending && meta.age === "a13" && (kind === "段末" || kind === "周期末");
    const fullErrs = onlyErrors(fullAudit).filter(i => !needsFollowup(i) &&
      !((kind === "触发" || handoverEnd) && pendingRecheck(i)) &&
      !(beforeEntry && i.code === "ENTRY_ASSESSMENT_MISSING"));
    const hold = linkedReviewHold(finalRecord, logicalPath, fullErrs, now);
    if (fullErrs.length && !hold) {
      throw new AppError(422, "ASSESSMENT_VALIDATION_FAILED", "评估记录与档案整体规则冲突", { issues: fullAudit });
    }

    const id = newId();
    const nowIso = now.toISOString();
    const nextVersion = deferVersion ? meta.version : meta.version + 1;
    db.prepare(
      `INSERT INTO assessments (id, profile_id, kind, assess_date, logical_path, assessment_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      profileId,
      String(finalRecord.kind),
      String(finalRecord.date),
      logicalPath,
      JSON.stringify(finalRecord),
      nowIso,
    );
    if (kind === "段末") witnessEnd(db, nextState.bundle, templates, id, nextVersion, actor, now);
    if (changed && rawRecord.date >= state.bundle.profile.screening.date) {
      pauseForScreening(state.bundle.profile);
      db.prepare("UPDATE profiles SET profile_json=? WHERE id=?").run(JSON.stringify(state.bundle.profile), profileId);
    }
    db.prepare(
      "UPDATE profiles SET version = ?, has_conflict = ?, conflict_json = ?, updated_at = ? WHERE id = ?",
    ).run(nextVersion, hold ? 1 : 0, hold, nowIso, profileId);

    const invalidatedCourses = invalidateAffectedCoursesInTx(db, profileId, templates, now);
    writeAuditLog(db, {
      actorUserId: actor.userId,
      actorSessionId: actor.sessionId,
      profileId,
      action: "assessment.submit",
      fields: ["assessments", String(finalRecord.kind)],
      ruleOrReason: `assess:${String(finalRecord.kind)}`,
      now,
    });

    return {
      id,
      logicalPath,
      assessment: finalRecord,
      reviewRequired: !!hold,
      version: nextVersion,
      invalidatedCourses,
      warnings: onlyWarnings([...ev.issues, ...fullAudit]),
    };

}

export interface SubmitReviewInput {
  templateHash?: string;
  expectedDate?: string;
  undoNextSegment?: boolean;
  repeatInstead?: boolean;
  confirmation?: string;
  expectedVersion?: number;
  startDate: string;
  week: number;
  reviewJson: Obj;
  reviewMd: string;
  /** 下一周怎么走（网页用）：服务端照核心 nextWeekEntry 拼下一周的 segments 项，不信客户端拼的。 */
  next?: NextChoice;
  /** Agent 工具用：直接给下一周的 segments 项（同样过整档核对和这一周的核对）。 */
  nextSegmentEntry?: Obj;
  profilePatch?: Obj;
}

export function submitReviewOp(
  db: DatabaseSync,
  templates: TemplatesSnapshot,
  actor: AuthActor,
  profileId: string,
  input: SubmitReviewInput,
  now = new Date(),
  previewOnly = false,
) {
  return withProfileLock(db, profileId, input.expectedVersion, meta =>
    submitReviewInTx(db, templates, actor, meta, input, now, previewOnly));
}

// 恢复训练联办在外层持有同一档案锁，整笔操作只增加一次版本。
export function submitReviewInTx(db: DatabaseSync, templates: TemplatesSnapshot, actor: AuthActor,
    meta: ProfileRowMeta, input: SubmitReviewInput, now: Date, previewOnly = false, deferVersion = false) {
    const profileId = meta.id;
    if (input.templateHash !== undefined && input.templateHash !== templates.templateHash ||
        input.expectedDate !== undefined && input.expectedDate !== dateInZone(now,meta.timezone))
      throw new AppError(409,"REVIEW_CONTEXT_CHANGED","日期或模板已变化，原周复盘未保存。请重新核对。");
    // 预览也运行同一套整档校验、历史保留、计划退役及撤课，只回滚这次写入。
    if (previewOnly) db.exec("SAVEPOINT review_preview");
    assertNotWithdrawn(meta);
    if (input.undoNextSegment && (input.next || input.nextSegmentEntry || input.repeatInstead || input.profilePatch))
      throw new AppError(422, "CROSS_SEGMENT_BLOCKED", "更正并撤回新段不能同时推周、重练或修改其他资料。");
    const beforeProfile = JSON.parse(meta.profile_json) as Obj;
    if (meta.adult_pending) {
      assertHandoverReview(db,templates,meta);
      if (input.next || input.nextSegmentEntry || input.profilePatch) throw new AppError(409,"ADULT_CHANGE_REQUIRED","只保存旧段复盘，再从换版入口开成人版");
    }
    // 暂停期间仍可按既有预览和确认流程撤回未开练的错误安排。不得夹带推周或修改档案。
    if (input.next || input.nextSegmentEntry || Object.keys(input.profilePatch ?? {}).length ||
        (input.repeatInstead && meta.adult_pending))
      requireRunning(db, profileId);
    const safePatch: Obj = input.profilePatch ? { ...input.profilePatch } : {};
    if (addedHealthCondition(beforeProfile, safePatch.conditions))
      throw new AppError(422, "SCREEN_SEPARATELY", "请到家庭与档案单独核对身体变化，不要随复盘修改健康条件。");
    if ("segments" in safePatch || (meta.has_conflict && "progressLog" in safePatch))
      throw new AppError(422, "REVIEW_HISTORY", "请通过周复盘选择下一周，实际进度单独核对");
    if ("household" in safePatch || "householdNeedsReview" in safePatch)
      throw new AppError(422, "HOUSEHOLD_SEPARATELY", "请到家庭与档案单独核对用餐成员");
    if ("screening" in safePatch && !sameJson(safePatch.screening, beforeProfile.screening)) {
      throw new AppError(422, "SCREEN_SEPARATELY", "请先在家庭与档案中单独核对筛查和医生同意");
    }
    if (!meta.adult_pending && (Number(input.reviewJson?.minimumTrainings) > 0 || input.reviewJson?.sickOrMeds !== undefined))
      assertConsent(db, templates, meta, "收记录");
    // 禁止通过复盘附带 patch 修改档案元标识字段，避免与 profiles 表列漂移
    delete safePatch.schema;
    delete safePatch.code;
    delete safePatch.timezone;
    // 培训期截止点只由服务端写（建档、开下一段），复盘带的 patch 改不了
    delete safePatch.trainingSince;
    let candidateProfile: Obj = { ...beforeProfile, ...safePatch, schema: PROFILE_FORMAT };
    if (candidateProfile.age !== beforeProfile.age) throw new AppError(422,"USE_CHANGE_PLAN","跨年龄请用换版入口");
    if (input.next && input.nextSegmentEntry) {
      throw new AppError(400, "INVALID_INPUT", "next 和 nextSegmentEntry 只能给一个");
    }
    const beforeSegs: Obj[] = Array.isArray(beforeProfile.segments) ? beforeProfile.segments : [];
    const last = beforeSegs[beforeSegs.length - 1];
    const index = beforeSegs.findIndex(s => s.start === input.startDate && s.week === input.week);
    if (index < 0) throw new AppError(422, "REVIEW_WEEK_UNKNOWN", "找不到这一周，请核对开始日期和周次");
    const segMatch = beforeSegs[index] as SegmentEntry;
    const isCurrentWeek = index === beforeSegs.length - 1;
    const existing = savedReview(db, profileId, segMatch);
    if ((existing || !isCurrentWeek || input.repeatInstead) && input.expectedVersion === undefined)
      throw new AppError(409, "VERSION_CONFLICT", "请先读取这一周保存的复盘和档案版本，再更正或推进");
    if (!isCurrentWeek && (input.nextSegmentEntry || Object.keys(safePatch).length))
      throw new AppError(422, "REVIEW_HISTORY_ONLY", "历史更正不能附带修改档案或推进下一周");
    const original = loadProfileState(db, profileId, { now });
    let current = original.bundle;
    keepWeekHistory(beforeProfile, candidateProfile);
    if (input.undoNextSegment) {
      const cross = crossSegmentReview(db,meta,current,templates,now,segMatch,conflictStart(db,original,now));
      if (!cross || cross.blocked || !existing || existing.archived_segment)
        throw new AppError(422,"CROSS_SEGMENT_BLOCKED",cross?.message ?? "请重新读取原周记录和新段状态，暂不能一起办理。");
      assertConsent(db,templates,meta,"出课");
      candidateProfile = previousProfile(beforeProfile,templates,now,meta.timezone);
      assertConsent(db,templates,{...meta,product:candidateProfile.product,profile_json:JSON.stringify(candidateProfile)},"出课");
      current = loadProfileState(db,profileId,{now,profile:candidateProfile}).bundle;
    }
    if (input.repeatInstead) {
      const symptoms = !!advanceBlockedBy(input.reviewJson);
      const { reason, gap, retainedAttempt } = historicalRepeat(current, index, templates, now, symptoms);
      const pausedRepeat = retainedAttempt ? input.reviewJson.trainings === 0 : gap?.restricted || gap?.trained;
      if (reason || !existing || !(symptoms || pausedRepeat))
        throw new AppError(422, "REVIEW_REPEAT_UNAVAILABLE", reason || "请先核对原周不适、暂停期间的记录或已保存的零练复盘");
      // 保留后续已经生效的减量、退回保持等限制。只改未练的错误周次。
      candidateProfile.segments = [...beforeSegs.slice(0, -1), { ...last, week: segMatch.week }];
    }
    if (input.next && !isCurrentWeek) {
      throw new AppError(422, "REVIEW_NOT_CURRENT_WEEK", "只有现在这一周的复盘才能决定下一周怎么走");
    }
    if ((input.next || input.nextSegmentEntry) && isCurrentWeek && segMatch.week < 4 &&
        current.resumeWeekStarts?.includes(segMatch.start))
      throw new AppError(409, "RETURN_TRAINING_REQUIRED", "这一周已过期。请在排课中心选择“恢复训练”，从今天接续。原周复盘仍可单独保存。");
    const nextEntry = input.next ? nextWeekEntry(beforeProfile, input.next) : input.nextSegmentEntry ?? null;
    if (nextEntry) {
      const baseSegs = Array.isArray(candidateProfile.segments) ? candidateProfile.segments : [];
      candidateProfile.segments = [...baseSegs, nextEntry];
      if (nextEntry.phase === "稳定" && nextEntry.week > last.week && (nextEntry.week - 1) % 4 === 0) {
        advanceSchool(candidateProfile, templates, nextEntry.start);
      }
    }

    // 撤回后上一段是第 4 周，不是把刚开的第 1 周推进到第 4 周。
    if (!input.undoNextSegment) checkBeforeAdvance(db, profileId, beforeProfile, candidateProfile, templates, now);
    const segmentNum = segMatch.n;

    const reviewJson: Obj = {
      ...input.reviewJson,
      schema: REVIEW_FORMAT,
      start: input.startDate,
      week: input.week,
    };
    // 仍可修订复盘，但停止记录后只保留原来已经保存的数字，不能借补录或编辑新增。
    const today = dateInZone(now, meta.timezone);
    const rules = assessRules(templates.rules);
    const senior = rules && ageAt(beforeProfile, today, rules.assess).age === "a65";
    if (senior && beforeProfile.age !== "a65" && nextEntry)
      throw new AppError(422, "USE_CHANGE_PLAN", "满 65 岁后只保存旧周复盘，从换版入口办理跨龄");
    if (segMatch?.priorGoal || senior || bodyStateOn(candidateProfile, today) !== "记" || candidateProfile.body !== "记") {
      const saved = current.reviewData[reviewDataName(segMatch)] as Obj | undefined;
      for (const key of segMatch?.priorGoal ? ["weight", "cardioMinutes", "tired"] : ["weight"]) {
        if (reviewJson[key] !== undefined && reviewJson[key] !== saved?.[key])
          throw new AppError(422, "REVIEW_BODY_STOPPED", "已停止收集这项数据，原复盘记录保留，不能补录或改写");
        if (saved?.[key] !== undefined) reviewJson[key] = saved[key];
      }
    }
    // 历史更正也按对应的日历周重算，重练同一周不串记录。
    {
      const rf = reviewForm(weekBundle(current, index), templates, { symptoms: reviewJson.symptoms === true, now });
      if ("error" in rf) throw new AppError(422, "REVIEW_FORM_UNAVAILABLE", rf.error);
      const facts = weekDaySummary(current, segMatch.start);
      if (rf.half && reviewJson.half !== true) throw new AppError(422, "REVIEW_HALF", "本周有半量练习，不能取消");
      if (rf.age === "a65" && ["falls", "nearFalls", "dizzy"].some(k =>
          Number(reviewJson[k] ?? 0) < facts[k as "falls" | "nearFalls" | "dizzy"]))
        throw new AppError(422, "REVIEW_EVIDENCE", "摔倒、差点摔倒或头晕的次数不能少于已有记录，请核对原记录。");
      if (!(Number.isInteger(reviewJson.trainings) && reviewJson.trainings >= rf.minTrainings)) {
        throw new AppError(422, "REVIEW_TRAININGS_TOO_FEW", `这一周手机回传的练习记录合 ${rf.minTrainings} 次训练（拆成几部分的课同一天算一次）：训练次数不能少于它`);
      }
      if (rf.symptomsLocked && reviewJson.symptoms !== true) {
        throw new AppError(422, "REVIEW_SYMPTOMS_MISMATCH", "这一周的练习记录里有疼痛、头晕或胸闷：复盘要写有不适");
      }
    }
    // 成品"不适优先"：疼痛、头晕、胸闷、摔倒、差点摔倒的那一周，下周不往上走（网页和 Agent 走同一道）
    const blocked = advanceBlockedBy(reviewJson);
    if (nextEntry && blocked && last && nextEntry.n === last.n && Number(nextEntry.week) > Number(last.week)) {
      throw new AppError(422, "REVIEW_ADVANCE_BLOCKED", blocked);
    }
    const segRef = { start: input.startDate, week: input.week };
    const dir = existing?.archived_segment ? `历史/第${existing.archived_segment}段/复盘` : "复盘";
    const legacyJsonPath = existing?.legacy_json_path ?? `${dir}/${reviewDataName(segRef)}`;
    const legacyMdPath = existing?.legacy_md_path ?? `${dir}/${reviewName(segRef)}`;

    const loadCandidate = () => loadProfileState(db, profileId, {
      now,
      profile: candidateProfile,
      extraReviews: [
        {
          startDate: input.startDate,
          week: input.week,
          json: reviewJson,
          md: input.reviewMd,
          legacyJsonPath,
          legacyMdPath,
        },
      ],
    });
    let state = loadCandidate();
    // 同一次复盘里新记的不适也限制加项，不能只用提交前的旧复盘。
    updateConditionHistory(db, profileId, beforeProfile, state.bundle, templates, now);
    // 下一周由服务端排的：目标照规则该退回保持的（减脂停记、掉太快、BMI 太低、医生同意失效，增肌到线），
    // 直接写成保持并告诉使用者，不让整份复盘存不了
    let goalReverted: string | null = null;
    if (input.next && nextEntry && weekGoal(nextEntry) !== "保持") {
      const reason = nextWeekGoalRevert(buildAssessContext(state.bundle, templates, { now }));
      if (reason) {
        // 保留历史依据时可能重建段条目，直接修改即将落库的那一项。
        candidateProfile.segments.at(-1).goal = "保持";
        goalReverted = `下一周起目标改回保持：${cleanText(reason)}`;
        state = loadCandidate();
      }
    }
    // 只在这个已保存的原周单独更正时处理本段评估。先记录原来的全部错误，再逐份核对来源。
    const standalone = existing && !existing.archived_segment && !input.next && !input.nextSegmentEntry &&
      !input.repeatInstead && !input.profilePatch && !meta.adult_pending;
    const correction = standalone ? planEndCorrection(db, meta, current, state.bundle, templates, now, segMatch.start) : undefined;
    const withdrawal = input.undoNextSegment ? checkWithdrawal(templates,original.bundle,state.bundle,correction) : undefined;
    if (withdrawal && correction)
      correction.message = `段末结论已更新，已撤回原定 ${withdrawal.start} 开始的第 ${withdrawal.segment} 段。原记录与限制保留，尚未重新开段或发课。`;
    let auditIssues = auditProfileBundle(forMutation(state.bundle, templates, now), templates, { now });
    const knownEndError = (i: Issue) => i.code === "CONCLUSION_MISMATCH" && correction?.mismatchPaths.includes(i.path);
    const mismatches = onlyErrors(auditIssues).filter(knownEndError);
    if (correction?.state === "update") {
      assertConsent(db, templates, meta, "出课");
      if (mismatches.length !== correction.revisions.length)
        throw new AppError(422, "END_EVIDENCE", "段末评估的依据有变化。请先重新核对原周。");
      auditIssues = auditProfileBundle(forMutation(projectedEnd(state.bundle, correction), templates, now), templates, { now });
      if (onlyErrors(auditIssues).some(knownEndError))
        throw new AppError(422, "END_EVIDENCE", "无法核对更新后的段末结论。请保留原评估，先查看原周。");
    }
    const blockingReview = (i: Issue) => !(needsFollowup(i) || pendingRecheck(i)) ||
      !!nextEntry || Object.keys(safePatch).length > 0;
    const errs = onlyErrors(auditIssues).filter(blockingReview);
    if (withdrawal && onlyErrors(auditIssues).length)
      throw new AppError(422,"CROSS_SEGMENT_BLOCKED","还有其他记录或资格需要核对。请先单独核对复盘更正，新段未撤回。",{issues:auditIssues});
    const onlyEndHold = correction?.state === "hold" && !!mismatches.length && errs.every(knownEndError) &&
      existing && (!sameJson(JSON.parse(existing.review_json), reviewJson) || existing.review_md !== input.reviewMd);
    if (correction?.state === "hold" && !onlyEndHold && !errs.length)
      throw new AppError(422, "END_EVIDENCE", correction.message);
    // 只允许在单独更正已保存事实时保留后续待核错误。目标周本身、声明和隐私仍须通过。
    const canHold = existing && !input.repeatInstead && !input.next && !input.nextSegmentEntry &&
      !Object.keys(safePatch).length && (!isCurrentWeek || meta.has_conflict === 1);
    if (errs.length && ((!canHold && !onlyEndHold) || errs.some(i => i.path.includes(reviewDataName(segRef)) || i.path.includes(reviewName(segRef))))) {
      throw new AppError(422, "REVIEW_VALIDATION_FAILED", "周复盘或推进下一周未通过校验", { issues: auditIssues });
    }
    const nowIso = now.toISOString();
    const reviewId = existing?.id ?? newId();

    if (existing) {
      if (input.repeatInstead || existing.readonly_legacy || existing.review_md !== input.reviewMd ||
          !sameJson(JSON.parse(existing.review_json), reviewJson)) {
        db.prepare(`INSERT INTO review_versions
        (review_id,profile_version,review_json,review_md,changed_at,replaced_week_json) VALUES (?,?,?,?,?,?)`)
          .run(existing.id, meta.version, existing.review_json, existing.review_md, nowIso, input.repeatInstead ? JSON.stringify(last) : null);
      }
      db.prepare(
        `UPDATE reviews SET readonly_legacy = 0, review_json = ?, review_md = ?, legacy_json_path = ?, legacy_md_path = ?, updated_at = ?
         WHERE id = ?`,
      ).run(JSON.stringify(reviewJson), input.reviewMd, legacyJsonPath, legacyMdPath, nowIso, reviewId);
    } else {
      db.prepare(
        `INSERT INTO reviews
          (id, profile_id, segment, week, start_date, legacy_json_path, legacy_md_path, review_json, review_md, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        reviewId,
        profileId,
        segmentNum,
        input.week,
        input.startDate,
        legacyJsonPath,
        legacyMdPath,
        JSON.stringify(reviewJson),
        input.reviewMd,
        nowIso,
        nowIso,
      );
    }

    const nextVersion = deferVersion ? meta.version : meta.version + 1;
    const unresolved = errs.map(({ path, message }) => ({ path, message }));
    const conflict = unresolved.length ? JSON.stringify({
      kind: "late_session_conflict", reviewStart: segMatch.start, detectedAt: nowIso,
      message: "已保留真实复盘，后续安排仍需逐周核对。核对通过前停课。", issues: unresolved,
    }) : null;
    db.prepare("UPDATE profiles SET profile_json=?,version=?,has_conflict=?,conflict_json=?,updated_at=? WHERE id=?")
      .run(JSON.stringify(candidateProfile), nextVersion, conflict ? 1 : 0, conflict, nowIso, profileId);

    const binding = sha256Hex(JSON.stringify([profileId, meta.grant_id, actor.userId, meta.version, today, templates.templateHash,
      segmentNum, segRef, reviewJson, input.reviewMd, input.next, input.nextSegmentEntry, input.profilePatch, !!input.repeatInstead,
      ...(withdrawal ? [last, meta.conflict_json, original.bundle.profile.segments, existing?.review_json, existing?.review_md] : [])]));
    const endRevision = correction && recordEndCorrection(db,meta,actor,templates,now,segMatch.start,state.bundle,correction,binding);
    if (endRevision?.state === "update") {
      const saved = loadProfileState(db, profileId, { now }).bundle;
      const check = onlyErrors(auditProfileForMutation(saved, templates, now)).filter(blockingReview);
      if (!sameJson(check, errs)) throw new AppError(422, "END_EVIDENCE", "写入后段末核对不一致，本次更正未保存。");
    }
    const invalidatedCourses = invalidateAffectedCoursesInTx(db, profileId, templates, now);
    if (conflict || input.repeatInstead || endRevision?.state === "update") {
      for (const c of loadProfileState(db, profileId, { now }).activeCourseRows) {
        const reason = conflict ? "周复盘仍有待核限制，暂停跟练" : endRevision?.state === "update"
          ? "段末结论已更新，请核对当前可选安排" : "已撤回未练的错误安排，按重练周重新发课";
        for (const name of invalidateCourseDayInTx(db, profileId, c.id, reason, nowIso))
          invalidatedCourses.push({ name, courseId: c.course_id, reason });
      }
    }
    const changes = existing ? reviewChanges(JSON.parse(existing.review_json), reviewJson, templates) : [];
    if (existing && existing.review_md !== input.reviewMd) changes.push("复盘正文有修改，请核对本页原文和新内容");
    if (input.repeatInstead) changes.push(`撤回 ${last.start} 起未练的第 ${last.week} 周，改为重练第 ${segMatch.week} 周。请确认没有未同步或未记录的后续练习`);
    const requiresConfirmation = !!existing && (changes.length > 0 || !isCurrentWeek || !!conflict || !!endRevision);
    const confirmation = sha256Hex(JSON.stringify([binding, endRevision, changes, unresolved, invalidatedCourses.map(c => c.courseId)]));
    const preview = { changes, unresolved, requiresConfirmation, confirmation, retired: invalidatedCourses.length, endRevision, withdrawal };
    if (!previewOnly && requiresConfirmation && input.confirmation !== confirmation)
      throw new AppError(409, "REVIEW_CONFIRM_REQUIRED", "请先预览更正，核对修改前后的内容及后续影响，再单独确认。");
    writeAuditLog(db, {
      actorUserId: actor.userId,
      actorSessionId: actor.sessionId,
      profileId,
      action: withdrawal ? "segment.undo_with_review" : nextEntry ? "review.submit_and_advance" : "review.submit",
      fields: withdrawal ? ["reviews","assessments","segments"] : nextEntry ? ["reviews", "segments"] : ["reviews"],
      ruleOrReason: `seg${segmentNum}-w${input.week}`,
      now,
    });

    if (previewOnly) db.exec("ROLLBACK TO review_preview; RELEASE review_preview");
    return {
      preview,
      id: reviewId,
      version: nextVersion,
      reviewJson,
      profile: candidateProfile,
      invalidatedCourses,
      goalReverted,
      warnings: onlyWarnings(auditIssues),
    };

}

export interface ProgressLogEntry {
  date: string;
  move: string;
  field: "level" | "reps" | "weight";
  to: number;
  rule: string;
  evidence?: string;
}

/**
 * 按成品规则往 progressLog 追加个人进度调整（网页和 Agent 共用）：写入后由 checkProgressLog 重放核对，
 * 不合规则的整批拒；进度往下调时作废过重的旧课。
 */
export function appendProgressLogOp(
  db: DatabaseSync,
  templates: TemplatesSnapshot,
  actor: AuthActor,
  profileId: string,
  input: { expectedVersion?: number; entries: ProgressLogEntry[] },
  now = new Date(),
) {
  const meta = db.prepare("SELECT profile_json, version, timezone FROM profiles WHERE id = ?").get(profileId) as
    | { profile_json: string; version: number; timezone: string }
    | undefined;
  if (!meta) throw new AppError(404, "PROFILE_NOT_FOUND", "档案不存在");
  const before = JSON.parse(meta.profile_json) as Obj;
  const nextLog = [...(Array.isArray(before.progressLog) ? before.progressLog : []), ...input.entries];
  const nextProgress = templates.plans && templates.rules
    ? progressOn({ ...before, progressLog: nextLog }, templates.plans, templates.rules, "9999-12-31", now, meta.timezone)
    : {};
  const res = updateProfileOp(
    db,
    templates,
    actor,
    profileId,
    { expectedVersion: input.expectedVersion ?? meta.version, patch: { progressLog: nextLog, progress: nextProgress }, ruleOrReason: input.entries.map((e) => e.rule).join("、") },
    now,
  );
  return { ...res, progress: nextProgress };
}

export function generatePlanSheetOp(
  db: DatabaseSync,
  templates: TemplatesSnapshot,
  actor: AuthActor,
  profileId: string,
  expectedVersion?: number,
  now = new Date(),
) {
  return withProfileLock(db, profileId, expectedVersion, (meta) => {
    assertConsent(db, templates, meta, "出课");
    const state = loadProfileState(db, profileId, { now });
    requireRunning(db,profileId);
    const res = generateProfileSheet(state.bundle, templates, { now });
    const errs = onlyErrors(res.issues);
    if (errs.length || !res.text || !res.file) {
      throw new AppError(422, "SHEET_GENERATION_FAILED", "无法生成个人计划单", { issues: res.issues });
    }

    const seg = currentSegment(state.bundle.profile);
    const weekStart = currentWeekStart(state.bundle.profile);
    const nowIso = now.toISOString();
    retireExpiredSheets(db, profileId, state.bundle, templates, now);
    preserveDocument(db, profileId, res.file, res.text, weekStart);
    const existingSame = db
      .prepare("SELECT id FROM documents WHERE profile_id = ? AND legacy_path = ?")
      .get(profileId, res.file) as { id: string } | undefined;
    const docId = existingSame?.id ?? newId();
    const title = res.file.replace(/^计划\//, "").replace(/\.md$/i, "");

    if (existingSame) {
      db.prepare(
        `UPDATE documents
         SET title = ?, segment = ?, week = ?, week_start = ?, readonly_legacy = 0, content_md = ?, template_version = ?, updated_at = ?
         WHERE id = ?`,
      ).run(title, seg?.n ?? null, seg?.week ?? null, weekStart, res.text, templates.version, nowIso, docId);
    } else {
      db.prepare(
        `INSERT INTO documents
          (id, profile_id, doc_type, title, segment, week, week_start, legacy_path, readonly_legacy, content_md, template_version, created_at, updated_at)
         VALUES (?, ?, 'plan', ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
      ).run(
        docId,
        profileId,
        title,
        seg?.n ?? null,
        seg?.week ?? null,
        weekStart,
        res.file,
        res.text,
        templates.version,
        nowIso,
        nowIso,
      );
    }

    const nextVersion = meta.version + 1;
    db.prepare("UPDATE profiles SET version = ?, updated_at = ? WHERE id = ?").run(nextVersion, nowIso, profileId);

    writeAuditLog(db, {
      actorUserId: actor.userId,
      actorSessionId: actor.sessionId,
      profileId,
      action: "plan_sheet.generate",
      fields: ["documents.plan"],
      ruleOrReason: res.file,
      now,
    });

    return {
      id: docId,
      file: res.file,
      contentMd: res.text,
      version: nextVersion,
      warnings: onlyWarnings(res.issues),
    };
  });
}

/** 在调用方的档案事务内保留旧稿及其原始更新时间。相同的现行计划允许就地刷新。 */
function preserveDocument(db: DatabaseSync, id: string, path: string, plan?: string, start?: string | null) {
  const old = db.prepare("SELECT readonly_legacy, archived_segment, content_md, week_start FROM documents WHERE profile_id=? AND legacy_path=?")
    .get(id, path);
  if (!old || (plan !== undefined && !old.readonly_legacy && old.archived_segment == null && old.content_md === plan && old.week_start === start)) return;
  const archive = path.replace(/\.md$/i, "") + "-历史-" + newId() + ".md";
  db.prepare("UPDATE documents SET legacy_path=?, readonly_legacy=1 WHERE profile_id=? AND legacy_path=?").run(archive, id, path);
}

export function saveDocumentOp(
  db: DatabaseSync,
  templates: TemplatesSnapshot,
  actor: AuthActor,
  profileId: string,
  input: {
    expectedVersion?: number;
    docType: "menu" | "monthly_summary";
    title: string;
    contentMd: string;
  },
  now = new Date(),
) {
  return withProfileLock(db, profileId, input.expectedVersion, (meta) => {
    const cleanTitle = input.title.trim().replace(/[/\\]+/g, "-").slice(0, 80);
    if (!cleanTitle) throw new AppError(400, "INVALID_TITLE", "文档标题不能为空");
    if (input.docType === "menu") assertConsent(db, templates, meta, "出课", "菜单");
    else assertConsent(db, templates, meta, "收记录");
    const legacyPath = input.docType === "monthly_summary" ? `复盘/月度总结-${cleanTitle}.md` : `菜单/${cleanTitle}.md`;

    const state = loadProfileState(db, profileId, {
      now,
      extraDocs: [{ name: legacyPath, title: cleanTitle, text: input.contentMd, kind: input.docType }],
    });
    const auditIssues = auditProfileBundle(
      { ...state.bundle, courses: state.bundle.courses.filter((c) => c.archived) },
      templates,
      { now },
    );
    const errs = onlyErrors(auditIssues);
    if (errs.length) {
      throw new AppError(422, "DOCUMENT_VALIDATION_FAILED", "文档未通过免责声明或安全红线校验", { issues: auditIssues });
    }

    const seg = currentSegment(state.bundle.profile);
    const weekStart = currentWeekStart(state.bundle.profile);
    const nowIso = now.toISOString();
    preserveDocument(db, profileId, legacyPath);
    const docId = newId();
    db.prepare(
      `INSERT INTO documents
        (id, profile_id, doc_type, title, segment, week, week_start, legacy_path, readonly_legacy, content_md, template_version, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
    ).run(
      docId,
      profileId,
      input.docType,
      cleanTitle,
      seg?.n ?? null,
      seg?.week ?? null,
      weekStart,
      legacyPath,
      input.contentMd,
      templates.version,
      nowIso,
      nowIso,
    );

    const nextVersion = meta.version + 1;
    db.prepare("UPDATE profiles SET version = ?, updated_at = ? WHERE id = ?").run(nextVersion, nowIso, profileId);
    writeAuditLog(db, {
      actorUserId: actor.userId,
      actorSessionId: actor.sessionId,
      profileId,
      action: `document.save_${input.docType}`,
      fields: [`documents.${input.docType}`],
      ruleOrReason: input.docType === "menu" ? "doc_menu" : "doc_monthly_summary",
      now,
    });

    return {
      id: docId,
      legacyPath,
      version: nextVersion,
      warnings: onlyWarnings(auditIssues),
    };
  });
}

export interface PublishCourseInput {
  date?: string;
  templateHash?: string;
  expectedVersion?: number;
  week: number;
  day: string;
  picks?: Record<string, string>;
  half?: boolean;
  confirmedNoFall?: boolean;
}

export function publishCourseOp(
  db: DatabaseSync,
  templates: TemplatesSnapshot,
  actor: AuthActor,
  profileId: string,
  input: PublishCourseInput,
  now = new Date(),
) {
  return withProfileLock(db, profileId, input.expectedVersion, (meta) => {
    requireRunning(db,profileId);
    if (planState(db,profileId).managed)
      throw new AppError(409,"CALENDAR_REQUIRED","已启用按日期排课，请在周课表选择日期和时段。");
    return publishInTx(db,templates,actor,meta,input,now);
  });
}

// 仅由已持有该档案写锁的发布入口调用。整周共用一次版本更新。
export function publishInTx(db: DatabaseSync,templates:TemplatesSnapshot,actor:AuthActor,meta:ProfileRowMeta,
  input:PublishCourseInput,now:Date,assignmentId="") {
    const profileId = meta.id;
    // 网页预检仅供提示。按档案时区在正式写入锁内再核对日期，旧日确认不能带到新一天。
    if (input.date !== undefined && input.date !== dateInZone(now,meta.timezone))
      throw new AppError(409, "DAY_CHANGED", "档案所在地已换日。请重新读取排课，再核对今天的发布条件。");
    if (input.templateHash !== undefined && input.templateHash !== templates.templateHash)
      throw new AppError(409, "VERSION_CONFLICT", "计划模板已变化。请重新读取排课并核对训练日。");
    if (meta.has_conflict === 1) {
      const conflict = meta.conflict_json ? JSON.parse(meta.conflict_json) : null;
      throw new AppError(
        409,
        "PROFILE_CONFLICT_UNRESOLVED",
        "记录与复盘或进度有冲突，请先同步所有设备并核对依据，再排课",
        { conflict },
      );
    }

    assertConsent(db, templates, meta, "出课");

    const state = loadProfileState(db, profileId, { now });
    const last: SegmentEntry | undefined = state.bundle.profile.segments?.at(-1);
    if (!assignmentId && last && state.bundle.resumeWeekStarts?.includes(last.start))
      throw new AppError(422,"RETURN_TRAINING_REQUIRED",last.week === 4
        ? "原周已结束，请先到评估与复盘核对段末和下一段。"
        : "原周已过期，请在排课中心选择“恢复训练”，接续后再发布。");
    if (state.bundle.profile.age === "a65" && input.confirmedNoFall !== true) {
      // 首次按日期发布时也要指向本次周课表的确认区。
      const location = assignmentId
        ? "请本人或家人在周课表选择“发布本周安排”“发布下周安排”或“按日发布”后，核对含正式课的安排。"
        : "请本人或家人核对“发布跟练课程到手机”中的“65 岁以上发课前必确认”。";
      throw new AppError(
        400,
        "CONFIRM_NO_FALL_REQUIRED",
        location + "上次练完后有摔倒、差点摔倒或头晕时，请按成品处理，不能勾选继续。",
      );
    }

    const selection = {
      week: input.week,
      day: input.day,
      picks: input.picks,
      half: input.half,
      now,
    };
    if (!trainingReadiness(templates, String(currentSegment(state.bundle.profile)?.product ?? ""))) {
      throw new AppError(422, "READINESS_UNAVAILABLE", "这份成品没有新版练前规则，请配套更新模板后再发课");
    }
    const exp = exportProfileCourse(state.bundle, templates, selection);
    const errs = onlyErrors(exp.issues);
    if (errs.length || !exp.course || !exp.envelope) {
      throw new AppError(422, "COURSE_EXPORT_BLOCKED", "课程未通过安全或规则门禁，无法发布", {
        issues: exp.issues,
      });
    }

    const seg = currentSegment(state.bundle.profile);
    const segN = seg?.n ?? 1;
    const halfInt = input.half ? 1 : 0;
    const halfTag = input.half ? "-半量" : "";
    const nowIso = now.toISOString();
    // 拆成几部分的（阶段 9 培训期）：一天的几部分一次发布，每部分一条课程记录（决定 8 A）
    const envelopes = exp.envelopes ?? [exp.envelope];
    const parts = envelopes.length;

    // 同一 (profile_id, segment, week, day, half) 的旧活跃课（不论几部分）先标 superseded，满足部分唯一索引
    db.prepare(
      `UPDATE courses
       SET status = 'superseded', updated_at = ?
       WHERE profile_id = ? AND segment = ? AND week = ? AND day = ? AND half = ? AND assignment_id=? AND status = 'active'`,
    ).run(nowIso, profileId, segN, input.week, input.day, halfInt, assignmentId);

    const publishedLog = state.bundle.profile.progressLog ?? [];
    const progressHash = sha256Hex(JSON.stringify(publishedLog));
    // 同一段同一周可多次重练。无日期批次保留当时的训练周起日，后续更正复盘不改变归属。
    const effectiveStart = !assignmentId && currentWeekStart(state.bundle.profile);
    const batchId = effectiveStart ? `w${effectiveStart}_${newId()}` : newId();
    const saveVersion = (version: string, items: CourseDeliveryEnvelope[]) => items.map((env, i) => {
      const parts = items.length;
      const part = i + 1;
      const recordId = newId();
      const snapshotHash = sha256Hex(JSON.stringify(env));
      const legacyPath = `课程/${assignmentId ? assignmentId + "-" : ""}第${segN}段-第${input.week}周-${input.day}日${halfTag}${version ? "-" + version : ""}${parts > 1 ? `-第${part}部分` : ""}.json`;
      db.prepare(
        `INSERT INTO courses
          (id, profile_id, course_id, segment, week, day, half, part, parts, status, legacy_path, course_json, follow_json, notes_json, checks_json,
           template_version, template_hash, motion_hashes_json, snapshot_hash, progress_count, progress_hash, created_at, updated_at, batch_id, variant, assignment_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        recordId,
        profileId,
        env.course.id,
        segN,
        input.week,
        input.day,
        halfInt,
        part,
        parts,
        legacyPath,
        JSON.stringify(env.course),
        // 存信封里给人看的那一份（动作编号换成中文名、命令行说法换成界面说法），网页和手机读的都是这一份
        JSON.stringify(env.follow),
        JSON.stringify(env.notes),
        JSON.stringify(env.checks),
        env.templateVersion,
        env.templateHash,
        JSON.stringify(env.motionHashes),
        snapshotHash,
        publishedLog.length,
        progressHash,
        nowIso,
        nowIso,
        batchId,
        version,
        assignmentId,
      );
      return { id: recordId, snapshotHash };
    });
    const rows = saveVersion("", envelopes);
    const variants: string[] = [];
    for (const variant of availableCourseVariants(state.bundle, templates, selection)) {
      const alt = exportProfileCourse(state.bundle, templates, { ...selection, variant });
      if (!alt.envelope || onlyErrors(alt.issues).length) continue;
      const items = alt.envelopes ?? [alt.envelope];
      if (items.some(e => e.course.source?.variant !== variant)) throw new Error("派生版本与课程来源不符");
      saveVersion(variant, items);
      variants.push(variant);
    }
    const { id: recordId, snapshotHash } = rows[0];

    const nextVersion = meta.version + 1;
    if (!assignmentId) db.prepare("UPDATE profiles SET version = ?, updated_at = ? WHERE id = ?").run(nextVersion, nowIso, profileId);

    writeAuditLog(db, {
      actorUserId: actor.userId,
      actorSessionId: actor.sessionId,
      profileId,
      action: "course.publish",
      fields: ["courses", `seg${segN}`, `w${input.week}`, input.day, ...(input.half ? ["half"] : []), ...(parts > 1 ? [`parts${parts}`] : [])],
      ruleOrReason: `templates:${exp.envelope.templateVersion}`,
      now,
    });

    return {
      id: recordId,
      snapshotHash,
      version: nextVersion,
      envelope: exp.envelope,
      batchId, variants,
      // 拆成几部分的每一部分（不拆的只有一份）
      parts: rows.map((r, i) => ({ id: r.id, snapshotHash: r.snapshotHash, envelope: envelopes[i] })),
      warnings: onlyWarnings(exp.issues),
    };
}

export function invalidateCourseOp(
  db: DatabaseSync,
  actor: AuthActor,
  profileId: string,
  courseRecordId: string,
  reason: string,
  expectedVersion?: number,
  now = new Date(),
) {
  return withProfileLock(db, profileId, expectedVersion, (meta) => {
    const row = db
      .prepare("SELECT id, status, segment, week, day, half, parts, assignment_id, batch_id FROM courses WHERE id = ? AND profile_id = ?")
      .get(courseRecordId, profileId) as CourseDbRow | undefined;
    if (!row) throw new AppError(404, "COURSE_NOT_FOUND", "找不到对应课程");

    const nowIso = now.toISOString();
    const cleanReason = reason.trim().slice(0, 200) || "管理员手动撤回";
    // 阶段 9：一天拆成几部分的，作废时整天几部分一起作废（决定 8 A：一起发布、一起作废）
    const ids = row.status === "active" ? invalidateCourseDayInTx(db, profileId, courseRecordId, cleanReason, nowIso) : [courseRecordId];
    if (row.status !== "active") db.prepare("UPDATE courses SET status = 'invalidated', invalidated_reason = ?, updated_at = ? WHERE id = ?").run(cleanReason, nowIso, courseRecordId);

    const nextVersion = meta.version + 1;
    db.prepare("UPDATE profiles SET version = ?, updated_at = ? WHERE id = ?").run(nextVersion, nowIso, profileId);
    writeAuditLog(db, {
      actorUserId: actor.userId,
      actorSessionId: actor.sessionId,
      profileId,
      action: "course.invalidate",
      fields: ["courses.status"],
      ruleOrReason: "manual_invalidate",
      now,
    });
    return { id: courseRecordId, ids, version: nextVersion, status: "invalidated" as const, reason: cleanReason };
  });
}

/**
 * 开下一段（阶段 9-0）：现在能怎么开（只读）。整档核对和改档案的门禁同一口径（不核还在用的课，写入以后照旧作废）。
 */
export function nextSegmentOptionsOp(db: DatabaseSync, templates: TemplatesSnapshot, profileId: string, now = new Date(), start?: string) {
  const state = loadProfileState(db, profileId, { now });
  const r = nextSegmentOptions(state.bundle, templates, { now, start, audit: (b) => auditProfileForMutation(b, templates, now) });
  const entries = state.bundle.profile.segments;
  const last = Array.isArray(entries) && entries.at(-1);
  const window = undoWindow(db, profileId, state.bundle.profile, state.meta.timezone, now);
  let undoBlocked: string | undefined;
  const archived = !!last && last.n > 1 && segmentArchived(db,profileId,last.n - 1);
  if (window) {
    try { checkedUndo(db, templates, state.meta, now); }
    catch (e) {
      if (!(e instanceof AppError) || e.status !== 422) throw e;
      undoBlocked = e.message;
    }
  }
  const current = last && state.meta ? {
    profileId, templateHash: templates.templateHash, today: dateInZone(now, state.meta.timezone),
    paused: !!state.bundle.calendar?.paused, count: entries.length, previousStart: entries.at(-2)?.start,
    ...pauseEndStatus(db, templates, state, now),
    ...(archived && { previousArchived:true }),
    ...(window && { archiveWait: archived ? undefined : window.start, undoBlocked }),
    last: { n: last.n, week: last.week, start: last.start, product: last.product, type: last.type ?? "标准",
      phase: last.phase ?? "起始", training: last.training === true, goal: last.goal ?? "保持" },
  } : undefined;
  return { ...r, current, version: state.meta?.version ?? null, undoable: undoBlocked ? null : window };
}

/** 撤回窗口（实际还须核对撤回后的整档：最后一项是新一段的第 1 周、开始日期没到、这一段没发过课）。 */
function undoWindow(db: DatabaseSync, profileId: string, profile: Obj, timezone: string | undefined, now: Date) {
  const segs: Obj[] = Array.isArray(profile.segments) ? profile.segments : [];
  const last = segs[segs.length - 1];
  const prev = segs[segs.length - 2];
  if (!last || !prev || last.week !== 1 || last.n !== prev.n + 1) return null;
  if (!(last.start > dateInZone(now, timezone ?? "Asia/Shanghai"))) return null;
  if (db.prepare("SELECT 1 FROM courses WHERE profile_id = ? AND segment = ? LIMIT 1").get(profileId, last.n)) return null;
  return { segment: last.n, start: last.start, product: last.product, phase: last.phase ?? "起始", type: last.type ?? "标准", training: last.training === true };
}

/** 归档会使上一段无法重新成为当前段。网页和助手都在预览及写入时重核。 */
export function checkArchiveWindow(db: DatabaseSync, meta: ProfileRowMeta, segment: number, now: Date) {
  const window = undoWindow(db, meta.id, JSON.parse(meta.profile_json), meta.timezone, now);
  if (window && window.segment === segment + 1) {
    throw new AppError(422, "ARCHIVE_UNDO_WINDOW",
      `请先保留第 ${segment} 段，避免影响撤回。第 ${window.segment} 段从 ${window.start} 开始，届时可再归档。`);
  }
}

function checkedUndo(db: DatabaseSync, templates: TemplatesSnapshot, meta: ProfileRowMeta, now: Date) {
  const profileId = meta.id;
  const before = JSON.parse(meta.profile_json) as Obj;
  const segs = before.segments;
  const last = segs.at(-1), prev = segs.at(-2);
  if (segmentArchived(db,profileId,prev.n)) throw new AppError(422, "NEXT_SEGMENT_UNDO_ARCHIVED",
    `第 ${prev.n} 段已归档，不能撤回第 ${last.n} 段。请到「排课」核对当前安排。`);
  if (meta.has_conflict) {
    const hold = JSON.parse(meta.conflict_json ?? "{}");
    const receipt = hold.dayEventId || hold.sessionId ? "已收到补传记录。" : "";
    throw new AppError(422, "NEXT_SEGMENT_UNDO_CONFLICT",
      receipt + `请先核对第 ${prev.n} 段和后续安排，暂不能撤回第 ${last.n} 段。请到「排课」查看待办。`);
  }
  const candidate = previousProfile(before, templates, now, meta.timezone);
  const state = loadProfileState(db, profileId, { now, profile: candidate });
  const auditIssues = auditProfileForMutation(state.bundle, templates, now);
  if (onlyErrors(auditIssues).length) {
    throw new AppError(422, "PROFILE_VALIDATION_FAILED", "上一段仍有记录需要核对，暂不能撤回。请到「排课」查看待办。", { issues: auditIssues });
  }
  return candidate;
}

/** 仅构造候选。普通撤回和原周联办各自检查准入及撤回后的整档。 */
function previousProfile(before:Obj, templates:TemplatesSnapshot, now:Date, timezone:string) {
  const segs = before.segments;
  const last = segs.at(-1), prev = segs.at(-2);
  const candidate: Obj = { ...before, segments: segs.slice(0, -1), product: prev.product };
  const roundStart = candidate.segments.find((s:Obj)=>s.n===prev.n && s.week===prev.week-(prev.week-1)%4);
  if (roundStart) advanceSchool(candidate,templates,roundStart.start);
  if (last.restart && Array.isArray(before.progressLog)) {
    const keep=before.progressLog.filter((e:Obj)=>!(e.date===last.start && e.rule==="重来" && e.evidence===last.restart));
    if (keep.length!==before.progressLog.length && templates.plans && templates.rules) {
      candidate.progressLog=keep;
      candidate.progress=progressOn(candidate,templates.plans,templates.rules,"9999-12-31",now,timezone);
    }
  }
  // 旧档案第一次开新段时写上的截止点（等于这一段开始日期、又不是第一段）一起去掉
  if (candidate.trainingSince === last.start) delete candidate.trainingSince;
  return candidate;
}

export interface OpenNextSegmentInput {
  expectedDate?: string;
  templateHash?: string;
  outsideExamWeek?: boolean;
  optionId: string;
  start: string;
  trainingChoice?: boolean;
  expectedVersion?: number;
}

/**
 * 照选的那一项开下一段：在档案锁里按提交的开始日期重算选项，不信客户端拼的；
 * 版本不对 409（withProfileLock），选项不在、被拒、培训期没答、日期出范围 422（附报错）。
 */
export function openNextSegmentOp(
  db: DatabaseSync,
  templates: TemplatesSnapshot,
  actor: AuthActor,
  profileId: string,
  input: OpenNextSegmentInput,
  now = new Date(),
) {
  return withProfileLock(db, profileId, input.expectedVersion, (meta) => {
    assertConsent(db, templates, meta, "出课");
    const before = JSON.parse(meta.profile_json) as Obj;
    const state = loadProfileState(db, profileId, { now });
    if ((input.expectedDate !== undefined && input.expectedDate !== dateInZone(now, meta.timezone)) ||
        (input.templateHash !== undefined && input.templateHash !== templates.templateHash))
      throw new AppError(409, "SEGMENT_CONTEXT_CHANGED", "日期或计划模板已更新。请重新核对下一段的日期和选项。");
    if (meta.age === "a13" && input.outsideExamWeek !== true)
      throw new AppError(422, "EXAM_WEEK", "请与本人核对开始日期，避开考试周");
    const expired = state.bundle.resumeWeekStarts?.includes(before.segments.at(-1)?.start);
    const r = openNextSegment(expired ? previewResumeEvidence(db, state, now) : state.bundle, templates, {
      optionId: input.optionId,
      start: input.start,
      trainingChoice: input.trainingChoice,
      now,
      audit: (b) => auditProfileForMutation(b, templates, now),
    });
    if ("error" in r) throw new AppError(422, `NEXT_SEGMENT_${r.code}`, r.error, { issues: r.issues });
    if (r.option.id === "switch-product") {
      throw new AppError(422, "USE_CHANGE_PLAN", "换成品请在网页“换场地或年龄段”核对新条件和告知");
    }
    checkBeforeAdvance(db, profileId, before, r.profile, templates, now);
    const nowIso = now.toISOString();
    const nextVersion = meta.version + 1;
    if (expired) recordResumeEvidence(db, state, {
      profile: r.profile, actorId: actor.userId, operationId: newId(), templateHash: templates.templateHash,
      now, version: nextVersion, requestHash: sha256Hex(JSON.stringify(input)), receipt: { action: "segment" },
    });
    db.prepare("UPDATE profiles SET profile_json = ?, version = ?, has_conflict = 0, conflict_json = NULL, updated_at = ? WHERE id = ?").run(
      JSON.stringify(r.profile),
      nextVersion,
      nowIso,
      profileId,
    );
    const invalidatedCourses = invalidateAffectedCoursesInTx(db, profileId, templates, now);
    writeAuditLog(db, {
      actorUserId: actor.userId,
      actorSessionId: actor.sessionId,
      profileId,
      action: "segment.open_next",
      fields: diffTopKeys(before, r.profile),
      ruleOrReason: `${r.option.id}:${r.basis.assessment}`,
      now,
    });
    return { version: nextVersion, profile: r.profile, option: r.option, basis: r.basis, invalidatedCourses };
  });
}

/**
 * 撤回刚开的一段：新一段的开始日期还没到、还没发过这一段的课才能撤（删掉新一项，顶层 product、trainingSince 改回）；
 * 过了就照现有做法用复盘或触发评估处理。
 */
export function undoNextSegmentOp(
  db: DatabaseSync,
  templates: TemplatesSnapshot,
  actor: AuthActor,
  profileId: string,
  input: { expectedVersion?: number },
  now = new Date(),
) {
  return withProfileLock(db, profileId, input.expectedVersion, (meta) => {
    const before = JSON.parse(meta.profile_json) as Obj;
    const segs: Obj[] = Array.isArray(before.segments) ? before.segments : [];
    const last = segs[segs.length - 1];
    const prev = segs[segs.length - 2];
    if (!last || !prev || last.week !== 1 || last.n !== prev.n + 1) {
      throw new AppError(422, "NEXT_SEGMENT_UNDO_NONE", "最后一项不是刚开的新一段，没有可撤回的");
    }
    const today = dateInZone(now, meta.timezone);
    if (!(last.start > today)) {
      throw new AppError(422, "NEXT_SEGMENT_UNDO_STARTED", `第 ${last.n} 段已经从 ${last.start} 开始了：不能撤回，照复盘或触发评估处理`);
    }
    const published = db.prepare("SELECT 1 FROM courses WHERE profile_id = ? AND segment = ? LIMIT 1").get(profileId, last.n);
    if (published) throw new AppError(422, "NEXT_SEGMENT_UNDO_PUBLISHED", `第 ${last.n} 段已经发过课：不能撤回，照复盘或触发评估处理`);
    const candidate = checkedUndo(db, templates, meta, now);
    const nowIso = now.toISOString();
    const nextVersion = meta.version + 1;
    db.prepare("UPDATE profiles SET profile_json = ?, version = ?, has_conflict = 0, conflict_json = NULL, updated_at = ? WHERE id = ?").run(
      JSON.stringify(candidate),
      nextVersion,
      nowIso,
      profileId,
    );
    writeAuditLog(db, {
      actorUserId: actor.userId,
      actorSessionId: actor.sessionId,
      profileId,
      action: "segment.undo_next",
      fields: diffTopKeys(before, candidate),
      ruleOrReason: `undo_seg${last.n}`,
      now,
    });
    return { version: nextVersion, profile: candidate };
  });
}

export function archiveSegmentOp(
  db: DatabaseSync,
  templates: TemplatesSnapshot,
  actor: AuthActor,
  profileId: string,
  segmentNumber: number,
  expectedVersion?: number,
  now = new Date(),
) {
  return withProfileLock(db, profileId, expectedVersion, (meta) => {
    const profile = JSON.parse(meta.profile_json) as Obj;
    const curSeg = currentSegment(profile)?.n ?? 1;
    if (!Number.isInteger(segmentNumber) || segmentNumber < 1 || segmentNumber >= curSeg) {
      throw new AppError(
        422,
        "INVALID_ARCHIVE_SEGMENT",
        `只能归档小于当前第 ${curSeg} 段的已完成历史段（1–${Math.max(1, curSeg - 1)}）`,
      );
    }

    checkArchiveWindow(db, meta, segmentNumber, now);
    const priorChanges = db.prepare("SELECT total_changes() AS n").get()!.n;
    const prefix = `历史/第${segmentNumber}段/`;
    const addPrefix = (p: string | null, fallback: string) => {
      const base = p || fallback;
      return base.startsWith("历史/") ? base : `${prefix}${base}`;
    };
    const nowIso = now.toISOString();

    // 1. 归档课程
    const courses = db
      .prepare("SELECT id, legacy_path, week, day, half FROM courses WHERE profile_id = ? AND segment = ? AND archived_segment IS NULL")
      .all(profileId, segmentNumber) as { id: string; legacy_path: string | null; week: number; day: string; half: number }[];
    for (const c of courses) {
      const fallback = `课程/第${segmentNumber}段-第${c.week}周-${c.day}日${c.half ? "-半量" : ""}.json`;
      db.prepare(
        "UPDATE courses SET status = 'archived', archived_segment = ?, legacy_path = ?, updated_at = ? WHERE id = ?",
      ).run(segmentNumber, addPrefix(c.legacy_path, fallback), nowIso, c.id);
    }

    // 2. 归档该段练习记录（按 session.course.source.segment === segmentNumber）
    const sessRows = db
      .prepare("SELECT id, legacy_path, session_json FROM workout_sessions WHERE profile_id = ? AND archived_segment IS NULL")
      .all(profileId) as { id: string; legacy_path: string | null; session_json: string }[];
    for (const s of sessRows) {
      const raw = JSON.parse(s.session_json) as Obj;
      if (raw?.course?.source?.segment === segmentNumber) {
        db.prepare(
          "UPDATE workout_sessions SET archived_segment = ?, legacy_path = ?, updated_at = ? WHERE id = ?",
        ).run(segmentNumber, addPrefix(s.legacy_path, `打卡/${s.id}.json`), nowIso, s.id);
      }
    }

    // 3. 归档复盘
    const revRows = db
      .prepare("SELECT id, week, start_date, legacy_json_path, legacy_md_path FROM reviews WHERE profile_id = ? AND segment = ? AND archived_segment IS NULL")
      .all(profileId, segmentNumber) as { id: string; week: number; start_date: string; legacy_json_path: string | null; legacy_md_path: string | null }[];
    for (const r of revRows) {
      const segRef = { start: r.start_date, week: r.week };
      db.prepare(
        "UPDATE reviews SET archived_segment = ?, legacy_json_path = ?, legacy_md_path = ?, updated_at = ? WHERE id = ?",
      ).run(
        segmentNumber,
        addPrefix(r.legacy_json_path, `复盘/${reviewDataName(segRef)}`),
        addPrefix(r.legacy_md_path, `复盘/${reviewName(segRef)}`),
        nowIso,
        r.id,
      );
    }

    // 4. 归档文档
    const docRows = db
      .prepare("SELECT id, legacy_path FROM documents WHERE profile_id = ? AND segment = ? AND archived_segment IS NULL")
      .all(profileId, segmentNumber) as { id: string; legacy_path: string }[];
    for (const d of docRows) {
      db.prepare(
        "UPDATE documents SET archived_segment = ?, legacy_path = ?, updated_at = ? WHERE id = ?",
      ).run(segmentNumber, addPrefix(d.legacy_path, d.legacy_path), nowIso, d.id);
    }

    // 5. 归档属于该段的段末/周期末评估
    const assessRows = db
      .prepare("SELECT id, logical_path, assessment_json FROM assessments WHERE profile_id = ? AND archived_segment IS NULL")
      .all(profileId) as { id: string; logical_path: string; assessment_json: string }[];
    for (const a of assessRows) {
      const raw = JSON.parse(a.assessment_json) as Obj;
      if (raw?.segment === segmentNumber) {
        db.prepare("UPDATE assessments SET archived_segment = ?, logical_path = ? WHERE id = ?").run(
          segmentNumber,
          addPrefix(a.logical_path, a.logical_path),
          a.id,
        );
      }
    }

    if (db.prepare("SELECT total_changes() AS n").get()!.n === priorChanges)
      return { archivedSegment: segmentNumber, version: meta.version };
    const afterState = loadProfileState(db, profileId, { now });
    const auditIssues = auditProfileBundle(afterState.bundle, templates, { now });
    const errs = onlyErrors(auditIssues);
    if (errs.length) {
      throw new AppError(422, "ARCHIVE_VALIDATION_FAILED", "段归档后档案校验未通过，已回滚", { issues: auditIssues });
    }

    const nextVersion = meta.version + 1;
    db.prepare("UPDATE profiles SET version = ?, updated_at = ? WHERE id = ?").run(nextVersion, nowIso, profileId);
    writeAuditLog(db, {
      actorUserId: actor.userId,
      actorSessionId: actor.sessionId,
      profileId,
      action: "segment.archive",
      fields: ["courses", "workout_sessions", "reviews", "documents", "assessments"],
      ruleOrReason: `archive_seg_${segmentNumber}`,
      now,
    });

    return { archivedSegment: segmentNumber, version: nextVersion };
  });
}

export interface SubmitMobileSessionInput {
  session: Obj;
  idempotencyKey?: string;
  courseRecordId?: string;
  courseSnapshotHash?: string;
  startEventId?: string;
  completed?: boolean;
  replace?: boolean;
}

export interface SubmitMobileSessionResult {
  status: "accepted" | "duplicate" | "replaced" | "clock_skew_future";
  id?: string;
  legacyPath?: string;
  staleCourse?: boolean;
  hasConflict?: boolean;
  invalidatedCourses?: InvalidatedCourse[];
  serverNow?: string;
  reason?: string;
}

// 旧端可省略发布行和快照，补传时明确指定的来源必须与原件相符。
function conflictsWithSessionSource(saved: SessionDbRow, input: SubmitMobileSessionInput) {
  return (input.courseRecordId !== undefined && input.courseRecordId !== saved.course_record_id) ||
    (input.courseSnapshotHash !== undefined && input.courseSnapshotHash !== saved.course_snapshot_hash);
}

function assertSamePractice(saved: SessionDbRow, input: SubmitMobileSessionInput) {
  if (saved.start_event_id !== (input.startEventId ?? null) || conflictsWithSessionSource(saved, input))
    throw new AppError(409, "START_MISMATCH", "更正不能更换原课程或开练记录。请保留本机原件，回原档案核对。");
}

// 在原事务里核对收件。completed 是服务端判定的结果，旧课或跨日可能按未完成保存。
// 旧记录没有开练编号，不能用旧格式冒领或覆盖有编号的记录。
function checkSessionReceipt(saved: SessionDbRow | undefined, input: SubmitMobileSessionInput): asserts saved is SessionDbRow {
  const legacy = saved && !input.startEventId && saved.start_event_id === null && !conflictsWithSessionSource(saved, input);
  const linked = saved && input.startEventId && saved.start_event_id === input.startEventId &&
      saved.idempotency_key === (input.idempotencyKey ?? null) &&
      saved.course_record_id === input.courseRecordId && saved.course_snapshot_hash === input.courseSnapshotHash &&
      saved.started_at === input.session.startedAt && saved.ended_at === (input.session.endedAt ?? null);
  if (saved && (legacy || linked)) {
    try {
      // 迁移的旧原件可能保留格式外附项。先验证再按与导入相同的规则比较，不改写原文。
      const original = JSON.parse(saved.session_json);
      if (!validateSession(input.session).some(i => i.level === "error") &&
          (!legacy || !validateSession(original).some(i => i.level === "error")) &&
          isDeepStrictEqual(legacy ? normalizeSession(original).rec : original, normalizeSession(input.session).rec)) return;
    } catch { /* 损坏或缺项的原件不能用编号证明已收。 */ }
  }
  const hurt = ["pain", "dizzy", "chest"].some(k => input.session.symptoms?.[k] === true);
  throw new AppError(409, "SESSION_RECEIPT_MISMATCH",
    (hurt ? "本次不适尚未核实。先停止练习，按《安全须知》处理，安全后补报并核对原周。" : "") +
    "无法核实已收到这份练习记录。请保留本机原件，核对档案、课程和练习时间，不要重复填写。");
}

export function submitMobileSessionOp(
  db: DatabaseSync,
  templates: TemplatesSnapshot,
  actor: AuthActor,
  profileId: string,
  input: SubmitMobileSessionInput,
  now = new Date(),
): SubmitMobileSessionResult {
  return withProfileLock(db, profileId, undefined, (meta) => {
    // 本人撤回了同意：不再收这份档案的练习记录
    if (meta.withdraw_requested_at) throw new AppError(409, "CONSENT_WITHDRAWN", "本人已经撤回同意：这份档案不再收练习记录");
    // 原件能否收取取决于健康信息收集范围。旧手机没有开练编号，同样在查重和替换之前核对。
    assertConsent(db, templates, meta, "收记录");
    // 1. 幂等键命中检查
    const byKey = input.idempotencyKey ? db
      .prepare("SELECT * FROM workout_sessions WHERE profile_id=? AND idempotency_key=?")
      .get(profileId, input.idempotencyKey) as unknown as SessionDbRow | undefined : undefined;
    if (byKey && !input.replace) {
      checkSessionReceipt(byKey, input);
      return {
        status: "duplicate",
        id: byKey.id,
        legacyPath: sessionFileName(byKey),
        staleCourse: byKey.stale_course === 1,
        hasConflict: meta.has_conflict === 1,
        invalidatedCourses: [],
      };
    }

    const state = loadProfileState(db, profileId, { now });
    const starts = readEvents(db, profileId).filter(isStart);
    const start = starts.find(e => e.id === input.startEventId);
    let courseRecord: CourseDbRow | undefined;
    if (input.courseRecordId) {
      courseRecord = db
        .prepare("SELECT * FROM courses WHERE id = ? AND profile_id = ?")
        .get(input.courseRecordId, profileId) as CourseDbRow | undefined;
    }
    // 旧客户端已发生的提前练习，只有原批次、开练日期和发布快照完全对应才能按事实留档。
    // 该例外不能由请求自行声明，不能用于离线文件导入或补造另一份记录。
    const heldStart = start && courseRecord && start.courseRecordId === courseRecord.id &&
      start.batchId === courseRecord.batch_id && input.courseSnapshotHash === courseRecord.snapshot_hash &&
      earlyCourseStart(db, state.bundle.profile, courseRecord, start.date)
        ? { date: start.date, courseId: courseRecord.course_id } : undefined;
    const prep = prepareSessionImport(state.bundle, input.session, {
      hosted: true,
      heldStart,
      replace: input.replace === true,
      now,
    });

    if (prep.status === "clock_skew_future") {
      return {
        status: "clock_skew_future",
        serverNow: prep.serverNow ?? now.toISOString(),
        reason: prep.reason ?? "练习时间晚于服务器当前时间超过 5 分钟，请检查手机时间",
      };
    }

    if (prep.status === "rejected") {
      throw new AppError(422, "SESSION_REJECTED", prep.reason ?? "练习记录校验未通过", {
        issues: prep.validationIssues,
        diffFields: prep.diff,
      });
    }

    // 更正沿用的编号必须属于同一原件。首次写入和重复收件也要核对，避免误认另一条记录。
    if (byKey) assertSamePractice(byKey, input);
    const original = (db.prepare("SELECT * FROM workout_sessions WHERE profile_id=? AND course_id=?")
      .all(profileId, input.session.course.id) as unknown as SessionDbRow[])
      .find(row => Date.parse(row.started_at) === Date.parse(input.session.startedAt));
    if (byKey && byKey.id !== original?.id) {
      throw new AppError(409, "IDEMPOTENCY_KEY_CONFLICT", "此编号已用于另一条练习记录。请保留本机原件，核对档案和练习时间。");
    }
    if (prep.replaceTarget && (!original || sessionFileName(original) !== prep.replaceTarget))
      throw new AppError(409, "SESSION_NOT_FOUND", "无法核对原练习记录。请保留原件，回原档案核对。");
    // 已经处理过的冲突可能不参加复盘。原件仍存在，只能核实重复收件，不能另存或改写。
    if (prep.status === "duplicate" || (original && !prep.replaceTarget)) {
      checkSessionReceipt(original, input);
      return {
        status: "duplicate",
        id: original.id,
        legacyPath: sessionFileName(original),
        staleCourse: original.stale_course === 1,
        hasConflict: meta.has_conflict === 1,
        invalidatedCourses: [],
      };
    }

    if (original) {
      assertSamePractice(original, input);
      // 按原发布核算有效性。重发后课号可以相同，不能给更正换绑或补猜一条活跃的新课。
      if (!courseRecord && original.course_record_id)
        courseRecord = db.prepare("SELECT * FROM courses WHERE id=? AND profile_id=?")
          .get(original.course_record_id, profileId) as CourseDbRow | undefined;
    }
    const snapshot = original ? original.course_snapshot_hash : input.courseSnapshotHash;
    const normalized = prep.record!;
    const courseObj = normalized.course as Obj;
    const src = (courseObj?.source ?? {}) as Obj;
    const courseId = String(courseObj.id);
    const startedAt = String(normalized.startedAt);
    const endedAt = typeof normalized.endedAt === "string" ? normalized.endedAt : null;
    const sym = (normalized.symptoms ?? {}) as Obj;
    const hasSymptoms = sym.pain === true || sym.dizzy === true || sym.chest === true ? 1 : 0;
    const edited = normalized.edited === true ? 1 : 0;
    const localDay = dateInZone(new Date(startedAt), state.bundle.timeZone);

    // 2. 服务端权威比对 course_snapshot_hash 与课程状态（含 invalidated 与 superseded）判定 stale_course
    let ambiguous = false;
    if (!courseRecord && !original) {
      // 重练会复用课号。旧总结缺少行号时，不能只凭当前那一遍的起日否定旧记录。
      const rows = db.prepare(
        "SELECT * FROM courses WHERE profile_id = ? AND course_id = ? AND assignment_id='' ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END, updated_at DESC",
      ).all(profileId, courseId) as unknown as CourseDbRow[];
      const exact = input.courseSnapshotHash ? rows.filter(r => r.snapshot_hash === input.courseSnapshotHash) : [];
      const candidates = exact.length ? exact : rows;
      const dates = candidates.map(r => earlyCourseStart(db, state.bundle.profile, r, localDay));
      // 各批都能证明尚未开始时，不能用“课号重复”重新放行。
      const future = dates.filter((d): d is string => !!d).sort();
      ambiguous = future.length > 0 && future.length !== candidates.length;
      if (!ambiguous) courseRecord = candidates[future.length ? dates.indexOf(future[0]) : 0];
    }

    let staleCourse = ambiguous || original?.stale_course || (original?.course_record_id && !courseRecord) ? 1 : 0;
    if (courseRecord) {
      if (courseRecord.status !== "active") staleCourse = 1;
      const activeSame = db
        .prepare(
          "SELECT snapshot_hash FROM courses WHERE profile_id = ? AND segment = ? AND week = ? AND day = ? AND half = ? AND part = ? AND variant = ? AND assignment_id=? AND status = 'active'",
        )
        .get(profileId, src.segment ?? courseRecord.segment, src.week ?? courseRecord.week, src.day ?? courseRecord.day, src.half ? 1 : 0, courseRecord.part, courseRecord.variant, courseRecord.assignment_id) as
        | { snapshot_hash: string }
        | undefined;
      if (snapshot && (!activeSame || activeSame.snapshot_hash !== snapshot)) staleCourse = 1;
    } else if (snapshot) {
      const matched = db
        .prepare("SELECT status FROM courses WHERE profile_id = ? AND snapshot_hash = ? LIMIT 1")
        .get(profileId, snapshot) as { status: string } | undefined;
      if (matched && matched.status !== "active") staleCourse = 1;
    }

    const nowIso = now.toISOString();
    let sessionId: string;
    let legacyPath: string;
    if (courseRecord?.assignment_id) {
      const item=db.prepare("SELECT local_day, status FROM calendar_entries WHERE profile_id=? AND id=?").get(profileId,courseRecord.assignment_id);
      if (!input.startEventId || item?.local_day!==localDay || item?.status!=="published") staleCourse=1;
    } else if (planState(db,profileId).managed && !courseRecord) staleCourse=1;
    const firstDay = start && start.date < localDay ? start.date : localDay;
    const early = courseRecord && earlyCourseStart(db, state.bundle.profile, courseRecord, firstDay);
    if (early) staleCourse = 1;
    let complete = false;
    if (input.startEventId) {
      if (!start || !courseRecord || start.courseRecordId !== courseRecord.id ||
        input.courseRecordId !== courseRecord.id || courseRecord.course_id !== courseId ||
        input.courseSnapshotHash !== courseRecord.snapshot_hash) {
        throw new AppError(409, "START_MISMATCH", "练习和开练时的课程不一致，请核对");
      }
      const course = JSON.parse(courseRecord.course_json) as Course;
      const actualItems = normalized.items as Obj[];
      const required = course.blocks.flatMap(b => b.items.map(it => ({
        exercise: it.exercise, count: b.kind === "circuit" ? b.rounds : it.sets ?? 1,
      })));
      complete = input.completed === true && !edited && !hasSymptoms && !staleCourse &&
        start.date === localDay && !!endedAt && dateInZone(new Date(endedAt), state.bundle.timeZone) === localDay &&
        required.length > 0 && actualItems.length === required.length &&
        required.every((it, i) => {
          const actual = actualItems[i];
          return actual.exercise === it.exercise && actual.setsPlanned === it.count &&
            actual.setsDone === it.count && !actual.skipped;
        });
      const existing = db.prepare("SELECT id FROM workout_sessions WHERE profile_id=? AND start_event_id=?")
        .get(profileId, start.id);
      if (existing && existing.id !== original?.id)
        throw new AppError(409, "START_ALREADY_SAVED", "这一部分已经有练习记录，请先核对");
    }

    if (original) {
      const previousSymptoms = JSON.parse(original.session_json).symptoms;
      if (["pain","dizzy","chest"].some(k => previousSymptoms?.[k] && !sym[k]))
        throw new AppError(409, "SYMPTOMS_RETAINED", "替换记录不能抹去已报告的不适，请在复盘时核对");
      sessionId = original.id;
      legacyPath = sessionFileName(original);
      db.prepare(
        `UPDATE workout_sessions
         SET idempotency_key = COALESCE(?, idempotency_key),
             ended_at = ?, has_symptoms = ?, edited = ?, stale_course = ?, session_json = ?, updated_at = ?
         WHERE id = ?`,
      ).run(
        input.idempotencyKey ?? null,
        endedAt,
        hasSymptoms,
        edited,
        staleCourse,
        JSON.stringify(normalized),
        nowIso,
        sessionId,
      );
    } else {
      sessionId = newId();
      legacyPath = uniqueSessionPath(db, profileId, prep.suggestedName!);
      db.prepare(
        `INSERT INTO workout_sessions
          (id, profile_id, course_record_id, course_id, course_snapshot_hash, idempotency_key,
           started_at, ended_at, has_symptoms, edited, stale_course, legacy_path, session_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        sessionId,
        profileId,
        courseRecord?.id ?? null,
        courseId,
        input.courseSnapshotHash ?? courseRecord?.snapshot_hash ?? null,
        input.idempotencyKey ?? null,
        startedAt,
        endedAt,
        hasSymptoms,
        edited,
        staleCourse,
        legacyPath,
        JSON.stringify(normalized),
        nowIso,
        nowIso,
      );
    }

    // 旧端可以补传。它没有开练占位，如果同日另有新端记录，必须复核。
    db.prepare("UPDATE workout_sessions SET start_event_id=?,completed=? WHERE id=?")
      .run(start?.id ?? null, complete ? 1 : 0, sessionId);
    if (input.startEventId) checkSessionReceipt(db.prepare("SELECT * FROM workout_sessions WHERE profile_id=? AND id=?")
      .get(profileId, sessionId) as unknown as SessionDbRow | undefined, input);
    if (early || ambiguous) noteDayConflict(db, profileId, start?.date ?? localDay);
    else if (!start && starts.some(e => e.date === localDay)) noteDayConflict(db, profileId, localDay);
    else if (start && db.prepare("SELECT 1 FROM day_conflicts WHERE profile_id=? AND local_day=?").get(profileId, start.date))
      noteDayConflict(db, profileId, start.date);

    // 3. 落库后安全联动：
    //    (a) 完整复用 collectProgressIssues（覆盖周复盘、进度日志、评估、目标、65+ 加项）检测所有冲突；
    //    (b) 若本次记录含不适（含迟到不适！）或触发任意规则冲突，立即强制作废所有在本次入库前已发布的活跃课！
    const postState = loadProfileState(db, profileId, { now });
    const conflictIssues = onlyErrors(collectProgressIssues(postState.bundle, templates, { now }));

    const invalidatedCourses: InvalidatedCourse[] = [];
    if (hasSymptoms === 1 || conflictIssues.length > 0) {
      const reason =
        hasSymptoms === 1
          ? "新同步的练习记录出现疼痛、头晕或胸闷，此前发布的活跃课程已作废，请核对复盘后再重新发布"
          : "迟到练习记录触发规则或复盘冲突，此前发布的活跃课程已作废，请核对复盘后再重新发布";
      for (const ac of postState.activeCourseRows) {
        if (ac.created_at <= nowIso) {
          db.prepare(
            "UPDATE courses SET status = 'invalidated', invalidated_reason = ?, updated_at = ? WHERE id = ? AND status = 'active'",
          ).run(reason, nowIso, ac.id);
          invalidatedCourses.push({ name: ac.legacy_path ?? ac.id, courseId: ac.course_id, reason });
        }
      }
    }
    // 第二次只取仍活跃的行，两个结果不会重复。不同的课可能共用一个旧展示文件名。
    invalidatedCourses.push(...invalidateAffectedCoursesInTx(db, profileId, templates, now));

    const hasConflict = conflictIssues.length > 0 ? 1 : meta.has_conflict;
    const conflictJson =
      conflictIssues.length > 0
        ? JSON.stringify({
            kind: "late_session_conflict",
            sessionId,
            staleCourse: staleCourse === 1,
            detectedAt: nowIso,
            ...gymConflictHint(conflictIssues),
            issues: conflictIssues.map((i) => ({ path: i.path, message: i.message })),
          })
        : meta.conflict_json;

    db.prepare("UPDATE profiles SET version = version + 1, has_conflict = ?, conflict_json = ?, updated_at = ? WHERE id = ?").run(
      hasConflict,
      conflictJson,
      nowIso,
      profileId,
    );

    writeAuditLog(db, {
      actorUserId: actor.userId,
      actorSessionId: actor.sessionId,
      profileId,
      action: original ? "session.replace" : "session.submit",
      fields: ["workout_sessions", ...(hasSymptoms ? ["symptoms"] : []), ...(staleCourse ? ["stale_course"] : [])],
      ruleOrReason: hasConflict ? "conflict_flagged" : "session_saved",
      now,
    });

    return {
      status: original ? "replaced" : "accepted",
      id: sessionId,
      legacyPath,
      staleCourse: staleCourse === 1,
      hasConflict: hasConflict === 1,
      invalidatedCourses,
    };
  });
}

/**
 * 手机"今天"页的培训期标记（阶段 9）：档案现在这一周是培训期的第几遍，或者用完次数以后保留提示的周。
 * 不是培训期的周返回 null。
 */
export function trainingWeekNow(db: DatabaseSync, templates: TemplatesSnapshot, profileId: string, now = new Date()): { segment: number; week: number; attempt: number; afterMax: boolean } | null {
  const state = loadProfileState(db, profileId, { now });
  const ss = (state.bundle.profile as Obj).segments as Obj[] | undefined;
  if (!Array.isArray(ss) || !ss.length) return null;
  const idx = ss.length - 1;
  const w = trainingWeekOf(buildAssessContext(state.bundle, templates, { now }), idx);
  if (!w.training && !w.afterMax) return null;
  return { segment: ss[idx].n, week: ss[idx].week, attempt: w.attempt, afterMax: w.afterMax };
}

/** 排课页每天的预览（阶段 9，设计稿"排课：一天拆成几部分"）：按现在这一周、默认轮换、整量估算多长，要不要拆、拆成几部分各有哪些动作。 */
export function schedulePreview(db: DatabaseSync, templates: TemplatesSnapshot, profileId: string, now = new Date(), choice?: { day: string; half?: boolean; picks?: Record<string, string> }, includeFigures = false): Record<string, DayPreview> {
  const out: Record<string, DayPreview> = {};
  if (!templates.plans || !templates.rules) return out;
  const state = loadProfileState(db, profileId, { now });
  const p = state.bundle.profile as Obj;
  const seg = currentSegment(p);
  const plan = templates.plans.products[String(seg?.product ?? p.product ?? "")];
  if (!seg || !plan) return out;
  const spec = trainingReadiness(templates, seg.product);
  if (p.age === "a13" && spec?.age !== "a13") return out;
  const ctx = buildAssessContext(state.bundle, templates, { now });
  if (!doctorNeed(ctx).ok || courseTimeIssues(ctx).some(i => i.level === "error")) return out;
  // 动作编号换成中文名（和交给手机的信封同一种说法）
  const ids = templates.manifest.exercises.map((e) => e.id).sort((a, b) => b.length - a.length);
  const named = (x: string) => ids.reduce((acc, id) => (acc.includes(id) ? acc.split(id).join(templates.manifest.exercises.find((e) => e.id === id)!.short || templates.manifest.exercises.find((e) => e.id === id)!.name) : acc), x);
  const minutesOf = (c: Course) => Math.ceil(estimateCourseSeconds(c) / 60);
  const movesOf = (c: Course) => c.blocks.flatMap((b) => b.items.map((it) => it.name));
  for (const day of choice ? [choice.day] : planDays(plan, planType(seg), seg.week)) {
    try {
      const r = exportCourse({ plans: templates.plans, rules: templates.rules, manifest: templates.manifest, profile: p, week: seg.week, day, half: choice?.half, picks: choice?.picks, ...dayContext(ctx, seg.week, day) });
      if (!r.course) continue;
      const parts = r.parts ?? null;
      const sequence = (map: import("@yangxia/course-core").ReadinessSpec["warmups"]) => {
        const guide = map?.[day] ?? map?.all;
        if (!guide) return ["本日无完整分步依据，请按成品原文核对"];
        const steps = guide.steps.map(s => map === spec?.warmups && s.name === "猫牛式" && s.text.includes("换站姿版")
          ? s.name + " · " + s.text : s.name);
        return [guide.source, ...steps, ...guide.notes];
      };
      const schedule = spec?.schedule;
      const half = !!choice?.half;
      const balanceMinutes = half ? 0 : schedule?.balanceMinutes ?? 0;
      const skipCardioWarmup = half && !!schedule?.manualBefore[day] && spec?.age !== "a13";
      const warmup = skipCardioWarmup
        ? ["本次半量跳过有氧。没有独立的整套热身依据，请按成品原文核对，不沿用有氧热身。"]
        : sequence(spec?.warmups);
      // 半量的跳跃、平衡和有氧只认实际训练单，不能再接入整量版手动提示。
      if (schedule?.manualBefore[day] && !half) warmup.push(schedule.manualBefore[day]);
      if (half && spec?.age === "a13" && schedule?.manualBefore[day])
        warmup.push("请按本次训练单的实际跳跃或替换安排核对，拆课只在第一部分执行。");
      const stretch = skipCardioWarmup
        ? ["本次半量跳过有氧，请按实际动作核对成品的整理原文。"]
        : sequence(spec?.stretches);
      if (!half && schedule?.manualAfter[day]) stretch.unshift(schedule.manualAfter[day]);
      const before = isLessonProduct(seg.product) && r.follow.find(f => f.cardio && f.at === 0);
      out[day] = {
        ...(before ? { beforeCardio: named(before.name) } : {}),
        // 每部分各有热身和整理，长者平衡只在最后一部分预留一次。
        budgetMinutes: (parts ?? [r.course]).reduce((total, c) => total + minutesOf(c)
          + (skipCardioWarmup ? 0 : schedule?.warmupMinutes ?? 0) + (skipCardioWarmup ? 0 : schedule?.cooldownMinutes ?? 0), balanceMinutes),
        balanceMinutes, warmup, stretch,
        variants: availableCourseVariants(state.bundle, templates, { week: seg.week, day, half: choice?.half, picks: choice?.picks, now })
          .map(id => {
            const label = spec?.variants.find(v => v.id === id)?.label ?? id;
            return isLessonProduct(seg.product) && id === "grip" && label === "D 日握力累了换超人式"
              ? "全身循环握力累了换超人式" : label;
          }),
        minutes: minutesOf(r.course),
        training: r.course.coaching?.training === true,
        moves: movesOf(r.course),
        parts: parts ? parts.map((c, k) => ({ n: k + 1, minutes: minutesOf(c), moves: movesOf(c), follow: positionedFollow(r.follow, parts, k).map(f => named(f.name + " · " + f.reason)) })) : null,
        follow: parts ? [] : positionedFollow(r.follow, [r.course], 0).map(f => named(f.name + " · " + f.reason)),
      };
      if (includeFigures && spec) {
        const figures = verifiedDayFigures(templates.templateHash, plan, spec, r.course, parts, r.follow, out[day]);
        if (figures) out[day].figures = figures;
      }
    } catch {
      // 预览算不出来不挡发布：发布时照样走全套门禁
    }
  }
  return out;
}

/** 构造交付信封对象（从 courses 表读出还原）。 */
export function courseRowToEnvelope(row: CourseDbRow): {
  batchId: string;
  variant: string;
  id: string;
  courseId: string;
  segment: number;
  week: number;
  day: string;
  half: boolean;
  /** 一天拆成几部分时第几部分、一共几部分（不拆的 1 / 1）。 */
  part: number;
  parts: number;
  status: CourseDbRow["status"];
  invalidatedReason: string | null;
  snapshotHash: string;
  createdAt: string;
  updatedAt: string;
  envelope: CourseDeliveryEnvelope;
} {
  return {
    id: row.id,
    courseId: row.course_id,
    batchId: row.batch_id,
    variant: row.variant,
    segment: row.segment,
    week: row.week,
    day: row.day,
    half: row.half === 1,
    part: row.part ?? 1,
    parts: row.parts ?? 1,
    status: row.status,
    invalidatedReason: row.invalidated_reason,
    snapshotHash: row.snapshot_hash,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    envelope: {
      schema: "yangxia.delivery/1",
      course: JSON.parse(row.course_json),
      follow: JSON.parse(row.follow_json),
      notes: JSON.parse(row.notes_json),
      checks: JSON.parse(row.checks_json ?? "[]"),
      declaration: DECLARATION,
      templateVersion: row.template_version,
      templateHash: row.template_hash,
      motionHashes: JSON.parse(row.motion_hashes_json),
    },
  };
}
