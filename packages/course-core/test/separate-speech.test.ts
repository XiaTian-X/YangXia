import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { buildTimeline, voiceTokens, type Course, type TimelineEvent, type TimelineOptions } from "../src/index.ts";
import { okCourse } from "./helpers.ts";

const home = okCourse("ok-a18-home-w1-a.json");
const pcm = JSON.parse(readFileSync(new URL("../../../apps/android/app/src/main/assets/audio/audio_manifest.json", import.meta.url), "utf8"));
function offline(text: string) {
  const tokens = voiceTokens(text)!;
  return (tokens.reduce((n, w) => n + pcm.entries["tok:" + w].lengthSamples, 0) -
    Math.round(pcm.sampleRate * .012) * (tokens.length - 1)) / pcm.sampleRate;
}
function demo(speech: "digits" | "separate", training = false): Course {
  const base = { speech, ...(training ? { training: true as const, prefs: { breathLead: "all" as const, breathAfter: "pluck" as const } } : { floor: "pluck" as const }) };
  return { ...structuredClone(home), coaching: base };
}
function plan(c: Course, settings: TimelineOptions["settings"] = {}, opt: TimelineOptions = {}) {
  return buildTimeline(c, { settings, speechDuration: offline, ...opt });
}
const actions = (c: Course, settings?: TimelineOptions["settings"], opt?: TimelineOptions) =>
  plan(c, settings, opt).events.filter(e => e.state === "action");
const timing = (ev: TimelineEvent) => [ev.time, ev.beatDur, ev.itemIndex, ev.cueType, ev.isLastThree, ev.isSetFinalRep,
  ev.isCountJumpBeat, ev.dotIdx, ev.view.rep, ev.view.side, ev.view.breath, ev.srtText, ev.phaseGroup, ev.setProgress];

