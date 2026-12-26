// 一份段末评估只有一份原件。序号 0 固定原始依据，后续只追加重新核定的结论。
import type { DatabaseSync } from "node:sqlite";
import { sameJson } from "@yangxia/course-core";
import { newId, sha256Hex } from "../crypto/tokens.ts";
import type { AssessmentDbRow } from "./bundle.ts";

type Obj = Record<string, any>;
export interface Revision {
  id: string; profile_id: string; assessment_id: string; ordinal: number; previous_id: string | null;
  original_hash: string; source_json: string; conclusion_json: string; revision_hash: string;
  operation_id: string; actor_id: string; created_at: string; profile_version: number; template_hash: string;
}
export interface EndHistory {
  chain: Revision[];
  broken: boolean;
  record: Obj;
  original: Obj;
}

export function originalHash(row: AssessmentDbRow) {
  // 归档会移动路径，不能改变原件身份。
  return sha256Hex(JSON.stringify([row.profile_id, row.id, row.kind, row.assess_date, row.created_at, row.assessment_json]));
}

function digest(r: Omit<Revision, "revision_hash">, prior?: Revision) {
  return sha256Hex(JSON.stringify([r.id, r.profile_id, r.assessment_id, r.ordinal, r.previous_id, prior?.revision_hash,
    r.original_hash, r.source_json, r.conclusion_json, r.operation_id, r.actor_id, r.created_at, r.profile_version, r.template_hash]));
}

/** 核定只涉及下一段去向，体测分档、目标等不能借此改写。 */
export function otherFields(conclusion: Obj) {
  const { result, next, downgraded, extras, habitTargets, ...rest } = conclusion;
  return rest;
}

// 修订表不复制原测量或身体分档。
function direction(conclusion: Obj) {
  const { result, next, downgraded, extras, habitTargets } = conclusion;
  return { result, next, downgraded, extras, habitTargets };
}

export function operationMembers(rows: Revision[]): string {
  return JSON.stringify([...rows].sort((a,b) => a.assessment_id < b.assessment_id ? -1 : a.assessment_id > b.assessment_id ? 1 : 0)
    .map(r => [r.assessment_id, r.ordinal, r.revision_hash]));
}

/** 同日多份评估可共用一份回执。任何一份丢失都不能退回旧结论。 */
export function completeOperations(db: DatabaseSync, id: string, revisions?: Revision[]) {
  const grouped = new Map<string, Revision[]>();
  const rows = revisions ?? db.prepare("SELECT * FROM assessment_revisions WHERE profile_id=? AND ordinal>0").all(id) as unknown as Revision[];
  for (const r of rows) if (r.ordinal > 0) {
    const group = grouped.get(r.operation_id) ?? [];
    group.push(r);
    grouped.set(r.operation_id, group);
  }
  for (const receipt of db.prepare("SELECT * FROM end_review_receipts WHERE profile_id=?").all(id)) {
    const operation = String(receipt.operation_id);
    const members = grouped.get(operation) ?? [];
    if (!["update","unchanged","hold"].includes(String(receipt.state)) ||
        (receipt.state === "update") !== !!members.length || receipt.members_json !== operationMembers(members) ||
        members.some(m => m.profile_version !== receipt.profile_version || m.actor_id !== receipt.actor_id)) return false;
    grouped.delete(operation);
  }
  return grouped.size === 0;
}

export function endHistories(db: DatabaseSync, id: string, rows: AssessmentDbRow[]) {
  const byId = new Map<string, Revision[]>();
  const revisions = db.prepare("SELECT * FROM assessment_revisions WHERE profile_id=? ORDER BY ordinal").all(id) as unknown as Revision[];
  for (const row of revisions) {
    const list = byId.get(row.assessment_id) ?? [];
    list.push(row);
    byId.set(row.assessment_id, list);
  }
  const histories = new Map<string, EndHistory>();
  const complete = completeOperations(db,id,revisions);
  for (const row of rows) {
    if (row.kind !== "段末" && !byId.has(row.id)) continue;
    const original = JSON.parse(row.assessment_json) as Obj;
    const chain = byId.get(row.id) ?? [];
    const record = { ...original };
    if (row.prior_body) record.bodyBeforeStop = true;
    if (row.prior_wall) record.wallSitWithoutHypertension = true;
    let broken = !complete;
    for (const [i, r] of chain.entries()) {
      const prev = chain[i - 1];
      if (r.ordinal !== i || r.previous_id !== (prev?.id ?? null) ||
          originalHash(row) !== r.original_hash || r.revision_hash !== digest(r, prev) ||
          prev && (prev.profile_version >= r.profile_version || prev.template_hash !== r.template_hash)) {
        broken = true;
        break;
      }
      const parsed = JSON.parse(r.conclusion_json);
      if (!sameJson(otherFields(parsed), {}) || (i === 0 && !sameJson(original.conclusion, { ...otherFields(original.conclusion), ...parsed }))) {
        broken = true;
        break;
      }
      record.conclusion = { ...otherFields(original.conclusion), ...parsed };
    }
    // 不能在修订损坏时静默退回有效过的旧结论。历史列表仍可核对原件。
    if (broken) delete record.conclusion;
    histories.set(row.id, { chain, original, record, broken });
  }
  return histories;
}

export function appendEndRevision(db: DatabaseSync, row: AssessmentDbRow, prev: Revision | undefined,
  data: { actorId: string; at: string; version: number; templateHash: string; operationId: string; source: object; conclusion: Obj }) {
  const r = {
    id: newId(), profile_id: row.profile_id, assessment_id: row.id, ordinal: prev ? prev.ordinal + 1 : 0,
    previous_id: prev?.id ?? null, original_hash: originalHash(row), source_json: JSON.stringify(data.source),
    conclusion_json: JSON.stringify(direction(data.conclusion)), operation_id: data.operationId,
    actor_id: data.actorId, created_at: data.at, profile_version: data.version, template_hash: data.templateHash,
  };
  const revision_hash = digest(r, prev);
  db.prepare(`INSERT INTO assessment_revisions
    (id,profile_id,assessment_id,ordinal,previous_id,original_hash,source_json,conclusion_json,
     operation_id,actor_id,created_at,profile_version,template_hash,revision_hash)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(r.id,r.profile_id,r.assessment_id,r.ordinal,r.previous_id,r.original_hash,r.source_json,
      r.conclusion_json,r.operation_id,r.actor_id,r.created_at,r.profile_version,r.template_hash,revision_hash);
  return { ...r, revision_hash };
}

// 两项既有历史标记与原件分开保存，尤其不能把读出的修订结论写回原件。
export function retainAssessmentFlags(db: DatabaseSync, id: string, path: string, raw: Obj) {
  if (raw.kind === "段末") {
    db.prepare(`UPDATE assessments SET prior_body=max(prior_body,?), prior_wall=max(prior_wall,?)
      WHERE profile_id=? AND logical_path=?`).run(raw.bodyBeforeStop ? 1 : 0, raw.wallSitWithoutHypertension ? 1 : 0, id, path);
  } else {
    db.prepare("UPDATE assessments SET assessment_json=? WHERE profile_id=? AND logical_path=?").run(JSON.stringify(raw), id, path);
  }
}
