import { isCalendarDate } from "@yangxia/course-core";
import type { AssessmentFormResponse, AssessmentListItem, NextSegmentResponse, ProfileSummary, ReviewFormResponse } from "../types.ts";

// 段末的原周按起日定位。记录的日期是实际评估日，不能用它猜归属周。
export interface EndSource {
  profileId: string;
  version: number;
  templateHash: string;
  segment: number;
  product: string;
  start: string;
}

export interface EndSubmission extends EndSource {
  ids: string[];
  record: Record<string, unknown>;
  receipt?: { id: string; logicalPath: string };
}

export interface EndWorkspace extends EndSource {
  ids: string[];
  today: string;
  form: AssessmentFormResponse["form"];
  rows: AssessmentListItem[];
  latest?: AssessmentListItem;
  endRepair?: ReviewFormResponse["endRepair"];
  savedReview: boolean;
  next: NextSegmentResponse;
}

export function endWorkspace(f: AssessmentFormResponse, l: { assessments: AssessmentListItem[]; version?: number },
  review: ReviewFormResponse, next: NextSegmentResponse, profile: ProfileSummary): EndWorkspace {
  const { version, form, today, templateHash } = f;
  const { start } = review.form;
  const { product } = profile, segment = profile.currentSegment?.n;
  const c = next.current;
  if (!product || !segment || !version || !Number.isSafeInteger(version) || version < 1 || !templateHash ||
      !today || !isCalendarDate(today) || !isCalendarDate(start) ||
      !c || c.profileId !== profile.id || c.templateHash !== templateHash || c.today !== today ||
      c.last.n !== segment || c.last.start !== start || c.last.week !== 4 || c.last.product !== product ||
      c.last.phase !== review.form.phase || c.last.type !== review.form.type ||
      l.version !== version || next.version !== version || review.version !== version ||
      today !== review.today || templateHash !== review.templateHash ||
      review.historical || review.form.week !== 4 || review.form.phase !== "起始" || review.form.segment !== segment ||
      review.form.product !== product || form.product !== product || form.kind !== "段末" || form.segment !== segment ||
      next.segment !== segment || !Array.isArray(l.assessments)) {
    throw Error("原周、评估或档案有变化。请回到原周核对最新记录，再重新读取。");
  }
  const ids = l.assessments.map(a => a.id);
  if (ids.some(id => typeof id !== "string" || !id.trim()) || new Set(ids).size !== ids.length)
    throw Error("评估记录尚未核实，请重新读取。");
  const rows = l.assessments.filter(a => a.kind === "段末" && !a.archivedSegment && a.record?.segment === segment);
  // 已存评估和目前可用的开段依据是两件事。优先按开段接口给出的原件核对。
  const basis = next.basis;
  const matches = basis?.kind === "段末" ? rows.filter(a =>
    a.logicalPath === basis.assessment && a.date === basis.date && a.record.date === a.date && a.record.kind === "段末") : [];
  if (basis?.kind === "段末" && matches.length !== 1) throw Error("还没核对到本段最新的评估，请重新读取。");
  const latest = matches[0];
  return { profileId:profile.id, segment, product, start, today, version, templateHash, form, next, rows, latest, ids: ids as string[],
    endRepair: review.endRepair,
    savedReview: !!review.saved && review.saved.record.start === start && review.saved.record.week === 4 };
}

export function sameEnd(source: EndSource, current: EndSource) {
  return source.profileId === current.profileId && source.product === current.product && source.segment === current.segment &&
    source.start === current.start && source.templateHash === current.templateHash;
}

function sameValues(left: unknown, right: unknown) {
  const sorted = (v: unknown) => JSON.stringify(v, (_k, o) =>
    o && typeof o === "object" && !Array.isArray(o) ? Object.fromEntries(Object.entries(o).sort(([a],[b]) => a.localeCompare(b))) : o);
  return sorted(left) === sorted(right);
}

/** 分开核对新记录和实际开段依据。仅补记更早日期时，可以仍采用原来较新的评估。 */
export function checkEnd(sent: EndSubmission, current: EndWorkspace) {
  if (!sameEnd(sent, current) || !current.savedReview || !sent.ids.every(id => current.ids.includes(id))) return "changed";
  if (current.version === sent.version && !sent.receipt && current.ids.length === sent.ids.length) return "unchanged";
  if (current.version !== sent.version + 1 || current.ids.length !== sent.ids.length + 1) return "changed";
  const added = current.rows.filter(a => typeof a.id === "string" && !sent.ids.includes(a.id));
  const row = added[0], basis = current.latest;
  if (added.length !== 1 || !basis || typeof row.date !== "string" || !isCalendarDate(row.date) ||
      typeof row.logicalPath !== "string" || !row.logicalPath || current.rows.filter(a => a.logicalPath === row.logicalPath).length !== 1 ||
      (basis.id !== row.id && !(typeof basis.date === "string" && isCalendarDate(basis.date) && basis.date > row.date)) ||
      sent.receipt && (sent.receipt.id !== row.id || sent.receipt.logicalPath !== row.logicalPath) ||
      row.date !== sent.record.date || row.record.kind !== "段末" || row.record.segment !== sent.segment) return "changed";
  const { conclusion, ...record } = row.record;
  return conclusion && typeof conclusion.result === "string" && sameValues(record, sent.record) ? "verified" : "changed";
}

type Form = AssessmentFormResponse["form"];

/** 日期仅在本页选取，按已核对的表单分界显示。写入时服务端按档案重新判定。 */
export function datedEndForm(source: Form, date: string) {
  const rule = source.bodyDates?.filter(d => d.from <= date).at(-1)?.rule;
  if (!rule || rule === "record") return { form: source, blocked: "" };
  const blocked = rule === "stopped" ? "评估当日需要记录身体数据，现在已不再记录。不能补填这次评估。" :
    rule === "beforeHeight" ? "评估日早于首次记录身高，不能重复登记或用后来的身高补算。" : "";
  const sections = source.sections.filter(s => s.id !== "body" && (!blocked || s.id !== "goal"))
    .map(s => s.id !== "goal" ? s : { ...s, fields: [], notes: ["评估当日不记录体重腰围，按保持核对。"] });
  const summary = source.summary.filter(s => !s.startsWith("若进入稳定期") && !s.startsWith("下一周期能选的目标"));
  return { form: { ...source, sections, summary }, blocked: blocked &&
    blocked + "请先查看已存评估。若符合条件且确需重新评估，按实际新评估日办理。请勿改填日期或为此恢复记录。" };
}

/** 日期变化时保留动作记录，清掉与测量日绑定的数字、意向和同意。 */
export function clearDatedAnswers<T extends Record<string, unknown>>(values: T) {
  const next = { ...values };
  for (const k of Object.keys(next)) {
    if (k.startsWith("body.") || k === "goal" || k === "eatingCheck" || k.startsWith("goalConsent.")) delete next[k];
  }
  return next;
}
