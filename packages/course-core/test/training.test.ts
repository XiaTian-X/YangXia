// v4 阶段 9（9b）：培训期判定（五条规则）、第 1 周放行表、掌握评估结论、旧档案截止点、建档写培训期。用真实模板（不在时跳过）。
import { describe, expect, it } from "vitest";
import {
  ASSESS_FORMAT,
  buildAssessContext,
  intakeForm,
  masteryConclusion,
  masteryLocked,
  nextWeekEntry,
  profileFromIntake,
  REVIEW_FORMAT,
  trainingIssues,
  trainingRule,
  week1Decision,
  week1Passes,
  type TemplateBundle,
} from "../src/index.ts";
import { loadTemplates, templatesDir } from "../src/node.ts";

type Obj = Record<string, any>;
const HOME = "18-39岁-居家版";
const CHAIR = "65岁以上-椅子辅助版";
const day = (n: number) => new Date(Date.UTC(2026, 10, 2 + n)).toISOString().slice(0, 10);

function profile(segs: Obj[], extra: Obj = {}): Obj {
  return {
    code: "t", stage: "18–39 岁", age: "a18", venue: "home", product: segs[segs.length - 1].product, birth: "1996-05", body: "不记",
    startDate: segs[0].start, trainingSince: segs[0].start, screening: { answers: [], doctorCleared: true, date: segs[0].start, doctorDate: segs[0].start },
    conditions: { 高血压: false }, segments: segs, progress: {}, progressLog: [], ...extra,
  };
}
const entry = (base: number) => ({ name: `评估/${day(0)}-入门.json`, raw: { schema: ASSESS_FORMAT, date: day(0), kind: "入门", base } });
const mastery = (segment: number, start: string, ones: string[], extra: Obj = {}) => ({
  name: `评估/${start}-培训.json`,
  raw: { schema: ASSESS_FORMAT, date: start, kind: "培训", segment, start, tests: ["covered", "breath", "form", "force"].map((id) => ({ id, value: ones.includes(id) ? 1 : 0 })), ...extra },
});
function ctxOf(t: TemplateBundle, p: Obj, o: { assessments?: Obj[]; reviewData?: Obj; sessions?: Obj[] } = {}) {
  return buildAssessContext({ profile: p, timeZone: "Asia/Shanghai", sessions: (o.sessions ?? []) as never, reviewData: o.reviewData ?? {}, courses: [], assessments: (o.assessments ?? []) as never, docs: [] }, t, { now: new Date("2027-03-01T08:00:00Z") });
}
/** 掌握评估的结论照命令重算后写进去（像服务端那样）。 */
function concluded(ctx: ReturnType<typeof ctxOf>, a: Obj) {
  return { ...a, raw: { ...a.raw, conclusion: masteryConclusion(ctx, a as never) } };
}

describe("培训期判定（模板 training.order 五条）", () => {
  it("真实模板：新手第一段一定有；有基础的本人选；稳定期、旧档案没有", async () => {
    if (!(await templatesDir())) return;
    const t = await loadTemplates();
    const seg1 = [{ n: 1, type: "标准", week: 1, start: day(0), product: HOME }];
    expect(trainingRule(ctxOf(t, profile(seg1), { assessments: [entry(0)] }), 0)).toEqual({ rule: "firstInFamily", result: "required" });
    expect(trainingRule(ctxOf(t, profile(seg1)), 0).result).toBe("required"); // 没有入门评估按不是 2
    expect(trainingRule(ctxOf(t, profile(seg1), { assessments: [entry(2)] }), 0)).toEqual({ rule: "choose", result: "choose" });
    const { trainingSince: _s, ...old } = profile(seg1);
    expect(trainingRule(ctxOf(t, old, { assessments: [entry(0)] }), 0).result).toBe("none");
    const stable = [{ n: 1, type: "标准", phase: "稳定", week: 1, start: day(0), product: `${HOME}（稳定期）` }];
    expect(trainingRule(ctxOf(t, profile(stable), { assessments: [entry(2)] }), 0).result).toBe("none");
  });

  it("真实模板：65 岁以上第一段和新开的起始期段都有；没练完的家族再开一段一定有", async () => {
    if (!(await templatesDir())) return;
    const t = await loadTemplates();
    const senior = (segs: Obj[]) => profile(segs, { stage: "65 岁以上", age: "a65", venue: "chair", birth: "1956-05", conditions: { 家里没有别人: false } });
    const s1 = [{ n: 1, type: "标准", week: 1, start: day(0), product: CHAIR, training: true }];
    expect(trainingRule(ctxOf(t, senior(s1), { assessments: [entry(2)] }), 0).rule).toBe("firstInFamily");
    const s2 = [...s1, { n: 1, type: "标准", week: 2, start: day(7), product: CHAIR }, { n: 1, type: "标准", week: 3, start: day(14), product: CHAIR }, { n: 1, type: "标准", week: 4, start: day(21), product: CHAIR }, { n: 2, type: "标准", week: 1, start: day(28), product: CHAIR }];
    expect(trainingRule(ctxOf(t, senior(s2)), 1)).toEqual({ rule: "seniorNewSegment", result: "required" });
    // 成人：上一段培训期没练完（一直在第 1 周）就开了新的一段
    const u = [{ n: 1, type: "标准", week: 1, start: day(0), product: HOME, training: true }, { n: 2, type: "标准", week: 1, start: day(7), product: HOME }];
    expect(trainingRule(ctxOf(t, profile(u), { assessments: [entry(2)] }), 1)).toEqual({ rule: "unfinished", result: "required" });
  });

  it("真实模板：旧档案第一次开新段（trainingSince 等于这一段开始）那一段按没有，之后的段照常判定", async () => {
    if (!(await templatesDir())) return;
    const t = await loadTemplates();
    const segs = [{ n: 1, type: "标准", week: 4, start: day(0), product: HOME }, { n: 2, type: "标准", week: 1, start: day(7), product: HOME }, { n: 3, type: "标准", week: 1, start: day(14), product: HOME }];
    const p = profile(segs, { trainingSince: day(7), startDate: day(0) });
    expect(trainingRule(ctxOf(t, p, { assessments: [entry(2)] }), 1).result).toBe("none");
    expect(trainingRule(ctxOf(t, p, { assessments: [entry(2)] }), 2).result).toBe("choose");
  });
});

