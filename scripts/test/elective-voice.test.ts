// 历史五项与步行候选。现行周五全身拉伸另核完整原件，见 research/voice.md。反例只在内存中比较，不生成媒体或新课程。
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  ACTIVITY_FORMAT, DAY_FORMAT, dayEventBlock, decideReadiness, exportCourse, foldDay, planDays, readinessFor,
  timelineProblem, validateDayEvent, voiceTokens, weekDaySummary, type ActivityEvent, type ReadinessEvent,
  type GuideSequence, type ReadinessQuestion, type TimedEntry,
} from "../../packages/course-core/src/index.ts";
import { loadTemplates, templatesDir } from "../../packages/course-core/src/node.ts";
import { fixtureManifest, fixturePlans, fixtureReadProduct, fixtureRules } from "../../packages/course-core/test/helpers.ts";
import { readRanking } from "../../apps/server/src/domain/model-schedule.ts";
import { matchVoiceWindow } from "../../apps/server/src/domain/voice-match.ts";
import { currentLine, figureFour, references, sameExample, sideReview, walkReview, type WalkReport } from "./elective-voice-cases.ts";

const product = "18-39岁-居家版";
const fixtures = { manifest: fixtureManifest(), plans: fixturePlans(), rules: fixtureRules(), readProduct: fixtureReadProduct };
const spec = readinessFor(fixtures, product)!;
const rest = spec.stretches!.rest;
const date = "2026-11-04";
const reading = { request: Symbol(), owner: "测试甲", appointment: "原安排", revision: "原批次", date,
  move: "臀肌 · 仰卧 4 字", side: "右", phase: "说明" } as const;

// 旧手机 StretchReading.kt 的 REST_TEXT_HASH。按 Stretch.kt 与 dayJson 补 Kotlin 默认值，省略 null。
// 保护范围包括整套说明、注意事项和所有动作。该摘要也用于整轮选修的原文比对，不能单独授权或拿来匹配研究稿。
function readingHash(sequence: GuideSequence) {
  const steps = sequence.steps.map(s => ({
    name: s.name, text: s.text, breathing: s.breathing ?? "", perSide: s.perSide ?? false, seconds: s.seconds,
    sideLabel: "sideLabel" in s ? s.sideLabel : undefined,
    inhaleSeconds: "inhaleSeconds" in s ? s.inhaleSeconds : 0, exhaleSeconds: "exhaleSeconds" in s ? s.exhaleSeconds : 0,
  }));
  return createHash("sha256").update(JSON.stringify({ source: sequence.source, notes: sequence.notes, steps })).digest("hex");
}

const directory = await templatesDir();

