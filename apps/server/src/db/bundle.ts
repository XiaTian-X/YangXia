// 从 SQLite 组装 @yangxia/course-core 的存储无关 ProfileBundle，确保服务端与 CLI 规则 100% 同源。
import type { DatabaseSync } from "node:sqlite";
import {
  addDays, dateInZone, sameJson, sessionLessonTitle,
  resolveTimeZone,
  reviewDataName,
  reviewName,
  type AssessFile,
  type ProfileBundle,
  type ProfileCourseItem,
  type ProfileDocItem,
  type SessionFile,
} from "@yangxia/course-core";
import { sha256Hex } from "../crypto/tokens.ts";
import type { ProfileRowMeta } from "./lock.ts";
import { intents, planState } from "./calendar.ts";
import { dayData } from "./day-data.ts";
import { endHistories } from "./end-history.ts";
import { resumeBoundaries } from "./resume-evidence.ts";

export interface CourseDbRow {
  id: string;
  profile_id: string;
  course_id: string;
  segment: number;
  week: number;
  day: string;
  half: number;
  variant: string;
  batch_id: string;
  assignment_id: string;
  /** 阶段 9（迁移 4）：一天拆成几部分时这是第几部分、一共几部分（不拆的都是 1）。 */
  part: number;
  parts: number;
  status: "active" | "superseded" | "invalidated" | "archived";
  invalidated_reason: string | null;
  archived_segment: number | null;
  legacy_path: string | null;
  course_json: string;
  follow_json: string;
  notes_json: string;
  checks_json: string;
  template_version: string;
  template_hash: string;
  motion_hashes_json: string;
  snapshot_hash: string;
  progress_count: number | null;
  progress_hash: string | null;
  created_at: string;
  updated_at: string;
}

export interface SessionDbRow {
  id: string;
  profile_id: string;
  course_record_id: string | null;
  course_id: string;
  course_snapshot_hash: string | null;
  idempotency_key: string | null;
  started_at: string;
  ended_at: string | null;
  has_symptoms: number;
  edited: number;
  stale_course: number;
  archived_segment: number | null;
  legacy_path: string | null;
  session_json: string;
  start_event_id: string | null;
  completed: number;
  created_at: string;
  updated_at: string;
}

export function sessionFileName(row: SessionDbRow): string {
  return row.legacy_path ?? (row.archived_segment != null
    ? `历史/第${row.archived_segment}段/打卡/${row.id}.json` : `打卡/${row.id}.json`);
}

export interface ReviewDbRow {
  id: string;
  profile_id: string;
  segment: number;
  week: number;
  start_date: string;
  archived_segment: number | null;
  legacy_json_path: string | null;
  legacy_md_path: string | null;
  review_json: string;
  review_md: string;
  readonly_legacy: number;
  created_at: string;
  updated_at: string;
}

export interface AssessmentDbRow {
  prior_body: number;
  prior_wall: number;
  id: string;
  profile_id: string;
  kind: string;
  assess_date: string;
  logical_path: string;
  archived_segment: number | null;
  assessment_json: string;
  created_at: string;
}

export interface DocumentDbRow {
  id: string;
  profile_id: string;
  doc_type: "plan" | "menu" | "monthly_summary";
  title: string;
  segment: number | null;
  week: number | null;
  week_start: string | null;
  archived_segment: number | null;
  legacy_path: string;
  readonly_legacy: number;
  content_md: string;
  template_version: string | null;
  created_at: string;
  updated_at: string;
}

export interface LoadedProfileState {
  meta: ProfileRowMeta;
  bundle: ProfileBundle;
  activeCourseRows: CourseDbRow[];
  activeCourseItems: (ProfileCourseItem & { rowId: string })[];
}

