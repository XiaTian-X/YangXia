// 合成独立账号沿用本人建档、培训、周复盘和原活动回执。不调用真实档案。
import { afterEach, describe, expect, it } from "vitest";
import { ASSESS_FORMAT, DAY_FORMAT, DECLARATION, dateInZone } from "@yangxia/course-core";
import { intents } from "../src/db/calendar.ts";
import type { ScheduleResponse } from "../src/api/contracts.ts";
import { createTestServer, extractSessionCookie, makeA18HomeProfile, passTrainingWeek, screeningAllNo,
  TEST_SETUP_CODE, type TestServerHandle } from "./helpers.ts";

const first = "2026-10-26", monday = "2026-11-02", date = "2026-11-06";
const at = (d: string) => new Date(d + "T11:00:00+08:00");
const window = { date, start: "20:00", end: "20:20" };
const regular = { ...window, kind: "recovery", relaxId: "stretch" };
const elective = { ...regular, elective: "full-stretch" };
const walks = [
  { date, kind: "recovery", relaxId: "lunch", start: "12:30", end: "12:45" },
  { date, kind: "recovery", relaxId: "walk", start: "19:10", end: "19:30" },
];
const noSymptoms = { pain: false, dizzy: false, chest: false };
const completed = (id: string, assignment: string) => ({ schema: DAY_FORMAT, id, date, decision: "照常",
  symptoms: noSymptoms, recoveryAssignmentId: assignment });
const product = "18-39岁-居家版";
let server: TestServerHandle;
afterEach(() => server?.cleanup());

async function weekTwo() {
  const s = server = await createTestServer({ now: at(first) });
  const headers = { "Content-Type": "application/json", "X-YangXia-Calendar": "1", "X-YangXia-Activities": "1",
    "X-YangXia-Receipt": "1" };
  const account = { username: "admin", password: "AdminPassword123" };
  let cookie = extractSessionCookie(await s.req("/api/setup/init", {
    method: "POST", headers, body: JSON.stringify({ ...account, setupCode: TEST_SETUP_CODE }),
  }));
  const move = async (d: string, hour = 11) => {
    s.setNow(new Date(d + "T" + hour + ":00:00+08:00"));
    cookie = extractSessionCookie(await s.req("/api/auth/login", {
      method: "POST", headers, origin: "http://localhost", body: JSON.stringify(account),
    }));
  };
  async function request(path: string, body?: object, expected = 200, token?: string, legacy = false) {
    const res = await s.req(path, {
      method: body ? "POST" : "GET", headers: legacy ? headers : { ...headers, "X-YangXia-Recovery": "1" },
      prepareAdultFixture: true, body: JSON.stringify(body),
      ...(token ? { token } : { cookie, csrf: true, origin: "http://localhost" }),
    });
    const data = await res.json();
    expect(res.status, path + " " + (data.message ?? data.code ?? "")).toBe(expected);
    return data;
  }
  const manifest = s.ctx.templates.current().manifest;
  const { id } = await request("/api/profiles", {
    profile: makeA18HomeProfile(manifest, "青禾", {
      startDate: first, screening: screeningAllNo(manifest, "a18", first),
      segments: [{ n: 1, type: "标准", week: 1, start: first, product, training: true }],
    }),
    initialAssessment: { schema: ASSESS_FORMAT, date: first, kind: "入门", base: 0,
      tests: [{ id: "pushup-test", level: 2, value: 8 }] },
  }, 201);
  const path = "/api/profiles/" + id;
  const schedule = (legacy = false): Promise<ScheduleResponse> => request(path + "/schedule", undefined, 200, undefined, legacy);
  const edit = async (action: "save" | "publish" | "pause" | "resume", entries?: object[], expected = 200, legacy = false) => {
    const version = s.ctx.getDb().prepare("SELECT version FROM profiles WHERE id=?").get(id)!.version;
    const date = dateInZone(s.getNow(), "Asia/Shanghai");
    const { templateHash } = s.ctx.templates.current();
    return request(path + "/calendar", {
      date, expectedVersion: version, templateHash, action, entries, confirmReplace: true, pilotRevision: 1,
    }, expected, undefined, legacy);
  };
  expect((await schedule()).calendar?.fridayRecovery).toBeUndefined();
  await move("2026-11-01");
  await passTrainingWeek(s, cookie, id, first);
  await request(path + "/reviews", { startDate: first, week: 1, next: "advance", reviewMd: DECLARATION,
    reviewJson: { trainings: 4, symptoms: false, moves: [] } }, 201);
  await move(monday);
  const phone = async () => {
    const { token } = await request("/api/auth/login", { ...account, kind: "mobile_account" });
    expect(token).toBeTruthy();
    const today = (legacy = false, expected = 200) =>
      request("/api/mobile/today?profileId=" + id, undefined, expected, token, legacy);
    const send = (body: object, expected: number, legacy = false) =>
      request("/api/mobile/day-events", { profileId: id, ...body }, expected, token, legacy);
    const act = async (assignmentId: string, action: "start" | "skip", expected = 200, legacy = false) =>
      send({ activityAction: { assignmentId, action, date, expectedVersion: (await request(path)).version } }, expected, legacy);
    return { today, send, act };
  };
  const review = async () => (await request(path + "/reviews/form", { startDate: monday })).calendar;
  return { s, id, path, schedule, request, move, edit, phone, review };
}

