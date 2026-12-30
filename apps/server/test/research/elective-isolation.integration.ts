import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import {
  ACTIVITY_FORMAT, addDays, ASSESS_FORMAT, buildAssessContext, buildSession, courseIdFor, dateInZone,
  DAY_FORMAT, dayEventBlock, DECLARATION, hasSymptoms, hhmmInZone, preExportErrors, reviewDataName, trainingExportFor,
  week1Decision, type Course,
} from "@yangxia/course-core";
import { checkFlexPlacement, compareFlexWeek } from "../../../../packages/course-core/test/research/flex-day.ts";
import { dequeue, enqueue, fixtureSchema, originalKeys, rehearse } from "./elective-ledger.ts";
import type { ScheduleResponse } from "../../src/api/contracts.ts";
import { createSession } from "../../src/auth/middleware.ts";
import { loadProfileState } from "../../src/db/bundle.ts";
import { actualAssignments, intents, knownFormal, options } from "../../src/db/calendar.ts";
import { isStart } from "../../src/db/day-data.ts";
import { currentDay } from "../../src/domain/day-ops.ts";
import {
  createTestServer, extractSessionCookie, makeA18HomeProfile, passTrainingWeek, TEST_SETUP_CODE, type TestServerHandle,
} from "../helpers.ts";

const candidates = ["flexibility", "steady-walk"];
const start = "2026-10-26", monday = "2026-11-02", date = "2026-11-04";
const lunch = { date, kind: "recovery", relaxId: "lunch", start: "12:40", end: "12:55" };
const draft = { ...lunch, relaxId: "walk", start: "20:00", end: "20:20" };
const symptoms = { pain: false, dizzy: false, chest: false };
let server: TestServerHandle;
afterEach(() => server?.cleanup());

// 真实入口推进到第 2 周。周一、二已练，周三午间已发布，同日晚间另有未发的草稿。
async function originalWeek(withDraft = true) {
  const s = server = await createTestServer({ now: new Date(start + "T03:00Z") });
  const headers = { "Content-Type": "application/json" };
  const login = { username: "admin", password: "AdminPassword123" };
  let cookie = extractSessionCookie(await s.req("/api/setup/init", {
    method: "POST", headers, body: JSON.stringify({ ...login, setupCode: TEST_SETUP_CODE }),
  }));
  const web = async (url: string, body?: unknown, status = 200) => {
    const r = await s.req(url, { method: body ? "POST" : "GET", headers, cookie, csrf: true, origin: "http://localhost",
      prepareAdultFixture: true, body: JSON.stringify(body) });
    const result = await r.json();
    expect(r.status, url + " " + (result.message ?? "")).toBe(status);
    return result;
  };
  const profile = makeA18HomeProfile(s.ctx.templates.current().manifest);
  profile.startDate = profile.screening.date = profile.segments[0].start = start;
  const { id } = await web("/api/profiles", { profile, initialAssessment: {
    schema: ASSESS_FORMAT, kind: "入门", date: start, base: 0, tests: [{ id: "pushup-test", level: 2, value: 8 }],
  } }, 201);
  const path = "/api/profiles/" + id;
  s.setNow(new Date("2026-11-01T03:00Z"));
  await passTrainingWeek(s, cookie, id, start);
  await web(path + "/reviews", { startDate: start, week: 1, next: "advance", reviewMd: DECLARATION,
    reviewJson: { trainings: 4, symptoms: false, habits: { 散步: 5, 冥想: 5 }, moves: [] } }, 201);
  s.setNow(new Date(monday + "T03:00Z"));
  cookie = extractSessionCookie(await s.req("/api/auth/login", {
    method: "POST", headers, origin: "http://localhost", body: JSON.stringify(login),
  }));
  const schedule = (): Promise<ScheduleResponse> => web(path + "/schedule");
  const review = () => web(path + "/reviews/form", {});
  const edit = async (action: "publish" | "save", entries: object[], status = 200, current?: ScheduleResponse) => {
    const { version, templateHash, date } = current ?? await schedule();
    return web(path + "/calendar", { action, entries, date, expectedVersion: version, templateHash,
      pilotRevision: 1, confirmReplace: true }, status);
  };
  const lessons = [monday, "2026-11-03", "2026-11-05", "2026-11-07"].map((date, i) =>
    ({ date, kind: "formal", day: "ABCD"[i], start: "14:00", end: "17:00" }));
  await edit("publish", [...lessons, lunch]);
  const { token, sessionId, user, mobileIdentity } = await (await s.req("/api/auth/login", { method: "POST", headers,
    body: JSON.stringify({ ...login, kind: "mobile_account" }) })).json();
  expect(token).toBeTruthy();
  // 支持周课表的旧端没有单项状态、选修或新课程能力。
  const mobile = async (endpoint: string, body?: object, status = 200, legacy = false) => {
    const r = await s.req("/api/mobile/" + endpoint, {
      method: body ? "POST" : "GET", token, body: body && JSON.stringify({ profileId: id, ...body }),
      headers: { ...headers, "X-YangXia-Calendar": "1", ...(legacy ? { "X-YangXia-Course": "3" } : { "X-YangXia-Activities": "1" }) },
    });
    const result = await r.json();
    expect(r.status, endpoint + " " + (result.message ?? result.status ?? "")).toBe(status);
    return result;
  };
  const today = (legacy = false) => mobile("today?profileId=" + id, undefined, 200, legacy);
  for (const { day, date } of lessons.slice(0, 2)) {
    const startedAt = new Date(date + "T06:00Z"), endedAt = new Date(date + "T07:00Z");
    s.setNow(startedAt);
    const row = (await today()).activeCourses.find((r: { day: string; variant: string }) => r.day === day && !r.variant);
    // 相邻主课自己的热身不属于周三另做的活动。
    if (!withDraft && day === "B")
      await mobile("day-events", { event: { schema: DAY_FORMAT, date, decision: "照常", symptoms,
        id: "push-warmup", guide: "warmup", guideCourseRecordId: row.id } }, 201);
    await mobile("day-events", { event: { schema: DAY_FORMAT, date, decision: "照常", symptoms, id: day,
      batchId: row.batchId, courseRecordId: row.id, variant: row.variant, half: row.half, part: row.part, parts: row.parts } }, 201);
    const course: Course = row.envelope.course;
    const sets = course.blocks.flatMap(b => b.items.map(i => b.kind === "circuit" ? b.rounds : i.sets ?? 1));
    s.setNow(endedAt);
    await mobile("sessions", { idempotencyKey: day, startEventId: day, completed: true,
      courseRecordId: row.id, courseSnapshotHash: row.snapshotHash, session: buildSession(course, {
        startedAt, endedAt, symptoms, feeling: "正好", setsDone: Object.fromEntries(sets.entries()),
      }) }, 201);
  }
  s.setNow(new Date(date + "T03:00Z"));
  if (withDraft) await edit("save", [lunch, draft]);
  expect((await review()).calendar).toMatchObject({ formal: 4, completed: 2, recovery: 1, recoveryCompleted: 0 });
  const actor = { sessionId, userId: user.id, role: user.role, username: user.username,
    sessionKind: "mobile_account", boundProfileId: null, viaCookie: false } as const;
  return { id, today, edit, review, mobile, schedule, web, path, s, actor, instanceId: mobileIdentity.instanceId };
}