describe("原恢复说明和拉伸侧别", () => {
  it("安卓原阅读卡核对完整原文，不能用课后表、五项子集或缺保护说明的副本替代", () => {
    const hash = readingHash(rest);
    expect(hash).toBe("21ef1b3b84de2d143b8ff09e5058f4792ee8caabc4c47061d336a5bf6a6c0e0f");
    expect(readingHash(spec.stretches!.A)).not.toBe(hash);
    expect(readingHash({ ...rest, steps: rest.steps.slice(0, 5) })).not.toBe(hash);
    expect(readingHash({ ...rest, notes: [] })).not.toBe(hash);
  });

  it.skipIf(!directory)("配套发布物的原表、原恢复参数与脱敏样例逐项交叉核对", async () => {
    const published = await loadTemplates();
    expect(readinessFor(published, product)?.stretches?.rest).toStrictEqual(rest);
    const lines = published.readProduct(product)!.split("\n");
    for (const ref of references) {
      const rows = lines.filter(line => line.startsWith("| **" + ref.name + "** |"));
      expect(rows, ref.name).toHaveLength(1);
      const [, , pose, target, breathing] = rows[0].split("|");
      expect(pose.replaceAll("**", "")).toContain(ref.anchor);
      expect(target).toContain(ref.target);
      expect(breathing.split("→").at(-1)?.trim()).toBe(ref.exit);
    }
  });

  it.each(references)("$name 认全名、支点、实际部位和退出，单个吸气词元不能代读", ref => {
    const step = rest.steps.find(s => s.name === ref.name)!;
    expect(sameExample([...rest.steps].reverse(), ref)).toBe(true);
    expect(sameExample([...rest.steps, step], ref)).toBe(false);
    expect(sameExample([{ ...step, perSide: false }], ref)).toBe(false);
    expect(sameExample([{ ...step, text: step.text.replace(ref.anchor, "") }], ref)).toBe(false);
    expect(sameExample([{ ...step, text: step.text.replace(ref.target, "") }], ref)).toBe(false);
    expect(sameExample([{ ...step, breathing: step.breathing!.replace(ref.exit, "") }], ref)).toBe(false);
    const other = rest.steps.find(s => s.perSide && !s.breathing?.endsWith(ref.exit))!;
    expect(sameExample([{ ...step, breathing: other.breathing }], ref)).toBe(false);
    expect(voiceTokens("吸")).toEqual(["吸"]);
    expect(voiceTokens(ref.exit)).toBeNull();
    expect(voiceTokens(step.text)).toBeNull();
  });

  it("抱左腿核右臀，反过来核左臀。只知道序号、错记抱住的腿、姿势混写均不通过", () => {
    const example = rest.steps.find(s => s.name === reading.move);
    expect(example).toMatchObject({ sideLabel: "先照文字做，再把左右对调。" });
    expect(figureFour("右", "左", "左", "右")).toBe(true);
    expect(figureFour("左", "右", "右", "左")).toBe(true);
    expect(figureFour("右", "左", "左", "左")).toBe(false);
    expect(figureFour("左", "右", "右", "右")).toBe(false);
    expect(figureFour("左", "右", "左", "左")).toBe(false);
    expect(figureFour("右", "左", "左", undefined)).toBe(false);
  });

  it("只按实际侧核对。读完、到点和退出均不补另一侧，重复同侧不算两侧", () => {
    expect(sideReview([])).toEqual({ 左: "不明", 右: "不明" });
    const right = ["右", "完整"] as const;
    expect(sideReview([right, right])).toEqual({ 左: "不明", 右: "完整" });
    for (const left of ["未做", "部分", "完整"] as const) {
      expect(sideReview([right, ["左", left]])).toEqual({ 左: left, 右: "完整" });
    }
    expect(sideReview([right, ["右", "部分"]])).toEqual({ 左: "不明", 右: "不明" });
  });
});

