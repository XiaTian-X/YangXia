import { describe, expect, it } from "vitest";
import { DECLARATION } from "@yangxia/course-core";
import { completePreview, confirmationReceipt, courseStatus, directReceipt, mergePreview, savedReceipt } from "../src/pages/agent-receipts.ts";

const card = {
  id: "a", toolName: "submit_weekly_review", summary: "复盘",
  preview: { action: "submit_weekly_review", week: 1, review: {}, text: DECLARATION, changes: [], unresolved: [], retired: 0 },
  expiresAt: "2026-11-02T03:15:00.000Z",
};
const data = { id: "review-id", version: 3, unresolved: [{ message: "请核对原周" }], invalidatedCourses: [{ name: "A" }] };
const reply = { ok: true, result: { ok: true, data } };

describe("助手确认和交付", () => {
  it("只合并同号同内容的提醒和期限，未获提醒列表不能默认为无提醒", () => {
    const warning = { path: "week", message: "计划会有变化" };
    const stream = { ...card, warnings: [warning], expiresAt: undefined };
    expect(completePreview(card)).toBe(false);
    expect(completePreview(stream)).toBe(false);
    expect(completePreview(mergePreview(card, stream))).toBe(true);
    expect(mergePreview({ ...card, warnings: [] }, stream).warnings).toEqual([warning]);
    for (const patch of [{ id: "b" }, { summary: "已变" }, { toolName: "publish_course" }, { preview: { week: 2 } }]) {
      expect(completePreview(mergePreview({ ...card, ...patch }, stream))).toBe(false);
    }
    expect(completePreview({ ...card, warnings: [], expiresAt: "?" })).toBe(false);
    expect(completePreview({ ...card, warnings: [], preview: { ...card.preview, changes: undefined } })).toBe(false);
  });

  it("保存、取消分别核对回执，预览、错误或缺少关键字段时均不报成功", () => {
    const cancellation = { ok: true, result: { ok: true, message: "已取消该操作，未对档案做任何修改" } };
    expect(confirmationReceipt(card, "cancel", cancellation).status).toBe("cancelled");
    expect(confirmationReceipt(card, "cancel", reply).status).toBe("unknown");
    for (const response of [undefined, { ok: true }, { ...reply, ok: false }, cancellation,
      { ok: true, result: { ok: false, data } }, { ok: true, result: { ok: true, pendingConfirmation: true, data } },
      { ok: true, result: { ok: true, data: {} } }]) {
      expect(confirmationReceipt(card, "confirm", response).status).toBe("unknown");
    }
    const saved = confirmationReceipt(card, "confirm", reply);
    expect(saved.title).toBe("第 1 周复盘已保存");
    expect(saved.warnings?.join("")).toMatch(/已作废.*继续停课.*请核对原周/);
    expect(JSON.stringify(saved)).not.toMatch(/review-id|推进|计划仍暂停/);
  });

  it("处理中和异常版本不能作为取消或保存的凭证", () => {
    const pending = { ok: true, result: { ok: true, message: "处理中" } };
    expect(confirmationReceipt(card, "cancel", pending).status).toBe("unknown");
    for (const version of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      const invalid = { ok: true, result: { ok: true, data: { ...data, version } } };
      expect(confirmationReceipt(card, "confirm", invalid).status).toBe("unknown");
    }
  });

  it("旧日志、只读工具与待办不作为成功交付，文档结果不携带原稿或文件路径", () => {
    for (const tool of ["generate_plan_sheet", "save_meal_plan", "save_monthly_summary"]) {
      expect(savedReceipt(tool, { ok: true })).toBeUndefined();
      expect(directReceipt(tool, { ok: true })?.status).toBe("unknown");
      expect(directReceipt(tool, { ok: false })).toBeUndefined();
      expect(directReceipt(tool, { ok: true, pendingConfirmation: true, data })).toBeUndefined();
      expect(savedReceipt(tool, { ok: true, pendingConfirmation: true, data })).toBeUndefined();
      const result = savedReceipt(tool, { ok: true, data: { ...data, excerpt: "隐藏原文", legacyPath: "隐藏路径" } });
      expect(result?.status).toBe("saved");
      expect(JSON.stringify(result)).not.toContain("隐藏");
    }
    expect(savedReceipt("get_profile_state", reply.result)).toBeUndefined();
    expect(directReceipt("get_profile_state", reply.result)).toBeUndefined();
    expect(savedReceipt("submit_weekly_review", reply.result)).toBeUndefined();
    expect(savedReceipt("toString", reply.result)).toBeUndefined();
  });

  it("分课必须逐份核对另做项、提醒、记录编号和整课说明，缺项保留待核对", () => {
    const one = { courseRecordId: "p1", courseName: "合成课甲", follow: [], notes: [] };
    const two = { ...one, courseRecordId: "p2", courseName: "合成课乙" };
    const tool = "publish_course";
    const single = { ...one, declaration: DECLARATION, checks: [], warnings: [] };
    expect(savedReceipt(tool, { ok: true, data: single })?.status).toBe("saved");
    const split = { ...single, parts: [one, two], partsNote: "当天合计一次" };
    for (const change of [
      { parts: [one, { ...two, follow: undefined }] }, { parts: [one, { ...two, notes: null }] },
      { parts: [one, { ...two, follow: [{ name: "缺原因" }] }] }, { parts: [one, { ...two, notes: [{}] }] },
      { parts: [one, { ...two, courseRecordId: one.courseRecordId }] }, { parts: [one] },
      { parts: undefined }, { partsNote: undefined }, { partsNote: " " },
    ]) {
      const result = { ok: true, data: { ...split, ...change } };
      expect(savedReceipt(tool, result)).toBeUndefined();
      expect(directReceipt(tool, result)?.status).toBe("unknown");
      expect(confirmationReceipt({ ...card, toolName: tool }, "confirm", { ok: true, result }).status).toBe("unknown");
    }
  });

  it("只使用对应发课记录，保留各部分、提醒与检查，过期或作废不引导开练", () => {
    const one = { courseRecordId: "p1", courseName: "合成课甲", follow: [{ name: "另做甲", reason: "见原文" }], notes: [] };
    const two = { courseRecordId: "p2", courseName: "合成课乙", follow: [], notes: ["另看提醒"] };
    const publication = { ...one, parts: [one, two], partsNote: "合计一次", declaration: DECLARATION, checks: [
      { ask: "状态是否稳定", stop: "不适请停" },
    ], warnings: [{ message: "合成提醒" }], raw: "不可展示" };
    const tool = "publish_course";
    const result = { ok: true, data: publication };
    const fromStream = savedReceipt(tool, result)!;
    const fromConfirmation = confirmationReceipt({ ...card, toolName: tool }, "confirm", { ok: true, result });
    expect(fromStream).toEqual(fromConfirmation);
    expect(JSON.stringify(fromStream)).not.toContain("不可展示");
    expect(fromStream.course?.parts[0].follow).toEqual(["另做甲 · 见原文"]);
    expect(fromStream.course?.parts[1].notes).toEqual(["另看提醒"]);
    expect(fromStream.course?.checks).toEqual(["状态是否稳定 不适请停"]);
    expect(fromStream.warnings).toEqual(["合成提醒"]);
    expect(savedReceipt(tool, { ok: true, data: { ...publication, declaration: "" } })).toBeUndefined();
    const course = fromStream.course!;
    const schedule: Parameters<typeof courseStatus>[1] = {
      activeCourses: ["p1", "p2"].map(id => ({ id, batchId: "batch", week: 2, day: "A", status: "active" })),
      invalidatedCourses: [], calendar: { managed: true, paused: false, published: [{ batchId: "batch", date: "2026-11-02" }] },
      date: "2026-11-03",
    };
    schedule.activeCourses[0].envelope = {
      course: {
        schema: "yangxia.course/1", id: "sample", name: "居家版 · 第 2 周 · A 日", age: "a18", blocks: [],
        source: { product: "18-39岁-居家版", day: "A", plan: "yangxia.plans/1", week: 2, type: "标准" },
      },
    };
    expect(courseStatus(course, schedule)).toBe("2026-11-02 · 第 2 周 · 腿臀训练 · 力量 · 不在今天");
    expect(schedule.activeCourses[0].envelope.course.name).toContain("A 日");
    schedule.activeCourses[0].id = "same-name-different-id";
    expect(courseStatus(course, schedule)).toContain("未能核对");
    schedule.invalidatedCourses.push({ id: "p1" });
    expect(courseStatus(course, schedule)).toContain("已作废");
  });
});