// 网页只列今天及以后的时段。回看原周必须按原批次取回已完成项，不能靠主课次数猜练了哪天。
// 手机尚未送达的队列在服务端不可见，以下只对照已收件，不作开练授权。
function readWeek({ id, s }: Awaited<ReturnType<typeof originalWeek>>) {
  const { ctx } = s, db = ctx.getDb(), t = ctx.templates.current(), now = ctx.now();
  const state = loadProfileState(db, id);
  const { bundle, meta } = state;
  const { policy, seg } = options(state, t)!;
  const local = dateInZone(now, bundle.timeZone);
  const assignments = actualAssignments(db, id, bundle, t.templateHash, policy.start, addDays(policy.start, 6));
  const activities = assignments.filter(a => a.date === local && a.kind === "recovery");
  const drafts = intents(db, id, "draft", local, local).map(r => ({ ...r.entry, templateHash: String(r.templateHash) }));
  const comparison = checkFlexPlacement(t, {
    weekStart: policy.start, date: local, formal: knownFormal(db, state, t, policy), activities, drafts,
  });
  const today = currentDay(db, id, bundle, t, local);
  const context = buildAssessContext(bundle, t, { now });
  const firstIndex = bundle.profile.segments.length - 2;
  const first = bundle.profile.segments[firstIndex];
  const decision = week1Decision(context, firstIndex);
  const actual = assignments.filter(a => a.kind === "formal");
  const studyWeek = seg.product === "18-39岁-居家版" && seg.phase === "起始" && seg.type === "标准" && seg.week === 2 &&
    first?.n === seg.n && first?.week === 1 && addDays(first.start, 7) === policy.start &&
    decision?.mastery === "掌握" && decision.next === "week2" && trainingExportFor(context, 2)?.group === "after" &&
    actual.length === 4 && actual.every((a, i) => a.batchId && !a.half && a.day === policy.days[i] && a.completed === (i < 2)) &&
    !preExportErrors(bundle, t, { now }).length;
  // 仅对比合成账号在周三午间开始前的已知事实。服务端不能证明本机无待传或代替本人核对。
  const originalState = !meta.is_managed && !meta.withdraw_requested_at && !meta.has_conflict && !bundle.calendar?.paused &&
    hhmmInZone(now, bundle.timeZone) < "1240" && !today.blocked && !today.conflict &&
    today.decision === "照常" && !hasSymptoms(today.symptoms) && !today.starts.length &&
    !today.pendingIds.length && !today.fallIds.length && !today.medicalIds.length && !today.recoveries.length;
  // 临时运动无须占用课表，散步也可能没有开练号。保留实做，不抵扣午间或从时长猜测用途。
  const otherFacts = (bundle.dayEvents ?? []).filter(e => e.date === local && (e.schema === ACTIVITY_FORMAT ||
    e.relaxIds?.length || e.relax?.length || e.guide || e.recoveryAssignmentId));
  // 对照原定主课与实际回执。仅用于复现桌面样例，不将额外运动当成通用停练条件。
  const before = addDays(local, -1), after = addDays(local, 1);
  const adjacent = (bundle.dayEvents ?? []).filter(e => e.date === before || e.date === after);
  const prior = actual.find(a => a.date === before);
  const starts = adjacent.filter(isStart);
  const receipt = starts.find(e => e.date === before && e.batchId && e.batchId === prior?.batchId);
  const sessions = receipt ? bundle.sessions.filter(r =>
    r.startEventId === receipt.id && r.courseRecordId === receipt.courseRecordId) : [];
  const evidence = sessions.length === 1 && sessions[0].completed ? sessions[0].raw : null;
  const priorAsPlanned = !!evidence && starts.length === 1 && !receipt?.half && !receipt?.variant &&
    !evidence.edited && evidence.course.source.day === prior?.day && evidence.items.length > 0 &&
    evidence.items.every((item: { setsDone: number; setsPlanned: number }) => item.setsDone === item.setsPlanned);
  const extra = adjacent.filter(e => e.schema === ACTIVITY_FORMAT || e.relaxIds?.length ||
    e.relax?.length || e.recoveryAssignmentId);
  const result = { ...comparison, otherFacts: otherFacts.length,
    neighbors: { priorAsPlanned, extra: extra.length, nextCompleted: actual.find(a => a.date === after)?.completed },
    firstChoiceForReview: comparison.firstChoiceForReview && studyWeek && originalState && !otherFacts.length &&
      priorAsPlanned && !extra.length };
  return { result, assignments, meta, bundle, today, t, now };
}

