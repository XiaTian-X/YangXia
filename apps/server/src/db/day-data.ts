import type { DatabaseSync } from "node:sqlite";
import { DAY_FORMAT, dateInZone, hasTraining, isCalendarDate, type DayEvent, type ReadinessEvent, type SegmentEntry } from "@yangxia/course-core";
import type { CourseDbRow, SessionDbRow } from "./bundle.ts";

export function readEvents(db: DatabaseSync, profileId: string): DayEvent[] {
  return db.prepare("SELECT event_json FROM day_events WHERE profile_id=? ORDER BY local_day, rowid")
    .all(profileId).map(r => JSON.parse(String(r.event_json)) as DayEvent);
}

export function noteDayConflict(db: DatabaseSync, profileId: string, date: string) {
  db.prepare(`INSERT INTO day_conflicts(profile_id,local_day) VALUES (?,?)
    ON CONFLICT(profile_id,local_day) DO UPDATE SET keep_ids=NULL`).run(profileId, date);
}

export function isStart(e: DayEvent): e is ReadinessEvent & { courseRecordId: string } {
  return e.schema === DAY_FORMAT && !!e.courseRecordId;
}

/** 只识别能证明早于本批次的开练。旧课补传不能套用后来推进或重练的那一周。 */
export function earlyCourseStart(db: DatabaseSync, profile: Record<string, any>, row: CourseDbRow, date: string): string | undefined {
  if (!row.batch_id || row.assignment_id) return;
  // 只读服务端签发时保存的批次，客户端提供的编号不能自行指定起日。
  const stamped = /^w(\d{4}-\d{2}-\d{2})_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.exec(row.batch_id);
  if (stamped && isCalendarDate(stamped[1])) return date < stamped[1] ? stamped[1] : undefined;
  if (!Array.isArray(profile.segments) || row.archived_segment != null && row.archived_segment !== row.segment) return;
  const weeks: SegmentEntry[] = profile.segments;
  const matches = weeks.filter(w => w.n === row.segment && w.week === row.week);
  const first = matches[0];
  if (!first || !isCalendarDate(first.start)) return;
  if (date < first.start) return first.start;
  // 旧批次没有起日。同段同周可能练多遍，只认上一遍明确推进的审计，单存复盘或后来更正均不算。
  // 同一毫秒内无法判定发布在推进前还是推进后时，不把新遍的起日套给旧课。
  for (let i = matches.length - 1; i > 0 && matches[i].start > date; i--) {
    const week = matches[i], prior = matches[i - 1];
    if (!isCalendarDate(week.start) || weeks[weeks.indexOf(week) - 1] !== prior) continue;
    const moved = db.prepare(`SELECT 1 FROM reviews r JOIN audit_logs a ON a.profile_id=r.profile_id
      WHERE r.profile_id=? AND r.segment=? AND r.week=? AND r.start_date=?
        AND (r.archived_segment IS NULL OR r.archived_segment=r.segment)
        AND a.action='review.submit_and_advance' AND a.rule_or_reason=? AND a.created_at>=r.created_at
        AND (a.created_at<? OR a.created_at=? AND a.rowid<(
          SELECT min(p.rowid) FROM audit_logs p WHERE p.profile_id=a.profile_id
            AND p.action='course.publish' AND p.created_at=a.created_at
        )) LIMIT 1`).get(row.profile_id, row.segment, row.week, prior.start,
      `seg${row.segment}-w${row.week}`, row.created_at, row.created_at);
    if (moved) return week.start;
  }
}

export function sessionKey(row: Pick<SessionDbRow, "id" | "start_event_id">) {
  return row.start_event_id ?? "legacy:" + row.id;
}

// 未核对时不把同日冲突练习用于进阶。核对只影响训练统计，不能撤销已知的停止、病后或不适。
// 原始记录留在库里，迟到的另一份记录会重新要求核对。
export function dayData(db: DatabaseSync, profileId: string, rows: SessionDbRow[], zone?: string) {
  const events = readEvents(db, profileId);
  const conflicts = db.prepare("SELECT local_day, keep_ids FROM day_conflicts WHERE profile_id=?").all(profileId);
  const keep = new Map(conflicts.map(c => [String(c.local_day), new Set<string>(JSON.parse(String(c.keep_ids)) ?? [])]));
  const dayConflict = conflicts.some(c => c.keep_ids == null);
  const starts = events.filter(isStart);
  const byId = new Map(starts.map(e => [e.id, e]));
  const retained: SessionDbRow[] = [];
  const complete = new Set<string>();
  for (const row of rows) {
    const start = row.start_event_id ? byId.get(row.start_event_id) : undefined;
    const date = start?.date ?? dateInZone(new Date(row.started_at), zone);
    const symptoms = row.has_symptoms ? JSON.parse(row.session_json).symptoms : null;
    // 练习中的胸部不适也需逐次核对。关联会话行，不把较早的同意套到后来补传的记录上。
    if (symptoms?.chest) events.push({ schema: DAY_FORMAT, id: "session-" + row.id, date, symptoms, decision: "今天不练", medical: true });
    const chosen = keep.get(date);
    if (chosen && !chosen.has(sessionKey(row))) {
      if (symptoms && !symptoms.chest && Object.values(symptoms).some(Boolean)) {
        events.push({ schema: DAY_FORMAT, id: "safety-" + row.id, date, symptoms, decision: "今天不练" });
      }
      continue;
    }
    retained.push(row);
    if (start && row.completed && !row.has_symptoms && !row.edited && !row.stale_course && hasTraining(JSON.parse(row.session_json))) complete.add(start.id);
  }
  // 恢复证明随当前事实重算。补回不适、冲突、替换练习记录或新一轮生病都不能被旧证明盖掉。
  const unsafe = new Set(events.filter(e => Object.values(e.symptoms).some(Boolean) ||
    (e.schema === DAY_FORMAT && ["今天不练", "生病停练", "按非训练日过"].includes(e.decision))).map(e => e.date));
  for (const row of rows) if (row.has_symptoms) unsafe.add(dateInZone(new Date(row.started_at), zone));
  const completedRecoveryIds = new Set<string>();
  for (const first of starts) {
    if (first.part !== 1 || !first.half || !first.recoveredIds?.length || unsafe.has(first.date) || !complete.has(first.id)) continue;
    const done = starts.filter(e => e.date === first.date && e.batchId === first.batchId &&
      e.variant === first.variant && e.half && e.parts === first.parts && complete.has(e.id));
    if (new Set(done.map(e => e.part)).size !== first.parts) continue;
    for (const id of first.recoveredIds) {
      if (events.some(e => e.id === id && e.date < first.date && e.schema === DAY_FORMAT &&
        (e.recovery === "adult" || e.recovery === "teen"))) completedRecoveryIds.add(id);
    }
  }
  // 同日冲突即使已选定保留哪一练，也不允许再借重发或清空统计开第二练。
  const clearedMedicalIds = db.prepare("SELECT event_id FROM day_clearances WHERE profile_id=?").all(profileId)
    .map(r => String(r.event_id));
  return { events, retained, dayConflict, completedRecoveryIds: [...completedRecoveryIds], clearedMedicalIds };
}
