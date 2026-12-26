import { describe, expect, it } from "vitest";
import type { AssessmentFormResponse, AssessmentListItem, ReviewFormResponse } from "../src/types.ts";
import { findMastery, masteryLockChanged, matchesMastery, noNewMastery } from "../src/pages/mastery-receipt.ts";
import { needsReviewCorrection, originalReview, resumeReview, type ReviewDraft } from "../src/pages/review-draft.ts";

const start = "2026-11-02";
const product = "18-39岁-居家版";
const date = "2026-11-09";

describe("培训评估丢回执只认同一遍的唯一新增记录", () => {
  it("新记录新增或解除动作限制时，原答即使是否也不能把旧结论当现状", () => {
    expect(masteryLockChanged(undefined, "form")).toBe(true);
    expect(masteryLockChanged(["form"], undefined)).toBe(true);
    expect(masteryLockChanged(["form"], "form")).toBe(false);
    expect(masteryLockChanged(undefined, undefined)).toBe(false);
  });
  const record = { date, kind: "培训", segment: 1, start,
    tests: ["covered", "breath", "form", "force"].map(id => ({ id, value: 1 })) };
  const sent = { version: 5, ids: ["old"], record, product, attempt: 2, templateHash: "tpl" };
  const conclusion = { result: "掌握", next: "week2", attempt: 2 };
  const row = { id: "new", kind: "培训", date, record: { ...record, conclusion } } as AssessmentListItem;
  const old = { ...row, id: "old" };
  const read = { version: 6, templateHash: "tpl",
    form: { kind: "培训", segment: 1, start, product, mastery: { start, attempt: 2 } } } as AssessmentFormResponse;
  const list = { version: 6, assessments: [row, old] };

  it("前后清单、成品、日期和四项一致才能认领", () => {
    expect(findMastery(sent, read, list)).toBe(row);
    expect(findMastery(sent, read, { ...list, assessments: [old, row] })).toBe(row);
    expect(findMastery(sent, { ...read, templateHash: "other" }, list)).toBeUndefined();
    expect(findMastery({ ...sent, product: "另一成品" }, read, list)).toBeUndefined();
    expect(findMastery({ ...sent, attempt: 1 }, read, list)).toBeUndefined();
    expect(findMastery(sent, read, { ...list, assessments: [{ ...row, date: start }, old] })).toBeUndefined();
  });
  it("旧记录、重复记录、另有评估和不同步的版本不能代替回执", () => {
    for (const assessments of [[old], [old, old], [old, row, row], [row, { ...row, id: "other" }]])
      expect(findMastery(sent, read, { ...list, assessments })).toBeUndefined();
    expect(findMastery(sent, read, { ...list, version: 5 })).toBeUndefined();
    expect(findMastery(sent, { ...read, version: 5 }, { ...list, version: 5 })).toBeUndefined();
  });
  it("另存复盘后允许同版快照唯一核实原遍，版本改变本身不能证明已存", () => {
    const form = { ...read, version: 7 }, rows = { ...list, version: 7 };
    expect(findMastery(sent, form, rows)).toBe(row);
    expect(findMastery(sent, form, list)).toBeUndefined();
    expect(findMastery(sent, form, { ...rows, assessments: [old, row, { ...row, id:"another" }] })).toBeUndefined();
    expect(findMastery(sent, form, { ...rows, assessments: [old, {...row, archivedSegment:1}] })).toBeUndefined();
    expect(findMastery(sent, { ...form, templateHash:"other" }, rows)).toBeUndefined();
    expect(findMastery(sent, { ...form, version: 7.1 }, {...rows, version:7.1})).toBeUndefined();
    expect(noNewMastery(sent, form, { ...rows, assessments: [old] })).toBe(true);
    expect(noNewMastery(sent, form, rows)).toBe(false);
    expect(noNewMastery(sent, form, {...rows, assessments: [row]})).toBe(false);
    expect(noNewMastery(sent, read, {...rows, assessments: [old]})).toBe(false);
  });
  it("拒绝无结论、错遍次及被替换的答案", () => {
    expect(matchesMastery(sent, { ...record, conclusion: {} })).toBe(false);
    expect(matchesMastery(sent, { ...record, conclusion: { ...conclusion, attempt: 3 } })).toBe(false);
    expect(matchesMastery(sent, { ...record, conclusion, tests: record.tests.slice(1) })).toBe(false);
  });
});

describe("周复盘只恢复当前任务的可编辑内容", () => {
  const data = { version: 5, today: date, templateHash: "tpl", historical: false, saved: null,
    form: { start, product, segment: 1, week: 1, phase: "起始", type: "标准", training: { attempt: 1 },
      sessions: [], next: [{ value:"repeat", allowed:true }], sections: [{ fields: [
        {key:"trainings", value:0, label:"训练"}, {key:"habits.散步", label:"散步"}, {key:"symptoms"}] }] }
  } as unknown as ReviewFormResponse;
  const draft: ReviewDraft = { data, ...originalReview(data), next:"repeat", symptoms: "没有",
    values: { trainings:3, "habits.散步":6 }, dirty:true, md:"示例" };
  it("未修改的已存周也可以单独核对补传的不适、半量或最低可行次数", () => {
    const old = { ...data, evidence:{minimumTrainings:0},
      saved:{record:{symptoms:false,trainings:4},md:"原文"} } as ReviewFormResponse;
    expect(needsReviewCorrection(old)).toBe(false);
    expect(needsReviewCorrection({...old, form:{...old.form, symptomsLocked:true}})).toBe(true);
    expect(needsReviewCorrection({...old, form:{...old.form, half:true}})).toBe(true);
    expect(needsReviewCorrection({...old, evidence:{...old.evidence, minimumTrainings:1}})).toBe(true);
  });
  it("段、周、遍次或成品不符时不串用", () => {
    for (const patch of [{ segment:2 }, { week:2 }, { start:date }, { product:"另一成品" }, { training:null }])
      expect(resumeReview(draft, { ...data, form:{...data.form, ...patch} })).toBeUndefined();
    expect(resumeReview(draft, { ...data, historical:true })).toBeUndefined();
  });
  it("到新日期或刚保存评估必须重选方向。只有核实本次写入才保留旧的否定答案", () => {
    expect(resumeReview(draft, data)?.edits.next).toBe("repeat");
    expect(resumeReview(draft, { ...data, today:"2026-11-10" })?.edits.next).toBe("");
    const updated = { ...data, version:6 };
    expect(resumeReview(draft, updated)?.edits.symptoms).toBe("");
    expect(resumeReview(draft, updated, { start, version:6 })?.edits).toMatchObject({ next:"", symptoms:"没有", md:"示例" });
  });
  it("有不适和新锁定值先于旧填写。未修改的字段以新值为准", () => {
    const latest = { ...data, version:6, form:{...data.form, symptomsLocked:true, sections: [
      {fields:[{key:"trainings", value:5, readonly:true}, {key:"habits.散步", value:2}]}]} } as unknown as ReviewFormResponse;
    const restored = resumeReview(draft, latest)!;
    expect(restored.edits).toMatchObject({next:"", symptoms:"有", values:{trainings:5}});
    expect(restored.conflicts).toHaveLength(1);
    expect(resumeReview({ ...draft, values:{} }, latest)?.edits.values["habits.散步"]).toBe(2);
  });
});
