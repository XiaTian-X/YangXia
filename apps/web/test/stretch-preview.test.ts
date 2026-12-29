import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { stretchPreview } from "../src/pages/StretchPreview.tsx";
import type { Schedule } from "../src/pages/week-planning.ts";

const product = "18-39岁-居家版", date = "2026-11-04";
const spec = JSON.parse(readFileSync(new URL("../../../contracts/fixtures/data/rules.json", import.meta.url), "utf8"))
  .readiness.byProduct[product];
function example() {
  const data = {
    date: "2026-11-02", currentSegment: { product, type: "标准", phase: "起始", week: 2 }, days: ["A", "B", "C", "D"],
    calendar: {
      pilot: true, policy: { product, reduced: false, schedule: spec.schedule }, weekStart: "2026-11-02", weekEnd: "2026-11-08",
      published: [], locked: [], trainingOptions: spec.schedule.trainingOptions, recoveryOptions: spec.relax, stretchGuides: structuredClone(spec.stretches),
    },
  } as unknown as Schedule;
  const guides = data.calendar.stretchGuides!, rest = guides.rest!, after = guides.A!;
  const lines = [after.source, ...after.steps.map(s => s.name), ...after.notes];
  return { data, rest, after, lines };
}

describe("全身拉伸与腿臀随课整理预览", () => {
  it("原件按原日型预览，未放行或已处理的活动不作为新项目", () => {
    const { data, rest, after, lines } = example();
    expect(stretchPreview(data, date, false, "rest")).toBe(rest);
    expect(stretchPreview(data, date, false, "A", lines)).toBe(after);
    expect(stretchPreview(data, date, false, "A")).toBeUndefined();
    expect(stretchPreview(data, date, false, "A", ["额外手动项", ...lines])).toBeUndefined();
    expect(stretchPreview(data, "2026-11-09", false, "rest")).toBeUndefined();
    expect(stretchPreview(data, date, true, "rest")).toBeUndefined();
    data.calendar.published.push({ date, id: "s1", kind: "recovery", relaxId: "stretch", activityState: "started" });
    expect(stretchPreview(data, date, false, "rest")).toBeUndefined();
  });
  it.each(["标准","减量"])("起始期%s各周只按本周段型显示，不能套用到稳定期", type => {
    const { data, rest, after, lines } = example();
    const seg = data.currentSegment!;
    seg.type = type;
    data.calendar.policy!.reduced = type === "减量";
    for (seg.week of [1, 2, 3, 4]) {
      expect(stretchPreview(data, date, false, "rest")).toBe(rest);
      expect(stretchPreview(data, date, false, "A", lines)).toBe(after);
    }
    seg.week = 5;
    expect(stretchPreview(data, date, false, "rest")).toBeUndefined();
    seg.week = 2;
    seg.phase = "稳定";
    expect(stretchPreview(data, date, false, "A", lines)).toBeUndefined();
    seg.phase = "起始";
    data.calendar.policy!.reduced = type !== "减量";
    expect(stretchPreview(data, date, false, "rest")).toBeUndefined();
    expect(stretchPreview(data, date, false, "A", lines)).toBeUndefined();
  });
  it("临时移除或已有主课事实、日型冲突不能借用非训练日", () => {
    const { data } = example();
    const cal = data.calendar;
    cal.published.push({ date, id: "main1", kind: "formal", day: "A" });
    expect(stretchPreview(data, date, false, "rest")).toBeUndefined();
    cal.published = [];
    cal.knownFormal = [[date, "A"]];
    expect(stretchPreview(data, date, false, "rest")).toBeUndefined();
    cal.knownFormal = [];
    cal.trainingOptions = cal.recoveryOptions;
    expect(stretchPreview(data, date, false, "rest")).toBeUndefined();
  });
  it("无原件、同名其他成品、暂停或过期待核不追加章节", () => {
    const { data } = example();
    data.currentSegment!.product = "18-39岁-纯徒手版";
    expect(stretchPreview(data, date, false, "rest")).toBeUndefined();
    data.currentSegment!.product = product;
    data.calendar.paused = true;
    expect(stretchPreview(data, date, false, "rest")).toBeUndefined();
    data.calendar.paused = false;
    data.calendar.staleDates = [date];
    expect(stretchPreview(data, date, false, "rest")).toBeUndefined();
    data.calendar.staleDates = [];
    delete data.calendar.stretchGuides;
    expect(stretchPreview(data, date, false, "rest")).toBeUndefined();
  });
  it("分侧、末段、保护、顺序或主课收尾有变时不按原章节渲染", () => {
    for (const mutation of [
      (r: ReturnType<typeof example>["rest"]) => { r.steps[1].perSide = false; },
      (r: ReturnType<typeof example>["rest"]) => { r.steps[9].seconds = 120; },
      (r: ReturnType<typeof example>["rest"]) => { r.steps[9].text = "未分配"; },
      (r: ReturnType<typeof example>["rest"]) => { r.notes = r.notes.filter(n => !n.includes("换站姿版")); },
      (r: ReturnType<typeof example>["rest"]) => { [r.steps[0], r.steps[1]] = [r.steps[1], r.steps[0]]; },
    ]) {
      const { data, rest } = example();
      mutation(rest);
      expect(stretchPreview(data, date, false, "rest")).toBeUndefined();
    }
    const { data, after, lines } = example();
    after.steps[5].seconds = 30;
    expect(stretchPreview(data, date, false, "A", lines)).toBeUndefined();
  });
});
