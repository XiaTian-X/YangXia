import { describe, expect, it } from "vitest";
import { addDays, courseIdFor } from "@yangxia/course-core";
import type { CalendarEntry, ScheduleCalendar } from "../src/types.ts";
import { activityBlock, allCalendarDays, gapReason, publicationDays, publishedDay, repeatedDraftTimes, weekCounts } from "../src/pages/week-planning-view.ts";
import { weekSuggestion } from "../src/pages/WeekComposer.tsx";
import { matchesDestination, reviewDestination } from "../src/pages/review-handoff.ts";
import {
  activityChange, activityReplacement, addWalkPair, canPairWalks, cardioNotice, conflictsWithRecord, editableDrafts, formalConflict, lockedReason, moveOptions, normalize, on, plannedLesson, preserveActivities, reuseActivities, savedDraft,
  pickupRows, skipMainToday, timeIssues, verifiedDates,
  type CalendarReceipt, type Schedule,
} from "../src/pages/week-planning.ts";

const day = (n: number) => addDays("2026-12-14", n - 1);
const formal = (n: number, lesson: string): CalendarEntry => ({
  date: day(n), kind: "formal", day: lesson, start: "17:00", end: "19:00",
});
const activity = (n: number, id: string, start: string, end: string): CalendarEntry => ({
  date: day(n), kind: "recovery", relaxId: id, start, end,
});
const walk = activity(4, "walk", "20:00", "20:15");
const lunch = activity(4, "lunch", "12:30", "12:45");
const source = formal(4, "C");
const dates = [4, 5, 6, 7, 8].map(day);
function schedule(rows: CalendarEntry[]): Schedule {
  const options = [
    { id: "lunch", label: "午间", text: "", seconds: 900 },
    { id: "walk", label: "晚间", text: "", seconds: 900 },
    { id: "mindful", label: "正念", text: "", seconds: 900 },
  ];
  const cal: ScheduleCalendar = {
    pilot: true, managed: true, paused: false, through: day(8), millisecondsUntilRefresh: 500,
    weekStart: day(1), weekEnd: day(7), target: 4, completed: 0, recoveryCompleted: 0,
    trainingOptions: options,
    recoveryOptions: options.map(o => ({ ...o, seconds: o.id === "walk" ? 1200 : o.seconds })),
    exclusiveGroups: [["walk", "mindful"]],
    published: rows.map((e, i) => ({ ...e, id: "item-" + i })),
    knownFormal: rows.flatMap(e => e.kind === "formal" ? [[e.date, e.day!] as [string, string]] : []),
    locked: [], drafts: [], resumeIssues: [], notes: [], suggestions: [],
    policy: {
      start: day(1), days: ["A","B","C","D"], target: 4, reduced: false,
      schedule: { trainingOptions: options, exclusiveGroups: [], recoveries: [], source: "样例", standard: [1,2,4,6],
        reduced: [], adjacent: [["A","B"]], fixed: false, manualBefore: {}, manualAfter: {}, guideVariants: [] },
    },
  };
  return { calendar: cal, days: ["A", "B", "C", "D"], dayPreview: {}, date: day(4), currentSegment: { product: "18-39岁-居家版", type: "标准" } } as Schedule;
}

describe("换版后重新发布", () => {
  it.each(["13-17岁-纯徒手版", "65岁以上-椅子辅助版"])("%s 回读时逐日核对新批次、分课、原周和未选草稿", product => {
    const date = day(4), lesson = formal(4, "A");
    const read = { ...schedule([lesson]), profileId: "member", version: 9, templateHash: "v2" };
    read.currentSegment = { n: 1, week: 1, type: "标准", product, phase: "起始" };
    const calendar = read.calendar;
    delete calendar.pilot;
    calendar.drafts = [formal(5, "B")];
    calendar.published[0].batchId = "new";
    const sent: CalendarReceipt = {
      ...read, action: "publish", entries: [lesson], product,
      calendar: { ...calendar, published: [], staleDates: [date], drafts: [lesson, ...calendar.drafts] },
    };
    read.activeCourses = [1, 2].map(n => {
      const part = { n, of: 2 };
      const id = courseIdFor(product, 1, "标准", 1, "A", false, part);
      return { id: "id-" + n, batchId: "new", variant: "", status: "active", part: n, parts: 2,
        courseId: id, segment: 1, week: 1, day: "A", half: false, envelope: { templateHash: "v2",
          course: { id, source: { product, type: "标准", segment: 1, week: 1, day: "A" }, coaching: { part } } },
      } as Schedule["activeCourses"][number];
    });
    expect([...verifiedDates(sent, read)]).toEqual([date]);
    expect(verifiedDates(sent, { ...read, activeCourses: read.activeCourses.slice(1) }).size).toBe(0);
    const stale = { ...lesson, id: "retired", product, batchId: "old" };
    sent.calendar.stalePublished = [stale];
    expect([...verifiedDates(sent, read)]).toEqual([date]);
    expect(verifiedDates(sent, { ...read, activeCourses: [...read.activeCourses,
      { ...read.activeCourses[0], id: "left", batchId: stale.batchId, variant: "short" }] }).size).toBe(0);
    expect(verifiedDates(sent, { ...read, calendar: { ...calendar,
      published: [{ ...calendar.published[0], id: stale.id }] } }).size).toBe(0);
    for (const patch of [{ weekStart: day(2) }, { paused: true }, { drafts: [] },
      { published: [{ ...calendar.published[0], batchId: "unrelated" }] }]) {
      expect(verifiedDates(sent, { ...read, calendar: { ...calendar, ...patch } }).size).toBe(0);
    }
  });
});