function kept({ version, calendar, activeCourses, invalidatedCourses, recentSessions }: ScheduleResponse) {
  return { version, published: calendar!.published, drafts: calendar!.drafts,
    courses: activeCourses.map(c => c.id), invalidated: invalidatedCourses.map(c => c.id), sessions: recentSessions.map(r => r.id) };
}

// 仅向合成账本放入晨间已核的对照。重用真实已发布午间的编号，而非只按活动名称认领。
async function linkedLunch() {
  const f = await originalWeek(false);
  const initial = readWeek(f);
  expect(initial.result.firstChoiceForReview).toBe(true);
  const noon = initial.assignments.find(a => a.relaxId === "lunch")!;
  const { ctx } = f.s, db = ctx.getDb();
  const actor = f.actor;
  expect(actor.userId).toBe(initial.meta.owner_user_id);
  if (!initial.meta.grant_id) throw Error("缺少原授权");
  const slot = { profileId: f.id, date, grantId: initial.meta.grant_id, instanceId: f.instanceId,
    assignmentId: "trial", snapshot: "teaching" };
  const { timing, positions } = compareFlexWeek(initial.t);
  const begins = date + "T12:00:00.000Z";
  const ends = new Date(Date.parse(begins) + timing.reserved * 1000).toISOString();
  db.exec(fixtureSchema);
  db.prepare("INSERT INTO pilot_slots VALUES (?,?,?,?,?,?,?,?,?,1,?,?,?)").run(
    slot.assignmentId, f.id, slot.grantId, date, initial.meta.timezone, monday, "flexibility", slot.snapshot,
    initial.t.templateHash, ends, timing.preparationReference, positions[0].perSide);
  db.prepare("INSERT INTO pilot_context VALUES (?,?,?,?,?,?,NULL,NULL)")
    .run(slot.assignmentId, noon.id, originalKeys(initial.assignments), begins,
      actor.sessionId, timing.knownSubtotal);
  const open = () => rehearse(ctx, actor, { ...slot, eventId: "open", action: { kind: "start" } }, "live");
  const pair = { left: "back", right: "back" };
  const record = { ...slot, eventId: "end", action: { kind: "close", startId: "open",
    endedAt: ends, facts: { course: "flexibility", exit: "finished", preparation: "done", ending: "done",
      confirmed: true, evidence: "matched", transfers: Array(4).fill("done"),
      sides: { quad: pair, hamstring: pair, glute: pair, hipFlexor: pair, calf: pair } } } };
  const end = () => rehearse(ctx, actor, record, "backfill");
  return { f, noon, begins, ends, open, end, record };
}

