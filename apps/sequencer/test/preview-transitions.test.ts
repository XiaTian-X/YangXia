import { readFileSync } from "node:fs";
import { buildTimeline, type Course } from "@yangxia/course-core";
import { describe, expect, it, vi } from "vitest";
import { previewCues, previewDuration } from "../src/audio/preview.ts";
import { VoiceBank } from "../src/audio/voice-bank.ts";
import { SAMPLE_RATE } from "../src/audio/voice-synth.ts";

// 这份普通 A 日节选同时包含 E04（深蹲换分腿蹲）和 E08（臀桥换靠墙静蹲）。
// 只在测试里读样课，试听页不依赖载入的课程或用户设置。
const fixture = new URL("../../../contracts/fixtures/courses/ok-a18-home-w1-a.json", import.meta.url);
const course: Course = JSON.parse(readFileSync(fixture, "utf8"));
const bank = new VoiceBank("female", 60, () => 0.5);
const { events } = buildTimeline(course, {
  settings: { bpm: 60, countTiming: "on-up", breathLead: 2, breathAfter: "pluck", voiceEngine: "embedded", music: "none" },
  voiceDuration: bank.seconds,
});

describe("换项休息试听", () => {
  for (const [seconds, id, count] of [[60, "ex-2-rest-2", 32], [90, "ex-0-rest-2", 47]] as const) {
    it(`${seconds} 秒全程版逐拍对齐原课，直到下一项首拍前`, () => {
      const start = events.findIndex(e => e.phaseGroup === id);
      const end = events.findIndex((e, i) => i > start && e.state === "action");
      expect(start).toBeGreaterThan(0);
      expect(end).toBeGreaterThan(start);
      const original = events.slice(start, end).map(e => ({
        time: +(e.time - events[start].time).toFixed(6), voice: e.voice,
        cueType: e.cueType, voiceOffset: e.voiceOffset, voiceVolScale: e.voiceVolScale, breathPluck: e.breathPluck,
      }));
      const full = previewCues("rest", false, seconds);
      expect(full).toEqual(original);
      expect(full.filter(cue => cue.voice)).toHaveLength(count);
      expect(previewDuration("rest", seconds)).toBeCloseTo(events[end].time - events[start].time, 6);
    });

    it(`${seconds} 秒精简版只减人声，保留全部换气音、准备、倒数和开始`, () => {
      const full = previewCues("rest", false, seconds);
      const sparse = previewCues("rest", true, seconds);
      expect(sparse).toEqual(full.map(cue => cue.breathPluck && cue.time > 4 ? { ...cue, voice: null } : cue));
      expect(sparse.filter(cue => cue.breathPluck)).toHaveLength(count - 6);
      const spoken = sparse.filter(cue => cue.voice);
      expect(spoken.map(cue => [cue.time, cue.voice])).toEqual([
        [0, `休息 ${seconds} 秒`], [2, "深吸气"], [4, "慢呼气"], [seconds - 6, "准备下一项"],
        [seconds - 3, "3"], [seconds - 1.92, "2"], [seconds - 0.84, "1"], [seconds + 0.24, "开始"],
      ]);
      const duration = previewDuration("rest", seconds);
      expect(duration).toBeCloseTo(seconds + 1.84, 6);
      for (const [i, cue] of spoken.entries()) {
        const spokenSeconds = bank.seconds(cue.voice!);
        expect(spokenSeconds).toBeGreaterThan(0);
        expect(cue.time + cue.voiceOffset + spokenSeconds).toBeLessThan(spoken[i + 1]?.time ?? duration);
      }
    });
  }

  it("较长的开始口令完整播完，不改变试听落点或旧短片时长", () => {
    const original = VoiceBank.prototype.phrase;
    const longer = vi.spyOn(VoiceBank.prototype, "phrase").mockImplementation(function (this: VoiceBank, text) {
      return text === "开始" ? new Float32Array(2 * SAMPLE_RATE) : original.call(this, text);
    });
    try {
      expect(previewDuration("rest", 60)).toBeGreaterThanOrEqual(62.24);
      expect(previewCues("rest", true, 60).find(c => c.voice === "开始")?.time).toBeCloseTo(60.24, 6);
      expect(previewDuration("rest")).toBe(18);
      expect(previewDuration("rep")).toBe(24);
    } finally {
      longer.mockRestore();
    }
  });
});
