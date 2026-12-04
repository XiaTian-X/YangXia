// v4 阶段 9（9c）：培训期课程的导出和拆分（方案 4.4，决定 1、3、5–8）。用真实模板（不在时跳过）。
import { describe, expect, it } from "vitest";
import {
  ASSESS_FORMAT,
  assessmentForm,
  buildAssessContext,
  buildAssessmentRecord,
  buildSheet,
  buildTimeline,
  checkCourse,
  checkPlanCourse,
  coursePartOf,
  DECLARATION,
  courseIdFor,
  estimateCourseSeconds,
  explainSeconds,
  exportCourse,
  exportProfileCourse,
  fieldVisible,
  masteryConclusion,
  PROFILE_FORMAT,
  REVIEW_FORMAT,
  reviewForm,
  SESSION_FORMAT,
  trainingCount,
  trainingExportFor,
  type Course,
  type ProfileBundle,
  type TemplateBundle,
  validateCourse,
} from "../src/index.ts";
import { loadTemplates, templatesDir } from "../src/node.ts";

type Obj = Record<string, any>;
const HOME = "18-39岁-居家版";
const CHAIR = "65岁以上-椅子辅助版";
const day = (n: number) => new Date(Date.UTC(2026, 0, 5 + n)).toISOString().slice(0, 10);
const noon = (d: string) => new Date(`${d}T04:00:00.000Z`);
const ID = /^c_[a-z0-9]{6,40}$/;

function profileOf(t: TemplateBundle, product: string, segs: Obj[], extra: Obj = {}): Obj {
  const prod = t.manifest.products.find((x) => x.name === product)!;
  const items = t.manifest.intake.screening.find((x) => x.age === prod.age)?.items ?? [];
  const a65 = prod.age === "a65";
  return {
    schema: PROFILE_FORMAT, code: "测培训", timezone: "Asia/Shanghai", startDate: segs[0].start, trainingSince: segs[0].start,
    stage: a65 ? "65 岁以上" : "18–39 岁", age: prod.age, venue: prod.venue, product: segs[segs.length - 1].product, birth: a65 ? "1955-05" : "1995-05",
    ...(a65 ? { habitBase: { 散步: 20 } } : { body: "不记", choices: ["table-row"] }),
    conditions: a65 ? { 家里没有别人: false } : { 高血压: false, 没地方跳: false },
    screening: { answers: items.map((item: string) => ({ item, answer: "否" })), doctorCleared: a65, date: segs[0].start, ...(a65 ? { doctorDate: segs[0].start } : {}) },
    segments: segs, progress: {}, progressLog: [], ...extra,
  };
}

const ctxOf = (t: TemplateBundle, p: Obj, assessments: Obj[] = [], reviewData: Obj = {}) =>
  buildAssessContext({ profile: p, timeZone: "Asia/Shanghai", sessions: [], reviewData, courses: [], assessments: assessments as never, docs: [] }, t, { now: noon(day(40)) });
const mastery = (start: string, ok: boolean) => ({
  name: `评估/${start}-培训.json`,
  raw: { schema: ASSESS_FORMAT, date: start, kind: "培训", segment: 1, start, tests: ["covered", "breath", "form", "force"].map((id) => ({ id, value: ok ? 1 : 0 })), conclusion: { result: ok ? "掌握" : "没掌握" } },
});
const w1 = (k: number, product = HOME) => ({ n: 1, type: "标准", week: 1, start: day(7 * k), product, ...(k === 0 ? { training: true } : {}) });

function exp(t: TemplateBundle, p: Obj, week: number, dayName: string, ctx = ctxOf(t, p)) {
  return exportCourse({ plans: t.plans!, rules: t.rules!, manifest: t.manifest, profile: p, week, day: dayName, training: trainingExportFor(ctx, week) });
}
const check = (t: TemplateBundle, p: Obj, c: Course, ctx = ctxOf(t, p)) =>
  checkCourse(c, { manifest: t.manifest, readProduct: t.readProduct, profile: p, plans: t.plans, rules: t.rules, trainingFor: (w) => trainingExportFor(ctx, w), now: noon(day(40)), timeZone: "Asia/Shanghai" })
    .filter((i) => i.level === "error");

