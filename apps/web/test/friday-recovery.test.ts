import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { alternativePreview, closingPreview, ordinaryStretchId, stretchPreview } from "../src/pages/StretchPreview.tsx";
import { fridayOption } from "../src/pages/FridayRecovery.tsx";
import { reviewActivities } from "../src/pages/review-activities.ts";
import { weekCounts } from "../src/pages/week-planning-view.ts";
import {
  activityChange, copy, lockedReason, requestedDay, reuseActivities, sameEntries, timeIssues, verifiedDates,
  type CalendarReceipt, type Schedule,
} from "../src/pages/week-planning.ts";
import type { CalendarEntry } from "../src/types.ts";

const product = "18-39岁-居家版";
const spec = JSON.parse(readFileSync(new URL("../../../contracts/fixtures/data/rules.json", import.meta.url), "utf8"))
  .readiness.byProduct[product];
const date = "2026-11-06";
const slot = { date, start: "20:00", end: "20:20" };
const stretch: CalendarEntry = { ...slot, kind: "recovery", relaxId: "stretch" };
const elective: CalendarEntry = { ...stretch, elective: "full-stretch" };
const walks: CalendarEntry[] = [
  { date, kind: "recovery", relaxId: "lunch", start: "12:30", end: "12:45" },
  { date, kind: "recovery", relaxId: "walk", start: "19:10", end: "19:30" },
];
function fixture(): Schedule {
  return {
    profileId: "fixture", templateHash: "dist", date: "2026-11-02", version: 9,
    currentSegment: { product, type: "标准", phase: "起始", week: 2 },
    calendar: {
      pilot: true, managed: true, fridayRecovery: { ...slot }, policy: { product, reduced: false, schedule: spec.schedule },
      weekStart: "2026-11-02", weekEnd: "2026-11-08", through: "2026-11-08",
      published: walks.map((e, i) => ({ ...e, id: String(i) })), locked: [], drafts: [],
      exclusiveGroups: spec.schedule.exclusiveGroups, trainingOptions: spec.schedule.trainingOptions,
      recoveryOptions: spec.relax, stretchGuides: structuredClone(spec.stretches),
    },
  } as unknown as Schedule;
}

describe("普通活动只在当前已发布原时段看图", () => {
  it("核对唯一原号和时段，不借草稿、选修或已处理时段", () => {
    const { calendar } = fixture();
    calendar.drafts.push(stretch);
    expect(ordinaryStretchId(calendar, stretch)).toBeUndefined();
    const original = { ...stretch, id: "original" };
    calendar.published.push(original);
    const basis = structuredClone(calendar);
    expect(ordinaryStretchId(calendar, copy(original), basis)).toBe("original");
    // 中午的散步已经完成，不表示晚上另一个预约号的整套也已处理。
    const walked = structuredClone(calendar);
    walked.published[0].completed = true;
    expect(ordinaryStretchId(walked, copy(original))).toBe("original");
    for (const row of [undefined, elective, walks[0], { ...stretch, date: "2026-11-05" },
      { ...stretch, start: "20:01" }, { ...stretch, end: "20:21" }]) {
      expect(ordinaryStretchId(calendar, row)).toBeUndefined();
    }
    for (const patch of [{ id: "" }, elective, { completed: true }, { activityState: "started" as const },
      { activityState: "skipped" as const }]) {
      expect(ordinaryStretchId({ ...calendar, published: [{ ...original, ...patch }] }, stretch)).toBeUndefined();
    }
    expect(ordinaryStretchId({ ...calendar, protectedActivities: [original.id] }, stretch)).toBeUndefined();
    original.id = "reissued";
    expect(ordinaryStretchId(calendar, stretch, basis)).toBeUndefined();
    expect(ordinaryStretchId(calendar, stretch)).toBe("reissued");
    calendar.published.push({ ...original, id: "duplicate" });
    expect(ordinaryStretchId(calendar, stretch)).toBeUndefined();
  });

  it("无权、非试点、旧安排或当天受限，即使原时段一致也不提供图文入口", () => {
    const data = fixture();
    data.calendar.published.push({ ...stretch, id: "original" });
    expect(stretchPreview(data, date, false, "rest")).toBeDefined();
    expect(stretchPreview(data, date, true, "rest")).toBeUndefined();
    for (const patch of [{ pilot: false }, { paused: true }, { locked: [date] }, { staleDates: [date] },
      { stretchGuides: undefined }, { unknownFormalDates: [date] }]) {
      expect(stretchPreview({ ...data, calendar: { ...data.calendar, ...patch } }, date, false, "rest")).toBeUndefined();
    }
  });
});

