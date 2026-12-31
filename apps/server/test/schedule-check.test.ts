import { afterEach, describe, expect, it } from "vitest";
import { ASSESS_FORMAT, DAY_FORMAT, DECLARATION, addDays, buildSession, type Course } from "@yangxia/course-core";
import { loadProfileState } from "../src/db/bundle.ts";
import type { ScheduleCheckResponse } from "../src/api/contracts.ts";
import { createSession } from "../src/auth/middleware.ts";
import {
  createTestServer, extractSessionCookie, makeA06Profile, makeA13Profile, makeA18HomeProfile,
  passTrainingWeek, TEST_SETUP_CODE, type TestServerHandle,
} from "./helpers.ts";

const start = "2026-11-02";
const login = { username: "admin", password: "AdminPassword123" };
let server: TestServerHandle;
afterEach(() => server?.cleanup());

async function setup(age: "a06" | "a13" | "a18" | "empty" = "a18", startDate = start) {
  const s = server = await createTestServer({ now: new Date(startDate + "T03:00Z") });
  const db = s.ctx.getDb();
  const manifest = s.ctx.templates.current().manifest;
  const headers = { "Content-Type": "application/json" };
  let cookie = extractSessionCookie(await s.req("/api/setup/init", {
    method: "POST", headers, body: JSON.stringify({ ...login, setupCode: TEST_SETUP_CODE }),
  }));
  const move = async (date: string) => {
    s.setNow(new Date(date + "T03:00Z"));
    cookie = extractSessionCookie(await s.req("/api/auth/login", {
      method: "POST", headers, origin: "http://localhost", body: JSON.stringify(login),
    }));
  };
  const request = async (path: string, body?: unknown, status = 200) => {
    const r = await s.req(path, { method: body ? "POST" : "GET", headers, cookie, csrf: true, origin: "http://localhost",
      prepareAdultFixture: true, body: JSON.stringify(body) });
    const json = await r.json();
    expect(r.status, path + " " + JSON.stringify(json).slice(0, 450)).toBe(status);
    return json;
  };
  const profile = age === "a13" ? makeA13Profile(manifest) : age === "a06" ? makeA06Profile(manifest) : makeA18HomeProfile(manifest);
  profile.startDate = profile.segments[0].start = profile.screening.date = startDate;
  const initialAssessment = age === "a18" ? { schema: ASSESS_FORMAT, kind: "入门", date: startDate, base: 0,
    tests: [{ id: "pushup-test", level: 2, value: 8 }] } : undefined;
  const { id } = await request("/api/profiles", { isManaged: age === "a06" || age === "a13", profile, initialAssessment }, 201);
  const path = "/api/profiles/" + id;
  const schedule = () => request(path + "/schedule");
  const check = (extra: object = {}, status = 200): Promise<ScheduleCheckResponse> => request(path + "/schedule/check", {
    expectedVersion: db.prepare("SELECT version FROM profiles WHERE id=?").get(id)?.version, day: "A", ...extra,
  }, status);
  const set = (change: (p: Record<string, any>) => void) => {
    const p = JSON.parse(String(db.prepare("SELECT profile_json FROM profiles WHERE id=?").get(id)?.profile_json));
    change(p);
    db.prepare("UPDATE profiles SET profile_json=? WHERE id=?").run(JSON.stringify(p), id);
  };
  return { s, db, id, path, check, schedule, set, move, request, cookie: () => cookie };
}

