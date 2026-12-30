// 同一当地日可有多个独立时段。重排保留原修订，离线记录只认最初的编号。
import type { DatabaseSync } from "node:sqlite";
import type { LoadedProfileState } from "./bundle.ts";
import { isStart } from "./day-data.ts";
import type { TemplatesSnapshot } from "../templates/manager.ts";
import {
  addDays, assessRules, currentSegment, formalProblem, param, planDays, planType, productInfo,
  readinessFor, type WeekRules, dateInZone, DAY_FORMAT, hasTraining, type ProfileBundle, type ReadinessEvent
} from "@yangxia/course-core";
import type { CalendarEntry } from "../api/contracts.ts";
import { AppError } from "./lock.ts";
import { newId } from "../crypto/tokens.ts";

export type ActivityState = "started" | "skipped";
export type Assignment = CalendarEntry & { id: string; batchId?: string; completed?: boolean; activityState?: ActivityState };

export function pilotProduct(spec?: {age: string; venue: string} | null) {
  return !!spec && ["a18","a40"].includes(spec.age) && ["home","bw"].includes(spec.venue);
}

// 旧版允许首次入门前存意向和发布留空。只忽略能识别的草稿和留空，
// 已发布过的活动即使后来撤回也有 week_start，不能把它当成草稿。
export function hasCalendarHistory(db: DatabaseSync, id: string) {
  return !!db.prepare(`SELECT 1 FROM calendar_entries WHERE profile_id=? AND (
    batch_id IS NOT NULL OR completed_event_id IS NOT NULL OR json_extract(intent,'$.date') IS NOT local_day OR
    NOT (
      (week_start IS NULL AND status IN ('draft','retired') AND coalesce(json_extract(intent,'$.kind'),'') IN ('formal','recovery','empty'))
      OR (week_start IS NOT NULL AND status IN ('published','retired') AND slot='empty' AND json_extract(intent,'$.kind') IS 'empty')
    )
  ) LIMIT 1`).get(id);
}

export function planState(db: DatabaseSync, profileId: string) {
  const pauses = db.prepare("SELECT id,local_day,resumed_at,week_start FROM plan_pauses WHERE profile_id=? ORDER BY rowid")
    .all(profileId);
  const current = pauses.find(p => !p.resumed_at);
  const managed = !!pauses.length || !!db.prepare("SELECT 1 FROM calendar_entries WHERE profile_id=? AND week_start IS NOT NULL LIMIT 1").get(profileId);
  return {
    managed, paused: !!current, ...(current ? { pauseId: String(current.id), pauseDate: String(current.local_day) } : {}),
    resumedPauseIds: pauses.filter(p => p.resumed_at).map(p => String(p.id))
  };
}

export function requireRunning(db: DatabaseSync, profileId: string) {
  if (planState(db, profileId).paused) throw new AppError(409, "PLAN_PAUSED", "训练计划已暂停。请先到排课页核对恢复条件。");
}

export function intents(db: DatabaseSync, id: string, status: "draft" | "published", from: string, through: string) {
  return db.prepare(`SELECT id,intent,batch_id,week_start,template_hash,product FROM calendar_entries
    WHERE profile_id=? AND status=? AND local_day BETWEEN ? AND ? ORDER BY local_day,json_extract(intent,'$.start')`)
    .all(id, status, from, through).map(row => {
      const { activityState, _activityOwner, ...entry } = JSON.parse(String(row.intent)) as CalendarEntry & {activityState?: ActivityState; _activityOwner?: string};
      return {
      entry, id: String(row.id), activityState,
      weekStart: row.week_start, templateHash: row.template_hash, product: row.product,
      batchId: row.batch_id ? String(row.batch_id) : undefined,
      };
    });
}

export function putEntry(db: DatabaseSync, profileId: string, item: CalendarEntry, product: string, hash: string, weekStart?: string) {
  const slot = item.relaxId ?? item.kind;
  const id = newId();
  db.prepare(`INSERT INTO calendar_entries
    (id,profile_id,local_day,slot,revision,intent,week_start,template_hash,product,status)
    SELECT ?,?,?,?,coalesce(max(revision),0)+1,?,?,?,?,? FROM calendar_entries
    WHERE profile_id=? AND local_day=? AND slot=?`).run(id, profileId, item.date, slot, JSON.stringify(item), weekStart ?? null,
    hash, product, weekStart ? "published" : "draft", profileId, item.date, slot);
  return id;
}

