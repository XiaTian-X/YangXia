import { fieldVisible, partialMoveFields, reviewValues, type NextChoice, type ReviewForm } from "@yangxia/course-core";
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
  const values = reviewValues(form, saved?.record);
  // 搁置的原周没有手机记录，须由本人明确填次数，不能默认认作零练。
  if (data.returnDue && !saved && !form.minTrainings) delete values.trainings;
  return {
    values,
    symptoms: form.symptomsLocked || saved?.record.symptoms ? "有" : saved ? "没有" : "",
    md: saved?.md ?? "",
    next: data.historical || form.seniorSwitch || data.calendar?.paused || data.returnDue ? "save" : "",
  };
}

// 原周复盘和恢复训练共用核对。已记录的普通训练不能被补报的最低可行次数抵掉。
export function reviewFields(form: ReviewForm | null, values: ReviewEdits["values"], symptoms: SymptomAnswer, recorded: number) {
  const minimum = values.minimumTrainings;
  const floor = (form?.minTrainings ?? 0) + (typeof minimum === "number" && Number.isInteger(minimum) &&
    minimum <= 14 ? Math.max(0, minimum - recorded) : 0);
  const missing: { key: string; label: string }[] = [];
  if (form) {
    const partial = new Set(partialMoveFields(form, values).map(f => f.key));
    for (const f of form.sections.flatMap(s => s.fields)) {
      if (f.readonly || !fieldVisible(f, values)) continue;
      if (f.key === "symptoms") {
        if (!form.symptomsLocked && !symptoms) missing.push({ key: "symptoms", label: "本周不适情况" });
        continue;
      }
      const v = values[f.key], spec = f.input;
      const blank = v === undefined || v === "";
      const invalid = !blank && (spec.type === "int" || spec.type === "decimal") &&
        (typeof v !== "number" || !Number.isFinite(v) || v < spec.min || (spec.max !== undefined && v > spec.max) ||
          spec.type === "int" && !Number.isInteger(v) || f.key === "trainings" && v < floor);
      const recordedMinimum = f.key === "minimumTrainings" && spec.type === "int" && spec.min > 0;
      if ((blank && (f.required || recordedMinimum || partial.has(f.key))) || invalid) missing.push({ key: f.key,
        label: f.key.startsWith("habits.") ? f.key.slice(7) + "天数" : f.label });
    }
  }
  return { floor, missing };
}

/** 后到的事实会改变表单的默认值，但不代表原周已完成更正。 */
export function needsReviewCorrection({form, saved, evidence}: Workspace) {
  return !!saved && (form.symptomsLocked && !saved.record.symptoms ||
    form.half && !saved.record.half || evidence.minimumTrainings > (saved.record.minimumTrainings ?? 0));
}

// 分开间隔后只核原件。若有本地改动、迟传下限或安全信息变化，仍走普通更正流程。
export function returnOriginal(data: Workspace | null, originalSaved: boolean) {
  if (!data?.returnRecheck || !data.returnDue || data.historical || data.calendar?.paused ||
      !originalSaved || !data.saved || data.saved.legacy || needsReviewCorrection(data) || data.saved.record.trainings < data.form.minTrainings) return;
  return data.saved;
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