describe("手机今日详情只向独立成年本人提示原周", () => {
  async function mobile(age: "a18" | "empty" = "a18", startDate = start) {
    const f = await setup(age, startDate);
    const userId = String(f.db.prepare("SELECT owner_user_id FROM profiles WHERE id=?").get(f.id)!.owner_user_id);
    const headers = { "Content-Type": "application/json", "X-YangXia-Calendar": "1", "X-YangXia-Activities": "1" };
    const session = (owner = userId, bound = false) => createSession(f.db, {
      userId: owner, kind: bound ? "mobile_bound" : "mobile_account", boundProfileId: bound ? f.id : null, now: f.s.getNow(),
    });
    const path = "/api/mobile/today?profileId=" + f.id;
    const today = async (token = session().token, status = 200) => {
      const response = await f.s.req(path, { token, headers });
      expect(response.status).toBe(status);
      return response.json();
    };
    const save = (offset: number, week: number, next?: "repeat" | "advance" | "end") =>
      f.request(f.path + "/reviews", {
        startDate: addDays(startDate, offset), week, next, reviewMd: DECLARATION,
        reviewJson: { trainings: 4, symptoms: false, habits: { 散步: 5, 冥想: 5 }, moves: [] },
      }, 201);
    return { ...f, session, userId, today, headers, save };
  }

  it("独立听稿不要求完成培训，但扫码、代管管理员和成员没有本人资格", async () => {
    const f = await mobile();
    const own = await f.today();
    expect(own.dayState.calendar.listeningOn).toBe(start);
    expect(own.dayState.calendar.stretchReadingOn).toBeUndefined();
    expect((await f.today(f.session(f.userId,true).token)).dayState.calendar.listeningOn).toBeUndefined();
    f.db.exec("INSERT INTO users(id, username, role, password_hash,created_at) VALUES('listener','listener','member','x','2026')");
    f.db.prepare("UPDATE profiles SET is_managed=1, member_user_id='listener' WHERE id=?").run(f.id);
    const managed = await f.today();
    expect(managed.dayState.calendar.canManage).toBe(true);
    expect(managed.dayState.calendar.listeningOn).toBeUndefined();
    expect((await f.today(f.session("listener").token)).dayState.calendar.listeningOn).toBeUndefined();
  });

  it("静音辨认仅给本人已掌握的居家起始第二周非主课日，不扩大到扫码端或开练", async () => {
    const f=await mobile();
    expect((await f.today()).dayState.calendar.stretchReadingOn).toBeUndefined();
    await f.move("2026-11-08");
    await passTrainingWeek(f.s,f.cookie(),f.id,start);
    await f.save(0,1,"advance");
    await f.move("2026-11-11");
    const schedule=await f.schedule();
    const update=async(entries:object[])=>{
      const current=await f.schedule();
      return f.request(f.path+"/calendar",{date:current.date,expectedVersion:current.version,templateHash:current.templateHash,
        action:"publish",entries,pilotRevision:1,confirmReplace:true});
    };
    const lunch={date:schedule.date,kind:"recovery",relaxId:"lunch",start:"12:40",end:"12:55"};
    await update([lunch]);
    const r=await f.today();
    expect(r.dayState.calendar.stretchReadingOn).toBe("2026-11-11");
    expect(r.dayState.calendar.assignments.map((a:any)=>a.relaxId)).toEqual(["lunch"]);
    expect(r.dayState.starts).toHaveLength(0);
    expect((await f.today(f.session(f.userId,true).token)).dayState.calendar.stretchReadingOn).toBeUndefined();
    await update([lunch,{date:schedule.date,kind:"formal",day:"A",start:"17:00",end:"20:00"}]);
    expect((await f.today()).dayState.calendar.stretchReadingOn).toBeUndefined();
  });

  it("按当地第七天显示，不受已有课程影响。未做和已做评估都只提示核对原周，单存复盘才提示决定下一周", async () => {
    const f = await mobile();
    await f.request(f.path + "/courses/publish", { week: 1, day: "A" }, 201);
    f.s.setNow(new Date("2026-11-07T15:59:59Z"));
    expect(await f.today()).not.toHaveProperty("reviewGuide");
    f.s.setNow(new Date("2026-11-07T16:00:00Z"));
    const expected = { start, date: "2026-11-08", week: 1, attempt: 1, kind: "review" };
    const due = await f.today();
    expect(due.reviewGuide).toEqual(expected);
    expect(due.activeCourses.length).toBeGreaterThan(0);
    expect((await f.check()).items.map(i => i.code)).toContain("MASTERY");
    await passTrainingWeek(f.s, f.cookie(), f.id, start);
    expect((await f.today()).reviewGuide).toEqual(expected);
    await f.save(0, 1);
    await f.move("2026-11-09");
    expect((await f.today()).reviewGuide).toEqual({ ...expected, date: "2026-11-09", kind: "decide" });
    expect((await f.check()).items).toContainEqual(expect.objectContaining({ code: "REVIEW_SAVED", start }));
  });

  it("按原周实际起日和培训遍次定位，推进后清掉旧提示，保留培训提示的第 2 周不再带遍次", async () => {
    const f = await mobile();
    for (let attempt = 1; attempt <= 3; attempt++) {
      const offset = (attempt - 1) * 7;
      const date = addDays(start, offset + 6);
      await f.move(date);
      expect((await f.today()).reviewGuide).toEqual({ start: addDays(start, offset), week: 1, attempt, date, kind: "review" });
      await f.save(offset, 1, attempt < 3 ? "repeat" : "advance");
      expect(await f.today()).not.toHaveProperty("reviewGuide");
    }
    await f.move(addDays(start, 27));
    expect((await f.today()).reviewGuide).toEqual({
      start: addDays(start, 21), week: 2, date: addDays(start, 27), kind: "review",
    });
  });

  it.each(["repeat", "advance"] as const)("第七天选 %s 后，扫码手机也按最后一遍的起日取无日期课", async next => {
    const f = await mobile();
    await f.move("2026-11-08");
    if (next === "advance") await passTrainingWeek(f.s, f.cookie(), f.id, start);
    await f.save(0, 1, next);
    const week = next === "advance" ? 2 : 1;
    const first = await f.request(f.path + "/courses/publish", { week, day: "A" }, 201);
    const { token } = f.session(f.userId, true);
    const before = await f.today(token);
    expect(before.activeCourses).toEqual([]);
    expect(before.dayState.calendar).toMatchObject({ canManage: false, weekStart: "2026-11-09", weekEnd: "2026-11-15" });
    for (const key of ["awaitingStart", "todayHint", "nextStart", "through"])
      expect(before.dayState.calendar).not.toHaveProperty(key);
    expect((await f.today()).dayState.calendar).toMatchObject({ awaitingStart: true, nextStart: "2026-11-09" });
    f.s.setNow(new Date("2026-11-08T16:00:00Z"));
    expect((await f.today(token)).activeCourseRecordIds).toContain(first.id);
  });

  it("按日预发仍允许查看未来课，到当天才能热身、开练", async () => {
    const f = await mobile();
    await f.move("2026-11-08");
    await f.save(0, 1, "repeat");
    const { date, version, templateHash } = await f.schedule();
    const start = "2026-11-09";
    await f.request(f.path + "/calendar", { action: "publish", date, expectedVersion: version, templateHash,
      entries: [{ date: start, kind: "formal", day: "A", start: "13:00", end: "17:00" }] });
    const { token } = f.session();
    const pre = await f.today(token);
    expect(pre.dayState.calendar.assignments).toMatchObject([{ date: start, kind: "formal" }]);
    expect(pre.dayState.calendar).not.toHaveProperty("awaitingStart");
    const [row] = pre.activeCourses;
    const request = (day: string, warmup: boolean) => f.s.req("/api/mobile/day-events", {
      token, headers: f.headers, method: "POST", body: JSON.stringify({ profileId: f.id, event: {
        schema: DAY_FORMAT, date: day, decision: "照常", symptoms: { pain: false, dizzy: false, chest: false },
        ...(warmup ? { id: "warmup", guide: "warmup", guideCourseRecordId: row.id } :
          { id: "begin", courseRecordId: row.id, batchId: row.batchId, half: row.half, variant: row.variant, part: row.part, parts: row.parts }),
      } }),
    });
    for (const warmup of [true, false]) expect((await request(date, warmup)).status).toBe(409);
    expect((await f.today(token)).dayState.starts).toEqual([]);
    f.s.setNow(new Date("2026-11-08T16:00:00Z"));
    for (const warmup of [true, false]) expect((await request(start, warmup)).status).toBe(201);
  });

  it("未换周的有效无日期课过七天仍可用，不以训练周末自动撤课", async () => {
    const f = await mobile();
    const first = await f.request(f.path + "/courses/publish", { week: 1, day: "A" }, 201);
    await f.move("2026-11-09");
    const response = await f.today();
    expect(response.dayState.calendar.weekEnd).toBe("2026-11-08");
    expect(response.activeCourseRecordIds).toContain(first.id);
  });

  it("已推周时原周的真实开练仍可补传和同号重试，不成为今天的开练", async () => {
    const f = await mobile();
    const old = await f.request(f.path + "/courses/publish", { week: 1, day: "A" }, 201);
    await f.move("2026-11-08");
    await passTrainingWeek(f.s, f.cookie(), f.id, start);
    await f.save(0, 1, "advance");
    await f.request(f.path + "/courses/publish", { week: 2, day: "A" }, 201);
    const { token } = f.session();
    const body = JSON.stringify({ profileId: f.id, offline: true, event: {
      schema: DAY_FORMAT, date: start, id: "original", decision: "照常",
      symptoms: { pain: false, dizzy: false, chest: false }, courseRecordId: old.id,
      batchId: old.batchId, variant: "", half: false, part: 1, parts: old.parts.length,
    } });
    for (const status of ["accepted", "duplicate"]) {
      const reply = await f.s.req("/api/mobile/day-events", { method: "POST", headers: f.headers, token, body });
      expect(await reply.json()).toMatchObject({
        status, activeCourseRecordIds: [], dayState: { date: "2026-11-08", starts: [] },
      });
    }
    expect(f.db.prepare("SELECT local_day FROM day_events WHERE profile_id=? AND id='original'").all(f.id))
      .toEqual([{ local_day: start }]);
    expect((await f.request(f.path + "/day-overview")).conflicts[0]).not.toHaveProperty("availableFrom");
  });

  it("重练同一周时，旧批次原日的真实开练保留，不能按新一遍误判为提前开练", async () => {
    const f = await mobile();
    await f.move("2026-11-08");
    await f.save(0, 1);
    f.s.setNow(new Date("2026-11-08T04:00:00Z"));
    const old = await f.request(f.path + "/courses/publish", { week: 1, day: "A" }, 201);
    // 还原保留原随机编号的旧批次，发课晚于单存但早于真正决定重练。
    f.db.prepare("UPDATE courses SET batch_id='prior' WHERE profile_id=? AND batch_id=?").run(f.id, old.batchId);
    f.s.setNow(new Date("2026-11-08T05:00:00Z"));
    await f.request(f.path + "/reviews", { expectedVersion: (await f.schedule()).version, startDate: start,
      week: 1, next: "repeat", reviewMd: DECLARATION,
      reviewJson: { trainings: 4, symptoms: false, habits: { 散步: 5, 冥想: 5 }, moves: [] } }, 201);
    const upload = (id: string) => f.request("/api/mobile/day-events", { profileId: f.id, offline: true, event: {
      schema: DAY_FORMAT, date: "2026-11-08", id, decision: "照常", symptoms: { pain: false, dizzy: false, chest: false },
      courseRecordId: old.id, batchId: "prior", variant: "", half: false, part: 1, parts: old.parts.length,
    } }, 201);
    expect((await upload("original")).dayState.conflict).toBe(false);
    // 另一个开练编号按原规则要求核对，不得将原回执变成新一遍的提前练习。
    expect((await upload("another")).dayState.conflict).toBe(true);
    expect((await f.request(f.path + "/day-overview")).conflicts[0]).not.toHaveProperty("availableFrom");
  });

  it("旧总结缺行号，所有同号批次均未生效时按最早可证的起日说明，不可勾回", async () => {
    const f = await mobile();
    await f.move("2026-11-08");
    await passTrainingWeek(f.s, f.cookie(), f.id, start);
    await f.save(0,1,"advance");
    const publish = () => f.request(f.path + "/courses/publish", {week:2,day:"A"}, 201);
    const first = await publish();
    await f.move("2026-11-15");
    await f.request(f.path + "/reviews", {
      startDate:"2026-11-09", week:2, next:"repeat", reviewMd:DECLARATION,
      reviewJson:{trainings:0,symptoms:false,steadyCheck:false,habits:{散步:4,冥想:4},moves:[]},
    },201);
    const second = await publish();
    const course: Course = first.envelope.course;
    expect(second.envelope.course.id).toBe(course.id);
    const session = buildSession(course, {
      startedAt:new Date("2026-11-08T04:00Z"),endedAt:new Date("2026-11-08T04:30Z"),feeling:"正好",
      symptoms:{pain:false,dizzy:false,chest:false},
      setsDone:Object.fromEntries(course.blocks.flatMap(b=>b.items.map(i=>b.kind==="circuit"?b.rounds:i.sets??1))
        .map((sets,index)=>[index,sets])),
    });
    const reply=await f.request("/api/mobile/sessions",{profileId:f.id,idempotencyKey:"early-old",session},201);
    expect(reply.staleCourse).toBe(true);
    expect((await f.request(f.path+"/day-overview")).conflicts[0].options[0].availableFrom).toBe("2026-11-09");
    expect(loadProfileState(f.db, f.id).bundle.sessions).toHaveLength(0);
  });

  it("原周真实旧总结迟传时课号与重练新批次相同，证据不足先核对，不永久禁选", async () => {
    const f = await mobile();
    const publish = () => f.request(f.path + "/courses/publish", { week: 1, day: "A" }, 201);
    const previous = await publish();
    const course: Course = previous.envelope.course;
    await f.move("2026-11-08");
    await f.save(0, 1, "repeat");
    const current = await publish();
    expect(current.envelope.course.id).toBe(course.id);
    expect(current.batchId).not.toBe(previous.batchId);
    const session = buildSession(course, {
      startedAt: new Date(start + "T05:00Z"), endedAt: new Date(start + "T05:40Z"), feeling: "正好",
      symptoms: { pain: false, dizzy: false, chest: false },
      setsDone: Object.fromEntries(course.blocks.flatMap(b => b.items.map(i => b.kind === "circuit" ? b.rounds : i.sets ?? 1))
        .map((sets, index) => [index, sets])),
    });
    const receipt = await f.request("/api/mobile/sessions", { profileId: f.id, idempotencyKey: "old", session }, 201);
    expect(receipt.staleCourse).toBe(true);
    expect(f.db.prepare("SELECT course_record_id FROM workout_sessions WHERE profile_id=?").get(f.id))
      .toMatchObject({ course_record_id: null });
    const { conflicts, version } = await f.request(f.path + "/day-overview");
    expect(conflicts).toMatchObject([{ date: start, options: [{ id: expect.stringMatching(/^legacy:/) }] }]);
    const choice = conflicts[0].options[0];
    expect(choice).not.toHaveProperty("availableFrom");
    expect(receipt.dayState.conflictIds).toEqual([choice.id]);
    await f.request(f.path + "/day-conflicts/resolve", { key: conflicts[0].key, expectedVersion: version, keep: [choice.id] });
    const state = loadProfileState(f.db, f.id).bundle;
    expect(state.dayConflict).toBe(false);
    expect(state.sessions).toHaveLength(1);
    expect((await f.today()).dayState.proofIds).toContain(choice.id);
  }, 30_000);

  it.each([true, false])("原周更正并继续推进后，重练前一天的提前开练仍待核（批次带起日 %s）", async stamped => {
    const f = await mobile();
    const date = "2026-11-08", next = "2026-11-09";
    await f.move(date);
    await f.save(0, 1, "repeat");
    const row = await f.request(f.path + "/courses/publish", { week: 1, day: "A" }, 201);
    expect(row.batchId).toMatch(/^w2026-11-09_/);
    if (!stamped) f.db.prepare("UPDATE courses SET batch_id='prior' WHERE profile_id=? AND batch_id=?").run(f.id, row.batchId);
    await f.move("2026-11-10");
    const body = { expectedVersion: (await f.schedule()).version, startDate: start, week: 1, reviewMd: DECLARATION + "\n补记",
      reviewJson: { trainings: 4, symptoms: false, habits: { 散步: 5, 冥想: 5 }, moves: [] } };
    const { preview } = await f.request(f.path + "/reviews", { ...body, preview: true });
    await f.request(f.path + "/reviews", { ...body, confirmation: preview.confirmation }, 201);
    await f.move("2026-11-15");
    await passTrainingWeek(f.s, f.cookie(), f.id, next);
    await f.save(7, 1, "advance");
    const event = { schema: DAY_FORMAT, date, id: "early", decision: "照常",
      symptoms: { pain: false, dizzy: false, chest: false }, courseRecordId: row.id,
      batchId: stamped ? row.batchId : "prior", variant: "", half: false, part: 1, parts: row.parts.length };
    const ack = await f.request("/api/mobile/day-events", { profileId: f.id, event, offline: true }, 201);
    expect(ack.dayState.conflictIds).toEqual(["early"]);
    expect((await f.request(f.path + "/day-overview")).conflicts).toMatchObject([{ date, availableFrom: next }]);
  }, 30_000);

  it.each(["advance", "repeat", "legacy", "different-day"] as const)("同段提前开练的全量总结只留档 %s", async mode => {
    const f = await mobile();
    const day = "2026-11-08", next = "2026-11-09";
    await f.move(day);
    if (mode !== "repeat") await passTrainingWeek(f.s, f.cookie(), f.id, start);
    await f.save(0, 1, mode === "repeat" ? "repeat" : "advance");
    const row = await f.request(f.path + "/courses/publish", { week: mode === "repeat" ? 1 : 2, day: "A" }, 201);
    const course: Course = row.envelope.course;
    const symptoms = { pain: false, dizzy: false, chest: false };
    const date = mode === "different-day" ? next : day;
    if (date === next) await f.move(date);
    if (mode !== "legacy") {
      const event = { schema: DAY_FORMAT, id: "early", date, symptoms, decision: "照常",
        courseRecordId: row.id, batchId: row.batchId, variant: "", half: false, part: 1, parts: row.parts.length };
      const ack = await f.request("/api/mobile/day-events", { profileId: f.id, event, offline: true }, 201);
      expect(ack.dayState.conflict).toBe(date < next);
    }
    const setsDone = Object.fromEntries(course.blocks.flatMap(b => b.items.map(i => b.kind === "circuit" ? b.rounds : i.sets ?? 1))
      .map((sets, index) => [index, sets]));
    const session = buildSession(course, { setsDone, feeling: "正好", symptoms,
      startedAt: new Date(day + "T01:00Z"), endedAt: new Date(day + "T01:40Z") });
    const saved = await f.request("/api/mobile/sessions", {
      profileId: f.id, idempotencyKey: "early", completed: true, session, courseRecordId: row.id,
      courseSnapshotHash: row.snapshotHash, startEventId: mode === "legacy" ? undefined : "early",
    }, 201);
    expect(saved).toMatchObject({ staleCourse: true, dayState: { conflict: true, completedStartIds: [] } });
    const { conflicts, version } = await f.request(f.path + "/day-overview");
    expect(conflicts).toMatchObject([{ date, options: [{ availableFrom: next }] }]);
    const attention = (await f.check()).items.find(i => i.code === "DAY_CONFLICT");
    expect(attention?.message).toContain("有练习记录待核对");
    expect(attention?.message).not.toContain("多份开练");
    const id = conflicts[0].options[0].id;
    if (mode === "legacy") expect(id).toMatch(/^legacy:/);
    expect(saved.dayState.conflictIds).toEqual([id]);
    expect((await f.today()).dayState.conflictIds).toEqual([id]);
    const confirm = (keep: string[], status: number) => f.request(f.path + "/day-conflicts/resolve",
      { key: conflicts[0].key, expectedVersion: version, keep }, status);
    await confirm([id], 422);
    await confirm([], 200);
    expect((await f.today()).dayState).toMatchObject({ conflict: false, conflictIds: [], proofIds: [id] });
    expect(loadProfileState(f.db, f.id).bundle.sessions).toHaveLength(0);
    expect(f.db.prepare("SELECT completed, stale_course FROM workout_sessions WHERE profile_id=?").all(f.id))
      .toEqual([{ completed: 0, stale_course: 1 }]);
  }, 30_000);

  it("周三开始、跨年不按自然周翻页，第七天两次散步各自保留", async () => {
    const first = "2026-12-30";
    const f = await mobile("a18", first);
    await f.move("2027-01-04");
    expect(await f.today()).not.toHaveProperty("reviewGuide");
    await f.move("2027-01-05");
    const { date, version, templateHash } = await f.schedule();
    await f.request(f.path + "/calendar", { action: "publish", date, expectedVersion: version, templateHash,
      entries: [
        { date, kind: "recovery", relaxId: "lunch", start: "12:30", end: "12:45" },
        { date, kind: "recovery", relaxId: "walk", start: "20:00", end: "20:20" },
      ],
    });
    const response = await f.today();
    expect(response.dayState.calendar.assignments.map((a: { relaxId: string }) => a.relaxId)).toEqual(["lunch", "walk"]);
    expect(response.reviewGuide).toEqual({ start: first, date, week: 1, attempt: 1, kind: "review" });
  });

  it("末周保存后先核对段末条件，不提示直接决定下一周", async () => {
    const f = await mobile();
    for (let week = 1; week <= 4; week++) {
      const offset = 7 * (week - 1);
      await f.move(addDays(start, offset + 6));
      if (week === 1) await passTrainingWeek(f.s, f.cookie(), f.id, start);
      if (week === 4) expect((await f.today()).reviewGuide?.kind).toBe("review");
      await f.save(offset, week, week === 4 ? "end" : "advance");
    }
    expect((await f.today()).reviewGuide).toEqual({ start: addDays(start, 21), date: addDays(start, 27), week: 4, kind: "check" });
  });

  it("仅中断指向接续，历史复盘缺失或档案冲突只指向核对，暂停时不催办", async () => {
    const f = await mobile();
    await f.move("2026-12-16");
    expect((await f.today()).reviewGuide?.kind).toBe("return");
    expect(await f.today(f.session(f.userId,true).token)).not.toHaveProperty("reviewGuide");
    await f.move("2026-11-15");
    f.db.prepare("UPDATE profiles SET has_conflict=1 WHERE id=?").run(f.id);
    expect((await f.today()).reviewGuide?.kind).toBe("check");
    f.db.prepare("UPDATE profiles SET has_conflict=0 WHERE id=?").run(f.id);
    f.set(p => { p.segments.push({ ...p.segments[0], start: "2026-11-09", training: undefined }); });
    expect((await f.check()).items).toContainEqual(expect.objectContaining({ code: "REVIEW_MISSING", start }));
    expect((await f.today()).reviewGuide?.kind).toBe("check");
    f.set(p => { p.segments.pop(); });
    const { date, version, templateHash } = await f.schedule();
    await f.request(f.path + "/calendar", { action: "pause", date, expectedVersion: version, templateHash, confirmReplace: true });
    const paused = await f.today();
    expect(paused.dayState.calendar.paused).toBe(true);
    expect(paused).not.toHaveProperty("reviewGuide");
  });

  it("只读、代管、扫码、受限及网页会话看不到办理提示，撤权后不能继续读取", async () => {
    const f = await mobile();
    await f.move("2026-11-08");
    const account = f.session();
    expect((await f.today(account.token)).reviewGuide?.kind).toBe("review");
    expect(await f.request("/api/mobile/today?profileId=" + f.id)).not.toHaveProperty("reviewGuide");
    expect(await f.today(f.session(f.userId, true).token)).not.toHaveProperty("reviewGuide");
    f.db.prepare("UPDATE auth_sessions SET revoked_at='2026-11-08' WHERE id=?").run(account.sessionId);
    expect(await f.today(account.token, 401)).not.toHaveProperty("reviewGuide");
    f.db.prepare("UPDATE users SET role='member' WHERE id=?").run(f.userId);
    f.db.prepare("INSERT INTO teen_accounts(user_id) VALUES(?)").run(f.userId);
    expect(await f.today()).not.toHaveProperty("reviewGuide");
    f.db.prepare("DELETE FROM teen_accounts WHERE user_id=?").run(f.userId);
    f.db.exec("INSERT INTO users(id, username, role, password_hash,created_at) VALUES('reader','reader','member','x','2026')");
    f.db.prepare("UPDATE profiles SET is_managed=1, member_user_id='reader' WHERE id=?").run(f.id);
    expect(await f.today()).not.toHaveProperty("reviewGuide");
    expect(await f.today(f.session("reader").token)).not.toHaveProperty("reviewGuide");
  });

  it("跨段迟传只向能管理这份档案的手机指出报告原日与原周，不能推断已撤回", async () => {
    const f = await mobile();
    for (let week = 1; week <= 4; week++) {
      const offset = 7 * (week - 1);
      await f.move(addDays(start, offset + 6));
      if (week === 1) await passTrainingWeek(f.s, f.cookie(), f.id, start);
      await f.save(offset, week, week === 4 ? "end" : "advance");
    }
    await f.move("2026-11-30");
    await f.request(f.path + "/assessments", { record: {
      schema: ASSESS_FORMAT, kind: "段末", date: "2026-11-30", segment: 1,
      tests: [{ id: "pushup-test", level: 2, value: 8 }, { id: "bike-test", mode: "稳态分钟", value: 20 }],
    } }, 201);
    const next = await f.request(f.path + "/next-segment");
    await f.request(f.path + "/next-segment", {
      optionId: "enter-stable", start: "2026-12-01", expectedVersion: next.version,
    }, 201);
    expect((await f.today()).profile.conflict).toBeNull();
    await f.request("/api/mobile/day-events", { profileId: f.id, offline: true, event: {
      schema: DAY_FORMAT, date: "2026-11-29", id: "original-pain", decision: "今天不练",
      symptoms: { pain: true, dizzy: false, chest: false },
    } }, 201);
    const received = await f.today();
    expect(received).not.toHaveProperty("reviewGuide");
    expect(received.profile.conflict.message).toMatch(/2026-11-29 的不适记录已收到.*第 1 段第 4 周.*2026-11-23 起.*底栏「排课」.*去核对周复盘.*其他待办与提醒.*刷新/);
    expect(received.profile.conflict.message).not.toMatch(/已撤回|可以撤回|更正已保存|复盘已保存/);
    expect((await f.today(f.session(f.userId, true).token)).profile.conflict).toBeNull();
    await f.move("2026-12-01");
    expect((await f.today()).profile.conflict.message).toContain("第 2 段已到开始日期，不能撤回");
    // 冲突仍在，但不能从一个失去原始凭据的记录推断曾收到不适。
    f.db.prepare("UPDATE profiles SET conflict_json=json_set(conflict_json,'$.dayEventId','missing') WHERE id=?").run(f.id);
    expect((await f.today()).profile.conflict?.message ?? "").not.toContain("不适记录已收到");
  });

  it("入门待补时沿用原入口", async () => {
    const f = await mobile("empty");
    await f.move("2026-11-08");
    const response = await f.today();
    expect(response.entryAction).toBe("history_locked");
    expect(response).not.toHaveProperty("reviewGuide");
  });

  it("病后仍在等待恢复时，跨日不催办复盘", async () => {
    const f = await mobile();
    await f.request("/api/mobile/day-events", { profileId: f.id, event: {
      schema: DAY_FORMAT, date: start, id: "ill", decision: "生病停练", recovery: "adult",
      symptoms: { pain: false, dizzy: false, chest: false },
    } }, 201);
    await f.move(addDays(start, 7));
    const response = await f.today();
    expect(response.dayState.recoveries).toHaveLength(1);
    expect(response).not.toHaveProperty("reviewGuide");
  });

  it("补传回执和版本查询不下发提示，当天停练与撤回优先", async () => {
    const f = await mobile();
    const date = "2026-11-08";
    await f.move(date);
    const { token } = f.session();
    const grant = String(f.db.prepare("SELECT grant_id FROM profiles WHERE id=?").get(f.id)!.grant_id);
    const headers = { ...f.headers, "X-YangXia-Grant": grant };
    const version = await f.s.req("/api/mobile/profiles/" + f.id + "/version", { headers, token });
    expect(version.status).toBe(200);
    expect(await version.json()).not.toHaveProperty("reviewGuide");
    const event = { schema: DAY_FORMAT, date, id: "stop", decision: "今天不练", symptoms: { pain: false, dizzy: false, chest: false } };
    const receipt = await f.s.req("/api/mobile/day-events", {
      method: "POST", token, headers, body: JSON.stringify({ profileId: f.id, event, offline: true }),
    });
    expect(receipt.status).toBe(201);
    expect(await receipt.json()).not.toHaveProperty("reviewGuide");
    expect(await f.today()).not.toHaveProperty("reviewGuide");
    await f.move("2026-11-09");
    expect((await f.today()).reviewGuide?.kind).toBe("review");
    f.db.prepare("UPDATE profiles SET withdraw_requested_at=? WHERE id=?").run(date, f.id);
    expect(await f.today()).not.toHaveProperty("reviewGuide");
  });
});

