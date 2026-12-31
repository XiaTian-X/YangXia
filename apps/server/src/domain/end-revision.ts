import type { DatabaseSync } from "node:sqlite";
import {
  ageAt, assessRules, buildAssessContext, dateInZone, productInfo, recordConclusion,
  reviewDataName, sameJson, weekGapEvidence, type AssessFile, type ProfileBundle, type SegmentEntry,
} from "@yangxia/course-core";
import type { AuthActor } from "../auth/permissions.ts";
import { sha256Hex } from "../crypto/tokens.ts";
import type { AssessmentDbRow } from "../db/bundle.ts";
import { pilotProduct } from "../db/calendar.ts";
import { appendEndRevision, endHistories, operationMembers, originalHash, otherFields, type Revision } from "../db/end-history.ts";
import type { ProfileRowMeta } from "../db/lock.ts";
import type { TemplatesSnapshot } from "../templates/manager.ts";

type Obj = Record<string, any>;
const hash = (value: unknown) => sha256Hex(JSON.stringify(value));
// JSON 对象键顺序不影响复盘事实。与保存复盘历史时的 sameJson 使用相同等价关系。
const reviewHash = (review: unknown) => sha256Hex(JSON.stringify(review ?? null, (_key, v) =>
  v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v));
type Change = { date: string; from: string; to: string };
export interface EndPreview {
  state: "update" | "hold" | "unchanged";
  changes: Change[];
  message: string;
  operationId: string;
}

export function pilotEnd(bundle: ProfileBundle, t: TemplatesSnapshot) {
  const last: SegmentEntry | undefined = bundle.profile.segments?.at(-1);
  if (!last || last.week !== 4 || last.phase === "稳定" || last.product !== bundle.profile.product) return;
  const info = productInfo(t.manifest, last.product);
  if (info?.phase === "起始" && pilotProduct(info) && info.age === bundle.profile.age &&
      bundle.assessments.some(a => a.raw.kind === "段末" && a.raw.segment === last.n && !a.archived)) return last;
}

function endRows(db: DatabaseSync, profileId: string, n: number) {
  return db.prepare(`SELECT * FROM assessments WHERE profile_id=? AND kind='段末' AND archived_segment IS NULL
    AND json_extract(assessment_json,'$.segment')=? ORDER BY assess_date,logical_path`).all(profileId, n) as unknown as AssessmentDbRow[];
}

// 原七天的复盘按版本保存在 review_versions。另记本次核定时已知的间隔限制，不改复盘回答。
function source(bundle: ProfileBundle, segment: number, now: Date, reviews = bundle.reviewData) {
  const ctx = { ...bundle, now };
  return (bundle.profile.segments as SegmentEntry[]).flatMap((s, i) => s.n !== segment ? [] : [{
    start: s.start, week: s.week, n: s.n, product: s.product, type: s.type ?? "标准",
    digest: reviewHash(reviews[reviewDataName(s)]),
    ...(weekGapEvidence(ctx, i)?.restricted ? { gapRestricted: true } : {}),
  }]);
}

export function witnessEnd(db: DatabaseSync, bundle: ProfileBundle, t: TemplatesSnapshot, id: string,
  version: number, actor: AuthActor, now: Date) {
  const last = pilotEnd(bundle, t);
  if (!last) return;
  const row = db.prepare("SELECT * FROM assessments WHERE id=?").get(id) as unknown as AssessmentDbRow;
  const raw = JSON.parse(row.assessment_json);
  if (raw.segment !== last.n || raw.kind !== "段末") return;
  appendEndRevision(db, row, undefined, { actorId: actor.userId, at: now.toISOString(), version, templateHash: t.templateHash,
    operationId: id, source: source(bundle, last.n, now), conclusion: raw.conclusion });
}

function calculated(bundle: ProfileBundle, t: TemplatesSnapshot, now: Date, file: AssessFile, product: string,
  historical?: ProfileBundle["reviewData"]) {
  const ctx = buildAssessContext(bundle, t, { now });
  // 旧件按当时已保存的复盘重放，不能用刚补传的事实反推当时无效。当前结论仍含所有迟传证据。
  if (historical) ctx.reviewData = historical;
  return recordConclusion(ctx, file, product, false);
}

interface Basis {
  row: AssessmentDbRow;
  prior?: Revision;
  reconstructed?: { source: ReturnType<typeof source>; version: number };
  before: Obj;
  after: Obj;
}