function basenameOf(p: string): string {
  const norm = p.replace(/\\/g, "/");
  const idx = norm.lastIndexOf("/");
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

/** 只在最低可行需要本次实际动作时取原快照。按课次、归属、课程编号和摘要共同核对。 */
export function storedLessonTitle(db: DatabaseSync, profileId: string, id: string, raw: Record<string, any>): string {
  if (!raw.edited && ["minimum-push", "minimum-squat"].includes(raw.course?.source?.variant)) {
    const row = db.prepare(`SELECT c.course_json FROM workout_sessions s
      JOIN courses c ON s.course_record_id=c.id AND s.profile_id=c.profile_id
        AND s.course_id=c.course_id AND s.course_snapshot_hash=c.snapshot_hash
      WHERE s.profile_id=? AND s.id=? AND s.start_event_id IS NOT NULL`).get(profileId, id);
    if (row) return sessionLessonTitle(raw, JSON.parse(String(row.course_json)));
  }
  return sessionLessonTitle(raw);
}

/** 构造可供 engine.ts 全部函数直接消费的 ProfileBundle；支持覆盖内存态草稿以做事务内落库前门禁。 */
export function loadProfileState(
  db: DatabaseSync,
  profileId: string,
  overrides?: {
    now?: Date;
    profile?: Record<string, any>;
    extraSessions?: SessionFile[];
    extraAssessments?: AssessFile[];
    extraReviews?: { startDate: string; week: number; json: Record<string, any>; md: string; legacyJsonPath?: string; legacyMdPath?: string }[];
    extraDocs?: ProfileDocItem[];
  },
): LoadedProfileState {
  const meta = db.prepare("SELECT * FROM profiles WHERE id = ?").get(profileId) as ProfileRowMeta | undefined;
  if (!meta) throw new Error(`找不到档案：${profileId}`);

  const profile = overrides?.profile ?? (JSON.parse(meta.profile_json) as Record<string, any>);
  const timeZone = resolveTimeZone(meta.timezone, profile);
  // 新增或修改进度时只认库中未变的连续前缀。原周结束后不能把新依据回填为原周内的加量。
  let existingProgressCount: number | undefined;
  if (overrides?.profile && Array.isArray(profile.progressLog)) {
    const stored = JSON.parse(meta.profile_json).progressLog;
    const prior = Array.isArray(stored) ? stored : [];
    existingProgressCount = 0;
    while (existingProgressCount < Math.min(prior.length, profile.progressLog.length) &&
        sameJson(prior[existingProgressCount], profile.progressLog[existingProgressCount])) existingProgressCount++;
  }

  const sessionRows = db
    .prepare("SELECT * FROM workout_sessions WHERE profile_id = ? ORDER BY started_at ASC, created_at ASC")
    .all(profileId) as unknown as SessionDbRow[];
  const days = dayData(db, profileId, sessionRows, timeZone);
  const sessions: SessionFile[] = days.retained.map((r) => {
    const raw = JSON.parse(r.session_json) as Record<string, any>;
    const archived = r.archived_segment != null;
    return {
      name: sessionFileName(r),
      raw,
      ...(["minimum-push", "minimum-squat"].includes(raw.course?.source?.variant) ? { displayTitle: storedLessonTitle(db, profileId, r.id, raw) } : {}),
      courseRecordId: r.course_record_id ?? undefined,
      startEventId: r.start_event_id ?? undefined,
      completed: r.completed === 1,
      archived,
      archivedSegment: r.archived_segment ?? undefined,
    };
  });
  if (overrides?.extraSessions) sessions.push(...overrides.extraSessions);

  const reviewRows = db
    .prepare("SELECT * FROM reviews WHERE profile_id = ? ORDER BY start_date ASC, week ASC")
    .all(profileId) as unknown as ReviewDbRow[];
  const reviewData: Record<string, Record<string, any>> = {};
  const docs: ProfileDocItem[] = [];
  for (const r of reviewRows) {
    const archived = r.archived_segment != null;
    const segRef = { start: r.start_date, week: r.week };
    const jsonKey = r.legacy_json_path ? basenameOf(r.legacy_json_path) : reviewDataName(segRef);
    const mdName =
      r.legacy_md_path ??
      (archived
        ? `历史/第${r.archived_segment}段/复盘/${reviewName(segRef)}`
        : `复盘/${reviewName(segRef)}`);
    reviewData[jsonKey] = JSON.parse(r.review_json) as Record<string, any>;
    docs.push({
      name: mdName,
      text: r.review_md,
      legacyReadonly: r.readonly_legacy === 1,
      kind: "review",
      archived,
      archivedSegment: r.archived_segment ?? undefined,
    });
  }
  if (overrides?.extraReviews) {
    for (const r of overrides.extraReviews) {
      const segRef = { start: r.startDate, week: r.week };
      const jsonKey = r.legacyJsonPath ? basenameOf(r.legacyJsonPath) : reviewDataName(segRef);
      const mdName = r.legacyMdPath ?? `复盘/${reviewName(segRef)}`;
      reviewData[jsonKey] = r.json;
      const idx = docs.findIndex((d) => d.kind === "review" && d.name === mdName);
      const item: ProfileDocItem = { name: mdName, text: r.md, kind: "review" };
      if (idx >= 0) docs[idx] = item;
      else docs.push(item);
    }
  }

  const docRows = db
    .prepare("SELECT * FROM documents WHERE profile_id = ? ORDER BY created_at ASC")
    .all(profileId) as unknown as DocumentDbRow[];
  for (const r of docRows) {
    const archived = r.archived_segment != null;
    docs.push({
      name: r.legacy_path,
      title: r.title,
      text: r.content_md,
      kind: r.doc_type,
      archived,
      archivedSegment: r.archived_segment ?? undefined,
      legacyReadonly: r.readonly_legacy === 1,
    });
  }
  if (overrides?.extraDocs) {
    for (const d of overrides.extraDocs) {
      const idx = docs.findIndex((x) => x.name === d.name);
      if (idx >= 0) docs[idx] = d;
      else docs.push(d);
    }
  }

  const assessRows = db
    .prepare("SELECT * FROM assessments WHERE profile_id = ? ORDER BY assess_date ASC, created_at ASC, rowid")
    .all(profileId) as unknown as AssessmentDbRow[];
  const histories = endHistories(db, profileId, assessRows);
  const resumed = resumeBoundaries(db, meta, profile, assessRows, overrides?.now);
  const damaged = [...histories.values()].some(h => h.broken);
  if (damaged || resumed.issue) meta.has_conflict = 1;
  // 只认服务端保存时刻，不能用客户端回填的评估日期延长培训截止日。
  // 未开始的旧档补办后，原来的空暂停仍有效。只在读入时按已确认的首次开始日计算，
  // 原暂停日期、原周起日、补办凭据都保留。已经恢复的历史暂停不挪动。
  const pauseWeeks = `WITH pauses AS (
    SELECT p.profile_id,p.local_day,p.started_at,p.resumed_at,p.resumed_on,
      coalesce(c.new_start,p.week_start) AS week_start
    FROM plan_pauses p LEFT JOIN entry_start_changes c ON c.profile_id=p.profile_id
      AND c.original_start=p.week_start AND p.started_at<=c.confirmed_at
      AND (p.resumed_at IS NULL OR p.resumed_at>=c.confirmed_at)
  )`;
  const inPause=db.prepare(`${pauseWeeks} SELECT 1 FROM pauses WHERE profile_id=? AND week_start=?
    AND started_at<=? AND (resumed_at IS NULL OR resumed_at>=?)`);
  const assessments: AssessFile[] = assessRows.map((r) => ({
    ...(resumed.ids.has(r.id) && { beforeResume: true }),
    ...(r.kind==="培训" && inPause.get(profileId,JSON.parse(r.assessment_json).start??null,r.created_at,r.created_at)
      ? {pausedBeforeResume:true} : {}),
    name: r.logical_path,
    raw: histories.get(r.id)?.record ?? JSON.parse(r.assessment_json) as Record<string, any>,
    archived: r.archived_segment != null,
    archivedSegment: r.archived_segment ?? undefined,
  }));
  if (overrides?.extraAssessments) assessments.push(...overrides.extraAssessments);

  // 发布时已纳入哪些进度。只信与当前日志逐条吻合的前缀，同一批各版本共用一次摘要计算。
  const log = Array.isArray(profile.progressLog) ? profile.progressLog : [];
  const prefixes = new Map<number, string>();
  function verifiedCount(r: Pick<CourseDbRow, "progress_count" | "progress_hash">) {
    const n = r.progress_count;
    if (n == null || n <= 0 || n > log.length) return 0;
    if (!prefixes.has(n)) prefixes.set(n, sha256Hex(JSON.stringify(log.slice(0, n))));
    return prefixes.get(n) === r.progress_hash ? n : 0;
  }
  // 作废不改变先后顺序。回看替代记录时只取必要的发布信息，不把已作废的课重新列为可练。
  let publishedProgress: Map<string, number> | undefined;
  if (log.length && (days.events.some(e => e.schema === "yangxia.day/1" && e.variant?.startsWith("swap-")) ||
      sessions.some(s => String(s.raw.course?.source?.variant).startsWith("swap-")))) {
    // 普通课也要核对。先加重、后发布的普通课不能倒过来证明当时可以加重。
    publishedProgress = new Map();
    const rows = db.prepare("SELECT id, progress_count, progress_hash FROM courses WHERE profile_id=? AND progress_count>0")
      .all(profileId) as unknown as Pick<CourseDbRow, "id" | "progress_count" | "progress_hash">[];
    for (const r of rows) publishedProgress.set(r.id, verifiedCount(r));
  }
  const courseRows = db
    .prepare("SELECT * FROM courses WHERE profile_id = ? AND status IN ('active', 'archived') ORDER BY created_at ASC")
    .all(profileId) as unknown as CourseDbRow[];
  const courses: ProfileCourseItem[] = [];
  const activeCourseRows: CourseDbRow[] = [];
  const activeCourseItems: (ProfileCourseItem & { rowId: string })[] = [];
  for (const r of courseRows) {
    const archived = r.status === "archived" || r.archived_segment != null;
    const halfTag = r.half === 1 ? "-半量" : "";
    const defaultName = archived
      ? `历史/第${r.archived_segment ?? r.segment}段/课程/第${r.segment}段-第${r.week}周-${r.day}日${halfTag}.json`
      : `课程/第${r.segment}段-第${r.week}周-${r.day}日${halfTag}.json`;
    const createdDate = dateInZone(new Date(r.created_at), timeZone);
    const item: ProfileCourseItem = {
      name: r.legacy_path ?? defaultName,
      raw: JSON.parse(r.course_json) as Record<string, any>,
      archived,
      archivedSegment: r.archived_segment ?? undefined,
      createdDate,
      createdAt: r.created_at,
    };
    courses.push(item);
    if (r.status === "active") {
      activeCourseRows.push(r);
      const publishedProgressCount = verifiedCount(r);
      activeCourseItems.push({
        ...item, rowId: r.id, publishedProgressCount,
        checks: JSON.parse(r.checks_json), notes: JSON.parse(r.notes_json), follow: JSON.parse(r.follow_json),
      });
    }
  }

  const plan=planState(db,profileId);
  const week=profile.segments?.at(-1);
  const appointments=plan.managed && week ? intents(db,profileId,"published",week.start,"9999-12-31")
    .filter(r=>r.weekStart===week.start && r.product===week.product) : [];
  const invalidDays=new Set(appointments.filter(r=>r.batchId && !activeCourseRows.some(c=>c.assignment_id===r.id && c.batch_id===r.batchId)).map(r=>r.entry.date));
  const calendar=plan.managed ? {paused:plan.paused,entries:appointments.filter(r=>!invalidDays.has(r.entry.date))
    .map(r=>({...r.entry,templateHash:String(r.templateHash)}))} : undefined;
  // 周末后才暂停也要分开核对间隔期间的事实，只有在原周内暂停才可能保留培训次数。
  const pauses = db.prepare(`${pauseWeeks} SELECT week_start, min(local_day) AS first_pause FROM pauses
    WHERE profile_id=? AND week_start IS NOT NULL AND (resumed_on>=date(week_start,'+7 days') OR resumed_on IS NULL)
    GROUP BY week_start`).all(profileId);
  const pausedWeekStarts = pauses.map(r => String(r.week_start));
  const pausedWithinWeek = pauses.filter(r => String(r.first_pause) <= addDays(String(r.week_start), 6))
    .map(r => String(r.week_start));
  return {
    meta,
    bundle: {
      pausedWeekStarts, pausedWithinWeek, calendar,
      resumeWeekStarts: resumed.starts, existingProgressCount,
      profile,
      timeZone,
      sessions,
      dayEvents: days.events, publishedProgress,
      dayConflict: days.dayConflict,
      completedRecoveryIds: days.completedRecoveryIds,
      clearedMedicalIds: days.clearedMedicalIds,
      reviewData,
      courses,
      assessments,
      ...(damaged || resumed.issue ? { extraIssues: [
        ...(damaged ? [{ level: "error" as const, path: "段末评估", message: "无法核实原件和修订记录。请查看评估历史，暂不能开段或发课。" }] : []),
        ...(resumed.issue ? [resumed.issue] : []),
      ] } : {}),
      docs,
    },
    activeCourseRows,
    activeCourseItems,
  };
}
