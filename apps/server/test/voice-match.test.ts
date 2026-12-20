import { describe, it, expect } from "vitest";
import { exportCourse, type Course } from "@yangxia/course-core";
import { buildPlayerPlan } from "@yangxia/course-core/player";
import { fixtureManifest, fixturePlans, fixtureRules } from "../../../packages/course-core/test/helpers.ts";
import { matchVoiceWindow } from "../src/domain/voice-match.ts";
import { validateVoiceWav } from "../src/domain/voice-format.ts";
import { syntheticVoice } from "./voice-fixture.ts";

function sample(product = "18-39岁-居家版", day = "A", half = false, training = true) {
  const profile = { product, age: product.startsWith("18") ? "a18" : "a40",
    segments: [{ n: 1, type: "标准", product, week: 1, start: "2026-11-02", training }],
    progress: {}, conditions: {}, progressLog: [] };
  const r = exportCourse({ plans: fixturePlans(), rules: fixtureRules(), manifest: fixtureManifest(), profile, day,
    week: 1, half, ...(training ? { training: { keep: true, group: "training" as const } } : {}) });
  expect(r.course).toBeTruthy();
  return r.course!;
}

describe("自录讲解只占用核准的原时间窗", () => {
  it.each(["18-39岁-居家版", "18-39岁-纯徒手版", "40-64岁-居家版", "40-64岁-纯徒手版"])("%s", product => {
    const course = sample(product);
    const before = JSON.stringify(buildPlayerPlan(course));
    expect(matchVoiceWindow(course)).toMatchObject({ phaseGroup: "ex-0-explain", itemIndex: 0 });
    expect(JSON.stringify(buildPlayerPlan(course))).toEqual(before);
  });
  it("同名的 37 秒循环、半量和普通课不匹配", () => {
    const short = sample(undefined, "D");
    const beats = buildPlayerPlan(short).timeline.events.filter(e => e.state === "explain" && e.itemIndex === 0);
    expect(beats).toHaveLength(37);
    expect(matchVoiceWindow(short)).toBeNull();
    expect(matchVoiceWindow(sample(undefined, "A", true))).toBeNull();
    expect(matchVoiceWindow(sample(undefined, "A", false, false))).toBeNull();
  });
  it("级别、节奏、来源、分部、年龄、原文、提醒或时窗不同均拒绝", () => {
    const mutations: ((c: Course) => void)[] = [
      c => c.blocks[0].items[0].tempo!.down = 3, c => c.blocks[0].items[0].tempo!.bottom = 2,
      c => c.blocks[0].items[0].tempo!.start = "up", c => c.blocks[0].items[0].perSide = true,
      c => c.source.type = "减量", c => c.source.variant = "swap-test", c => c.source.week = 2,
      c => c.source.phase = "稳定", c => c.age = "a13", c => c.source.templates = "v0",
      c => c.coaching!.part = { n: 1, of: 2 }, c => c.edited = true, c => c.coaching!.training = undefined,
      c => c.coaching!.explain!.reminders = [], c => c.coaching!.explain!.reminders![0].at = "start",
      c => c.coaching!.explain!.charsPerSecond = 5, c => c.blocks[0].items[0].cues!.errors += "。",
    ];
    for (const mutate of mutations) {
      const c = sample();
      mutate(c);
      expect(matchVoiceWindow(c), String(mutate)).toBeNull();
    }
  });
  it("完整稿规范头和七个窗口严格校验，空段及最后一秒发声均拒绝", () => {
    const b = syntheticVoice();
    validateVoiceWav(b);
    expect(() => validateVoiceWav(b.subarray(0, -1))).toThrow();
    for (const off of [0, 4, 8, 12, 16, 20, 22, 24, 28, 32, 34, 36, 40, 44, 53, 54, 58, b.length - 1]) {
      b[off] ^= 1;
      expect(() => validateVoiceWav(b)).toThrow();
      b[off] ^= 1;
    }
    b.fill(0, 62 + 35 * 88200, 62 + 40 * 88200);
    expect(() => validateVoiceWav(b)).toThrow(/第 5 段/);
  });
});
