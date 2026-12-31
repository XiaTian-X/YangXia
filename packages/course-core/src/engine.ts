// 存储无关的核心业务编排引擎（供命令行 cli.ts 与自托管服务端 apps/server 共用，保证规则 100% 同源）：
// - ProfileBundle：纯内存档案集合（无文件系统依赖）
// - auditProfileBundle：完整档案、复盘、进度、评估、目标、加项、课程与文档红线/声明核对
// - exportProfileCourse：门禁校验 + 导出 + 组装 CourseDeliveryEnvelope（含 follow、notes、动图哈希与免责声明）
// - detectInvalidatedCourses：判定因不适、降量、摔倒、医生门禁、换段或模板变更而作废的活跃课程
// - generateProfileSheet / evaluateAssessment / prepareSessionImport：计划单、评估重算与练习记录导入核对
import { isReceipt, type OfflineReceipt } from "./offline.ts";
import { adverseDays, weekDaySummary, dayRecordIssues, daySafetyIssues, profileDayState, readinessFor } from "./day-profile.ts";
import { gymSlotSwap, hasSymptoms, isTeenSafetyReady } from "./day.ts";
import { trainingExportFor, trainingIssues, week1Decision } from "./training.ts";
import {
  ASSESS_FORMAT,
  type AssessContext,
  type AssessFile,
  ageAt,
  assessRules,
  balanceHold,
  pendingChangeReason,
  checkAssessments,
  checkRecord,
  courseTimeIssues,
  cycleEnd,
  doctorNeed,
  endBodyRule,
  firstHeightDate,
  gap,
  productInfo,
  recordConclusion,
  segmentEndFor,
  validateAssessment,
} from "./assess.ts";
import { checkCourse } from "./check.ts";
import { addDays, dateInZone, daysBetween, hhmmInZone, isCalendarDate, resolveTimeZone } from "./date.ts";
import { courseClips, type MotionsData } from "./figure-motion.ts";
import { cutCardio, cycleGoals, goalCardioHint, goalIssues } from "./goals.ts";
import { checkProfileWithTemplates } from "./intake.ts";
import { isLessonDay, isLessonProduct, lessonLabel } from "./lesson-label.ts";
import type { Manifest } from "./manifest.ts";
import { checkNote, coursePartOf, currentSegment, exportCourse, type ExportResult, type PlansData, type RulesData } from "./plan.ts";
import { checkDeclaration, checkNotes, DECLARATION, validateProfile, validateSession } from "./profile.ts";
import { checkProgress, checkProgressLog, directResume, progressOn, reviewDataName, seniorReviewIssues, seniorWeek, REVIEW_FORMAT, type ResumeBoundaries, type SegmentEntry, type SessionFile, validateReview } from "./progress.ts";
import { dayContext, weeklyCardio } from "./day-context.ts";
import { currentAddOns, addOnIssues, STEP_CONDITION, STEP_HINT } from "./senior.ts";
import { buildSheet, checkSheet, sheetFile } from "./sheet.ts";
import { cardsOfPart, positionedFollow } from "./split.ts";
import type { Course, Issue } from "./types.ts";
import { SOURCE_KEYS, validateCourse } from "./validate.ts";
import { entryRecordProblem, legacyEntryBlock, screeningValidityDays } from "./entry-gate.ts";

type Obj = Record<string, any>;

export const DELIVERY_FORMAT = "yangxia.delivery/1";
export const SYMPTOM_NAMES: Record<string, string> = { pain: "疼痛", dizzy: "头晕", chest: "胸闷" };
const SESSION_TOP = ["schema", "course", "startedAt", "endedAt", "items", "feeling", "symptoms", "edited", "note"] as const;
const SESSION_ITEM = ["exercise", "setsPlanned", "setsDone", "skipped", "feel", "spare", "reverted"] as const;

export interface TemplateBundle {
  manifest: Manifest;
  readProduct: (name: string) => string | null;
  plans: PlansData | null;
  rules: RulesData | null;
  motions?: MotionsData | null;
  templateHash?: string;
  motionHashes?: Record<string, string>;
}

export interface ProfileCourseItem {
  /** 服务端保存的实际交付内容。离线课程文件没有这些字段。 */
  checks?: PreSessionCheck[];
  notes?: string[];
  follow?: ExportResult["follow"];
  name: string;
  raw: Obj;
  archived?: boolean;
  archivedSegment?: number;
  /** 服务端可选：该课程导出/发布日期（YYYY-MM-DD，档案时区），供过重旧课作废判定。 */
  createdDate?: string;
  /** 已核对与发布时相同的进度日志前缀，避免同日按降量重发后再次作废。 */
  publishedProgressCount?: number;
  /** 服务端可选：该课程发布精确时间戳（ISO 8601），用于区分同日“先不适后重发的新课”与“发布前的迟到不适”。 */
  createdAt?: string;
}

export interface ProfileDocItem {
  title?: string;
  name: string;
  text: string;
  kind: "plan" | "menu" | "review" | "monthly_summary" | "other";
  archived?: boolean;
  archivedSegment?: number;
  /** 仅存储层可标记的只读原件，不按现行计划使用。 */
  legacyReadonly?: boolean;
}

export interface ProfileBundle extends ResumeBoundaries {
  pausedWithinWeek?: string[];
  calendar?: {paused:boolean; entries:import("./calendar.ts").TimedEntry[]};
  dayEvents?: import('./day.ts').DayEvent[];
  /** 有器械替代历史时，服务端核实的发布时进度日志长度，含已作废课程。用于重放加量依据。 */
  publishedProgress?: ReadonlyMap<string, number>;
  completedRecoveryIds?: string[];
  clearedMedicalIds?: string[];
  dayConflict?: boolean;
  profile: Obj;
  timeZone?: string;
  sessions: SessionFile[];
  reviewData: Record<string, Obj>;
  /** 可选兜底：未在 docs 中提供的复盘 .md 文件名列表（通常自动从 docs 中 kind==="review" 派生）。 */
  reviews?: string[];
  courses: ProfileCourseItem[];
  assessments: AssessFile[];
  docs: ProfileDocItem[];
  /** CLI 目录层面的额外校验结果（如未知文件、未归类文件等）。 */
  extraIssues?: Issue[];
}

/**
 * 手机"今天"页的练前确认（每次开练之前问）：
 * - fall：65 岁以上每次问上次练完以后有没有摔倒、差点摔倒、头晕；答"有"就不开练，照 stop 的话做；
 * - condition：训练单写了"每次练之前确认"的条件（规则层 per_session）；当天和档案记的不一样，照 hint 换做法。
 */
export type PreSessionCheck =
  | { kind: "gear"; ask: string; condition: string }
  | { kind: "level"; ask: string; condition: string; hint: string }
  | { kind: "readiness"; ask: string }
  | { kind: "fall"; ask: string; stop: string }
  | {
      kind: "condition";
      condition: string;
      ask: string;
      recorded: boolean | null;
      /** 只看现场回答，不从档案推定。 */
      requiresYes?: true;
      /** 没确认时按哪一边（保守的一边）。档案记的不是这一边、当天答成这一边：这节课是照不保守的版本排的，当天不能照它练。 */
      conservative: boolean;
      hint: string;
      /** 当天答成保守的一边、档案记的是另一边时怎么办。 */
      stop: string;
    };

/** 65 岁以上每次练前问的话和答"有"时的做法（成品第十二章、"不适优先"、周复盘那一问的原意）。 */
export const FALL_CHECK = {
  ask: "上次练完以后，有没有摔倒、差点摔倒、头晕",
  stop: "今天先不跟练：告诉家人，先问医生。照成品第十二章，摔倒过的先暂停平衡练习，医生同意再练，力量动作也先问医生；差点摔倒、头晕的记进周复盘，告诉医生。",
} as const;

export interface CourseDeliveryEnvelope {
  schema: typeof DELIVERY_FORMAT;
  course: Course;
  follow: ExportResult["follow"];
  /** 给人看的提示；checks 里的确认不在这里重复。 */
  notes: string[];
  checks: PreSessionCheck[];
  declaration: string;
  templateVersion: string;
  templateHash: string;
  motionHashes: Record<string, string>;
}

export interface InvalidatedCourse {
  name: string;
  courseId: string;
  reason: string;
}

/** 按 JSON 内容深比（忽略键顺序和缩进）。 */
export function sameJson(a: unknown, b: unknown): boolean {
  const norm = (v: unknown): unknown => Array.isArray(v)
    ? v.map(norm)
    : v && typeof v === "object"
      ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, norm((v as Record<string, unknown>)[k])]))
      : v;
  return JSON.stringify(norm(a)) === JSON.stringify(norm(b));
}