describe("培训期课程的导出", () => {
  it("真实模板：培训周带呼吸练习、讲解字速、每个动作的要领卡；播放设置照 breathCue.training，不受档案偏好影响；核对 0 错误", async () => {
    if (!(await templatesDir())) return;
    const t = await loadTemplates();
    const p = profileOf(t, HOME, [w1(0)], { playback: { breathLead: 1, breathAfter: "quiet", countTiming: "on-rep" } });
    const r = exp(t, p, 1, "A");
    const c = r.course!;
    const tr = (t.rules as Obj).training.byProduct["a18·home"];
    expect(c.coaching).toMatchObject({ training: true, explain: { charsPerSecond: tr.explain.charsPerSecond }, prefs: { breathLead: "all", breathAfter: "pluck", countTiming: "on-rep" } });
    expect(c.coaching!.breathing).toMatchObject({ text: tr.breathing.text, inhale: 4, exhale: 6, count: 6 });
    const items = c.blocks.flatMap((b) => b.items);
    expect(items.every((it) => it.cues && it.cues.how && it.cues.points && it.cues.errors && it.cues.force)).toBe(true);
    const card = (t.plans!.products[HOME] as Obj).cues[items[0].exercise];
    if (card) expect(items[0].cues).toMatchObject({ points: card.points, errors: card.errors, force: card.force });
    expect(validateCourse(c).issues.filter((i) => i.level === "error")).toEqual([]);
    expect(check(t, p, c)).toEqual([]);
    // 培训期的课呼吸提示锁定：手改成领 2 次、安静，报错（不是只提醒）
    const edited = { ...c, coaching: { ...c.coaching!, prefs: { ...c.coaching!.prefs, breathLead: 2, breathAfter: "quiet" } } } as Course;
    expect(check(t, p, edited).map((i) => i.path).join()).toMatch(/coaching\.prefs/);
    // 不带培训期的同一节课去核对：报错（培训期的内容对不上）
    const plain = { ...c, coaching: { prefs: c.coaching!.prefs }, blocks: c.blocks.map((b) => ({ ...b, items: b.items.map(({ cues: _c, ...it }) => it) })) } as Course;
    expect(check(t, p, plain).map((i) => i.path).join()).toMatch(/coaching\.training/);
  });

  it("真实模板：掌握了进第 2 周——不带培训期的内容，播放设置照 after 起步（本人改过的照本人的）；按秒数的动作有逐项下限", async () => {
    if (!(await templatesDir())) return;
    const t = await loadTemplates();
    const segs = [w1(0), { n: 1, type: "标准", week: 2, start: day(7), product: HOME }];
    const p = profileOf(t, HOME, segs);
    const ctx = ctxOf(t, p, [mastery(day(0), true)]);
    expect(trainingExportFor(ctx, 2)).toEqual({ keep: false, group: "after" });
    const c = exp(t, p, 2, "A", ctx).course!;
    expect(c.coaching?.training).toBeUndefined();
    expect(c.coaching?.prefs).toEqual({ breathLead: 2, breathAfter: "quiet" });
    if (c.blocks.some((b) => b.items.some((it) => it.mode === "timed"))) expect(c.coaching?.timedFloor).toBe("pluck");
    const mine = profileOf(t, HOME, segs, { playback: { breathAfter: "pluck" } });
    expect(exp(t, mine, 2, "A", ctxOf(t, mine, [mastery(day(0), true)])).course!.coaching?.prefs).toEqual({ breathLead: 2, breathAfter: "pluck" });
    expect(check(t, p, c, ctx)).toEqual([]);
  });

  it("真实模板：第 1 周练满 3 遍没掌握，后面几周保留讲解；估算超过上限就在动作之间拆，每部分 id 合格式、不重复，核对 0 错误", async () => {
    if (!(await templatesDir())) return;
    const t = await loadTemplates();
    const segs = [w1(0), w1(1), w1(2), { n: 1, type: "标准", week: 2, start: day(21), product: HOME }, { n: 1, type: "标准", week: 3, start: day(28), product: HOME }];
    const p = profileOf(t, HOME, segs);
    const ctx = ctxOf(t, p, [mastery(day(0), false), mastery(day(7), false), mastery(day(14), false)]);
    expect(trainingExportFor(ctx, 3)).toEqual({ keep: true, group: "training" });
    const max = (t.rules as Obj).training.byProduct["a18·home"].split.maxMinutes * 60;
    let split = 0;
    for (const d of t.plans!.products[HOME].segments["标准"].days) {
      const r = exp(t, p, 3, d, ctx);
      if (!r.course) continue;
      const whole = estimateCourseSeconds(r.course);
      if (!r.parts) { expect(whole).toBeLessThanOrEqual(max); continue; }
      split++;
      expect(whole).toBeGreaterThan(max);
      const ids = r.parts.map((c) => c.id);
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids.every((x) => ID.test(x))).toBe(true);
      r.parts.forEach((c, i) => {
        expect(c.coaching?.part).toEqual({ n: i + 1, of: r.parts!.length });
        expect(c.coaching?.breathing).toBeTruthy();
        expect(c.name).toMatch(new RegExp(`第 ${i + 1} 部分$`));
        expect(coursePartOf(c.id, c.source as never)).toEqual({ n: i + 1, of: r.parts!.length });
        // 一个单位自己超过上限的才单独超
        if (c.blocks.flatMap((b) => b.items).length > 1) expect(estimateCourseSeconds(c)).toBeLessThanOrEqual(max);
        expect(check(t, p, c, ctx)).toEqual([]);
      });
      // 不拆的整节课拿去核对：要拆
      expect(checkPlanCourse(r.course, t.plans!, t.rules!, t.manifest, p, undefined, trainingExportFor(ctx, 3)).map((i) => i.path).join()).toMatch(/coaching\.part/);
      // 几部分里写错第几部分：报错
      const wrong = { ...r.parts[0], coaching: { ...r.parts[0].coaching, part: { n: 2, of: r.parts.length } } } as Course;
      expect(checkPlanCourse(wrong, t.plans!, t.rules!, t.manifest, p, undefined, trainingExportFor(ctx, 3)).some((i) => i.level === "error")).toBe(true);
    }
    // 方案 2.4 的估算：居家用完次数以后的第 2–4 周有超过 38 分钟的
    expect(split).toBeGreaterThan(0);
  });

  it("真实模板：手写课程写了要领卡、培训期的内容报错；要领卡里有这个年龄段的红线词报错", async () => {
    if (!(await templatesDir())) return;
    const t = await loadTemplates();
    const p = profileOf(t, CHAIR, [w1(0, CHAIR)]);
    const c = exp(t, p, 1, t.plans!.products[CHAIR].segments["标准"].days[0]).course!;
    expect(c.coaching?.training).toBe(true);
    expect(check(t, p, c)).toEqual([]);
    const { plan: _p, ...src } = c.source as Obj;
    const hand = checkCourse({ ...c, source: src }, { manifest: t.manifest, readProduct: t.readProduct }).filter((i) => i.level === "error").map((i) => i.path).join();
    expect(hand).toMatch(/cues/);
    expect(hand).toMatch(/coaching\.training/);
    const bad = JSON.parse(JSON.stringify(c)) as Course;
    bad.blocks[0].items[0].cues!.points += "；用力时憋气";
    expect(check(t, p, bad).map((i) => i.message).join()).toMatch(/红线词「憋气」/);
  });

  it("长者培训在坐站起前单独领呼吸，首项计入拆分，后续部分仍从呼吸开始", async () => {
    if (!(await templatesDir())) return;
    const t = await loadTemplates();
    const p = profileOf(t, CHAIR, [w1(0, CHAIR)]);
    const first = exp(t, p, 1, "A");
    const c = first.course!;
    const stand = c.coaching!.manualStand!;
    const ex = c.coaching!.explain!;
    const timeline = buildTimeline(c);
    expect(c.coaching!.breathing).toMatchObject({ inhale: 4, exhale: 6, count: 6 });
    expect(timeline.events.some(e => e.state === "breathing")).toBe(false);
    expect(timeline.events[0].state).toBe("explain");
    expect(estimateCourseSeconds(c)).toBeCloseTo(timeline.totalDuration + 60 +
      explainSeconds(stand.cues, ex.charsPerSecond, ex.reminders) + stand.sets * (stand.reps * (1 + 2 + stand.down) + stand.rest));
    expect(first.notes.join("")).toContain("自然换气");
    expect(validateCourse({ ...c, coaching: { ...c.coaching, breathing: undefined } }).course).toBeNull();
    const segs = [w1(0, CHAIR), w1(1, CHAIR), w1(2, CHAIR),
      { n: 1, type: "标准", week: 2, start: day(21), product: CHAIR }];
    const next = profileOf(t, CHAIR, segs);
    const ctx = ctxOf(t, next, [0, 7, 14].map(d => mastery(day(d), false)));
    const parts = exp(t, next, 2, "A", ctx).parts!;
    expect(parts.length).toBeGreaterThan(1);
    parts.forEach((part, i) => {
      expect(!!part.coaching?.manualStand).toBe(i === 0);
      expect(buildTimeline(part).events.filter(e => e.state === "breathing")).toHaveLength(i === 0 ? 0 : 60);
      expect(estimateCourseSeconds(part)).toBeLessThanOrEqual(18 * 60);
      expect(check(t, next, part, ctx)).toEqual([]);
    });
  });

  it("真实模板：模板发布了课程上的提醒（头晕就停、坐着听）就照原话带上，讲解时长跟着算", async () => {
    if (!(await templatesDir())) return;
    const t = await loadTemplates();
    const rules = JSON.parse(JSON.stringify(t.rules)) as Obj;
    const bp = rules.training.byProduct["a65·chair"];
    const rem = [{ id: "seated", at: "start", text: "坐着听讲解。" }, { id: "dizzy", at: "end", text: "觉得头晕，就停下来正常呼吸。" }];
    bp.explain.reminders = rem;
    bp.breathing.reminders = [{ id: "dizzy", text: "觉得头晕，就停下来正常呼吸。" }];
    const t2 = { ...t, rules } as unknown as TemplateBundle;
    const p = profileOf(t2, CHAIR, [w1(0, CHAIR)]);
    const c = exp(t2, p, 1, t.plans!.products[CHAIR].segments["标准"].days[0], ctxOf(t2, p)).course!;
    expect(c.coaching?.explain?.reminders).toEqual(rem);
    expect(c.coaching?.breathing?.reminders).toEqual([{ id: "dizzy", text: "觉得头晕，就停下来正常呼吸。" }]);
    const it0 = c.blocks[0].items[0];
    expect(explainSeconds(it0.cues!, 4, rem as never)).toBeGreaterThan(explainSeconds(it0.cues!, 4));
    expect(validateCourse(c).issues.filter((i) => i.level === "error")).toEqual([]);
    // 真模板（v4-phase9-reminders 合并以后）发布了提醒：照原话带上
    const real = (t.rules as Obj).training.byProduct["a65·chair"];
    const day0 = t.plans!.products[CHAIR].segments["标准"].days[0];
    if (real.explain?.reminders) expect(exp(t, p, 1, day0).course!.coaching?.explain?.reminders).toEqual(real.explain.reminders);
    // 没发布提醒的模板：课程里没有
    const bare = JSON.parse(JSON.stringify(t.rules)) as Obj;
    delete bare.training.byProduct["a65·chair"].explain.reminders;
    delete bare.training.byProduct["a65·chair"].breathing.reminders;
    const t3 = { ...t, rules: bare } as unknown as TemplateBundle;
    expect(exp(t3, p, 1, day0, ctxOf(t3, p)).course!.coaching?.explain?.reminders).toBeUndefined();
  });
});

