// 接续只证明末项和追加时已有原件的先后。没有更改评估正文、实际暂停或放宽其他核对的权力。
import type { DatabaseSync } from "node:sqlite";
import {
  addDays, dateInZone, isCalendarDate, pausedWithoutTraining, resumeEligible, sameJson,
  type Issue, type ProfileBundle, type SegmentEntry,
} from "@yangxia/course-core";
import { sha256Hex } from "../crypto/tokens.ts";
import type { AssessmentDbRow, LoadedProfileState } from "./bundle.ts";
import { originalHash } from "./end-history.ts";
import { AppError, type ProfileRowMeta } from "./lock.ts";
import { RESUME_TRIGGERS } from "./schema.ts";

type Obj = Record<string, any>;
interface Row {
  profile_id: string; profile_version: number; week_start: string; next_start: string;
  operation_id: string; actor_id: string; grant_id: string; template_hash: string; request_hash: string;
  created_at: string; source_json: string; receipt_json: string; digest: string; undone_by: number | null;
}

const issue: Issue = {
  level: "error", code: "RESUME_EVIDENCE", path: "接续记录",
  message: "无法核实原周记录与后续安排的先后。请保留原件和草稿，由管理人核对历史记录。",
};
function reject(): never {
  throw new AppError(409, "RESUME_EVIDENCE", issue.message);
}

function identity(w: SegmentEntry) {
  return { n: w.n, week: w.week, start: w.start, product: w.product, type: w.type ?? "标准",
    phase: w.phase ?? "起始", training: w.training ?? null };
}

const hash = (v: unknown) => sha256Hex(JSON.stringify(v));
function digest(r: Omit<Row, "digest" | "undone_by">, previous?: string | null) {
  return hash([previous ?? null, r.profile_id, r.profile_version, r.week_start, r.next_start, r.operation_id,
    r.actor_id, r.grant_id, r.template_hash, r.request_hash, r.created_at, r.source_json, r.receipt_json]);
}

function originals(rows: AssessmentDbRow[], from: SegmentEntry, until: string, at: string) {
  return rows.flatMap(r => {
    const raw = JSON.parse(r.assessment_json);
    if ((r.kind !== "培训" && raw.kind !== "培训") || raw.start !== from.start) return [];
    if (raw.kind !== r.kind || raw.segment !== from.n || raw.date !== r.assess_date || !isCalendarDate(raw.date) ||
        raw.date > until || !Number.isFinite(Date.parse(r.created_at)) || r.created_at > at ||
        r.archived_segment != null && r.archived_segment !== from.n) reject();
    // 归档会加目录前缀，同日评估的顺序则依赖文件名里的编号，不能只核 JSON。
    const prefix = `历史/第${from.n}段/`;
    if (r.archived_segment != null && !r.logical_path.startsWith(prefix)) reject();
    const path = r.archived_segment != null ? r.logical_path.slice(prefix.length) : r.logical_path;
    return [{ id: r.id, hash: hash([originalHash(r), path]) }];
  });
}

// 更正后仍可核实当时保存的复盘，原始记录就在第一份后续修改的前一版。
function reviewAt(db: DatabaseSync, profileId: string, from: SegmentEntry, version: number) {
  const row = db.prepare(`SELECT id,review_json,review_md FROM reviews
    WHERE profile_id=? AND segment=? AND week=? AND start_date=?`).get(profileId, from.n, from.week, from.start);
  if (!row) reject();
  const saved = db.prepare(`SELECT review_json,review_md FROM review_versions
    WHERE review_id=? AND profile_version>=? ORDER BY profile_version LIMIT 1`).get(row.id, version) ?? row;
  // 保存服务允许只调整键顺序，且这种情况不会另存历史版本。
  const canonical = JSON.stringify(JSON.parse(String(saved.review_json)), (_key, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]])) : value);
  return { id: row.id, hash: hash([canonical, saved.review_md]) };
}

// 核实联办中断记录的原件身份。既有流程允许另行绑定不适记录，不能因此阻断该流程。
function interruption(db: DatabaseSync, id: string, receipt: Obj, at: string, savedId?: string) {
  if (!receipt.assessmentId && !receipt.gapRecorded) return null;
  const target = savedId ?? receipt.assessmentId ?? null;
  const rows = db.prepare(`SELECT id,assess_date,created_at,assessment_json FROM assessments WHERE profile_id=? AND kind='触发'
    AND EXISTS (SELECT 1 FROM json_each(assessment_json,'$.reasons') WHERE value='中断')
    AND json_extract(assessment_json,'$.date')=assess_date AND created_at<=?
    AND CASE WHEN ? IS NOT NULL THEN id=? ELSE created_at=? END`)
    .all(id, at, target, target, at);
  if (rows.length !== 1) reject();
  const row = rows[0];
  const { dayEventIds, bodyBeforeStop, wallSitWithoutHypertension, ...raw } = JSON.parse(String(row.assessment_json));
  if (raw.kind !== "触发" || !Array.isArray(raw.reasons) || !raw.reasons.includes("中断") ||
      receipt.gapRecorded && row.created_at !== at) reject();
  return { id: row.id, date: row.assess_date, hash: hash([row.created_at, raw]) };
}

