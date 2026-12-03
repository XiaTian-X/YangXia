import type { DatabaseSync } from "node:sqlite";
import { DAY_FORMAT, dateInZone, hasTraining, type DayEvent, type ReadinessEvent } from "@yangxia/course-core";
import type { SessionDbRow } from "./bundle.ts";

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

export function sessionKey(row: SessionDbRow) {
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