describe("成人周预览", () => {
  it("取课先核本次变化，原编号和已办项留作对照，不列未提交的日期", () => {
    const original = schedule([lunch, walk]).calendar;
    const later = { ...walk, start: "19:55" };
    const sent: CalendarReceipt = {
      profileId: "p", date: day(4), version: 2, templateHash: "h", product: "18-39岁-居家版",
      calendar: original, action: "publish", entries: [lunch, later],
    };
    const current = schedule([lunch, later, formal(5, "A")]).calendar;
    current.published[1].id = "new";
    for (const fact of [{}, { completed: true }, { activityState: "skipped" as const }, { activityState: "started" as const }]) {
      const noon = { ...current.published[0], ...fact };
      expect(pickupRows(sent, { ...current, published: [noon, ...current.published.slice(1)] }))
        .toMatchObject({ changed: [later], kept: [noon], removed: [original.published[1]] });
    }
    expect(pickupRows({ ...sent, entries: [lunch, walk] }, original)).toMatchObject({ changed: [], removed: [] });
    current.published[0].id = "new-noon";
    expect(pickupRows(sent, current).changed).toMatchObject([lunch, later]);
  });

  it("混合发布逐日列撤下、改时和留空，原本就空和未提交的日期不列撤下", () => {
    const evening = activity(4, "walk", "20:00", "20:20");
    const original = schedule([lunch, evening, ...[5, 6, 7].map(n => ({ ...evening, date: day(n) }))]).calendar;
    original.clearedDates = [day(3)];
    const [kept, removed, previous, cleared, untouched] = original.published;
    const earlier = activity(5, "walk", "19:55", "20:20");
    const sent: CalendarReceipt = {
      profileId: "p", date: day(3), version: 2, templateHash: "h", product: "18-39岁-居家版",
      calendar: original, action: "publish",
      entries: [{ date: day(3), kind: "empty" }, lunch, earlier, { date: day(6), kind: "empty" }],
    };
    const read = { ...schedule([]), profileId: "p", date: day(3), version: 2, templateHash: "h" };
    const changed = { ...earlier, id: "earlier" };
    read.calendar.published = [kept, changed, untouched];
    read.calendar.clearedDates = [day(3), day(6)];
    expect(verifiedDates(sent, read)).toEqual(new Set([3, 4, 5, 6].map(day)));
    expect(pickupRows(sent, read.calendar)).toMatchObject({
      rows: [kept, changed], kept: [kept], changed: [changed], removed: [removed, previous, cleared],
    });
    read.calendar.published.push(removed);
    expect(verifiedDates(sent, read).size).toBe(0);
  });

  it("提前开段不把起日前的空白或独立活动日自动补成正式课，也不填入独立恢复", () => {
    const cal = schedule([]).calendar;
    cal.weekStart = day(5);
    cal.weekEnd = day(11);
    // 即使配套旧服务仍下发本周四的建议，网页也只从周五起填。
    cal.suggestions = [formal(4,"C"), formal(6,"D")];
    for (const existing of [[], [lunch]]) {
      const result = weekSuggestion(cal, dates, existing, day(4));
      expect(result.formal.map(e=>e.date)).toEqual([day(6)]);
      expect(result.other).not.toContain(day(4));
      expect(result.alongside.has(day(4))).toBe(false);
      expect(result.skipped.get(day(4))).toContain(day(5));
    }
  });

  it("开新段不套用旧成品和已失效草稿，不覆盖本人留空，回程重新核对成品", () => {
    const read = { ...schedule([]), version:9, templateHash:"v", profileId:"p", code:"青禾" };
    read.currentSegment = { n:2, week:1, product:"18-39岁-居家版（稳定期）", phase:"稳定", type:"标准" };
    Object.assign(read.calendar, { drafts:[formal(4,"C"),formal(5,"D")], unknownFormalDates:[day(4)],
      savedDraftDates:[day(4),day(5)], staleDates:[day(5)], clearedDates:[day(6)], suggestions:[formal(6,"D")] });
    const next = reviewDestination(read,"p","青禾",9,{segment:2,week:1,start:day(1)})!;
    expect(next.draft).toBeUndefined();
    expect(next.suggestion).toBeUndefined();
    expect(next.manual).toBe(day(7));
    expect(matchesDestination(next,{...next,product:"18-39岁-居家版"})).toBe(false);
  });
  it("两天改排须整批回读新版、同范围和原活动编号，任一不符不清除", () => {
    const old = schedule([lunch, source]);
    old.calendar.published[0].completed = true;
    old.calendar.published[1].batchId = "old";
    const moved = formal(5, "C");
    const sent: CalendarReceipt = {
      action: "publish", entries: [lunch, { ...moved, half: false, picks: {} }], calendar: old.calendar,
      profileId: "profile", date: day(4), version: 8, templateHash: "sample", product: old.currentSegment!.product,
    };
    const read = { ...schedule([lunch, moved]), profileId: sent.profileId, templateHash: sent.templateHash, version: sent.version };
    const [kept, added] = read.calendar.published;
    kept.completed = true;
    added.id = "new";
    added.batchId = "new-batch";
    read.currentSegment = { n: 1, week: 1, product: "18-39岁-居家版", phase: "起始", type: "标准" };
    function record(n: number, of: number, variant = "") {
      const part = of === 1 ? undefined : { n, of };
      const product = "18-39岁-居家版";
      const id = courseIdFor(product, 1, "标准", 1, "C", false, part, variant);
      return {
        id: "record-" + n, courseId: id, status: "active", variant, batchId: "new-batch", day: "C", half: false,
        segment: 1, week: 1, part: n, parts: of,
        envelope: { templateHash: "sample", course: {
          id, source: { product, segment: 1, type: "标准", week: 1, day: "C", variant }, coaching: { part },
        } },
      } as Schedule["activeCourses"][number];
    }
    const first = record(1, 2), last = record(2, 2), whole = record(1, 1);
    const preserved = { ...read, activeCourses: [whole] };
    const sameDay: CalendarReceipt = { ...sent, entries: [moved], calendar: read.calendar };
    expect([...verifiedDates(sameDay, preserved)]).toEqual([day(5)]);
    const cleared = { ...read.calendar, published: [kept], clearedDates: [day(5)] };
    const blank: CalendarReceipt = { ...sameDay, entries: [{ date: day(5), kind: "empty" }] };
    expect(verifiedDates(blank, { ...preserved, calendar: cleared }).size).toBe(0);
    expect([...verifiedDates(blank, { ...read, activeCourses: [], calendar: cleared })]).toEqual([day(5)]);
    const badPart = record(2, 2);
    badPart.envelope.course.coaching!.part = { n: 1, of: 2 };
    const badId = record(2, 2);
    badId.envelope.course.id = badId.courseId = "c_invalid";
    for (const courses of [[], [first], [first, first], [first, record(2, 2, "short")],
      [first, { ...last, week: 2 }], [first, { ...last, batchId: "old" }], [first, { ...last, half: true }],
      [first, { ...last, envelope: first.envelope }], [first, { ...last, courseId: first.courseId, envelope: first.envelope }],
      [first, { ...last, id: first.id }], [first, badPart], [first, badId], [{ ...first, parts: 1 }]]) {
      expect(verifiedDates(sent, { ...read, activeCourses: courses }).size).toBe(0);
    }
    expect(verifiedDates(sent, { ...read, activeCourses: [whole, record(1, 1, "short")] }).size).toBe(2);
    read.activeCourses = [first, last];
    expect([...verifiedDates(sent, read)]).toEqual([day(4), day(5)]);
    for (const patch of [{managed:false}, {paused:true}, {entryRequired:true}, {weekStart:day(2)}, {weekEnd:day(8)}]) {
      expect(verifiedDates(sent, {...read, calendar:{...read.calendar,...patch}}).size).toBe(0);
    }
    expect(verifiedDates(sent, { ...read, version: 7 }).size).toBe(0);
    expect(verifiedDates(sent, { ...read, date: day(5) }).size).toBe(0);
    expect(verifiedDates(sent, { ...read, profileId: "other" }).size).toBe(0);
    expect(verifiedDates(sent, { ...read, templateHash: "other" }).size).toBe(0);
    expect(verifiedDates({ ...sent, product: "18-39岁-纯徒手版" }, read).size).toBe(0);
    expect(verifiedDates({ ...sent, product: "18-39岁-居家版（稳定期）" }, read).size).toBe(0);
    added.batchId = "old";
    expect(verifiedDates(sent, read).size).toBe(0);
    added.batchId = "new-batch";
    kept.id = "changed";
    expect(verifiedDates(sent, read).size).toBe(0);
    read.calendar.published = [added];
    expect(verifiedDates(sent, read).size).toBe(0);
  });

  it("只有仍有可办项目时才指向原手机调课入口，已开始的活动先处理计时", () => {
    const data = schedule([lunch, walk]);
    const cal = data.calendar;
    cal.published[0].completed = true;
    expect(lockedReason(data, lunch.date)).toContain("今天 → 调整未开始活动的时段");
    expect(lockedReason(data, lunch.date)).toContain("怎么调整活动时段？");
    expect(lockedReason(data, lunch.date)).not.toContain("主课");
    const withLesson = schedule([lunch, source]);
    withLesson.calendar.published[0].completed = true;
    expect(lockedReason(withLesson, lunch.date)).toContain("今天 → 主课 · 查看可改日期");
    expect(lockedReason(withLesson, lunch.date)).toContain("主课怎么调整日期？");
    expect(lockedReason(schedule([source]), lunch.date)).toContain("今天 → 查看可改日期");
    cal.published[1].activityState = "started";
    expect(lockedReason(data, lunch.date)).toContain("结束计时");
    cal.published[1].activityState = "skipped";
    expect(lockedReason(data, lunch.date)).toContain("没有可改的未开始项目");
    expect(lockedReason(data, lunch.date)).not.toContain("调整未开始活动的时段");
    cal.movingTodayBlocked = true;
    expect(lockedReason(data, lunch.date)).toContain("暂不允许调整活动");
    expect(skipMainToday(cal)).toBe(true);
    cal.allowInitialHalfToday = true;
    expect(skipMainToday(cal)).toBe(false);
  });

  it("下周未开窗不复用，开窗后仅带入明确选中的活动，保留留空日、跳过和手动例外", () => {
    const data = schedule([walk, lunch, source]);
    const cal = data.calendar;
    cal.published[0].activityState = "skipped";
    cal.currentWeekActivities = [
      activity(1, "walk", "18:00", "18:30"), activity(2, "walk", "18:00", "18:30"),
      activity(3, "walk", "18:00", "18:30"),
    ];
    const manual = [activity(9, "walk", "19:00", "19:45")];
    const rows = (d: string) => d === day(8) ? normalize(d, []) : d === day(9) ? manual : on(cal.published, d);
    const reuse = (selected: string[] = []) => reuseActivities(data, dates, rows, [], selected);
    expect(reuse().options).toEqual([]);
    cal.nextStart = day(8);
    cal.through = day(14);
    const { options, changes } = reuse();
    expect(changes).toEqual({});
    expect(options.map(o => o.date)).toEqual([8,9,10,11].map(day));
    expect(options[0].reason).toContain("留空");
    expect(options[1].reason).toContain("已有");
    expect(reuse([options[3].key]).changes).toEqual({ [day(11)]: [{ ...lunch, date: day(11) }] });
  });

  it("旧发布需重核时只对真实保存的草稿提示覆盖", () => {
    const cal = schedule([]).calendar;
    cal.staleDates = [lunch.date];
    cal.drafts = [lunch, formal(5, "B")];
    expect(savedDraft(cal, lunch.date)).toEqual([]);
    cal.savedDraftDates = [day(5)];
    expect(savedDraft(cal, lunch.date)).toEqual([]);
    expect(savedDraft(cal, day(5))).toEqual([formal(5, "B")]);
    cal.savedDraftDates.push(lunch.date);
    expect(savedDraft(cal, lunch.date)).toEqual([lunch]);
  });

  it("保存两天同内容旧稿必须逐日核对换版，未选日期不应被一起更新", () => {
    const read = { ...schedule([]), profileId: "member", version: 9, templateHash: "v2" };
    const drafts = [formal(4, "A"), formal(5, "B"), formal(6, "C")];
    const all = drafts.map(e => e.date);
    const calendar = { ...read.calendar, drafts, savedDraftDates: all, outdatedDraftDates: all };
    const sent: CalendarReceipt = { ...read, action: "save", entries: drafts.slice(0, 2),
      product: read.currentSegment?.product, calendar };
    const verify = (outdatedDraftDates?: string[]) =>
      [...verifiedDates(sent, { ...read, calendar: { ...calendar, outdatedDraftDates } })];
    expect(verify(all)).toEqual([]);
    expect(verify(all.slice(1))).toEqual([]);
    expect(verify(undefined)).toEqual([]);
    expect(verify([])).toEqual([]);
    expect(verify([day(6)])).toEqual([day(4), day(5)]);
  });

  it.each([true, false])("旧青少年模板撤回原课（失效 %s），须核对原批次、留空和同日草稿", stale => {
    const data = schedule([]);
    const draft = formal(4, "B");
    const date = draft.date;
    const product = "13-17岁-纯徒手版";
    const original = { ...formal(4, "A"), product, id: "original", batchId: "old" };
    const before = { ...data.calendar, policy: undefined, pilot: false, staleDates: stale ? [date] : [],
      published: stale ? [] : [original], stalePublished: stale ? [original] : [],
      withdrawableDates: [date], savedDraftDates: [date], drafts: [draft] };
    const sent: CalendarReceipt = {
      action: "publish", profileId: "test", product, date, version: 3, templateHash: "old",
      entries: [{ date, kind: "empty" }], calendar: before,
    };
    const after = { ...before, published: [], stalePublished: [], staleDates: [], withdrawableDates: [], clearedDates: [date] };
    const lesson = { batchId: "other", status: "active" } as Schedule["activeCourses"][number];
    const verify = (cal: ScheduleCalendar, activeCourses = [lesson]) => verifiedDates(sent, {
      ...data, calendar: cal, age: "a13", profileId: "test", version: 3, templateHash: "old",
      currentSegment: { ...data.currentSegment!, product }, activeCourses,
    });
    expect([...verify(after)]).toEqual([date]);
    expect([...verify(after, [])]).toEqual([date]);
    expect(verify(after, [{ ...lesson, batchId: original.batchId }]).size).toBe(0);
    expect(verify({ ...after, stalePublished: [original] }).size).toBe(0);
    expect(verify({ ...after, withdrawableDates: [date] }).size).toBe(0);
    expect(verify({ ...after, drafts: [], savedDraftDates: [] }).size).toBe(0);
    expect(verify({ ...after, drafts: [formal(4, "A")] }).size).toBe(0);
    expect(verify({ ...after, clearedDates: [] }).size).toBe(0);
    expect(verify({ ...after, staleDates: [date] }).size).toBe(0);
  });

  it("八份成品按当前训练单显示中文和分类。合练只出现在减量段，半量、轮换和未放行日期分开", () => {
    const data = schedule([]);
    for (const age of ["18-39岁", "40-64岁"]) for (const venue of ["居家版", "纯徒手版"]) for (const phase of ["", "（稳定期）"]) {
      data.currentSegment!.product = age + "-" + venue + phase;
      data.currentSegment!.type = "标准";
      data.days = ["A", "B", "C", "D"];
      expect(data.days.map(day => plannedLesson(data, { day }).text))
        .toEqual(["腿臀训练 · 力量", "胸肩与核心 · 力量", "背部与手臂 · 力量", "全身循环 · 综合"]);
      expect(plannedLesson(data, { day: "B+C" }).title).toBe("待核对的课程");
      expect(plannedLesson(data, { ...source, picks: { 原动作: "保留 A 和 B" } }).text).toBe("背部与手臂 · 力量 · 保留 A 和 B");
      if (!phase) {
        data.currentSegment!.type = "减量";
        data.days = ["A", "B+C", "D"];
        expect(plannedLesson(data, { ...formal(4, "B+C"), half: true }).text).toBe("上肢推拉合练 · 力量 · 减量 · 半量");
        expect(plannedLesson(data, formal(8, "A")).text).toBe("腿臀训练 · 力量");
        expect(plannedLesson(data, source).title).toBe("待核对的课程");
      }
    }
    data.calendar.pilot = false;
    for (const product of ["18-39岁-健身房版", "13-17岁-纯徒手版", "65岁以上-椅子辅助版"]) {
      data.currentSegment!.product = product;
      expect(plannedLesson(data, source).text).toBe("C 日");
    }
    data.currentSegment = null;
    expect(plannedLesson(data, source).title).toBe("待核对的课程");
  });

  it("全身循环的另做项目必须来自本次预览，缺项不猜，半量不补做", () => {
    const data = schedule([]);
    const preview = { training: false, parts: null, moves: [], minutes: 10, follow: ["播放前核对"] };
    const whole = plannedLesson(data, formal(6, "D"));
    expect(cardioNotice(whole, preview)).toContain("未能核对");
    expect(cardioNotice(whole, { ...preview, beforeCardio: "动感单车", follow: [] })).toContain("未能核对");
    expect(cardioNotice(whole, { ...preview, beforeCardio: "动感单车" })).toContain("先另做单车有氧");
    expect(cardioNotice(whole, { ...preview, beforeCardio: "动感单车" }, true)).toContain("跳过有氧，不补做");
    data.currentSegment!.product = "40-64岁-纯徒手版";
    expect(cardioNotice(plannedLesson(data, formal(6, "D")), { ...preview, beforeCardio: "徒手有氧" })).toContain("先另做徒手有氧");
    expect(cardioNotice(plannedLesson(data, source), preview)).toBeUndefined();
  });

  it("同键跨成品的草稿保留原时间和独立活动，未重选不使用当前成品套名", () => {
    const data = schedule([]);
    const cal = data.calendar;
    cal.unknownFormalDates = [source.date];
    cal.drafts = [lunch, { ...source, half: true, picks: { 轮换: "原选择" } }, walk, formal(6, "D")];
    const drafts = editableDrafts(cal);
    expect(drafts).toEqual([lunch, { ...source, day: undefined }, walk, formal(6, "D")]);
    expect(plannedLesson(data, drafts[1]).title).toBe("待核对的课程");
    expect(formalConflict(cal, drafts)).toContain("重新选择");
    expect(timeIssues(on(drafts, source.date), cal)).toEqual([expect.stringContaining("重新选择")]);
    expect(savedDraft(cal, source.date)).toEqual([lunch, { ...source, half: true, picks: { 轮换: "原选择" } }, walk]);
    expect(cal.drafts[1].day).toBe("C");
    const sent: CalendarReceipt = {
      action: "save", entries: savedDraft(cal, source.date), calendar: cal, product: data.currentSegment!.product,
      profileId: data.profileId, date: data.date, version: data.version, templateHash: data.templateHash!,
    };
    expect(verifiedDates(sent, data).size).toBe(0);
    cal.unknownFormalDates = [];
    expect(verifiedDates(sent, data).size).toBe(1);
    data.currentSegment!.product = "18-39岁-居家版（稳定期）";
    expect(verifiedDates(sent, data).size).toBe(0);
  });

  it("移动主课不交换其他活动，已完成项保留原时长，未开始项按新日型重算", () => {
    const other = activity(5, "lunch", "12:25", "12:45");
    const data = schedule([lunch, source, walk, other]);
    const cal = data.calendar;
    cal.published[0].completed = true;
    const move = moveOptions(data, day(4), dates, {})[0];
    expect(move.conflict).toBeFalsy();
    expect(on(move.rows, day(5))).toEqual([other, formal(5, "C")]);
    const previous = on(move.rows, day(4));
    expect(previous).toEqual([lunch, walk]);
    expect(timeIssues(previous, cal)[0]).toContain("20 分钟");
    cal.published[2].completed = true;
    expect(timeIssues(previous, cal)).toEqual([]);
    expect(timeIssues([walk], cal)[0]).toContain("保留");
    expect(preserveActivities(cal, day(4), [{ ...lunch, start: "13:00" }])).toEqual([lunch, walk]);
  });

  it("仅允许未锁且符合相邻周的目标，明确留空及本地未保存目标不替换", () => {
    const data = schedule([source, formal(6, "D"), formal(8, "A")]);
    const options = moveOptions(data, day(4), dates, {});
    expect(options[0].conflict).toContain("间隔");
    expect(options[1].conflict).toContain("已有正式课");
    expect(options[2].conflict).toContain("间隔");
    expect(options[3].conflict).toContain("已放行");
    data.calendar.clearedDates = [day(5)];
    data.calendar.locked = [day(7)];
    expect(moveOptions(data, day(4), dates, {})[0].conflict).toContain("留空");
    expect(moveOptions(data, day(4), dates, {})[2].conflict).toContain("锁定");
    expect(moveOptions(data, day(4), dates, { [day(5)]: [walk] })[0].conflict).toContain("未保存");
    data.calendar.movingTodayBlocked = true;
    expect(moveOptions(data, day(4), dates, {})).toEqual([]);
  });

  it("目标日的已记录项目与主课不兼容时，不给出无法完成的调课选项", () => {
    const data = schedule([source, activity(5, "stretch", "12:20", "13:00")]);
    data.calendar.recoveryOptions.push({ id: "stretch", label: "全身拉伸", text: "" });
    const target = () => moveOptions(data, day(4), dates, {})[0];
    expect(target().conflict).toBeFalsy();
    data.calendar.published[1].completed = true;
    expect(target().conflict).toContain("全身拉伸已有记录");
  });

  it("跨周一的同一训练周可以把一节主课移到下周，原课程日期必须明确写空", () => {
    const data = schedule([source]);
    data.calendar.weekStart = data.calendar.policy!.start = day(3);
    data.calendar.weekEnd = day(9);
    const option = moveOptions(data, day(4), dates, {}).at(-1)!;
    expect(option.conflict).toBeFalsy();
    expect(option.rows).toEqual([{ date: day(4), kind: "empty" }, formal(8, "C")]);
  });

  it("周六改周日时，周一的建议、意向和已发课程分别提醒或拦截", () => {
    const data = schedule([formal(6, "D"), { ...lunch, date: day(7) }]);
    const cal = data.calendar;
    cal.policy!.product = data.currentSegment!.product;
    const monday = formal(8, "A");
    const move = () => moveOptions(data, day(6), [day(6), day(7)], {})[0];
    expect(move().notice).toContain("如果 2026-12-21 周一要练腿臀训练");
    expect(move().conflict).toBeFalsy();
    cal.drafts = [monday];
    expect(move().notice).toContain("草稿");
    expect(move().conflict).toBeFalsy();
    expect(move().rows).toContainEqual({ ...lunch, date: day(7) });
    cal.knownFormal!.push([monday.date, "A"]);
    cal.drafts = [{ date: monday.date, kind: "empty" }];
    expect(move().conflict).toMatch(/12-20.*12-21.*空日.*跳过/);
  });

  it("下周预排不把周日已发或已选的全身循环和周一腿臀连排，另一天留空时保留建议", () => {
    const sunday = formal(7, "D"), monday = formal(8, "A");
    const cal = schedule([]).calendar;
    cal.suggestions = [monday];
    const suggest = (rows: CalendarEntry[]) => weekSuggestion(cal, [monday.date], [], day(6), { [sunday.date]: rows });
    expect(suggest([sunday]).formal).toEqual([]);
    expect(suggest([sunday]).skipped.get(monday.date)).toMatch(/草稿.*12-20.*12-21.*间隔/);
    const cleared = [{ date: sunday.date, kind: "empty" } as const];
    expect(suggest(cleared).formal).toEqual([monday]);
    cal.knownFormal!.push([sunday.date, "D"]);
    expect(suggest(cleared).formal).toEqual([]);
    cal.suggestions = [];
    expect(suggest(cleared).skipped.get(monday.date)).toMatch(/12-20.*12-21.*间隔/);
  });

  it("本地保留时段只能约束预览，不能变成提交的课程", () => {
    const data = schedule([]);
    const holds = [{ date: day(4), start: "12:40", end: "13:20" }];
    const add = (d: number, start: string) => activityChange(data.calendar, day(d), [], holds, "add", "lunch",
      { start, end: "13:45" });
    expect(add(4, "12:30").reason).toContain("保留");
    expect(add(4, "13:20").reason).toBe("");
    expect(add(5, "12:30").items).toHaveLength(1);
    expect(activityChange(data.calendar, day(4), [], holds, "reserve", "", { start: "09:00", end: "09:30" }).items).toEqual([]);
  });

  it("批量操作跳过已记录、同项、明确留空和互斥日期", () => {
    const cal = schedule([lunch, source, walk]).calendar;
    cal.protectedActivities = ["item-0"];
    const slot = { start: "20:15", end: "21:00" };
    const items = normalize(day(4), cal.published);
    expect(activityChange(cal, day(4), items, [], "change", "lunch", slot).reason).toContain("已记录");
    expect(activityChange(cal, day(4), items, [], "add", "walk", slot).reason).toContain("已有");
    expect(activityChange(cal, day(4), items, [], "add", "mindful", slot).reason).toContain("替代");
    expect(activityChange(cal, day(4), normalize(day(4), []), [], "add", "lunch", slot).reason).toContain("留空");
    expect(activityChange(cal, day(4), items, [], "remove", "walk", slot).items).toEqual([lunch, source]);
  });

  it("合选只在试点同一日型允许两项时提供，按具体日期核对适用项目和时长", () => {
    const cal = schedule([source]).calendar;
    const noon = { start: "12:30", end: "12:45" };
    const night = { start: "20:00", end: "20:15" };
    const add = (rows: CalendarEntry[]) => addWalkPair(cal, day(4), rows, [], noon, night);
    expect(canPairWalks(cal)).toBe(true);
    expect(add([source]).items).toEqual([lunch, source, walk]);
    expect(add([]).reason).toContain("20 分钟");
    expect(add([]).items).toEqual([]);
    cal.pilot = false;
    expect(canPairWalks(cal)).toBe(false);
    expect(add([source]).items).toEqual([]);
    cal.pilot = true;
    cal.trainingOptions = cal.trainingOptions.filter(o => o.id !== "walk");
    expect(canPairWalks(cal)).toBe(true);
    expect(add([source]).items).toEqual([]);
    cal.recoveryOptions = cal.recoveryOptions.filter(o => o.id !== "lunch");
    expect(canPairWalks(cal)).toBe(false);
  });

  it("合选遇到已排、锁定、留空、占位或活动冲突时，整天都不填入", () => {
    const cal = schedule([]).calendar;
    const noon = { start: "12:30", end: "13:00" };
    const night = { start: "20:00", end: "20:30" };
    const add = (rows: CalendarEntry[], evening = night) => addWalkPair(cal, day(4), rows, [], noon, evening);
    expect(add([]).items.map(i => i.relaxId)).toEqual(["lunch", "walk"]);
    const rejected = (result: ReturnType<typeof addWalkPair>, reason: string) => {
      expect(result.items).toEqual([]);
      expect(result.reason).toContain(reason);
    };
    rejected(add([lunch]), "午间散步 · 已有");
    rejected(add([source, walk]), "晚间散步 · 已有");
    rejected(add(normalize(day(4), [])), "留空");
    rejected(add([source], { start: "18:30", end: "20:00" }), "重叠");
    rejected(add([], { start: "12:45", end: "13:30" }), "重叠");
    rejected(add([activity(4, "mindful", "14:00", "14:30")]), "替代");
    rejected(addWalkPair(cal, day(4), [], [{ date: day(4), ...night }], noon, night), "保留");
    cal.published = schedule([lunch, source]).calendar.published;
    rejected(add([source]), "已发布午间散步");
    cal.published = schedule([walk, source]).calendar.published;
    rejected(add([source]), "已发布晚间散步");
    cal.published = [];
    cal.clearedDates = [day(4)];
    rejected(add([]), "留空");
    rejected(add([source]), "留空");
    cal.staleDates = [day(4)];
    rejected(add([source]), "重核");
    cal.locked = [day(4)];
    rejected(add([]), "锁定");
  });
});