describe("停止优先，旧回调不能进入下一页", () => {
  it("交还页面、调整姿势、同侧重进或撤换原安排时，旧说明一律失效", () => {
    const normal = decideReadiness(spec, []).decision;
    expect(currentLine(reading, reading, normal, null)).toBe(true);
    expect(currentLine(undefined, reading, normal, null)).toBe(false);
    for (const change of [
      { owner: "测试乙" }, { appointment: "另一安排" }, { revision: "更正批次" }, { date: "2026-11-05" }, { request: Symbol() },
      { move: "股四头肌" }, { phase: "退出" }, { side: "左" },
    ] as const) {
      expect(currentLine({ ...reading, ...change }, reading, normal, null)).toBe(false);
    }
  });

  it("当日结论次日回到照常，未解除的原限制仍拦住新一轮提示，散步补记也不解除限制", () => {
    const symptoms = { pain: false, chest: false, dizzy: false };
    const guide: ReadinessEvent = { schema: DAY_FORMAT, date, id: "g1", decision: "照常", symptoms,
      guide: "stretch", guideCourseRecordId: "row" };
    const report: ReadinessEvent = { schema: DAY_FORMAT, date, id: "s1", decision: "今天不练",
      symptoms: { ...symptoms, chest: true }, medical: true };
    const walk: ActivityEvent = { schema: ACTIVITY_FORMAT, date, id: "w1", category: "散步", minutes: 15, symptoms };
    for (const event of [guide, report, walk]) expect(validateDayEvent(event)).toEqual([]);
    expect(dayEventBlock(foldDay(date, []), guide)).toBeNull();
    expect(dayEventBlock(foldDay(date, [report]), walk)).toBeNull();
    // 已有的实际散步可以补记。原活动或原拉伸字段不能夹带新课、播放结束或左右结论。
    expect(validateDayEvent({ ...walk, category: "稳态步行" })).not.toEqual([]);
    expect(validateDayEvent({ ...walk, playbackEnded: true })).not.toEqual([]);
    expect(validateDayEvent({ ...guide, side: "右" })).not.toEqual([]);
    for (const day of [date, "2026-11-05"]) {
      const state = foldDay(day, [report, walk]);
      expect(state.decision).toBe(day === date ? "今天不练" : "照常");
      expect(state.medicalIds).toEqual([report.id]);
      const restriction = dayEventBlock(state, { ...guide, date: day });
      expect(restriction).not.toBeNull();
      const fresh = { ...reading, date: day, request: Symbol() };
      expect(currentLine(fresh, fresh, state.decision, restriction)).toBe(false);
      expect(currentLine(fresh, fresh, state.decision, undefined)).toBe(false);
    }
    const week = weekDaySummary({ dayEvents: [report, walk], sessions: [], profile: { timezone: "Asia/Shanghai" } }, "2026-11-02");
    expect(week).toMatchObject({ activities: [{ category: "散步", minutes: 15, count: 1 }], symptoms: report.symptoms });
  });

  it("和原手机一样分开核安全题与调整题。不得把完整混合列表直接交给讲解", () => {
    // 对照 Android DayRules.Question.safety。只比较已有结论与原题，不向磁盘写回答。
    const safety = (q: ReadinessQuestion) => !!(q.medical || q.symptom || q.recovery ||
      q.outcome === "今天不练" || q.outcome === "生病停练");
    const shownOnStop = (hits: ReadinessQuestion[]) => decideReadiness(spec, hits.filter(safety).map(q => q.id)).notices;
    const stops = spec.questions.filter(safety);
    const other = spec.questions.filter(q => !safety(q));
    expect(stops.map(q => q.id)).toContain("chest");
    expect(other.map(q => q.id)).toContain("sleep");
    const chest = stops.find(q => q.id === "chest")!;
    const pain = stops.find(q => q.id === "pain")!;
    const sleep = other.find(q => q.id === "sleep")!;
    expect(shownOnStop([sleep, chest, pain])).toEqual(expect.arrayContaining([chest.notice, pain.notice]));
    expect(shownOnStop([sleep, chest, pain])).not.toContain(sleep.notice);
    for (const stop of stops) {
      const original = decideReadiness(spec, [stop.id]);
      expect(original.notices).toContain(stop.notice);
      if (stop.id === "chest") expect(original.notices.join("")).toContain("120");
      for (const adjustment of other) {
        const mixed = decideReadiness(spec, [stop.id, adjustment.id]);
        expect(mixed).toMatchObject({ decision: original.decision, relax: [], variants: [] });
        expect(currentLine(reading, reading, mixed.decision, null)).toBe(false);
        // 只展示停练题原有提示。即使组合结果将来已过滤，仍须保留这条。
        expect(mixed.notices).toContain(stop.notice);
        const visible = shownOnStop([adjustment, stop]);
        expect(visible).toEqual(original.notices);
        expect(visible).not.toContain(adjustment.notice);
      }
    }
  });
});

describe("步行只核对已知事实，未经本人核对不作结论", () => {
  const all: WalkReport["stages"] = ["完整", "完整", "完整"];
  const none: WalkReport["stages"] = ["未做", "未做", "未做"];
  const reports: [WalkReport["actual"], WalkReport["stages"], WalkReport["evidence"], string][] = [
    ["未起步", none, "齐全", "未起步"],
    ["未起步", all, "齐全", "待核"],
    ["连续", all, "齐全", "仍需本人核对完整条件"],
    ["连续", all, "缺证", "待核"],
    ["连续", all, "有冲突", "待核"],
    ["记不清", all, "齐全", "待核"],
    ["连续", ["完整", "不明", "完整"], "齐全", "待核"],
    ["连续", ["完整", "未做", "完整"], "齐全", "待核"],
    ["停下", ["完整", "部分", "未做"], "齐全", "核对已走部分"],
    ["停下", all, "齐全", "核对已走部分"],
    ["停下", all, "缺证", "待核"],
    ["离开步道", all, "有冲突", "待核"],
    ["停下", ["完整", "不明", "未做"], "缺证", "待核"],
    ["停下", ["完整", "部分", "未做"], "有冲突", "待核"],
    ["停下", ["完整", "部分", "未做"], "缺证", "待核"],
    ["未起步", none, "缺证", "待核"],
    ["离开步道", all, "齐全", "核对已走部分"],
    ["连续", none, "齐全", "待核"],
    ["连续", ["完整", "完整", "部分"], "齐全", "核对已走部分"],
  ];
  it("原件待核时保留所述段落。回执重试不能补证，核实实际中断后再问走过哪些部分", () => {
    const stages = Object.freeze(["完整", "部分", "未做"] as const);
    const original = Object.freeze({ actual: "停下", stages, evidence: "缺证" } as const);
    expect(walkReview(original)).toBe("待核");
    expect(walkReview({ ...original })).toBe("待核");
    expect(walkReview({ ...original, evidence: "齐全" })).toBe("核对已走部分");
    expect(original.stages).toEqual(["完整", "部分", "未做"]);
  });

  it.each(reports)("%s · %s · %s", (actual, stages, evidence, expected) => {
    for (const sound of ["未播放", "途中断音", "已播完"]) {
      const observation = { actual, stages, evidence, sound };
      expect(walkReview(observation), sound).toBe(expected);
    }
  });
});