/** 按练习记录契约重写：只保留契约允许的字段与固定顺序，返回丢掉的字段名（不含值）。 */
export function normalizeSession(raw: Obj): { rec: Record<string, unknown>; dropped: string[] } {
  const dropped: string[] = [];
  const pick = (o: Obj, keys: readonly string[], where: string) => {
    for (const k of Object.keys(o)) if (!keys.includes(k)) dropped.push(`${where}${k}`);
    return Object.fromEntries(keys.filter((k) => o[k] !== undefined).map((k) => [k, o[k]]));
  };
  const rec = pick(raw, SESSION_TOP, "");
  const c = raw.course as Obj;
  rec.course = { ...pick(c, ["id", "name", "source", "playbackHash"], "course."), source: pick(c.source, SOURCE_KEYS, "course.source.") };
  rec.items = (raw.items as Obj[]).map((it, i) => pick(it, SESSION_ITEM, `items[${i}].`));
  rec.symptoms = pick(raw.symptoms, ["pain", "dizzy", "chest"], "symptoms.");
  return { rec, dropped };
}

/** 两份练习记录哪些顶层字段不一样（symptoms 排最前）。 */
export function diffSessionFields(a: Record<string, unknown>, b: Record<string, unknown>): string[] {
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])];
  const diff = keys.filter((k) => !sameJson(a[k], b[k]));
  return [...diff.filter((k) => k === "symptoms"), ...diff.filter((k) => k !== "symptoms")];
}