function assessmentRows(db: DatabaseSync, id: string) {
  return db.prepare(`SELECT * FROM assessments WHERE profile_id=? AND (kind='培训' OR json_extract(assessment_json,'$.kind')='培训')
    ORDER BY assess_date,created_at,rowid`).all(id) as unknown as AssessmentDbRow[];
}

function beforeAppend(db: DatabaseSync, state: LoadedProfileState, now: Date, next?: SegmentEntry) {
  const { meta, bundle } = state;
  const actual = db.prepare("SELECT * FROM profiles WHERE id=?").get(meta.id) as unknown as ProfileRowMeta;
  if (!actual || actual.version !== meta.version || actual.grant_id !== meta.grant_id ||
      actual.resume_head !== meta.resume_head || bundle.extraIssues?.some(i => i.code === issue.code)) reject();
  const weeks: SegmentEntry[] = JSON.parse(actual.profile_json).segments;
  const from = weeks.at(-1)!;
  const today = dateInZone(now, actual.timezone);
  const cross = from?.week === 4 && next?.n === from.n + 1 && next.week === 1;
  if (!resumeEligible(from, cross ? next.start : today) ||
      !sameJson(weeks, bundle.profile.segments) || !sameJson(weeks, JSON.parse(meta.profile_json).segments)) reject();
  const attempt = weeks.filter(w => w.n === from.n && w.week === from.week &&
    (w.start === from.start || w.week !== 1 || !pausedWithoutTraining(bundle, w))).length;
  const rows = assessmentRows(db, meta.id);
  const members = originals(rows, from, today, now.toISOString());
  const files = bundle.assessments.filter(f => f.raw.kind === "培训" && f.raw.start === from.start);
  if (files.length !== members.length) reject();
  for (const member of members) {
    const row = rows.find(r => r.id === member.id)!;
    const file = files.find(f => f.name === row.logical_path);
    if (!file || file.archived || !sameJson(file.raw, JSON.parse(row.assessment_json))) reject();
    if (row.assess_date <= addDays(from.start, 13) || file.pausedBeforeResume && bundle.pausedWeekStarts?.includes(from.start)) continue;
    // 旧库不追认导入、失去服务端保存依据、已有撤回疑点的迟评。只按提交日期或日志一条均不足以证明。
    const created = db.prepare(`SELECT 1 FROM audit_logs WHERE profile_id=? AND action='profile.create'
      AND created_at=? AND NOT EXISTS (SELECT 1 FROM audit_logs WHERE profile_id=? AND action='profile.import_v1')`)
      .get(meta.id, meta.created_at, meta.id);
    const submitted = db.prepare(`SELECT count(*) AS n FROM audit_logs WHERE profile_id=? AND action='assessment.submit'
      AND rule_or_reason='assess:培训' AND created_at=?`).get(meta.id, row.created_at);
    const undone = db.prepare(`SELECT 1 FROM reviews r JOIN review_versions v ON v.review_id=r.id
      WHERE r.profile_id=? AND r.start_date=? AND v.replaced_week_json IS NOT NULL
      UNION ALL SELECT 1 FROM audit_logs WHERE profile_id=? AND action IN ('segment.undo_next','segment.undo_with_review')
      AND (created_at>=? OR rule_or_reason=?)`).get(meta.id, from.start, meta.id, row.created_at, "undo_seg" + (from.n + 1));
    if (!created || undone || submitted?.n !== rows.filter(r => r.created_at === row.created_at).length ||
        file.raw.conclusion?.attempt !== attempt || meta.created_at > row.created_at ||
        row.assess_date > dateInZone(new Date(row.created_at), meta.timezone)) reject();
  }
  return { weeks, from, today, attempt, members, cross };
}