describe("第 1 周放行表（方案 4.2）", () => {
  it("真实模板：掌握进第 2 周；没掌握 / 没做重来；第 3 遍没掌握照 afterMax；有不适一律重来", async () => {
    if (!(await templatesDir())) return;
    const t = await loadTemplates();
    const w1 = (k: number) => ({ n: 1, type: "标准", week: 1, start: day(7 * k), product: HOME, ...(k === 0 ? { training: true } : {}) });
    const p1 = profile([w1(0)]);
    const base = ctxOf(t, p1, { assessments: [entry(0)] });
    expect(week1Decision(base, 0)).toMatchObject({ attempt: 1, mastery: "没做", next: "repeat" });
    const all = concluded(base, mastery(1, day(0), ["covered", "breath", "form", "force"]));
    expect(week1Decision(ctxOf(t, p1, { assessments: [entry(0), all] }), 0)).toMatchObject({ mastery: "掌握", next: "week2" });
    const three = concluded(base, mastery(1, day(0), ["covered", "breath", "form"]));
    expect(week1Decision(ctxOf(t, p1, { assessments: [entry(0), three] }), 0)).toMatchObject({ mastery: "没掌握", next: "repeat" });
    // 第 3 遍还没掌握：照 afterMax 进第 2 周，写建议找谁
    const p3 = profile([w1(0), w1(1), w1(2)]);
    expect(week1Decision(ctxOf(t, p3, { assessments: [entry(0)] }), 2)).toMatchObject({ attempt: 3, next: "afterMax", refer: expect.any(String) });
    // 用完次数：不能再练第 4 遍（profile check 拦下）；复盘侧栏列出每一遍
    const p4 = profile([w1(0), w1(1), w1(2), w1(3)]);
    expect(trainingIssues(ctxOf(t, p4, { assessments: [entry(0)] })).map((i) => i.message).join("\n")).toMatch(/已经练了 3 遍（最多 3 遍）：照规则进第 2 周/);
    expect(week1Passes(ctxOf(t, p3, { assessments: [entry(0), three] }), 2)).toEqual([
      { attempt: 1, start: day(0), end: day(6), mastery: "没掌握" },
      { attempt: 2, start: day(7), end: day(13), mastery: "没做" },
      { attempt: 3, start: day(14), end: day(20), mastery: "没做" },
    ]);
    // 有不适：第几遍、掌握没有都只能重来
    const sick = { [`${day(0)}-第1周.json`]: { schema: REVIEW_FORMAT, start: day(0), week: 1, trainings: 3, symptoms: true, moves: [] } };
    expect(week1Decision(ctxOf(t, p1, { assessments: [entry(0), all], reviewData: sick }), 0)).toMatchObject({ symptoms: true, next: "repeat" });
  });

  it("真实模板：profile check 拦下没掌握就进第 2 周、该有培训期却写没有；nextWeekEntry 不抄 training", async () => {
    if (!(await templatesDir())) return;
    const t = await loadTemplates();
    const segs = [{ n: 1, type: "标准", week: 1, start: day(0), product: HOME, training: true }, { n: 1, type: "标准", week: 2, start: day(7), product: HOME }];
    const msgs = trainingIssues(ctxOf(t, profile(segs), { assessments: [entry(0)] })).map((i) => i.message).join("\n");
    expect(msgs).toMatch(/培训期第 1 遍之后不能进第 2 周/);
    const off = [{ ...segs[0], training: false }];
    expect(trainingIssues(ctxOf(t, profile(off), { assessments: [entry(0)] })).map((i) => i.message).join("\n")).toMatch(/一定有培训期（规则 firstInFamily）/);
    expect(nextWeekEntry(profile([segs[0]]), "repeat")).not.toHaveProperty("training");
  });
});

