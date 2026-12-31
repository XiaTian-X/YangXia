// 2026-11-02 原周到 12-07 回来。接续证据由存储层注入，不写进合成档案或评估正文。
import { describe, expect, it } from "vitest";
import {
  addDays, ASSESS_FORMAT, auditProfileBundle, buildAssessContext, buildSession, checkProgress, checkProgressLog, checkRecord, courseTimeIssues, DAY_FORMAT,
  directResume, evaluateAssessment, exportProfileCourse, gap, inspectEndSummary, masteryConclusion, masteryIssues, nextWeekEntry,
  prepareSessionImport, PROFILE_FORMAT, progressForm, progressOn,
  recordConclusion, resumeEligible, REVIEW_FORMAT, reviewDataName, reviewForm, reviewName, trainingDates, trainingIssues,
  trainingWeekOf, validateAssessment, week1Decision, weekGapEvidence,
  type AssessFile, type ProfileBundle, type SegmentEntry,
} from "../src/index.ts";
import { fitAge, fixtureManifest, fixturePlans, fixtureReadProduct, fixtureRules } from "./helpers.ts";

const t = { manifest: fixtureManifest(), plans: fixturePlans(), rules: fixtureRules(), readProduct: fixtureReadProduct };
const home = "18-39岁-居家版";
const day = (n: number) => addDays("2026-11-02", n);
const at = (n: number) => new Date(day(n) + "T02:00Z");
const tz = "Asia/Shanghai";
const practice = (n: number, pain = false) => ({
  name: "打卡/" + day(n) + ".json",
  raw: { startedAt: day(n - 1) + "T16:00:00Z", items: [{ exercise: "squat", setsDone: 2, setsPlanned: 2, feel: "做到上限还很轻松" }],
    symptoms: { pain, dizzy: false, chest: false } },
});

function example(starts: [number, number][], product = home, training = true): ProfileBundle {
  const weeks = starts.map(([start, week], i) => ({
    start: day(start), n: 1, week, type: "标准", product, ...(!i && training ? { training } : {}),
  }));
  const { age, venue } = t.manifest.products.find(p => p.name === product)!;
  const profile = fitAge({ age, venue, product, startDate: day(0), segments: weeks, body: "不记",
    ...(training ? { trainingSince: day(0) } : {}), conditions: { 高血压: false },
    screening: { date: day(0), answers: [] }, progress: {}, progressLog: [] }, age);
  return { profile, timeZone: tz, sessions: [], courses: [], docs: [], assessments: [], reviews: weeks.map(reviewName),
    resumeWeekStarts: [weeks.at(-1)!.start],
    reviewData: Object.fromEntries(weeks.map(w => [reviewDataName(w), {
      schema: REVIEW_FORMAT, start: w.start, week: w.week, trainings: 0, symptoms: false, moves: [], habits: { 散步: 5, 冥想: 5 },
    }])) };
}

function form(b: ProfileBundle, now = at(35)) {
  const f = reviewForm(b, t, { now });
  if ("error" in f) throw Error(f.error);
  return f;
}

function problems(b: ProfileBundle, now = at(35)) {
  const ctx = buildAssessContext(b, t, { now });
  return checkProgress(b.profile, b.sessions, b.reviews!, now, b.reviewData, tz, b.dayEvents, b.assessments,
    t.manifest, b.pausedWeekStarts, i => week1Decision(ctx, i), b.resumeWeekStarts);
}

function assess(b: ProfileBundle, n: number, covered = true): AssessFile {
  const f: AssessFile = { name: `评估/${day(n)}-培训-${b.assessments.length + 1}.json`,
    raw: { schema: ASSESS_FORMAT, start: b.profile.segments.at(-1).start, segment: 1, date: day(n), kind: "培训",
      tests: ["covered", "breath", "form", "force"].map(id => ({ id, value: Number(covered || id !== "covered") })) } };
  f.raw.conclusion = masteryConclusion(buildAssessContext(b, t, { now: at(n) }), f);
  b.assessments.push(f);
  return f;
}