describe("批量活动不代表本人选择了失效的课或旧草稿", () => {
  it.each(["staleDates","outdatedDraftDates"] as const)("%s 的单项、两次散步、调整和跨周预览均需先核对", field => {
    const data = schedule([]);
    const cal = data.calendar;
    const slot = { start: "12:15", end: "12:45" };
    cal[field] = [day(4)];
    for (const action of ["add","change","remove"] as const) {
      const result = activityChange(cal,day(4),action==="add"?[source]:[source,lunch],[],action,"lunch",slot);
      expect(result.items).toEqual([]);
      expect(result.reason).toContain("重核");
    }
    expect(addWalkPair(cal,day(4),[source],[],slot,{start:"20:00",end:"20:30"}).reason).toContain("重核");
    expect(gapReason(data,day(4),[],false)).toContain("重核");
    cal.suggestions = [source];
    expect(weekSuggestion(cal,[day(4)],[],day(4)).formal).toEqual([]);
    expect(weekSuggestion(cal,[day(4)],[lunch],day(4)).alongside.size).toBe(0);
    Object.assign(cal, { nextStart:day(8), through:day(14) });
    expect(reuseActivities(data, [day(4)], () => [lunch], [], []).options).toEqual([]);
    cal[field] = [day(11)];
    expect(reuseActivities(data,[day(4)], d=>d===day(4)?[lunch]:[],[],[]).options[0]?.reason).toContain("重核");
    expect(activityChange(cal,day(4),[source],[],"add","lunch",slot).items).toHaveLength(2);
  });
});