describe("几部分只算一次", () => {
  it("同一天同一节课的几部分算一次训练、轮换计数只加一；不拆的课同一天练两次照旧算两次；改过的 id 认不出", () => {
    const src = { product: HOME, segment: 1, type: "标准", week: 2, day: "A", plan: "yangxia.plans/1", phase: "起始" };
    const rec = (id: string, at: string) => ({ raw: { schema: SESSION_FORMAT, course: { id, name: "x", source: src }, startedAt: `${at}T01:00:00.000Z` }, date: at });
    const p1 = courseIdFor(HOME, 1, "标准", 2, "A", false, { n: 1, of: 2 });
    const p2 = courseIdFor(HOME, 1, "标准", 2, "A", false, { n: 2, of: 2 });
    const whole = courseIdFor(HOME, 1, "标准", 2, "A", false);
    expect(trainingCount([rec(p1, day(7)), rec(p2, day(7))])).toBe(1);
    expect(trainingCount([rec(p1, day(7)), rec(p2, day(8))])).toBe(2);
    expect(trainingCount([rec(whole, day(7)), rec(whole, day(7))])).toBe(2);
    expect(coursePartOf(p2, src)).toEqual({ n: 2, of: 2 });
    expect(coursePartOf(whole, src)).toBeNull();
    expect(coursePartOf("c_zzzzzzz", src)).toBeUndefined();
  });

  it("真实模板：复盘表单的最少训练次数、导出时的轮换计数按几部分去重；导出给出每一部分", async () => {
    if (!(await templatesDir())) return;
    const t = await loadTemplates();
    const segs = [w1(0), w1(1), w1(2), { n: 1, type: "标准", week: 2, start: day(21), product: HOME }, { n: 1, type: "标准", week: 3, start: day(28), product: HOME }];
    const p = profileOf(t, HOME, segs);
    const bundle: ProfileBundle = { profile: p, timeZone: "Asia/Shanghai", sessions: [], courses: [], docs: [], assessments: [], reviewData: {} };
    const form = assessmentForm(bundle, t, "入门", { now: noon(day(0)) });
    if ("error" in form) throw new Error(form.error);
    const vals: Obj = { base: 0 };
    for (const f of form.sections.flatMap((x) => x.fields)) if (f.required && vals[f.key] === undefined && fieldVisible(f, vals)) vals[f.key] = (f.input as Obj).type === "yesno" ? false : (f.input as Obj).min ?? 1;
    bundle.assessments.push({ name: `评估/${day(0)}-入门.json`, raw: { ...buildAssessmentRecord(form, vals, day(0)), conclusion: {} } });
    segs.slice(0, -1).forEach((e) => {
      const name = `${e.start}-第${e.week}周`;
      bundle.reviewData[`${name}.json`] = { schema: REVIEW_FORMAT, start: e.start, week: e.week, trainings: 3, checkinDays: 6, symptoms: false, moves: [], habits: { 散步: 5, 冥想: 5 } };
      bundle.docs.push({ name: `复盘/${name}.md`, text: `${DECLARATION}\n\n第 ${e.week} 周`, kind: "review" });
    });
    for (const k of [0, 1, 2]) {
      const raw: Obj = { ...mastery(day(7 * k), false).raw, date: day(7 * k + 6) };
      delete raw.conclusion;
      const f = { name: `评估/${day(7 * k + 6)}-培训.json`, raw };
      bundle.assessments.push({ ...f, raw: { ...raw, conclusion: masteryConclusion(buildAssessContext(bundle, t, { now: noon(day(7 * k + 6)) }), f as never) } });
    }
    const now = noon(day(29));
    const ctx = buildAssessContext(bundle, t, { now });
    const days = t.plans!.products[HOME].segments["标准"].days;
    const d = days.find((x) => exp(t, p, 3, x, ctx).parts);
    expect(d, "第 3 周要有一天拆了（方案 2.4 估算）").toBeTruthy();
    if (!d) return;
    const ep = exportProfileCourse(bundle, t, { week: 3, day: d, now });
    expect(ep.issues.filter((i) => i.level === "error")).toEqual([]);
    const parts = ep.courses!;
    expect(parts.length).toBeGreaterThan(1);
    expect(ep.envelopes?.map((e) => e.course.id)).toEqual(parts.map((c) => c.id));
    const sess = (c: Course, h: number) => ({
      name: `打卡/${c.id}.json`,
      raw: { schema: SESSION_FORMAT, course: { id: c.id, name: c.name, source: c.source }, startedAt: `${day(29)}T0${h}:00:00.000Z`, endedAt: `${day(29)}T0${h}:30:00.000Z`,
        feeling: "正好", items: [{ exercise: c.blocks[0].items[0].exercise, setsPlanned: 1, setsDone: 1 }], symptoms: { pain: false, dizzy: false, chest: false }
      },
    });
    // 今天只练了第 1 部分就重新发布这一天：轮换不往前走，后面几部分照样用同一个选择
    const halfDay = exportProfileCourse({ ...bundle, sessions: [sess(parts[0], 1)] as never }, t, { week: 3, day: d, now });
    expect(halfDay.courses!.map((c) => JSON.stringify(c.blocks))).toEqual(parts.map((c) => JSON.stringify(c.blocks)));
    const withSessions = { ...bundle, sessions: parts.map((c, i) => sess(c, i + 1)) };
    const rf = reviewForm(withSessions, t, { now: noon(day(34)) });
    if ("error" in rf) throw new Error(rf.error);
    expect(rf.minTrainings).toBe(1);
    expect(rf.sessions.length).toBe(parts.length);
    const skipped = withSessions.sessions.map(s => ({ ...s, raw: { ...s.raw, items: [{ exercise: "squat", setsPlanned: 1, setsDone: 0, skipped: true }] } }));
    const onlyLast = reviewForm({ ...bundle, sessions: [...skipped.slice(0, -1), withSessions.sessions.at(-1)!] }, t, { now: noon(day(34)) });
    if ("error" in onlyLast) throw new Error(onlyLast.error);
    expect(onlyLast.minTrainings).toBe(1);
    const none = reviewForm({ ...bundle, sessions: skipped }, t, { now: noon(day(34)) });
    if ("error" in none) throw new Error(none.error);
    expect(none.minTrainings).toBe(0);
    // 计划单写明保留讲解、建议找谁、拆成几部分
    const sheet = buildSheet(ctx).text ?? "";
    expect(sheet).toMatch(/第 1 周练了 3 遍还没掌握/);
    expect(sheet).toMatch(/建议找/);
    expect(sheet).toMatch(new RegExp(`这一天拆成 ${parts.length} 部分`));
    // 培训周本身：写第几遍
    const first = buildSheet(buildAssessContext({ ...bundle, profile: { ...p, segments: segs.slice(0, 1) }, assessments: bundle.assessments.slice(0, 1) }, t, { now: noon(day(2)) })).text ?? "";
    expect(first).toMatch(/这一周是培训期（第 1 遍/);
  });
});
