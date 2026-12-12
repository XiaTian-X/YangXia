import { describe, expect, it } from "vitest";
import { buildSrt, buildTimeline, itemSpec, liveFrame, setsDoneFromPlayed } from "../src/index.ts";
import { okCourse } from "./helpers.ts";

describe("交替按每侧处方，连续报总数", () => {
  for (const countTiming of ["on-up", "on-rep"] as const) it(countTiming, () => {
    const c = okCourse("alternating.json");
    const item = c.blocks[0].items[0];
    expect(itemSpec(item, 2)).toContain("每侧 12 次，共 24 次 · 先右腿配左手");
    const t = buildTimeline(c, { settings: { countTiming, breathLead: "all", lastThreeBoost: false } });
    const first = t.events.filter(e => e.phaseGroup === "ex-0-set-1");
    const starts = first.filter(e => e.cueType === "up");
    expect(starts).toHaveLength(24);
    expect(starts.map(e => e.view.side)).toEqual(Array.from({ length: 24 }, (_, i) => i % 2 ? "左腿配右手" : "右腿配左手"));
    expect(starts.every(e => e.view.rep?.of === 24)).toBe(true);
    expect(first.slice(0, 4).map(e => e.view.breath)).toEqual(["exhale", "exhale", "inhale", "inhale"]);
    expect(t.events.some(e => e.view.sideSwitch)).toBe(false);
    expect(starts[1].voice).toMatch(countTiming === "on-up" ? /^2/ : /^1/);
    expect(liveFrame(c, t, t.events.indexOf(starts[1]), starts[1].time).sub).toContain("左腿配右手");
    expect(buildSrt(t.events, t.totalDuration)).toContain("左腿配右手");
    const end = first.at(-1)!;
    expect(end.time - first[0].time).toBeCloseTo(24 * (item.tempo!.up + item.tempo!.down));
    expect(end.isSetFinalRep).toBe(true);
    expect(first.filter(e => e.isSetFinalRep)).toHaveLength(1);
    expect(setsDoneFromPlayed(t.events, first.slice(0, -1).map(e => t.events.indexOf(e)))).toEqual({});
    expect(setsDoneFromPlayed(t.events, [t.events.indexOf(end), t.events.indexOf(end)])).toEqual({ 0: 1 });
    expect(t.stages.filter(s => s.isRest)).toHaveLength(1);
    expect(t.events.find(e => e.state === "rest")?.view.restTotal).toBe(item.rest);
    const rest = t.events.findIndex(e => e.state === "rest");
    expect(liveFrame(c, t, rest, t.events[rest].time).nextItem?.detail).toBe("交替每侧 12 次 · 伸 2 秒、收 2 秒");
  });

  it("最后三次按整组报，关语音后保留呼吸下限", () => {
    const c = okCourse("alternating.json");
    c.coaching = { floor: "pluck" };
    const a = buildTimeline(c, { settings: { lastThreeBoost: true, countTiming: "on-up" } });
    expect(a.events.filter(e => e.voice === "最后三次").map(e => e.view.rep?.n)).toEqual([22, 22]);
    const b = buildTimeline(c, { settings: { voiceBake: false, breathAfter: "quiet" } });
    expect(b.events.filter(e => e.phaseGroup === "ex-0-set-1" && e.breathPluck)).toHaveLength(48);
  });
});