describe("日期覆盖和仅补空日", () => {
  it("周三开段按今天至周日计，下周前两天仍在原训练周，之后只能预排", () => {
    const data = schedule([]);
    const cal = data.calendar;
    Object.assign(cal, { weekStart:day(3), weekEnd:day(9), nextStart:day(8), through:day(14) });
    const [thisWeek, next] = allCalendarDays(day(3), cal);
    expect(thisWeek).toEqual([3,4,5,6,7].map(day));
    expect(next).toEqual([8,9,10,11,12,13,14].map(day));
    expect(publicationDays(day(6), cal, [formal(8,"A")])).toEqual(next);
    expect(publicationDays(day(6), cal, [formal(7,"B"),formal(8,"A")])).toEqual([day(7),day(8)]);
    expect(activityBlock(data, day(2), false)).toContain("起日");
    expect(activityBlock(data, day(8), false)).toBeUndefined();
    expect(activityBlock(data, day(9), false)).toBeUndefined();
    expect(activityBlock(data, day(10), false)).toContain("预排");
  });

  it("同日主课和两项只算一天，锁定有发布按原课计，建议和历史记录不算，留空不算缺项", () => {
    const data = schedule([lunch, source, walk]);
    const cal = data.calendar;
    cal.locked = [day(4),day(5)];
    cal.clearedDates = [day(6)];
    cal.suggestions = [formal(7,"B")];
    const choices = (d: string) => publishedDay(cal, d);
    expect(weekCounts(dates, choices)).toEqual({days:1,formal:1,activities:2,blank:1});
    expect(dates.filter(d => !gapReason(data,d,choices(d),false))).toEqual([day(7)]);
    expect(gapReason(data,day(7),[],true)).toContain("待办");
    cal.locked = [];
    cal.movingTodayBlocked = true;
    expect(activityBlock(data, day(4), false)).toContain("限制");
    cal.staleDates = [day(7)];
    expect(gapReason(data,day(7),[],false)).toContain("重核");
  });

  it("原发布另有草稿留空，补其他日期后只看实际发布，未选日期丢失或被替换均不能确认", () => {
    const current = schedule([lunch]);
    current.calendar.drafts = [{ date:day(4),kind:"empty" }];
    current.calendar.savedDraftDates = [day(4)];
    const added = activity(5,"walk","19:30","20:00");
    const pending: CalendarReceipt = {
      action:"publish", entries:[added], calendar:current.calendar, product:current.currentSegment!.product,
      profileId:"test", date:day(4), version:3, templateHash:"t",
    };
    const read = { ...current, profileId:"test",version:3,templateHash:"t",
      calendar:{...current.calendar,published:[...current.calendar.published,{...added,id:"new"}]} };
    expect([...verifiedDates(pending, read)]).toEqual([day(5)]);
    expect(weekCounts(dates, d => publishedDay(read.calendar,d)).days).toBe(2);
    for (const patch of [
      { drafts:[] }, { published:[{...added,id:"new"}] },
      { published:[{...lunch,id:"unexpected"},{...added,id:"new"}] },
      { published:[{...lunch,id:"item-0",start:"12:10"},{...added,id:"new"}] },
    ]) expect(verifiedDates(pending,{...read,calendar:{...read.calendar,...patch}}).size).toBe(0);
  });
});