describe("周五恢复选修是本人的独立选择", () => {
  it("只剩固定选修时不指向手机上不存在的改时按钮，仍有散步可调时保留原入口", () => {
    const data = fixture();
    data.date = date;
    const slots = data.calendar.published;
    slots.push({ ...elective, id: "friday" });
    expect(lockedReason(data, date)).toContain("调整未开始活动的时段");
    slots[0].completed = true;
    slots[1].activityState = "skipped";
    expect(lockedReason(data, date)).toContain("只跳过这次");
    expect(lockedReason(data, date)).not.toMatch(/调整未开始活动|10 分钟/);
    slots[2].activityState = "started";
    expect(lockedReason(data, date)).toContain("本人账号回原手机");
    expect(lockedReason(data, date)).not.toContain("只跳过这次");
  });

  it("据原安排显示，不擅改原时段，不自动处理冲突或过期条件", () => {
    const data = fixture(), before = structuredClone(data);
    const option = (current = walks) => fridayOption(data, date, current, false, []);
    expect(option()).toMatchObject({ item: elective, reason: undefined });
    expect(option()?.selected).toBeUndefined();
    expect(data).toEqual(before);
    expect(fridayOption(data, date, walks, false, [slot])?.reason).toContain("已保留");
    expect(fridayOption(data, date, walks, true, [])).toBeUndefined();
    expect(option([walks[0]])?.reason).toContain("保留");
    for (const row of [stretch, { ...stretch, relaxId: "ride" }, { date, kind: "empty" as const }]) {
      expect(option([...walks, row])).toBeUndefined();
      data.calendar.drafts = [row];
      expect(option()).toBeUndefined();
      data.calendar.drafts = [];
    }
    data.calendar.locked = [date];
    expect(option()).toBeUndefined();
    data.calendar.locked = [];
    data.calendar.stretchGuides!.rest!.steps[9].seconds = 120;
    expect(option()).toBeUndefined();
    data.calendar.stretchGuides = before.calendar.stretchGuides;
    data.currentSegment!.week = 3;
    expect(option()).toBeUndefined();
    data.currentSegment!.week = 2;
    delete data.calendar.fridayRecovery;
    expect(option()).toBeUndefined();
  });

  it("只在已核周五和固定时段保留选修入口，旧草稿和临时改时不能借用另一日的说明", () => {
    const data = fixture();
    const current = (row: CalendarEntry) => fridayOption(data, date, [...walks, row], false, []);
    expect(current(elective)?.selected).toEqual(elective);
    for (const patch of [{ date: "2026-11-04" }, { start: "19:59" }, { end: "20:21" },
      { relaxId: "walk" }, { start: undefined, end: undefined }]) expect(current({ ...elective, ...patch })).toBeUndefined();
    expect(fridayOption(data, date, [elective, elective], false, [])).toBeUndefined();
    data.calendar.drafts = [elective];
    expect(current(elective)?.selected).toEqual(elective);
    data.calendar.outdatedDraftDates = [date];
    expect(current(elective)).toBeUndefined();
    data.calendar.outdatedDraftDates = [];
    data.calendar.staleDates = [date];
    expect(current(elective)).toBeUndefined();
  });

  it("选修不能改时、批量换选或当作普通拉伸复制到下周", () => {
    const data = fixture(), cal = data.calendar, rows = [...walks, elective];
    const times = { start: "20:00", end: "20:20" };
    expect(timeIssues(rows, cal)).toEqual([]);
    expect(timeIssues([...walks, { ...elective, start: "20:01" }], cal)).not.toEqual([]);
    expect(activityChange(cal, date, rows, [], "change", "stretch", times).reason).toContain("选修");
    expect(activityChange(cal, date, rows, [], "replace", "ride", times).reason).toContain("选修");
    expect(activityChange(cal, date, rows, [], "remove", "stretch", times).reason).toContain("选修");
    cal.nextStart = "2026-11-09";
    cal.through = "2026-11-15";
    expect(reuseActivities(data, [date], () => [elective], [], []).options).toEqual([]);
    expect(weekCounts([date], () => rows)).toEqual({ days: 1, formal: 0, activities: 2, electives: 1, blank: 0 });
  });

  it("原件同名同时也不能认领选修，丢回执重读必须保留选修标识及原活动编号", () => {
    const data = fixture(), rows = [...walks, elective];
    const sent: CalendarReceipt = { ...data, action: "publish", entries: rows, templateHash: "dist", product };
    expect(copy(elective)).toEqual(elective);
    expect(sameEntries([stretch], [elective])).toBe(false);
    expect(requestedDay(sent, date)).toContain("全身拉伸 · 恢复选修");
    const read = fixture();
    read.calendar.published.push({ ...stretch, id: "s" });
    expect(verifiedDates(sent, read).size).toBe(0);
    read.calendar.published[2].elective = "full-stretch";
    expect([...verifiedDates(sent, read)]).toEqual([date]);
    read.calendar.published[0].id = "changed";
    expect(verifiedDates(sent, read).size).toBe(0);
    const saved = fixture();
    saved.calendar.drafts = [...walks, stretch];
    expect(verifiedDates({ ...sent, action: "save" }, saved).size).toBe(0);
    saved.calendar.drafts = rows;
    expect([...verifiedDates({ ...sent, action: "save" }, saved)]).toEqual([date]);
  });

  it("共用收尾按原项或替代切换名称、姿势和本段呼吸，不带入上一段的剂量", () => {
    const seq = fixture().calendar.stretchGuides!.rest!;
    const original = structuredClone(seq);
    const regular = closingPreview(seq, false)!;
    const standing = closingPreview(seq, true)!;
    expect(regular[0].label).toBe("猫牛式");
    expect(regular[0].text).toContain("四足跪姿");
    expect(standing[0].label).toBe("站姿猫牛式");
    expect(standing[0].text).toContain("双手扶长凳或桌沿、站着弯腰做");
    expect(standing[0].text).not.toMatch(/跪姿|固定物/);
    expect(regular[1]).toMatchObject({ label: "婴儿式", text: seq.steps[8].text });
    expect(standing[1]).toMatchObject({ label: "背阔肌拉伸", text: seq.steps[5].text });
    for (const [cat, relax] of [regular, standing]) {
      expect(cat.text).toContain("先塌腰抬头、再弓背低头");
      expect(cat.breathing).toContain("吸气塌腰抬头、呼气弓背低头");
      expect(relax.breathing).toContain("拉进去时呼气，停住时慢慢自然呼吸");
      expect(relax.breathing).not.toContain("猫牛式");
      expect(JSON.stringify([cat, relax])).not.toMatch(/照上一项|30 秒|seconds|每侧/);
    }
    expect(seq).toEqual(original);
    seq.steps[9].breathing = seq.steps[8].breathing;
    expect(closingPreview(seq, false)).toBeUndefined();
    expect(alternativePreview(seq)).toBeUndefined();
  });

  it("四处替代只改图文，原九项和收尾都核对背阔肌，不沿用跪姿与倒数", () => {
    const seq = fixture().calendar.stretchGuides!.rest!;
    const original = structuredClone(seq);
    const steps = alternativePreview(seq)!;
    expect(steps.map((s, i) => s.alternative ? i : -1).filter(i => i >= 0)).toEqual([3, 7, 8, 9]);
    expect(steps[3]).toMatchObject({ name: "髋屈肌 · 站姿弓步", alternative: "standing" });
    expect(steps[7]).toMatchObject({ name: "站姿穿针", alternative: "standing" });
    expect(steps[8]).toMatchObject({ text: seq.steps[5].text, alternative: "lat", perSide: false, seconds: 30 });
    expect(steps[9]).toMatchObject({ text: closingPreview(seq, true)![0].text, alternative: "ending", seconds: 240 });
    for (const step of steps.filter(s => s.alternative)) {
      expect(step.name + step.text).not.toMatch(/跪姿|婴儿式|四足|肩着地/);
      expect(step.breathing).toBeUndefined();
      expect(step.sideLabel).toBeUndefined();
    }
    expect(seq).toEqual(original);
    expect(alternativePreview({ ...seq, notes: [] })).toBeUndefined();
    expect(alternativePreview({ ...seq, notes: seq.notes.map(n => n.replace("扶长凳", "扶墙")) })).toBeUndefined();
  });

  it("复盘只有同日原件及对应结果才显示选修，不用普通拉伸的完成数替代", () => {
    const week = { product, start: "2026-11-02", end: "2026-11-08", age: "a18" };
    const row = { ...slot, relaxId: "stretch", status: "completed" as const };
    const cal = { managed: true, paused: false, formal: 4, completed: 3, recovery: 1, recoveryCompleted: 1,
      electiveCount: 1, electiveCompleted: 1 };
    const activity = { ...row, elective: "full-stretch" as const };
    const full = { ...cal, activities: [activity] };
    expect(reviewActivities(week, full)).toMatchObject([{ name: "全身拉伸 · 恢复选修", state: "已收到完成记录" }]);
    expect(reviewActivities(week, { ...cal, activities: [row] })).toEqual([]);
    expect(reviewActivities(week, { ...full, electiveCompleted: 0 })).toEqual([]);
    expect(reviewActivities(week, { ...cal, activities: [{ ...activity, date: "2026-11-05" }] })).toEqual([]);
    expect(reviewActivities(week, { ...cal, activities: [{ ...activity, status: "skipped" }], electiveCompleted: 0,
      recoveryCompleted: 0 })).toMatchObject([{ state: "已结束，未记完成" }]);
  });
});