it.each(["午间散步", "前一日不适"])("下肢灵活性 · 晚间已结案才收到%s，重查收据保留原件并明示当前待核", async extra => {
  const { f, noon, begins, ends, open, end, record } = await linkedLunch();
  const { ctx } = f.s;
  f.s.setNow(new Date(begins));
  open();
  f.s.setNow(new Date(ends));
  const receipt = end();
  expect(receipt).toMatchObject({ status: "accepted", result: "complete", restricted: false });
  const history = () => ctx.getDb().prepare("SELECT * FROM pilot_events ORDER BY id").all();
  const before = history();
  const event = extra === "午间散步"
    ? { schema: DAY_FORMAT, date, symptoms, decision: "照常", id: "late-noon", recoveryAssignmentId: noon.id }
    : { schema: DAY_FORMAT, date: addDays(date, -1), symptoms: { ...symptoms, chest: true },
        decision: "今天不练", id: "late-stop", medical: true };
  await f.mobile("day-events", { offline: true, event }, 201);
  const lookup = rehearse(ctx, f.actor, record, "lookup");
  expect(lookup).toMatchObject({ status: "duplicate", receiptOnly: true, result: "pending", restricted: true,
    receivedResult: "complete", canStart: false, canResume: false, digest: receipt!.digest });
  expect(end()).toEqual(lookup);
  expect(history()).toEqual(before);
  const queue = new DatabaseSync(":memory:");
  try {
    queue.exec("CREATE TABLE pending(id TEXT PRIMARY KEY, owner TEXT, body TEXT)");
    enqueue(queue, f.actor, record);
    expect(dequeue(queue, f.actor, record, { ...lookup, result: "complete" })).toBe(false);
    expect(dequeue(queue, f.actor, record, lookup)).toBe(true);
  } finally { queue.close(); }
  expect((await f.review()).form.minTrainings).toBe(2);
  if (extra === "午间散步") expect(readWeek(f).assignments.find(a => a.id === noon.id)?.completed).toBe(true);
  else expect(readWeek(f).today.medicalIds).toContain("late-stop");
}, 30_000);

it.each(["未做", "完成", "仍在进行"])("下肢灵活性 · 原午间%s，晚间演练按原号回查，不代填或改主课", async state => {
  const { f, noon, begins, ends, open, end } = await linkedLunch();
  if (state !== "未做") {
    f.s.setNow(new Date(date + "T04:40Z"));
    await f.mobile("day-events", { activityAction: { action: "start", assignmentId: noon.id, date,
      expectedVersion: (await f.today()).profile.version } });
    if (state === "完成") {
      f.s.setNow(new Date(date + "T04:55Z"));
      await f.mobile("day-events", { event: { schema: DAY_FORMAT, date, symptoms,
        decision: "照常", id: "lunch", recoveryAssignmentId: noon.id } }, 201);
    }
  }
  f.s.setNow(new Date(begins));
  const before = readWeek(f);
  const totals = (await f.review()).calendar;
  if (state === "仍在进行") {
    expect(open).toThrow(/不能开始/);
  } else {
    expect(open()).toMatchObject({ status: "accepted", result: "started", canResume: false });
    if (state === "完成") {
      await f.mobile("day-events", { offline: true, event: { schema: DAY_FORMAT, date, symptoms,
        decision: "照常", id: "lunch", recoveryAssignmentId: noon.id } }, 200);
    }
    f.s.setNow(new Date(ends));
    expect(end()).toMatchObject({ status: "accepted", result: "complete", restricted: false });
    expect(end()).toMatchObject({ status: "duplicate", result: "complete" });
    expect(open()).toMatchObject({ status: "duplicate", closed: true, canResume: false });
  }
  const after = readWeek(f);
  expect(after.assignments).toEqual(before.assignments);
  expect(after.bundle.dayEvents).toEqual(before.bundle.dayEvents);
  expect(after.bundle.sessions).toEqual(before.bundle.sessions);
  expect(after.assignments.find(a => a.id === noon.id)?.completed).toBe(state === "完成");
  expect((await f.review()).calendar).toEqual(totals);
}, 30_000);

it("下肢灵活性 · 晚间开始后才收到原号午间完成，保留两份记录，不能推断没有重叠", async () => {
  const { f, noon, begins, ends, open, end } = await linkedLunch();
  f.s.setNow(new Date(begins));
  expect(open()?.status).toBe("accepted");
  f.s.setNow(new Date(date + "T12:10Z"));
  await f.mobile("day-events", { offline: true, event: { schema: DAY_FORMAT, date, symptoms,
    decision: "照常", id: "late-lunch", recoveryAssignmentId: noon.id } }, 201);
  expect(open()).toMatchObject({ status: "duplicate", canStart: false, canResume: false });
  f.s.setNow(new Date(ends));
  expect(end()).toMatchObject({ status: "accepted", result: "pending", restricted: true });
  expect(end()).toMatchObject({ status: "duplicate", result: "pending", canResume: false });
  expect(readWeek(f).assignments.find(a => a.id === noon.id)?.completed).toBe(true);
  expect((await f.review()).form.minTrainings).toBe(2);
}, 30_000);

it("下肢灵活性 · 晨间选定后才收到当天另做的热身，保留原件，不再视为只有午间", async () => {
  const { f, begins, open, noon } = await linkedLunch();
  await f.mobile("day-events", { offline: true, event: { schema: DAY_FORMAT, date, symptoms,
    decision: "照常", id: "late-warmup", guide: "warmup", guideCourseRecordId: "old-course" } }, 201);
  f.s.setNow(new Date(begins));
  expect(readWeek(f).bundle.dayEvents?.some(e => e.id === "late-warmup")).toBe(true);
  expect(open).toThrow(/不能开始/);
  expect(readWeek(f).assignments.find(a => a.id === noon.id)).toEqual(noon);
}, 30_000);