describe("领呼期间不念次数", () => {
  it("旧课、旧版基准不靠设置猜新版", () => {
    expect(plan(home, {}, { speech: "digits" })).toEqual(buildTimeline(home));
    expect(plan(demo("digits"), {}, { legacy: true })).toEqual(buildTimeline({ ...home, coaching: { floor: "pluck" } }, { legacy: true }));
  });
  for (const countTiming of ["on-up", "on-rep"] as const) {
    for (const speech of ["digits", "separate"] as const) {
      it(countTiming + speech + " 原画面、按次、组末、运动轨迹、休息和总时长不变", () => {
        const c = demo(speech, speech === "separate");
        const current = plan(c, { countTiming });
        const { speech: _, ...co } = { speech, ...c.coaching };
        const original = plan({ ...c, coaching: co }, { countTiming });
        expect(current.totalDuration).toBe(original.totalDuration);
        expect(current.stages).toEqual(original.stages);
        expect(current.motion).toEqual(original.motion);
        expect(current.events.map(timing)).toEqual(original.events.map(timing));
        expect(current.events.filter(e => e.state !== "action")).toEqual(original.events.filter(e => e.state !== "action"));
        for (const [i, e] of current.events.entries()) {
          expect(e.voice ?? "").not.toMatch(/^\d+，[吸呼]/);
          if (!e.voice2) continue;
          expect(e.voice2.text).toBe("本组完成");
          expect(e.voice2.tokens).toEqual(voiceTokens(e.voice2.text));
          expect(e.voice2.delay).toBeLessThanOrEqual(1);
          expect(e.voice2.delay).toBeGreaterThan(offline(e.voice!));
          expect(e.voice2.delay + offline(e.voice2.text)).toBeLessThan((current.events[i + 1]?.time ?? current.totalDuration) - e.time);
        }
      });
    }
  }
  it("普通随课前两次仅响方向，第三次可安静；只指定显式次数时按来源区分 0、2", () => {
    const c = demo("digits");
    c.coaching!.floor = undefined;
    const settings = { breathAfter: "quiet" as const };
    const e = actions(c, settings);
    expect(e.slice(0,9).map(v=>v.voice)).toEqual(["1", null, null, "2", null, null, "3", null, null]);
    expect(e.slice(0,9).map(v=>v.breathPluck?.direction)).toEqual(["inhale",undefined,"exhale","inhale",undefined,"exhale",undefined,undefined,undefined]);
    expect(e[36]).toMatchObject({ voice: "13", isLastThree: true });
    const explicit = actions(c, { ...settings, breathLead: 2 }, { speech: "separate" });
    expect(explicit[0]).toMatchObject({ voice: "吸", screenCount: 1 });
    expect(explicit[6]).toMatchObject({ voice: "3", breathPluck: null });
    expect(actions(c, { ...settings, breathLead: 0 }, { speech: "separate" })[0]).toMatchObject({ voice: "1", breathPluck: null });
    expect(actions(c, { breathLead: "all" }, { speech: "separate" })[36]).toMatchObject({ voice: "吸", screenCount: 13 });
  });

  for (const countTiming of ["on-up", "on-rep"] as const) {
    it(countTiming + " 培训锁定，整组只听方向和组间提示，不插数字或最后三次", () => {
      const all = actions(demo("separate", true), { countTiming, breathLead: 0 }, { speech: "digits" });
      const reps = all.filter(e => !e.isTimedMode);
      for (const e of reps) {
        expect([null, "吸", "呼", "本组完成"]).toContain(e.voice);
        expect(e.voice2).toBeUndefined();
        expect(e.screenCount).toBe(e.isCountJumpBeat ? e.view.rep?.n : undefined);
      }
      expect(reps[0].voiceVolScale).toBeCloseTo(.65 * .95);
      expect(reps[0].voice).toBe("吸");
      expect(reps[36].voice).toBe("吸");
      expect(reps[44]).toMatchObject({ voice: "本组完成", breathPluck: { direction: "exhale" } });
      const bridge = reps.filter(e => e.itemIndex === 2);
      expect(bridge[0].voice).toBe("呼");
      expect(bridge[1].voice).toBeNull();
      if (countTiming === "on-rep") expect(bridge[4]).toMatchObject({ voice: null, screenCount: 1 });
    });
    it(countTiming + " 分左右两侧、下一组均重新领两次，不把恢复点报成一", () => {
      const c = demo("separate");
      const item = actions(c, { countTiming, breathLead: 2 }).filter(e => e.itemIndex === 1);
      const swaps = item.filter(e => e.view.sideSwitch);
      expect(swaps).toHaveLength(2);
      expect(swaps.every(e => !e.voice && !e.screenCount)).toBe(true);
      const reps = item.filter(e => e.view.rep && e.isCountJumpBeat);
      expect(reps).toHaveLength(4 * 10);
      for (let i = 0; i < 4; i++) {
        const group = reps.slice(i * 10, i * 10 + 10);
        expect(group.map(e => e.screenCount).filter(Boolean)).toEqual([1, 2]);
        expect(group.slice(2).map(e => e.voice)).toEqual(["3", "4", "5", "6", "7", "8", "9", "10"]);
        expect(group[0].view.side).toBe(i % 2 === 0 ? "左侧" : "右侧");
      }
    });
  }

  it("做完报时的末次在领呼内，保留中间组提示和最后一拍方向音，原收尾不报数", () => {
    const c = demo("separate", true);
    c.blocks[0].items.splice(1);
    const rows = actions(c, { countTiming: "on-rep" });
    expect(rows[44]).toMatchObject({ voice: "本组完成", screenCount: 15 });
    expect(rows.at(-1)).toMatchObject({ voice: null, screenCount: 15, breathPluck: { direction: "exhale" } });
    expect(rows.at(-1)?.voice2).toBeUndefined();
  });

  it.each([29, 30, 31])("%i 秒倒数不挪秒，即使句子很短也在换气点用方向音", duration => {
    const c = demo("separate", true);
    c.blocks[0].items = [{ ...c.blocks[0].items[3], duration }];
    const rows = actions(c, {}, { speechDuration: () => .1 }).slice(duration - 5, duration);
    expect(rows.map(e => e.voice)).toEqual(["5", "4", "3", "2", "1"]);
    for (const [i, e] of rows.entries()) {
      const phase = (duration - 5 + i) % 4;
      expect(e.breathPluck?.direction).toBe(phase === 0 ? "exhale" : phase === 2 ? "inhale" : undefined);
      expect(e.view.lead || !!e.screenCount || !!e.voice2).toBe(false);
    }
  });

  it("交替做完的数字属于上一侧，最后独立收尾只报一次", () => {
    const c = demo("separate");
    c.blocks[0].items = [{
      ...c.blocks[0].items[0], mode: "alternating", alternate: { first: "rightLeg" },
      name: "死虫式", exercise: "dead-bug", reps: 12, tempo: { start: "up", up: 2, down: 2 },
    }];
    const e = actions(c, { countTiming: "on-rep", breathLead: 2 });
    expect(e[0].screenCount).toBeUndefined();
    expect(e[4]).toMatchObject({ voice: "呼", screenCount: 1 });
    expect(e[8]).toMatchObject({ voice: null, screenCount: 2, breathPluck: { direction: "exhale" } });
    expect(e[12].voice).toBe("3");
    const end = e.find(x => x.view.done)!;
    expect(end).toMatchObject({ voice: "24", voice2: { text: "本组完成" } });
    expect(end.voice2!.delay).toBeGreaterThan(offline("24"));
    expect(end.voice2!.delay + offline("本组完成")).toBeLessThan(end.beatDur);
    expect(e.at(-1)?.voice).toBe("24");
    expect(e.at(-1)?.voice2).toBeUndefined();
    for (const countTiming of ["on-up", "on-rep"] as const) {
      const full = actions(c, { countTiming, breathLead: "all" });
      expect(full.filter(row => row.screenCount).map(row => row.screenCount))
        .toEqual(Array.from({ length: 48 }, (_, i) => 1 + i % 24));
      expect(full.filter(row => row.view.done).map(row => row.voice)).toEqual(["本组完成", null]);
      expect(full.some(row => row.voice2 || /\d|最后三次/.test(row.voice ?? ""))).toBe(false);
    }
  });

  it("整课关闭人声仍有原方向，循环的每一轮重新计次", () => {
    const c = demo("digits");
    c.blocks = [{ kind: "circuit", rounds: 2, restBetweenRounds: 30, items: [c.blocks[0].items[0]] }];
    const a = actions(c, { voiceBake: false });
    expect(a.filter(e => e.view.rep?.n === 1 && e.dotIdx === 0).map(e => e.breathPluck?.direction))
      .toEqual(["inhale", "inhale"]);
    expect(a.some(e => e.voice2 || e.screenCount || e.view.lead)).toBe(false);
    expect(a.filter(e => e.isCountJumpBeat && e.voice === "13")).toHaveLength(2);
  });
});