describe("周五全身拉伸是本人选择的一次原恢复", { timeout: 90_000 }, () => {
  it("两次原散步不动，选修从草稿到发布和本人确认均按原号，只算一次恢复", async () => {
    const f = await weekTwo();
    expect((await f.schedule()).calendar?.fridayRecovery).toEqual(window);
    expect((await f.schedule(true)).calendar?.fridayRecovery).toBeUndefined();
    await f.edit("publish", walks);
    const initial = (await f.schedule()).calendar!;
    await f.edit("save", [...walks, elective]);
    const draft = (await f.schedule()).calendar!;
    expect(draft.published).toEqual(initial.published);
    expect(draft.drafts).toEqual([...walks, elective]);
    expect(draft.fridayRecovery).toEqual(window);
    await f.edit("publish", draft.drafts);
    const cal = (await f.schedule()).calendar!;
    expect(cal.published.slice(0, 2)).toEqual(initial.published);
    expect(cal).toMatchObject({ target: 4, completed: 0, recoveryCompleted: 0, electiveCount: 1, electiveCompleted: 0 });
    const item = cal.published[2];
    expect(item).toMatchObject(elective);
    expect(item.batchId).toBeUndefined();
    await f.move(date);
    const device = await f.phone();
    const before = (await device.today()).dayState.calendar;
    expect(before).toMatchObject({ fridayRecoveryOwnerOn: date, fridayRecoveryOn: date, weekStart: monday });
    expect(before.assignments).toEqual(cal.published);
    const event = completed("friday-done", item.id);
    await device.send({ event }, 409);
    const started = (await device.act(item.id, "start")).dayState.calendar;
    expect(started).toMatchObject({ fridayRecoveryOwnerOn: date, fridayRecoveryOn: date });
    expect(started.assignments[2]).toMatchObject({ id: item.id, activityState: "started", elective: "full-stretch" });
    const second = await f.phone();
    const elsewhere = (await second.today()).dayState.calendar;
    expect(elsewhere.fridayRecoveryOwnerOn).toBeUndefined();
    expect(elsewhere.fridayRecoveryOn).toBeUndefined();
    await second.send({ event }, 409);
    const finish = (await device.send({ event }, 201)).dayState.calendar;
    expect(finish.assignments[2]).toMatchObject({ id: item.id, completed: true, elective: "full-stretch" });
    expect(finish.fridayRecoveryOn).toBeUndefined();
    expect((await device.send({ event }, 200)).status).toBe("duplicate");
    expect(await f.review()).toMatchObject({ completed: 0, formal: 0, recovery: 3, recoveryCompleted: 1,
      electiveCount: 1, electiveCompleted: 1 });
    expect((await f.review()).activities[2]).toMatchObject({ elective: "full-stretch", status: "completed" });
    await f.move("2026-11-07", 19);
    const next = (await f.schedule()).calendar!;
    expect(next).toMatchObject({ electiveCount: 1, electiveCompleted: 1 });
    expect(next.fridayRecovery).toBeUndefined();
    expect(next.currentWeekActivities?.some(e => e.elective)).toBeFalsy();
  });

  it("不能偷换普通拉伸、主课、慢骑或留空，冲突整批回滚，不触碰原周其他时段", async () => {
    const f = await weekTwo();
    const saturday = { ...walks[0], date: "2026-11-07" };
    const published = () => intents(f.s.ctx.getDb(), f.id, "published", date, saturday.date);
    await f.edit("publish", [...walks, saturday]);
    const original = published();
    const rollback = { date: saturday.date, kind: "empty" };
    await f.edit("publish", [rollback, elective], 422);
    await f.edit("save", [walks[0], elective], 422);
    await f.edit("publish", [...walks, elective], 426, true);
    await f.edit("publish", [...walks, { ...elective, start: "20:01" }], 422);
    await f.edit("publish", [{ ...elective, date: "2026-11-04" }], 422);
    await f.edit("save", [walks[0]]);
    await f.edit("publish", [walks[0], elective], 422);
    expect(published()).toEqual(original);
    for (const other of [regular, { ...regular, relaxId: "ride" }, { date, kind: "empty" },
        { date, kind: "formal", day: "D", start: "14:00", end: "17:00" }]) {
      await f.edit("save", [other]);
      if (other === regular) expect((await f.schedule()).calendar?.fridayRecovery).toBeUndefined();
      await f.edit("publish", [...walks, elective], 422);
    }
    await f.edit("publish", [...walks, regular]);
    await f.edit("save", [...walks, elective], 422);
    const old = (await f.schedule()).calendar!;
    expect(old.published[2].elective).toBeUndefined();
    expect(old.published[3].id).toBe(original[2].id);
    expect(old.electiveCount).toBeUndefined();
  });

  it("旧端只限制选修操作。补传收件不解锁，未开练的离线记录不计完成", async () => {
    const f = await weekTwo();
    await f.edit("publish", [...walks, elective]);
    const mondayPhone = await f.phone();
    expect((await mondayPhone.today(true)).dayState.calendar.assignments).toHaveLength(2);
    await f.edit("publish", [...walks, regular], 422);
    await f.edit("publish", walks, 426, true);
    await f.move(date);
    const d = await f.phone();
    await d.today(true, 426);
    const item = (await f.schedule()).calendar!.published[2];
    await d.act(item.id, "start", 426, true);
    const event = completed("not-started", item.id);
    const ack = await d.send({ offline: true, event }, 201, true);
    expect(ack).toMatchObject({ receiptOnly: true, readiness: null, receiptRequestId: event.id });
    expect((await d.today()).dayState.calendar.assignments[2].completed).toBe(false);
    expect((await f.review()).electiveCompleted).toBe(0);
    await d.act(item.id, "skip");
    await d.act(item.id, "start", 409);
    expect((await f.review()).activities[2]).toMatchObject({ status: "skipped", elective: "full-stretch" });
  });

  it("选修开始后暂停又在原周恢复，不能换普通拉伸、慢骑或新编号重复开练。原散步照留", async () => {
    const f = await weekTwo();
    await f.edit("publish", [...walks, elective]);
    await f.move(date);
    const d = await f.phone();
    const item = (await d.today()).dayState.calendar.assignments[2];
    await d.act(item.id, "start");
    await f.edit("pause");
    await f.edit("resume");
    expect((await f.schedule()).calendar?.fridayRecovery).toBeUndefined();
    for (const other of [elective, regular, { ...regular, relaxId: "ride" }])
      await f.edit("publish", [...walks, other], 422);
    await f.edit("publish", walks);
    await d.send({ event: completed("late-original", item.id), offline: true }, 201);
    const report = await f.review();
    expect(report).toMatchObject({ recovery: 2, recoveryCompleted: 0, completed: 0 });
    expect(report.electiveCompleted).toBeUndefined();
  });

  for (const ended of [false, true]) it("换版后旧选修仍阻止重复登记，原有不适照收 · " + (ended ? "中途结束" : "已开始"), async () => {
    const f = await weekTwo();
    await f.edit("publish", [...walks, elective]);
    await f.move(date);
    const d = await f.phone();
    const item = (await f.schedule()).calendar!.published[2];
    await d.act(item.id, "start");
    if (ended) await d.act(item.id, "skip");
    // 模拟部署换版，原发布仍在，手机当前课表已经不再返回它。
    f.s.ctx.getDb().prepare("UPDATE calendar_entries SET template_hash=? WHERE id=?").run("a".repeat(64), item.id);
    expect((await d.today()).dayState.calendar.assignments.some((e: {id:string}) => e.id === item.id)).toBe(false);
    const rest = { schema: DAY_FORMAT, id: "late-adjust", date, decision: "按非训练日过",
      symptoms: noSymptoms, allowedRelax: ["stretch", "ride"] };
    await d.send({ event: rest }, 201);
    for (const kind of ["stretch", "ride"])
      await d.send({ event: { ...rest, id: "stale-" + kind, relax: [kind], relaxIds: [kind] } }, 409);
    await d.send({ event: { schema: DAY_FORMAT, id: "late-stop", date,
      decision: "今天不练", symptoms: { ...noSymptoms, pain: true } } }, 201);
  });

  it("开始后出现档案冲突时不下发实际无法办理的结束授权", async () => {
    const f = await weekTwo();
    await f.edit("publish", [elective]);
    await f.move(date);
    const d = await f.phone();
    const item = (await d.today()).dayState.calendar.assignments[0];
    await d.act(item.id, "start");
    f.s.ctx.getDb().prepare("UPDATE profiles SET has_conflict=1 WHERE id=?").run(f.id);
    const blocked = (await d.today()).dayState.calendar;
    expect(blocked.fridayRecoveryOn).toBeUndefined();
    expect(blocked.fridayRecoveryOwnerOn).toBeUndefined();
    await d.act(item.id, "skip", 409);
  });

  it("不适先收件、撤销资格，保留原机结束入口，禁止把受限活动计作完成", async () => {
    const f = await weekTwo();
    await f.edit("publish", [...walks, elective]);
    await f.move(date);
    const d = await f.phone();
    const item = (await f.schedule()).calendar!.published[2];
    await d.act(item.id, "start");
    const rest = { schema: DAY_FORMAT, id: "adjust-today", date, decision: "按非训练日过",
      symptoms: noSymptoms, allowedRelax: ["stretch", "ride"] };
    const limited = (await d.send({ event: rest }, 201)).dayState.calendar;
    expect(limited.fridayRecoveryOn).toBeUndefined();
    expect(limited.fridayRecoveryOwnerOn).toEqual(date);
    for (const kind of ["stretch", "ride"]) {
      await d.send({ event: { ...rest, id: "extra-" + kind, relax: [kind], relaxIds: [kind] } }, 409);
    }
    const event = { schema: DAY_FORMAT, id: "stop-today", date, decision: "今天不练", symptoms: { ...noSymptoms, pain: true } };
    const stop = (await d.send({ event }, 201)).dayState.calendar;
    expect(stop.fridayRecoveryOwnerOn).toEqual(date);
    expect(stop.fridayRecoveryOn).toBeUndefined();
    await d.act(item.id, "start", 409);
    await d.send({ event: completed("stopped", item.id) }, 409);
    await d.act(item.id, "skip");
    expect((await f.review()).electiveCompleted).toBe(0);
  });
});