function basenameOf(path: string): string {
  const norm = path.replace(/\\/g, "/");
  const idx = norm.lastIndexOf("/");
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

/** 复盘 .md 的文件名（不带目录）：bundle.reviews 加上 docs 里的复盘。 */
export function reviewNamesOf(bundle: ProfileBundle): string[] {
  const set = new Set<string>(bundle.reviews ?? []);
  for (const d of bundle.docs) {
    if (d.kind === "review") set.add(basenameOf(d.name));
  }
  return [...set];
}

export function buildAssessContext(bundle: ProfileBundle, templates: TemplateBundle, opts?: { now?: Date }): AssessContext {
  const timeZone = resolveTimeZone(bundle.timeZone, bundle.profile);
  // 迟到的不适和最低可行记录立即参与重算。仍核对原复盘，不能静默覆盖使用者的文件。
  const reviewData = { ...bundle.reviewData };
  if (bundle.dayEvents?.length || bundle.sessions.some(s => s.raw?.course?.source?.variant)) {
    for (const [name, old] of Object.entries(reviewData)) {
      if (typeof old?.start !== "string" || !Number.isFinite(Date.parse(old.start))) continue;
      const w = weekDaySummary(bundle, old.start);
      const rv = reviewData[name] = { ...old };
      if (hasSymptoms(w.symptoms)) rv.symptoms = true;
      if (w.minimumTrainings > (rv.minimumTrainings ?? 0)) rv.minimumTrainings = w.minimumTrainings;
      if (bundle.profile.age === "a65") for (const k of ["falls", "nearFalls", "dizzy"] as const) if (w[k] > (rv[k] ?? 0)) rv[k] = w[k];
    }
  }
  return {
    profile: bundle.profile,
    calendar: bundle.calendar && {...bundle.calendar,entries:bundle.calendar.entries.filter(e=>e.templateHash===templates.templateHash)},
    pausedWeekStarts: bundle.pausedWeekStarts,
    resumeWeekStarts: bundle.resumeWeekStarts,
    pausedWithinWeek: bundle.pausedWithinWeek,
    manifest: templates.manifest,
    plans: templates.plans,
    rules: templates.rules,
    sessions: bundle.sessions,
    dayEvents: bundle.dayEvents,
    reviewData,
    assessments: bundle.assessments,
    now: opts?.now,
    timeZone,
  };
}

function ownA65Ages(bundle: ProfileBundle, templates: TemplateBundle, today: string): string[] {
  const ar0 = assessRules(templates.rules);
  return ar0 && ageAt(bundle.profile, today, ar0.assess).age === "a65" ? ["a65"] : [];
}

/** 评估记录、复盘数据、练习记录本身的格式与红线校验（导出和计划单门禁也会先过这一关）。 */
export function collectRecordIssues(bundle: ProfileBundle, templates: TemplateBundle, opts?: { now?: Date }): Issue[] {
  const out: Issue[] = [];
  const tz = resolveTimeZone(bundle.timeZone, bundle.profile);
  const today = dateInZone(opts?.now ?? new Date(), tz);
  const own = ownA65Ages(bundle, templates, today);
  const tag = (name: string, xs: Issue[]) => xs.map((i) => ({ ...i, path: `${name}${i.path ? " " + i.path : ""}` }));
  for (const s of bundle.sessions) {
    out.push(...tag(s.name, validateSession(s.raw)));
  }
  for (const a of bundle.assessments) {
    out.push(...tag(a.name, validateAssessment(a.raw)));
    if (typeof a.raw?.note === "string") {
      out.push(...checkNotes(templates.manifest.redlines, [...new Set([bundle.profile.age, ...own])], a.name, a.raw.note));
    }
  }
  for (const [k, raw] of Object.entries(bundle.reviewData)) {
    const path = k.includes("/") ? k : `复盘/${k}`;
    out.push(...tag(path, validateReview(raw)));
  }
  return out;
}

/** 归档段号合法性校验（历史/第N段/ 仅允许 1 <= N < 当前段号，防止把当前段挪进历史躲检查）。 */
export function collectArchiveIssues(bundle: ProfileBundle): Issue[] {
  const out: Issue[] = [];
  const segN = currentSegment(bundle.profile)?.n ?? 1;
  const check = (name: string, archived?: boolean, archivedSegment?: number) => {
    if (!archived) return;
    let n = archivedSegment;
    if (n === undefined) {
      const m = /^历史[\\/]第(\d+)段[\\/]/.exec(name);
      if (m) n = Number(m[1]);
    }
    if (n === undefined || !Number.isInteger(n) || n < 1 || n >= segN) {
      out.push({ level: "error", path: name, message: `历史/ 下只放以前几段的文件（历史/第N段/，N 从 1 起、小于现在的第 ${segN} 段）` });
    }
  };
  for (const s of bundle.sessions) check(s.name, s.archived, s.archivedSegment);
  for (const c of bundle.courses) check(c.name, c.archived, c.archivedSegment);
  for (const a of bundle.assessments) check(a.name, a.archived, a.archivedSegment);
  for (const d of bundle.docs) check(d.name, d.archived, d.archivedSegment);
  return out;
}

// 升级前的复盘可能只写了“有不适”，未把练习里的头晕计入次数。
// 取旧课和查看段末结论都可能早于下一次全档核对，先检查同一份证据。
function pendingSeniorReview(bundle: ProfileBundle, templates: TemplateBundle): Issue | undefined {
  if (!Array.isArray(bundle.profile.segments)) return;
  for (const week of bundle.profile.segments) {
    if (!week?.start || !seniorWeek(bundle.profile, week, templates.manifest)) continue;
    const saved = bundle.reviewData[reviewDataName(week)];
    if (!saved) continue;
    const issue = seniorReviewIssues(week, saved, weekDaySummary(bundle, week.start))[0];
    if (issue) return issue;
  }
}

/** 周次推进、个人进度、评估、目标、65+ 加项综合核对。 */
export function collectProgressIssues(bundle: ProfileBundle, templates: TemplateBundle, opts?: { now?: Date }): Issue[] {
  const now = opts?.now ?? new Date();
  const tz = resolveTimeZone(bundle.timeZone, bundle.profile);
  const reviews = reviewNamesOf(bundle);
  const ctx = buildAssessContext(bundle, templates, { now });
  const out = checkProgress(bundle.profile, bundle.sessions, reviews, now, bundle.reviewData, tz, bundle.dayEvents,
    bundle.assessments, templates.manifest, bundle.pausedWeekStarts, i => week1Decision(ctx, i), bundle.resumeWeekStarts);
  if (templates.plans && templates.rules) {
    out.push(...checkProgressLog(bundle.profile, templates.plans, templates.rules, bundle.sessions, bundle.reviewData, now, bundle.assessments, tz, bundle.dayEvents, bundle.publishedProgress, bundle)
      .map((i) => ({ ...i, path: `档案.json ${i.path}` })));
  } else {
    out.push({ level: "warning", path: "档案.json", message: "模板还没有训练单（dist/data/）：个人进度没核对，先更新模板" });
  }
  out.push(...checkAssessments(ctx));
  out.push(...goalIssues(ctx));
  out.push(...addOnIssues(ctx));
  out.push(...trainingIssues(ctx));
  return out;
}

/** 档案文档（计划、菜单、复盘、月度总结 .md）的红线、声明与计划单逐字核对。 */
export function collectDocumentIssues(bundle: ProfileBundle, templates: TemplateBundle, opts?: { now?: Date }): Issue[] {
  const out: Issue[] = [];
  const now = opts?.now ?? new Date();
  const tz = resolveTimeZone(bundle.timeZone, bundle.profile);
  const today = dateInZone(now, tz);
  const own = ownA65Ages(bundle, templates, today);
  const ctx = buildAssessContext(bundle, templates, { now });
  for (const d of bundle.docs) {
    const isMenu = d.kind === "menu";
    const members = Array.isArray(bundle.profile.household) ? bundle.profile.household : [];
    const currentAge = own[0] ?? bundle.profile.age;
    if (isMenu && !d.archived && !d.legacyReadonly && (bundle.profile.householdNeedsReview || !members.includes(currentAge))) {
      out.push({ level: "error", path: d.name, message: "排菜单前要在档案里记下家庭成员的年龄段（household），核对人数，含本人，同龄每人记一次" });
    }
    const ages = [...new Set(isMenu ? ["fam", bundle.profile.age, ...own, ...members] : [bundle.profile.age, ...own])];
    const title = d.title ?? d.name.split(/[\\/]/).pop()!.replace(/\.md$/i, "");
    const issues = [...checkNotes(templates.manifest.redlines, ages, d.name, title),
      ...checkNotes(templates.manifest.redlines, ages, d.name, d.text)];
    if (!d.archived && d.kind !== "other") issues.push(...checkDeclaration(d.name, d.text));
    // 只读原件不能改写或作为当前计划，仍报告需要注意的内容。
    for (const i of issues) out.push(d.legacyReadonly ? { ...i, level: "warning", message: "只读历史，请勿照用。" + i.message } : i);
    if (!d.archived && d.kind === "plan" && !d.legacyReadonly) {
      out.push(...checkSheet(ctx, d.name, d.text));
    }
  }
  return out;
}

/** 档案里已有课程的核对（含按历史日期重放 progressOn，以及降量/不适后过重旧课报 error）。 */
export function collectCourseIssues(bundle: ProfileBundle, templates: TemplateBundle, opts?: { now?: Date }): Issue[] {
  const out: Issue[] = [];
  const now = opts?.now ?? new Date();
  const tz = resolveTimeZone(bundle.timeZone, bundle.profile);
  const seg = currentSegment(bundle.profile);
  const cur = (bundle.profile.segments ?? []).at(-1);
  const ctx0 = buildAssessContext(bundle, templates, { now });
  const addOns = cur && typeof cur.start === "string" ? currentAddOns(ctx0, cur.start) : undefined;
  const checkCtx = (p: Obj) => ({
    manifest: templates.manifest,
    readProduct: templates.readProduct,
    profile: p,
    plans: templates.plans,
    rules: templates.rules,
    addOns,
    trainingFor: (w: number) => trainingExportFor({ ...ctx0, profile: p }, w),
    now,
    timeZone: tz,
  });
  for (const c of bundle.courses) {
    const tag = (xs: Issue[]) => xs.map((i) => ({ ...i, path: `${c.name}${i.path ? " " + i.path : ""}` }));
    const src = c.raw?.source ?? {};
    if (c.archived) {
      out.push(...tag(validateCourse(c.raw).issues));
      continue;
    }
    if (src.plan && seg && (src.segment !== seg.n || src.week !== seg.week || src.type !== seg.type)) {
      out.push(...tag(validateCourse(c.raw).issues));
      out.push({ level: "warning", path: c.name, message: `以前导出的课程（第 ${src.segment} 段第 ${src.week} 周），只核对格式；要再练就重新导出` });
      continue;
    }
    const got = checkCourse(c.raw, checkCtx(bundle.profile));
    if (got.some((i) => i.level === "error") && src.plan && templates.plans && templates.rules) {
      const dates = [...new Set((bundle.profile.progressLog ?? []).map((e: any) => e?.date).filter((d: unknown) => typeof d === "string"))].sort().reverse() as string[];
      const earlier = dates.map((d) => {
        const day = addDays(d, -1);
        return { day, progress: progressOn(bundle.profile, templates.plans!, templates.rules!, day, now, tz) };
      });
      const hit = earlier.find((e) => !checkCourse(c.raw, checkCtx({ ...bundle.profile, progress: e.progress })).some((i) => i.level === "error"));
      const downAfter = hit && (bundle.profile.progressLog ?? []).some((e: any) => e?.date > hit.day && (e.rule === "减量" || e.rule === "退回" || e.rule === "重来" || e.rule === "换版"
        || (e.rule === "找级" && Number(e.to) < Number(progressOn(bundle.profile, templates.plans!, templates.rules!, hit.day, now, tz)?.[e.move]?.[e.field] ?? Infinity))));
      const sickAfter = hit && (adverseDays(bundle.dayEvents, bundle.assessments).some(e => e.date >= hit.day) || bundle.sessions.some((s) => {
        const st = Date.parse(s.raw?.startedAt);
        return !Number.isNaN(st) && dateInZone(new Date(st), tz) >= hit.day
          && !!(s.raw?.symptoms?.pain || s.raw?.symptoms?.dizzy || s.raw?.symptoms?.chest);
      }));
      if (hit && (downAfter || sickAfter)) {
        out.push({ level: "error", path: c.name, message: `这份课程是按 ${hit.day} 的进度导出的，之后${sickAfter ? "有过疼痛、头晕或胸闷" : "进度往下调过"}：旧课程比现在重，连同对应的课程包一起删掉，或者重新导出` });
        continue;
      }
      if (hit) {
        out.push({ level: "warning", path: c.name, message: `档案进度在这份课程导出之后改过（它对得上 ${hit.day} 的进度）：要再练就重新导出` });
        continue;
      }
    }
    out.push(...tag(got));
  }
  return out;
}

/** 完整档案核对（替代 cli.ts profileCheck 的业务核心，零文件系统耦合）。 */
export function auditProfileBundle(bundle: ProfileBundle, templates: TemplateBundle, opts?: { now?: Date }): Issue[] {
  const now = opts?.now ?? new Date();
  const tz = resolveTimeZone(bundle.timeZone, bundle.profile);
  const inProfile = (xs: Issue[]) => xs.map((i) => ({ ...i, path: `档案.json${i.path ? " " + i.path : ""}` }));
  return [
    ...inProfile(validateProfile(bundle.profile, { now, timeZone: tz })),
    ...inProfile(checkProfileWithTemplates(bundle.profile, templates.manifest)),
    ...dayRecordIssues(bundle, dateInZone(now, tz)),
    ...collectArchiveIssues(bundle),
    ...collectRecordIssues(bundle, templates, { now }),
    ...collectDocumentIssues(bundle, templates, { now }),
    ...collectCourseIssues(bundle, templates, { now }),
    ...collectProgressIssues(bundle, templates, { now }),
    ...(bundle.extraIssues ?? []),
  ];
}

/** 导出或生成计划单前的档案门禁错误（仅返回 error 级别）。 */
export function preExportErrors(bundle: ProfileBundle, templates: TemplateBundle, opts?: { now?: Date }): Issue[] {
  const now = opts?.now ?? new Date();
  const tz = resolveTimeZone(bundle.timeZone, bundle.profile);
  return [
    ...validateProfile(bundle.profile, { now, timeZone: tz }).map((i) => ({ ...i, path: `档案.json ${i.path}` })),
    ...checkProfileWithTemplates(bundle.profile, templates.manifest).map((i) => ({ ...i, path: `档案.json ${i.path}` })),
    ...daySafetyIssues(bundle, templates, dateInZone(now, tz)),
    ...collectArchiveIssues(bundle),
    ...collectProgressIssues(bundle, templates, { now }),
    ...collectRecordIssues(bundle, templates, { now }),
  ].filter((i) => i.level === "error");
}

export interface ExportProfileCourseInput {
  /** 离线包的文字项不随课携带个人情况。 */
  offline?: boolean;
  variant?: string;
  week: number;
  day: string;
  picks?: Record<string, string>;
  half?: boolean;
  now?: Date;
}

export interface ExportProfileCourseResult {
  /** 第一部分（不拆的就是这一节课）的信封；拆成几部分的每部分见 envelopes。 */
  envelope: CourseDeliveryEnvelope | null;
  envelopes?: CourseDeliveryEnvelope[];
  course: Course | null;
  /** 这一天的每一部分（不拆的只有一节）。 */
  courses?: Course[];
  follow: ExportResult["follow"];
  notes: string[];
  issues: Issue[];
  preGateFailed: boolean;
}

/** 当前档案能独立发布的附加版本，纯文字和未满足前提的版本都不在内。 */
export function availableCourseVariants(bundle: ProfileBundle, templates: TemplateBundle, input: ExportProfileCourseInput): string[] {
  const product = currentSegment(bundle.profile)?.product;
  if (!product || input.half) return [];
  const spec = readinessFor(templates, product);
  return (spec?.variants ?? []).filter(v => (!v.day || v.day === input.day) && !!exportProfileCourse(bundle, templates, { ...input, variant: v.id }).envelope).map(v => v.id);
}

/** 门禁校验、导出一天课程、组装完整交付信封。 */
export function exportProfileCourse(
  bundle: ProfileBundle,
  templates: TemplateBundle,
  input: ExportProfileCourseInput,
): ExportProfileCourseResult {
  const now = input.now ?? new Date();
  const tz = resolveTimeZone(bundle.timeZone, bundle.profile);
  if (!templates.plans || !templates.rules) {
    return {
      envelope: null, course: null, follow: [], notes: [], preGateFailed: true,
      issues: [{ level: "error", path: "", message: "模板还没有训练单（dist/data/plans.json、rules.json）：先更新模板仓库" }],
    };
  }
  const pre = preExportErrors(bundle, templates, { now });
  if (bundle.calendar?.paused) pre.push({level:"error",path:"calendar",message:"计划已暂停，请先核对恢复条件"});
  if (input.offline && bundle.calendar) pre.push({level:"error",path:"calendar",message:"按日期发布的安排须在支持周课表的手机上核对"});
  const product = currentSegment(bundle.profile)?.product;
  if (product && templates.manifest.products.find(p => p.name === product)?.age === "a13" &&
      !isTeenSafetyReady(readinessFor(templates, product))) {
    pre.push({ level: "error", path: "readiness", message: "青少年练前规则不完整，请更新配套模板，联网刷新后再排课。" });
  }
  if (input.offline && input.variant === "hot") pre.push({ level: "error", path: "variant", message: "天热少一组需要在新版手机上核对，不能导出独立课程" });
  if (input.offline && gymSlotSwap(input.variant)) pre.push({ level: "error", path: "variant", message: "这项替代需在手机逐次核对，不能导出独立课程" });
  const dayState = profileDayState(bundle, templates, dateInZone(now, tz));
  if (dayState.recoveries.length && !input.half) pre.push({ level: "error", path: "当天状态", message: "病后第一次只用半量，先核对恢复条件" });
  if (pre.length) {
    return { envelope: null, course: null, follow: [], notes: [], issues: pre, preGateFailed: true };
  }
  const seg = currentSegment(bundle.profile)!;
  const half = input.half === true;
  const ctx = buildAssessContext(bundle, templates, { now });
  const { sessionsDone, lastRotation, addOns, training, cardioAdvice } = dayContext(ctx, input.week, input.day);
  const r = exportCourse({
    plans: templates.plans,
    rules: templates.rules,
    manifest: templates.manifest,
    profile: bundle.profile,
    week: input.week,
    day: input.day,
    picks: input.picks,
    sessionsDone, lastRotation, cardioAdvice: input.offline ? weeklyCardio(ctx, input.week, true) : cardioAdvice,
    variant: input.variant,
    half,
    addOns,
    training,
  });
  const doc = doctorNeed(ctx);
  if (doc.needed && !doc.ok) {
    r.issues.push({ level: "error", path: "screening", message: `医生同意之前不出课程（${doc.reason}：医生同意的日期 doctorDate 要不早于 ${doc.after}）` });
    return { envelope: null, course: null, follow: [], notes: [], issues: r.issues, preGateFailed: false };
  }
  const today = dateInZone(now, tz);
  const info = productInfo(templates.manifest, seg.product);
  if (!half) r.notes.push(...weeklyNotes(ctx, input.week, addOns));
  if (balanceHold(ctx)) r.notes.push("摔倒过：医生同意之前不练平衡动作（6–9 号），照成品第十二章；力量动作也先问医生");
  const g = info ? gap(ctx, info.code, today) : null;
  if (g && g.days > g.remindDays && !half) {
    if (g.long) r.issues.push({ level: "error", path: "", message: `最后一次训练是 ${g.last}，断了 ${g.days} 天：回来第一次只做一半的量，加 --half 导出半量课` });
    else r.notes.push(`最后一次训练是 ${g.last}，断了 ${g.days} 天：照成品，回来第一次只做一半的量——加 --half 重新导出半量课`);
  }
  if (half && !(g && g.days > g.remindDays)) {
    r.notes.push("没有发现中断：半量课只用在中断、生病回来的第一次（照样算训练次数，不当加量依据）");
  }
  if (r.issues.some((i) => i.level === "error") || !r.course) {
    return { envelope: null, course: null, follow: r.follow, notes: r.notes, issues: r.issues, preGateFailed: false };
  }
  // 拆成几部分的：每部分各一节课、各自核对、各自一个信封（要当天练完，只算一次训练）
  const courses = r.parts ?? [r.course];
  const checkIssues = courses.flatMap((c, i) => checkCourse(c, {
    manifest: templates.manifest,
    readProduct: templates.readProduct,
    profile: bundle.profile,
    plans: templates.plans,
    rules: templates.rules,
    addOns,
    trainingFor: (w: number) => trainingExportFor(ctx, w),
    now,
    timeZone: tz,
  }).map((x) => (courses.length > 1 ? { ...x, path: `第 ${i + 1} 部分 ${x.path}`.trim() } : x)));
  const allIssues = [...r.issues, ...checkIssues];
  if (checkIssues.some((i) => i.level === "error")) {
    return { envelope: null, course: courses[0], follow: r.follow, notes: r.notes, issues: allIssues, preGateFailed: false };
  }
  const hashesOf = (c: Course) => {
    const out: Record<string, string> = {};
    if (templates.motions && templates.motionHashes) {
      for (const id of courseClips(c, templates.motions.clips)) {
        if (templates.motionHashes[id]) out[id] = templates.motionHashes[id];
      }
    }
    return out;
  };
  const a65 = info?.age === "a65" || ownA65Ages(bundle, templates, today).length > 0;
  const instructions = deliveryInstructions(templates, r, courses, a65, addOns);
  const envelopes: CourseDeliveryEnvelope[] = courses.map((c, k) => ({
    schema: DELIVERY_FORMAT,
    course: c,
    ...instructions[k],
    declaration: DECLARATION,
    templateVersion: templates.plans!.version,
    templateHash: templates.templateHash ?? "",
    motionHashes: hashesOf(c),
  }));
  return { envelope: envelopes[0], envelopes, course: courses[0], courses, follow: r.follow, notes: r.notes, issues: allIssues, preGateFailed: false };
}

function weeklyNotes(ctx: AssessContext, week: number, addOns?: string[],
  goal = goalCardioHint(ctx, ctx.profile.segments.length - 1)): string[] {
  const cm = weeklyCardio(ctx, week);
  return [...(addOns?.includes("step") ? [STEP_HINT] : []), ...(cm ? [cm] : []), ...(goal ? [goal] : [])];
}

function deliveryInstructions(templates: TemplateBundle, r: ExportResult, courses: Course[], a65: boolean, addOns?: string[]) {
  const { manifest } = templates;
  // 交给网页、手机的信封：动作编号换成中文名，命令行说法换成界面说法（命令行导出照旧）
  const ids = manifest.exercises.map((e) => e.id).sort((a, b) => b.length - a.length);
  const named = (s: string) => {
    let out = s;
    for (const id of ids) {
      if (!out.includes(id)) continue;
      const ex = manifest.exercises.find((e) => e.id === id)!;
      out = out.split(id).join(ex.short || ex.name);
    }
    return out.replace(/加 --half 重新导出半量课/g, "发布时勾上\"半量课\"");
  };
  const condChecks = r.checks ?? [];
  const checkLines = new Set(condChecks.map(checkNote));
  const checks: PreSessionCheck[] = [
    ...(a65 ? [{ kind: "fall" as const, ...FALL_CHECK }] : []),
    ...(!courses[0].source.half && addOns?.includes("step") ? [{
      kind: "condition" as const, condition: STEP_CONDITION,
      ask: "这次做 10 号上下台阶时，是不是有家人在旁边",
      recorded: null, conservative: false, hint: STEP_HINT, stop: "没有家人在旁边就不做上下台阶。",
    }] : []),
    ...condChecks.map((c) => ({
      kind: "condition" as const,
      condition: c.condition,
      ask: c.ask,
      recorded: c.recorded,
      conservative: c.conservative,
      hint: `和档案记的不一样时，照成品原文换做法（${named(c.move)}那一项）`,
      stop: `今天和档案记的不一样，这节课是照档案排的：先在网页上的「家庭与档案」把「${c.condition}」改成今天的情况、重新发课，再来练`,
    })),
  ];
  const source = courses[0].source;
  const spec = readinessFor(templates, source.product);
  const option = spec?.variants.find(v => v.id === source.variant);
  if (r.support) checks.push({
    kind: "condition", condition: "本次划船支撑", ask: r.support.ask, hint: r.support.hint,
    recorded: null, conservative: false, requiresYes: true, stop: "现场支撑不合适，不能播放这节课。",
  });
  // 同一批次的每一部分重新核对。不得因换了场地或只取后一部分沿用旧回答。
  if (option?.kind === "bar") {
    const bar = spec?.bars?.find(b => b.move === option.move && b.kind === "low");
    for (const ask of bar?.checks ?? []) checks.push({ kind: "gear", condition: "low", ask });
  } else if (option?.kind === "swap") {
    // 专用替代已由训练单逐题核对。不能因缺题退回原有 D 日替换的单问。
    const questions = gymSlotSwap(option.id) ? option.checks! :
      ["这次是原器械被占用，替代器械可安全使用，已核对替代动作的做法和适用条件"];
    for (const ask of questions) checks.push({ kind: "gear", condition: "swap", ask });
  }
  // 拆成几部分的：照成品做的几项照原顺序放进对应的那一部分（和计划单同一个分法），手机上每部分只列自己的
  if (readinessFor(templates, courses[0].source.product)) checks.push({ kind: "readiness", ask: "今天的状态适合这次训练吗" });
  if (r.support) checkLines.add(r.support.ask + "？" + r.support.hint);
  const notes = r.notes.filter(n => !checkLines.has(n)).map(named);
  return courses.map((_, k) => ({
    follow: positionedFollow(r.follow, courses, k).map(f => ({ at: f.at, name: named(f.name), reason: named(f.reason) })),
    notes,
    checks: [...checks, ...cardsOfPart(r.levelCards ?? [], courses, k).map(card => ({
      kind: "level" as const, ask: card.title, condition: card.key, hint: card.text,
    }))],
  }));
}

/**
 * 判定哪些当周活跃课程必须强制作废（对应需求 M3 与 S6）：
 * 1. 档案需要医生同意且未获同意（含新筛查有"是"、摔倒、满一年复筛、跌倒自查高风险等）
 * 2. 65+ 摔倒后处于 balanceHold 状态
 * 3. 课程已落后于当前段/周/段型/成品（换段、推周或换成品）
 * 4. 课程导出之后发生了进度下调（减量/退回/重来/找级降级）或新增了不适记录（疼痛/头晕/胸闷）
 * 5. 按当前档案与模板重跑 checkCourse 报 error（含模板更新导致处方或安全下限变化）
 * 6. 交付的有氧安排、照成品做的项目或练前问项已变，或者长时间中断后只能出半量课
 */
export function detectInvalidatedCourses(
  bundle: ProfileBundle,
  templates: TemplateBundle,
  activeCourses: ProfileCourseItem[],
  opts?: { now?: Date },
): InvalidatedCourse[] {
  const out: InvalidatedCourse[] = [];
  if (!activeCourses.length) return out;
  const now = opts?.now ?? new Date();
  const tz = resolveTimeZone(bundle.timeZone, bundle.profile);
  const ctx = buildAssessContext(bundle, templates, { now });
  const seg = currentSegment(bundle.profile);
  const doc = doctorNeed(ctx);
  const pending = pendingSeniorReview(bundle, templates);
  const holdBal = balanceHold(ctx);
  const deadline = courseTimeIssues(ctx).find(i => i.level === "error");
  const cur = (bundle.profile.segments ?? []).at(-1);
  const addOns = cur && typeof cur.start === "string" ? currentAddOns(ctx, cur.start) : undefined;
  const today = dateInZone(now, tz);
  const info = seg && productInfo(templates.manifest, seg.product);
  const interruption = info ? gap(ctx, info.code, today) : null;
  const a65 = info?.age === "a65" || ownA65Ages(bundle, templates, today).length > 0;
  const checkCtx = {
    manifest: templates.manifest,
    readProduct: templates.readProduct,
    profile: bundle.profile,
    plans: templates.plans,
    rules: templates.rules,
    addOns,
    trainingFor: (w: number) => trainingExportFor(ctx, w),
    now,
    timeZone: tz,
  };

  const dayState = profileDayState(bundle, templates, today);
  const eventProblem = dayState.medicalIds.length || dayState.fallIds.length || dayState.recoveries.some(r => r.kind === "senior");
  let currentNotes: string[] | undefined;
  for (const c of activeCourses) {
    if (c.archived) continue;
    const cid = typeof c.raw?.id === "string" ? c.raw.id : "";
    const src = c.raw?.source ?? {};
    if (doc.needed && !doc.ok) {
      out.push({ name: c.name, courseId: cid, reason: `医生同意之前暂停训练（${doc.reason}）` });
      continue;
    }
    if (pending) {
      out.push({ name: c.name, courseId: cid, reason: pending.path + " · " + pending.message });
      continue;
    }
    if (deadline) {
      out.push({ name: c.name, courseId: cid, reason: deadline.message });
      continue;
    }
    if (eventProblem || (dayState.recoveries.length && !src.half)) {
      out.push({ name: c.name, courseId: cid, reason: eventProblem ? "先问医生并核对本次限制" : "病后第一次只用半量" });
      continue;
    }
    if (interruption?.long && !src.half) {
      out.push({ name: c.name, courseId: cid, reason: "长时间中断后第一次只能练半量，请重新发课" });
      continue;
    }
    if (holdBal) {
      out.push({ name: c.name, courseId: cid, reason: "65 岁以上摔倒后在医生同意前暂停训练与平衡动作" });
      continue;
    }
    if (seg && (src.segment !== seg.n || src.week !== seg.week || src.type !== seg.type || src.product !== seg.product)) {
      out.push({ name: c.name, courseId: cid, reason: `档案已推进至第 ${seg.n} 段第 ${seg.week} 周（${seg.product}），旧课已过期` });
      continue;
    }
    if (c.createdDate && templates.plans && templates.rules) {
      const baseDate = c.createdDate;
      const baseMs = c.createdAt ? Date.parse(c.createdAt) : Number.NaN;
      // 原位加量后替代用量可能不变。补录日期可早于发课日，须按发布时已核实的日志前缀判断是否重发。
      const option = readinessFor(templates, src.product)?.variants.find(v => v.id === src.variant && v.kind === "swap");
      if (option?.from && (bundle.profile.progressLog ?? []).some((e: Obj, i: number) =>
          i >= (c.publishedProgressCount ?? 0) && e.move === option.from &&
          ["加重", "调重量", "加次数", "加一档"].includes(e.rule))) {
        out.push({ name: c.name, courseId: cid, reason: "原动作进度已调整，请重新发布后再选择器械替代" });
        continue;
      }
      const downAfter = (bundle.profile.progressLog ?? []).some((e: any, i: number) =>
        !(e?.date === baseDate && i < (c.publishedProgressCount ?? 0)) && e?.date >= baseDate && (e.rule === "减量" || e.rule === "退回" || e.rule === "重来" || e.rule === "换版"
        || (e.rule === "找级" && Number(e.to) < Number(progressOn(bundle.profile, templates.plans!, templates.rules!, addDays(baseDate, -1), now, tz)?.[e.move]?.[e.field] ?? Infinity))));
      const sickAfter = adverseDays(bundle.dayEvents, bundle.assessments).some(e => e.date > baseDate) || bundle.sessions.some((s) => {
        const st = Date.parse(s.raw?.startedAt);
        if (Number.isNaN(st)) return false;
        const isSick = !!(s.raw?.symptoms?.pain || s.raw?.symptoms?.dizzy || s.raw?.symptoms?.chest);
        if (!isSick) return false;
        // 若提供精确发布时间戳 createdAt，则仅当不适发生在发布之后才判 sickAfter，避免同日不适后管理员重发的轻课被误作废；
        // 迟到不适（发生在发布前但晚于发布回传）由服务端在 submitMobileSessionOp 入库时刻按入库时间即时作废旧课。
        return Number.isFinite(baseMs) ? st > baseMs : dateInZone(new Date(st), tz) >= baseDate;
      });
      if (downAfter || sickAfter) {
        out.push({ name: c.name, courseId: cid, reason: sickAfter ? "导出后出现疼痛、头晕或胸闷，旧课已作废" : "导出后个人进度已下调，旧课比现在重已作废" });
        continue;
      }
    }
    const courseErr = checkCourse(c.raw, {
      ...checkCtx,
      // 沿用发布时选定的轮换动作，按同一套中文展示和拆分规则比较。
      checkDelivery(full, courses, partIndex) {
        if (gymSlotSwap(src.variant) && !Array.isArray(c.checks)) {
          return [{ level: "error", path: "delivery", message: "缺少本次器材核对，请重新发布" }];
        }
        if (!seg || !(c.checks || c.notes || c.follow)) return [];
        const half = courses[0].source.half === true;
        if (!half) currentNotes ??= weeklyNotes(ctx, seg.week, addOns);
        const advice = half ? undefined : weeklyCardio(ctx, seg.week);
        const follow = full.follow.map(f => f.cardio && advice ? { ...f, reason: advice } : f);
        const r = { ...full, follow, notes: [...full.notes, ...(half ? [] : currentNotes ?? [])] };
        const expected = deliveryInstructions(templates, r, courses, a65, addOns)[partIndex];
        // 普通中断提醒会随天数变化，不因此作废。长时间中断的硬限制在上面单独检查。
        const notes = c.notes?.filter(n => !n.startsWith("最后一次训练是 ") && !n.startsWith("没有发现中断："));
        let notesChanged = notes && !sameJson(notes, expected.notes);
        if (notesChanged && !half) {
          // 旧课的续问写的是档案字段。仍须本周确实需要同一项续问，按旧版完整重建并逐字核对。
          const doctor = cutCardio(ctx, ctx.profile.segments.length - 1)?.doctor;
          if (doctor) {
            const prior = weeklyNotes(ctx, seg.week, addOns, `减脂：有氧照保持的量（${doctor}）`);
            const previous = deliveryInstructions(templates, { ...r, notes: [...full.notes, ...prior] }, courses, a65, addOns)[partIndex];
            notesChanged = !sameJson(notes, previous.notes);
          }
        }
        if (notesChanged ||
            (c.follow && !sameJson(c.follow, expected.follow)) || (c.checks && !sameJson(c.checks, expected.checks))) {
          return [{ level: "error", path: "delivery", message: "训练提示、照成品做的项目或练前确认已变化" }];
        }
        return [];
      },
    }).find((i) => i.level === "error");
    if (courseErr) {
      out.push({ name: c.name, courseId: cid, reason: `课程校验未通过（${courseErr.message}），请重新生成` });
    }
  }
  return out;
}

/** 生成当前周个人计划单（门禁 + 医生同意 + buildSheet）。 */
export function generateProfileSheet(
  bundle: ProfileBundle,
  templates: TemplateBundle,
  opts?: { now?: Date },
): { text: string | null; file: string | null; issues: Issue[]; preGateFailed: boolean } {
  const now = opts?.now ?? new Date();
  if (!templates.plans || !templates.rules) {
    return { text: null, file: null, preGateFailed: true, issues: [{ level: "error", path: "", message: "模板还没有训练单（dist/data/）" }] };
  }
  const pre = preExportErrors(bundle, templates, { now });
  const ctx = buildAssessContext(bundle, templates, { now });
  const doc = doctorNeed(ctx);
  if (bundle.calendar?.paused) pre.push({level:"error",path:"calendar",message:"计划已暂停，请先核对恢复条件"});
  if (doc.needed && !doc.ok) {
    pre.push({ level: "error", path: "screening", message: `医生同意之前不出计划（${doc.reason}：医生同意的日期 doctorDate 要不早于 ${doc.after}）` });
  }
  if (pre.length) return { text: null, file: null, issues: pre, preGateFailed: true };
  const r = buildSheet(ctx);
  if (!r.text || r.issues.length) return { text: null, file: null, issues: r.issues, preGateFailed: false };
  const seg = currentSegment(bundle.profile)!;
  const file = sheetFile(seg.n, seg.week);
  // 标题含档案代号。写文件或入库前就按使用者年龄核对整张单，避免到下次查档才发现问题。
  const today = dateInZone(now, resolveTimeZone(bundle.timeZone, bundle.profile));
  const ages = [...new Set([bundle.profile.age, ...ownA65Ages(bundle, templates, today)])];
  const issues = [...checkDeclaration(file, r.text), ...checkNotes(templates.manifest.redlines, ages, file, r.text)];
  if (issues.length) return { text: null, file: null, issues, preGateFailed: false };
  return { text: r.text, file, issues: [], preGateFailed: false };
}

/** 成人初次或换版实测前按目标成品核对已知限制。权限、本人当天操作和原题前提另由入口验证。 */
export function entryTestBlock(bundle: ProfileBundle, templates: TemplateBundle, product: string, now = new Date()): string | null {
  const p = bundle.profile;
  const today = dateInZone(now, resolveTimeZone(bundle.timeZone, p));
  const info = productInfo(templates.manifest, product);
  const ar = assessRules(templates.rules);
  const validity = screeningValidityDays(templates, product);
  const sc = p.screening;
  if (!ar || !info || !["a18", "a40"].includes(info.age) || info.age !== p.age || ageAt(p, today, ar.assess).age !== info.age)
    return "当前年龄不适用这份入门测试，请先核对年龄段和成品";
  if (!isCalendarDate(p.startDate) || p.startDate > today || !isCalendarDate(p.segments?.[0]?.start) || p.segments[0].start > today)
    return "第 1 周尚未开始，请先核对开始日期";
  if (!isCalendarDate(sc?.date) || sc.date > today || validity === null || daysBetween(today, sc.date) > validity ||
    ageAt(p, sc.date, ar.assess).age !== info.age) return "请先按当前年龄段完成有效的安全筛查";
  const target = { ...p, product, venue: info.venue };
  const issue = checkProfileWithTemplates(target, templates.manifest).find(x => x.level === "error" && x.path.startsWith("screening"));
  if (issue) return issue.message;
  const legacy = legacyEntryBlock({ ...target, startDate: today });
  if (legacy) return legacy;
  const context = buildAssessContext(bundle, templates, { now });
  const change = pendingChangeReason(context);
  if (change) return change;
  const doctor = doctorNeed(context);
  if (!doctor.ok || (doctor.needed && (!isCalendarDate(sc.doctorDate) || sc.doctorDate > today))) return "当前仍需核对医生意见，暂不测试";
  const unsafe = daySafetyIssues(bundle, templates, today).find(x => x.level === "error");
  if (unsafe) return unsafe.message;
  const state = profileDayState(bundle, templates, today);
  if (state.blocked || state.decision !== "照常" || state.starts.length || state.recoveries.length)
    return "今天有停练、已开练或恢复限制，请先核对当天状态，暂不测试";
  return null;
}

/** 评估结论重算与核对（服务端与 CLI 共用）。 */
export function evaluateAssessment(
  bundle: ProfileBundle,
  templates: TemplateBundle,
  kind: string,
  file: AssessFile,
  opts?: { product?: string; now?: Date; allowEntryEvidence?: boolean; allowPrereqsOnly?: boolean; handover?: boolean },
): { conclusion: Record<string, unknown> | null; issues: Issue[]; error?: string } {
  if (kind === "段末" || kind === "周期末") {
    const pending = pendingSeniorReview(bundle, templates);
    if (pending) return { conclusion: null, issues: [pending], error: pending.path + " · " + pending.message };
  }
  if (bundle.dayConflict && kind !== "触发") return { conclusion: null, issues: [], error: "先核对同日重复开练" };
  const ar = assessRules(templates.rules);
  if (!ar) return { conclusion: null, issues: [], error: "模板还没有评估规则（rules.json 的 assess）" };
  if (!["入门", "段末", "周期末", "触发", "培训"].includes(kind)) return { conclusion: null, issues: [], error: "种类写 入门 / 段末 / 周期末 / 触发 / 培训" };
  const seg = currentSegment(bundle.profile);
  if (seg && kind === "周期末" && seg.phase !== "稳定" && !(bundle.profile.segments as any[]).some((x) => x.phase === "稳定")) {
    return { conclusion: null, issues: [], error: "周期末评估只在稳定期第 12 周之后做；起始期每段第 4 周之后做的是段末评估" };
  }
  const product = opts?.product ?? file.raw?.product ?? seg?.product ?? bundle.profile.product;
  const info = productInfo(templates.manifest, product);
  if (!info) return { conclusion: null, issues: [], error: `模板里没有成品「${product}」` };
  const today = dateInZone(opts?.now ?? new Date(), resolveTimeZone(bundle.timeZone, bundle.profile));
  if (file.raw.kind !== kind) return { conclusion: null, issues: [], error: "评估种类和记录不一致" };
  if (kind === "培训") {
    const weeks = (bundle.profile.segments ?? []) as SegmentEntry[];
    const index = weeks.findIndex(s => s.start === file.raw.start && s.n === file.raw.segment);
    if (index >= 0 && weeks[index + 1] && directResume(weeks[index], weeks[index + 1].start, bundle))
      return { conclusion: null, issues: [], error: "原周已经接续，不能再补交该遍的掌握评估。请查看原记录并核对当前进度。" };
  }
  const baseCtx = buildAssessContext(bundle, templates, { now: opts?.now });
  const change = pendingChangeReason(baseCtx);
  const pendingFall = bundle.profile.screening?.fallReviewPending;
  if (pendingFall && kind === "触发" && Array.isArray(file.raw.reasons) && file.raw.reasons.includes("身体变化") &&
      file.raw.date >= pendingFall.date && file.raw.fallRisk?.askedOn < (file.raw.eventDate ?? pendingFall.date))
    return { conclusion: null, issues: [], error: "这份跌倒风险自查早于本次变化，请按成品重新核对。" };
  const handoverEnd = opts?.handover && bundle.profile.age === "a13" && info.age === "a13" &&
    (kind === "段末" || kind === "周期末") && !file.raw.body;
  if (change && ((kind !== "触发" && !handoverEnd) || file.raw.tests?.length))
    return { conclusion: null, issues: [], error: change };
  if (file.raw.prereqsOnly !== undefined && !opts?.allowPrereqsOnly)
    return { conclusion: null, issues: [], error: "补开工前提请在换场地或年龄段页面办理" };
  if ((kind === "入门" || kind === "触发") && Array.isArray(file.raw.tests) && file.raw.tests.length && ["a18", "a40"].includes(info.age)) {
    const error = entryTestBlock(bundle, templates, product, opts?.now);
    if (error) return { conclusion: null, issues: [], error };
    if (!file.raw.entryEvidence && file.raw.date !== today)
      return { conclusion: null, issues: [], error: "没有当时的核对依据，不能用今天的表单补录以前的入门测试" };
    if (kind === "触发" && info.age === "a40" && Object.values(file.raw.prereqs ?? {}).includes(false) &&
      !(bundle.profile.screening?.doctorCleared === true && bundle.profile.screening.doctorDate === today))
      return { conclusion: null, issues: [], error: "换版前提未确认，请按换版要求先核对本次意见并在同日评估" };
  }
  if (file.raw.entryEvidence !== undefined && (kind !== "入门" || !opts?.allowEntryEvidence ||
    file.raw.entryEvidence?.activatedOn !== today || bundle.assessments.some(a => a.raw?.kind === "入门")))
    return { conclusion: null, issues: [], error: "入门依据只能由当前已核实的建档流程提供" };
  if (kind === "入门" && ["a18", "a40"].includes(info.age)) {
    if (bundle.profile.startDate > today || bundle.profile.segments?.[0]?.start > today)
      return { conclusion: null, issues: [], error: "第 1 周尚未开始，请先核对开始日期" };
    const error = file.raw.entryEvidence
      ? entryRecordProblem(bundle.profile, templates, file.raw, product, true)
      : legacyEntryBlock(bundle.profile, file.raw);
    if (error) return { conclusion: null, issues: [], error };
  }
  const senior = ageAt(bundle.profile, today, ar.assess).age === "a65";
  if (file.raw.body && (senior || bundle.profile.body !== "记"))
    return { conclusion: null, issues: [], error: "已停止收集身体数字，只保留原来的记录" };
  if (senior && info.age !== "a65" && (kind === "入门" || kind === "段末" || kind === "周期末" || file.raw.tests?.length))
    return { conclusion: null, issues: [], error: "满 65 岁后不要补做旧版测试，请办理跨龄核对" };
  const prior = bundle.assessments.filter(a => a.name !== file.name);
  if ((kind === "段末" || kind === "周期末") && ["a18","a40"].includes(info.age) && isCalendarDate(file.raw.date)) {
    const rule = endBodyRule(bundle.profile, file.raw.date, firstHeightDate(prior));
    if (rule === "stopped") return { conclusion: null, issues: [], error: "评估当日需要记录身体数据，现在已不再记录。不能补填这次评估，请核对已存记录。" };
    if (rule === "beforeHeight") return { conclusion: null, issues: [], error: "评估日早于首次记录身高，不能重复登记或用后来的身高补算。请核对已存记录。" };
  }
  // checkRecord 按对象身份排除这次评估。结论只补在同一份副本上，不改传入的原件。
  const candidate = { name: file.name, raw: { ...file.raw } };
  const ctx: AssessContext = {
    ...baseCtx,
    assessments: [...prior, candidate],
  };
  const asEntry = kind === "入门" || (kind === "触发" && (file.raw.reasons ?? []).some((x: string) => x === "跨段" || x === "换场地"));
  const want = recordConclusion(ctx, candidate, product, asEntry) ?? {};
  candidate.raw.conclusion ??= want;
  const issues = [
    ...validateAssessment(file.raw),
    ...(file.raw.beforeEntryChange === undefined ? [] : [{ level: "error" as const, path: "beforeEntryChange", message: "入门前的记录顺序由服务端核对，不能自行标记" }]),
    ...(file.raw.bodyBeforeStop === undefined ? [] : [{ level: "error" as const, path: "bodyBeforeStop", message: "新评估不能自行标记为停止记录前的测量" }]),
    ...(file.raw.wallSitWithoutHypertension === undefined ? [] : [{ level: "error" as const, path: "wallSitWithoutHypertension", message: "新评估按当前条件核对，不能自行标记为历史测量" }]),
    ...checkRecord(ctx, candidate, product, asEntry),
  ];
  return { conclusion: want, issues };
}

/** 段末 / 周期末摘要查询（供网页端与 Agent 辅助展示，不含写操作）。 */
export function inspectEndSummary(bundle: ProfileBundle, templates: TemplateBundle, kind: "段末" | "周期末", opts?: { now?: Date }) {
  if (pendingSeniorReview(bundle, templates)) return null;
  const ar = assessRules(templates.rules);
  const seg = currentSegment(bundle.profile);
  if (!ar || !seg) return null;
  const ctx = buildAssessContext(bundle, templates, { now: opts?.now });
  if (kind === "段末") {
    const info = productInfo(templates.manifest, seg.product);
    if (!info) return null;
    const n = seg.week === 4 || seg.n === 1 ? seg.n : seg.n - 1;
    return { segment: n, summary: segmentEndFor(ctx, n, ar, info.code) };
  }
  const segs = bundle.profile.segments as any[];
  const stableNs = [...new Set(segs.filter((x) => x.phase === "稳定").map((x) => x.n))] as number[];
  const cycleWeeks = templates.rules?.stable?.cycleWeeks ?? 12;
  const done = stableNs.filter((n) => segs.some((x) => x.n === n && x.week === cycleWeeks));
  const n = done.length ? done[done.length - 1] : stableNs[stableNs.length - 1];
  const end = done.length ? cycleEnd(ctx, n) : null;
  const goals = end && !("error" in end) && end.next.phase === "稳定" ? cycleGoals(ctx, n) : null;
  return { segment: n, summary: end, goals };
}

export interface PrepareSessionImportOptions {
  /** 自托管入口另按发布记录和设备配对校验。 */
  hosted?: true;
  /** 仅用于已经与服务器开练回执和原课核对的提前练习。调用方必须隔离，禁止计入训练。 */
  heldStart?: { date: string; courseId: string };
  receipt?: OfflineReceipt;
  legacyOwner?: string;
  replace?: boolean;
  now?: Date;
  maxFutureMs?: number;
}

export interface PrepareSessionImportResult {
  status: "accepted" | "duplicate" | "rejected" | "clock_skew_future";
  reason?: string;
  serverNow: string;
  hurt: string[];
  oddSymptoms: boolean;
  warnings: Issue[];
  validationIssues: Issue[];
  droppedFields: string[];
  record?: Record<string, unknown>;
  replaceTarget?: string;
  diff?: string[];
  suggestedName?: string;
}

/** 练习记录导入核心校验与去重（CLI 与服务端共用，保证症状/edited 不可抹除、时区准确、时钟漂移明确码）。 */
export function prepareSessionImport(
  bundle: ProfileBundle,
  raw: unknown,
  opts?: PrepareSessionImportOptions,
): PrepareSessionImportResult {
  const now = opts?.now ?? new Date();
  const maxFutureMs = opts?.maxFutureMs ?? 5 * 60_000;
  const tz = resolveTimeZone(bundle.timeZone, bundle.profile);
  const serverNow = now.toISOString();

  const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Obj) : null;
  const sym = obj?.symptoms && typeof obj.symptoms === "object" ? obj.symptoms : null;
  const hurt = sym ? Object.keys(SYMPTOM_NAMES).filter((k) => sym[k] === true) : [];
  const oddSymptoms = !sym || Object.keys(SYMPTOM_NAMES).some((k) => sym[k] !== true && sym[k] !== false);

  const reject = (reason: string, validationIssues: Issue[] = [], status: "rejected" | "clock_skew_future" = "rejected"): PrepareSessionImportResult => ({
    status, reason, serverNow, hurt, oddSymptoms, warnings: [], validationIssues, droppedFields: [],
  });

  if (!obj) return reject("练习记录要是 JSON 对象");
  const v = validateSession(obj);
  if (v.some((i) => i.level === "error")) return reject("格式不对", v);
  const warnings = v.filter((i) => i.level === "warning" && i.path !== "symptoms");

  const src = obj.course.source as Obj;
  if (src.plan !== "yangxia.plans/1" || !Number.isInteger(src.segment)) {
    return reject("练的不是档案里导出的课程（样例课、手写的课），不导入");
  }
  // 拆成几部分的课：id 按第几部分重算（1 到 of 逐个试），从 id 认出部分，不信记录自报的
  if (coursePartOf(obj.course.id, { ...src, product: src.product, segment: src.segment, week: src.week }) === undefined) {
    return reject("课程 id 和出处对不上（记录被改过）");
  }
  const segs = ((bundle.profile.segments ?? []) as Obj[]).filter((x) => x.n === src.segment);
  const segOk = segs.length && segs.some((x) => (x.product ?? bundle.profile.product) === src.product && (x.type ?? "标准") === (src.type ?? "标准"))
    && Math.max(...segs.map((x) => Number(x.week) || 0)) >= src.week;
  if (!segOk) {
    return reject(`档案里没有这一段这一周（第 ${src.segment} 段第 ${src.week} 周，${src.product}）：练的不是这个档案的课`);
  }

  const started = new Date(obj.startedAt);
  const segStart = segs.map((x) => String(x.start ?? "")).filter(Boolean).sort()[0];
  if (started.getTime() > now.getTime() + maxFutureMs) {
    return reject("开始时间在将来（电脑或手机的时间不对？）", [], "clock_skew_future");
  }
  const startedDay = dateInZone(started, tz);
  if (segStart && startedDay < segStart &&
    !(opts?.hosted && opts.heldStart?.date === startedDay && opts.heldStart.courseId === obj.course.id)) {
    return reject(`开始时间 ${startedDay} 早于这一段开始那天 ${segStart}`);
  }

  const { rec, dropped } = normalizeSession(obj);
  const adjusted = (message: string) => {
    rec.edited = true;
    warnings.push({ level: "warning", path: "edited", message: message + "，按已调整保留，不作加量依据" });
  };
  let legacy = false;
  if (opts?.hosted) {
    if (src.offlineId || obj.course.playbackHash) return reject("离线记录请按原档案导入");
  } else if (src.offlineId) {
    if (opts?.legacyOwner !== undefined) return reject("--legacy-owner 仅用于没有离线导出编号的旧记录");
    const r = opts?.receipt;
    if (!isReceipt(r) || r.id !== obj.course.id || !sameJson(r.source, src)) {
      return reject("本档案缺少匹配的离线导出凭据。核对归属，必要时从原档案备份恢复凭据");
    }
    const items = (obj.items as Obj[]).map(({ exercise, setsPlanned }) => ({ exercise, setsPlanned }));
    if (obj.course.playbackHash !== r.playbackHash || !sameJson(items, r.items)) {
      adjusted("开播内容摘要缺失或不符，或动作、计划组数不符");
    }
  } else {
    if (obj.course.playbackHash) return reject("有开播摘要却没有离线导出编号，请使用原始记录");
    legacy = true;
  }
  const known = bundle.sessions.map((x) => {
    let normRec: Record<string, unknown> | null = null;
    try {
      if (!validateSession(x.raw).some((i) => i.level === "error")) normRec = normalizeSession(x.raw).rec;
    } catch {
      normRec = null;
    }
    return { name: x.name, raw: x.raw, rec: normRec };
  });
  const same = known.find((k) => k.raw?.course?.id === obj.course.id && Date.parse(k.raw?.startedAt) === Date.parse(obj.startedAt));
  // 先认相同原件。已认领的旧文件可能只比原文多一个 edited 标记，仍须核实归属。
  const claimed = legacy && !!opts?.legacyOwner && opts.legacyOwner === bundle.profile.code;
  const exact = same?.rec && sameJson(same.rec, rec);
  if (claimed && !exact) adjusted("旧记录由使用者核对归属，不能验证实际开播内容");
  if (same?.rec && (exact || (claimed && sameJson(same.rec, rec)))) {
    return { status: "duplicate", serverNow, hurt, oddSymptoms, warnings, validationIssues: [], droppedFields: dropped, record: rec, replaceTarget: same.name };
  }
  // 能从自报出处重算课号，不能证明该成品和段型真的有这节课。只拦新增和替换，历史原件不重写。
  if (isLessonProduct(src.product) && (!isLessonDay(src.product, src.day, src.type, src.phase) ||
      !lessonLabel(src.product, src.day, src.variant))) {
    return reject("这节课不在原成品和训练段的主课目录中，未导入。请保留原记录，核对档案、课程和版本。" +
      (hurt.length ? "本次不适也未同步。请先停止练习并按《安全须知》处理，安全后补报并核对原周。" : ""));
  }
  if (legacy && !claimed) {
    return reject("旧记录不能自动确认归属。由使用者逐份核对本人和课程后，单份导入时加 --legacy-owner 档案代号，按已调整保留。以后请重新导出课程");
  }
  if (same) {
    if (same.raw?.course?.source?.offlineId !== src.offlineId) return reject("同次练习对应不同的导出编号，不能覆盖");
    const diff = same.rec ? diffSessionFields(same.rec, rec) : ["旧记录格式不对"];
    if (!opts?.replace) {
      return reject(same.rec
        ? `同一次练习（${same.name}）已经有记录，内容不一样：${diff.join("、")}。问过使用者确实要换，加 --replace 原地覆盖`
        : `档案里这次练习的旧记录（${same.name}）格式不对：先改好它，或者问过使用者加 --replace 用这份替换`);
    }
    const oldSym = same.raw?.symptoms ?? {};
    const lost = Object.keys(SYMPTOM_NAMES).filter((k) => !!oldSym[k] && (rec.symptoms as Record<string, boolean>)[k] !== true);
    if (lost.length || (!!same.raw?.edited && rec.edited !== true)) {
      return reject(lost.length
        ? `旧记录里的${lost.map((k) => SYMPTOM_NAMES[k]).join("、")}不能改成没有：使用者说当时点错了，照实写进周复盘，不改记录`
        : "手改过的课（edited，编排器自动记的）不能改成没改过：照实写进周复盘，不改记录");
    }
    return { status: "accepted", serverNow, hurt, oddSymptoms, warnings, validationIssues: [], droppedFields: dropped, record: rec, replaceTarget: same.name, diff };
  }

  const base = `养夏_练习记录_${startedDay}_${hhmmInZone(started, tz)}`;
  const existingNames = new Set(known.map((k) => k.name.replace(/\\/g, "/")));
  let n = 1;
  let suggestedName = `打卡/${base}.json`;
  while (existingNames.has(suggestedName)) suggestedName = `打卡/${base}_${++n}.json`;

  return {
    status: "accepted",
    serverNow,
    hurt,
    oddSymptoms,
    warnings,
    validationIssues: [],
    droppedFields: dropped,
    record: rec,
    suggestedName,
  };
}

export { ASSESS_FORMAT, REVIEW_FORMAT };