/** 无日期课的同一部分可跨日再练。按档案当地日匹配开练与整理，不用上传日，也不折叠其他日期的锁定事实。 */
export function stretchRecordsOn(bundle: ProfileBundle, date: string): string[] {
  const events = (bundle.dayEvents ?? []).filter((e): e is ReadinessEvent => e.schema === DAY_FORMAT && e.date === date);
  const started = new Set(events.filter(isStart).map(e => e.courseRecordId));
  const recorded = new Set<string>();
  for (const e of events) {
    if (e.guide === "stretch" && e.guideCourseRecordId && started.has(e.guideCourseRecordId))
      recorded.add(e.guideCourseRecordId);
  }
  return [...recorded];
}

export function performed(db: DatabaseSync, id: string, bundle: ProfileBundle) {
  const events = (bundle.dayEvents ?? []).filter((e): e is ReadinessEvent => e.schema === DAY_FORMAT);
  const formal = new Map<string, string>();
  for (const s of bundle.sessions) {
    if (hasTraining(s.raw) && Number.isFinite(Date.parse(s.raw.startedAt))) {
      formal.set(dateInZone(new Date(s.raw.startedAt), bundle.timeZone), s.raw.course?.source?.day ?? "");
    }
  }
  // 离线旧事实仍可保存。跨日、跨档或重发后的旧编号不能认领新安排。
  const recoveries = new Set<string>();
  const activityDays = new Set<string>();
  const locked = new Set([...formal.keys(), ...events.filter(e => e.courseRecordId).map(e => e.date)]);
  const completed = db.prepare(`SELECT a.id,a.local_day,a.slot FROM calendar_entries a
    JOIN day_events e ON e.profile_id=a.profile_id AND e.local_day=a.local_day
    AND e.id=a.completed_event_id AND json_extract(e.event_json,'$.recoveryAssignmentId')=a.id
    WHERE a.profile_id=? AND a.week_start IS NOT NULL AND json_extract(a.intent,'$.kind')='recovery'`).all(id);
  for (const row of completed) {
    recoveries.add(String(row.id));
    activityDays.add(String(row.local_day) + "/" + String(row.slot));
    locked.add(String(row.local_day));
  }
  return { formal, recoveries, activityDays, locked };
}

export function calendarTotals(db: DatabaseSync, id: string, bundle: ProfileBundle, start: string) {
  const end = addDays(start, 6);
  const { formal, activityDays, recoveries } = performed(db, id, bundle);
  const scheduled = intents(db, id, "published", start, end);
  const elective = scheduled.filter(r => r.entry.elective === "full-stretch" && r.weekStart === start);
  return {
    managed: planState(db, id).managed, paused: planState(db, id).paused,
    formal: scheduled.filter(r => r.entry.kind === "formal").length,
    recovery: scheduled.filter(r => r.entry.kind === "recovery").length,
    completed: [...formal.keys()].filter(d => d >= start && d <= end).length,
    ...(elective.length ? { electiveCount: elective.length, electiveCompleted: elective.filter(r => recoveries.has(r.id)).length } : {}),
    recoveryCompleted: [...activityDays].filter(key => key.slice(0, 10) >= start && key.slice(0, 10) <= end).length,
  };
}