it("下肢灵活性 · 保留同名同刻重发的午间，但旧试选不能挪给新编号", async () => {
  const { f, noon, begins, open } = await linkedLunch();
  await f.edit("publish", [{ ...lunch, start: "12:45", end: "13:00" }]);
  await f.edit("publish", [lunch]);
  f.s.setNow(new Date(begins));
  const current = readWeek(f).assignments.find(a => a.relaxId === "lunch")!;
  expect(current).toMatchObject(lunch);
  expect(current.id).not.toBe(noon.id);
  expect(open).toThrow(/不能开始/);
}, 30_000);

it("下肢灵活性 · 原登录太晚回来，预留连已知部分都容不下，不催促开始也不改午间", async () => {
  const { f, open, ends, noon } = await linkedLunch();
  f.s.setNow(new Date(Date.parse(ends) - 1000));
  expect(open).toThrow(/不能开始/);
  expect(readWeek(f).assignments.find(a => a.id === noon.id)).toEqual(noon);
  expect(f.s.ctx.getDb().prepare("SELECT * FROM pilot_events").all()).toHaveLength(0);
}, 30_000);

it.each([0, null] as const)("下肢灵活性 · 独占讲解秒数为 %s，已知的小计和额外讲解分别核对", async unknownOrZero => {
  const { f, open, ends, noon } = await linkedLunch();
  const db = f.s.ctx.getDb();
  const original = readWeek(f).assignments;
  const subtotal = compareFlexWeek(f.s.ctx.templates.current()).timing.knownSubtotal;
  const beforeEnd = (seconds: number) => f.s.setNow(new Date(Date.parse(ends) - seconds * 1000));
  const update = db.prepare("UPDATE pilot_context SET narration_seconds=?");
  // 165 秒来自原五项五段提示同时在窗内、无重叠的对照估时。未知时不能硬扣。
  update.run(165);
  beforeEnd(subtotal + 165);
  expect(open).toThrow(/不能开始/);
  beforeEnd(subtotal + 1);
  expect(open).toThrow(/不能开始/);
  update.run(-1);
  expect(open).toThrow(/不能开始/);
  update.run(unknownOrZero);
  beforeEnd(subtotal);
  expect(open).toThrow(/不能开始/);
  beforeEnd(subtotal + 1);
  expect(open()).toMatchObject({ result: "started", canStart: false, canResume: false });
  expect(readWeek(f).assignments).toEqual(original);
  expect(readWeek(f).assignments.find(a => a.id === noon.id)).toEqual(noon);
}, 30_000);

it("下肢灵活性 · 晨间选定后另有临时运动，不因午间编号没变而按原组合开练", async () => {
  const { f, begins, open, noon } = await linkedLunch();
  await f.mobile("day-events", { event: { schema: ACTIVITY_FORMAT, id: "extra", date, category: "散步",
    minutes: 15, symptoms } }, 201);
  f.s.setNow(new Date(begins));
  expect(open).toThrow(/不能开始/);
  expect(readWeek(f).assignments.find(a => a.id === noon.id)).toEqual(noon);
}, 30_000);

it("下肢灵活性 · 晚间开始后收到迟传不适，原午间不丢，受限结案不误算完成", async () => {
  const { f, noon, begins, ends, open, end } = await linkedLunch();
  f.s.setNow(new Date(begins));
  expect(open()?.status).toBe("accepted");
  await f.mobile("day-events", { offline: true, event: { schema: DAY_FORMAT, date: addDays(date,-1),
    id: "report", symptoms: { ...symptoms, chest: true }, decision: "今天不练", medical: true } }, 201);
  f.s.setNow(new Date(ends));
  expect(end()).toMatchObject({ result: "pending", restricted: true, canResume: false });
  const refreshed = readWeek(f);
  expect(refreshed.today.medicalIds).toContain("report");
  expect(refreshed.assignments.find(a => a.id === noon.id)).toEqual(noon);
  expect((await f.review()).form).toMatchObject({ symptomsLocked: true, minTrainings: 2 });
}, 30_000);

