// 合成的本人档案。只发布原四练和原活动，未准入课程仅作为拒绝用例。
import { afterEach, describe, expect, it } from "vitest";
import { ASSESS_FORMAT, DAY_FORMAT, DECLARATION, buildSession, type Course } from "@yangxia/course-core";
import type { CalendarEntry, ScheduleResponse } from "../../src/api/contracts.ts";
import {
  createTestServer, extractSessionCookie, makeA18HomeProfile, passTrainingWeek, screeningAllNo,
  TEST_SETUP_CODE, type TestServerHandle,
} from "../helpers.ts";

const first = "2026-10-26", monday = "2026-11-02", friday = "2026-11-06", saturday = "2026-11-07";
const at = (date: string, time: string) => new Date(`${date}T${time}+08:00`);
const symptoms = { pain: false, dizzy: false, chest: false };
const lunch = { date: friday, kind: "recovery", relaxId: "lunch", start: "12:30", end: "12:45" };
const evening = { date: friday, kind: "recovery", relaxId: "walk", start: "19:10", end: "19:30" };
const later = { ...evening, start: "19:30", end: "19:50" };
const mains: CalendarEntry[] = [monday, "2026-11-03", "2026-11-05", saturday]
  .map((date, i) => ({ date, kind: "formal", day: "ABCD"[i], start: "15:00", end: "17:00" }));
const candidates = [
  { key: "flexibility", start: "20:00", end: "20:20" },
  { key: "steady-walk", start: "17:00", end: "18:00" },
];

let server: TestServerHandle;
afterEach(() => server?.cleanup());

async function originalWeek() {
  const s = server = await createTestServer({ now: at(first, "10:00") });
  const headers = { "Content-Type": "application/json", "X-YangXia-Calendar": "1", "X-YangXia-Activities": "1" };
  const account = { username: "admin", password: "AdminPassword123" };
  let cookie = extractSessionCookie(await s.req("/api/setup/init", {
    method: "POST", headers, body: JSON.stringify({ ...account, setupCode: TEST_SETUP_CODE }),
  }));
  async function request(path: string, body?: object, status = 200, token?: string) {
    const res = await s.req(path, {
      method: body ? "POST" : "GET", headers, prepareAdultFixture: true, body: JSON.stringify(body),
      ...(token ? { token } : { cookie, csrf: true, origin: "http://localhost" }),
    });
    const data = await res.json();
    expect(res.status, `${path} ${data.code ?? ""} ${data.message ?? ""}`).toBe(status);
    return data;
  }
  const manifest = s.ctx.templates.current().manifest;
  const { id } = await request("/api/profiles", {
    profile: makeA18HomeProfile(manifest, "青禾", {
      startDate: first, screening: screeningAllNo(manifest, "a18", first),
      segments: [{ n: 1, type: "标准", week: 1, start: first, product: "18-39岁-居家版", training: true }],
    }),
    initialAssessment: { schema: ASSESS_FORMAT, date: first, kind: "入门", base: 0,
      tests: [{ id: "pushup-test", level: 2, value: 8 }], conclusion: {} },
  }, 201);
  const path = "/api/profiles/" + id;
  s.setNow(at("2026-11-01", "16:00"));
  cookie = extractSessionCookie(await s.req("/api/auth/login", {
    method: "POST", headers, origin: "http://localhost", body: JSON.stringify(account),
  }));
  await passTrainingWeek(s, cookie, id, first);
  await request(path + "/reviews", { startDate: first, week: 1, next: "advance", reviewMd: DECLARATION,
    reviewJson: { trainings: 4, symptoms: false, moves: [] } }, 201);

  s.setNow(at(monday, "09:00"));
  const schedule = (): Promise<ScheduleResponse> => request(path + "/schedule");
  const calendar = async () => (await schedule()).calendar!;
  const review = async () => (await request(path + "/reviews/form", { startDate: monday })).calendar;
  const edit = async (action: "save" | "publish", entries: object[], status = 200, displayed?: ScheduleResponse) => {
    const { date, templateHash, version } = displayed ?? await schedule();
    return request(path + "/calendar", {
      date, expectedVersion: version, templateHash, action, entries, confirmReplace: true, pilotRevision: 1,
    }, status);
  };
  const { token } = await request("/api/auth/login", { ...account, kind: "mobile_account" });
  expect(token).toBeTruthy();
  const today = () => request("/api/mobile/today?profileId=" + id, undefined, 200, token);
  const send = (body: object, status: number) =>
    request("/api/mobile/day-events", { profileId: id, ...body }, status, token);
  const act = async (assignmentId: string, action: "start" | "skip" | "handoff", status = 200) =>
    send({ activityAction: { assignmentId, action, date: friday, expectedVersion: (await request(path)).version } }, status);
  const activity = (item: string, key: string) =>
    ({ schema: DAY_FORMAT, id: key, date: friday, decision: "照常", symptoms, recoveryAssignmentId: item });

  async function finish(entry: CalendarEntry) {
    const { date, day } = entry;
    s.setNow(at(date, "15:00"));
    const { activeCourses, dayState } = await today();
    const batch = dayState.calendar.assignments.find((a: CalendarEntry) => a.date === date && a.day === day);
    const row = activeCourses.find((r: { batchId: string; variant: string }) => r.batchId === batch.batchId && !r.variant);
    expect(row).toMatchObject({ day, week: 2, parts: 1 });
    const start = "main-" + day;
    await send({ event: { schema: DAY_FORMAT, date, id: start, decision: "照常", symptoms,
      batchId: row.batchId, courseRecordId: row.id, half: row.half, variant: row.variant, part: 1, parts: 1 } }, 201);
    const course: Course = row.envelope.course;
    const counts = course.blocks.flatMap(b => b.items.map(i => b.kind === "circuit" ? b.rounds : i.sets ?? 1));
    s.setNow(at(date, "16:00"));
    const session = buildSession(course, {
      startedAt: at(date, "15:00"), endedAt: s.getNow(), feeling: "正好", symptoms, setsDone: counts,
    });
    await request("/api/mobile/sessions", { profileId: id, startEventId: start, idempotencyKey: start,
      completed: true, courseRecordId: row.id, courseSnapshotHash: row.snapshotHash, session }, 201, token);
  }

  await edit("publish", [...mains, lunch, evening]);
  for (const entry of mains.slice(0, 3)) await finish(entry);
  s.setNow(at(friday, "09:00"));
  const original = await calendar();
  expect(original).toMatchObject({ pilot: true, weekStart: monday, target: 4, completed: 3, recoveryCompleted: 0,
    published: [lunch, evening, mains[3]] });
  const [noon, night, last] = original.published;
  return { s, schedule, calendar, review, edit, today, act, activity, send, finish, noon, night, last };
}

