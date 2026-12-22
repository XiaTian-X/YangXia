import { describe, expect, it } from "vitest";
import { buildTimeline, duckWindows, PlayedSets, setsDoneFromPlayed, voiceTokens, type Course, type CourseItem } from "../src/index.ts";
import { buildPlayerPlan } from "../src/player.ts";
import { okCourse } from "./helpers.ts";

const home = okCourse("ok-a18-home-w1-a.json");
const [squat, split, bridge, hold] = home.blocks[0].items;
const alone = (item: CourseItem): Course => ({ ...home, blocks: [{ kind: "sets", items: [item] }] });

const cases: [string, Course, string | null, string, string, Record<number, number>][] = [
  ["计次", alone(squat), "15", "第 15 次", "【徒手深蹲 · 第2/2组】第 15/15 次", { 0: 2 }],
  ["每侧计次", alone(split), "10", "第 10 次", "【原地分腿蹲 · 第2/2组 · 右侧】第 10/10 次", { 0: 2 }],
  ["末拍不换气", alone(bridge), "20", "第 20 次", "【臀桥 · 第2/2组】第 20/20 次", { 0: 2 }],
  ["计时", alone(hold), null, "靠墙静蹲 · 计时结束", "【靠墙静蹲 · 第2/2组】计时结束（30 秒）", { 0: 2 }],
  ["交替", okCourse("alternating.json"), "24", "两侧各 12 次", "【死虫式 · 第2/2组】两侧各 12 次（共 24 次）", { 0: 2 }],
  ["循环", okCourse("ok-a18-home-w1-d-circuit.json"), null, "平板支撑 · 计时结束",
    "【动作 5/5 · 平板支撑 · 第3/3轮】计时结束（30 秒）", { 0: 3, 1: 3, 2: 3, 3: 3, 4: 3 }],
];

for (const countTiming of ["on-up", "on-rep"] as const) describe("自动跟练末拍 · " + countTiming, () => {
  it.each(cases)("%s 保留数字、旧口令预留时长及计组边界", (_, course, number, label, srtText, totals) => {
    // 领 0 次排除 legacy 同时禁用合读的差异。特意让原口令长过通常的末拍留白。
    const settings = { countTiming, breathLead: 0, breathAfter: "pluck" as const };
    const voiceDuration = (text: string) => text.endsWith("全部完成") ? 5 : 0.4;
    const old = buildTimeline(course, { settings, voiceDuration, legacy: true });
    const last = old.events.at(-1)!;
    const voice = countTiming === "on-rep" ? number : null;
    expect(last.voice).toBe(voice ? voice + "，全部完成" : "全部完成");
    expect(old.totalDuration).toBeGreaterThanOrEqual(last.time + 5);

    const timeline = buildTimeline(course, { settings, voiceDuration });
    const { events } = timeline;
    for (const voice of [true, false]) {
      const mix = { depth: 0.76, includeSub: true, voice, voiceDuration };
      expect(duckWindows(events, mix)).toEqual(duckWindows(old.events, mix));
    }
    // 只有最后一个事件的文案和口令变化。其他组末、方向、节拍、动图和各段起止不变。
    expect(timeline).toEqual({ ...old, events: [...old.events.slice(0, -1), {
      ...last, voice, label, srtText, tag: last.tag.replace("完成", ""),
      breathText: last.breathText === "🔔 完成一次" ? "最后一次" : last.breathText,
    }] });
    const end = events.at(-1)!;
    const finalItem = course.blocks.at(-1)!.items.at(-1)!;
    if (number) {
      const sameSet = events.filter(e => e.phaseGroup === end.phaseGroup && e.voice === number);
      expect(sameSet).toHaveLength(finalItem.perSide ? 2 : 1);
    } else {
      expect(events.at(-2)!.voice).toBe("1");
    }
    const mobile = buildPlayerPlan(course, settings).timeline.events.at(-1)!;
    expect(mobile).toMatchObject({ voice, voiceTokens: voice ? voiceTokens(voice) : null, srtText });

    const played = new PlayedSets(events);
    const settle = end.time + (finalItem.mode === "reps" ? end.beatDur : 0);
    expect(setsDoneFromPlayed(events, played.finish(settle - 0.001))).toEqual({
      ...totals, [end.itemIndex]: totals[end.itemIndex] - 1,
    });
    expect(setsDoneFromPlayed(events, played.finish(settle))).toEqual(totals);
  });

  it("全程领呼时末次数字只说一次，最后呼气拍走完才计组", () => {
    const course = { ...alone({ ...squat, sets: 1 }), coaching: { part: { n: 1, of: 2 } },
      offlineFollow: [{ at: 1, name: "另做样例", reason: "测试" }] };
    const { events } = buildTimeline(course, { settings: { countTiming, breathLead: "all" } });
    const first = events.findIndex(e => e.state === "action");
    const end = events.at(-1)!;
    expect(end.time - events[first].time).toBeCloseTo(44);
    expect(events.filter(e => /^15(，吸)?$/.test(e.voice ?? ""))).toHaveLength(1);
    expect(end).toMatchObject({ voice: countTiming === "on-rep" ? "15" : null, beatDur: 1,
      breathPluck: { direction: "exhale", isRestPhase: false }, view: { breath: "exhale" } });
    const played = new PlayedSets(events);
    expect(played.finish(end.time + 0.5).size).toBe(0);
    played.jump(end.time + 1, first);
    expect([...played.finish(end.time + 1)]).toEqual([events.length - 1]);
    const skipped = new PlayedSets(events);
    skipped.jump(end.time + 0.5, events.length);
    expect(skipped.finish(end.time + 1).size).toBe(0);
  });
});
