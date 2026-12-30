// 只核对当前播放器、视频共用的帧入口和实收口令。预览图不作为新的自动动图片段。
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  PlayedSets, courseClips, liveFrame, setsDoneFromPlayed, settingsOf, spanAt, validateCourse,
  type Course, type MotionClip, type PlaybackSettings, type Timeline,
} from "@yangxia/course-core";
import { buildPlayerPlan } from "@yangxia/course-core/player";
import { effectivePluck, missingBreathCue } from "../src/audio/render.ts";
import { audibleTimeline, courseSpeech, voiceCaption } from "../src/audio/utterances.ts";
import { VoiceBank } from "../src/audio/voice-bank.ts";
import { exportSrt } from "../src/export/exporters.ts";
import { hudFigure } from "../src/figure/hud.ts";
import type { FigurePlayer } from "../src/figure/player.ts";

function sample(): Course {
  return JSON.parse(readFileSync(new URL("../../../contracts/fixtures/courses/alternating.json", import.meta.url), "utf8"));
}

const settings = { preCountdown: false, music: "none", countTiming: "on-rep" } as const;
function render(c: Course, patch: Partial<PlaybackSettings> = {}) {
  const bank = new VoiceBank("female", 60, () => 0.7);
  const effective = settingsOf(c, { ...settings, ...patch });
  const speech = courseSpeech(c);
  return { timeline: audibleTimeline(c, effective, bank, speech), bank, speech, settings: effective,
    timedPluckOnly: c.coaching?.timedFloor === "pluck" };
}

const group = (t: Timeline, n = 1) => t.events.filter(e => e.phaseGroup === "ex-0-set-" + n);
const fake: MotionClip = { exercises: ["dead-bug"], frames: 60, dur: 4, w: 1, h: 1,
  phases: { up: [0, 30], down: [30, 30] } };

describe("只读示意与跟练分开", () => {
  it("旧包及新课都不能靠同名片段给交替动作开自动跟拍", () => {
    const c = sample();
    const clips = { "dead-bug": fake };
    for (const speech of [undefined, "digits", "separate"] as const) {
      if (speech) c.coaching = { speech };
      const { timeline } = render(c);
      const player = { frame: vi.fn() };
      expect(courseClips(c, clips)).toEqual([]);
      for (const t of [0, ...timeline.motion.flatMap(s => [s.start, (s.start + s.end) / 2, s.end])])
        expect(hudFigure(c, timeline, clips, player as unknown as FigurePlayer, t)).toBeNull();
      expect(player.frame).not.toHaveBeenCalled();
    }
    expect(validateCourse(c).course).not.toBeNull();
    c.blocks[0].items[0].figure = "dead-bug";
    expect(validateCourse(c).course).toBeNull();
  });

  for (const first of ["rightLeg", "leftLeg"] as const) {
    for (const countTiming of ["on-up", "on-rep"] as const) {
      it(first + " · " + countTiming + " 在伸收、换侧、组末与下一组按当前侧显示，保留报数归属", async () => {
        const c = sample();
        if (first === "leftLeg") {
          c.age = "a13";
          c.source.product = "13-17岁-纯徒手版";
          c.blocks[0].items[0].alternate = { first };
        }
        c.coaching = { speech: "digits" };
        const a = first === "rightLeg" ? "右腿配左手" : "左腿配右手";
        const b = first === "rightLeg" ? "左腿配右手" : "右腿配左手";
        const input = render(c, { countTiming });
        const tl = input.timeline;
        const phone = buildPlayerPlan(c, { ...settings, countTiming }).timeline;
        const srt = await exportSrt(tl).text();
        const count = countTiming === "on-up" ? "2" : "1";
        expect(srt).toContain(b + " · 伸出呼气");
        expect(srt).toContain(a + " · 收回吸气");
        for (const t of [tl, phone]) {
          const rows = group(t);
          const base = rows[0].time;
          const flip = rows[4];
          expect(flip.time - base).toBeCloseTo(4);
          expect(flip).toMatchObject({ voice: count, view: { side: b, tempo: "up" } });
          expect(group(t, 2)[0].view.side).toBe(a);
          // 以 WebM 的 60 fps 采样。即使反向定位，下一帧也不能沿用上次视角或读出的序号。
          for (const [boundary, from, to, before, after] of [[4, a, b, "down", "up"], [2, a, a, "up", "down"]] as const) {
            const at = Math.ceil((base + boundary) * 60 - 1e-7);
            for (const f of [at + 1, at - 1, at]) {
              const seconds = f / 60;
              const i = t.events.findLastIndex(e => e.time <= seconds);
              const side = f < at ? from : to;
              const phase = f < at ? before : after;
              expect(t.events[i].view).toMatchObject({ side, tempo: phase });
              expect(liveFrame(c, t, i, seconds).sub).toContain(side);
              expect(spanAt(t.motion, seconds)).toMatchObject({ kind: "phase", phase, itemIndex: 0 });
            }
          }
          const clock = new PlayedSets(t.events);
          const end = rows.at(-1)!;
          expect(end.view.done).toBe(true);
          expect(setsDoneFromPlayed(t.events, clock.finish(end.time - 1 / 60))).toEqual({});
          expect(setsDoneFromPlayed(t.events, clock.finish(end.time))).toEqual({ 0: 1 });
        }
        const flip = group(tl)[4];
        expect(voiceCaption(input, tl.events.indexOf(flip), flip.time + .01)).toBe(count);
      });
    }
  }

  it("领呼中的数字只显示，训练及关人声保留原方向，不另开示意节拍", () => {
    const c = sample();
    c.coaching = { speech: "separate", floor: "pluck", prefs: { breathLead: 2, breathAfter: "pluck" } };
    const first = group(render(c).timeline);
    expect(first[4]).toMatchObject({ voice: "呼", screenCount: 1, view: { side: "左腿配右手" } });
    expect(first[8]).toMatchObject({ voice: null, screenCount: 2, view: { side: "右腿配左手" } });
    expect(first[12].voice).toBe("3");
    c.coaching = { ...c.coaching, training: true, prefs: { breathLead: "all" } };
    const guided = group(render(c).timeline);
    expect(guided.some(e => e.voice2 || /\d/.test(e.voice ?? ""))).toBe(false);
    expect(guided.filter(e => e.screenCount)).toHaveLength(24);
    const silent = render(c, { voiceBake: false, breathAfter: "quiet" });
    const cues = group(silent.timeline).map(e => effectivePluck(e, silent)?.direction).filter(Boolean);
    expect(cues).toEqual(Array(24).fill(["exhale", "inhale"]).flat());
    expect(group(silent.timeline).some(e => missingBreathCue(e, silent, true))).toBe(false);
  });

  it("手动卡和文字另做项不插入声音、图段、时长、字幕或组数", async () => {
    const c = sample();
    const original = render(c).timeline;
    c.coaching = { manualAlternate: {
      exercise: "shoulder-tap", name: "平板肩点·标准", at: 1, level: 2, sets: 1, reps: 10, rest: 60,
      cues: { how: "示例", points: "放稳", errors: "示例", force: "示例", breath: "停一下" }, quote: ["示例"],
    } };
    c.offlineFollow = [{ name: "俯卧 YTW", at: 1, reason: "本部分播放结束后 · 另做" }];
    const current = render(c).timeline;
    expect(current).toEqual(original);
    expect(await exportSrt(current).text()).toBe(await exportSrt(original).text());
    expect(setsDoneFromPlayed(current.events, current.events.keys())).toEqual({ 0: 2 });
  });
});