describe("排课前按本次操作和选择核对", () => {
  it("只读试算，不写计划单或课程；拒绝过期版本、日期、模板和撤回后的请求", async () => {
    const f = await setup();
    const { version, date, templateHash } = await f.schedule();
    expect(await f.check({ date, templateHash })).toMatchObject({
      profileId: f.id, version, plan: "checked", publish: "checked", date: start, templateHash,
    });
    expect(f.db.prepare("SELECT (SELECT COUNT(*) FROM courses)+(SELECT COUNT(*) FROM documents) AS n").get()?.n).toBe(0);
    expect((await f.schedule()).version).toBe(version);
    for (const patch of [{ expectedVersion: version + 1 }, { date: "2026-11-03" }, { templateHash: "old" }]) {
      expect(await f.check(patch, 409)).toMatchObject({ code: "VERSION_CONFLICT" });
    }
    await f.check({ published: true }, 400);
    await f.check({ expectedVersion: undefined }, 400);
    // 检查成功后仍须在正式操作中重核。
    f.db.prepare("UPDATE profiles SET withdraw_requested_at=? WHERE id=?").run(start, f.id);
    expect(await f.check({}, 409)).toMatchObject({ code: "CONSENT_WITHDRAWN" });
    await f.request(f.path + "/courses/publish", { week: 1, day: "A", expectedVersion: version }, 409);
  });

  it("训练单不可用时先指向刷新，核对未完成不算放行", async () => {
    const f = await setup();
    const products = f.s.ctx.templates.current().plans!.products;
    const name = "18-39岁-居家版";
    const original = products[name];
    try {
      delete products[name];
      const result = await f.check();
      expect(result).toMatchObject({ plan: "unchecked", publish: "unchecked" });
      expect(result.items).toContainEqual(expect.objectContaining({
        code: "UNVERIFIED", target: null, affects: ["plan", "publish"],
        message: expect.stringMatching(/未完成.*刷新.*仍有问题.*部署者.*档案.*模板.*服务/),
      }));
    } finally { products[name] = original; }
    expect(await f.check()).toMatchObject({ plan: "checked", publish: "checked" });
  });

  it("有预览仍可缺医生意见、入门和确认，多周缺复盘不截断，也不允许先做测试", async () => {
    const f = await setup("empty");
    expect((await f.schedule()).dayPreview.A).toBeTruthy();
    const empty = await f.check();
    expect(empty).toMatchObject({ plan: "blocked", publish: "blocked" });
    expect(empty.items[0]).toMatchObject({ target: "entry", reason: "继续入门评估" });
    await f.move("2026-11-10");
    expect((await f.check()).items[0]).toMatchObject({ target: "entry", reason: "重新确定首次开始日" });
    f.set(p => { p.screening.answers[0].answer = "是"; });
    const ids = (await f.check()).items;
    expect(ids[0]).toMatchObject({ code: "DOCTOR_REQUIRED", target: "doctor", level: "stop" });
    expect(ids[1]).toMatchObject({ code: "ENTRY_ASSESSMENT_MISSING", target: null });
    await f.request(f.path + "/plan-sheet", {}, 422);
    await f.request(f.path + "/courses/publish", { week: 1, day: "A" }, 422);
    f.db.prepare("DELETE FROM consents WHERE profile_id=?").run(f.id);
    await f.move("2026-12-29");
    f.set(p => { p.segments = Array.from({ length: 9 }, (_, i) => ({ ...p.segments[0], start: addDays(start, i * 7) })); });
    const all = await f.check();
    expect(all.items[0]).toMatchObject({ target: "consent", kind: "健康信息", by: "本人" });
    expect(all.items[1]).toMatchObject({ target: "consent", kind: "风险告知" });
    expect(all.items.filter(x => x.code === "REVIEW_MISSING").map(x => x.start))
      .toEqual(Array.from({ length: 8 }, (_, i) => addDays(start, i * 7)));
    expect(JSON.stringify(all)).not.toMatch(/doctorDate|\.json|command|npm run|answers/);
  });

  it("仅缺其他训练日的器材不挡当前日，周计划单仍受限", async () => {
    const f = await setup();
    f.set(p => { p.choices = []; });
    const a = await f.check();
    expect(a).toMatchObject({ plan: "blocked", publish: "checked" });
    expect(a.items).toContainEqual(expect.objectContaining({ target: "choices", affects: ["plan"] }));
    expect(await f.check({ day: "C" })).toMatchObject({ plan: "blocked", publish: "blocked" });
    await f.request(f.path + "/plan-sheet", {}, 422);
    await f.request(f.path + "/courses/publish", { week: 1, day: "C" }, 422);
    await f.request(f.path + "/courses/publish", { week: 1, day: "A" }, 201);
  });

  it("没有练过不能把起始日说成上次练习；提醒和先做触发评估分开", async () => {
    const f = await setup();
    await f.move("2026-11-11");
    const short = await f.check();
    expect(short.publish).toBe("checked");
    const item = short.items.find(i => i.code === "HALF_REMINDER");
    expect(item).toMatchObject({ level: "notice", target: "half" });
    expect(item?.message).toContain("没有训练记录");
    expect(item?.message).not.toContain("最后一次训练");
    expect(short.items).toContainEqual(expect.objectContaining({ code: "REVIEW_DUE", start }));
    expect(short.items).toContainEqual(expect.objectContaining({
      code: "MASTERY", start, kind: "培训", target: "assess", level: "notice", affects: [],
      message: expect.stringMatching(/2026-11-02.*掌握评估.*未做按未掌握处理/),
    }));
    await f.move("2026-12-16");
    for (const half of [false, true]) {
      const long = await f.check({ half });
      expect(long.publish).toBe("blocked");
      expect(long.items).toContainEqual(expect.objectContaining({ code: "INTERRUPTION", reason: "中断", target: "assess" }));
      expect(long.items.some(x => x.target === "half")).toBe(false);
      await f.request(f.path + "/courses/publish", { week: 1, day: "A", half }, 422);
    }
    await f.request(f.path + "/assessments", { record: { schema: ASSESS_FORMAT, kind: "触发", date: "2026-12-16", reasons: ["中断"] } }, 201);
    // 做完中断评估也不能把 11 月的原周重新当作今天的周次。
    for (const half of [false,true]) {
      const stale = await f.check({ half });
      expect(stale).toMatchObject({ publish:"blocked", plan:"checked" });
      expect(stale.items).toContainEqual(expect.objectContaining({ code:"RETURN_TRAINING_REQUIRED" }));
      expect((await f.request(f.path + "/courses/publish", { week:1, day:"A", half },422)).code).toBe("RETURN_TRAINING_REQUIRED");
    }
  });

  it("仅文字只有在完整检查无错误、确实没有可导出的动作时才提示", async () => {
    const f = await setup();
    const t = f.s.ctx.templates.current();
    const name = "18-39岁-居家版";
    const original = t.plans!.products[name];
    const product = structuredClone(original);
    for (const row of product.rows) if (row.day === "A") row.trim = { kind: "add-if-time" };
    t.plans!.products[name] = product;
    try {
      const text = await f.check();
      expect(text.publish).toBe("blocked");
      expect(text.items).toContainEqual(expect.objectContaining({ code: "TEXT_ONLY", target: null }));
      expect((await f.check({ day: "B" })).publish).toBe("checked");
      expect((await f.check({ day: "无此训练日" })).items.some(x => x.code === "TEXT_ONLY")).toBe(false);
    } finally { t.plans!.products[name] = original; }
  });

  it("未开始的空档由首次补办重新核对日期，不能用占位日期引导中断复评", async () => {
    const f = await setup("empty");
    await f.move("2026-12-16");
    const check = await f.check();
    expect(check.items).toMatchObject([{ target: "entry", reason: "重新确定首次开始日" }]);
    expect(await f.request(f.path + "/entry-preparation")).toMatchObject({ eligible: true, repair: true });
    expect(check).toMatchObject({ plan: "blocked", publish: "blocked" });
  });

  it("未办入门时不写入空周、正式草稿或暂停，过期后仍可补办", async () => {
    const f = await setup("empty");
    for (const day of [start, "2026-12-16"]) {
      await f.move(day);
      const { version, date, templateHash } = await f.schedule();
      const empty = [{ date, kind: "empty" }];
      const formal = [{ date, kind: "formal", day: "A", start: "09:00", end: "11:00" }];
      for (const op of [
        { action: "save", entries: empty }, { action: "publish", entries: empty },
        { action: "save", entries: formal }, { action: "publish", entries: formal }, { action: "pause" },
      ]) {
        const result = await f.request(f.path + "/calendar", {
          expectedVersion: version, date, templateHash, confirmReplace: true, ...op,
        }, 422);
        expect(result.message).toContain("入门");
      }
      expect(await f.schedule()).toMatchObject({ version, calendar: { entryRequired: true, managed: false, drafts: [] } });
      expect(await f.request(f.path + "/entry-preparation")).toMatchObject({ eligible: true });
      expect((await f.check()).items[0]).toMatchObject({ target: "entry" });
      for (const table of ["calendar_entries", "plan_pauses"])
        expect(f.db.prepare(`SELECT 1 FROM ${table} WHERE profile_id=?`).get(f.id)).toBeUndefined();
    }
  });

  it("整周预览区分发布留空、正式占用和建议，不把未发布的意向算进已占用", async () => {
    const f = await setup();
    const { version, templateHash, date, calendar } = await f.schedule();
    expect(calendar.knownFormal).toEqual([]);
    expect(calendar.notes.join()).toMatch(/正式训练和相邻日期.*训练周.*周一.*次数不重置/);
    expect(calendar.suggestions.length).toBeGreaterThan(0);
    const formal = { date, kind: "formal", day: "A", start: "08:00", end: "10:00" };
    const empty = { date: addDays(date, 1), kind: "empty" };
    await f.request(f.path + "/calendar", { action: "publish", expectedVersion: version, date, templateHash,
      entries: [formal, empty] });
    await f.request(f.path + "/calendar", { action: "save", expectedVersion: version + 1, date, templateHash,
      entries: [{ ...formal, date: addDays(date, 2), day: "B" }] });
    const updated = await f.schedule();
    expect(updated.calendar).toMatchObject({ entryRequired: false, policy: { start, days: updated.days },
      knownFormal: [[date, "A"]], clearedDates: [empty.date], drafts: [{ day: "B" }] });
    f.db.prepare("UPDATE calendar_entries SET template_hash='previous-template' WHERE profile_id=? AND local_day=?")
      .run(f.id, empty.date);
    expect((await f.schedule()).calendar.clearedDates).toEqual([empty.date]);
  });

  it("空档超期后先重筛，核实原题后指向联办，普通触发仍不能单交", async () => {
    const f = await setup("empty");
    f.set(p => { p.screening.recheckPending = true; });
    expect((await f.check()).items[0]).toMatchObject({ target: "screening", reason: "补题" });
    f.set(p => { delete p.screening.recheckPending; p.screening.date = "2025-10-01"; });
    expect((await f.check()).items[0]).toMatchObject({ target: "screening", reason: "重筛" });
    f.set(p => { p.screening.date = start; p.screening.annualFrom = "2026-10-02"; });
    const annual = await f.check();
    expect(annual.items).toMatchObject([{target:"entry",reason:"补办入门和年度复评"}]);
    expect(annual).toMatchObject({plan:"blocked",publish:"blocked"});
    expect(await f.request(f.path + "/entry-preparation")).toMatchObject({ eligible: true,annual:true });
    const blocked = await f.request(f.path + "/assessments", {
      record: { kind: "触发", date: start, reasons: ["满一年"] },
    }, 422);
    expect(blocked.details.issues).toContainEqual(expect.objectContaining({ code: "ENTRY_ASSESSMENT_MISSING" }));
  });

  it("正式入门后欠年度复评时，仍可完成满一年触发评估", async () => {
    const f = await setup();
    f.set(p => { p.screening.annualFrom = "2026-10-02"; });
    expect((await f.check()).items).toContainEqual(expect.objectContaining({ target: "assess", kind: "触发", reason: "满一年" }));
    await f.request(f.path + "/assessments", { record: { kind: "触发", date: start, reasons: ["满一年"] } }, 201);
    expect((await f.check()).items.some(i => i.reason === "满一年")).toBe(false);
  });

  it("重练后以最后一次第 2 周定位稳态自查；条件未确认不要求登记专项医生日期", async () => {
    const f = await setup();
    const review = (week: number, offset: number, next: "repeat" | "advance") => f.request(f.path + "/reviews", {
      startDate: addDays(start, offset), week, reviewJson: {
        trainings: 3, symptoms: false, habits: { 散步: 5, 冥想: 5 }, moves: [],
      }, reviewMd: DECLARATION, next,
    }, 201);
    await f.move(addDays(start, 6));
    await passTrainingWeek(f.s, f.cookie(), f.id, start);
    await review(1, 0, "advance");
    await f.move(addDays(start, 13));
    await review(2, 7, "repeat");
    await f.move(addDays(start, 20));
    await review(2, 14, "advance");
    await f.move(addDays(start, 21));
    const steady = await f.check();
    expect(steady.items).toContainEqual(expect.objectContaining({
      code: "STEADY_CHECK", target: "review", start: addDays(start, 14), level: "notice",
      affects: [], message: expect.stringMatching(/第 2 周.*2026-11-16.*稳态自查.*仍按稳态安排/),
    }));
    expect(steady.publish).toBe("checked");
    f.set(p => { delete p.conditions.高血压; });
    const conditions = await f.check();
    expect(conditions.publish).toBe("checked");
    expect(conditions.items.filter(i => i.target)).toMatchObject([{ code: "CARDIO_CONDITION", target: "conditions", level: "notice" }]);
    await f.move(addDays(start, 28));
    const reminder = (await f.check()).items.find(x => x.code === "HALF_REMINDER");
    expect(reminder?.message).toContain("按练习或复盘记录");
  });

  it("家长版没有可发布的训练日；缺监护人确认时不要求本人办理", async () => {
    const f = await setup("a06");
    f.db.prepare("DELETE FROM consents WHERE profile_id=?").run(f.id);
    const result = await f.check({ day: undefined });
    expect(result.items.filter(i => i.target === "consent").map(i => i.by)).toEqual(["监护人", "监护人"]);
    expect(result.items).toContainEqual(expect.objectContaining({ code: "PARENT_GUIDE", target: null, affects: ["publish"] }));
  });

  it("青少年告知按当面和监护人拆分，缺期间不跳评估", async () => {
    const f = await setup("a13");
    f.db.prepare("DELETE FROM consents WHERE profile_id=?").run(f.id);
    const result = await f.check();
    const roles = result.items.filter(i => i.target === "consent");
    expect(roles.map(i => [i.kind, i.by])).toEqual([
      ["健康信息", "监护人"], ["健康信息", "本人"], ["风险告知", "监护人"], ["风险告知", "本人"],
    ]);
    expect(roles[1]?.message).toContain("本人在场");
    expect(result.items.find(i => i.kind === "入门")?.target).toBeNull();
  });
});