describe("掌握评估的结论", () => {
  it("真实模板：四项全是才掌握；这一周最后一次记'做不到下限'的动作让要领按否；65 岁以上要家人在场", async () => {
    if (!(await templatesDir())) return;
    const t = await loadTemplates();
    const p = profile([{ n: 1, type: "标准", week: 1, start: day(0), product: HOME, training: true }]);
    const ctx = ctxOf(t, p, { assessments: [entry(0)] });
    expect(masteryConclusion(ctx, mastery(1, day(0), ["covered", "breath", "form", "force"]) as never)).toMatchObject({ result: "掌握", next: "week2", attempt: 1 });
    expect(masteryConclusion(ctx, mastery(1, day(0), ["covered", "breath", "force"]) as never)).toMatchObject({ result: "没掌握", next: "repeatWeek1" });
    const sess = (at: string, feel: string) => ({ name: `打卡/${at}.json`, raw: { startedAt: `${at}T01:00:00.000Z`, items: [{ exercise: "squat", setsPlanned: 2, setsDone: 2, feel }] } });
    const feelCtx = ctxOf(t, p, { assessments: [entry(0)], sessions: [sess(day(1), "做不到下限或后面几下变形"), sess(day(3), "能做到下限，最后两下有点难")] });
    expect(masteryConclusion(feelCtx, mastery(1, day(0), ["covered", "breath", "form", "force"]) as never)).toMatchObject({ result: "掌握" }); // 最后一次不是"做不到下限"
    const badCtx = ctxOf(t, p, { assessments: [entry(0)], sessions: [sess(day(3), "做不到下限或后面几下变形")] });
    expect(masteryConclusion(badCtx, mastery(1, day(0), ["covered", "breath", "form", "force"]) as never)).toMatchObject({ result: "没掌握", blocked: ["form"] });
    expect(masteryLocked(badCtx, "a18·home", day(0))).toEqual({ item: "form", feel: "做不到下限或后面几下变形", moves: ["squat"] });
    expect(masteryLocked(feelCtx, "a18·home", day(0))).toBeNull();
    // 按档案时区算哪一天：这一周第一天早上 7 点（UTC 是前一天 23 点）练的也算这一周
    const early = ctxOf(t, p, { assessments: [entry(0)], sessions: [{ name: "打卡/early.json", raw: { startedAt: `${day(-1)}T23:00:00.000Z`, items: [{ exercise: "squat", setsPlanned: 2, setsDone: 2, feel: "做不到下限或后面几下变形" }] } }] });
    expect(masteryLocked(early, "a18·home", day(0))?.moves).toEqual(["squat"]);
    const sp = profile([{ n: 1, type: "标准", week: 1, start: day(0), product: CHAIR, training: true }], { stage: "65 岁以上", age: "a65", venue: "chair", birth: "1956-05" });
    const sctx = ctxOf(t, sp);
    expect(masteryConclusion(sctx, mastery(1, day(0), ["covered", "breath", "form", "force"]) as never)).toMatchObject({ result: "没掌握" });
    expect(masteryConclusion(sctx, mastery(1, day(0), ["covered", "breath", "form", "force"], { companion: true }) as never)).toMatchObject({ result: "掌握" });
  });
});

describe("建档写培训期", () => {
  it("真实模板：向导组装的档案写 trainingSince 和第一段的 training；base 2 的照本人选", async () => {
    if (!(await templatesDir())) return;
    const t = await loadTemplates();
    const tt = { manifest: t.manifest, plans: t.plans!, rules: t.rules! };
    const answers: Obj = { stage: "18–39 岁", venue: "home", product: HOME, conditions: { 高血压: false } };
    const f = intakeForm(tt, answers);
    expect(f.training?.mode).toBe("chooseIfBase2");
    answers.screening = Object.fromEntries((f.screening?.items ?? []).map((x) => [x, "否"]));
    const input = { answers, code: "t1", startDate: day(0), timezone: "Asia/Shanghai", choices: ["table-row"] };
    const p0 = profileFromIntake(tt, { ...input, entryBase: 0 } as never) as { profile: Obj };
    expect(p0.profile.trainingSince).toBe(day(0));
    expect(p0.profile.segments[0].training).toBe(true);
    const p2 = profileFromIntake(tt, { ...input, entryBase: 2 } as never) as { profile: Obj };
    expect(p2.profile.segments[0].training).toBe(false);
    const p2y = profileFromIntake(tt, { ...input, entryBase: 2, training: true } as never) as { profile: Obj };
    expect(p2y.profile.segments[0].training).toBe(true);
    expect(intakeForm(tt, { stage: "65 岁以上", product: CHAIR }).training?.mode).toBe("required");
  });
});