describe("三站两坐与稳态步行研究稿不得复用原课入口、录音和计时语境", () => {
  const plan = fixtures.plans.products[product];
  const days = planDays(plan, "标准", 2);
  it("原排课模型只能回传本次排序，不接纳朗读指令、左右侧、事实或选修编号", () => {
    const input: Parameters<typeof readRanking>[1] = { 偏好: ["周日少外出"], 候选: [
      { 编号: "f1", 匹配: ["保留原方案"], 改动天数: 0 },
      { 编号: "f2", 匹配: ["周日少外出"], 改动天数: 1 },
    ] };
    const valid = { order: ["f1", "f2"], reason: "保留原方案" };
    expect(readRanking(JSON.stringify(valid), input)).toEqual({ first: 0, reason: "保留原方案" });
    for (const extra of [
      { voice: "退出" }, { side: "左" }, { confirmed: true }, { facts: { complete: true } },
      { order: ["f1", "steady-walk"] }, { reason: "改为下肢灵活性" },
    ]) expect(() => readRanking(JSON.stringify({ ...valid, ...extra }), input)).toThrow();
  });

  it("周三午间活动保留。伪装成主课会改变原晚间时长与全身拉伸的可用性", () => {
    const lunch: TimedEntry = { date, kind: "recovery", relaxId: "lunch", start: "12:40", end: "12:55" };
    const dinner = { ...lunch, relaxId: "walk", start: "20:00", end: "20:15" };
    const stretch = { ...dinner, relaxId: "stretch" };
    const fake: TimedEntry = { date, kind: "formal", start: "17:00", end: "18:00" };
    expect(timelineProblem([lunch], spec, 2)).toBeNull();
    expect(timelineProblem([lunch, dinner], spec, 2)).toContain("20 分钟");
    expect(timelineProblem([lunch, fake, dinner], spec, 2)).toBeNull();
    expect(timelineProblem([lunch, stretch], spec, 2)).toBeNull();
    expect(timelineProblem([lunch, fake, stretch], spec, 2)).toContain("不能与正式训练同日安排");
  });

  it("培训正常结束后的第二周四节原课均不触发首周真人讲解", () => {
    const profile = { product, age: "a18", progress: {}, progressLog: [], conditions: {}, choices: ["table-row"],
      segments: [{ n: 1, product, type: "标准", week: 2, start: "2026-10-26", training: true }] };
    const titles = days.map(day => {
      const { course, parts } = exportCourse({ ...fixtures, profile, day, week: 2, training: { keep: false, group: "after" } });
      expect(course).toBeDefined();
      for (const part of parts ?? [course!]) expect(matchVoiceWindow(part)).toBeNull();
      return course!.name;
    });
    expect(titles).toEqual(["腿臀训练", "胸肩与核心", "背部与手臂", "全身循环"]);
  });

  it("T022 仍只匹配原培训。仅换成第二周、只换活动身份都不能借用同一段文稿", () => {
    const profile = { product, age: "a18", progress: {}, progressLog: [], conditions: {},
      segments: [{ n: 1, product, type: "标准", week: 1, start: "2026-10-26", training: true }] };
    const { course } = exportCourse({ ...fixtures, profile, day: days[0], week: 1, training: { keep: true, group: "training" } });
    expect(course).toBeDefined();
    expect(matchVoiceWindow(course!)).toMatchObject({ itemIndex: 0, phaseGroup: "ex-0-explain" });
    for (const changed of [{ week: 2 }, { day: "stretch" }, { day: "walk" }]) {
      expect(matchVoiceWindow({ ...course!, source: { ...course!.source, ...changed } })).toBeNull();
    }
  });
});
