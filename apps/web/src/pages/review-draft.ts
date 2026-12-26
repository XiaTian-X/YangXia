import { reviewValues, type NextChoice } from "@yangxia/course-core";
import type { ReviewFormResponse as Workspace } from "../types.ts";
import type { MasterySubmission } from "./mastery-receipt.ts";

export type Direction = NextChoice | "save" | "";
export type SymptomAnswer = "有" | "没有" | "";
export interface ReviewEdits {
  values: Record<string, unknown>;
  symptoms: SymptomAnswer;
  md: string;
  next: Direction;
}
export interface ReviewDraft extends ReviewEdits {
  data: Workspace;
  dirty: boolean;
  newText?: boolean;
  expanded?: number[];
  focus?: string;
}

// 由账号、档案和授权共同定位的页面持有，只在评估与复盘之间传递，不落盘。
export interface ReviewTransfer {
  draft?: ReviewDraft;
  assessed?: { start: string; version: number };
  pending?: MasterySubmission;
  unconfirmedStart?: string;
  returnStart?: string;
  assessmentEdited?: boolean;
  capture?: () => void;
}

export function originalReview(data: Workspace): ReviewEdits {
  const { form, saved } = data;
  return {
    values: reviewValues(form, saved?.record),
    symptoms: form.symptomsLocked || saved?.record.symptoms ? "有" : saved ? "没有" : "",
    md: saved?.md ?? "",
    next: data.historical || form.seniorSwitch || data.calendar?.paused ? "save" : "",
  };
}

/** 后到的事实会改变表单的默认值，但不代表原周已完成更正。 */
export function needsReviewCorrection({form, saved, evidence}: Workspace) {
  return !!saved && (form.symptomsLocked && !saved.record.symptoms ||
    form.half && !saved.record.half || evidence.minimumTrainings > (saved.record.minimumTrainings ?? 0));
}

export function editedReview(data: Workspace, edits: ReviewEdits) {
  const base = originalReview(data);
  return edits.md !== base.md || edits.symptoms !== base.symptoms ||
    data.form.sections.some(s => s.fields.some(f => !f.readonly && f.key !== "symptoms" &&
      edits.values[f.key] !== base.values[f.key]));
}

export function reviewStatus(draft: ReviewDraft) {
  return draft.data.saved
    ? draft.dirty ? "原复盘已保存，另有修改未保存。" : "原复盘已保存。"
    : "复盘还没保存。";
}

type Difference = { key: string; label: string; local: string; latest: string; localValue: unknown; newText?: boolean };
const show = (v: unknown) => v === true ? "是" : v === false ? "否" :
  v === undefined || v === "" ? "未填" : String(v);

export function resumeReview(draft: ReviewDraft, data: Workspace, assessed?: ReviewTransfer["assessed"]) {
  const old = draft.data.form, form = data.form;
  if (old.segment !== form.segment || old.week !== form.week || old.start !== form.start ||
      old.product !== form.product || old.phase !== form.phase || old.type !== form.type ||
      old.training?.attempt !== form.training?.attempt || draft.data.historical !== data.historical ||
      data.version < draft.data.version) return;
  const before = originalReview(draft.data);
  const out = originalReview(data);
  const conflicts: Difference[] = [];
  const assessmentOnly = assessed?.start === old.start && assessed.version === data.version &&
    data.version === draft.data.version + 1;
  const factsChanged = data.version !== draft.data.version && !assessmentOnly ||
    draft.data.templateHash !== data.templateHash ||
    JSON.stringify([draft.data.saved, draft.data.evidence, old.sessions, old.symptomsLocked, draft.data.calendar]) !==
      JSON.stringify([data.saved, data.evidence, form.sessions, form.symptomsLocked, data.calendar]);

  // 未改过的字段用最新值。两边都改过的字段保留对照，核对前不可保存。
  function merge(key: string, label: string, base: unknown, local: unknown, latest: unknown) {
    if (local === base) return latest;
    if (base !== latest && local !== latest) {
      conflicts.push({ key, label, local: show(local), latest: show(latest), localValue: local,
        newText: key === "md" && (!draft.data.saved || draft.newText) });
      return latest;
    }
    return local;
  }
  for (const f of form.sections.flatMap(s => s.fields)) {
    if (f.readonly || f.key === "symptoms") continue;
    out.values[f.key] = merge(f.key, f.label, before.values[f.key], draft.values[f.key], out.values[f.key]);
  }
  out.md = String(merge("md", "复盘正文", before.md, draft.md, out.md));
  // 新报告和已记录的不适优先。不同来源的更新后不能沿用草稿里的旧否定。
  if (!form.symptomsLocked && !data.saved?.record.symptoms) {
    if (draft.symptoms === "有") out.symptoms = "有";
    else if (!factsChanged) out.symptoms = draft.symptoms;
    else if (draft.symptoms === "没有") out.symptoms = "";
  }
  if (!assessed && !factsChanged && draft.data.today === data.today &&
      (draft.next === "save" || !data.calendar?.paused && form.next.some(o => o.allowed && o.value === draft.next)))
    out.next = draft.next;
  return { edits: out, conflicts, factsChanged, newText: !!draft.newText && out.md !== data.saved?.md };
}