function replay(db: DatabaseSync, row: AssessmentDbRow, chain: Revision[], bundle: ProfileBundle, t: TemplatesSnapshot,
  now: Date, file: AssessFile, last: SegmentEntry, currentVersion:number) {
  const previous = chain.at(-1);
  if (previous && previous.template_hash !== t.templateHash) return "原评估使用的模板和当前版本不同";
  // 019 以前没有保存评估的模板标识。只接纳同一套成品、可对到原审计与发布快照的旧档。
  if (!previous) {
    const published = db.prepare(`SELECT DISTINCT template_hash FROM courses
      WHERE profile_id=? AND segment=? AND created_at<=?`).all(row.profile_id, last.n, row.created_at);
    const audit = db.prepare(`SELECT count(*) AS n FROM audit_logs WHERE profile_id=? AND action='assessment.submit'
      AND rule_or_reason='assess:段末' AND created_at=?`).get(row.profile_id, row.created_at);
    const sameTime = db.prepare("SELECT count(*) AS n FROM assessments WHERE profile_id=? AND kind='段末' AND created_at=?")
      .get(row.profile_id, row.created_at);
    if (!audit?.n || audit.n !== sameTime?.n) return "缺少可逐份核实的原评估保存记录";
    if (!published.length) return "缺少本段当时发布的课程版本";
    if (published.length !== 1 || published[0].template_hash !== t.templateHash) return "无法核实原评估当时使用的模板版本";
  }
  const versions = db.prepare(`SELECT r.start_date,r.week,v.profile_version,v.review_json,v.changed_at
    FROM reviews r JOIN review_versions v ON r.id=v.review_id WHERE r.profile_id=? AND r.segment=?
    ORDER BY v.profile_version DESC`).all(row.profile_id, last.n);
  const records = chain.length ? chain : [undefined];
  for (const entry of records) {
    const old = { ...bundle.reviewData };
    let version = currentVersion;
    for (const v of versions) {
      if (entry ? Number(v.profile_version) < entry.profile_version : String(v.changed_at) < row.created_at) continue;
      old[reviewDataName({ start:String(v.start_date), week:Number(v.week) })] = JSON.parse(String(v.review_json));
      version = Number(v.profile_version);
    }
    // 仅重放已核实的历史版本时排除后来才补到的间隔不适。曾记入的限制仍须有实际记录印证。
    const original: unknown = entry ? JSON.parse(entry.source_json) : [];
    if (!Array.isArray(original)) return "原训练周与保存的历史不符";
    const excluded = new Set(original.filter(w => w?.gapRestricted !== true).map(w => w?.start));
    const historical = excluded.size ? {
      ...bundle,
      resumeWeekStarts: bundle.resumeWeekStarts?.filter(start => !excluded.has(start)),
      pausedWeekStarts: bundle.pausedWeekStarts?.filter(start => !excluded.has(start)),
    } : bundle;
    const snapshot = source(historical, last.n, now, old);
    if (!entry && snapshot.some(w => w.gapRestricted)) return "缺少原评估当时间隔限制的核对依据";
    if (entry && !sameJson(original, snapshot)) {
      const week = snapshot.find((w,i) => !sameJson(original[i],w));
      return week ? `无法核实 ${week.start} 开始的原复盘版本` : "原训练周与保存的历史不符";
    }
    const expected = calculated(historical, t, now, file, last.product, old);
    const prior = entry ? { ...otherFields(file.raw.conclusion), ...JSON.parse(entry.conclusion_json) } : file.raw.conclusion;
    if (!expected?.result || !sameJson(expected, prior)) return "保留的复盘历史无法还原原评估的结论";
    if (!entry) return { source: snapshot, version };
  }
  return true;
}

const unavailable = (detail: string) => detail + "。请查看原评估和复盘历史，暂不能开段。重复提交评估不能解决。";