it("下肢灵活性 · 核原段、首周掌握、复盘与四个实际批次，不把阅读、草稿或手机未送达的事实当开课依据", async () => {
  const f = await originalWeek();
  const before = await f.schedule();
  const { meta, bundle, assignments, today, result, t, now } = readWeek(f);
  expect(before).toMatchObject({ profileId: f.id, date, version: meta.version, templateHash: t.templateHash,
    currentSegment: { product: "18-39岁-居家版", type: "标准", phase: "起始", n: 1, week: 2 },
    calendar: { weekStart: monday, managed: true, paused: false, drafts: [lunch, draft] } });
  const context = buildAssessContext(bundle, t, { now });
  const first = bundle.profile.segments.at(-2);
  expect(first).toMatchObject({ n: 1, week: 1, start, training: true });
  expect(context.reviewData[reviewDataName(first)]).toMatchObject({ trainings: 4, symptoms: false });
  expect(week1Decision(context, 0)).toMatchObject({ attempt: 1, mastery: "掌握", next: "week2" });
  expect(trainingExportFor(context, 2)).toMatchObject({ keep: false, group: "after" });
  expect(preExportErrors(bundle, t, { now })).toEqual([]);
  // 只改内存副本中的归属，不能靠同一结论或相同日期把别段、别遍当作本周的证据。
  for (const moved of [{ segment: 2 }, { start: addDays(start, -7) }]) {
    const assessments = context.assessments.map(a => a.raw.kind === "培训" ? { ...a, raw: { ...a.raw, ...moved } } : a);
    expect(week1Decision({ ...context, assessments }, 0)).toMatchObject({ mastery: "没做", next: "repeat" });
  }
  expect(preExportErrors({ ...bundle, reviewData: {} }, t, { now }))
    .toContainEqual(expect.objectContaining({ code: "REVIEW_MISSING", path: "复盘/" + reviewDataName(first) }));
  const formal = assignments.filter(a => a.kind === "formal");
  expect(formal.map(a => [a.date, a.day, a.completed])).toEqual([
    [monday, "A", true], ["2026-11-03", "B", true], ["2026-11-05", "C", false], ["2026-11-07", "D", false],
  ]);
  for (const a of formal) expect(before.activeCourses.some(c => c.batchId === a.batchId && c.day === a.day && !c.half && !c.variant)).toBe(true);
  expect(result).toMatchObject({ calendarMatches: true, dayMatches: true, publishable: false, draftCount: 2,
    projection: { changedAssignments: 0, main: 4, independent: [{ id: "lunch", start: "12:40", end: "12:55" }] } });
  expect(result.draftIssue).toContain("重叠");
  expect(result.firstChoiceForReview).toBe(false);
  expect(today).toMatchObject({ date, decision: "照常", medicalIds: [], pendingIds: [], starts: [] });
  const own = await f.today();
  expect(own.profile).toMatchObject({ id: f.id, version: meta.version, grantId: meta.grant_id });
  expect(own.dayState.calendar.stretchReadingOn).toBe(date);
  const { token } = createSession(f.s.ctx.getDb(), {
    userId: meta.owner_user_id, kind: "mobile_bound", boundProfileId: f.id, now,
  });
  const bound = await f.s.req("/api/mobile/today?profileId=" + f.id, {
    token, headers: { "X-YangXia-Calendar": "1", "X-YangXia-Activities": "1" },
  });
  expect(bound.status).toBe(200);
  expect((await bound.json()).dayState.calendar.stretchReadingOn).toBeUndefined();
  expect(kept(await f.schedule())).toEqual(kept(before));
  f.s.setNow(new Date("2026-11-11T03:00Z")); // 同样周三，处方周还没有推进。
  expect(readWeek(f).result).toMatchObject({ calendarMatches: false, dayMatches: false, publishable: false });
}, 30_000);

it("下肢灵活性 · 网页挪动后两节，旧预览失效；暂停后手机不显示入口", async () => {
  const f = await originalWeek();
  const before = await f.schedule();
  const keepLunch = before.calendar!.published[0];
  const next = before.calendar!.published.filter(a => a.kind === "formal");
  await f.edit("publish", next.flatMap(a => [
    { kind: "empty", date: a.date },
    { kind: "formal", date: addDays(a.date, 1), day: a.day, start: a.start, end: a.end },
  ]));
  expect(readWeek(f).result).toMatchObject({ calendarMatches: false, different: ["2026-11-05", "2026-11-07"], publishable: false });
  const stale = await f.web(f.path + "/schedule/check", { date, expectedVersion: before.version, templateHash: before.templateHash }, 409);
  expect(stale.code).toBe("VERSION_CONFLICT");
  const moved = await f.schedule();
  expect(moved.calendar).toMatchObject({ published: [keepLunch, { date: "2026-11-06" }, { date: "2026-11-08" }],
    drafts: [lunch, draft], completed: 2 });
  await f.web(f.path + "/calendar", { action: "pause", date, expectedVersion: moved.version, templateHash: moved.templateHash, confirmReplace: true });
  const paused = await f.today();
  expect(paused.dayState.calendar).toMatchObject({ paused: true, assignments: [] });
  expect(paused.dayState.calendar.stretchReadingOn).toBeUndefined();
  expect(paused.activeCourseRecordIds).toEqual([]);
}, 30_000);

