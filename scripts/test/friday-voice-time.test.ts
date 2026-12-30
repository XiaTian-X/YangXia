import { createHash } from "node:crypto";
import { hasFridayRecovery, timelineProblem, type TimedEntry } from "../../packages/course-core/src/index.ts";
import { fixtureRules } from "../../packages/course-core/test/helpers.ts";
import { readingComparison } from "./elective-voice-reading-dose.ts";
import { describe, expect, it } from "vitest";
import { cards, route } from "./friday-voice.ts";
import { historicalCost, observedCost, oldTextKey, once, type Span } from "./friday-voice-time.ts";

describe("合成时间边界 · 独占和重听占时，不承诺整课时长", () => {
  it("原整轮与随课整理仍用原件的实际位置，不能拼给候选", () => {
    const spec = fixtureRules().readiness!.byProduct["18-39岁-居家版"];
    const stretches = spec.stretches!;
    const holds = (key: string) => stretches[key].steps.flatMap(s =>
      s.perSide ? [s.seconds, s.seconds] : [s.seconds]);
    expect(hasFridayRecovery(spec, 2)).toBe(true);
    expect(holds("rest")).toEqual([...Array(16).fill(30), 240]);
    expect(holds("A")).toEqual([...Array(10).fill(20), 50]);
    expect(spec.relax.find(r => r.id === "stretch")?.seconds).toBe(720);
    expect(stretches.rest.steps[2].name).toContain("仰卧");
    expect(stretches.rest.steps[3].name).toContain("跪姿");
    expect(cards[3].name).toBe("椅坐四字");
    expect(cards[2].name).toBe("扶椅背拉髋前侧");
  });

  it("原整轮的周五选修标记不能给研究稿使用，声音侧也不能把整轮当成三站两坐", () => {
    const spec = fixtureRules().readiness!.byProduct["18-39岁-居家版"];
    const original: TimedEntry = { kind: "recovery", date: "2026-11-06", start: "20:00", end: "20:20",
      relaxId: "stretch", elective: "full-stretch" };
    expect(timelineProblem([original], spec, 2)).toBeNull();
    for (const elective of [route, "flexibility", "walk", "steady-walk"]) {
      expect(timelineProblem([{ ...original, elective } as TimedEntry], spec, 2)).toBeTruthy();
    }
    const subset = structuredClone(spec);
    subset.stretches!.rest.steps = subset.stretches!.rest.steps.slice(0, 5);
    expect(timelineProblem([original], subset, 2)).toBeTruthy();
    expect(historicalCost(original.elective!, oldTextKey, "原对照", true, once)).toBeNull();
  });

  it("同一份测量只按该稿的实际点读次数累计，不从重复数反推", () => {
    for (const requests of [[], once, [...once, "椅坐四字"]] as const) {
      const sample = readingComparison(requests);
      for (const [i, variant] of (["原对照", "仅四字重复", "五项均重复"] as const).entries()) {
        const row = sample.rows[i];
        for (const inside of [false, true]) {
          const result = historicalCost(route, oldTextKey, variant, inside, requests)!;
          expect(result.lowIntensityWindow.marginSeconds).toBeCloseTo(
            (inside ? row.allInWindow : row.requestsInWindow).localSeconds, 8);
          expect(result.realSessionSeconds).toBeNull();
        }
      }
    }
  });

  it("旧稿采样不能套给新文字、旧手位或其他音源", () => {
    const textKey = createHash("sha256").update(JSON.stringify(cards)).digest("hex");
    for (const [version, key] of [["wall-first-seated-v1", oldTextKey], [route, textKey], [route, ""]])
      expect(historicalCost(version, key, "原对照", true, once)).toBeNull();
    expect(observedCost([])).toMatchObject({ accountedMs: null, readingMs: null, heldMs: null, realSessionSeconds: null });
  });

  it("同为 12 分钟对照，预读移出不能当成零，每次点读按实际样本另算", () => {
    const pre = historicalCost(route, oldTextKey, "原对照", true, [])!;
    expect(pre.rehearsalFrames).toBe(4230320);
    expect(pre.accountedSeconds).toBeCloseTo(791.85, 2);
    expect(pre.originalRound.result).toBe("仅排除这组假设");
    const one = historicalCost(route, oldTextKey, "原对照", false, once)!;
    expect(one.outsidePreviewSeconds).toBeCloseTo(191.85, 2);
    expect(one.requestFrames).toBe(2258520);
    expect(one.originalRound.marginSeconds).toBeCloseTo(17.57, 2);
    expect(one.originalRound.result).toBe("其他经过待核");
    const again = historicalCost(route, oldTextKey, "原对照", false, [...once, "椅坐四字"])!;
    expect(again.requestFrames - one.requestFrames).toBe(598844);
    expect(again.originalRound.marginSeconds).toBeCloseTo(-9.59, 2);
    expect(again.lowIntensityWindow.result).toBe("其他经过待核");
    const repeat = historicalCost(route, oldTextKey, "仅四字重复", false, once)!;
    expect(repeat.requestFrames).toBe(one.requestFrames);
    expect(repeat.originalRound.marginSeconds).toBeCloseTo(-42.43, 2);
    expect(repeat).toMatchObject({ actualExitSeconds: null, realSessionSeconds: null, newTextSeconds: null });
  });

  it("全重复反例加窗内预读、各点一次，只剩 5.72 秒，再重听任何一项连 20 分钟都超出", () => {
    const all = historicalCost(route, oldTextKey, "五项均重复", true, once)!;
    expect(all.lowIntensityWindow.marginSeconds).toBeCloseTo(5.72, 2);
    expect(all.lowIntensityWindow.result).toBe("其他经过待核");
    for (const name of once) {
      const more = historicalCost(route, oldTextKey, "五项均重复", true, [...once, name])!;
      expect(more.lowIntensityWindow.result).toBe("仅排除这组假设");
      expect(more.lowIntensityWindow.marginSeconds).toBeLessThan(-10);
    }
  });
});

