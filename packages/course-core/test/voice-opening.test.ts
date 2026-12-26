import { describe, expect, it } from "vitest";
import { buildPlayerPlan, type PlayerTimelineEvent } from "../src/player.ts";
import { okCourse } from "./helpers.ts";

const home = okCourse("ok-a18-home-w1-a.json");
const signals = { breathLead: 0, breathAfter: "pluck" } as const;
const action = (events: PlayerTimelineEvent[], itemIndex: number) =>
  events.filter(e => e.state === "action" && e.itemIndex === itemIndex);
const timing = (e: PlayerTimelineEvent) =>
  [e.time, e.beatDur, e.cueType, e.view.rep, e.view.breath, e.isCountJumpBeat, e.srtText];

describe("移动端开头口令与换气方向", () => {
  for (const countTiming of ["on-up", "on-rep"] as const) {
    it(countTiming + " 同拍合读或只报数字，前两次都不挪拍，第三次接回同一提示", () => {
      const normal = buildPlayerPlan(home, { countTiming }).timeline;
      const plucks = buildPlayerPlan(home, { countTiming }, signals).timeline;
      const spoken = action(normal.events, 0).slice(0, 9);
      const tones = action(plucks.events, 0).slice(0, 9);
      const atStart = countTiming === "on-up";
      expect(tones.map(timing)).toEqual(spoken.map(timing));
      expect(tones.map(e => e.view.rep?.n)).toEqual(atStart
        ? [1, 1, 1, 2, 2, 2, 3, 3, 3] : [0, 0, 1, 1, 1, 2, 2, 2, 3]);
      for (const [i, n] of ["1", "2", "3"].entries()) {
        const from = i * 3;
        const words = atStart ? [[n, "吸"], null, ["呼"]] : [["吸"], null, [n, "呼"]];
        const digits = atStart ? [[n], null, null] : [null, null, [n]];
        const group = spoken.slice(from, from + 3);
        const cues = tones.slice(from, from + 3);
        expect(cues.map(e => e.voiceTokens)).toEqual(digits);
        expect(cues.map(e => e.breathPluck?.direction ?? null)).toEqual(["inhale", null, "exhale"]);
        expect(cues.some(e => e.view.lead)).toBe(false);
        if (i < 2) {
          expect(group.map(e => e.voiceTokens)).toEqual(words);
          expect(group.map(e => e.view.lead)).toEqual([true, false, true]);
          expect(group.some(e => e.breathPluck)).toBe(false);
        } else {
          expect(group).toEqual(cues);
        }
      }
    });
  }

  it("先发力的动作先呼后吸，停顿和延续拍不多响一次", () => {
    const ordinary = action(buildPlayerPlan(home).timeline.events, 2);
    const tones = action(buildPlayerPlan(home, {}, signals).timeline.events, 2);
    expect(ordinary[0].voiceTokens).toEqual(["1", "呼"]);
    expect(tones[0].voiceTokens).toEqual(["1"]);
    expect(tones.slice(0, 5).map(e => e.breathPluck?.direction ?? null))
      .toEqual(["exhale", null, null, "inhale", null]);
  });

  it("全局不领读还影响休息和计时段，不能只把它当成开头试听", () => {
    const normal = buildPlayerPlan(home).timeline;
    const plucks = buildPlayerPlan(home, {}, signals).timeline;
    expect(plucks.totalDuration).toBe(normal.totalDuration);
    for (const word of ["深吸气", "慢呼气", "吸", "呼"]) {
      const rest = word.length > 1;
      const idx = normal.events.findIndex(e => (rest ? e.state === "rest" : e.isTimedMode) && e.voice === word);
      expect(idx).toBeGreaterThanOrEqual(0);
      expect(plucks.events[idx]).toMatchObject({
        time: normal.events[idx].time, voice: null, voiceTokens: null,
        breathPluck: { direction: word.includes("吸") ? "inhale" : "exhale", isRestPhase: rest },
      });
    }
  });
});
