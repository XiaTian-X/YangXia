// v4 阶段 9（9b）：培训期判定、第 1 周放行、掌握评估和旧档兼容。注明真实模板的用例在缺模板时跳过。
import { describe, expect, it } from "vitest";
import {
  ASSESS_FORMAT,
  assessmentForm,
  buildAssessContext,
  checkRecord,
  collectProgressIssues,
  reviewForm,
  intakeForm,
  masteryConclusion,
  masteryLocked,
  nextWeekEntry,
  profileFromIntake,
  REVIEW_FORMAT,
  trainingIssues,
  trainingRule,
  trainingExportFor,
  week1Decision,
  week1Passes,
  type ProfileBundle,
  type TemplateBundle,
} from "../src/index.ts";
import { loadTemplates, templatesDir } from "../src/node.ts";
import { fitAge, fixtureManifest, fixturePlans, fixtureReadProduct, fixtureRules } from "./helpers.ts";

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
function concluded<T extends Obj>(ctx: ReturnType<typeof ctxOf>, a: T) {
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

describe("快照之外的互斥档案反例", () => {
  it("健身房减量首周按已有培训经历可选择培训，青少年和长者首周不能凭空使用培训后的提示", async () => {
    if (!(await templatesDir())) return;
    const t = await loadTemplates();
    for (const age of ["18-39", "40-64"]) {
      const product = age + "岁-健身房版";
      const segs = [1, 2, 3, 4].map((week) => ({ n: 1, type: "标准", week, start: day(7 * (week - 1)), product, training: false }));
      segs.push({ n: 2, type: "减量", week: 1, start: day(28), product, training: true });
      const ctx = ctxOf(t, profile(segs, { venue: "gym", age: age === "18-39" ? "a18" : "a40" }), { assessments: [entry(2)] });
      expect(trainingRule(ctx, 1).result).toBe("choose");
      expect(trainingIssues(ctx).some((i) => i.path.includes("segments[4]") && i.message.includes("没有培训期"))).toBe(false);
    }
    for (const product of [CHAIR, "13-17岁-纯徒手版"]) {
      const p = profile([{ n: 1, type: "标准", week: 1, start: day(0), product, training: true }]);
      expect(trainingExportFor(ctxOf(t, p), 1).group).toBe("training");
      delete p.trainingSince;
      delete p.segments[0].training;
      expect(trainingExportFor(ctxOf(t, p), 1).group).toBe("untrained");
    }
  });
});

describe("第 1 周放行表（方案 4.2）", () => {
  it("暂停间隔的无不适训练只在用尽次数时按模板进入第 2 周，正式核对与表单一致", () => {
    const t = { manifest: fixtureManifest(), plans: fixturePlans(), rules: fixtureRules(), readProduct: fixtureReadProduct };
    const now = new Date(day(22) + "T02:00Z");
    const w1 = [0, 7, 14].map(n => ({ n: 1, type: "标准", week: 1, start: day(n), product: HOME,
      ...(n === 0 ? { training: true } : {}) }));
    const w2 = { ...w1[2], week: 2, start: day(22) };
    const bundle = {
      profile: profile(w1), timeZone: "Asia/Shanghai", assessments: [entry(0)], courses: [], docs: [],
      reviews: w1.map(w => w.start + "-第1周.md"),
      reviewData: Object.fromEntries(w1.map(w => [w.start + "-第1周.json",
        { schema: REVIEW_FORMAT, start: w.start, week: 1, trainings: 1, symptoms: false, moves: [] }])),
      pausedWeekStarts: [day(14)], calendar: { paused: true, entries: [] },
      // 当地时间刚过第八天零点。不得挪入前七天的次数或替代原周评估。
      sessions: [{ name: "打卡/间隔.json", raw: { startedAt: day(20) + "T16:01Z", items: [{ setsDone: 1 }] } }],
    };
    const evidence = reviewForm(bundle, t, { now });
    if ("error" in evidence) throw Error(evidence.error);
    expect(evidence).toMatchObject({ minTrainings: 0, pauseGap: { trained: true, restricted: false } });
    expect(evidence.next.filter(o => o.allowed)).toMatchObject([{ value: "advance" }]);
    const last = day(14) + "-第1周.json";
    const retained = reviewForm({ ...bundle, pausedWithinWeek: [day(14)], reviewData: {
      ...bundle.reviewData, [last]: { ...bundle.reviewData[last], trainings: 0 },
    } }, t, { now });
    if ("error" in retained) throw Error(retained.error);
    expect(retained.training).toMatchObject({ attempt: 3, next: "repeat" });
    expect(retained.next.filter(o => o.allowed)).toMatchObject([{ value: "repeat" }]);
    const resumed = { ...bundle, calendar: { paused: false, entries: [] }, profile: profile([...w1, w2]) };
    const gapErrors = (b: ProfileBundle) => collectProgressIssues(b, t, { now }).filter(i => i.message.includes("暂停跨周"));
    expect(gapErrors(resumed)).toHaveLength(0);
    // 不能凭间隔中的练习把其他周也放行。
    const mastered = concluded(buildAssessContext(bundle, t, { now }),
      mastery(1, day(20), ["covered", "breath", "form", "force"], { start: day(14) }));
    expect(gapErrors({ ...resumed, assessments: [...resumed.assessments, mastered] })).toHaveLength(1);
    expect(gapErrors({ ...resumed, profile: profile(w1.concat(w2), { trainingSince: undefined }) })).toHaveLength(1);
  });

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
    // 档案当地周一凌晨，复盘还没写，第三遍也不能提示推进。
    const hurt = { name: "打卡/不适.json", raw: { startedAt: day(13) + "T17:00:00Z", symptoms: { chest: true } } };
    expect(week1Decision(ctxOf(t, p3, { assessments: [entry(0)], sessions: [hurt] }), 2)).toMatchObject({ symptoms: true, next: "repeat" });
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

describe("掌握评估对照本周培训安排", () => {
  const t = { manifest: fixtureManifest(), plans: fixturePlans(), rules: fixtureRules(), readProduct: fixtureReadProduct };
  function form(product: string, choices: string[], type = "标准", other?: string) {
    const { age, venue } = t.plans.products[product];
    const p = profile([{ n: 1, type, week: 1, start: day(0), product, training: true }], {
      age, venue, choices, stage: age === "a13" ? "初中" : "18–39 岁",
    });
    fitAge(p, age);
    return assessmentForm({ profile: p, timeZone: "Asia/Shanghai", sessions: [], reviewData: {}, courses: [], assessments: [], docs: [] },
      t, "培训", { product: other, now: new Date(day(6) + "T12:00:00Z") });
  }

  it("成人无划船支撑时仍有交替讲解和按顺序插入的手动卡，不列无关器材", () => {
    const f = form("18-39岁-纯徒手版", ["no-row-support"]);
    if ("error" in f) throw Error(f.error);
    const cards = f.mastery!.cards;
    const ids = cards.map(c => c.exercise);
    expect(ids).toContain("dead-bug");
    expect(ids.slice(ids.indexOf("wall-angel"), ids.indexOf("side-plank") + 1))
      .toEqual(["wall-angel", "shoulder-tap", "side-plank"]);
    expect(cards.find(c => c.exercise === "shoulder-tap")).toMatchObject({
      name: "平板肩点·跪姿", points: t.plans.products[f.product].cues!["shoulder-tap"].points,
    });
    expect(ids.filter(x => ["table-row", "door-row", "low-bar-row"].includes(x))).toEqual([]);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("青少年第 1 周只列本周轮换项和实际选用的门框，不带低杠", () => {
    const f = form("13-17岁-纯徒手版", ["door-row"]);
    if ("error" in f) throw Error(f.error);
    const ids = f.mastery!.cards.map(c => c.exercise);
    expect(ids).toEqual(expect.arrayContaining(["plank", "door-row", "shoulder-tap"]));
    expect(ids.filter(x => ["dead-bug", "table-row", "a13-bar-row"].includes(x))).toEqual([]);
  });

  it("健身房减量首周只取 A、B、C，不能改用别的成品做掌握评估", () => {
    const product = "18-39岁-健身房版";
    const f = form(product, [], "减量");
    if ("error" in f) throw Error(f.error);
    const ids = f.mastery!.cards.map(c => c.exercise);
    expect(ids).toEqual(expect.arrayContaining(["gym-smith-squat", "gym-chest-press", "gym-seated-row"]));
    expect(ids).not.toContain("gym-goblet-squat");
    expect(form(product, [], "减量", HOME)).toMatchObject({ error: expect.stringContaining("当前培训周") });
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

describe("阶段 9 审查修订（核心库）", () => {
  it("真实模板：第 3 遍没掌握、这一周有不适：复盘表单能选重来（推不了第 2 周、也不会因为用完次数卡死）", async () => {
    if (!(await templatesDir())) return;
    const t = await loadTemplates();
    const w1 = (k: number) => ({ n: 1, type: "标准", week: 1, start: day(7 * k), product: HOME, ...(k === 0 ? { training: true } : {}) });
    const p3 = profile([w1(0), w1(1), w1(2)]);
    const bundle = { profile: p3, timeZone: "Asia/Shanghai", sessions: [], reviewData: {}, courses: [], assessments: [entry(0)], docs: [] } as never;
    const now = new Date(`${day(21)}T02:00:00Z`);
    const calm = reviewForm(bundle, t, { now }) as Obj;
    expect(calm.training).toMatchObject({ next: "afterMax" });
    expect(calm.next.find((o: Obj) => o.value === "repeat")).toMatchObject({ allowed: false });
    const sick = reviewForm(bundle, t, { now, symptoms: true }) as Obj;
    expect(sick.training).toMatchObject({ next: "repeat", reason: expect.stringMatching(/这一周有不适/) });
    expect(sick.next.find((o: Obj) => o.value === "repeat")).toMatchObject({ allowed: true });
    expect(sick.next.find((o: Obj) => o.value === "advance")).toMatchObject({ allowed: false });
    // 存下有不适的复盘以后，档案核对照"有不适一律重来"放行第 4 遍
    const p4 = profile([w1(0), w1(1), w1(2), w1(3)]);
    const rd = { [`${day(14)}-第1周.json`]: { schema: REVIEW_FORMAT, start: day(14), week: 1, trainings: 3, symptoms: true, moves: [] } };
    expect(trainingIssues(ctxOf(t, p4, { assessments: [entry(0)], reviewData: rd })).filter((i) => i.level === "error")).toEqual([]);
  });

  it("真实模板：掌握评估只核对掌握没有；之后复盘有不适、补传的记录改了要领那一项，都不把档案锁死", async () => {
    if (!(await templatesDir())) return;
    const t = await loadTemplates();
    const p = profile([{ n: 1, type: "标准", week: 1, start: day(0), product: HOME, training: true }]);
    const ctx = ctxOf(t, p, { assessments: [entry(0)] });
    const done = concluded(ctx, mastery(1, day(6), ["covered", "breath", "form", "force"], { start: day(0) }));
    expect(done.raw.conclusion).toMatchObject({ result: "掌握", next: "week2" });
    // 之后复盘勾了有不适：放行改成重来，存的 next 不再逐字比
    const sick = { [`${day(0)}-第1周.json`]: { schema: REVIEW_FORMAT, start: day(0), week: 1, trainings: 3, symptoms: true, moves: [] } };
    const after = ctxOf(t, p, { assessments: [entry(0), done], reviewData: sick });
    expect(checkRecord(after, done as never, HOME, false).filter((i) => i.level === "error")).toEqual([]);
    // 已经进了第 2 周，才补传一条"做不到下限"：只提醒，不报错
    const badRec = [{ name: "打卡/late.json", raw: { startedAt: `${day(3)}T01:00:00.000Z`, items: [{ exercise: "squat", setsPlanned: 2, setsDone: 2, feel: "做不到下限或后面几下变形" }] } }];
    const p2 = profile([{ n: 1, type: "标准", week: 1, start: day(0), product: HOME, training: true }, { n: 1, type: "标准", week: 2, start: day(7), product: HOME }]);
    const late = ctxOf(t, p2, { assessments: [entry(0), done], sessions: badRec });
    const issues = checkRecord(late, done as never, HOME, false);
    expect(issues.filter((i) => i.level === "error")).toEqual([]);
    expect(issues.map((i) => i.message).join("\n")).toMatch(/评估以后补传的练习记录/);
    // 还在第 1 周（没往后走）：评估之前就有这条记录，手写"掌握"、不带 blocked，照样报错
    const still = ctxOf(t, p, { assessments: [entry(0), done], sessions: badRec });
    expect(checkRecord(still, done as never, HOME, false).map((i) => i.code)).toContain("CONCLUSION_MISMATCH");
    // 手改结论（四项没全是却写掌握）照样报错
    const forged = { ...done, raw: { ...done.raw, tests: done.raw.tests.map((x: Obj) => (x.id === "force" ? { ...x, value: 0 } : x)) } };
    expect(checkRecord(ctx, forged as never, HOME, false).map((i) => i.code)).toContain("CONCLUSION_MISMATCH");
  });

  it("真实模板：同一周几份掌握评估按日期、序号取最后一份；排了下一周以后不能隔太久补做", async () => {
    if (!(await templatesDir())) return;
    const t = await loadTemplates();
    const w1 = { n: 1, type: "标准", week: 1, start: day(0), product: HOME, training: true };
    const p = profile([w1]);
    const ctx = ctxOf(t, p, { assessments: [entry(0)] });
    const first = concluded(ctx, mastery(1, day(6), ["covered", "breath", "form"], { start: day(0) }));
    const second = { ...concluded(ctx, mastery(1, day(6), ["covered", "breath", "form", "force"], { start: day(0) })), name: `评估/${day(6)}-培训-2.json` };
    // 命令行按文件名读："-2" 排在前面；取的仍是 -2（后做的那份）
    expect(week1Decision(ctxOf(t, p, { assessments: [entry(0), second, first] }), 0)).toMatchObject({ mastery: "掌握" });
    const moved = profile([w1, { n: 1, type: "标准", week: 2, start: day(7), product: HOME }]);
    const lateOne = mastery(1, day(20), ["covered", "breath", "form", "force"], { start: day(0) });
    const mctx = ctxOf(t, moved, { assessments: [entry(0)] });
    expect(checkRecord(mctx, concluded(mctx, lateOne) as never, HOME, false).map((i) => i.message).join("\n")).toMatch(/最晚 .* 做，之后不能补/);
  });

  it("真实模板：trainingSince 只能是建档那天或某一段开始那天；写了 training 的档案不能删 trainingSince", async () => {
    if (!(await templatesDir())) return;
    const t = await loadTemplates();
    const segs = [{ n: 1, type: "标准", week: 1, start: day(0), product: HOME, training: true }];
    const msgs = (p: Obj) => trainingIssues(ctxOf(t, p, { assessments: [entry(0)] })).map((i) => i.message).join("\n");
    expect(msgs(profile(segs))).not.toMatch(/trainingSince/);
    expect(msgs(profile(segs, { trainingSince: day(30) }))).toMatch(/trainingSince 只能是建档那天/);
    const { trainingSince: _drop, ...noSince } = profile(segs);
    expect(msgs(noSince)).toMatch(/截止点不能删/);
  });
});