it("下肢灵活性 · 前一天不适迟传后，以仍生效的限制优先，不能仅看今天照常或已通过掌握", async () => {
  const f = await originalWeek(false);
  const before = await f.schedule();
  const original = readWeek(f);
  expect(original.result).toMatchObject({ firstChoiceForReview: true, publishable: false, draftCount: 0 });
  f.s.setNow(new Date(date + "T12:21Z"));
  expect(readWeek(f).result.firstChoiceForReview).toBe(false);
  f.s.setNow(original.now);
  const current = original.bundle.profile.segments.at(-1);
  const context = buildAssessContext(original.bundle, original.t, { now: original.now });
  expect(current).toMatchObject({ week: 2, start: monday, type: "标准" });
  expect(week1Decision(context, original.bundle.profile.segments.length - 2)).toMatchObject({ mastery: "掌握", next: "week2" });
  expect(preExportErrors(original.bundle, original.t, { now: original.now })).toEqual([]);
  expect(original.assignments.filter(a => a.kind === "formal").map(a => a.completed)).toEqual([true, true, false, false]);
  const noon = before.calendar!.published[0].id;
  const lunchEvent = { schema: DAY_FORMAT, id: "noon", symptoms, date, decision: "照常", recoveryAssignmentId: noon } as const;
  expect(dayEventBlock(readWeek(f).today, lunchEvent)).toBeNull();
  const event = { schema: DAY_FORMAT, date: "2026-11-03", id: "late-stop", symptoms: { ...symptoms, chest: true },
    decision: "今天不练", medical: true };
  // 仅在原手机、尚未到达服务端的合成报告。服务端的空限制没有证明本地可以开练。
  expect((await f.today()).dayState.medicalIds).toEqual([]);
  await f.mobile("day-events", { event, offline: true }, 201);
  const { today, result } = readWeek(f);
  expect(today).toMatchObject({ date, decision: "照常", medicalIds: [event.id] });
  expect(result.firstChoiceForReview).toBe(false);
  expect(dayEventBlock(today, lunchEvent)).not.toBeNull();
  expect(result.publishable).toBe(false);
  expect(result.projection.changedAssignments).toBe(0);
  expect((await f.today()).dayState.medicalIds).toContain(event.id);
  expect((await f.review()).form).toMatchObject({ symptomsLocked: true, minTrainings: 2 });
  expect((await f.web(f.path + "/schedule/check", {
    date, expectedVersion: before.version, templateHash: before.templateHash,
  }, 409)).code).toBe("VERSION_CONFLICT");
  expect((await f.schedule()).recentSessions).toEqual(before.recentSessions);
}, 30_000);

it("下肢灵活性 · 前一日另有运动迟传，不把周二主课已完成当作核清全部负荷", async () => {
  const f = await originalWeek(false);
  const before = readWeek(f);
  expect(before.result).toMatchObject({
    firstChoiceForReview: true, neighbors: { priorAsPlanned: true, extra: 0, nextCompleted: false },
  });
  const swim = { schema: ACTIVITY_FORMAT, id: "extra", date: addDays(date, -1), category: "游泳", minutes: 24, symptoms };
  for (const code of [201, 200]) {
    await f.mobile("day-events", { event: swim, offline: true }, code);
    const after = readWeek(f);
    expect(after.today.decision).toBe("照常");
    expect(after.result).toMatchObject({ firstChoiceForReview: false, dayMatches: true, otherFacts: 0,
      neighbors: { priorAsPlanned: true, extra: 1, nextCompleted: false } });
    expect(after.assignments).toEqual(before.assignments);
    expect(after.bundle.dayEvents).toContainEqual(swim);
  }
}, 30_000);

it("下肢灵活性 · 临时散步不抵同日午间，另有实做退出首次样例，原记录和主课不动", async () => {
  const f = await originalWeek(false);
  const before = readWeek(f);
  expect(before.result.firstChoiceForReview).toBe(true);
  const extra = { schema: ACTIVITY_FORMAT, id: "earlier", date, category: "散步", minutes: 15, symptoms };
  for (const code of [201, 200]) {
    await f.mobile("day-events", { event: extra, offline: true }, code);
    const after = readWeek(f);
    expect(after.today.decision).toBe("照常");
    expect(after.result).toMatchObject({ dayMatches: true, otherFacts: 1, firstChoiceForReview: false });
    expect(after.assignments).toEqual(before.assignments);
    expect(after.bundle.dayEvents).toContainEqual(extra);
    expect((await f.review()).calendar).toMatchObject({ formal: 4, completed: 2, recovery: 1, recoveryCompleted: 0 });
  }
}, 30_000);

it.each(candidates)("旧端补传 %s，编号与自报出处相符也不能当作主课", async day => {
  const f = await originalWeek();
  const before = await f.schedule();
  const original = before.activeCourses.find(r => r.day === "A" && !r.variant)!.envelope.course;
  const session = buildSession({ ...original, source: { ...original.source, day },
    id: courseIdFor(original.source.product, 1, "标准", 2, day, false) }, {
    startedAt: new Date(date + "T02:00Z"), endedAt: new Date(date + "T02:30Z"), symptoms, feeling: "正好", setsDone: { 0: 1 },
  });
  const result = await f.mobile("sessions", { session, idempotencyKey: "old-" + day }, 422, true);
  expect(result.code).toBe("SESSION_REJECTED");
  expect(await f.review()).toMatchObject({ calendar: { formal: 4, completed: 2, recoveryCompleted: 0 },
    form: { minTrainings: 2 } });
  expect(kept(await f.schedule())).toEqual(kept(before));
}, 30_000);