describe("按日换选和保护已处理项", () => {
  it("只替换互斥的活动，午间时段、主课和原始输入保持不变", () => {
    const rows = [source,lunch,walk];
    const cal = schedule(rows).calendar;
    expect(activityReplacement(cal,rows,"mindful")).toBe(walk);
    const choice = activityChange(cal, day(4), rows, [], "replace", "mindful", { start:"20:00",end:"20:15" });
    expect(choice.reason).toBe("");
    expect(choice.items).toEqual([lunch,source,{...walk,relaxId:"mindful"}]);
    expect(rows[2].relaxId).toBe("walk");
    expect(activityChange(cal,day(4),rows,[],"add","mindful",{start:"20:30",end:"21:00"}).reason).toContain("替代");
    expect(activityChange(cal,day(4),rows,[],"replace","mindful",{start:"12:30",end:"12:45"}).reason).toContain("重叠");
    expect(activityChange(cal,day(4),[source,lunch],[],"replace","mindful",{start:"20:00",end:"20:15"}).items).toEqual([]);
  });

  it.each(["started","skipped","done"] as const)("原安排已处理 %s，不接受更改原时段、移除或换选的旧意向", state => {
    const rows = [source,lunch,walk];
    const cal = schedule(rows).calendar;
    const last = cal.published[2];
    if (state === "done") last.completed = true;
    else last.activityState = state;
    expect(conflictsWithRecord(cal,day(4),rows)).toBe(false);
    expect(conflictsWithRecord(cal,day(4),[lunch,source])).toBe(true);
    expect(conflictsWithRecord(cal,day(4),[{...walk,end:"20:30"}])).toBe(true);
    expect(conflictsWithRecord(cal,day(4),[{...walk,relaxId:"mindful"}])).toBe(true);
    expect(conflictsWithRecord(cal,day(4),[{date:day(4),kind:"empty"}])).toBe(true);
    expect(activityChange(cal, day(4), rows, [], "replace", "mindful", { start:"20:00",end:"20:15" }).items).toEqual([]);
  });
});

