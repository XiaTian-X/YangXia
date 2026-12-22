import { buildSrt, buildTimeline, settingsOf, type TimelineEvent } from "@yangxia/course-core";
import { describe, expect, it } from "vitest";
import { timedCourse } from "../e2e/timed-course.ts";
import { effectivePluck, missingBreathCue } from "../src/audio/render.ts";

const course = timedCourse();
const muted = { timedPluckOnly: true, settings: settingsOf(course, { voiceBake: false }) };
const source = buildTimeline(course, muted);
const inhale = source.events.find(e => e.view.lead && e.view.breath === "inhale")!;

describe("计时动作关人声时保留换气方向", () => {
  it("只在原来靠人声的 2、4 秒加一次，不写回时间轴、设置和字幕", () => {
    const before = structuredClone({ source, muted });
    const events = source.events.filter(e => e.isTimedMode && !e.view.done);
    expect(events).toHaveLength(30);
    const added: number[] = [];
    for (const [i, e] of events.entries()) {
      const signal = effectivePluck(e, muted);
      expect(signal?.direction).toBe(["exhale", undefined, "inhale", undefined][i % 4]);
      if (signal && !e.breathPluck) added.push(i);
      expect(missingBreathCue(e, muted, false)).toBe(false);
    }
    expect(added).toEqual([2, 4]);
    expect({ source, muted }).toEqual(before);
    expect(buildSrt(source.events, source.totalDuration)).toEqual(buildSrt(before.source.events, before.source.totalDuration));
  });

  it.each([0.4, 1.2])("全程领读，数字和方向合读耗时 %s 秒", duration => {
    const settings = settingsOf(course, { voiceBake: false, breathLead: "all", breathVolume: 15 });
    const input = { ...muted, settings };
    const audible = { ...muted, settings: { ...settings, voiceBake: true } };
    const { events } = buildTimeline(course, { settings, voiceDuration: () => duration });
    const action = events.filter(e => e.isTimedMode && !e.view.done);
    expect(action[0].voice).toBe("30秒");
    expect(action[0].breathPluck?.direction).toBe("exhale");
    expect(action[26].view.lead).toBe(duration < 1);
    expect(action[28].view.lead).toBe(duration < 1);
    for (const [second, e] of action.entries()) {
      const signal = effectivePluck(e, input);
      if (e.breathPluck) expect(signal).toBe(e.breathPluck);
      expect(signal?.direction).toBe(["exhale", undefined, "inhale", undefined][second % 4]);
      expect(effectivePluck(e, audible)).toBe(e.breathPluck);
    }
  });

  it("两组左右各 9 秒，换边、收尾、按次及休息拍不增补", () => {
    const mixed = timedCourse({ duration: 9 });
    Object.assign(mixed.blocks[0].items[0], { sets: 2, perSide: true, rest: 10 });
    mixed.blocks[0].items.push({ exercise: "squat", name: "按次样例", mode: "reps", sets: 1,
      reps: 3, tempo: { start: "down", down: 2, up: 1 }, rest: 0, quote: ["样例"] });
    const { events } = buildTimeline(mixed, muted);
    const changed = events.filter(e => effectivePluck(e, muted) !== e.breathPluck);
    expect(changed.map(e => e.view.secLeft)).toEqual([7, 5, 7, 5, 7, 5, 7, 5]);
  });

  it("有提示音优先用原音；缺少方向继续告警；未知下限、正文、非领呼或结束不补", () => {
    const gap = { ...inhale, view: { ...inhale.view, breath: null } };
    expect(effectivePluck(gap, muted)).toBeNull();
    expect(missingBreathCue(gap, muted, false)).toBe(true);
    const original = { direction: "exhale", isRestPhase: false } as const;
    expect(effectivePluck({ ...inhale, breathPluck: original }, muted)).toBe(original);
    const optional = { ...muted, timedPluckOnly: false };
    expect(effectivePluck(inhale, optional)).toBeNull();
    expect(missingBreathCue(inhale, optional, false)).toBe(false);
    expect(missingBreathCue(inhale, optional, true)).toBe(true);
    const unchanged: TimelineEvent[] = [
      { ...inhale, state: "explain" }, { ...inhale, isTimedMode: false },
      { ...inhale, view: { ...inhale.view, done: true } }, { ...inhale, view: { ...inhale.view, lead: false } },
    ];
    for (const e of unchanged) expect(effectivePluck(e, muted)).toBeNull();
  });
});