// 各例从首周本人掌握、复盘放行、原三练完成独立复演，不复用上一例的活动记录或设备窗口。
describe("下肢灵活性、稳态步行仍未开放，保留周五原安排", { timeout: 90_000 }, () => {
  it("两个候选都不能伪装成主课或原活动，整批失败不撤周六，不改周五草稿、已发布时段和手机原件", async () => {
    const f = await originalWeek();
    await f.edit("save", [lunch, later]);
    const before = await f.schedule();
    const mobile = await f.today();
    expect(before.calendar!.drafts).toEqual([lunch, later]);
    expect(mobile.dayState.calendar.assignments).toEqual(before.calendar!.published);
    for (const { key, ...times } of candidates) {
      const slot = { date: friday, ...times };
      for (const action of ["save", "publish"] as const) {
        // 假主课单独送审，避免先被原散步的日型限制挡住，误以为已核训练单。
        const tryEntry = (entry: { kind: string; [k: string]: string }, status = 422) =>
          f.edit(action, [{ date: saturday, kind: "empty" },
            ...(entry.kind === "formal" ? [] : [lunch, evening]), { ...slot, ...entry }], status, before);
        expect((await tryEntry({ kind: "elective", electiveId: key }, 400)).code).toBe("INVALID_REQUEST");
        // 即使使用现行恢复选修的字段、时段与活动名，候选标识也不能替代 full-stretch。
        expect((await tryEntry({ kind: "recovery", relaxId: "stretch", start: "20:00", end: "20:20",
          elective: key }, 400)).code).toBe("INVALID_REQUEST");
        expect(await tryEntry({ kind: "formal", day: key })).toMatchObject({
          code: "CALENDAR_BLOCKED", message: expect.stringContaining("不属于本周训练单"),
        });
        expect((await tryEntry({ kind: "recovery", relaxId: key })).code).toBe("CALENDAR_BLOCKED");
      }
      const event = { ...f.activity(f.noon.id, "fake-" + key), electiveId: key };
      expect((await f.send({ event, offline: true }, 422)).code).toBe("DAY_EVENT_INVALID");
      const after = await f.schedule();
      expect(after.version).toBe(before.version);
      expect(after.calendar).toEqual(before.calendar);
      expect(after.activeCourses).toEqual(before.activeCourses);
      const phone = await f.today();
      expect(phone.dayState.calendar.assignments).toEqual(mobile.dayState.calendar.assignments);
      expect(phone.activeCourseRecordIds).toEqual(mobile.activeCourseRecordIds);
    }
  });

  it.each(["completed", "skipped"])("午间 %s 后原机限时调整，不能顺带新增候选，10 分钟整重新锁定", async status => {
    const f = await originalWeek();
    f.s.setNow(at(friday, "12:30"));
    if (status === "completed") {
      await f.act(f.noon.id, "start");
      expect((await f.calendar()).locked).toContain(friday);
      expect((await f.act(f.night.id, "handoff", 409)).code).toBe("DAY_BLOCKED");
      f.s.setNow(at(friday, "12:45"));
      await f.send({ event: f.activity(f.noon.id, "lunch-done") }, 201);
    } else await f.act(f.noon.id, "skip");
    expect((await f.calendar()).locked).toContain(friday);
    await f.act(f.night.id, "handoff");
    const checked = f.s.getNow().getTime();
    f.s.setNow(new Date(checked + 599_000));
    const before = await f.schedule();
    const day = before.calendar!;
    expect(day.locked).not.toContain(friday);
    expect(day.millisecondsUntilRefresh).toBe(1_000);
    expect(day.published[0]).toMatchObject({
      ...lunch, id: f.noon.id, ...(status === "completed" ? { completed: true } : { activityState: "skipped" }),
    });
    for (const { key, ...times } of candidates) {
      const denied = await f.edit("publish", [lunch, later, { ...times, date: friday, kind: "formal", day: key }], 422, before);
      expect(denied.code).toBe("CALENDAR_BLOCKED");
    }
    // 十分钟整，网页即便还拿着前一秒看到的版本，也不能直接发布。
    f.s.setNow(new Date(checked + 600_000));
    expect((await f.edit("publish", [lunch, later], 422, before)).code).toBe("CALENDAR_BLOCKED");
    expect(await f.calendar()).toMatchObject({ locked: expect.arrayContaining([friday]), published: day.published });
    // 再核对只改傍晚。午间的原件和周六的整批编号均保留。
    await f.act(f.night.id, "handoff");
    f.s.setNow(new Date(checked + 1_199_000));
    await f.edit("publish", [lunch, later]);
    const updated = await f.calendar();
    expect(updated.published[0]).toEqual(day.published[0]);
    expect(updated.published[1]).toMatchObject(later);
    expect(updated.published[1].id).not.toBe(f.night.id);
    expect(updated.published[2]).toEqual(f.last);
    expect(updated).toMatchObject({ completed: 3, recoveryCompleted: status === "completed" ? 1 : 0 });
  });

  it.each(["completed", "skipped"])("只留午间，%s 后没有剩余项就不能再交接追加", async status => {
    const f = await originalWeek();
    await f.edit("publish", [lunch]);
    f.s.setNow(at(friday, "12:45"));
    if (status === "completed") await f.send({ event: f.activity(f.noon.id, "lunch-only") }, 201);
    else await f.act(f.noon.id, "skip");
    // 已完成的编号不能再操作；跳过的编号仍在，但已无可交接项。
    expect((await f.act(f.noon.id, "handoff", 409)).code)
      .toBe(status === "completed" ? "CALENDAR_CHANGED" : "DAY_BLOCKED");
    await f.edit("publish", [lunch, evening], 422);
    const now = await f.calendar();
    expect(now.locked).toContain(friday);
    const result = status === "completed" ? { completed: true } : { activityState: "skipped" };
    expect(now.published).toMatchObject([{ ...lunch, id: f.noon.id, ...result }, f.last]);
  });

  it("周六补传归周五，旧编号同件去重、异文拒绝，午晚分列，周六主课完成才满四练", async () => {
    const f = await originalWeek();
    const noon = f.activity(f.noon.id, "lunch-done");
    const late = f.activity(f.night.id, "evening-done");
    f.s.setNow(at(friday, "12:45"));
    await f.send({ event: noon }, 201);
    expect(await f.review()).toMatchObject({ completed: 3, recoveryCompleted: 1 });
    // UTC 仍是周五，档案当地已经到了周六。
    f.s.setNow(at(saturday, "00:05"));
    expect((await f.act(f.night.id, "start", 409)).code).toBe("CALENDAR_CHANGED");
    const received = await f.send({ event: late, offline: true }, 201);
    expect(received.status).toBe("accepted");
    expect(await f.send({ event: late, offline: true }, 200)).toMatchObject({
      status: "duplicate", profileVersion: received.profileVersion,
    });
    expect((await f.send({ event: { ...noon, id: late.id }, offline: true }, 409)).code).toBe("DAY_EVENT_CHANGED");
    const activities = [lunch, evening].map(({ kind, ...entry }) => ({ ...entry, status: "completed" }));
    expect(await f.review()).toMatchObject({ activities, completed: 3, recoveryCompleted: 2 });
    expect((await f.today()).dayState.calendar.assignments).toEqual([f.last]);
    await f.finish(mains[3]);
    const full = await f.review();
    expect(full).toMatchObject({ activities, completed: 4, recoveryCompleted: 2 });
    // 更正候选课的结构另在 friday-outcome 验证。正式接口不接受借原散步编号改报选修。
    const amended = { ...late, electiveId: "flexibility" };
    expect((await f.send({ event: amended, offline: true }, 422)).code).toBe("DAY_EVENT_INVALID");
    expect((await f.send({ event: late, offline: true }, 200)).status).toBe("duplicate");
    expect(await f.review()).toEqual(full);
  });
});
