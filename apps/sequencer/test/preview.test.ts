import { buildTimeline, type Course } from "@yangxia/course-core";
import { describe, expect, it, vi } from "vitest";
import { previewCues, renderPreview, type Scene } from "../src/audio/preview.ts";
import { scheduleBreathRhythmPluck, scheduleCueSound, scheduleVoiceWaveform } from "../src/audio/sounds.ts";
import { VoiceBank } from "../src/audio/voice-bank.ts";
import { SAMPLE_RATE } from "../src/audio/voice-synth.ts";

// 只替代浏览器音频节点，内置语音波形和课程时间轴都走实际实现。
vi.mock("../src/audio/sounds.ts", () => ({
  createMasterChain: vi.fn(), scheduleBreathRhythmPluck: vi.fn(), scheduleCueSound: vi.fn(), scheduleVoiceWaveform: vi.fn(),
}));

const course: Course = {
  schema: "yangxia.course/1", id: "c_previewtest", name: "试听对照", age: "a18",
  source: { product: "18-39岁-纯徒手版", week: 1 },
  blocks: [{ kind: "sets", items: [{
    exercise: "squat", name: "徒手深蹲", mode: "reps", sets: 2, reps: 15,
    tempo: { start: "down", down: 2, up: 1 }, rest: 90, quote: ["样例"],
  }] }],
};
const bank = new VoiceBank("female", 60, () => 0.5);
const { events } = buildTimeline(course, {
  settings: { bpm: 60, countTiming: "on-up", breathLead: 2, breathAfter: "pluck", voiceEngine: "embedded", music: "none" },
  voiceDuration: bank.seconds,
});

function spoken(scene: Scene, sparse: boolean) {
  return previewCues(scene, sparse).filter(e => e.voice).map(e => [e.time, e.voice]);
}

describe("离线节奏试听", () => {
  it("休息 18 秒，9 句和 3 句都从原 90 秒休息的起点算", () => {
    const first = [[0, "休息 90 秒"], [2, "深吸气"], [4, "慢呼气"]];
    expect(spoken("rest", true)).toEqual(first);
    expect(spoken("rest", false)).toEqual([...first,
      [6, "深吸气"], [8, "慢呼气"], [10, "深吸气"], [12, "慢呼气"], [14, "深吸气"], [16, "慢呼气"],
    ]);
  });

  it("动作 24 秒，10 句和 5 句保留两次合读及第八次报数", () => {
    const first = [[0, "1，吸"], [2, "呼"], [3, "2，吸"], [5, "呼"]];
    expect(spoken("rep", true)).toEqual([...first, [21, "8"]]);
    expect(spoken("rep", false)).toEqual([...first, [6, "3"], [9, "4"], [12, "5"], [15, "6"], [18, "7"], [21, "8"]]);
  });

  for (const scene of ["rest", "rep"] as const) {
    const length = scene === "rest" ? 18 : 24;
    it(`${scene} 逐拍对齐样课，精简只减少人声，换气音方向和打点不变`, () => {
      const start = events.findIndex(e => e.state === (scene === "rest" ? "rest" : "action"));
      const original = events.slice(start, start + length).map(e => ({
        time: +(e.time - events[start].time).toFixed(6), voice: e.voice,
        cueType: e.cueType, voiceOffset: e.voiceOffset, voiceVolScale: e.voiceVolScale, breathPluck: e.breathPluck,
      }));
      expect(previewCues(scene, false)).toEqual(original);
      const sparse = previewCues(scene, true);
      expect(sparse).toHaveLength(length);
      const skipped = scene === "rest" ? [6, 8, 10, 12, 14, 16] : [6, 9, 12, 15, 18];
      expect(sparse).toEqual(original.map(cue => skipped.includes(cue.time) ? { ...cue, voice: null } : cue));
    });

    it(`${scene} 离线缓冲区严格定长，两版使用相同的波形、换气音与打点`, async () => {
      vi.stubGlobal("OfflineAudioContext", class {
        readonly length: number;
        readonly sampleRate: number;
        constructor(_channels: number, length: number, sampleRate: number) {
          this.length = length;
          this.sampleRate = sampleRate;
        }
        async startRendering() { return this; }
      });
      try {
        const render = async (sparse: boolean) => {
          vi.clearAllMocks();
          const buffer = await renderPreview(scene, sparse);
          expect(buffer.length).toBe(length * SAMPLE_RATE);
          expect(buffer.sampleRate).toBe(SAMPLE_RATE);
          const voices = vi.mocked(scheduleVoiceWaveform).mock.calls.map(([, , time, wave, gain]) => ({ time, wave, gain }));
          expect(voices).toHaveLength(spoken(scene, sparse).length);
          const ticks = vi.mocked(scheduleCueSound).mock.calls.map(call => call.slice(2));
          const breaths = vi.mocked(scheduleBreathRhythmPluck).mock.calls.map(call => call.slice(2));
          expect(ticks).toHaveLength(length);
          expect(breaths).toHaveLength(scene === "rest" ? 8 : 12);
          return { ticks, breaths, voices };
        };
        const full = await render(false);
        const sparse = await render(true);
        expect(sparse.ticks).toEqual(full.ticks);
        expect(sparse.breaths).toEqual(full.breaths);
        for (const { time, wave, gain } of sparse.voices) {
          const other = full.voices.find(v => v.time === time);
          expect(wave?.length).toBeGreaterThan(0);
          expect(wave).toBe(other?.wave);
          expect(gain).toBe(other?.gain);
        }
      } finally {
        vi.unstubAllGlobals();
      }
    });
  }
});