describe("本周草稿的重复活动时段", () => {
  it("至少两个不同日期一致，分活动比较，不能用多数覆盖例外或借下周草稿", () => {
    const data = schedule([]);
    const cal = data.calendar;
    cal.nextStart = day(8);
    cal.weekEnd = day(9);
    const times = () => repeatedDraftTimes(data, dates, d => on(cal.drafts,d), [], false);
    cal.drafts = [lunch, { ...lunch, date:day(8) }];
    expect(times().size).toBe(0);
    cal.drafts.push({...lunch, date:day(5)});
    expect(times().get("lunch")).toEqual({start:"12:30",end:"12:45"});
    cal.drafts.push({...lunch, date:day(6), start:"12:20"});
    expect(times().size).toBe(0);
    cal.drafts.push(...[4,5].map(n => activity(n,"walk","19:00","19:30")));
    expect([...times()]).toEqual([["walk",{start:"19:00", end:"19:30"}]]);
  });

  it("跳过过短、冲突、已发、明确留空、已锁定、待核、预排和被本页修改的日期", () => {
    const data = schedule([]);
    const second = {...lunch, date:day(5)};
    const original = { ...data.calendar, drafts:[lunch, second] };
    for (const patch of [
      { weekStart:day(5) }, { weekEnd:day(4) }, { locked:[day(5)] }, { staleDates:[day(4)] },
      { clearedDates:[day(4)] }, { savedDraftDates:[day(4)] }, { movingTodayBlocked:true },
      { published:[{...second,id:"other"}] }, { drafts:[lunch,lunch] },
      { drafts:[lunch,second,activity(5,"walk","12:15","12:55")] },
      { drafts:[walk,{...walk,date:day(5)}] },
    ]) {
      data.calendar = {...original,...patch};
      expect(repeatedDraftTimes(data,dates,d=>on(data.calendar.drafts,d),[],false).size).toBe(0);
    }
    data.calendar = original;
    const current = (d:string) => on(original.drafts,d);
    expect(repeatedDraftTimes(data,dates,current,[],true).size).toBe(0);
    expect(repeatedDraftTimes(data,dates,current,[{date:day(4),start:"12:10",end:"12:36"}],false).size).toBe(0);
    expect(repeatedDraftTimes(data,dates,d=> d===day(4) ? [{...lunch,start:"12:00"}] : current(d),[],false).size).toBe(0);
  });
});