describe("未暂停的接续只适用于已核实的四份成人起始期", () => {
  it("起日或接续日无效、档案正文自带标志都不能取得资格", () => {
    const b = example([[0, 1]]);
    const original = b.profile.segments[0];
    expect(resumeEligible(undefined, day(35))).toBe(false);
    expect(resumeEligible({ ...original, start: "2026-10-32" }, day(35))).toBe(false);
    expect(resumeEligible(original, "2026-11-31")).toBe(false);
    b.profile.resumeWeekStarts = b.resumeWeekStarts;
    delete b.resumeWeekStarts;
    expect(form(b).nextStart).toBe(day(7));
  });

  it.each([home, "18-39岁-纯徒手版", "40-64岁-居家版", "40-64岁-纯徒手版"])("%s 当地 +14 当天可以接续，+13 仍按 +7", product => {
    const b = example([[0, 1]], product);
    const original = b.profile.segments[0];
    for (const n of [6, 7, 13]) expect(form(b, at(n)).nextStart).toBe(day(7));
    expect(form(b, new Date(day(13) + "T15:59:59Z")).nextStart).toBe(day(7));
    expect(form(b, new Date(day(13) + "T16:00:00Z")).nextStart).toBe(day(14));
    expect(form(b).nextStart).toBe(day(35));
    expect(form({ ...b, resumeWeekStarts: undefined }).nextStart).toBe(day(7));
    expect(directResume({ ...original, phase: "稳定" }, day(35), b)).toBe(false);
    expect(nextWeekEntry(b.profile, "repeat")?.start).toBe(day(7));
    b.profile.segments.push(nextWeekEntry(b.profile, "repeat", day(35)));
    const attempt = (x: ProfileBundle) => trainingWeekOf(buildAssessContext(x, t, { now: at(35) }), 1).attempt;
    expect(attempt(b)).toBe(2);
    const paused = { ...b, pausedWeekStarts: [day(0)] };
    expect(attempt(paused)).toBe(2);
    expect(attempt({ ...paused, pausedWithinWeek: [day(0)] })).toBe(1);
    expect(attempt({ ...paused, pausedWithinWeek: [day(0)], sessions: [practice(6)] })).toBe(2);
  });

  it.each(["18-39岁-健身房版", home + "（稳定期）", "13-17岁-纯徒手版", "65岁以上-椅子辅助版"])("%s 不接受接续标志", product => {
    const b = example([[0, 1]], product);
    const f = assess(b, 14);
    f.beforeResume = true;
    b.sessions.push(practice(7));
    b.profile.segments.push(nextWeekEntry(b.profile, "repeat", day(35)));
    expect(problems(b).some(i => i.code === "REVIEW_COUNT")).toBe(true);
    expect(masteryIssues(buildAssessContext(b, t), f).some(i => i.message.includes("最晚"))).toBe(true);
  });

  it("原七天、间隔、今天分开，正数复盘、间隔实练都保留中断依据", () => {
    const b = example([[0, 1]]);
    const rv = b.reviewData[reviewDataName(b.profile.segments[0])];
    rv.trainings = 1;
    const interruption = () => gap(buildAssessContext(b, t, { now: at(35) }), "a18·home", day(35));
    expect(interruption()).toMatchObject({ days: 29, last: day(6), long: true });
    b.sessions.push(practice(7), practice(34));
    expect(trainingDates(b.profile.segments, b.sessions, b.reviewData, day(35), tz, b)).toEqual([day(6), day(7), day(34)]);
    expect(interruption()).toMatchObject({ days: 1, last: day(34), long: false });
    b.sessions.push(practice(35, true));
    expect(form(b)).toMatchObject({ minTrainings: 0, symptomsLocked: false, pauseGap: { trained: true, restricted: false } });
    expect(problems(b)).toEqual([]);
    expect(problems({ ...b, resumeWeekStarts: undefined }).some(i => i.code === "REVIEW_COUNT")).toBe(true);
    b.sessions.push(practice(6, true));
    expect(form(b)).toMatchObject({ minTrainings: 1, symptomsLocked: true });
    expect(problems(b).some(i => i.message.includes("不适"))).toBe(true);
  });

  it.each([5, 6, 27, 28, 55, 56])("按最后实练相隔 %i 天判定提醒、触发和稳定期重开，日历接续不能越过", days => {
    for (const stable of [false, true]) {
      const b = example([[0, 1]], stable ? home + "（稳定期）" : home, false);
      if (stable) b.profile.segments[0].phase = "稳定";
      b.sessions.push(practice(70 - days));
      const ctx = buildAssessContext(b, t, { now: at(70) });
      expect(gap(ctx, "a18·home", day(70))).toMatchObject({ days, long: days >= 28, last: day(70 - days) });
      const issues = courseTimeIssues(ctx);
      const needs = issues.flatMap(i => i.requirement ? [i.requirement] : []);
      expect(needs.includes("gap")).toBe(days >= 28 && (!stable || days < 56));
      expect(needs.includes("gapScreen")).toBe(stable && days >= 28);
      expect(needs.includes("restart")).toBe(stable && days >= 56);
      expect(issues.some(i => i.level === "warning" && i.message.includes("一半的量"))).toBe(days > 5 && days < 28);
    }
  });

  it.each([1, 2, 3])("第 %i 周间隔练习不计回原周且不得直接推周，后周起日封住历史边界", week => {
    const b = example(Array.from({ length: week }, (_, i) => [i * 7, i + 1]), home, false);
    b.sessions.push(practice(week * 7));
    expect(form(b)).toMatchObject({ minTrainings: 0, pauseGap: { trained: true, restricted: false } });
    expect(form(b).next.filter(o => o.allowed)).toMatchObject([{ value: "repeat" }]);
    expect(problems(b)).toEqual([]);
    b.profile.segments.push(nextWeekEntry(b.profile, "advance", day(35)));
    expect(problems(b)).toMatchObject([{ reviewStart: day(7 * (week - 1)), message: expect.stringContaining("不直接推周") }]);
    b.profile.segments.at(-1).week = week;
    b.sessions.push(practice(35, true));
    expect(weekGapEvidence(buildAssessContext(b, t, { now: at(42) }), week - 1)).toEqual({ trained: true, restricted: false });
    expect(problems(b, at(42))).toEqual([]);
  });
});

