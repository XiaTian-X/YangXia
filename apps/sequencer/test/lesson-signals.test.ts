import { readFileSync } from "node:fs";
import { buildTimeline, canSpeak, PlayedSets, settingsOf, type Course, type TimelineEvent } from "@yangxia/course-core";
import { describe, expect, it } from "vitest";
import { lessonReading } from "../src/live/view.ts";

const path = new URL("../../../contracts/fixtures/courses/ok-a18-home-w1-a.json", import.meta.url);
const source: Course = JSON.parse(readFileSync(path, "utf8"));
const [squat, , , timed] = source.blocks[0].items;
const breathing = { text: "教学正文", posture: "姿势", count: 6, inhale: 4, exhale: 6, reminders: [{ id: "one", text: "练习提醒" }] };

function signal(e: TimelineEvent) {
  if (e.breathPluck) return e.breathPluck.direction;
  if (!e.voice || !canSpeak(e.voice)) return null;
  return e.voice.endsWith("吸") ? "inhale" : e.voice.endsWith("呼") ? "exhale" : null;
}

describe("独立试听和阅读保留原训练时间轴", () => {
  it("读原文不消费首拍。原课的十二次相位起点在两种人声设置下方向一致", () => {
    const course: Course = { ...source, coaching: { training: true, breathing } };
    for (const voiceBake of [true, false]) {
      const { events } = buildTimeline(course, { settings: settingsOf(course, { voiceBake }) });
      const practice = events.filter(e => e.state === "breathing");
      const initial = structuredClone(practice);
      expect(lessonReading(course, { mode: "breathing", itemIndex: 0 })?.reminders).toEqual(["练习提醒"]);
      expect(practice).toEqual(initial);
      expect(practice).toHaveLength(60);
      expect(practice[0].narration).toBe("教学正文练习提醒");
      for (const [i, e] of practice.entries()) {
        expect(e.time - practice[0].time).toBeCloseTo(i, 6);
        expect(signal(e)).toBe(i % 10 === 0 ? "inhale" : i % 10 === 4 ? "exhale" : null);
        expect(e.breathPluck && e.voice).toBeFalsy();
      }
    }
  });

  it("全局与仅计时下限分别核对每个换气点，不把普通打点当换气", () => {
    for (const byTime of [true, false]) {
      const item = byTime ? timed : squat;
      const course: Course = {
        ...source, blocks: [{ kind: "sets", items: [{ ...item, sets: 1 }] }],
        coaching: byTime ? { timedFloor: "pluck" } : { floor: "pluck" },
      };
      const settings = settingsOf(course, { breathLead: 2, breathAfter: "quiet", voiceBake: true });
      const { events } = buildTimeline(course, { settings });
      const beats = events.filter(e => e.state === "action" && !e.view.done);
      expect(beats).toHaveLength(byTime ? 30 : 45);
      for (const [i, e] of beats.entries()) {
        const direction = byTime ? ["exhale", null, "inhale", null][i % 4] : ["inhale", null, "exhale"][i % 3];
        expect(signal(e)).toBe(direction);
      }
    }
  });

  it("拆分或有另做项目时，末次报数不提前计组，跳段也不重记", () => {
    for (const countTiming of ["on-up", "on-rep"] as const) {
      const course: Course = {
        ...source, blocks: [{ kind: "sets", items: [{ ...squat, sets: 1 }] }],
        coaching: { part: { n: 1, of: 2 } }, offlineFollow: [{ at: 1, name: "另做样例", reason: "只读" }],
      };
      const { events } = buildTimeline(course, { settings: settingsOf(course, { countTiming }) });
      const first = events.findIndex(e => e.state === "action");
      const last = events.findIndex(e => e.isSetFinalRep && e.cueType === "rep");
      const end = events[last];
      expect(end.time - events[first].time).toBeCloseTo(44, 6);
      expect(end.beatDur).toBe(1);
      const played = new PlayedSets(events);
      expect(played.finish(end.time + 0.5).size).toBe(0);
      expect([...played.finish(end.time + 1)]).toEqual([last]);
      played.jump(end.time + 1, first);
      expect([...played.finish(end.time + 1)]).toEqual([last]);
      const skipped = new PlayedSets(events);
      skipped.jump(end.time + 0.5, events.length);
      expect(skipped.finish(end.time + 1).size).toBe(0);
    }
  });
});
