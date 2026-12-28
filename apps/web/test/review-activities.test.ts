import { describe, expect, it } from "vitest";
import { reviewActivities } from "../src/pages/review-activities.ts";
import type { ReviewFormResponse } from "../src/types.ts";

const week = { product: "18-39岁-居家版", age: "a18", start: "2026-11-02", end: "2026-11-08" };
const date = "2026-11-04";
const lunch = { date, relaxId: "lunch", start: "12:40", end: "12:55", status: "completed" as const };
const calendar: ReviewFormResponse["calendar"] = {
  managed: true, paused: false, formal: 4, completed: 2, recovery: 4, recoveryCompleted: 2,
  activities: [
    { date, relaxId: "stretch", start: "20:35", end: "20:47", status: "skipped" },
    { date, relaxId: "mindful", start: "20:00", end: "20:20", status: "completed" },
    { date: "2026-11-05", relaxId: "walk", start: "20:00", end: "20:15", status: "started" },
    lunch,
  ],
};

describe("周复盘按原周时段核对活动", () => {
  it("一天午晚两项单列，结束不当作完成，已开始不猜结果，不改原件", () => {
    const before = structuredClone(calendar);
    expect(reviewActivities(week, calendar)).toMatchObject([
      { when: "11/04 12:40–12:55", name: "午餐后散步", state: "已收到完成记录" },
      { when: "11/04 20:00–20:20", name: "晚餐后正念散步", state: "已收到完成记录" },
      { name: "全身拉伸", state: "已结束，未记完成" },
      { name: "晚餐后散步", state: "已开始，结果待核对", status: "started" },
    ]);
    expect(calendar).toEqual(before);
  });

  it("记录只认收到的状态，不把别的完成推给同一时段；缺明细按旧端只看合计", () => {
    const latest = { ...calendar, recovery: 1, recoveryCompleted: 1 };
    expect(reviewActivities(week, { ...latest, activities: [{ ...lunch, status: "scheduled" }] }))
      .toMatchObject([{ state: "这次尚未核实完成" }]);
    expect(reviewActivities(week, { ...calendar, activities: undefined })).toEqual([]);
    expect(reviewActivities(week, { ...calendar, activities: [lunch] })).toEqual([]);
  });

  it("依档案当地日期区分今天和往日，不能把昨天已开始的项目引向今天办结", () => {
    const day = "2026-11-05";
    const mixed = { ...calendar, recovery: 3, recoveryCompleted: 0, activities: [
      { ...lunch, status: "started" as const },
      { ...lunch, date: day, status: "started" as const },
      { ...lunch, date: "2026-11-06", status: "scheduled" as const },
    ] };
    expect(reviewActivities(week, mixed, day)).toMatchObject([
      { today: false, past: true }, { today: true, past: false }, { state: "已安排" },
    ]);
    expect(reviewActivities(week, mixed, "2026-11-09")).toMatchObject([
      { today: false, past: true }, { today: false, past: true }, { state: "这次尚未核实完成" },
    ]);
    for (const unknown of [undefined, "2026-11-32"])
      expect(reviewActivities(week, mixed, unknown)?.some(row => row.today || row.past)).toBe(false);
  });

  it("不展示周外、错时、重复或未开放的明细，其他人群不沿用成人提示", () => {
    const one = { ...calendar, recovery: 1 };
    for (const patch of [{ date: "2026-11-09" }, { start: "12:56" }, { relaxId: "morning" }, { relaxId: "constructor" }]) {
      expect(reviewActivities(week, { ...one, activities: [{ ...lunch, ...patch }] })).toEqual([]);
    }
    expect(reviewActivities(week, { ...calendar, recovery: 2, activities: [lunch, { ...lunch, status: "scheduled" }] })).toEqual([]);
    expect(reviewActivities(week, { ...calendar, managed: false })).toBeNull();
    expect(reviewActivities({ ...week, age: "a13" }, calendar)).toBeNull();
    expect(reviewActivities({ ...week, seniorSwitch: true }, calendar)).toBeNull();
    expect(reviewActivities({ ...week, product: "18-39岁-健身房版" }, calendar)).toBeNull();
    expect(reviewActivities({ ...week, age: "a40", product: "40-64岁-纯徒手版（稳定期）" }, calendar)).toHaveLength(4);
  });
});