describe("保留原掌握评估和实际遍次", () => {
  it("同日多份分别核证，先评后暂停亦可，晚于实际接续日、下限与四题仍拦截", () => {
    const b = example([[0, 1]]);
    const timely = assess(b, 13);
    const first = assess(b, 14);
    const latest = assess(b, 14, false);
    const issue = (f: AssessFile) => checkRecord(buildAssessContext(b, t, { now: at(35) }), f, home, false);
    expect(issue(latest)).toEqual([]);
    b.profile.segments.push(nextWeekEntry(b.profile, "repeat", day(14)));
    expect(issue(timely)).toEqual([]);
    expect(issue(first)[0]?.message).toContain("最晚");
    first.beforeResume = true;
    expect(issue(first)).toEqual([]);
    expect(issue(latest)[0]?.message).toContain("最晚");
    b.pausedWeekStarts = [day(0)];
    latest.beforeResume = true;
    expect(issue(latest)).toEqual([]);
    expect(week1Decision(buildAssessContext(b, t), 0)).toMatchObject({ mastery: "没掌握", next: "repeat" });
    expect(issue({ ...first })[0]?.message).toContain("最晚");
    first.raw.product = "18-39岁-健身房版";
    expect(issue(first)[0]?.message).toContain("最晚");
    delete first.raw.product;
    expect(validateAssessment({ ...first.raw, beforeResume: true }).length).toBeGreaterThan(0);
    expect(evaluateAssessment(b, t, "培训", timely, { now: at(35) }).error).toContain("已经接续");
    delete b.resumeWeekStarts;
    expect(issue(first)[0]?.message).toContain("最晚");
    first.pausedBeforeResume = true;
    expect(issue(first)).toEqual([]);
    first.raw.date = day(15);
    expect(issue(first)[0]?.message).toContain("最晚");
    first.raw.date = day(5);
    first.raw.tests.pop();
    expect(issue(first).map(i => i.message).join()).toMatch(/少了自查项.*周末复盘/);
  });

  it("第 3 遍间隔实练无不适按保留提示推周，迟报不适后另行重练，不改原周和新遍", () => {
    const b = example([[0, 1], [7, 1], [14, 1]]);
    b.sessions.push(practice(21));
    expect(form(b).next.filter(o => o.allowed)).toMatchObject([{ value: "advance" }]);
    const next = nextWeekEntry(b.profile, "advance", day(35))!;
    b.profile.segments.push(next);
    expect(problems(b)).toEqual([]);
    b.dayEvents = [{ schema: DAY_FORMAT, id: "late", date: day(34), decision: "今天不练", symptoms: { pain: true, chest: false, dizzy: false } }];
    expect(problems(b)).toMatchObject([{ reviewStart: day(14) }]);
    b.profile.segments.pop();
    expect(form(b)).toMatchObject({ training: { attempt: 3, next: "repeat" }, symptomsLocked: false, minTrainings: 0 });
    expect(form(b).next.filter(o => o.allowed)).toMatchObject([{ value: "repeat" }]);
    b.profile.segments.push({ ...next, week: 1 });
    const ctx = buildAssessContext(b, t, { now: at(35) });
    expect(trainingIssues(ctx)).toEqual([]);
    expect(trainingWeekOf(ctx, 3)).toMatchObject({ attempt: 4 });
    expect(form(b).pauseGap).toBeUndefined();
    expect(trainingIssues({ ...ctx, dayEvents: [] }).some(i => i.message.includes("最多 3 遍"))).toBe(true);
  });
});

