import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { GuideSequence } from "@yangxia/course-core";
import type { CalendarEntry } from "../src/types.ts";
import { exampleFor, lessonFigures, matchedGuide, standingWarmupText } from "../src/pages/ScheduleFigures.tsx";
import type { Schedule } from "../src/pages/week-planning.ts";

const product = "18-39岁-居家版", date = "2026-11-02";
const spec = JSON.parse(readFileSync(new URL("../../../contracts/fixtures/data/rules.json", import.meta.url), "utf8"))
  .readiness.byProduct[product];
const entry: CalendarEntry = { date, kind: "formal", day: "A" };
type Preview = Schedule["dayPreview"][string];
type Figures = NonNullable<Preview["figures"]>;
const figures: Figures = {
  product, day: "A", week: 2, segment: 1, type: "标准", half: false, templateHash: "current",
  warmup: spec.warmups.A, cooldown: spec.stretches.A, examples: [{ exercise: "dead-bug", part: 2, index: 1, text: "死虫式" }],
};
const preview: Preview = { figures, parts: null, moves: [], follow: [], training: false, minutes: 25 };
const data = {
  date, templateHash: "current", days: ["A", "B", "C", "D"], currentSegment: { product, n: 1, type: "标准", phase: "起始", week: 2 },
  calendar: { pilot: true, policy: { product, reduced: false }, weekStart: date, weekEnd: "2026-11-08", locked: [], published: [] },
} as unknown as Schedule;

describe("周课表只为有效的实收原件追加图示", () => {
  it("旧响应、改时换周、换段、换课、未核半量和受限日期不回退到默认课程", () => {
    const read = (e: CalendarEntry, f?: Figures) => lessonFigures(data, e, false, { ...preview, figures: f });
    expect(read(entry, figures)).toBe(figures);
    expect(read(entry)).toBeUndefined();
    expect(lessonFigures(data, entry, true, preview)).toBeUndefined();
    for (const patch of [{ product: "18-39岁-纯徒手版" }, { week: 1 }, { segment: 2 }, { templateHash: "old" },
      { day: "C" }, { type: "减量" }, { half: true }]) {
      expect(read(entry, { ...figures, ...patch })).toBeUndefined();
    }
    expect(read({ ...entry, half: true }, figures)).toBeUndefined();
    expect(read({ ...entry, date: "2026-11-09" }, figures)).toBeUndefined();
    expect(read({ ...entry, day: "D" }, figures)).toBeUndefined();
    expect(read({ ...entry, half: true }, { ...figures, half: true })).toBeDefined();
  });

  it("核对整套说明和顺序，缺半量整理、额外手动项或跪姿退路不吻合就只看原文", () => {
    const guide = figures.warmup!;
    const lines = [guide.source, ...guide.steps.map(s => s.name === "猫牛式" ? s.name + " · " + s.text : s.name), ...guide.notes];
    expect(matchedGuide(figures, "warmup", lines)).toBe(guide);
    expect(matchedGuide(figures, "warmup", lines.map(x => x.startsWith("猫牛式") ? "猫牛式" : x))).toBeUndefined();
    for (const cooldown of Object.values(spec.stretches) as GuideSequence[]) {
      if (cooldown === spec.stretches.rest) continue;
      const f = { ...figures, cooldown };
      const received = [cooldown.source, ...cooldown.steps.map(s => s.name), ...cooldown.notes];
      expect(matchedGuide(f, "cooldown", received)).toBe(cooldown);
      expect(matchedGuide(f, "cooldown", ["半量跳过有氧"])).toBeUndefined();
      expect(matchedGuide(f, "cooldown", ["另做", ...received])).toBeUndefined();
      expect(matchedGuide(f, "cooldown", received.toReversed())).toBeUndefined();
    }
  });

  it("站姿猫牛式只替换当前项的起始姿势，跪姿、支撑、呼吸或顺序不全时不猜", () => {
    for (const day of ["A", "B", "C"]) {
      const step = (spec.warmups[day] as GuideSequence).steps.find(s => s.name === "猫牛式")!;
      expect(standingWarmupText(step)).toBe("6 次。双手扶长凳或桌沿、站着弯腰做。先塌腰抬头、再弓背低头。唤醒脊柱。");
      expect(step.text).toContain("四足跪姿");
      expect(standingWarmupText({ ...step, breathing: undefined })).toBeUndefined();
      for (const word of ["四足跪姿", "双手扶长凳", "先塌腰抬头"]) {
        expect(standingWarmupText({ ...step, text: step.text.replace(word, "") })).toBeUndefined();
      }
    }
  });

  it("按本部分实际编号与文本核对。交替、手动和另做间不互借，肩点仅纯徒手标准位", () => {
    const part = { moves: ["原项", "死虫式"], follow: ["俯卧 YTW · 本部分播放结束后"] };
    expect(exampleFor(figures, part, 2)).toBe("dead-bug");
    expect(exampleFor(figures, part, 1)).toBeUndefined();
    expect(exampleFor(figures, { ...part, moves: ["死虫式"] }, 2)).toBeUndefined();
    const ytw: Figures = { ...figures, day: "C", examples: [{ exercise: "ytw", part: 1, index: 0, text: part.follow[0] }] };
    expect(exampleFor(ytw, part, 1)).toBe("ytw");
    expect(exampleFor(ytw, { ...part, follow: [] }, 1)).toBeUndefined();
    expect(exampleFor({ ...ytw, examples: [...ytw.examples!, ...ytw.examples!] }, part, 1)).toBeUndefined();
    for (const pose of ["标准", "跪姿", "双脚并拢"]) {
      const text = "平板肩点 · 播放开始前 · 平板肩点·" + pose + "，手动交替";
      const shoulder: Figures = { ...figures, day: "B", examples: [{ exercise: "shoulder-tap", part: 1, index: 0, text }] };
      const source = { ...part, follow: [text] };
      expect(exampleFor(shoulder, source, 1)).toBeUndefined();
      expect(exampleFor({ ...shoulder, product: "18-39岁-纯徒手版" }, source, 1)).toBe(pose === "标准" ? "shoulder-tap" : undefined);
    }
  });
});