it("原课精简版的旧记录缺开练号和段型，迟传仍保留不适，同号不重复收件", async () => {
  const f = await originalWeek();
  const row = (await f.schedule()).activeCourses.find(r => r.day === "C" && r.variant === "short")!;
  const course = row.envelope.course;
  const { type, ...source } = course.source;
  expect(type).toBe("标准");
  const session = buildSession({ ...course, source }, {
    startedAt: new Date("2026-11-05T06:00Z"), endedAt: new Date("2026-11-05T06:10Z"),
    symptoms: { ...symptoms, pain: true }, feeling: "吃力", setsDone: { 0: 1 },
  });
  f.s.setNow(new Date("2026-11-06T03:00Z"));
  const body = { session, idempotencyKey: "original-short" };
  expect((await f.mobile("sessions", body, 201, true)).status).toBe("accepted");
  expect((await f.mobile("sessions", body, 200, true)).status).toBe("duplicate");
  const before = kept(await f.schedule());
  for (const changed of [
    { ...session, symptoms: { ...symptoms, pain: true, dizzy: true } },
    { ...session, course: { ...session.course as object, source: { ...source, day: "flexibility" } } },
  ]) {
    const response = await f.mobile("sessions", { ...body, session: changed }, 409, true);
    expect(response.code).toBe("SESSION_RECEIPT_MISMATCH");
    expect(kept(await f.schedule())).toEqual(before);
  }
  expect((await f.mobile("sessions", { session }, 200, true)).status).toBe("duplicate");
  expect((await f.schedule()).recentSessions).toHaveLength(3);
  expect((await f.review()).form).toMatchObject({ symptomsLocked: true, minTrainings: 3 });
}, 30_000);

it("拒绝把选修混入原周发布、草稿和午间记录，旧端保留可取的原课，午间照常完成一次", async () => {
  const f = await originalWeek();
  const before = await f.schedule();
  const { published, drafts } = before.calendar!;
  expect(published).toMatchObject([lunch, { day: "C" }, { day: "D" }]);
  expect(drafts).toEqual([lunch, draft]);
  const noon = published[0].id;
  const event = { schema: DAY_FORMAT, date, symptoms, decision: "照常", id: "lunch", recoveryAssignmentId: noon };
  for (const key of candidates) {
    const slot = { date, start: "14:00", end: "17:00" };
    for (const action of ["save", "publish"] as const) {
      // 同一请求还包含周四留空。周三项目无效时，周四原主课也要保留。
      const change = (entry: object, status: number) =>
        f.edit(action, [{ date: published[1].date, kind: "empty" }, entry], status, before);
      expect((await change({ ...slot, kind: "elective", electiveId: key }, 400)).code).toBe("INVALID_REQUEST");
      expect((await change({ date, kind: "empty", electiveId: key }, 400)).code).toBe("INVALID_REQUEST");
      expect((await change({ ...slot, kind: "recovery", relaxId: key }, 422)).code).toBe("CALENDAR_BLOCKED");
      expect((await change({ ...slot, kind: "formal", day: key }, 422)).code).toBe("CALENDAR_BLOCKED");
    }
    expect((await f.web(f.path + "/courses/publish", { week: 2, day: key }, 409)).code).toBe("CALENDAR_REQUIRED");
    expect((await f.mobile("day-events", { event: { ...event, electiveId: key }, offline: true }, 422, true)).code)
      .toBe("DAY_EVENT_INVALID");
    expect((await f.mobile("day-events", { event: { schema: ACTIVITY_FORMAT, date, id: "other", symptoms,
      category: key, minutes: 15 } }, 422)).code).toBe("DAY_EVENT_INVALID");
    expect(kept(await f.schedule())).toEqual(kept(before));
  }
  const current = await f.today();
  expect(current.dayState.calendar.stretchReadingOn).toBe(date);
  expect(current.dayState.starts).toEqual([]);
  expect(current.dayState.calendar.assignments).toEqual(published);
  expect([...new Set(current.activeCourses.map((r: { day: string }) => r.day))]).toEqual(["C", "D"]);
  const legacy = await f.today(true);
  expect(legacy.dayState.calendar.assignments).toEqual(published);
  // 旧端拿不到使用新版播报的批次。保留其时段，不能借此把训练日改成非训练日。
  const rows: { id: string; batchId: string; envelope: { course: Course } }[] = current.activeCourses;
  const withheld = new Set(rows.filter(r => r.envelope.course.coaching && "speech" in r.envelope.course.coaching)
    .map(r => r.batchId));
  const readable = rows.filter(r => !withheld.has(r.batchId)).map(r => r.id).sort();
  expect(legacy.activeCourseRecordIds).toEqual(readable);
  expect(legacy.activeCourses.map((r: { id: string }) => r.id).sort()).toEqual(readable);
  f.s.setNow(new Date(date + "T04:55Z"));
  expect((await f.mobile("day-events", { event }, 201)).status).toBe("accepted");
  expect((await f.mobile("day-events", { event, offline: true }, 200, true)).status).toBe("duplicate");
  const after = readWeek(f);
  expect(after.assignments.filter(a => a.kind === "recovery")).toMatchObject([{ ...lunch, id: noon, completed: true }]);
  expect(after.result).toMatchObject({ dayMatches: true, publishable: false, projection: { independent: [{ id: "lunch" }] } });
  expect(await f.review()).toMatchObject({ form: { minTrainings: 2 }, calendar: {
    formal: 4, completed: 2, recovery: 1, recoveryCompleted: 1, activities: [{ date, relaxId: "lunch", status: "completed" }],
  } });
}, 30_000);