describe("间隔的安全事实与进度", () => {
  it.each(["标准", "减量"])("%s段第 4 周不适不抬高原复盘数字，段末不进阶且开段后能重放", type => {
    const b = example([[0, 1], [7, 2], [14, 3], [21, 4]], home, false);
    for (const s of b.profile.segments as SegmentEntry[]) {
      s.type = type;
      b.reviewData[reviewDataName(s)].trainings = type === "标准" ? 4 : 3;
    }
    const summary = () => inspectEndSummary(b, t, "段末", { now: at(35) })?.summary;
    expect(summary()).toMatchObject({ upward: true });
    b.sessions.push(practice(28, true));
    const expected = { result: type === "标准" ? "原样" : "减量", downgraded: true };
    expect(summary()).toMatchObject({ ...expected, numbers: { trainings: type === "标准" ? 16 : 12, symptoms: true } });
    const ctx = buildAssessContext(b, t, { now: at(35) });
    expect(ctx.reviewData[day(21) + "-第4周.json"].symptoms).toBe(false);
    expect(recordConclusion(ctx, { name: "段末", raw: { segment: 1, kind: "段末" } }, home, false)).toMatchObject(expected);
    b.profile.segments.push({ n: 2, type, week: 1, start: day(35), product: home });
    expect(summary()).toMatchObject(expected);
  });

  it("重练前一遍的间隔不适保留，下一段第 1 周升级仍受保护", () => {
    const b = example([[0, 1], [14, 1], [21, 2], [28, 3], [35, 4]], "40-64岁-纯徒手版", false);
    b.resumeWeekStarts = [day(0)];
    for (const rv of Object.values(b.reviewData)) rv.trainings = 4;
    const key = day(35) + "-第4周.json";
    b.reviewData[key].moves = [{ move: "glute-bridge", allAtTop: true, spare: 2 }];
    const p = b.profile;
    p.segments.push({ n: 2, type: "标准", week: 1, start: day(42), product: p.product });
    p.progress = { "glute-bridge": { level: 2, reps: 20 } };
    p.progressLog = [{ date: day(42), move: "glute-bridge", field: "level", to: 2, rule: "升级", evidence: "复盘/" + key }];
    const replay = () => checkProgressLog(p, t.plans, t.rules, b.sessions, b.reviewData, at(42), [], tz, [], undefined, b);
    expect(replay()).toEqual([]);
    b.sessions.push(practice(7, true));
    expect(replay().some(i => i.message.includes("上一段有过"))).toBe(true);
    expect(inspectEndSummary(b, t, "段末", { now: at(42) })?.summary).toMatchObject({
      result: "原样", numbers: { trainings: 16, symptoms: true } });
  });

  it("间隔实练不当找级上调依据，普通课允许", () => {
    const b = example([[0, 1], [14, 1]], "18-39岁-纯徒手版", false);
    b.resumeWeekStarts = [day(0)];
    const p = b.profile;
    p.progress = { squat: { level: 2 } };
    const check = (n: number) => {
      const s = practice(n);
      p.progressLog = [{ date: day(15), move: "squat", field: "level", to: 2, rule: "找级", evidence: s.name }];
      return checkProgressLog(p, t.plans, t.rules, [s], b.reviewData, at(15), [], tz, [], undefined, b);
    };
    expect(check(7)[0]?.message).toContain("间隔练习");
    expect(check(14)).toEqual([]);
  });

  it("无日期课在原周结束后实练，新增找级先核对周次。已有日志不能靠自填日期解锁", () => {
    const b = example([[0, 1]], "18-39岁-纯徒手版", false);
    const p = b.profile;
    Object.assign(p, { schema: PROFILE_FORMAT, code: "合成", stage: "18–39 岁", timezone: tz, choices: ["table-row"] });
    p.screening.answers = t.manifest.intake.screening.find(s => s.age === "a18")!.items.map(item => ({ item, answer: "否" }));
    p.screening.doctorCleared = false;
    b.assessments.push({ name: "评估/" + day(0) + "-入门.json", raw: { schema: ASSESS_FORMAT, date: day(0), kind: "入门",
      base: 0, tests: [{ id: "pushup-test", level: 2, value: 8 }, { id: "wallsit-test", value: 10 }], conclusion: {} } });
    b.resumeWeekStarts = [];
    b.reviewData = {};
    b.reviews = [];
    const course = exportProfileCourse(b, t, { day: "A", week: 1, now: at(0) }).course!;
    const session = buildSession(course, { startedAt: at(7), endedAt: new Date(at(7).getTime() + 35 * 60000),
      feeling: "正好", setsDone: { 0: 2 }, symptoms: { pain: false, dizzy: false, chest: false },
      perItem: { 0: { feel: "做到上限还很轻松" } } });
    const received = prepareSessionImport(b, session, { hosted: true, now: at(8) });
    expect(received.status).toBe("accepted");
    const evidence = "打卡/练习.json";
    b.sessions.push({ name: evidence, raw: received.record! });
    p.progressLog = [{ date: day(8), move: "squat", field: "level", to: 2, rule: "找级", evidence }];
    p.progress = progressOn(p, t.plans, t.rules, "9999-12-31", at(8), tz);
    expect(p.progress).toMatchObject({ squat: { level: 2 } });
    const audit = (n: number, existingProgressCount?: number) =>
      auditProfileBundle({ ...b, existingProgressCount }, t, { now: at(n) }).filter(i => i.level === "error");
    const label = () => {
      const f = progressForm(b, t, { now: at(8) });
      if ("error" in f) throw Error(f.error);
      return f.evidence.sessions[0].label;
    };
    expect(label()).toContain("原周后练习，先核对实际周次");
    for (const n of [8, 13]) {
      expect(audit(n)).toEqual([]);
      expect(audit(n, 1)).toEqual([]);
      expect(audit(n, 0)).toMatchObject([{ code: "PROGRESS_GAP_EVIDENCE", reviewStart: day(0),
        path: "档案.json progressLog[0]", message: expect.stringContaining(day(7)) }]);
    }
    b.resumeWeekStarts = [day(0)];
    expect(audit(14, 1)).toMatchObject([{ code: "PROGRESS_GAP_EVIDENCE", reviewStart: day(0),
      message: expect.stringContaining("管理人") }]);
    expect(audit(14, 0)[0].code).toBe("PROGRESS_GAP_EVIDENCE");
    p.progressLog[0].date = day(7);
    expect(audit(14)[0].code).toBe("PROGRESS_GAP_EVIDENCE");
    // 正常 +7 交接后，同一份实练属于新周，不沿用此前对“未开周”的判断。
    b.resumeWeekStarts = [];
    p.segments.push(nextWeekEntry(p, "repeat"));
    b.reviews = [reviewName(p.segments[0])];
    b.reviewData = example([[0, 1]], p.product, false).reviewData;
    expect(label()).not.toContain("原周后练习");
    expect(audit(8, 0)).toEqual([]);
  });

  it("识别新增条目按原始行号。原周七天内、降级及非试点不加限制", () => {
    const b = example([[0, 1]], "18-39岁-纯徒手版", false);
    const p = b.profile;
    const s = practice(7);
    const earlier = practice(6);
    earlier.raw.items[0].exercise = "pushup";
    p.progress = { squat: { level: 2 }, pushup: { level: 2 } };
    p.progressLog = [
      { date: day(9), move: "pushup", field: "level", to: 2, rule: "找级", evidence: earlier.name },
      { date: day(8), move: "squat", field: "level", to: 2, rule: "找级", evidence: s.name },
    ];
    const issues = () => checkProgressLog(p, t.plans, t.rules, [s, earlier], {}, at(8), [], tz, [], undefined,
      { existingProgressCount: 1 });
    expect(issues()).toMatchObject([{ code: "PROGRESS_GAP_EVIDENCE", path: "progressLog[1]" }]);
    s.raw.startedAt = day(6) + "T15:59:59Z";
    expect(issues()).toEqual([]);
    s.raw.startedAt = day(6) + "T16:00:00Z";
    p.progressLog[0] = { date: day(0), move: "squat", field: "level", to: 2, rule: "建档" };
    p.progress = { squat: { level: 1 } };
    p.progressLog[1].to = 1;
    s.raw.items[0].feel = "做不到下限或后面几下变形";
    expect(issues()).toEqual([]);
    p.product = p.segments[0].product = "13-17岁-纯徒手版";
    p.progress.squat.level = 3;
    p.progressLog[1].to = 3;
    s.raw.items[0].feel = "做到上限还很轻松";
    expect(issues()).toEqual([]);
  });

  it("最低可行所在周还缺普通课时，间隔实练不能替代该周的独立加量依据", () => {
    const b = example([[0, 1], [7, 2], [14, 3], [28, 4]], "18-39岁-纯徒手版", false);
    b.resumeWeekStarts = [day(14)];
    const p = b.profile;
    const key = reviewDataName(p.segments[2]);
    Object.assign(b.reviewData[key], { trainings: 2, minimumTrainings: 1, moves: [{ move: "pushup", allAtTop: true, spare: 1 }] });
    p.progressLog = [{ date: day(28), move: "pushup", field: "level", to: 2, rule: "升级", evidence: "复盘/" + key }];
    p.progress = { pushup: { level: 2, reps: 8 } };
    const check = (...dates: number[]) => {
      const sessions = dates.map(n => practice(n));
      for (const s of sessions) s.raw.items[0].exercise = "pushup";
      return checkProgressLog(p, t.plans, t.rules, sessions, b.reviewData, at(28), [], tz, [], undefined, b);
    };
    expect(check(21)).toMatchObject([{ code: "PROGRESS_GAP_EVIDENCE", reviewStart: day(14), message: expect.stringContaining(day(21)) }]);
    expect(check(20, 21)).toEqual([]);
    expect(check()[0].message).toContain("普通课");
  });
});
