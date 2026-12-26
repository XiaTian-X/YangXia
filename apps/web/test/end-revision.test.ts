import { describe, expect, it } from "vitest";
import type { ReviewFormResponse } from "../src/types.ts";
import { confirmationLabel, validEndRevision, validWithdrawal, type EndRevision } from "../src/pages/end-revision.ts";
import { reviewMatch } from "../src/pages/review-handoff.ts";

describe("原周更正和段末补核只认预览对应的原周回执", () => {
  const start = "2026-11-02", week = 1;
  const weeks = [start, "2026-11-09", "2026-11-16", "2026-11-23"].map((date, i) =>
    ({ start: date, n: 1, week: i + 1, saved: true }));
  const saved = { record: { week, start, trainings: 3, symptoms: false }, md: "合成原文", legacy: false };
  const before = { version: 5, form: { start, week, segment: 1, product: "18-39岁-居家版" }, historical: true, weeks, saved } as ReviewFormResponse;
  const change = { date: "2026-11-30", from: "添装备", to: "原样" };
  const revision: EndRevision = { operationId: "this", state: "update", changes: [change, change], message: "确认更新段末结论" };
  const receipt = { operationId: "this", profileVersion: 6, state: "update" as const, message: "段末结论已更新" };
  const sent = { expectedVersion: 5, startDate: start, week, reviewJson: saved.record, reviewMd: saved.md, repeatInstead: false };
  const read = { ...before, version: 6, endReceipt: receipt };

  const withdrawal = { segment: 2, start: "2026-12-01" };
  const future = { ...before, today: "2026-11-30",
    weeks: [...before.weeks, { ...before.weeks[0], n: 2, start: withdrawal.start, saved: false }],
    crossSegment: { ...withdrawal, corrected: false, blocked: false, message: "核对原周" } };
  const joint = { ...sent, undoNextSegment: true as const };
  it("只允许逐字段核实过的下一段预览，日期、实际段号、原周和确认标签不得混用", () => {
    expect(validWithdrawal(future, withdrawal, revision)).toBe(true);
    expect(confirmationLabel(revision, false, withdrawal)).toBe("保存更正并撤回第 2 段");
    expect(confirmationLabel(revision, true, withdrawal)).toBe("更新结论并撤回第 2 段");
    for (const target of [undefined, { ...withdrawal, segment: 3 }, { ...withdrawal, start: "2026-12-02" }])
      expect(validWithdrawal(future, target, revision)).toBe(false);
    for (const patch of [{ today: undefined }, { today: withdrawal.start }, { historical: false },
      { weeks: before.weeks }, { saved: null }, { crossSegment: { ...future.crossSegment, blocked: true } },
      { weeks: [...future.weeks, { ...future.weeks[4], week: 2 }] }])
      expect(validWithdrawal({ ...future, ...patch }, withdrawal, revision)).toBe(false);
    expect(validWithdrawal(future, withdrawal)).toBe(false);
    expect(validWithdrawal(future, withdrawal, { ...revision, state: "hold", changes: [] })).toBe(false);
  });
  it("撤回新段只少最后一周，旧周排列、原周内容和修订回执须同时吻合", () => {
    // 第 1 周更正后仍在看历史周。末周更正后变为当前周。
    expect(reviewMatch(future, joint, read, revision)).toBe("matched");
    expect(reviewMatch(future, joint, future, revision)).toBe("unchanged");
    for (const patch of [{ today: withdrawal.start }, { weeks: read.weeks }, { crossSegment: undefined }, { endReceipt: receipt }])
      expect(reviewMatch(future, joint, { ...future, ...patch }, revision)).toBe("different");
    expect(reviewMatch(future, sent, read, revision)).toBe("different");
    expect(reviewMatch(future, joint, read)).toBe("different");
    for (const patch of [{ repeatInstead: true }, { next: "advance" as const }])
      expect(reviewMatch(future, { ...joint, ...patch }, read, revision)).toBe("different");
    for (const patch of [{ saved: { ...saved, md: "其他复盘" } }, { weeks: future.weeks }, { weeks: read.weeks.slice(0, 3) },
      { endReceipt: { ...receipt, operationId: "another" } }, { historical: false }])
      expect(reviewMatch(future, joint, { ...read, ...patch }, revision)).toBe("different");
    const last = { ...future.form, week: 4, start: weeks[3].start };
    const lastRecord = { ...saved.record, week: 4, start: last.start };
    const lastWeek = { ...future, form: last, saved: { ...saved, record: lastRecord } };
    const lastSent = { ...joint, week: 4, startDate: last.start, reviewJson: lastRecord };
    expect(reviewMatch(lastWeek, lastSent, { ...read, form: last, saved: lastWeek.saved, historical: false }, revision)).toBe("matched");
    expect(reviewMatch(future, joint, { ...read, version: 8, weeks: future.weeks }, revision)).toBe("savedEarlier");
    expect(reviewMatch(future, joint, { ...read, version: 8, endReceipt: undefined }, revision)).toBe("compareLatest");
  });

  it("同日多份逐条核对，拒绝缺项和错误日期", () => {
    expect(validEndRevision(revision)).toBe(true);
    for (const patch of [{ operationId: "" }, { message: " " }, { changes: [] }, { changes: [change, { ...change, date: "2026-11-31" }] },
      { changes: [{ ...change, to: "" }] }])
      expect(validEndRevision({ ...revision, ...patch })).toBe(false);
  });

  it("同样的原文和数据不能证明补核已办，编号、状态与唯一新增的版本都须一致", () => {
    expect(reviewMatch(before, sent, before, revision)).toBe("unchanged");
    expect(reviewMatch(before, sent, read, revision)).toBe("matched");
    expect(reviewMatch(before, sent, { ...read, endReceipt: undefined }, revision)).toBe("compareLatest");
    for (const endReceipt of [{ ...receipt, operationId: "other" }, { ...receipt, profileVersion: 5 }, { ...receipt, state: "hold" as const }, { ...receipt, message: "" }])
      expect(reviewMatch(before, sent, { ...read, endReceipt }, revision)).toBe("different");
    for (const patch of [{ version: 6.5 }, { saved: { ...saved, md: "另一份" } }, { historical: false },
      { form: { ...before.form, start: weeks[1].start } }, { weeks: weeks.slice(1) }])
      expect(reviewMatch(before, sent, { ...read, ...patch }, revision)).toBe("different");
    expect(reviewMatch(before, sent, read)).toBe("different");
    expect(reviewMatch(before, sent, { ...read, endReceipt: undefined })).toBe("matched");
  });

  it("另端再写入时只认本次办理编号和当时的档案版本，绝不把旧结论当成当前依据", () => {
    const latest = { ...read, version: 7, saved: { ...saved, record: { ...saved.record, trainings: 1 } } };
    expect(reviewMatch(before, sent, latest, revision)).toBe("savedEarlier");
    expect(reviewMatch(before, sent, { ...latest, version: 12 }, revision)).toBe("savedEarlier");
    for (const endReceipt of [undefined, { ...receipt, operationId: "other" }, { ...receipt, profileVersion: 7 }, { ...receipt, state: "hold" as const }])
      expect(reviewMatch(before, sent, { ...latest, endReceipt }, revision)).toBe("compareLatest");
    expect(reviewMatch(before, sent, { ...latest, form: { ...latest.form, segment: 2 } }, revision)).toBe("different");
    expect(reviewMatch(before, { ...sent, startDate: weeks[1].start }, latest, revision)).toBe("different");
    expect(reviewMatch(before, sent, latest)).toBe("different");
  });

  it("改变事实、暂未核实与结论不变仍各自核对本次操作", () => {
    const record = { ...saved.record, symptoms: true };
    for (const state of ["update", "hold", "unchanged"] as const) {
      const preview = { ...revision, state, changes: state === "update" ? [change] : [] };
      const result = { ...read, saved: { ...saved, record }, endReceipt: { ...receipt, state } };
      const submission = { ...sent, reviewJson: record };
      expect(reviewMatch(before, submission, result, preview)).toBe("matched");
      expect(reviewMatch(before, submission, { ...result, endReceipt: { ...receipt, state, operationId: "other" } }, preview)).toBe("different");
      expect(confirmationLabel(preview, false)).toBe(state === "hold" ? "只保存更正，暂不开段" :
        state === "update" ? "确认更正并更新段末结论" : "确认更正并保存");
    }
  });
});