/** 预演只能用尚未追加的原周和数据库原件，日期证明只在该预演副本中生效。 */
export function previewResumeEvidence(db: DatabaseSync, state: LoadedProfileState, now: Date): ProfileBundle {
  const { bundle } = state;
  if (!resumeEligible(bundle.profile.segments?.at(-1), dateInZone(now, state.meta.timezone))) return bundle;
  try {
    const { from } = beforeAppend(db, state, now);
    return {
      ...bundle, resumeWeekStarts: [...new Set([...(bundle.resumeWeekStarts ?? []), from.start])],
      assessments: bundle.assessments.map(f => f.raw.kind === "培训" && f.raw.start === from.start
        ? { ...f, beforeResume: true } : f),
    };
  } catch (err) {
    if (!(err instanceof AppError)) throw err;
    return { ...bundle, extraIssues: [...(bundle.extraIssues ?? []), issue] };
  }
}

/** 仅在同一事务里、真实复盘和触发评估已保存而新周尚未落库时调用。 */
export function recordResumeEvidence(db: DatabaseSync, state: LoadedProfileState, data: {
  profile: Obj; actorId: string; operationId: string; templateHash: string; now: Date;
  version: number; requestHash: string; receipt: object;
}) {
  const { meta } = state;
  if (!db.isTransaction || data.version !== meta.version + 1 || !meta.grant_id || meta.withdraw_requested_at ||
      !data.actorId || !data.operationId || !data.requestHash || !data.templateHash ||
      db.prepare("SELECT 1 FROM resume_evidence WHERE operation_id=?").get(data.operationId)) reject();
  const entries: SegmentEntry[] = data.profile.segments;
  const next = entries.at(-1)!;
  const { weeks, from, today, attempt, members, cross } = beforeAppend(db, state, data.now, next);
  if (entries.length !== weeks.length + 1 || !sameJson(weeks.map(identity), entries.slice(0, -1).map(identity)) ||
      !resumeEligible(from, next.start) || (cross ? next.start < today || next.start > addDays(today, 1) : next.start !== today ||
        next.n !== from.n || next.product !== from.product || ![from.week, from.week + 1].includes(next.week))) reject();
  const at = data.now.toISOString();
  const receipt = data.receipt as Obj;
  const gap = interruption(db, meta.id, receipt, at);
  if ((receipt.start !== undefined && receipt.start !== next.start) ||
      (receipt.week !== undefined && receipt.week !== next.week) ||
      (receipt.version !== undefined && receipt.version !== data.version) ||
      (receipt.attempt !== undefined && (next.week !== 1 ||
        receipt.attempt !== attempt + Number(!pausedWithoutTraining(state.bundle, from)))) ||
      (receipt.gapRecorded && gap?.date !== today)) reject();
  const source = {
    index: weeks.length - 1, lineage: hash(weeks.map(identity)), from: identity(from), next: identity(next),
    attempt, members, review: reviewAt(db, meta.id, from, data.version),
    interruption: gap,
  };
  const row = {
    profile_id: meta.id, profile_version: data.version, week_start: from.start, next_start: next.start,
    operation_id: data.operationId, actor_id: data.actorId, grant_id: meta.grant_id,
    template_hash: data.templateHash, request_hash: data.requestHash, created_at: at,
    source_json: JSON.stringify(source), receipt_json: JSON.stringify(data.receipt),
  };
  const result = digest(row, meta.resume_head);
  db.prepare(`INSERT INTO resume_evidence
    (profile_id,profile_version,week_start,next_start,operation_id,actor_id,grant_id,
     template_hash,request_hash,created_at,source_json,receipt_json,digest)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(row.profile_id, row.profile_version, row.week_start, row.next_start,
      row.operation_id, row.actor_id, row.grant_id, row.template_hash, row.request_hash, row.created_at,
      row.source_json, row.receipt_json, result);
}

function verified(db: DatabaseSync, meta: ProfileRowMeta, rows: AssessmentDbRow[]) {
  const records = db.prepare("SELECT * FROM resume_evidence WHERE profile_id=? ORDER BY profile_version")
    .all(meta.id) as unknown as Row[];
  if ((records.at(-1)?.digest ?? null) !== (meta.resume_head ?? null)) reject();
  const active: { row: Row; index: number; lineage: string; members: { id: string }[] }[] = [];
  if (!records.length) return active;
  const weeks: SegmentEntry[] = JSON.parse(meta.profile_json).segments;
  const training = rows.filter(r => r.kind === "培训" || JSON.parse(r.assessment_json).kind === "培训");
  for (const [i, row] of records.entries()) {
    const s = JSON.parse(row.source_json);
    const from = weeks[s.index], next = weeks[s.index + 1];
    if (row.digest !== digest(row, records[i - 1]?.digest) || row.profile_version > meta.version ||
        !from || row.week_start !== from.start || row.next_start !== s.next.start || !resumeEligible(from, row.next_start) ||
        !sameJson(s.from, identity(from)) || hash(weeks.slice(0, s.index + 1).map(identity)) !== s.lineage ||
        !sameJson(s.members, originals(training, from, row.next_start, row.created_at)) ||
        !sameJson(s.review, reviewAt(db, meta.id, from, row.profile_version)) ||
        !sameJson(s.interruption, interruption(db, meta.id, JSON.parse(row.receipt_json), row.created_at, s.interruption?.id))) reject();
    if (row.undone_by !== null) {
      if (s.next.n !== from.n + 1 || row.undone_by > meta.version) reject();
      continue;
    }
    if (!next || next.start !== row.next_start) reject();
    if (!sameJson(s.next, identity(next))) {
      // 经原撤回核对改为重练时，保留同一新周实例，须能找到那一次真实被替代的安排。
      const change = db.prepare(`SELECT replaced_week_json FROM review_versions
        WHERE review_id=? AND profile_version>=? AND replaced_week_json IS NOT NULL ORDER BY profile_version LIMIT 1`)
        .get(s.review.id, row.profile_version);
      if (!change || s.next.week !== from.week + 1 || next.week !== from.week || next.n !== from.n ||
          !sameJson(s.next, identity(JSON.parse(String(change.replaced_week_json)))) ||
          !sameJson(s.next, { ...identity(next), week: s.next.week })) reject();
    }
    active.push({ row, index: s.index, lineage: s.lineage, members: s.members });
  }
  return active;
}

/** 历史证明只从已提交的档案还原。模拟开周和撤回都不能改变数据库原件的身份。 */
export function resumeBoundaries(db: DatabaseSync, meta: ProfileRowMeta, profile: Obj, rows: AssessmentDbRow[], now?: Date) {
  const starts: string[] = [];
  const ids = new Set<string>();
  try {
    const weeks: SegmentEntry[] = profile.segments;
    const actual: SegmentEntry[] = JSON.parse(meta.profile_json).segments;
    const today = now && dateInZone(now, meta.timezone);
    for (const { row, index, lineage, members } of verified(db, meta, rows)) {
      if (hash(weeks.slice(0, index + 1).map(identity)) !== lineage) continue;
      const from = weeks[index], next = weeks[index + 1], saved = actual[index + 1];
      // 预演撤回尚未开始的新段时，原末周重新成为末项，只分开间隔，不继承后周证明。
      if (!next && index === actual.length - 2 && saved.n === from.n + 1 && today && resumeEligible(from, today)) {
        starts.push(from.start);
        continue;
      }
      if (!next || !sameJson(identity(saved), { ...identity(next), week: saved.week })) continue;
      if (next.week !== saved.week && !(saved.n === from.n && saved.week === from.week + 1 &&
          next.week === from.week && index === actual.length - 2)) continue;
      starts.push(row.week_start);
      for (const member of members) ids.add(member.id);
    }
    const last = weeks?.at(-1);
    // 仅传入了业务时钟才分开当前末项的间隔。绝不能给这个尚未推进的末项签发迟评证明。
    if (today && last && resumeEligible(last, today) &&
        sameJson(actual.map(identity), weeks.map(identity))) starts.push(last.start);
    return { starts, ids };
  } catch {
    return { starts: [], ids: new Set<string>(), issue };
  }
}

export function readResumeReceipt(db: DatabaseSync, meta: ProfileRowMeta, actorId: string, operationId: string) {
  const current = db.prepare("SELECT * FROM profiles WHERE id=?").get(meta.id) as unknown as ProfileRowMeta | undefined;
  if (!current || current.withdraw_requested_at || current.grant_id !== meta.grant_id) return null;
  const match = verified(db, current, assessmentRows(db, meta.id)).find(({ row }) =>
    row.operation_id === operationId && row.actor_id === actorId && row.grant_id === current.grant_id);
  if (!match) return null;
  return { version: match.row.profile_version, requestHash: match.row.request_hash, receipt: JSON.parse(match.row.receipt_json) as Obj };
}

/** 新旧备份走同一校验。表、保护触发器、整条历史和每份原件须一起存在。 */
export function validResumeHistory(db: DatabaseSync) {
  try {
    const triggers = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='trigger'").all().map(r => r.name));
    if (RESUME_TRIGGERS.some(name => !triggers.has(name)) || db.prepare("PRAGMA foreign_key_check(resume_evidence)").get())
      return false;
    const profiles = db.prepare(`SELECT * FROM profiles WHERE resume_head IS NOT NULL
      OR id IN (SELECT profile_id FROM resume_evidence)`).all() as unknown as ProfileRowMeta[];
    for (const meta of profiles) verified(db, meta, assessmentRows(db, meta.id));
    return true;
  } catch {
    return false;
  }
}
