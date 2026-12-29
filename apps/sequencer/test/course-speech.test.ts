import { describe, expect, it } from "vitest";
import { settingsOf, type Course } from "@yangxia/course-core";
import { coursePreview } from "../src/audio/course-preview.ts";
import { type RenderInput } from "../src/audio/render.ts";
import { audibleTimeline, courseSpeech, eventWaveform, voiceCaption } from "../src/audio/utterances.ts";
import { VoiceBank } from "../src/audio/voice-bank.ts";
import { speechSummary } from "../src/ui/SpeechNotice.tsx";

function example(lead: number | "all" = "all") {
  const course: Course = {
    schema: "yangxia.course/1", id: "c_counts", name: "报数", age: "a18",
    source: { product: "18-39岁-居家版", week: 1 },
    coaching: { speech: "separate", prefs: { breathLead: lead, breathAfter: "pluck" } } as Course["coaching"],
    blocks: [{ kind: "sets", items: [{
      name: "徒手深蹲", exercise: "squat", mode: "reps", sets: 2, reps: 15,
      tempo: { start: "down", down: 2, up: 1 }, rest: 90, quote: ["合成"],
    }] }],
  };
  const bank = new VoiceBank("female", 60, () => 0.7);
  const settings = settingsOf(course, { preCountdown: false, music: "none" });
  const timeline = audibleTimeline(course, settings, bank);
  const input: RenderInput = { speech: courseSpeech(course), timeline, settings, bank, timedPluckOnly: false };
  return { course, bank, input, settings, timeline };
}

describe("本课试听、录音与导出窗口", () => {
  it("前四次用真实排程，旧版同一课段，不更改原课、选择或时间轴", () => {
    const { course, input, timeline } = example();
    const before = structuredClone({ course, timeline });
    const old = coursePreview(course, input, true)!;
    const current = coursePreview(course, input, false)!;
    expect(old.input.timeline.totalDuration).toBeCloseTo(current.input.timeline.totalDuration);
    expect(current.input.timeline.events).toHaveLength(12);
    expect(old.input.timeline.events[0].voice).toBe("1，吸");
    expect(current.input.timeline.events[0]).toMatchObject({ voice: "吸", screenCount: 1 });
    expect(current.input.timeline.events.map(e => e.voice)).toEqual(Array(4).fill(["吸", null, "呼"]).flat());
    expect(current.input.timeline.events.some(e => e.voice2)).toBe(false);
    expect({ course, timeline }).toEqual(before);
    expect(coursePreview(course, { ...input, speech: undefined }, true)).toBeNull();
  });
  it("领呼时延续拍也不显示数字口播，空白不挂旧词", () => {
    const { input, timeline } = example();
    const t = timeline.events[0].time;
    expect(voiceCaption(input, 0, t + .1)).toBe("吸");
    expect(voiceCaption(input, 0, t + .4)).toBe("");
    expect(voiceCaption(input, 1, t + 1.2)).toBe("");
    expect(voiceCaption(input, 1, t + 1.4)).toBe("");
    expect(voiceCaption(input, 2, t + 2.1)).toBe("呼");
  });
  it("普通课组尾真人分段按窗口独立回退，不截字或吞掉末次数字", () => {
    const { bank, course, settings } = example(0);
    const timeline = audibleTimeline(course, { ...settings, countTiming: "on-rep" }, bank);
    const input = { timeline, bank, speech: courseSpeech(course) };
    const long = new Float32Array(44100 * 3).fill(.32);
    const short = new Float32Array(12000).fill(.24);
    const i = timeline.events.findIndex(e => e.voice2?.text === "本组完成");
    const e = timeline.events[i];
    expect(e.voice).toBe("15");
    expect(e.voice2?.tokens).toEqual(["本组完成"]);
    bank.custom.set("15", long);
    bank.custom.set("本组完成", short);
    bank.clearPhraseCache();
    expect(eventWaveform(input, e)?.length).toBeCloseTo(bank.builtinSeconds("15") * 44100);
    expect(eventWaveform(input, e, true)).toBe(short);
    expect(voiceCaption(input, i, e.time + .1)).toBe("15");
    expect(voiceCaption(input, i, e.time + e.voice2!.delay + .1)).toBe("本组完成");
    expect(bank.own("15")).toBe(long);
    bank.custom.set("15", short);
    bank.custom.set("本组完成", long);
    bank.clearPhraseCache();
    expect(eventWaveform(input, e)).toBe(short);
    expect(eventWaveform(input, e, true)?.length).toBe(bank.token("本组完成").length);
    expect(bank.own("本组完成")).toBe(long);
  });
  it.each([
    ["哑铃肩推", "db-shoulder-press", 3],
    ["侧平举", "lateral-raise", 2],
  ] as const)("%s 末次首拍不能借用组尾留白，下一拍仍有吸气", (name, exercise, down) => {
    const { course, settings, bank } = example();
    course.coaching!.training = true;
    Object.assign(course.blocks[0].items[0], { name, exercise, tempo: { start: "up", up: 1, down } });
    const long = new Float32Array(44100 * 1.5).fill(.3);
    const short = new Float32Array(44100 * .4).fill(.2);
    bank.custom.set("呼", long);
    bank.custom.set("吸", short);
    bank.custom.set("本组完成", long);
    const timeline = audibleTimeline(course, { ...settings, countTiming: "on-rep" }, bank);
    const input = { timeline, bank, speech: courseSpeech(course) };
    const { events } = timeline;
    const starts = events.filter(e => e.isSetFinalRep && e.cueType === "up");
    expect(starts).toHaveLength(2);
    for (const first of starts) {
      const i = events.indexOf(first);
      const next = events[i + 1];
      expect(first.voice).toBe("呼");
      expect(next.voice).toBe("吸");
      expect(next.time - first.time).toBeCloseTo(1);
      expect(eventWaveform(input, first)?.length).toBe(bank.token("呼").length);
      expect(eventWaveform(input, next)).toBe(short);
      expect(voiceCaption(input, i, first.time + .9)).toBe("");
      expect(voiceCaption(input, i + 1, next.time + .1)).toBe("吸");
    }
    expect(bank.own("呼")).toBe(long);
    // 真正的组间结束拍有原留白。全程领呼时只保留组末词。
    const single = audibleTimeline(course, settings, bank);
    const closing = single.events.find(e => e.isSetFinalRep && e.cueType === "rep")!;
    expect(closing.voice).toBe("本组完成");
    expect(eventWaveform({ ...input, timeline: single }, closing)).toBe(long);
    const final = events.find(e => e.voice === "本组完成")!;
    expect(final.screenCount).toBe(15);
    expect(final.voice2).toBeUndefined();
    expect(eventWaveform(input, final)).toBe(long);
    expect(bank.own("本组完成")).toBe(long);
  });

  it("报数说明取真实排程，分侧时各自重置，原模板默认和明确选择不同", () => {
    const { course, settings, bank } = example(2);
    course.blocks[0].items[0].perSide = true;
    const tl = audibleTimeline(course, { ...settings, countTiming: "on-rep" }, bank);
    expect(tl.events.filter(e => e.screenCount).map(e => e.screenCount)).toEqual([1, 2, 1, 2, 1, 2, 1, 2]);
    expect(speechSummary(tl, settings, "separate")).toContain("从第 3 次");
    expect(speechSummary(tl, { ...settings, voiceBake: false }, "separate")).toContain("已关闭");
    expect(speechSummary(tl, settings, "digits")).toContain("只念数字");
  });
});