/** 预览与写入共用。仅对能重放、同一段且同一套规则的评估修订去向。 */
export function planEndCorrection(db: DatabaseSync, meta: ProfileRowMeta, current: ProfileBundle,
  proposed: ProfileBundle, t: TemplatesSnapshot, now: Date, start: string) {
  const last = pilotEnd(current, t);
  if (!last || !current.profile.segments.some((s: SegmentEntry) => s.start === start && s.n === last.n)) return;
  const rows = endRows(db, meta.id, last.n);
  if (!rows.length) return;
  const histories = endHistories(db, meta.id, rows);
  const revisions: Basis[] = [];
  const scope = rows.map(r => [originalHash(r), histories.get(r.id)?.chain.at(-1)?.revision_hash]);
  const mismatchPaths = rows.map(r => r.logical_path + " conclusion");
  const plan = (state: EndPreview["state"], message: string) => ({
    state, message, scope, mismatchPaths, revisions: state === "update" ? revisions : [],
  });
  // 迟传事实已参与当天保护，但可能还未核对到原周。不能趁修改另一周时把它固化成无法重放的版本。
  const effective = buildAssessContext(proposed, t, { now }).reviewData;
  const pending = (proposed.profile.segments as SegmentEntry[]).find(s => s.n === last.n &&
    !sameJson(proposed.reviewData[reviewDataName(s)], effective[reviewDataName(s)]));
  if (pending) return plan("hold", `请先核对 ${pending.start} 开始的复盘。核对前保留原评估，暂不开段。`);
  const rules = assessRules(t.rules);
  const age = rules && ageAt(current.profile, dateInZone(now, meta.timezone), rules.assess).age;
  if (meta.adult_pending || meta.withdraw_requested_at || age !== current.profile.age ||
      proposed.dayConflict || meta.has_conflict && JSON.parse(meta.conflict_json ?? "{}").kind !== "late_session_conflict")
    return plan("hold", "另有记录或资格需要核对。请到「排课」先核对其他待办。");
  for (const row of rows) {
    const history = histories.get(row.id)!;
    const file = current.assessments.find(a => a.name === row.logical_path);
    if (!file?.raw.conclusion?.result || history.broken || file.raw.date !== row.assess_date)
      return plan("hold", unavailable("无法核实原评估与历次修订是否完整"));
    const before = file.raw.conclusion;
    const after = calculated(proposed, t, now, file, last.product);
    if (!after?.result || !sameJson(otherFields(before), otherFields(after)))
      return plan("hold", unavailable("还有其他原始资料需要核对，不能只更新下一段去向"));
    // 既有结论仍与前后两份复盘相符时，不要求旧库补造当时不存在的证明。
    if (!history.chain.length && sameJson(before, after) &&
        sameJson(before, calculated(current, t, now, file, last.product, current.reviewData))) continue;
    const verified = replay(db, row, history.chain, current, t, now, file, last, meta.version);
    if (typeof verified === "string") return plan("hold", unavailable(verified));
    if (!sameJson(before, after)) revisions.push({
      row, prior:history.chain.at(-1), reconstructed: verified === true ? undefined : verified, before, after,
    });
  }
  if (!revisions.length) return plan("unchanged", "段末结论不变，无需重填评估。");
  return plan("update", "保留原测量和原评估，按更正后的复盘更新段末结论。下一段需另行选择。");
}

type Plan = NonNullable<ReturnType<typeof planEndCorrection>>;

export function projectedEnd(bundle: ProfileBundle, plan: Plan): ProfileBundle {
  const assessments = bundle.assessments.map(a => {
    const change = plan.revisions.find(r => r.row.logical_path === a.name);
    return change ? { ...a, raw: { ...a.raw, conclusion: change.after } } : a;
  });
  return { ...bundle, assessments };
}

export function recordEndCorrection(db: DatabaseSync, meta: ProfileRowMeta, actor: AuthActor, t: TemplatesSnapshot,
  now: Date, start: string, proposed: ProfileBundle, plan: Plan, inputBinding: string): EndPreview {
  const { revisions, state, message } = plan;
  const changes = revisions.map(r => ({date:r.row.assess_date, from:r.before.result as string, to:r.after.result as string}));
  const version = meta.version + 1;
  const operationId = hash([meta.id, meta.grant_id, actor.userId, version, start, t.templateHash, inputBinding,
    state, message, plan.scope, revisions.map(r => [r.before, r.after])]);
  const members = revisions.map(r => {
    const base = { actorId:actor.userId, at:now.toISOString(), templateHash:t.templateHash, operationId };
    const prev = r.prior ?? appendEndRevision(db, r.row, undefined, { ...base, ...r.reconstructed!, conclusion:r.before });
    return appendEndRevision(db, r.row, prev, { ...base, version,
      source: source(proposed, JSON.parse(r.row.assessment_json).segment, now), conclusion: r.after });
  });
  db.prepare(`INSERT INTO end_review_receipts(profile_id,profile_version,week_start,operation_id,state,message,actor_id,grant_id,members_json)
    VALUES(?,?,?,?,?,?,?,?,?)`).run(meta.id,version,start,operationId,state,message,actor.userId,meta.grant_id ?? "",operationMembers(members));
  return { state, changes, message, operationId };
}

export function endReceipt(db: DatabaseSync, meta: ProfileRowMeta, start: string, actor?: string, operationId?: string) {
  if (!actor) return;
  const clause = operationId ? "operation_id=?" : "profile_version=?";
  return db.prepare(`SELECT operation_id AS operationId,state,message,profile_version AS profileVersion FROM end_review_receipts
    WHERE profile_id=? AND actor_id=? AND grant_id=? AND week_start=? AND ${clause}`)
    .get(meta.id,actor,meta.grant_id ?? "",start,operationId ?? meta.version) as
    (Pick<EndPreview,"operationId"|"state"|"message"> & {profileVersion:number}) | undefined;
}