// 任意相对毫秒仅检验重叠关系，不是动作节奏或观察记录。
describe("合成占用区间 · 只取已知片段", () => {
  const hold: Span = { id: "a", kind: "保持", from: 100, to: 200 };
  const read: Span = { id: "b", kind: "点读", from: 50, to: 100 };
  const idle: Span = { id: "c", kind: "静态显示", from: 0, to: 500 };
  it("静态显示、未说明的空白不占用；相接不冲突，同一段不重复累计", () => {
    const pause: Span = { id: "d", kind: "等待", from: 75, to: 100 };
    const left: Span = { id: "e", kind: "提前退出", from: 250, to: 300 };
    expect(observedCost([hold, read, idle, pause, { ...hold }, left])).toEqual({
      accountedMs: 200, readingMs: 50, heldMs: 100, problems: [], realSessionSeconds: null,
    });
    expect(observedCost([idle]).accountedMs).toBeNull();
    expect(() => observedCost([hold, { ...hold, to: 400 }])).toThrow(/同号/);
    expect(() => observedCost([hold, left, { ...left, id: "f", kind: "收尾" }])).toThrow(/两条退路/);
  });

  it.each(["收尾", "提前退出"] as const)("%s是最后一段独占时间，课后复习或等待须另核", kind => {
    const exit: Span = { id: "end", kind, from: 250, to: 300 };
    const before = { ...read, from: 200, to: 250 };
    // 按实际时点核对，不按回执顺序。相接、重传、静态卡片跨过退场均不增加占时。
    const later: Span = { id: "screen", from: 300, to: null, kind: "锁屏" };
    expect(observedCost([exit, idle, hold, before, { ...exit }, later])).toMatchObject({
      accountedMs: 200, readingMs: 50, heldMs: 100, problems: [],
    });
    for (const extra of ["主动阅读", "点读", "等待", "保持", "回位", "换项"] as const) {
      for (const [from, to] of [[300, 310], [301, 400], [240, 301], [249, 251], [250, 300], [310, null]] as const) {
        const span = { id: "after", kind: extra, from, to };
        expect(() => observedCost([hold, exit, span])).toThrow(/退场/);
        expect(() => observedCost([span, exit, hold])).toThrow(/退场/);
      }
    }
    expect(() => observedCost([exit, { ...exit, id: "new" }])).toThrow(/退场/);
    const open = { ...exit, to: null };
    expect(observedCost([hold, open])).toMatchObject({ accountedMs: 100, heldMs: null });
    expect(() => observedCost([open, { ...read, from: 301, to: 400 }])).toThrow(/退场/);
  });

  it.each(["等待", "中断", "点读"] as const)("%s 覆盖保持不算有效时长，整段、内嵌、擦边与仅相接分开核", kind => {
    const problem = kind === "点读" ? "阅读或点读占用动作时段" : "保持被打断";
    for (const [from, to] of [[50, 250], [100, 200], [120, 180], [50, 101], [199, 250]]) {
      const span = { id: "b", kind, from, to };
      for (const rows of [[span, hold], [hold, span, { ...span }]]) {
        const result = observedCost(rows);
        expect(result).toMatchObject({ heldMs: null, problems: [problem], realSessionSeconds: null });
        // 经过的占用区间与身体能确认的保持时长分开，不把中断本身另计为训练。
        expect(result.accountedMs).toBe(kind === "中断" ? 100 : Math.max(200, to) - Math.min(100, from));
      }
    }
    for (const [from, to] of [[0, 100], [200, 250]]) {
      expect(observedCost([hold, { id: "b", kind, from, to }])).toMatchObject({ heldMs: 100, problems: [] });
    }
    expect(observedCost([hold, { id: "b", kind, from: 140, to: null }]).heldMs).toBeNull();
  });

  it("动作与阅读不能并作省时依据，锁屏、暂停或结束不明不填保持时长", () => {
    for (const kind of ["点读", "主动阅读", "锁屏", "中断", "等待", "换项"] as const) {
      const bad = observedCost([hold, { ...read, kind, to: 101 }]);
      expect(bad.heldMs).toBeNull();
      expect(bad.problems).toHaveLength(1);
    }
    expect(observedCost([{ ...hold, to: null }, read])).toMatchObject({ accountedMs: 50, heldMs: null });
    expect(observedCost([hold, { ...read, kind: "锁屏" }]).heldMs).toBe(100);
    for (const to of [0, 100, NaN, Infinity, 200.5])
      expect(() => observedCost([{ ...hold, to }])).toThrow(/区间/);
  });
});