export function actualAssignments(db: DatabaseSync, id: string, bundle: ProfileBundle, templateHash: string, from: string, through: string) {
  const current = bundle.profile.segments?.at(-1);
  const facts = performed(db, id, bundle);
  const assignments: Assignment[] = [];
  const rows = intents(db, id, "published", from, through);
  const batches = new Set(db.prepare("SELECT DISTINCT batch_id FROM courses WHERE profile_id=? AND status='active'").all(id).map(r => r.batch_id));
  const expired = new Set(rows.filter(r => r.batchId && !batches.has(r.batchId)).map(r => r.entry.date));
  if (current) for (const row of rows) {
    if (row.weekStart !== current.start || row.templateHash !== templateHash || row.product !== current.product || row.entry.kind === "empty") continue;
    if (expired.has(row.entry.date)) continue;
    const completed = row.batchId ? bundle.dayEvents?.some(e => e.schema === DAY_FORMAT && e.batchId === row.batchId && e.part === e.parts &&
      bundle.sessions.some(s => s.completed && s.startEventId === e.id)) : facts.recoveries.has(row.id);
    assignments.push({ ...row.entry, id: row.id, batchId: row.batchId, completed: !!completed,
      ...(!completed && row.activityState ? {activityState: row.activityState} : {}) });
  }
  return assignments;
}
export function options(state: Pick<LoadedProfileState, "bundle">, t: TemplatesSnapshot) {
  const seg = currentSegment(state.bundle.profile);
  const info = seg && productInfo(t.manifest, seg.product);
  const spec = seg && readinessFor(t, seg.product);
  const plan = seg && t.plans?.products[seg.product];
  const rules = assessRules(t.rules);
  if (!seg || !plan || !rules || !spec?.schedule || !info) return null;
  const reduced = planType(seg) === "减量";
  const target = param(rules.assess, reduced ? "减量段每周排的训练" : "每周排的训练", info.code)?.number;
  if (!target) return null;
  const days = planDays(plan, planType(seg), seg.week);
  const policy: WeekRules = { product: seg.product, days, target, schedule: spec.schedule, start: state.bundle.profile.segments.at(-1).start, reduced };
  return { seg, spec, policy };
}

export function knownFormal(db: DatabaseSync, state: LoadedProfileState, t: TemplatesSnapshot, policy: WeekRules, withPlans = true) {
  const { meta, bundle } = state;
  const from = addDays(policy.start, -1), until = addDays(policy.start, 7);
  const result = new Map<string, string>();
  if (withPlans) for (const entry of actualAssignments(db, meta.id, bundle, t.templateHash, from, until)) {
    if (entry.kind === "formal") result.set(entry.date, entry.day!);
  }
  // 已核实的日期只按实际保留的练习扣除次数，原回执继续锁定同日重开。
  const settled = new Set(db.prepare("SELECT local_day FROM day_conflicts WHERE profile_id=? AND local_day BETWEEN ? AND ? AND keep_ids IS NOT NULL")
    .all(meta.id, from, until).map(row => row.local_day));
  for (const event of bundle.dayEvents ?? []) if (isStart(event) && event.date >= from && event.date <= until && !settled.has(event.date)) {
    const row = db.prepare("SELECT day FROM courses WHERE profile_id=? AND id=?").get(meta.id, event.courseRecordId);
    result.set(event.date, String(row?.day ?? ""));
  }
  for (const [date, day] of performed(db, meta.id, bundle).formal) result.set(date, day);
  return result;
}


// 旧端补传不一定有开练回执。以真实记录为先，按日期逐日试排，冲突只撤尚未开始的批次。
export function recheckFormal(db: DatabaseSync, state: LoadedProfileState, t: TemplatesSnapshot) {
  const rejected = new Map<string, string>();
  if (!state.bundle.calendar) return rejected;
  const rules = options(state, t);
  if (!rules) return rejected;
  const { policy } = rules;
  const actual = knownFormal(db, state, t, policy, false);
  const started = new Set(state.bundle.dayEvents?.filter(isStart).map(e => e.batchId));
  for (const item of actualAssignments(db, state.meta.id, state.bundle, t.templateHash, policy.start, addDays(policy.start, 6))) {
    if (!item.batchId || started.has(item.batchId)) continue;
    if (actual.has(item.date)) {
      rejected.set(item.id, "同日已有其他开练或练习，请核对实际记录");
      continue;
    }
    actual.set(item.date, item.day!);
    const reason = formalProblem(policy, actual);
    if (reason) {
      rejected.set(item.id, reason);
      actual.delete(item.date);
    }
  }
  return rejected;
}

export function finishedActivities(entries:Assignment[]) {
  return new Set(entries.filter(a=>a.kind==="recovery" && (a.completed || a.activityState==="skipped")).map(a=>a.relaxId!));
}
