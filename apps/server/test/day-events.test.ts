import { afterEach, describe, expect, it } from "vitest";
import { DECLARATION, DAY_FORMAT, ACTIVITY_FORMAT, ASSESS_FORMAT, buildReviewRecord, buildSession, courseIdFor, decideReadiness, evaluateAssessment, inspectEndSummary, type Course } from "@yangxia/course-core";
import { createTestServer, extractSessionCookie, makeA13Profile, makeA18HomeProfile, makeA65Profile, screeningAllNo, TEST_SETUP_CODE, type TestServerHandle } from "./helpers.ts";
import { loadProfileState } from "../src/db/bundle.ts";
import { putEntry } from "../src/db/calendar.ts";
import { verifiedStretchGuides } from "../src/domain/calendar.ts";
import type { TemplatesSnapshot } from "../src/templates/manager.ts";
import { fixtureRules } from "../../../packages/course-core/test/helpers.ts";

const date = "2026-11-02";
const symptoms = { pain: false, dizzy: false, chest: false };
const stop = { schema: DAY_FORMAT, id: "stop", date, decision: "今天不练", symptoms };
const activity = { schema: ACTIVITY_FORMAT, id: "activity", date, category: "游泳", minutes: 24, symptoms };
let server: TestServerHandle;
afterEach(() => server?.cleanup());

async function fixture(bw = false, calendar = false, customReloadLoader?: () => Promise<TemplatesSnapshot>) {
  const s = server = await createTestServer({ now: new Date(date + "T06:00:00Z"), customReloadLoader });
  const headers = { "Content-Type": "application/json", ...(calendar ? {"X-YangXia-Calendar":"1"}:{}) };
  const init = await s.req("/api/setup/init", {
    method: "POST", headers, body: JSON.stringify({
      username: "admin", password: "AdminPassword123", setupCode: TEST_SETUP_CODE,
    })
  });
  let cookie = extractSessionCookie(init);
  const loginAgain = async () => {
    const auth = await s.req("/api/auth/login", { method: "POST", headers,
      body: JSON.stringify({ username: "admin", password: "AdminPassword123", kind: "web" }) });
    expect(auth.status).toBe(200);
    cookie = extractSessionCookie(auth);
  };
  async function request(path: string, body?: unknown, status = 200, method = body ? "POST" : "GET") {
    const r = await s.req(path, { prepareAdultFixture:true, method, headers, cookie, csrf: true, origin: "http://localhost", body: body ? JSON.stringify(body) : undefined });
    const result = await r.json();
    expect(r.status, path + " " + JSON.stringify(result).slice(0, 350)).toBe(status);
    return result;
  }
  const product = "18-39岁-纯徒手版";
  const profile = makeA18HomeProfile(s.ctx.templates.current().manifest, "测试甲", bw ? {
    product, venue: "bw", choices: ["no-row-support"],
    segments: [{ n: 1, type: "标准", week: 1, start: date, product }],
  } : {});
  const { id } = await request("/api/profiles", {
    profile, initialAssessment: {
      schema: ASSESS_FORMAT, date, kind: "入门", base: 0, tests: [{ id: "pushup-test", level: 2, value: 8 }, ...(bw ? [{ id: "wallsit-test", value: 45, depth: "大腿和地面平行" }] : [])], conclusion: {},
    }
  }, 201);
  const path = "/api/profiles/" + id;
  const get = () => request("/api/mobile/today?profileId=" + id);
  const post = (event: unknown, status = 201, offline = false) => request("/api/mobile/day-events", { profileId: id, event, offline }, status);
  const publish = (half = false) => request(path + "/courses/publish", { week: 1, day: "A", half }, 201);
  const start = (r: any, key = "one", day = date) => ({
    schema: DAY_FORMAT, id: key, date: day, symptoms, decision: "照常", batchId: r.batchId,
    courseRecordId: r.id, variant: r.variant, half: r.half, part: r.part, parts: r.parts,
  });
  const save = (r: any, key: string, day = date, completed = true, offset = 0) => {
    const course: Course = r.envelope.course;
    let n = 0;
    const setsDone: Record<number, number> = {};
    for (const b of course.blocks) for (const i of b.items) setsDone[n++] = b.kind === "circuit" ? b.rounds : i.sets ?? 1;
    const session = buildSession(course, {
      startedAt: new Date(day + "T03:00:0" + offset + "Z"),
      endedAt: new Date(day + "T03:25:00Z"), feeling: "正好", symptoms, setsDone
    });
    return request("/api/mobile/sessions", {
      profileId: id, idempotencyKey: key, startEventId: key, completed,
      courseRecordId: r.id, courseSnapshotHash: r.snapshotHash, session
    }, 201);
  };
  return { s, id, path, profile, request, get, post, publish, start, save, cookie, loginAgain, db: s.ctx.getDb() };
}

describe("同号无日期课按档案当地日核对练后整理", () => {
  for (const delayed of [false, true]) it(delayed ? "次日补传昨天的整理不影响本次" : "昨天已有整理，跨零点可继续记录同课", async () => {
    const f = await fixture(false, true);
    const published = await f.publish();
    const row = (await f.get()).activeCourses.find((r: any) => r.id === published.id);
    const tomorrow = "2026-11-03";
    const guide = (day: string) => ({ schema: DAY_FORMAT, date: day, decision: "照常", symptoms,
      id: "stretch-" + day, guide: "stretch", guideCourseRecordId: row.id });
    const check = (reply: any, day: string, ids: string[]) => {
      expect(reply.dayState.date).toBe(day);
      expect(reply.dayState.calendar.stretched).toEqual(ids);
      expect(reply.dayState.calendar.stretchedOn).toBe(day);
    };
    await f.post(f.start(row));
    await f.save(row, "one");
    if (!delayed) {
      await f.post(guide(date));
      f.s.setNow(new Date(date + "T15:59:59Z"));
      expect((await f.get()).dayState.calendar.stretched).toEqual([row.id]);
    }
    // 档案在上海，服务器的 UTC 日期尚未变化。次日领取与补传回执均按新日返回。
    f.s.setNow(new Date(date + "T16:00:00Z"));
    const next = await f.get();
    expect(next.activeCourses.some((r: any) => r.id === row.id)).toBe(true);
    check(next, tomorrow, []);
    f.s.setNow(new Date(tomorrow + "T06:00:00Z"));
    await f.post(f.start(row, "second", tomorrow));
    await f.save(row, "second", tomorrow);
    if (delayed) check(await f.post(guide(date), 201, true), tomorrow, []);
    check(await f.post(guide(date), 200, true), tomorrow, []);
    check(await f.get(), tomorrow, []);
    check(await f.post(guide(tomorrow)), tomorrow, [row.id]);
    check(await f.post(guide(tomorrow), 200), tomorrow, [row.id]);
    await f.post({ ...guide(tomorrow), id: "repeated" }, 409);
    check(await f.get(), tomorrow, [row.id]);
    const records = loadProfileState(f.db, f.id).bundle.dayEvents ?? [];
    expect(records.filter(e => e.schema === DAY_FORMAT && e.guide === "stretch").map(e => e.date).sort())
      .toEqual([date, tomorrow]);
  });
});

// 这些用例覆盖培训机制启用前的合成旧档，当时的入门记录也没有准备阶段的日期凭据。
function restorePreTrainingFixture(f: Awaited<ReturnType<typeof fixture>>) {
  f.db.prepare("UPDATE profiles SET profile_json=? WHERE id=?").run(JSON.stringify(f.profile), f.id);
  f.db.prepare("UPDATE assessments SET assessment_json=json_remove(assessment_json,'$.entryEvidence') WHERE profile_id=? AND kind='入门'").run(f.id);
}

// 用同一次登录对照旧课、新课与两种客户端。只更换合成服务端的规则副本，不改发布物或先前发出的课。
async function speechFixture() {
  let next: TemplatesSnapshot;
  const f = await fixture(false, true, async () => next);
  const base = f.s.ctx.templates.current();
  const current = (base.rules as any).breathCue;
  const rule = current.repSpeech ?? (fixtureRules() as any).breathCue.repSpeech;
  expect(rule?.ordinary).toBe("numbersOnly");
  async function reload(modern: boolean) {
    const breathCue = { ...current, repSpeech: rule };
    if (!modern) delete breathCue.repSpeech;
    next = { ...base, templateHash: modern ? "speech-test" : "old-test", rules: { ...base.rules!, breathCue } as typeof base.rules };
    return f.request("/api/admin/templates/reload", {});
  }
  await reload(true);
  const headers = { "Content-Type":"application/json", "X-YangXia-Calendar":"1", "X-YangXia-Activities":"1",
    "X-YangXia-Receipt":"1" };
  const login = async () => {
    const auth = await f.s.req("/api/auth/login", { method:"POST", headers, legacySpeech:true, body: JSON.stringify({
      username:"admin", password:"AdminPassword123", kind:"mobile_account",
    }) });
    const { token } = await auth.json();
    expect(token).toBeTruthy();
    return token;
  };
  let token = await login();
  const relogin = async () => {
    expect((await f.s.req("/api/auth/logout", { method:"POST", headers, token, body:"{}" })).status).toBe(200);
    token = await login();
  };
  const legacy = async (url: string, status = 200, payload?: object, extra?: Record<string,string>) => {
    const r = await f.s.req("/api/mobile/" + (url === "today" ? url + "?profileId=" + f.id : url), {
      token, legacySpeech:true, headers:{ ...headers, ...extra },
      ...(payload && { method:"POST", body:JSON.stringify({ profileId:f.id, ...payload }) }),
    });
    const body = await r.json();
    expect(r.status, url + " " + JSON.stringify(body).slice(0, 140)).toBe(status);
    return body;
  };
  return { ...f, legacy, reload, relogin };
}

describe("手机按原课的播报版本领取正文和预计算", () => {
  it("旧端不能领取新版课程或在线开练，补传原开练和练习仍能核实，重试不返回新的开练资格", async () => {
    const f = await speechFixture();
    const published = await f.publish();
    const row = (await f.get()).activeCourses.find((r: any) => r.id === published.id);
    const url = "courses/" + row.id;
    const plan = (await f.request("/api/mobile/" + url + "?withTimeline=1")).precomputedPlan;
    expect(plan).toMatchObject({ speech:"separate", course:{ coaching:{ speech:"separate", training:true } } });
    for (const path of ["today", url, url + "?withTimeline=1"])
      expect(await f.legacy(path,426)).toMatchObject({ code:"UPGRADE_REQUIRED", message:expect.stringContaining("报数") });
    expect((await f.legacy("today",426,undefined,{"X-YangXia-Speech":"2"})).code).toBe("UPGRADE_REQUIRED");
    const event = f.start(row);
    const warmup = { schema:DAY_FORMAT, id:"warmup", date, decision:"照常", symptoms,
      guide:"warmup", guideCourseRecordId:row.id };
    for (const e of [event,warmup])
      expect((await f.legacy("day-events",426,{event:e})).code).toBe("UPGRADE_REQUIRED");
    expect((await f.get()).dayState.starts).toEqual([]);
    const course: Course = row.envelope.course;
    const session = buildSession(course, { startedAt: new Date(date + "T03:00Z"), endedAt:new Date(date + "T03:30Z"),
      feeling:"正好", symptoms, setsDone:Object.fromEntries(course.blocks.flatMap(b=>b.items).map((i,n)=>[n,i.sets!])) });
    for (const status of [201,200])
      expect(await f.legacy("day-events",status,{ event, offline:true })).toMatchObject({
        receiptOnly:true, receiptRequestId:event.id, activeCourseRecordIds:[], canCollectDayEvents:true,
      });
    for (const status of [201,200])
      expect(await f.legacy("sessions",status,{ session, courseRecordId:row.id, courseSnapshotHash:row.snapshotHash,
        startEventId:event.id, idempotencyKey:"finish", completed:true })).toMatchObject({
        receiptOnly:true, receiptRequestId:"finish", receiptStartEventId:event.id, activeCourseRecordIds:[],
      });
    expect((await f.get()).dayState.completedStartIds).toContain(event.id);
    // 这次补传本身会撤课。收件先落锁，完整刷新后应回到不适处理入口。
    const report = { offline:true, event:{...stop, symptoms:{...symptoms,pain:true}} };
    const reply = await f.legacy("day-events",201,report);
    expect(reply.dayState.blocked).toBe(true);
    expect(reply.receiptOnly).toBe(true);
    expect(await f.legacy("today")).toMatchObject({ activeCourses:[], dayState:{blocked:true} });
    expect(await f.legacy("day-events",200,report)).toMatchObject({ status:"duplicate", dayState:{blocked:true} });
  });

  it("同号换模板后旧原件仍照旧播，两种课共存时只下发适用的一批，档案偏好按显式字段计算", async () => {
    const f = await speechFixture();
    restorePreTrainingFixture(f);
    await f.reload(false);
    const original = await f.publish();
    expect(original.envelope.course.coaching?.speech).toBeUndefined();
    const old = "courses/" + original.id + "?withTimeline=1";
    expect((await f.legacy(old)).precomputedPlan.speech).toBeUndefined();
    await f.reload(true);
    const newer = await f.request(f.path + "/courses/publish",{week:1,day:"B"},201);
    const partial = await f.legacy("today");
    expect(partial.activeCourses.map((r: any)=>r.id)).toContain(original.id);
    expect(partial.activeCourses.every((r: any)=>r.batchId===original.batchId)).toBe(true);
    expect(partial.activeCourseRecordIds).not.toContain(newer.id);
    const received = await f.legacy("day-events",201,{ event:activity, offline:true });
    expect(received.receiptOnly).toBeUndefined();
    expect(received.activeCourseRecordIds).toEqual(partial.activeCourseRecordIds);
    expect(await f.legacy(old)).toMatchObject({ snapshotHash:original.snapshotHash, envelope:original.envelope });
    await f.legacy("courses/" + newer.id,426);
    const current = () => f.request("/api/mobile/courses/" + newer.id + "?withTimeline=1");
    expect((await current()).precomputedPlan.speech).toBe("digits");
    const update = (playback:object) => f.request("/api/mobile/playback",{profileId:f.id,playback},200,"PATCH");
    expect((await update({countTiming:"on-rep"})).playback).toEqual({countTiming:"on-rep"});
    expect((await current()).precomputedPlan).toMatchObject({ speech:"digits", effectiveSettings:{countTiming:"on-rep"} });
    await update({breathLead:2});
    expect(await current()).toMatchObject({ snapshotHash:newer.snapshotHash, envelope:{course:{coaching:{speech:"digits"}}},
      precomputedPlan:{speech:"separate",effectiveSettings:{breathLead:2,countTiming:"on-rep"}} });
    expect((await f.legacy(old)).precomputedPlan.speech).toBeUndefined();
  });

  it("原件遗失播报字段不得当成旧版，重读只撤失配的一批", async () => {
    const f = await speechFixture();
    const first = await f.publish();
    const second = await f.request(f.path + "/courses/publish",{week:1,day:"B"},201);
    f.db.prepare("UPDATE courses SET course_json=json_remove(course_json, '$.coaching.speech') WHERE id=?").run(first.id);
    expect((await f.legacy("courses/"+first.id,409)).code).toBe("COURSE_INVALIDATED");
    const today = await f.get();
    expect(today.activeCourses.every((r:any)=>r.batchId!==first.batchId)).toBe(true);
    expect(today.activeCourseRecordIds).toContain(second.id);
  });
});

describe("旧手机没有开练编号时的原件核对", () => {
  async function legacyLesson() {
    const f = await fixture();
    await f.publish();
    const row = (await f.get()).activeCourses.find((r: any) => !r.variant);
    const course: Course = row.envelope.course;
    const session = buildSession(course, {
      startedAt: new Date(date + "T01:00Z"), endedAt: new Date(date + "T01:24Z"),
      symptoms, feeling: "正好", setsDone: { 0: 1 },
    });
    const submit = (body: object, status: number) =>
      f.request("/api/mobile/sessions", { profileId: f.id, ...body }, status);
    const rows = () => f.db.prepare("SELECT * FROM workout_sessions WHERE profile_id=? ORDER BY id").all(f.id);
    return { ...f, row, course, session, submit, rows };
  }

  it("同号同件可以跨日重传，补报不适或换了内容不能拿原回执", async () => {
    const f = await legacyLesson();
    const body = { session: f.session, idempotencyKey: "old-retry" };
    const first = await f.submit(body, 201);
    f.s.setNow(new Date("2026-11-03T02:00Z"));
    const before = f.rows();
    for (const data of [body, { session: f.session }, { ...body, courseRecordId: f.row.id, courseSnapshotHash: f.row.snapshotHash }]) {
      expect(await f.submit(data, 200)).toMatchObject({ status: "duplicate", id: first.id });
    }
    for (const change of [
      { symptoms: { ...symptoms, dizzy: true } }, { feeling: "吃力" }, { endedAt: date + "T01:25:00Z" },
      { items: [] }, { course: { ...f.course, source: { ...f.course.source, day: "steady-walk" } } },
    ]) {
      const error = await f.submit({ ...body, session: { ...f.session, ...change } }, 409);
      expect(error.code).toBe("SESSION_RECEIPT_MISMATCH");
      if ("symptoms" in change) expect(error.message).toContain("不适");
    }
    for (const mismatch of [{ courseSnapshotHash: "other" }, { courseRecordId: "10000000-0000-4000-8000-000000000001" }]) {
      expect((await f.submit({ ...body, ...mismatch }, 409)).code).toBe("SESSION_RECEIPT_MISMATCH");
    }
    expect(f.rows()).toEqual(before);
    const corrected = { ...body, replace: true, session: { ...f.session, symptoms: { ...symptoms, dizzy: true } } };
    const result = await f.submit(corrected, 200);
    expect(result).toMatchObject({status:"replaced", id:first.id});
    expect(result.invalidatedCourses).toHaveLength(1);
    await f.submit({ ...body, replace: true }, 422);
    expect(f.rows()).toMatchObject([{ id:first.id, has_symptoms:1 }]);
  });

  it("同一节课作废又重发，更正未附编号时仍核对原发布，不让旧记录变回有效", async () => {
    const f = await legacyLesson();
    const body = { session: f.session, idempotencyKey: "first-release" };
    const first = await f.submit(body, 201);
    f.db.prepare("UPDATE courses SET status='invalidated' WHERE id=?").run(f.row.id);
    await f.publish();
    const fresh = (await f.get()).activeCourses.find((r: any) => !r.variant);
    expect(fresh.id).not.toBe(f.row.id);
    expect(fresh.envelope.course.id).toBe(f.course.id);
    const correct = { ...body, replace: true, session: { ...f.session, feeling: "吃力" } };
    expect((await f.submit({ ...correct, courseRecordId: fresh.id }, 409)).code).toBe("START_MISMATCH");
    expect(await f.submit(correct, 200)).toMatchObject({ id: first.id, status: "replaced", staleCourse: true });
    expect(f.rows()).toMatchObject([{ course_record_id: f.row.id, course_snapshot_hash: f.row.snapshotHash, stale_course: 1 }]);
  });

  it("缺原发布关联及文件名的迁移记录也能核实，不能借更正绑定现在的发布", async () => {
    const f = await legacyLesson();
    const body = { session: f.session, idempotencyKey: "no-path" };
    const first = await f.submit(body, 201);
    f.db.prepare("UPDATE workout_sessions SET legacy_path=NULL,course_record_id=NULL,course_snapshot_hash=NULL WHERE id=?").run(first.id);
    expect(await f.submit({ session: f.session }, 200)).toMatchObject({ status: "duplicate", id: first.id });
    const correct = { ...body, replace: true, session: { ...f.session, feeling: "吃力" } };
    expect((await f.submit({ ...correct, courseRecordId: f.row.id }, 409)).code).toBe("START_MISMATCH");
    expect(await f.submit(correct, 200)).toMatchObject({ id: first.id, status: "replaced" });
    expect(f.rows()).toMatchObject([{ course_record_id: null, course_snapshot_hash: null }]);
  });

  it("早期原件附项不妨碍重传，缺损原件不凭相同编号报收件", async () => {
    const f = await legacyLesson();
    const body = { session:f.session, idempotencyKey:"old-fields" };
    const first = await f.submit(body, 201);
    const saveRaw = f.db.prepare("UPDATE workout_sessions SET session_json=? WHERE id=?");
    saveRaw.run(JSON.stringify({ ...f.session, obsolete:true }), first.id);
    const before = f.rows();
    expect((await f.submit(body, 200)).status).toBe("duplicate");
    expect((await f.submit({ session:f.session }, 200)).status).toBe("duplicate");
    expect(f.rows()).toEqual(before);
    saveRaw.run(JSON.stringify({ ...f.session, symptoms:{} }), first.id);
    expect((await f.submit(body, 409)).code).toBe("SESSION_RECEIPT_MISMATCH");
  });

  it("明确更正也不能把甲的收件编号拿给另一条新记录或已收的乙", async () => {
    const f = await legacyLesson();
    const body = { session:f.session, idempotencyKey:"old-one" };
    await f.submit(body, 201);
    const second = { ...f.session, startedAt: date+"T01:12:00Z" };
    const withWrongKey = { ...body, session:second, replace:true };
    expect((await f.submit(withWrongKey, 409)).code).toBe("IDEMPOTENCY_KEY_CONFLICT");
    await f.submit({ session:second, idempotencyKey:"old-two" }, 201);
    const before = f.rows();
    expect((await f.submit(withWrongKey, 409)).code).toBe("IDEMPOTENCY_KEY_CONFLICT");
    expect(f.rows()).toEqual(before);
  });

  it.each([true,false])("更正不能给旧记录换绑开练号，也不能抹去已有开练号，先有编号 %s", async linked => {
    const f = await legacyLesson();
    const link = { courseRecordId:f.row.id, courseSnapshotHash:f.row.snapshotHash, startEventId:"entry" };
    await f.post(f.start(f.row, link.startEventId));
    const body = { session:f.session, idempotencyKey:"mixed-start" };
    await f.submit({ ...body, ...(linked ? link : {}) }, 201);
    const old = f.rows();
    const changed = { ...body, session:{ ...f.session, feeling:"吃力" }, replace:true };
    expect((await f.submit({ ...changed, ...(linked ? {} : link) }, 409)).code).toBe("START_MISMATCH");
    if (!linked) {
      expect((await f.submit({ ...changed, courseSnapshotHash:"different" }, 409)).code).toBe("START_MISMATCH");
    }
    expect(f.rows()).toEqual(old);
  });

  it("两门研究课的编号即使能重算也不作为主课补传", async () => {
    const f = await legacyLesson();
    for (const day of ["steady-walk", "flexibility"]) {
      const course = { ...f.course, source: { ...f.course.source, day },
        id:courseIdFor(f.course.source.product, 1, "标准", 1, day, false) };
      const session = buildSession(course, { startedAt:new Date(date+"T01:00Z"), endedAt:new Date(date+"T01:12Z"),
        symptoms:{ ...symptoms, pain:true }, feeling:"正好", setsDone:{0:1} });
      const error = await f.submit({ session }, 422);
      expect(error.message).toContain("不适也未同步");
    }
    expect(f.rows()).toEqual([]);
  });
});

describe("身体变化后重新筛查", () => {
  const change = { conditions: { 高血压: true } };

  it("缺少健康信息确认时不能收取新增条件、触发记录和长者生病或换药回答", async () => {
    const { f, id } = await seniorReviewFixture();
    const { version } = await f.request(f.path);
    f.db.prepare("DELETE FROM consents WHERE profile_id IN (?,?) AND kind='健康信息'").run(f.id, id);
    for (const conditionChange of ["changed", "correction"]) {
      const result = await f.request(f.path, { expectedVersion: version, conditionChange, patch: change }, 409, "PATCH");
      expect(result.code).toBe("CONSENT_REQUIRED");
    }
    expect((await f.request(f.path + "/assessments", {
      record: { kind: "触发", date, reasons: ["身体变化"] },
    }, 409)).code).toBe("CONSENT_REQUIRED");
    expect((await f.request("/api/profiles/" + id + "/reviews", {
      startDate: date, week: 1, reviewMd: DECLARATION, reviewJson: {
        trainings: 0, symptoms: false, falls: 0, nearFalls: 0, dizzy: 0, moves: [], habits: { 散步: 0, 放松: 0 }, sickOrMeds: true,
      },
    }, 409)).code).toBe("CONSENT_REQUIRED");
    expect((await f.request(f.path)).version).toBe(version);
    expect(loadProfileState(f.db, id).bundle.reviewData).toEqual({});
  });

  it.each(["未标注", "changed"])("%s 的新条件撤销旧同意和已发课程，今天逐题重筛后另核医生意见", async mode => {
    const f = await fixture();
    const patch = (body: object, status = 200) => f.request(f.path, body, status, "PATCH");
    const screening = screeningAllNo(f.s.ctx.templates.current().manifest, "a18", date);
    const prior = await patch({ patch: {
      ...(mode === "changed" ? { conditions: {} } : {}),
      screening: { ...screening, doctorCleared: true, doctorDate: date },
    } });
    expect(prior.profile.screening.doctorCleared).toBe(true);
    await f.publish();
    await f.request(f.path + "/plan-sheet", {}, 201);
    const version = (await f.request(f.path)).version;
    const changed = await patch({ patch: change, ...(mode === "changed" ? { conditionChange: mode, expectedVersion: version } : {}) });
    expect(changed.profile.screening).toMatchObject({
      recheckPending: true, doctorCleared: false, doctorDate: date, answers: screening.answers,
    });
    expect(changed.invalidatedCourses.length).toBeGreaterThan(0);
    expect((await f.get()).activeCourses).toHaveLength(0);
    const blocked = async () => {
      await f.request(f.path + "/courses/publish", { week: 1, day: "A" }, 422);
      await f.request(f.path + "/plan-sheet", {}, 422);
    };
    await blocked();

    const check = { screeningReviewed: true, expectedVersion: changed.version, patch: { screening } };
    await patch({ ...check, screeningReviewed: false }, 422);
    await patch({ ...check, expectedVersion: undefined }, 422);
    await patch({ ...check, expectedVersion: changed.version - 1 }, 409);
    await patch({ ...check, patch: { screening: { ...screening, date: "2026-11-01" } } }, 409);
    await patch({ ...check, patch: { screening: { ...screening, answers: screening.answers.slice(1) } } }, 422);
    expect((await f.request(f.path)).profile.screening.recheckPending).toBe(true);

    // 筛查项由本人另答。重筛不能顺带确认医生同意，也不能沿用同日的旧同意。
    const answers = screening.answers.map((a, i) => i ? a : { ...a, answer: "是" });
    const reviewed = await patch({ ...check, patch: {
      screening: { ...screening, answers, doctorCleared: true, doctorDate: date },
    } });
    expect(reviewed.profile.screening.recheckPending).toBeUndefined();
    expect(reviewed.profile.screening).toMatchObject({ answers, doctorCleared: false });
    await blocked();
    await patch({ expectedVersion: reviewed.version, patch: {
      screening: { ...reviewed.profile.screening, doctorCleared: true, doctorDate: date },
    } });
    await f.request(f.path + "/plan-sheet", {}, 201);
    await f.publish();
  });

  it("同版本网页更正既往条件不触发新变化，也不能用更正消除已知的待筛事项", async () => {
    const f = await fixture();
    const before = await f.request(f.path);
    const correction = { expectedVersion: before.version, conditionChange: "correction", patch: change };
    await f.request(f.path, { ...correction, expectedVersion: undefined }, 422, "PATCH");
    const fixed = await f.request(f.path, correction, 200, "PATCH");
    expect(fixed.profile.conditions.高血压).toBe(true);
    expect(fixed.profile.screening).toEqual(before.profile.screening);
    await f.request(f.path + "/plan-sheet", {}, 201);
    await f.request(f.path, correction, 409, "PATCH");
    await f.request(f.path, { patch: { conditions: {} } }, 200, "PATCH");
    await f.request(f.path + "/assessments", { record: { kind: "触发", date, reasons: ["身体变化"] } }, 201);
    const pending = await f.request(f.path);
    expect(pending.profile.screening.recheckPending).toBe(true);
    await f.request(f.path, {
      conditionChange: "correction", expectedVersion: pending.version, screeningReviewed: true,
      patch: { ...change, screening: screeningAllNo(f.s.ctx.templates.current().manifest, "a18", date) },
    }, 422, "PATCH");
    const corrected = await f.request(f.path, {
      ...correction, expectedVersion: pending.version,
    }, 200, "PATCH");
    expect(corrected.profile.screening.recheckPending).toBe(true);
    await f.request(f.path + "/plan-sheet", {}, 422);
  });

  it("旧档只记了身体变化，不能预选原答案或继承旧有氧意见", async () => {
    const f = await fixture();
    const screening = screeningAllNo(f.s.ctx.templates.current().manifest, "a18", date);
    const record = { kind: "触发", date, reasons: ["身体变化"] };
    const combined = await f.request(f.path + "/assessments", {
      record: { ...record, reasons: ["身体变化", "看完医生回来"], doctorCleared: true, doctorDate: date },
    }, 422);
    expect(combined.code).toBe("SCREEN_AGAIN");
    await f.request(f.path + "/assessments", { record }, 201);
    const p = loadProfileState(f.db, f.id).bundle.profile;
    p.screening = { ...screening, doctorCleared: true, doctorDate: date };
    p.conditions = { ...p.conditions, 高血压: true, 有氧问过医生: true };
    f.db.prepare("UPDATE profiles SET profile_json=? WHERE id=?").run(JSON.stringify(p), f.id);
    const form = await f.request(f.path + "/screening");
    expect(form.missing).toEqual(form.items);
    await f.request(f.path + "/plan-sheet", {}, 422);
    const reviewed = await f.request(f.path, {
      expectedVersion: form.version, screeningReviewed: true, patch: { screening },
    }, 200, "PATCH");
    expect(reviewed.profile.screening).toMatchObject({ doctorCleared: false, reviewedChanges: 1 });
    expect(reviewed.profile.conditions.有氧问过医生).toBeUndefined();
    expect(reviewed.profile.conditions.高血压).toBe(true);
  });

  it("同一账号在手机上不能按既往补录新条件，也不能替网页确认重筛", async () => {
    const f = await fixture();
    const headers = { "Content-Type": "application/json" };
    const login = await f.s.req("/api/auth/login", { method: "POST", headers,
      body: JSON.stringify({ username: "admin", password: "AdminPassword123", kind: "mobile_account" }),
    });
    const { token } = await login.json();
    expect(token).toBeTruthy();
    const mobile = (body: object) => f.s.req(f.path, { method: "PATCH", headers, token, body: JSON.stringify(body) });
    const before = await f.request(f.path);
    const correction = await mobile({ expectedVersion: before.version, conditionChange: "correction", patch: change });
    expect(correction.status).toBe(422);
    const pending = await f.request(f.path, { expectedVersion: before.version, patch: change }, 200, "PATCH");
    const reviewed = await mobile({ expectedVersion: pending.version, screeningReviewed: true,
      patch: { screening: screeningAllNo(f.s.ctx.templates.current().manifest, "a18", date) },
    });
    expect(reviewed.status).toBe(422);
    expect((await f.request(f.path)).profile.screening.recheckPending).toBe(true);
  });

  it("同日两次身体变化均撤课，重筛只覆盖本次核对时已收到的记录", async () => {
    const f = await fixture();
    const screening = screeningAllNo(f.s.ctx.templates.current().manifest, "a18", date);
    for (const count of [1, 2]) {
      await f.publish();
      const result = await f.request(f.path + "/assessments", {
        record: { kind: "触发", date, reasons: ["身体变化"] },
      }, 201);
      expect(result.invalidatedCourses.length).toBeGreaterThan(0);
      expect((await f.get()).activeCourses).toHaveLength(0);
      const current = await f.request(f.path);
      expect(current.profile.screening.recheckPending).toBe(true);
      expect(current.missingScreening).toBe(screening.answers.length);
      await f.request(f.path + "/plan-sheet", {}, 422);
      await f.request(f.path, {
        expectedVersion: current.version, patch: { screening: { ...screening, reviewedChanges: count } },
      }, 422, "PATCH");
      const reviewed = await f.request(f.path, {
        expectedVersion: current.version, screeningReviewed: true, patch: { screening },
      }, 200, "PATCH");
      expect(reviewed.profile.screening.reviewedChanges).toBe(count);
      expect(reviewed.profile.screening.recheckPending).toBeUndefined();
      await f.request(f.path + "/plan-sheet", {}, 201);
    }
    await f.publish();
  });
});

describe("当天状态按档案合并，记录与练习分开", () => {
  it.each([["15:59:59", 1], ["16:00:00", 0], [null, 0]] as const)(
    "次日保存按原结束时刻 %s 判断是否在开练日完成，重传不重复计数", async (end, completed) => {
      const f = await fixture();
      await f.publish();
      f.s.setNow(new Date(date + "T15:20:00Z"));
      const row = (await f.get()).activeCourses.find((c: any) => !c.variant);
      await f.post(f.start(row));
      const course: Course = row.envelope.course;
      let n = 0;
      const setsDone: Record<number, number> = {};
      for (const block of course.blocks) for (const item of block.items)
        setsDone[n++] = block.kind === "circuit" ? block.rounds : item.sets ?? 1;
      const session: Record<string, unknown> = { ...buildSession(course, {
        startedAt: new Date(date + "T15:20:00Z"), endedAt: new Date(date + "T" + (end ?? "15:55:00") + "Z"),
        feeling: "正好", symptoms, setsDone,
      }) };
      if (!end) delete session.endedAt;
      f.s.setNow(new Date(date + "T16:05:00Z"));
      const payload = { profileId: f.id, idempotencyKey: "one", startEventId: "one", completed: true,
        courseRecordId: row.id, courseSnapshotHash: row.snapshotHash, session };
      await f.request("/api/mobile/sessions", payload, 201);
      await f.request("/api/mobile/sessions", payload, 200);
      expect(f.db.prepare("SELECT completed FROM workout_sessions WHERE profile_id=?").all(f.id)).toEqual([{ completed }]);
    },
  );

  it.each([[false,false], [true,false], [true,true]])(
    "两个动作同时超过新上限时，先保存限制，再分两次减量，全部合规前不能出课（暂停 %s，旧端补传 %s）", async (paused, late) => {
    const f = await fixture(true);
    // 只在本例的内存训练单里缩短旧范围，直接从高于新上限的合法下限建档。
    const plans = f.s.ctx.templates.current().plans!;
    const original = plans.products[f.profile.product];
    const plan = plans.products[f.profile.product] = structuredClone(original);
    const values = { "wall-sit": 46, plank: 31 };
    try {
      for (const r of plan.rows) {
        const min = values[r.moves[0] as keyof typeof values];
        if (min && r.condition?.name === "高血压" && !r.condition.value && r.reps) r.reps = { ...r.reps, min };
      }
      const progress = Object.fromEntries(Object.entries(values).map(([move, reps]) => [move, { reps }]));
      const progressLog = Object.entries(values).map(([move, to]) => ({ date, move, field: "reps", rule: "建档", to }));
      const version = async () => (await f.request(f.path)).version;
      await f.request(f.path, { expectedVersion: await version(), patch: { progress, progressLog } }, 200, "PATCH");
      const schedule = () => f.request(f.path + "/schedule");
      const change = async (action: string, status=200) => f.request(f.path + "/calendar", {
        action, expectedVersion: await version(), date, templateHash: f.s.ctx.templates.current().templateHash,
      }, status);
      const oldLesson = late ? await f.publish() : null;
      if (late) {
        const current = await schedule();
        await f.request(f.path + "/calendar", {
          action:"pause", date, expectedVersion:current.version, templateHash:current.templateHash, confirmReplace:true,
        });
      } else if (paused) await change("pause");
      await f.request(f.path, { expectedVersion: await version(), patch: { conditions: {} } }, 200, "PATCH");
      if (oldLesson) {
        // 减量前先收到旧设备补传，已有的超限会进入冲突提示。修妥后也要能核对恢复。
        const session = buildSession(oldLesson.envelope.course,{
          startedAt:new Date(date+"T00:00Z"), endedAt:new Date(date+"T00:30Z"), feeling:"正好", symptoms, setsDone:{0:1},
        });
        await f.request("/api/mobile/sessions",{profileId:f.id,idempotencyKey:"old-course",session},201);
        expect((await schedule()).hasConflict).toBe(true);
      }
      const reduce = async (move: string, to: number, status = 200) => f.request(f.path + "/progress-log", {
        expectedVersion: await version(), entries: [{ date, move, field: "reps", rule: "减量", to }],
      }, status);
      await reduce("plank", 20, 422);
      const form = async () => (await f.request(f.path + "/progress/form")).form;
      if (paused) {
        expect((await form()).rules.map((r:any) => r.rule)).toEqual(["减量"]);
        expect((await form()).moves.map((m:any) => m.move).sort()).toEqual(["plank", "wall-sit"]);
        await f.request(f.path + "/progress-log", {
          expectedVersion: await version(), entries: [{ date, move: "plank", field: "reps", rule: "加次数", to: 32 }],
        }, 409);
      }
      await reduce("plank", 30);
      await f.request(f.path + "/courses/publish", { week: 1, day: "A" }, paused ? 409 : 422);
      if (paused) {
        expect((await form()).moves.map((m:any) => m.move)).toEqual(["wall-sit"]);
        await change("resume", 409);
        await reduce("plank", 29, 409);
        const {profile} = await f.request(f.path);
        await f.request(f.path, { expectedVersion:await version(), patch:{
          progress:{...profile.progress,"wall-sit":{reps:30}},
          progressLog:[...profile.progressLog,{date,move:"wall-sit",field:"reps",rule:"减量",to:30}],conditions:{高血压:false},
        } },409,"PATCH");
      }
      await reduce("wall-sit", 30);
      if (!paused) await f.publish();
      else {
        expect((await form()).moves).toEqual([]);
        const verified = await schedule();
        expect(verified.hasConflict).toBe(false);
        expect(verified.calendar.paused).toBe(true);
        expect((await f.request(f.path)).profile.progressLog).toHaveLength(4);
        if (late) {
          expect(verified.calendar.resumeIssues).toEqual(["今天仍有开练限制，请按当天要求处理后再核对。"]);
          await change("resume", 409);  // 旧课已练不能解除当天限制。
        } else {
          expect(verified.calendar.resumeIssues).toEqual([]);
          await change("resume");
        }
      }
    } finally { plans.products[f.profile.product] = original; }
  });

  it("收紧条件保留已发生的派克建档依据，作废旧课，新日志不能伪造旧分支", async () => {
    const f = await fixture(true);
    const level = { date, move: "pike-pushup", field: "level", to: 1, rule: "建档" };
    const patch = async (changes: object, status = 200) => {
      const { version } = await f.request(f.path);
      return f.request(f.path, { expectedVersion: version, patch: changes }, status, "PATCH");
    };
    await patch({ progressLog: [level], progress: { "pike-pushup": { level: 1 } } });
    await f.request(f.path + "/courses/publish", { week: 1, day: "B" }, 201);
    expect((await f.get()).activeCourses.length).toBeGreaterThan(0);
    await patch({ conditions: {} });
    const { profile } = await f.request(f.path);
    expect(profile.progressLog).toEqual([{ ...level, rowCondition: { name: "高血压", value: false } }]);
    expect((await f.get()).activeCourses).toHaveLength(0);
    await patch({ conditions: { 高血压: true } });
    await patch({ progressLog: [{ ...profile.progressLog[0], to: 2 }], progress: { "pike-pushup": { level: 2 } } }, 422);
    const pending = await f.request(f.path);
    expect(pending.profile.screening.recheckPending).toBe(true);
    await f.request(f.path + "/courses/publish", { week: 1, day: "B" }, 422);
    await f.request(f.path, {
      expectedVersion: pending.version, screeningReviewed: true,
      patch: { screening: screeningAllNo(f.s.ctx.templates.current().manifest, "a18", date) },
    }, 200, "PATCH");
    await f.request(f.path + "/courses/publish", { week: 1, day: "B" }, 201);
    for (const c of (await f.get()).activeCourses) {
      expect(c.envelope.course.blocks.flatMap((b: any) => b.items).some((x: any) => x.exercise === "pike-pushup")).toBe(false);
    }
  });

  it("医疗核对只覆盖看到的限制，不能清当天锁或病后要求，迟到不适另核", async () => {
    const f = await fixture();
    await f.post({ ...stop, medical: true, recovery: "adult" });
    const overview = () => f.request(f.path + "/day-overview");
    const record = (o: any, doctorDate: string, status: number) => f.request(f.path + "/day-clearances",
      { expectedVersion: o.version, key: o.medical.key, doctorDate, coversAll: true }, status);
    const before = await overview();
    expect(before.medical.count).toBe(1);
    const blocked = await f.request(f.path + "/schedule/check", { expectedVersion: before.version, day: "A" });
    expect(blocked).toMatchObject({ plan: "blocked", publish: "blocked" });
    expect(blocked.items).toContainEqual(expect.objectContaining({ code: "DAY_MEDICAL", target: "day", level: "stop" }));
    expect(blocked.items).not.toContainEqual(expect.objectContaining({ target: "half" }));
    await record(before, "2026-11-01", 422);
    await record(before, date, 200);
    const after = (await f.get()).dayState;
    expect(after.medicalIds).toEqual([]);
    expect(after.proofIds).not.toContain("stop"); // 这条仍有病后恢复限制
    expect(after.blocked).toBe(true);
    expect(after.recoveries).toHaveLength(1);
    const check = { expectedVersion: (await overview()).version, day: "A" };
    const half = await f.request(f.path + "/schedule/check", check);
    expect(half).toMatchObject({ plan: "checked", publish: "blocked" });
    expect(half.items).toContainEqual(expect.objectContaining({ code: "HALF_REQUIRED", target: "half" }));
    const chosen = await f.request(f.path + "/schedule/check", { ...check, half: true });
    expect(chosen.publish).toBe("checked");
    expect(chosen.items).toContainEqual(expect.objectContaining({ code: "DAY_STOP", level: "stop", affects: [] }));
    await f.post({ ...activity, symptoms: { ...symptoms, chest: true } }, 201, true);
    await record(before, date, 409);
    f.s.setNow(new Date("2026-11-03T06:00:00Z"));
    expect((await f.get()).dayState.medicalIds).toEqual(["activity"]);
    await record(await overview(), "2026-11-03", 200);
    expect((await f.get()).dayState.medicalIds).toEqual([]);
    expect((await f.get()).dayState.proofIds).toContain("activity");
  });
  it("允许迟到补答追加原周证据，不能跨档案或错日关联", async () => {
    const f = await fixture();
    const initial = await f.post({...stop,pending:true});
    expect(initial.dayState.pendingDates).toEqual({stop:date});
    expect(initial.dayState.recheckOn > date).toBe(true);
    const later = "2026-11-03";
    f.s.setNow(new Date(later+"T04:00Z"));
    const pair = {date:later,priorId:"stop",priorDate:date};
    await f.post({...stop,...pair,id:"clear",decision:"照常",checkedIds:["stop"]});
    const e = {...stop,...pair,id:"answer",symptoms:{...symptoms,chest:true}};
    await f.post({...e,priorId:"foreign"},422);
    await f.post({...e,priorDate:later},422);
    expect((await f.post(e,201,true)).dayState).toMatchObject({blocked:true,pendingIds:[],medicalIds:["answer"]});
    const overview = await f.request(f.path+"/day-overview");
    const clear = (doctorDate:string,status:number) => f.request(f.path+"/day-clearances",{
      expectedVersion:overview.version,key:overview.medical.key,doctorDate,coversAll:true,
    },status);
    await clear("2026-11-01",422);
    await clear(date,200);
    expect((await f.get()).dayState).toMatchObject({blocked:true,medicalIds:[]});
  });

  it("范围收紧后拒绝实时放松登记，仍接收已经发生的离线事实", async () => {
    const f = await fixture(true);
    const e = {...stop,decision:"按非训练日过",allowedRelax:["walk30"]};
    await f.post(e);
    const done = {...stop,id:"done",decision:e.decision,relaxIds:["walk30"],relax:["walk"]};
    await f.post({...e,id:"narrow",allowedRelax:[]});
    await f.post(done,409);
    expect((await f.post(done,201,true)).dayState.allowedRelax).toEqual([]);
  });

  it("旧安卓可补传已发生的离线停练，不能按旧协议在线开练", async () => {
    const f = await fixture();
    const send = (offline: boolean, status: number) => f.s.req("/api/mobile/day-events", {
      method:"POST", headers:{"Content-Type":"application/json","X-YangXia-Course":"2"},
      cookie:f.cookie, csrf:true, origin:"http://localhost", body:JSON.stringify({profileId:f.id, event:stop, offline}),
    }).then(r => expect(r.status).toBe(status));
    await send(false,426);
    await send(true,201);
    expect((await f.get()).dayState.blocked).toBe(true);
  });

  it("原课按实际支撑单独核对，低杠版不要求有桌子", async () => {
    const f = await fixture(true);
    f.profile.choices = ["table-row"];
    restorePreTrainingFixture(f);
    await f.request(f.path + "/courses/publish", { week: 1, day: "C" }, 201);
    const { activeCourses } = await f.get();
    const support = (variant: string) => activeCourses.find((c: any) => (c.variant || "") === variant)
      .envelope.checks.filter((q: any) => q.requiresYes);
    expect(support("")).toMatchObject([{ ask: expect.stringContaining("桌子"), hint: expect.stringContaining("不补量") }]);
    expect(support("low-bar")).toEqual([]);
  });

  it("没有桌子或门框仍能另选低杠。逐次核对，拒绝缺项和上传场地代号", async () => {
    const f = await fixture(true);
    restorePreTrainingFixture(f);
    const pub = await f.request(f.path + "/courses/publish", { week: 1, day: "C" }, 201);
    expect(pub.variants).toContain("low-bar");
    const r = await f.get();
    const bar = r.activeCourses.find((c: any) => c.variant === "low-bar");
    expect(bar.envelope.checks.filter((x: any) => x.kind === "gear").map((x: any) => x.ask))
      .toEqual(r.readiness.bars.find((b: any) => b.move === "low-bar-row").checks);
    expect(bar.envelope.course.blocks[0].items[0]).toMatchObject({ exercise:"low-bar-row", reps:8, sets:3, rest:90 });
    expect(r.activeCourses.find((c: any) => !c.variant).envelope.course.blocks[0].items.some((i: any) =>
      ["table-row","door-row","low-bar-row"].includes(i.exercise))).toBe(false);
    await f.post(f.start(bar),422);
    await f.post({ ...f.start(bar),equipmentChecked:true,place:"甲" },422);
    await f.post({ ...f.start(bar),equipmentChecked:true });
    expect((await f.get()).dayState.starts).toHaveLength(1);
  });

  it("健身房两项替代分别核对，协议 3 仍能补传，其他成品不受影响", async () => {
    const f = await fixture();
    const product = "18-39岁-健身房版";
    const profile = makeA18HomeProfile(f.s.ctx.templates.current().manifest, "测健身", {
      product, venue: "gym", choices: [], segments: [{ n: 1, type: "标准", week: 1, start: date, product, training: false }],
    });
    const { id } = await f.request("/api/profiles", { isManaged: true, profile, trainingChoice: false,
      initialAssessment: { date, kind: "入门", base: 2, tests: [] } }, 201);
    const path = "/api/profiles/" + id + "/courses/";
    const today = "/api/mobile/today?profileId=" + id;
    const old = (url: string, body?: unknown) => f.s.req(url, {
      headers: { "Content-Type": "application/json", "X-YangXia-Course": "3" }, cookie: f.cookie,
      csrf: true, origin: "http://localhost", method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined,
    });
    expect((await old("/api/mobile/today?profileId=" + f.id)).status).toBe(200);
    expect((await old(today)).status).toBe(426);
    for (const day of ["B", "C"]) await f.request(path + "publish", { week: 1, day }, 201);
    const r = await f.request(today);
    const find = (id: string) => r.activeCourses.find((c: any) => c.variant === id);
    for (const [id, other, target] of [["swap-flat", "swap-press", "gym-flat-press"], ["swap-cable", "swap-row", "gym-low-cable-row"]]) {
      const c = find(id);
      expect(find(other).batchId).toBe(c.batchId);
      const questions = c.envelope.checks.filter((q: any) => q.kind === "gear").map((q: any) => q.ask);
      expect(new Set(questions).size).toBe(4);
      expect(questions).toEqual(r.readiness.variants.find((v: any) => v.id === id).checks);
      expect(c.envelope.course.blocks.flatMap((b: any) => b.items)[1]).toMatchObject({ exercise: target, sets: 2, reps: 12, rest: 90 });
      expect((await old("/api/mobile/courses/" + c.id)).status).toBe(426);
    }
    const c = find("swap-cable");
    const url = "/api/mobile/day-events";
    const start = f.start(c);
    const body = { profileId: id, event: { ...start, equipmentChecked: true } };
    expect((await old(url, body)).status).toBe(426);
    await f.request(url, { profileId: id, event: start }, 422);
    await f.request(url, body, 201);
    const course: Course = c.envelope.course;
    const session = buildSession(course, {
      startedAt: new Date(date + "T03:00:00Z"), endedAt: new Date(date + "T03:20:00Z"),
      feeling: "正好", symptoms, setsDone: Object.fromEntries(course.blocks.flatMap(b => b.items).map((item, i) => [i, item.sets!])),
    });
    const upload = { profileId: id, courseRecordId: c.id, courseSnapshotHash: c.snapshotHash,
      startEventId: start.id, idempotencyKey: "gym-session", session, completed: true };
    await f.request("/api/mobile/sessions", upload, 201);
    await f.request(path + c.id + "/invalidate", { reason: "器材变化" });
    expect((await f.request(today)).activeCourses.map((x: any) => x.day)).toEqual(["B", "B", "B"]);
    const duplicate = await old("/api/mobile/sessions", upload);
    expect(await duplicate.json()).toMatchObject({ status: "duplicate", readiness: null, activeCourseRecordIds: [] });
    const records = loadProfileState(f.db, id).bundle.sessions;
    expect(records).toHaveLength(1);
    expect(records[0].raw.items[1].exercise).toBe("gym-low-cable-row");
    // 一份旧信封漏了一题。读课时应撤下整个 B 批次，保留已交的 C 日事实。
    const flat = find("swap-flat");
    const checks = flat.envelope.checks.filter((q: any) => q.kind !== "gear").concat(
      flat.envelope.checks.filter((q: any) => q.kind === "gear").slice(1));
    f.db.prepare("UPDATE courses SET checks_json=? WHERE id=?").run(JSON.stringify(checks), flat.id);
    expect((await f.request(today)).activeCourses).toEqual([]);
    const receipt = await old(url, { profileId: id, event: stop, offline: true });
    expect(receipt.status).toBe(201);
    expect(await receipt.json()).toMatchObject({ dayState: { blocked: true }, canCollectDayEvents: true,
      readiness: null, activeCourseRecordIds: [] });
  });

  it("最低可行的历史课名取本次快照，摘要不匹配时不借其他动作", async () => {
    const f = await fixture();
    restorePreTrainingFixture(f);
    await f.publish();
    const choice = (await f.get()).activeCourses.find((x: any) => x.variant === "minimum-push");
    const selected = choice.envelope.course.blocks[0].items[0].name + " · 最低可行";
    await f.post({ ...stop, decision: "最低可行", allowedVariants: ["minimum-push"] });
    await f.post({ ...f.start(choice), decision: "最低可行" });
    await f.save(choice, "one");
    const getName = async () => (await f.request(f.path + "/schedule")).recentSessions[0].displayTitle;
    expect(await getName()).toBe(selected);
    expect(loadProfileState(f.db, f.id).bundle.sessions[0].displayTitle).toBe(selected);
    // 早期无开练事件的补传可能只按课程编号查到重发后的快照。
    f.db.prepare("UPDATE workout_sessions SET start_event_id=NULL WHERE profile_id=?").run(f.id);
    expect(await getName()).toBe("最低可行 · 待核对具体动作");
    f.db.prepare("UPDATE workout_sessions SET start_event_id='one', course_snapshot_hash='old' WHERE profile_id=?").run(f.id);
    expect(await getName()).toBe("最低可行 · 待核对具体动作");
  });

  it("同批发布不同强度，不能混用，作废任一版本会撤下同批全部课程", async () => {
    const f = await fixture();
    // 培训机制启用前的合成旧档，第一周也能检验各版本的身份和重发。
    restorePreTrainingFixture(f);
    const pub = await f.publish();
    expect(pub.variants).toContain("short");
    const r = await f.get();
    const short = r.activeCourses.find((c: any) => c.variant === "short");
    expect(short.batchId).toBe(pub.batchId);
    expect(short.envelope.course).toMatchObject({ name: "腿臀训练 · 精简版", source: { day: "A" } });
    const schedule = await f.request(f.path + "/schedule");
    expect(schedule.dayPreview.D.beforeCardio).toMatch(/单车/);
    expect(short.envelope.course.source.variant).toBe("short");
    expect(short.courseId).not.toBe(pub.envelope.course.id);
    await f.post({ ...stop, decision: "精简版", allowedVariants: ["short"] });
    await f.post(f.start(r.activeCourses.find((c: any) => !c.variant)), 409);
    await f.post({ ...f.start(short), decision: "精简版" });
    await f.request(f.path + "/courses/" + short.id + "/invalidate", { reason: "整批核对" });
    const removed = (await f.get()).invalidatedCourses;
    const retired = removed.find((x: any) => x.id === short.id);
    expect(retired).toMatchObject({ displayTitle: "腿臀训练 · 精简版", day: "A" });
    const main = r.activeCourses.find((x: any) => !x.variant);
    const push = r.activeCourses.find((x: any) => x.variant === "minimum-push");
    expect(removed.find((x: any) => x.id === main.id).displayTitle).toBe("腿臀训练");
    expect(removed.find((x: any) => x.id === push.id).displayTitle)
      .toBe(push.envelope.course.blocks[0].items[0].name + " · 最低可行");
    expect(retired).not.toHaveProperty("course_json");
    const web = await f.request(f.path + "/schedule");
    expect(web.invalidatedCourses.find((x: any) => x.id === short.id).displayTitle).toBe("腿臀训练 · 精简版");
    f.db.prepare("UPDATE consents SET version='旧风险告知' WHERE profile_id=? AND kind='风险告知'").run(f.id);
    const blocked = await f.get();
    expect(blocked.activeCourses).toEqual([]);
    expect(blocked.invalidatedCourses.some((x: any) => x.id === short.id)).toBe(true);
    for (const x of blocked.invalidatedCourses) expect(x).not.toHaveProperty("displayTitle");
    expect((await f.get()).activeCourses).toEqual([]);
  });

  for (const completed of [false, true]) it("病后半量只有完成才解除对应限制，完成=" + completed, async () => {
    const f = await fixture();
    await f.post({ ...stop, id: "ill", decision: "生病停练", recovery: "adult" });
    const day = "2026-11-05";
    f.s.setNow(new Date(day + "T06:00:00Z"));
    await f.publish(true);
    const r = (await f.get()).activeCourses[0];
    await f.post(f.start(r, "early", day), 409);
    await f.post({ ...f.start(r, "back", day), recoveredIds: ["ill"] });
    const result = await f.save(r, "back", day, completed);
    expect(result.dayState.recoveries.map((x: any) => x.id)).toEqual(completed ? [] : ["ill"]);
    const late = await f.post({ ...stop, id: "again", date: "2026-11-04", decision: "生病停练", recovery: "adult" }, 201, true);
    expect(late.dayState.recoveries.map((x: any) => x.id)).toContain("again");
  });

  it("占位回执丢失按原编号重试，后来停练、换课也不能再开", async () => {
    const f = await fixture();
    await f.publish();
    const today = await f.get();
    expect(today.readiness.version).toBe(1);
    const r = today.activeCourses[0], start = f.start(r);
    expect((await f.post(start)).dayState.starts).toHaveLength(1);
    await f.post({ ...start, id: "another" }, 409);
    await f.post({ ...start, courseRecordId: "different" }, 409);
    await f.post({ ...stop, pending: true, symptoms: { ...symptoms, dizzy: true } });
    await f.post({ ...stop, id: "legacy", decision: "照常", checkedIds: ["stop"] },422);
    await f.post({ ...stop, id: "ill", recovery: "adult", priorId:"stop",priorDate:date });
    await f.post({ ...stop, id: "checked", decision:"照常",priorId:"stop",priorDate:date,checkedIds:["stop"] });
    const retry = await f.post(start, 200);
    expect(retry.status).toBe("duplicate");
    expect(retry.dayState).toMatchObject({ blocked: true, pendingIds: [], symptoms: { dizzy: true } });
    expect(retry.dayState.recoveries[0].id).toBe("ill");
    expect(retry.activeCourseRecordIds).not.toContain(r.id);
    await f.post(activity, 409);
    await f.post({ ...activity, category: "散步" });
    await f.post({ ...activity, id: "private", reason: "不能存" }, 422);
    const weekly = await f.request(f.path + "/day-overview");
    expect(weekly.weeks[0].activities).toEqual([{ category: "散步", count: 1, minutes: 24 }]);
    expect(weekly.weeks[0].symptoms.dizzy).toBe(true);
    expect(loadProfileState(f.db, f.id).bundle.sessions).toHaveLength(0);
  });

  it("两台离线设备同日开练只保留核对的那一练，原记录仍在，不能再次开练", async () => {
    const f = await fixture();
    await f.publish();
    const r = (await f.get()).activeCourses[0];
    await f.post(f.start(r));
    const first = await f.save(r, "one");
    expect(first.dayState.closedStartIds).toContain("one");
    expect(first.dayState.completedStartIds).toContain("one");
    const second = await f.post(f.start(r, "two"), 201, true);
    expect(second.dayState.conflict).toBe(true);
    expect(second.dayState.conflictIds).toEqual(["one", "two"]);
    await f.save(r, "two", date, true, 1);
    const o = await f.request(f.path + "/day-overview");
    expect(o.conflicts[0].options).toHaveLength(2);
    expect(o.conflicts[0].options[0].name).toMatch(/^腿臀训练/);
    const recent = (await f.request(f.path + "/schedule")).recentSessions[0];
    expect(recent.displayTitle).toMatch(/^腿臀训练/);
    expect(recent).not.toHaveProperty("session_json");
    expect((await f.request(f.path + "/reviews")).sessions[0].displayTitle).toBe(recent.displayTitle);
    expect(o.conflicts[0].date).toBe(date);
    const unresolved = await f.request(f.path + "/schedule/check", { expectedVersion: o.version, day: "A" });
    expect(unresolved.items).toContainEqual(expect.objectContaining({ code: "DAY_CONFLICT", start: date, target: "day" }));
    const resolve = (keep: string[], status: number) => f.request(f.path + "/day-conflicts/resolve",
      { expectedVersion: o.version, key: o.conflicts[0].key, keep }, status);
    await resolve(["one", "two"], 422);
    await resolve(["one"], 200);
    await resolve([], 409);
    const state = loadProfileState(f.db, f.id).bundle;
    expect(state.dayConflict).toBe(false);
    expect(state.sessions).toHaveLength(1);
    expect(f.db.prepare("SELECT count(*) n FROM workout_sessions").get()?.n).toBe(2);
    expect((await f.get()).dayState.blocked).toBe(true);
    f.s.setNow(new Date("2026-11-03T03:00:00Z"));
    expect((await f.get()).dayState).toMatchObject({conflict:false,conflictIds:[],proofIds:["one","two"]});
  });

  it("新的事件改变删档范围，H2 不能收新记录或借缓存开课", async () => {
    const f = await fixture();
    const preview = async () => (await f.request(f.path + "/withdraw/preview")).preview;
    const a = await preview();
    await f.post(activity);
    const b = await preview();
    expect(b.dayRecords).toBe(1);
    expect(b.scopeHash).not.toBe(a.scopeHash);
    f.db.prepare("UPDATE consents SET version='H2-无' WHERE profile_id=? AND kind='健康信息'").run(f.id);
    expect((await f.get()).canCollectDayEvents).toBe(false);
    await f.post(stop, 409);
    await f.request(f.path + "/screening", undefined, 409);
  });

  it("跨日补筛不会因旧同意过期而卡住，保留历史日期但不能沿用", async () => {
    const f = await fixture();
    const profile = loadProfileState(f.db,f.id).bundle.profile;
    const answers = profile.screening.answers.map((a: any,i: number)=>i===0 ? {...a,answer:"是"} : a);
    const old = {...profile,screening:{...profile.screening,answers:answers.slice(0,-1),doctorCleared:true,doctorDate:date}};
    f.db.prepare("UPDATE profiles SET profile_json=? WHERE id=?").run(JSON.stringify(old),f.id);
    f.s.setNow(new Date("2026-11-03T06:00:00Z"));
    const form = await f.request(f.path+"/screening");
    const screening = {...old.screening,answers,date:form.date};
    await f.request(f.path,{expectedVersion:form.version,patch:{screening}},200,"PATCH");
    expect(loadProfileState(f.db,f.id).bundle.profile.screening).toMatchObject({doctorCleared:false,doctorDate:date});
    await f.request(f.path+"/courses/publish",{week:1,day:"A"},422);
  });

  it("旧筛查按原文补答，不默认否，新增的是不能沿用旧同意", async () => {
    const f = await fixture();
    const profile = loadProfileState(f.db, f.id).bundle.profile;
    const answers = profile.screening.answers;
    const old = { ...profile, screening: { ...profile.screening, answers: answers.slice(0, -1), doctorCleared: true, doctorDate: date } };
    f.db.prepare("UPDATE profiles SET profile_json=? WHERE id=?").run(JSON.stringify(old), f.id);
    expect((await f.get()).screeningRequired).toBe(true);
    const form = await f.request(f.path + "/screening");
    expect(form.missing).toEqual([answers.at(-1).item]);
    const screening = { ...old.screening, answers: [...answers.slice(0, -1), { ...answers.at(-1), answer: "是" }] };
    await f.request(f.path, { expectedVersion: form.version, patch: { screening } }, 200, "PATCH");
    expect(loadProfileState(f.db, f.id).bundle.profile.screening.doctorCleared).toBe(false);
    await f.request(f.path + "/courses/publish", { week: 1, day: "A" }, 422);
  });
});

describe("青少年练前核对", () => {
  const hot = { schema: DAY_FORMAT, date, id: "limit", decision: "精简版", allowedVariants: ["hot"], symptoms };
  const regular = { schema: DAY_FORMAT, date, id: "warmup", decision: "照常", symptoms };
  async function teen(customReloadLoader?: () => Promise<TemplatesSnapshot>) {
    const f = await fixture(false, true, customReloadLoader);
    const profile = makeA13Profile(f.s.ctx.templates.current().manifest);
    const { id } = await f.request("/api/profiles", {
      isManaged: true, profile: { ...profile, segments: [{ ...profile.segments[0], training: false }] },
      initialAssessment: { schema: ASSESS_FORMAT, date, kind: "入门", base: 2, tests: [], conclusion: {} },
    }, 201);
    const path = "/api/profiles/" + id;
    const { code } = await f.request(path + "/pairing-code", {}, 201);
    const { token } = await f.request("/api/auth/pair", { code }, 201);
    const grant = String(f.db.prepare("SELECT grant_id FROM profiles WHERE id=?").get(id)?.grant_id);
    const mobile = (current: boolean) => async (url: string, body?: object, status = 200, headers = {}) => {
      const r = await f.s.req("/api/mobile/" + url, {
        token, method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined,
        headers: { "Content-Type": "application/json", "X-YangXia-Grant": grant,
          "X-YangXia-Calendar": "1", "X-YangXia-Activities": "1",
          ...(current ? { "X-YangXia-Teen-Safety": "1" } : {}), ...headers },
      });
      const result = await r.json();
      expect(r.status, url + " " + JSON.stringify(result).slice(0, 250)).toBe(status);
      return result;
    };
    const phone = mobile(true), old = mobile(false);
    const publish = (half = false, status = 201) => f.request(path + "/courses/publish", { day: "A", week: 1, half }, status);
    const post = (event: object, status = 201) => phone("day-events", { event }, status);
    const read = () => f.request(path + "/schedule");
    const calendar = async (action: string, entries?: object[], status = 200) => {
      const { version, templateHash } = await read();
      return f.request(path + "/calendar", { action, entries, date, expectedVersion: version, templateHash, confirmReplace: true }, status);
    };
    return { ...f, id, path, profile, phone, old, publish, post, read, calendar, version: "profiles/" + id + "/version" };
  }

  it("课程协议 4 的旧手机不能取课、用缓存或开练，补传只回传限制，仍能报告不适和撤回", async () => {
    const f = await teen();
    await f.calendar("publish", [{ date, kind: "formal", day: "A", start: "15:00", end: "17:00" }]);
    const today = await f.phone("today");
    const row = today.activeCourses.find((r: any) => !r.variant);
    const assignmentId = today.dayState.calendar.assignments[0].id;
    expect((await f.phone(f.version)).version).toBe(today.profile.version);
    expect((await f.old("profiles")).profiles[0].id).toBe(f.id);
    for (const url of ["today", f.version, "courses/" + row.id, "courses/" + row.id + "?withTimeline=1"])
      expect(await f.old(url, undefined, 426)).toMatchObject({ code: "UPGRADE_REQUIRED", message: expect.stringContaining("青少年") });
    await f.phone("today", undefined, 426, { "X-YangXia-Course": "3" });
    await f.phone("today", undefined, 426, { "X-YangXia-Teen-Safety": "0" });
    await f.old("day-events", { profileId: f.id, activityAction: { expectedVersion: today.profile.version, date, assignmentId, action: "start" } }, 426);
    const start = f.start(row);
    for (const event of [start, ...["warmup", "stretch"].map(guide => ({ ...regular, guide, guideCourseRecordId: row.id })),
      { ...regular, recoveryAssignmentId: assignmentId },
      { ...regular, decision: "按非训练日过", relax: ["stretch"], relaxIds: ["stretch"] }])
      await f.old("day-events", { event }, 426);
    expect(loadProfileState(f.db, f.id).bundle.dayEvents).toEqual([]);
    const restricted = { readiness: null, canCollectDayEvents: true, activeCourseRecordIds: [],
      dayState: { recheckOn: date, calendar: { assignments: [] } } };
    const receipt = await f.old("day-events", { event: start, offline: true }, 201);
    expect(receipt).toMatchObject(restricted);
    expect(receipt.dayState.starts[0].id).toBe(start.id);
    expect(await f.phone("day-events", { event: start, offline: true }, 200, { "X-YangXia-Calendar": "" })).toMatchObject(restricted);
    const session = buildSession(row.envelope.course, {
      startedAt: new Date(date + "T03:00Z"), endedAt: new Date(date + "T03:25Z"), feeling: "正好", symptoms, setsDone: { 0: 1 },
    });
    const upload = { idempotencyKey: "prior", session, startEventId: start.id, courseRecordId: row.id, courseSnapshotHash: row.snapshotHash };
    expect(await f.old("sessions", upload, 201)).toMatchObject({ ...restricted, status: "accepted" });
    expect(await f.old("sessions", upload)).toMatchObject({ ...restricted, status: "duplicate" });
    const pain = await f.old("day-events", { event: { ...stop, symptoms: { ...symptoms, pain: true } } }, 201);
    expect(pain).toMatchObject(restricted);
    expect(pain.dayState).toMatchObject({ blocked: true, symptoms: { pain: true } });
    expect((await f.phone("today")).activeCourses).toEqual([]);
    expect(await f.old("withdraw", {})).toMatchObject({ ok: true });
  });

  it("撞头当日停练，需就医时跨日保留限制，不保存原题和个人原因", async () => {
    const f = await teen();
    const row = await f.publish();
    const today = await f.phone("today");
    const report = (id: string, questions: string[]) => {
      const { decision, medical, symptoms } = decideReadiness(today.readiness, questions, "A");
      return f.post({ schema: DAY_FORMAT, id, date, decision, medical, symptoms });
    };
    const same = await report("first", ["hit-head"]);
    expect(same.dayState).toMatchObject({ blocked: true, decision: "今天不练", medicalIds: [] });
    await f.post(f.start(today.activeCourses.find((r: any) => r.id === row.id)), 409);
    await f.post({ ...regular, guide: "warmup", guideCourseRecordId: row.id }, 409);
    const later = await report("second", ["head-medical", "hot"]);
    expect(later.dayState.medicalIds).toEqual(["second"]);
    expect(later.activeCourseRecordIds).toEqual([]);
    expect(loadProfileState(f.db, f.id).bundle.dayEvents).toEqual([
      { ...stop, id: "first" }, { ...stop, id: "second", medical: true },
    ]);
    f.s.setNow(new Date("2026-11-03T03:00Z"));
    expect((await f.phone("today")).dayState.medicalIds).toEqual(["second"]);
    await f.publish(false, 422);
    const overview = await f.request(f.path + "/day-overview");
    await f.request(f.path + "/day-clearances", { expectedVersion: overview.version, key: overview.medical.key, doctorDate: date, coversAll: true });
    expect((await f.phone("today")).dayState.medicalIds).toEqual([]);
    await f.publish();
  });

  it.each(["本人", "监护人"])("无开练编号的旧练习也核对%s的健康信息，换风险版或接收方不影响原件补传", async by => {
    const f = await teen();
    await f.publish();
    const row = (await f.phone("today")).activeCourses.find((r:any) => !r.variant && r.part === 1);
    const course: Course = row.envelope.course;
    const session = buildSession(course, { startedAt: new Date(date+"T03:00:00Z"), endedAt: new Date(date+"T03:02:00Z"),
      feeling:"正好", symptoms, setsDone:Object.fromEntries(course.blocks.flatMap(b=>b.items).map((_,i)=>[i,0])) });
    const legacy = { session, courseRecordId:row.id, courseSnapshotHash:row.snapshotHash, idempotencyKey:"old-summary" };
    const setHealth = (version:string) => f.db.prepare("UPDATE consents SET version=? WHERE profile_id=? AND kind='健康信息' AND by_whom=?").run(version,f.id,by);
    const saved = () => f.db.prepare("SELECT session_json FROM workout_sessions WHERE profile_id=?").all(f.id);
    setHealth("H2-prior");
    expect((await f.old("sessions", legacy, 409)).code).toBe("CONSENT_REQUIRED");
    expect(saved()).toEqual([]);
    setHealth("H3-prior");
    f.db.prepare("UPDATE consents SET version='R1-prior' WHERE profile_id=? AND kind='风险告知'").run(f.id);
    expect((await f.old("sessions", legacy, 201)).status).toBe("accepted");
    const original = saved();
    expect(original).toHaveLength(1);
    expect((await f.old("sessions", legacy)).status).toBe("duplicate");
    setHealth("H2-prior");
    for (const replace of [false,true]) {
      expect((await f.old("sessions",{...legacy,replace},409)).code).toBe("CONSENT_REQUIRED");
    }
    expect(saved()).toEqual(original);
  });

  it("风险告知换版后旧端仍能补传并核对回执，但缺本人健康信息确认就不能收新记录", async () => {
    const f = await teen();
    await f.publish();
    f.db.prepare("UPDATE consents SET version='R1-prior' WHERE profile_id=? AND kind='风险告知'").run(f.id);
    const today = await f.phone("today");
    expect(today).toMatchObject({ activeCourses: [], readiness: null, dayState: null, canCollectDayEvents: false });
    expect(today.consentRequired.items.filter((i: any) => i.status === "过期")).toHaveLength(2);
    const report = { event: { ...stop, medical: true }, offline: true };
    for (const status of [201, 200]) expect(await f.old("day-events", report, status)).toMatchObject({
      readiness: null, activeCourseRecordIds: [], canCollectDayEvents: true,
      dayState: { blocked: true, medicalIds: ["stop"], recheckOn: date, calendar: { assignments: [] } },
    });
    f.db.prepare("DELETE FROM consents WHERE profile_id=? AND kind='健康信息' AND by_whom='本人'").run(f.id);
    expect((await f.old("day-events", { event: { ...stop, id: "new" }, offline: true }, 409)).code).toBe("CONSENT_REQUIRED");
    expect(loadProfileState(f.db, f.id).bundle.dayEvents).toHaveLength(1);
  });

  it("新手机补传旧题也不清待核，仅当前规则、能力和当次核对凭据都齐才解除", async () => {
    const f = await teen();
    await f.publish();
    const row = (await f.phone("today")).activeCourses.find((r: any) => !r.variant);
    await f.old("day-events", { event: { ...stop, pending: true }, offline: true }, 201);
    const tomorrow = "2026-11-03";
    f.s.setNow(new Date(tomorrow + "T03:00Z"));
    const prior = { date: tomorrow, priorId: stop.id, priorDate: date, checkedIds: [stop.id] };
    const legacy = { ...regular, ...prior, id: "old" };
    const marked = { ...legacy, id: "updated", teenSafetyChecked: true };
    for (const reply of [
      await f.old("day-events", { event: legacy, offline: true }, 201),
      await f.phone("day-events", { event: legacy, offline: true }, 201),
      await f.old("day-events", { event: { ...marked, id: "no-header" }, offline: true }, 201),
      await f.post(legacy),
    ]) expect(reply).toMatchObject({ recheckRequired: true, dayState: { pendingIds: [stop.id] } });
    expect(loadProfileState(f.db, f.id).bundle.dayEvents).toHaveLength(1);
    await f.post(f.start(row, "unverified", tomorrow), 409);
    const done = await f.phone("day-events", { event: marked, offline: true }, 201);
    expect(done.dayState).toMatchObject({ pendingIds: [], proofIds: [stop.id] });
    await f.post(f.start(row, "current", tomorrow));
    // 历史上服务端已接受的旧核销不受重复补传影响，不回写或重新开启原记录。
    f.db.prepare("UPDATE day_events SET event_json=json_remove(event_json,'$.teenSafetyChecked') WHERE profile_id=? AND id=?").run(f.id, marked.id);
    const old = await f.old("day-events", { event: { ...legacy, id: marked.id }, offline: true }, 200);
    expect(old).toMatchObject({ status: "duplicate", dayState: { pendingIds: [] } });
  });

  it("旧端合并补答只保留限制和不适，不得连带清掉未核项", async () => {
    const f = await teen();
    await f.post({ ...stop, pending: true });
    const event = { ...stop, id: "merged", medical: true, symptoms: { ...symptoms, dizzy: true }, checkedIds: [stop.id] };
    for (const status of [201, 200]) {
      const receipt = await f.phone("day-events", { event, offline: true }, status);
      expect(receipt.recheckRequired).toBe(true);
      expect(receipt.dayState).toMatchObject({ pendingIds: [stop.id], medicalIds: [event.id], symptoms: { dizzy: true } });
    }
    const events = loadProfileState(f.db, f.id).bundle.dayEvents!;
    expect(events).toHaveLength(2);
    expect(events.at(-1)).not.toHaveProperty("checkedIds");
    await f.post({ ...regular, id: "current-check", priorId: stop.id, priorDate: date, checkedIds: [stop.id], teenSafetyChecked: true });
    const retry = await f.phone("day-events", { event, offline: true }, 200);
    expect(retry.dayState).toMatchObject({ pendingIds: [], medicalIds: [event.id] });
    expect(retry).not.toHaveProperty("recheckRequired");
  });

  it("天热版和原课同批，仅各动作少一组。已有天热限制不放原课、半量或其他精简版", async () => {
    const f = await teen();
    const full = await f.publish();
    expect(full.variants).toContain("hot");
    expect((await f.read()).dayPreview.A.variants).toContain("天热少一组");
    expect((await f.publish(true)).variants).toEqual([]);
    const today = await f.phone("today");
    const rows = today.activeCourses;
    const reduced = rows.find((r: any) => r.variant === "hot");
    const lesson = (await f.phone("courses/" + reduced.id + "?withTimeline=1")).envelope.course as Course;
    expect(reduced.batchId).toBe(full.batchId);
    expect(lesson.source.variant).toBe("hot");
    const items = (c: Course) => c.blocks.flatMap(b => b.items).map(i => [i.exercise, i.reps, i.sets]);
    expect(items(lesson)).toEqual(items(full.envelope.course).map(([move, reps, sets]) => [move, reps, Number(sets) - 1]));
    expect((await f.post(hot)).dayState.allowedVariants).toEqual(["hot"]);
    for (const row of rows.filter((r: any) => r.variant !== "hot")) {
      const decision = row.variant ? hot.decision : regular.decision;
      await f.post({ ...f.start(row), decision }, 409);
      await f.post({ ...regular, decision, guide: "warmup", guideCourseRecordId: row.id,
        allowedVariants: row.variant ? [row.variant] : undefined }, 409);
    }
    const start = { ...f.start(reduced), decision: hot.decision };
    await f.post({ ...start, variant: "short" }, 422);
    await f.post({ ...start, batchId: "other" }, 422);
    await f.post({ ...start, half: true }, 422);
    await f.post({ ...start, allowedVariants: ["hot", "short"] }, 422);
    await f.post({ ...hot, id: "valid-guide", guide: "warmup", guideCourseRecordId: reduced.id });
    expect((await f.post(start)).dayState.starts[0].variant).toBe("hot");
  });

  it("同号热重载缺题时整批撤课，旧端仍可补传。旧题不能恢复计划或重新发课", async () => {
    let next!: TemplatesSnapshot;
    const f = await teen(async () => next);
    const original = f.s.ctx.templates.current();
    next = { ...original, rules: structuredClone(original.rules) };
    const spec = next.rules!.readiness!.byProduct[f.profile.product];
    spec.questions = spec.questions.filter(q => q.id !== "hit-head");
    await f.publish();
    const today = await f.phone("today");
    const row = today.activeCourses.find((r: any) => !r.variant);
    const reload = () => f.request("/api/admin/templates/reload", {});
    expect((await reload()).coursesInvalidated).toBe(today.activeCourses.length);
    for (const url of ["today", f.version, "courses/" + row.id])
      expect((await f.phone(url, undefined, 409)).code).toBe("READINESS_UNAVAILABLE");
    expect((await f.post(f.start(row), 409)).code).toBe("READINESS_UNAVAILABLE");
    expect((await f.publish(false, 422)).code).toBe("READINESS_UNAVAILABLE");
    expect((await f.read()).dayPreview).toEqual({});
    await f.calendar("pause");
    await f.calendar("resume", undefined, 409);
    const receipt = await f.old("day-events", { event: { ...stop, pending: true }, offline: true }, 201);
    expect(receipt).toMatchObject({ canCollectDayEvents: true, readiness: null, activeCourseRecordIds: [], dayState: { recheckOn: date, blocked: true } });
    const marked = { ...regular, priorId: stop.id, priorDate: date, checkedIds: [stop.id], teenSafetyChecked: true };
    expect((await f.phone("day-events", { event: marked, offline: true }, 201)).dayState.pendingIds).toEqual([stop.id]);
    next = original;
    await reload();
    expect(await f.phone("today")).toMatchObject({ activeCourses: [], dayState: { blocked: true } });
  });

  it("天热和其他条件没有共同版本时，不能退回原课或其中一个版本，仍收不适", async () => {
    const f = await teen();
    await f.publish();
    const today = await f.phone("today");
    const result = decideReadiness(today.readiness, ["hot", "exam"], "A");
    expect(result.variants).toEqual([]);
    await f.post({ ...hot, decision: result.decision, allowedVariants: result.variants });
    for (const row of today.activeCourses) {
      await f.post({ ...f.start(row), decision: row.variant ? "精简版" : "照常" }, 409);
    }
    const report = await f.post({ ...stop, symptoms: { ...symptoms, dizzy: true } });
    expect(report).toMatchObject({ dayState: { blocked: true, symptoms: { dizzy: true } }, activeCourseRecordIds: [] });
  });

  it("旧课模板标识、来源版本或同批原课对不上时不交付整批", async () => {
    const f = await teen();
    for (const change of ["template_hash='old'", "variant='unknown'", "batch_id='other'"]) {
      await f.publish();
      const row = (await f.phone("today")).activeCourses.find((r: any) => r.variant === "hot");
      f.db.prepare("UPDATE courses SET " + change + " WHERE id=?").run(row.id);
      expect((await f.phone("courses/" + row.id, undefined, 409)).code).toBe("COURSE_INVALIDATED");
      expect((await f.phone("today")).activeCourses).toEqual([]);
    }
  });

  it("成人不需要青少年能力，也不能套用天热版本。热身预览保留猫牛式原文退路", async () => {
    const f = await fixture();
    const raw = (await f.get()).readiness.warmups.A;
    const step = raw.steps.find((x: any) => x.name === "猫牛式");
    expect(step.text).toContain("换站姿版");
    for (const preview of [(await f.request(f.path + "/schedule")).dayPreview.A, (await f.request(f.path + "/schedule/preview", { day: "A" })).preview]) {
      expect(preview.warmup[0]).toBe(raw.source);
      expect(preview.warmup.filter((x: string) => x.includes("猫牛式"))).toEqual([step.name + " · " + step.text]);
    }
    await f.post(hot, 422);
    await f.post({ ...regular, priorId: stop.id, priorDate: date, checkedIds: [stop.id], teenSafetyChecked: true }, 422);
    await f.publish();
    expect((await f.get()).activeCourses.length).toBeGreaterThan(0);
  });
});

it("老年病后隔天报告，显式关联真实评估，不按填报日伪造发生日期", async () => {
  const f = await fixture();
  const profile = makeA65Profile(f.s.ctx.templates.current().manifest);
  const checks = (d: string) => ({
    askedOn: d, general: { fell: false, unsteady: false, fear: false },
    needsSupport: false, hardToStand: false, dizzy: false,
    walk4m: { seconds: 3.5, cane: false, siteOk: true, testedOn: d },
    tug: { seconds: 9, cane: false, siteOk: true, chairOk: true, testedOn: d },
  });
  const { id } = await f.request("/api/profiles", { isManaged: true, profile, initialAssessment: {
    schema: ASSESS_FORMAT, kind: "入门", date, companion: true, doctorCleared: true, doctorDate: date,
    fallRisk: checks(date), tests: [{id: "chair-stand-30s", value: 10, hands: "扶椅子", done: true}],
  }}, 201);
  const path = "/api/profiles/"+id;
  const check = { expectedVersion: (await f.request(path + "/schedule")).version, week: 1, day: "A" };
  const before = await f.request(path + "/schedule/check", check);
  expect(before).toMatchObject({ publish: "blocked", plan: "checked" });
  expect(before.items).toContainEqual(expect.objectContaining({ code: "CONFIRM_NO_FALL_REQUIRED", target: "noFall" }));
  expect(await f.request(path + "/courses/publish", check, 400)).toMatchObject({
    code: "CONFIRM_NO_FALL_REQUIRED",
    message: expect.stringMatching(/本人或家人.*发布跟练课程到手机.*65 岁以上发课前必确认.*上次练完后.*摔倒、差点摔倒或头晕.*不能勾选继续/),
  });
  expect((await f.request(path + "/schedule/check", { ...check, confirmedNoFall: true })).publish).toBe("checked");
  expect(await f.request(path+"/courses/publish",{...check,confirmedNoFall:true,date:"2026-11-01"},409)).toMatchObject({code:"DAY_CHANGED"});
  expect(await f.request(path+"/courses/publish",{...check,confirmedNoFall:true,date,templateHash:"old"},409)).toMatchObject({code:"VERSION_CONFLICT"});
  await f.request(path+"/courses/publish",{...check,confirmedNoFall:true,date,templateHash:before.templateHash},201);
  const today = await f.request("/api/mobile/today?profileId="+id);
  expect(today.dayState.familyRequired).toBe(false);
  const row = today.activeCourses[0];
  const run = (mode:string|undefined,status:number) => f.request("/api/mobile/day-events",
    {profileId:id,event:{...f.start(row),supervision:mode}},status);
  await run(undefined,409);
  await run("solo",409);
  await run("accompanied",201);
  const reported = "2026-11-05", actual = "2026-11-03", evaluated = "2026-11-04";
  f.s.setNow(new Date(reported+"T06:00:00Z"));
  const report = (key:string) => f.request("/api/mobile/day-events", {profileId:id,
    event:{...stop,id:key,date:reported,decision:"生病停练",recovery:"senior"}},201);
  await report("illness");
  await f.request(path+"/assessments",{record:{
    schema:ASSESS_FORMAT,kind:"触发",date:evaluated,reasons:["生病住院"],eventDate:actual,
    companion:true,doctorCleared:true,doctorDate:evaluated,tests:[],fallRisk:checks(evaluated),
    dayEventIds:["illness"],
  }},201);
  const saved = (await f.request(path+"/assessments")).assessments.find((x:any)=>x.kind==="触发");
  expect(saved.record.eventDate).toBe(actual);
  const later = await report("reported-again");
  expect(later.dayState.recoveries.map((x:any)=>x.id)).toContain("reported-again");
  await f.request(path+"/assessments/link",{expectedVersion:later.profileVersion,assessmentId:saved.id,dayEventIds:["reported-again"]});
  const state=loadProfileState(f.db,id).bundle;
  expect(state.assessments.find(a=>a.raw.kind==="触发")?.raw.dayEventIds).toEqual(["illness","reported-again"]);
  expect(state.profile.screening.doctorDate).toBe(evaluated);
});

async function seniorReviewFixture(reload?: () => Promise<TemplatesSnapshot>) {
  const f = await fixture(false, true, reload);
  const profile = makeA65Profile(f.s.ctx.templates.current().manifest);
  const { id } = await f.request("/api/profiles", { isManaged: true, profile, initialAssessment: {
    schema: ASSESS_FORMAT, kind: "入门", date, companion: true, doctorCleared: true, doctorDate: date,
    fallRisk: {
      askedOn: date, general: { fell: false, unsteady: false, fear: false }, needsSupport: false, hardToStand: false, dizzy: false,
      walk4m: { seconds: 3.5, cane: false, siteOk: true, testedOn: date },
      tug: { seconds: 9, cane: false, siteOk: true, chairOk: true, testedOn: date },
    },
    tests: [{ id: "chair-stand-30s", value: 10, hands: "扶椅子", done: true }],
  }}, 201);
  return { f, profile, id };
}

it("两份独立变化报告都生效，重放同一份不再暂停，旧表不能清掉新限制", async () => {
  const f = await fixture();
  const a = await f.request(f.path);
  f.s.setNow(new Date(f.s.getNow().getTime() + 1));
  const b = await f.request(f.path);
  expect(a.recheckTicket).not.toBe(b.recheckTicket);
  const post = (x: typeof a) => f.request(f.path + "/entry-preparation/recheck", {
    expectedVersion: x.version, recheckTicket: x.recheckTicket,
  });
  const first = await post(a);
  const second = await post(b);
  expect(second.version).toBe(first.version + 1);
  const check = (expectedVersion: number, status: number) => f.request(f.path, {
    expectedVersion, screeningReviewed: true,
    patch: { screening: screeningAllNo(f.s.ctx.templates.current().manifest, "a18", date) },
  }, status, "PATCH");
  await check(first.version, 409);
  const saved = await check(second.version, 200);
  expect((await post(a)).version).toBe(saved.version);
  expect((await post(b)).version).toBe(saved.version);
  expect((await f.request(f.path)).profile.screening.recheckPending).toBeUndefined();
});

it.each(["2026-11-02", "2026-11-18"])("新建长者先报告变化，仍能交触发、重筛和入门，未入门不能出课 %s", async date => {
  const f = await fixture();
  f.s.setNow(new Date(date + "T06:00:00Z"));
  await f.loginAgain();
  const manifest = f.s.ctx.templates.current().manifest;
  const profile = makeA65Profile(manifest);
  profile.startDate = profile.segments[0].start = date;
  profile.screening = screeningAllNo(manifest, "a65", date, true);
  const { id } = await f.request("/api/profiles", { isManaged: true, profile }, 201);
  const path = "/api/profiles/" + id;
  const before = await f.request(path);
  await f.request(path + "/entry-preparation/recheck", { expectedVersion: before.version, recheckTicket: before.recheckTicket });
  const noSpace = { result: "没测成", reason: "场地不够" };
  const fallRisk = date === "2026-11-02" ? undefined : {
    askedOn: date, general: { fell: false, unsteady: false, fear: false }, needsSupport: false,
    hardToStand: false, dizzy: false, walk4m: noSpace, tug: noSpace,
  };
  const assessed = { date, companion: true, doctorCleared: true, doctorDate: date, fallRisk };
  const trigger = { ...assessed, kind: "触发", reasons: ["身体变化"] };
  await f.request(path + "/assessments", { record: trigger }, 201);
  const current = await f.request(path);
  const screening = screeningAllNo(manifest, "a65", date);
  const reviewed = await f.request(path, { expectedVersion: current.version, screeningReviewed: true, patch: { screening } }, 200, "PATCH");
  await f.request(path, { expectedVersion: reviewed.version, patch: {
    screening: { ...reviewed.profile.screening, doctorCleared: true, doctorDate: date },
  } }, 200, "PATCH");
  await f.request(path + "/plan-sheet", {}, 422);
  await f.request(path + "/assessments", { record: { ...assessed, kind: "入门",
    tests: [{ id: "chair-stand-30s", value: 10, hands: "扶椅子", done: true }] } }, 201);
  await f.request(path + "/plan-sheet", {}, 201);
  if (fallRisk) {
    await f.request(path + "/assessments", { record: trigger }, 422);
    await f.request(path + "/assessments", { record: { ...trigger, beforeEntryChange: true } }, 422);
  }
});

it("重筛答是后须先取得本次医生同意才可推周，仍可只存复盘", async () => {
  const f = await fixture();
  const day = "2026-11-09";
  f.s.setNow(new Date(day + "T06:00:00Z"));
  await f.loginAgain();
  await f.request(f.path + "/assessments", { record: { kind: "培训", date: "2026-11-08", segment: 1, start: date,
    tests: ["covered", "breath", "form", "force"].map(id => ({ id, value: 1 })) } }, 201);
  const p = await f.request(f.path);
  const pending = await f.request(f.path + "/entry-preparation/recheck", { expectedVersion: p.version, recheckTicket: p.recheckTicket });
  const screening = screeningAllNo(f.s.ctx.templates.current().manifest, "a18", day);
  Object.assign(screening.answers[0], { answer: "是" });
  const reviewed = await f.request(f.path, { expectedVersion: pending.version, screeningReviewed: true,
    patch: { screening } }, 200, "PATCH");
  const { form } = await f.request(f.path + "/reviews/form", {});
  const reviewJson = buildReviewRecord(form, { trainings: 3, symptoms: false, ...Object.fromEntries(
    form.sections.flatMap((s: any) => s.fields).filter((x: any) => x.key.startsWith("habits.")).map((x: any) => [x.key, 3])) });
  const payload = { startDate: date, week: 1, reviewMd: DECLARATION, reviewJson };
  expect((await f.request(f.path + "/reviews", { ...payload, next: "advance" }, 422)).code).toBe("DOCTOR_REQUIRED");
  const held = await f.request(f.path + "/reviews", payload, 201);
  const cleared = await f.request(f.path, { expectedVersion: held.version, patch: {
    screening: { ...reviewed.profile.screening, doctorCleared: true, doctorDate: day },
  } }, 200, "PATCH");
  await f.request(f.path + "/reviews", { ...payload, expectedVersion: cleared.version, next: "advance" }, 201);
});

it("长者主动报告后仅重筛不能恢复，跌倒自查、重筛及本次医生同意核齐才恢复", async () => {
  const { f, id } = await seniorReviewFixture();
  const path = "/api/profiles/" + id;
  const day = "2026-11-18"; // 使用跌倒自查生效后的日期，生效前的触发记录免查。
  f.s.setNow(new Date(day + "T06:00:00Z"));
  await f.loginAgain();
  const old = await f.request(path);
  await f.request(path + "/entry-preparation/recheck", { expectedVersion: old.version, recheckTicket: old.recheckTicket });
  const fullScreen = async () => {
    const form = await f.request(path + "/screening");
    const screening = screeningAllNo(f.s.ctx.templates.current().manifest, "a65", day);
    return f.request(path, { expectedVersion: form.version, screeningReviewed: true, patch: { screening } }, 200, "PATCH");
  };
  expect((await fullScreen()).profile.screening.fallReviewPending).toEqual({ date: day, prior: 0 });
  await f.request(path + "/plan-sheet", {}, 422);
  await f.request(path + "/assessments/form?kind=段末", undefined, 422);
  const { form } = await f.request(path + "/assessments/form?kind=触发");
  const fields = form.sections.flatMap((s: any) => s.fields.map((x: any) => x.key));
  expect(fields).toEqual(expect.arrayContaining(["doctorCleared", "companion", "fallRisk.askedOn"]));
  expect(fields.some((x: string) => x.startsWith("tests."))).toBe(false);
  const record = { kind: "触发", date: day, reasons: ["身体变化"], companion: true, doctorCleared: true, doctorDate: day };
  await f.request(path + "/assessments", { record }, 422);
  const oldDay = "2026-11-17";
  await f.request(path + "/assessments", { record: { ...record, doctorDate: oldDay, fallRisk: {
    askedOn: oldDay, general: { fell: false, unsteady: false, fear: false }, needsSupport: false, hardToStand: false, dizzy: false,
    walk4m: { seconds: 3.6, cane: false, siteOk: true, testedOn: oldDay },
    tug: { seconds: 9, cane: false, siteOk: true, chairOk: true, testedOn: oldDay },
  } } }, 422);
  await f.request(path + "/assessments", { record: { ...record, fallRisk: {
    askedOn: day, general: { fell: false, unsteady: false, fear: false }, needsSupport: false, hardToStand: false, dizzy: false,
    walk4m: { seconds: 3.6, cane: false, siteOk: true, testedOn: day },
    tug: { seconds: 9, cane: false, siteOk: true, chairOk: true, testedOn: day },
  } } }, 201);
  expect((await f.request(path)).profile.screening.recheckPending).toBe(true);
  const current = await fullScreen();
  expect(current.profile.screening.fallReviewPending).toBeUndefined();
  await f.request(path + "/plan-sheet", {}, 422);
  await f.request(path, { expectedVersion: current.version, patch: {
    screening: { ...current.profile.screening, doctorCleared: true, doctorDate: day },
  } }, 200, "PATCH");
  await f.request(path + "/plan-sheet", {}, 201);
});

it("长者换版后原机补传跨日事实，丢回执只认原件，收件不续课，身份和健康授权失效后拒收", async () => {
  let revised: TemplatesSnapshot;
  const { f, id } = await seniorReviewFixture(async () => revised);
  const path = "/api/profiles/" + id;
  await f.request(path + "/courses/publish", { week:1, day:"A", confirmedNoFall:true }, 201);
  const { code } = await f.request(path + "/pairing-code", {}, 201);
  const { token } = await f.request("/api/auth/pair", { code }, 201);
  const phone = async (url:string, body?:object, status=200, extra={}) => {
    const response = await f.s.req("/api/mobile/" + url, { token, method: body ? "POST" : "GET",
      headers: { "Content-Type":"application/json","X-YangXia-Calendar":"1","X-YangXia-Receipt":"1",...extra },
      body: body ? JSON.stringify(body) : undefined });
    const data = await response.json();
    expect(response.status, JSON.stringify(data).slice(0,220)).toBe(status);
    return data;
  };
  const row = (await phone("today")).activeCourses.find((a:any)=>!a.variant);
  const event = { ...f.start(row), supervision:"accompanied" };
  const course: Course = row.envelope.course;
  const session = buildSession(course, {startedAt:new Date(date+"T03:00:00Z"),endedAt:new Date(date+"T03:02:00Z"),
    feeling:"正好",symptoms,setsDone:Object.fromEntries(course.blocks.flatMap(b=>b.items).map((_,i)=>[i,0]))});
  const data = { session, startEventId:event.id, idempotencyKey:"original", completed:false,
    courseRecordId:row.id, courseSnapshotHash:row.snapshotHash };
  const snap = f.s.ctx.templates.current();
  revised = { ...snap, templateHash:"1".repeat(64), readProduct:name =>
    snap.readProduct(name)?.replace(/^(## 安全须知.*)$/m, "$1\n[合成换版]") ?? null };
  await f.request("/api/admin/templates/reload",{});
  f.s.setNow(new Date("2026-11-04T00:05:00Z"));
  const now = await phone("today");
  expect(now.activeCourses).toEqual([]);
  expect(now.dayState).toBeNull();
  expect(now.scheduleNotice).toBeUndefined();
  for (const [endpoint,body,kind,requestId] of [
    ["day-events",{event,offline:true},"day",event.id],["sessions",data,"session","original"]
  ] as const) {
    for (const status of [201,200]) {
      const reply = await phone(endpoint,body,status);
      expect(reply).toMatchObject({ ok:true, status:status===201?"accepted":"duplicate", receiptOnly:true,
        receiptProfileId:id, receiptKind:kind, receiptRequestId:requestId, canCollectDayEvents:true,
        readiness:null, activeCourseRecordIds:[], dayState:{ date:"2026-11-04",recheckOn:"2026-11-04",
          calendar:{assignments:[],resumedPauseIds:[]} } });
      expect(reply.dayState.calendar).not.toHaveProperty("todayHint");
      expect(reply.receiptStartEventId).toBe(kind==="day"?undefined:event.id);
    }
    expect((await phone(endpoint,body,200,{"X-YangXia-Receipt":"0"})).receiptOnly).toBeUndefined();
    expect((await phone(endpoint,body,409,{"X-YangXia-Grant":"old"})).code).toBe("GRANT_CHANGED");
  }
  for (const change of [{startEventId:"other"},{startEventId:undefined},{courseSnapshotHash:"other"},
    {idempotencyKey:"another"}, {session:{...session, endedAt:date+"T03:03:00Z"}},
    {session:{...session,symptoms:{...symptoms,pain:true}}}]) {
    expect((await phone("sessions",{...data,...change},409)).code).toBe("SESSION_RECEIPT_MISMATCH");
  }
  expect(f.db.prepare("SELECT count(*) AS n FROM workout_sessions WHERE profile_id=?").get(id)?.n).toBe(1);
  expect(f.db.prepare("SELECT count(*) AS n FROM day_events WHERE profile_id=?").get(id)?.n).toBe(1);
  f.db.prepare("UPDATE consents SET version='H0' WHERE profile_id=? AND kind='健康信息'").run(id);
  expect((await phone("sessions",data,409)).code).toBe("CONSENT_REQUIRED");
  expect((await phone("day-events",{event,offline:true},409)).code).toBe("CONSENT_REQUIRED");
});

it("旧库只有练习记了头晕，启动重核撤课并要求更正，不能沿用少报次数做段末结论", async () => {
  const { f, id } = await seniorReviewFixture();
  const path = "/api/profiles/" + id;
  await f.request(path + "/courses/publish", { week: 1, day: "A", confirmedNoFall: true }, 201);
  const row = (await f.request("/api/mobile/today?profileId=" + id)).activeCourses[0];
  const review = { startDate: date, week: 1, reviewMd: DECLARATION, reviewJson: {
    trainings: 0, symptoms: true, falls: 0, nearFalls: 0, dizzy: 0, moves: [], habits: { 散步: 0, 放松: 0 },
  }};
  await f.request(path + "/reviews", review, 201);
  // 模拟升级前已存在的练后不适。没有当天事件，也没有完成任何一组。
  const course: Course = row.envelope.course;
  const session = buildSession(course, {
    startedAt: new Date(date + "T03:00Z"), endedAt: new Date(date + "T03:01Z"), feeling: "正好",
    symptoms: { ...symptoms, dizzy: true }, setsDone: Object.fromEntries(course.blocks.flatMap(b => b.items).map((_,i) => [i,0])),
  });
  f.db.prepare(`INSERT INTO workout_sessions(id,profile_id,course_id,started_at,has_symptoms,session_json,created_at,updated_at)
    VALUES('old',?,?,?,1,?,?,?)`).run(id, course.id, String(session.startedAt), JSON.stringify(session), date, date);
  const t = f.s.ctx.templates.current(), now = f.s.ctx.now();
  const b = loadProfileState(f.db, id).bundle;
  expect(inspectEndSummary(b, t, "段末", { now })).toBeNull();
  expect(evaluateAssessment(b, t, "段末", { name: "段末", raw: {} }, { now }).error).toContain("少记");
  expect(f.s.ctx.templates.recheckAll(f.db, now).coursesInvalidated).toBeGreaterThan(0);
  expect(f.db.prepare("SELECT invalidated_reason FROM courses WHERE id=?").get(row.id)?.invalidated_reason).toContain("少记");
  const form = await f.request(path + "/reviews/form", {});
  expect(form.evidence.dizzy).toBe(1);
  const old = { ...review, expectedVersion: form.version };
  expect(await f.request(path + "/reviews", old, 422)).toMatchObject({
    code: "REVIEW_EVIDENCE", message: expect.stringMatching(/摔倒、差点摔倒或头晕.*次数不能少于已有记录.*核对原记录/),
  });
  const corrected = { ...old, reviewJson: { ...old.reviewJson, dizzy: 1 } };
  expect(await f.request(path + "/reviews", corrected, 409)).toMatchObject({
    code: "REVIEW_CONFIRM_REQUIRED", message: expect.stringMatching(/预览更正.*修改前后.*后续影响.*单独确认/),
  });
  expect((await f.request(path + "/reviews/form", {})).saved.record.dizzy).toBe(0);
  const { preview } = await f.request(path + "/reviews", { ...corrected, preview: true });
  await f.request(path + "/reviews", { ...corrected, confirmation: preview.confirmation }, 201);
  expect((await f.request(path + "/reviews/form", {})).saved.record.dizzy).toBe(1);
});

it.each([false, true])("核对摔倒报告时先保留真实发生日期，再要求更正已存复盘。关联已有评估为 %s", async existing => {
  const { f, profile, id } = await seniorReviewFixture();
  const path = "/api/profiles/" + id, actual = "2026-11-03", assessed = "2026-11-04";
  f.s.setNow(new Date(assessed + "T06:00Z"));
  const check = async () => f.request(path + "/schedule/check", {
    expectedVersion: (await f.request(path)).version, day: "A",
  });
  const report = () => f.request("/api/mobile/day-events", { profileId: id, event: { ...stop, id: "fall", date: assessed, fall: "fall" } }, 201);
  await f.request(path + "/reviews", {
    startDate: date, week: 1, reviewMd: DECLARATION, reviewJson: {
      trainings: 0, symptoms: false, falls: 0, nearFalls: 0, dizzy: 0, moves: [], habits: { 散步: 0, 放松: 0 },
    },
  }, 201);
  if (!existing) {
    await report();
    const first = await check();
    expect(first.items).toContainEqual(expect.objectContaining({ code: "DAY_FALL", level: "stop", target: "screening", reason: "重筛" }));
    expect(first.items.some((x: any) => x.target === "assess")).toBe(false);
  }
  const screening = { ...profile.screening, answers: profile.screening.answers.map(a => ({ item: a.item, answer: String(a.answer) })) };
  screening.date = screening.doctorDate = assessed;
  screening.answers.find(a => a.item.includes("最近一年摔倒过"))!.answer = "是";
  await f.request(path, { patch: { screening } }, 200, "PATCH");
  const skipped = { result: "按规则不测", reason: "跌倒过" };
  const record = {
    kind: "触发", date: assessed, reasons: ["摔倒"], eventDate: actual, doctorCleared: true, doctorDate: assessed,
    fallRisk: {
      askedOn: assessed, general: { fell: true, unsteady: false, fear: false }, needsSupport: false, hardToStand: false, dizzy: false,
      severity: { twoPlus: false, medical: false, helpUp: false, syncope: false },
      frail: { fatigue: false, stairs: false, walk: false, illness: false, weightLoss: false }, walk4m: skipped, tug: skipped,
    },
    fallRiskSeen: true, official: { date: assessed, afterFall: true }, tests: [],
  };
  const saved = existing && await f.request(path + "/assessments", { record }, 201);
  if (existing) await report();
  const pending = await check();
  expect(pending.items).toContainEqual(expect.objectContaining({ code: "DAY_FALL", target: "assess", kind: "触发", reason: "摔倒" }));
  expect(pending.items.some((x: any) => x.target === "screening")).toBe(false);
  const linked = existing
    ? await f.request(path + "/assessments/link", { expectedVersion: pending.version, assessmentId: saved.id, dayEventIds: ["fall"] })
    : await f.request(path + "/assessments", { record: { ...record, dayEventIds: ["fall"] } }, 201);
  expect(linked.reviewRequired).toBe(true);
  expect((await check()).items.some((x: any) => x.code === "DAY_FALL" || x.target === "screening")).toBe(false);
  const old = await f.request(path + "/reviews/form", { focusConflict: true });
  expect(old).toMatchObject({ focus: date, evidence: { falls: 1 }, saved: { record: { falls: 0 } } });
  expect((await f.request(path)).hasConflict).toBe(true);
  const revision = { expectedVersion: old.version, startDate: date, week: 1, reviewMd: DECLARATION, reviewJson: { ...old.saved.record, falls: 1 } };
  const { preview } = await f.request(path + "/reviews", { ...revision, preview: true });
  await f.request(path + "/reviews", { ...revision, confirmation: preview.confirmation }, 201);
  expect((await f.request(path)).hasConflict).toBe(false);
});

describe("当地时间线和分次发布",()=>{
  const formal=(d:string,day:string)=>({date:d,kind:"formal",day,start:"15:00",end:"17:00"});
  const lunch={date,kind:"recovery",relaxId:"lunch",start:"12:30",end:"12:45"};
  const walk={date,kind:"recovery",relaxId:"walk",start:"20:00",end:"20:15"};
  const event={schema:DAY_FORMAT,date,symptoms,decision:"照常"};
  function calendar(f:Awaited<ReturnType<typeof fixture>>,id=f.id) {
    const path="/api/profiles/"+id;
    const read=()=>f.request(path+"/schedule");
    const edit=async(action:string,entries?:object[],status=200,extra:object={})=>{
      const current=await read();
      return f.request(path+"/calendar",{date:current.date,expectedVersion:current.version,templateHash:current.templateHash,action,entries,...extra},status);
    };
    return {read,edit};
  }

  it("研究课无法混入发布或活动记录，原午间散步、草稿和主课不被整批清掉", async () => {
    const f = await fixture(false, true);
    const { read, edit } = calendar(f);
    const tomorrow = "2026-11-03";
    await edit("publish", [lunch, formal(tomorrow, "A")], 200, { pilotRevision: 1 });
    await edit("save", [lunch, { ...walk, end: "20:20" }]);
    const before = await read();
    const { published, drafts } = before.calendar;
    expect(published).toMatchObject([{ relaxId: "lunch" }, { day: "A" }]);
    expect(drafts).toHaveLength(2);
    for (const key of ["steady-walk", "flexibility"]) {
      const slot = { date, start: "15:00", end: "17:00" };
      for (const action of ["save", "publish"]) {
        const change = (item: object, status: number) =>
          edit(action, [{ date: tomorrow, kind: "empty" }, lunch, { ...slot, ...item }], status, { pilotRevision: 1, confirmReplace: true });
        expect((await change({ kind: "elective", electiveId: key }, 400)).code).toBe("INVALID_REQUEST");
        expect((await change({ kind: "recovery", relaxId: key }, 422)).code).toBe("CALENDAR_BLOCKED");
        expect((await change({ kind: "formal", day: key }, 422)).code).toBe("CALENDAR_BLOCKED");
      }
      expect((await f.post({ ...event, id: "noon", recoveryAssignmentId: published[0].id, electiveId: key }, 422, true)).code)
        .toBe("DAY_EVENT_INVALID");
      expect(await read()).toMatchObject({ version: before.version, calendar: { published, drafts, recoveryCompleted: 0, completed: 0 } });
    }
    await f.post({ ...event, id: "noon", recoveryAssignmentId: published[0].id });
    expect((await read()).calendar).toMatchObject({ recoveryCompleted: 1, completed: 0 });
  });

  it("旧端跨日重登后只有新版主课，无法取得当天缓存时可核实昨天的原件与重传，不能续课", async () => {
    const f = await speechFixture();
    const { edit } = calendar(f);
    const nextDate = "2026-11-03";
    await f.reload(false);
    await edit("publish",[formal(date,"A")],200,{pilotRevision:1,confirmReplace:true});
    const row = (await f.legacy("today")).activeCourses.find((a:any) => !a.variant);
    const start = f.start(row);
    await f.legacy("day-events",201,{ event:start });
    const course: Course = row.envelope.course;
    const session = buildSession(course, { startedAt:new Date(date+"T07:00Z"), endedAt:new Date(date+"T07:25Z"),
      feeling:"正好", symptoms, setsDone:Object.fromEntries(course.blocks.flatMap(b=>b.items).map((i,n)=>[n,i.sets!])) });
    const payload = { session, courseRecordId:row.id, courseSnapshotHash:row.snapshotHash, startEventId:start.id,
      idempotencyKey:"yesterday", completed:true };
    // 按档案时区跨日。昨天已开练，另有未传的日事件和练习，重登时没有今天的缓存。
    f.s.setNow(new Date(date+"T16:05Z"));
    await f.reload(true);
    await edit("publish",[formal(nextDate,"B")],200,{pilotRevision:1,confirmReplace:true});
    await f.relogin();
    await f.legacy("today",426);
    for (const [endpoint,body,kind,key] of [
      ["day-events",{event:activity,offline:true},"day",activity.id],["sessions",payload,"session",payload.idempotencyKey]
    ] as const) {
      for (const status of [201,200]) {
        const reply = await f.legacy(endpoint,status,body);
        // 旧端 matchesUpload 和 DayLedger.ack 在无缓存时仍逐项核实原请求、时区和当天限制。
        expect(reply.receiptOnly).toBe(true);
        expect(reply.profileVersion).toBeGreaterThan(0);
        expect(reply).toMatchObject({ ok:true, status:status===201?"accepted":"duplicate", serverNow:f.s.getNow().toISOString(),
          receiptKind:kind, receiptProfileId:f.id, receiptRequestId:key, canCollectDayEvents:true,
          readiness:null, activeCourseRecordIds:[], screeningRequired:false, timezone:"Asia/Shanghai",
          dayState:{ date:nextDate, recheckOn:nextDate, halfReminder:false, conflict:false, conflictIds:[], proofIds:[],
            medicalIds:[], fallIds:[], closedStartIds:[], completedStartIds:[],
            calendar:{managed:true,paused:false,assignments:[],resumedPauseIds:[]} } });
        expect(reply.dayState.calendar).not.toHaveProperty("canManage");
        if (kind==="session") expect(reply.id).toBeTruthy();
        expect(reply.receiptStartEventId).toBe(kind==="day"?undefined:start.id);
      }
      expect((await f.legacy(endpoint,200,body,{"X-YangXia-Receipt":"0"})).receiptOnly).toBeUndefined();
      expect((await f.legacy(endpoint,409,body,{"X-YangXia-Grant":"old"})).code).toBe("GRANT_CHANGED");
    }
    expect((await f.legacy("day-events",409,{event:{...activity,minutes:25},offline:true})).code).toBe("DAY_EVENT_CHANGED");
    expect((await f.legacy("sessions",409,{...payload,startEventId:"other"})).code).toBe("SESSION_RECEIPT_MISMATCH");
    expect(f.db.prepare("SELECT count(*) AS n FROM day_events WHERE profile_id=?").get(f.id)?.n).toBe(2);
    expect(f.db.prepare("SELECT count(*) AS n FROM workout_sessions WHERE profile_id=?").get(f.id)?.n).toBe(1);
    await f.legacy("today",426);
  });

  it("新版播报不阻挡本日独立活动。旧端保留训练日原时段和午间原号，单独收下活动完成", async () => {
    const f = await speechFixture();
    const { edit } = calendar(f);
    await edit("publish",[formal(date,"A"),lunch],200,{pilotRevision:1,confirmReplace:true});
    const assigned = (await f.get()).dayState.calendar.assignments;
    const noon = assigned.find((a:any)=>a.kind==="recovery");
    const old = await f.legacy("today");
    expect(old.dayState.calendar.assignments).toEqual(assigned);
    expect(old.activeCourses).toEqual([]);
    expect(old.activeCourseRecordIds).toEqual([]);
    expect(old.message).toContain("更新");
    const received = await f.legacy("day-events",201,{ event:activity, offline:true });
    expect(received.receiptOnly).toBeUndefined();
    expect(received.dayState.calendar.assignments).toEqual(assigned);
    expect((await f.legacy("day-events",200,{activityAction:{action:"start",assignmentId:noon.id,
      date,expectedVersion:received.profileVersion}})).activeCourseRecordIds).toEqual([]);
    const completed = await f.legacy("day-events",201,{event:{...event,id:"noon",recoveryAssignmentId:noon.id}});
    expect(completed.activeCourseRecordIds).toEqual([]);
    expect(completed.dayState.calendar.assignments).toContainEqual(expect.objectContaining({id:noon.id,completed:true}));
    expect((await f.legacy("today",426)).code).toBe("UPGRADE_REQUIRED");
    expect((await f.get()).dayState.calendar.assignments).toContainEqual(expect.objectContaining({id:noon.id,completed:true}));
  });

  it("预排新版课不提前拦住今天。到当天再提醒更新", async () => {
    const f = await speechFixture();
    const { edit } = calendar(f);
    const nextDate = "2026-11-03";
    await edit("publish",[formal(nextDate,"A")],200,{pilotRevision:1,confirmReplace:true});
    const appointment = (await f.get()).dayState.calendar.assignments[0];
    expect(appointment.date).toBe(nextDate);
    expect(await f.legacy("today")).toMatchObject({ activeCourses:[], dayState:{calendar:{assignments:[appointment]}} });
    f.s.setNow(new Date(nextDate+"T03:00Z"));
    expect((await f.legacy("today",426)).code).toBe("UPGRADE_REQUIRED");
  });

  it("周课表换配套模板仍须核日期安排，不能因沿用旧播报格式而继承失效批次", async () => {
    const f = await speechFixture();
    const { edit } = calendar(f);
    await f.reload(false);
    await edit("publish",[formal(date,"A")],200,{pilotRevision:1,confirmReplace:true});
    const old = await f.legacy("today");
    expect(old.activeCourses.length).toBeGreaterThan(0);
    expect((await f.reload(true)).coursesInvalidated).toBe(old.activeCourses.length);
    for (const today of [await f.get(), await f.legacy("today")]) {
      expect(today.activeCourses).toEqual([]);
      expect(today.dayState.calendar.assignments).toEqual([]);
      expect(today.invalidatedCourses).toContainEqual(expect.objectContaining({id:old.activeCourses[0].id}));
    }
  });

  async function mobilePilot(f: Awaited<ReturnType<typeof fixture>>) {
    const headers={"Content-Type":"application/json","X-YangXia-Calendar":"1","X-YangXia-Activities":"1"};
    const r=await f.s.req("/api/auth/login",{method:"POST",headers,body:JSON.stringify({
      username:"admin",password:"AdminPassword123",kind:"mobile_account"
    })});
    const {token}=await r.json();
    expect(token).toBeTruthy();
    async function act(assignmentId:string, action:string, status=200, version?:number) {
      const expectedVersion=version??(await f.request(f.path)).version;
      const reply=await f.s.req("/api/mobile/day-events",{method:"POST",token,headers,body:JSON.stringify({
        profileId:f.id,activityAction:{expectedVersion,date,assignmentId,action},
      })});
      const data=await reply.json();
      expect(reply.status,JSON.stringify(data).slice(0,130)).toBe(status);
      return data;
    }
    async function submit(event:object, status=201) {
      const response=await f.s.req("/api/mobile/day-events",{method:"POST",token,headers,
        body:JSON.stringify({profileId:f.id,event})});
      const body=await response.json();
      expect(response.status,JSON.stringify(body).slice(0,120)).toBe(status);
    }
    const today=async (as=token)=>{
      const response=await f.s.req("/api/mobile/today?profileId="+f.id,{token:as,headers});
      expect(response.status).toBe(200);
      return response.json();
    };
    return Object.assign(act,{submit,today,token});
  }

  it("网页只读展示原居家拉伸，两套用量不串用，不在手机或其他成品的管理预览里借用", async () => {
    const f = await fixture(false, true);
    const { read } = calendar(f);
    const before = await read();
    const spec = f.s.ctx.templates.current().rules!.readiness!.byProduct["18-39岁-居家版"];
    expect(before.calendar.stretchGuides).toEqual({ rest: spec.stretches!.rest, A: spec.stretches!.A });
    const { rest, A } = structuredClone(spec.stretches!);
    expect(verifiedStretchGuides({rest, A}, false)).toEqual({ A });
    rest.steps[2].breathing = "同名、同一时长，回位指引已变";
    expect(verifiedStretchGuides({rest, A}, true)).toEqual({ A });
    A.notes.pop();
    expect(verifiedStretchGuides({rest, A}, true)).toBeUndefined();
    expect((await read()).version).toBe(before.version);
    expect((await read()).calendar.published).toEqual([]);
    const act = await mobilePilot(f);
    const schedule = await f.s.req(f.path + "/schedule", { token: act.token });
    expect(schedule.status).toBe(200);
    expect(await schedule.json()).not.toHaveProperty("calendar.stretchGuides");
    expect((await act.today()).dayState.calendar).not.toHaveProperty("stretchGuides");
  });

  it.each(["skip", "complete"])("拉伸重新打开 · 同设备原编号只开始一次，退出后按实际结果 %s", async action => {
    const f = await fixture(false, true), act = await mobilePilot(f), other = await mobilePilot(f);
    const { read, edit } = calendar(f);
    await edit("publish", [lunch, { ...walk, end:"20:20", relaxId:"stretch" }]);
    const [noon, slot] = (await read()).calendar.published;
    await act(slot.id, "start");
    const started = await read();
    await act(slot.id, "start");
    await other(slot.id, "start", 409);
    await other(slot.id, "skip", 409);
    const reopened = await read();
    expect(reopened.version).toBe(started.version);
    expect(reopened.calendar).toMatchObject({ completed:0, recoveryCompleted:0,
      published:[noon, {id:slot.id, activityState:"started"}] });
    if (action === "skip") await act(slot.id, "skip");
    else {
      const done = { ...event, id:"only-stretch", recoveryAssignmentId:slot.id };
      await act.submit(done);
      await act.submit(done, 200);
    }
    await act(slot.id, "start", 409);
    expect((await read()).calendar).toMatchObject({ completed:0, recoveryCompleted:action === "skip" ? 0 : 1,
      published:[noon, { id:slot.id, ...(action === "skip" ? {activityState:"skipped"} : {completed:true}) }] });
  });

  it.each([true,false])("试点 %s · 只替换未开始课，午间编号与事实保留，旧端、超时及错误时段不放行",async bw=>{
    const f=await fixture(bw,true), act=await mobilePilot(f);
    const {read,edit}=calendar(f);
    const a=formal(date,"A");
    const replace={pilotRevision:1,confirmReplace:true};
    await edit("publish",[a,lunch,walk],200,replace);
    if (bw) expect((await read()).calendar).not.toHaveProperty("stretchGuides");
    const [noon,lesson,late]=(await read()).calendar.published;
    const changed={...walk,start:"19:00",end:"19:30"};
    await edit("publish",[a,lunch,changed],200,replace);
    const after=(await read()).calendar.published;
    expect(after[0].id).toBe(noon.id);
    expect(after[1].id).toBe(lesson.id);
    expect(after[1].batchId).toBe(lesson.batchId);
    expect(after[2].id).not.toBe(late.id);
    await act(late.id,"skip",409);
    await act(noon.id,"start");
    await act(lesson.id,"handoff",409);
    await edit("publish",[a,lunch,walk],422,replace);
    await act.submit({...event,id:"too-soon",recoveryAssignmentId:after[2].id},409);
    const another=await mobilePilot(f);
    await another.submit({...event,id:"wrong-device",recoveryAssignmentId:noon.id},409);
    await act.submit({...event,id:"lunch",recoveryAssignmentId:noon.id});
    await another(lesson.id,"handoff",409);
    expect((await read()).calendar.locked).toContain(date);
    const later=formal("2026-11-04","A");
    await act(lesson.id,"handoff");
    const ready=(await read()).calendar;
    expect(ready.protectedActivities).toContain(noon.id);
    expect(ready.locked).not.toContain(date);
    expect(ready.millisecondsUntilRefresh).toBe(600000);
    await edit("publish",[lunch,changed,later],422,{confirmReplace:true});
    await edit("publish",[changed,later],422,replace);
    await edit("publish",[lunch,walk,later],422,replace);
    expect((await read()).calendar.published[1].id).toBe(lesson.id);
    f.s.setNow(new Date(date+"T06:11:00Z"));
    expect((await read()).calendar.locked).toContain(date);
    await edit("publish",[lunch,changed,later],422,replace);
    await act(lesson.id,"handoff");
    await edit("publish",[lunch,changed,later],200,replace);
    const moved=(await read()).calendar;
    expect(moved.published.map((x:any)=>[x.date,x.day??x.relaxId])).toEqual([[date,"lunch"],[date,"walk"],[later.date,"A"]]);
    expect(moved.published[0]).toMatchObject({id:noon.id,completed:true});
    expect(moved.recoveryCompleted).toBe(1);
    expect(moved.completed).toBe(0);
    await act(lesson.id,"handoff",409);
  });

  it("试点仅活动日完成一项后，原设备仍可核对另一项。本周建议不带完成信息",async()=>{
    const f=await fixture(true,true), act=await mobilePilot(f);
    const {read,edit}=calendar(f);
    await edit("publish",[lunch,{...walk,end:"20:30"}]);
    const [noon,late]=(await read()).calendar.published;
    await act.submit({...event,id:"noon",recoveryAssignmentId:noon.id});
    const replace={pilotRevision:1,confirmReplace:true};
    const updated={...walk,start:"19:00",end:"19:30"};
    await edit("publish",[lunch,updated],422,replace);
    await act(late.id,"handoff");
    await edit("publish",[lunch,updated],200,replace);
    const day=(await read()).calendar;
    expect(day.published[0]).toMatchObject({id:noon.id,completed:true});
    expect(day.published[1].id).not.toBe(late.id);
    expect(day.currentWeekActivities).toBeUndefined();
    await act(day.published[1].id,"handoff");
    await edit("save",[lunch,updated],200,replace);
    await act(day.published[1].id,"skip");
    f.s.setNow(new Date("2026-11-07T10:00:00Z"));
    expect((await read()).calendar.currentWeekActivities).toEqual([lunch]);
  });

  it("复盘分列午晚原安排，不把草稿、开始或中止算作完成，补传同号只算一次", async () => {
    const f=await fixture(false,true), act=await mobilePilot(f);
    const {read,edit}=calendar(f);
    const evening={...walk,end:"20:20",relaxId:"mindful"};
    const review=async()=> (await f.request(f.path+"/reviews/form",{})).calendar;
    await edit("save",[lunch,evening]);
    expect((await review()).activities).toBeUndefined();
    await edit("publish",[lunch,evening]);
    const [noon,late]=(await read()).calendar.published;
    const expected=[lunch,evening].map(({kind,...e})=>({...e,status:"scheduled"}));
    expect((await review()).activities).toEqual(expected);
    const mobileForm=await f.s.req(f.path+"/reviews/form",{method:"POST",token:act.token,
      headers:{"Content-Type":"application/json"},body:"{}"});
    expect(mobileForm.status).toBe(200);
    const mobileCalendar = (await mobileForm.json()).calendar;
    expect(mobileCalendar.managed).toBe(true);
    expect(mobileCalendar).not.toHaveProperty("activities");
    const done={...event,id:"once-only",recoveryAssignmentId:noon.id};
    await act.submit(done);
    await act.submit(done,200);
    await act(late.id,"start");
    expected[0].status="completed";expected[1].status="started";
    expect((await review()).activities).toEqual(expected);
    await act(late.id,"skip");
    expected[1].status="skipped";
    const after=await review();
    expect(after.activities).toEqual(expected);
    expect(after).toMatchObject({recoveryCompleted:1,completed:0});
    expect((await read()).calendar.locked).toContain(date);
    await act(late.id,"handoff",409);
  });

  async function replay(f: Awaited<ReturnType<typeof fixture>>, token:string, event:object, status=201) {
    const response=await f.s.req("/api/mobile/day-events",{method:"POST",token,
      headers:{"Content-Type":"application/json","X-YangXia-Calendar":"1","X-YangXia-Activities":"1"},
      body:JSON.stringify({profileId:f.id,event,offline:true})});
    const body=await response.json();
    expect(response.status,JSON.stringify(body).slice(0,120)).toBe(status);
    return body;
  }

  it("跨日后不再办理昨天的退出，原机补传全身拉伸不核销今天的同名活动", async () => {
    const f = await fixture(false, true), act = await mobilePilot(f);
    const { read, edit } = calendar(f);
    const rest = { ...walk, end:"20:20", relaxId:"stretch" };
    const tomorrow = "2026-11-03";
    await edit("publish", [rest, { ...rest, date:tomorrow }]);
    const [original, next] = (await read()).calendar.published;
    await act(original.id, "start");
    f.s.setNow(new Date(tomorrow + "T01:00Z"));
    await act(original.id, "start", 409);
    await act(original.id, "skip", 409);
    const done = { ...event, id:"previous-stretch", recoveryAssignmentId:original.id };
    await replay(f, act.token, done);
    await replay(f, act.token, done, 200);
    expect((await read()).calendar).toMatchObject({ published:[next], completed:0, recoveryCompleted:1 });
  });

  it("午间开始回执丢失，原机补传晚间完成只计一次，午间仍须本人结束",async()=>{
    const f=await fixture(false,true), act=await mobilePilot(f);
    const {read,edit}=calendar(f);
    const evening={...walk,end:"20:20",relaxId:"mindful"};
    const review=async()=> (await f.request(f.path+"/reviews/form",{startDate:date})).calendar;
    await edit("publish",[lunch,evening]);
    const [noon,late]=(await read()).calendar.published;
    // 手机没拿到午间开始回执，晚间用原课表离线完成。在线仍须先处理午间。
    await act(noon.id,"start");
    f.s.setNow(new Date(date+"T12:25Z"));
    const done={...event,id:"evening-saved",recoveryAssignmentId:late.id};
    await act(late.id,"start",409);
    await act.submit(done,409);
    const assignments=[{id:noon.id,activityState:"started",completed:false},{id:late.id,completed:true}];
    const received=await replay(f,act.token,done);
    expect(received).toMatchObject({status:"accepted",dayState:{calendar:{assignments}}});
    expect(await replay(f,act.token,done,200)).toMatchObject({
      status:"duplicate",profileVersion:received.profileVersion,dayState:{calendar:{assignments}},
    });
    const current=(await read()).calendar;
    expect(current).toMatchObject({published:assignments,recoveryCompleted:1,completed:0});
    expect(current.locked).toContain(date);
    const activities=[{relaxId:"lunch",status:"started"},{relaxId:"mindful",status:"completed"}];
    expect(await review()).toMatchObject({activities,recoveryCompleted:1,completed:0});
    await act(noon.id,"skip");
    expect((await replay(f,act.token,done,200)).status).toBe("duplicate");
    await act(late.id,"start",409);
    await act(late.id,"skip",409);
    await act.submit({...done,id:"repeat-evening"},409);
    await edit("publish",[lunch,{...evening,start:"19:30"}],422,{pilotRevision:1,confirmReplace:true});
    activities[0].status="skipped";
    expect(await review()).toMatchObject({activities,recoveryCompleted:1,completed:0});
  });

  it.each(["另一登录","绑定机","当天停练","已跳过","重发前旧编号"])("午间仍在进行，%s 的晚间补传留存但不计完成",async mode=>{
    const f=await fixture(false,true), act=await mobilePilot(f);
    const {read,edit}=calendar(f);
    const evening={...walk,end:"20:20",relaxId:"mindful"};
    await edit("publish",[lunch,evening]);
    const [noon,late]=(await read()).calendar.published;
    let token=act.token;
    if(mode==="另一登录") token=(await mobilePilot(f)).token;
    if(mode==="绑定机") {
      const {code}=await f.request(f.path+"/pairing-code",{},201);
      token=(await f.request("/api/auth/pair",{code},201)).token;
    }
    if(mode==="重发前旧编号") {
      await edit("publish",[lunch,{...evening,start:"19:30"}],200,{pilotRevision:1,confirmReplace:true});
      expect((await read()).calendar.published[1].id).not.toBe(late.id);
    }
    await act(noon.id,"start");
    if(mode==="当天停练") await act.submit(stop);
    if(mode==="已跳过") await act(late.id,"skip");
    f.s.setNow(new Date(date+"T12:25Z"));
    const done={...event,id:"late-unmatched",recoveryAssignmentId:late.id};
    expect((await replay(f,token,done)).status).toBe("accepted");
    expect((await replay(f,token,done,200)).status).toBe("duplicate");
    expect((await f.request(f.path+"/reviews/form",{})).calendar).toMatchObject({
      activities:[{relaxId:"lunch",status:"started"},{relaxId:"mindful",status:mode==="已跳过"?"skipped":"scheduled"}],
      recoveryCompleted:0,completed:0,
    });
  });

  it("午间未结束时原机不能在线开正式课，离线补传开练仍需核对冲突",async()=>{
    const f=await fixture(false,true), act=await mobilePilot(f);
    const {read,edit}=calendar(f);
    await edit("publish",[lunch,formal(date,"A")]);
    const [noon]=(await read()).calendar.published;
    const row=(await act.today()).activeCourses.find((r:any)=>!r.variant && r.part===1);
    await act(noon.id,"start");
    const start=f.start(row,"formal-start");
    await act.submit(start,409);
    expect((await replay(f,act.token,start)).dayState).toMatchObject({
      conflict:true,conflictIds:[start.id],blocked:true,
    });
    expect((await read()).calendar).toMatchObject({recoveryCompleted:0,completed:0});
  });

  it("改剩余项的窗口按原机这次同步计时，刷新不续期",async()=>{
    const f=await fixture(false,true), act=await mobilePilot(f);
    const {read,edit}=calendar(f);
    await edit("publish",[lunch,{...walk,end:"20:20"}]);
    const [first,last]=(await read()).calendar.published;
    await act(first.id,"skip");
    await act(last.id,"handoff");
    const start=f.s.getNow().getTime();
    f.s.setNow(new Date(start+599999));
    const before=(await read()).calendar;
    expect(before.locked).not.toContain(date);
    expect(before.millisecondsUntilRefresh).toBe(1);
    f.s.setNow(new Date(start+600000));
    expect((await read()).calendar.locked).toContain(date);
    await edit("publish",[lunch,{...walk,start:"20:15",end:"20:35"}],422,{pilotRevision:1,confirmReplace:true});
    expect((await read()).calendar.published.map((e:any)=>e.id)).toEqual([first.id,last.id]);
  });

  it("试点病后首课可先存整周时段，发布前必须明确选择半量",async()=>{
    const f=await fixture(true,true);
    const {read,edit}=calendar(f);
    await f.post({...event,id:"ill",decision:"生病停练",recovery:"adult"});
    f.s.setNow(new Date("2026-11-05T03:00:00Z"));
    const rows=[formal("2026-11-05","C"),formal("2026-11-07","D")];
    expect((await read()).calendar.allowInitialHalfToday).toBe(true);
    await edit("save",rows,200,{pilotRevision:1});
    expect((await read()).calendar.drafts).toEqual(rows);
    await edit("publish",rows,422,{pilotRevision:1});
    expect((await read()).calendar.published).toEqual([]);
    await edit("publish",rows.map(e=>({...e,half:true})),200,{pilotRevision:1});
  });

  it("试点半量课没有允许的精简版时不能改日",async()=>{
    const f=await fixture(true,true), act=await mobilePilot(f);
    const {read,edit}=calendar(f);
    await edit("publish",[{...formal(date,"A"),half:true}]);
    const lesson=(await read()).calendar.published[0];
    await f.post({...event,id:"short",decision:"精简版",allowedVariants:["short"]});
    expect((await read()).calendar.movingTodayBlocked).toBe(true);
    await act(lesson.id,"handoff",409);
    await edit("publish",[{date,kind:"empty"},formal("2026-11-04","A")],422,{pilotRevision:1,confirmReplace:true});
  });

  it("试点完成正式课后改为非训练日，不认领后续活动，离线补报保留事实",async()=>{
    const f=await fixture(true,true), act=await mobilePilot(f);
    const {read,edit}=calendar(f);
    await edit("publish",[formal(date,"A"),{...walk,end:"20:30"}]);
    const initial=await f.get();
    const late=initial.dayState.calendar.assignments[1];
    const parts=initial.activeCourses.filter((c:any)=>!c.variant).sort((a:any,b:any)=>a.part-b.part);
    for (const first of parts) {
      const key="start-"+first.part;
      await f.post(f.start(first,key));
      await f.save(first,key);
    }
    const decision="按非训练日过";
    await f.post({...event,id:"rest",decision,allowedRelax:["walk"]});
    await act(late.id,"start",409);
    const done={...event,id:"after",decision,recoveryAssignmentId:late.id};
    await f.post(done,409);
    await f.post(done,201,true);
    expect((await read()).calendar.recoveryCompleted).toBe(0);
  });

  it("非训练日不能用原日期留空和另一天重发的组合挪课",async()=>{
    const f=await fixture(true,true);
    const {read,edit}=calendar(f);
    await edit("publish",[formal(date,"A")]);
    await f.post({...event,id:"rest",decision:"按非训练日过",allowedRelax:["walk"]});
    await edit("publish",[{date,kind:"empty"},formal("2026-11-04","A")],422,{pilotRevision:1,confirmReplace:true});
    expect((await read()).calendar.published[0].date).toBe(date);
  });

  it("单次跳过不算完成，旧快照不能操作，补传旧事实不认领新安排",async()=>{
    const f=await fixture(true,true), act=await mobilePilot(f);
    const {read,edit}=calendar(f);
    await edit("publish",[formal(date,"A"),lunch,walk]);
    const first=await read();
    const [noon,lesson,late]=first.calendar.published;
    const skipped=await act(noon.id,"skip");
    expect(skipped.dayState.calendar.assignments[0].activityState).toBe("skipped");
    await act(late.id,"start",409,first.version);
    const legacy=await f.post({...event,id:"late-lunch",recoveryAssignmentId:noon.id},201,true);
    expect(legacy).toMatchObject({readiness:null,activeCourseRecordIds:[],dayState:{recheckOn:date}});
    const day=(await read()).calendar;
    expect(day.recoveryCompleted).toBe(0);
    expect(day.published[1].id).toBe(lesson.id);
    expect(day.published[2].activityState).toBeUndefined();
    const old=await f.s.req("/api/mobile/today?profileId="+f.id,{cookie:f.cookie,headers:{"X-YangXia-Calendar":"1"}});
    expect(old.status).toBe(426);
  });

  it.each(["未开始","已跳过","进行中","已完成"])("换版后午餐活动%s，管理账号和绑定手机的重发提示须与网页锁定一致", async mode=>{
    let next: TemplatesSnapshot;
    const f=await fixture(true,true,async()=>next);
    const {read,edit}=calendar(f);
    const act=await mobilePilot(f);
    const {code}=await f.request(f.path+"/pairing-code",{},201);
    const {token}=await f.request("/api/auth/pair",{code},201);
    await edit("publish",[lunch]);
    const noon=(await read()).calendar.published[0].id;
    const locked=mode!=="未开始", completed=mode==="已完成";
    if (locked) await act(noon,mode==="已跳过"?"skip":"start");
    if (completed) await act.submit({...event,id:"lunch",recoveryAssignmentId:noon});
    const active=await act.today();
    expect(active.scheduleNotice).toBeUndefined();
    expect(active.dayState.calendar.assignments).toMatchObject([{id:noon,completed}]);
    next={...f.s.ctx.templates.current(),templateHash:"9".repeat(64)};
    await f.request("/api/admin/templates/reload",{});
    for (const manager of [true,false]) {
      const current=await act.today(manager?undefined:token);
      const cal=current.dayState.calendar;
      expect(cal.assignments).toEqual([]);
      expect(cal.canManage).toBe(manager);
      expect(cal.todayHint).toBe(manager?(locked?"locked":"expired"):undefined);
      expect(current.scheduleNotice).toEqual(locked?{date,locked:true}:{date,expired:true});
    }
    const web=(await read()).calendar;
    expect(web.locked.includes(date)).toBe(locked);
    const reply=await edit("publish",[lunch],locked?422:200,{pilotRevision:1,confirmReplace:true});
    if (locked) expect(reply.code).toBe("CALENDAR_BLOCKED");
    const after=(await read()).calendar;
    expect(after.published).toHaveLength(locked?0:1);
    expect(after.recoveryCompleted).toBe(completed?1:0);
  });

  it("提前办下周重练或训练周已过时，管理手机不提示重发周外的旧活动",async()=>{
    const f=await fixture(true,true);
    const {edit}=calendar(f);
    const sunday="2026-11-08", monday="2026-11-09";
    await edit("publish",[{...lunch,date:sunday}]);
    f.s.setNow(new Date(sunday+"T06:00:00Z"));
    const {form,version}=await f.request(f.path+"/reviews/form",{symptoms:false});
    await f.request(f.path+"/reviews",{expectedVersion:version,startDate:form.start,week:1,next:"repeat",
      reviewJson:buildReviewRecord(form,{trainings:0,symptoms:false,"habits.散步":3,"habits.冥想":4}),reviewMd:DECLARATION},201);
    const act=await mobilePilot(f);
    const before=await act.today();
    expect(before.dayState.calendar.weekStart).toBe(monday);
    expect(before.dayState.calendar.todayHint).toBeUndefined();
    expect(before.scheduleNotice).toBeUndefined();
    // 在已经结束的训练周之后，还有过去版本发布、现已失效的独立活动。
    const after="2026-11-16";
    putEntry(f.db,f.id,{...lunch,date:after,kind:"recovery"},f.profile.product,"previous",after);
    f.s.setNow(new Date(after+"T06:00:00Z"));
    const late=await (await mobilePilot(f)).today();
    expect(late.dayState.calendar.weekEnd).toBe("2026-11-15");
    expect(late.dayState.calendar.todayHint).toBeUndefined();
    expect(late.scheduleNotice).toBeUndefined();
  });

  it("绑定机仅获当日失效提示，草稿、已生效安排、主动留空和其他日期不提示", async()=>{
    let next: TemplatesSnapshot;
    const f = await fixture(true,true,async()=>next);
    const {edit} = calendar(f);
    const {code} = await f.request(f.path+"/pairing-code",{},201);
    const {token} = await f.request("/api/auth/pair",{code},201);
    const today = async()=> {
      const reply = await f.s.req("/api/mobile/today",{token, headers:{"X-YangXia-Calendar":"1","X-YangXia-Activities":"1"}});
      expect(reply.status).toBe(200);
      return reply.json();
    };
    await edit("save",[lunch]);
    expect((await today()).scheduleNotice).toBeUndefined();
    await edit("publish",[lunch]);
    expect((await today()).scheduleNotice).toBeUndefined();
    await edit("save",[{...walk,end:"20:25"}]);
    next = {...f.s.ctx.templates.current(),templateHash:"9".repeat(64)};
    await f.request("/api/admin/templates/reload",{});
    const expired = await today();
    expect(expired.scheduleNotice).toEqual({date,expired:true});
    expect(expired.dayState.calendar.todayHint).toBeUndefined();
    expect(expired.dayState.calendar.assignments).toEqual([]);
    await edit("publish",[{date,kind:"empty"}],200,{confirmReplace:true});
    expect((await today()).scheduleNotice).toBeUndefined();
    f.s.setNow(new Date("2026-11-03T02:00:00Z"));
    expect((await today()).scheduleNotice).toBeUndefined();
  });

  it("同日三项按时间排，分别记录，热身不占正式开练，旧端与不同日期不能启动",async()=>{
    const f=await fixture(true,true);
    const {read,edit}=calendar(f);
    const a=formal(date,"A"), b=formal("2026-11-03","B");
    await edit("save",[a,walk,lunch,b]);
    expect((await f.get()).activeCourses).toEqual([]);
    await edit("publish",[a,walk,lunch,b]);
    const today=await f.get();
    const assignments=today.dayState.calendar.assignments;
    expect(assignments.map((e:any)=>e.relaxId??e.day)).toEqual(["lunch","A","walk","B"]);
    const rows=today.activeCourses;
    const first=rows.find((r:any)=>r.batchId===assignments[1].batchId&&!r.variant&&r.part===1);
    const later=rows.find((r:any)=>r.batchId===assignments[3].batchId&&!r.variant&&r.part===1);
    await f.post(f.start(later,"too-soon"),409);
    const legacy=await f.s.req("/api/mobile/today?profileId="+f.id,{cookie:f.cookie});
    expect(legacy.status).toBe(426);
    await f.request(f.path+"/courses/publish",{day:"A",week:1},409);
    await f.request(f.path+"/plan-sheet",{},201);
    expect(f.db.prepare("SELECT content_md FROM documents WHERE profile_id=? AND doc_type='plan'").get(f.id)?.content_md).toContain("12:30–12:45");
    await f.post({...event,id:"lunch",recoveryAssignmentId:assignments[0].id});
    await f.post({...event,id:"duplicate-lunch",recoveryAssignmentId:assignments[0].id},409);
    await f.post({...event,id:"guide",guide:"warmup",guideCourseRecordId:first.id});
    expect((await f.get()).dayState.starts).toHaveLength(0);
    expect((await read()).calendar).toMatchObject({completed:0,recoveryCompleted:1});
    await f.post(f.start(first));
    await f.post({...event,id:"early-stretch",guide:"stretch",guideCourseRecordId:first.id},409);
    await f.save(first,"one");
    const stretched = await f.post({...event,id:"stretch",guide:"stretch",guideCourseRecordId:first.id});
    expect(stretched.dayState.calendar).toMatchObject({stretchedOn:date, stretched:[first.id]});
    await f.post({...event,id:"walk",recoveryAssignmentId:assignments[2].id});
    expect((await read()).calendar).toMatchObject({completed:1,recoveryCompleted:2});
    await edit("publish",[{date,kind:"empty"}],422,{confirmReplace:true});
  });

  it("拒绝重叠、过短、二选一重复、错误挪日和跨版本写入，整批原子发布",async()=>{
    const f=await fixture(true,true);
    const {read,edit}=calendar(f);
    const a=formal(date,"A");
    const old=await read();
    for(const bad of [[lunch,{...a,start:"12:40"}],[walk],[a,walk,{...walk,relaxId:"mindful",start:"20:15",end:"20:30"}],
      [a,formal("2026-11-03","D")],[a,formal("2026-11-05","A")],[a,formal("2026-11-09","B")]]) await edit("publish",bad,422);
    expect((await read()).version).toBe(old.version);
    await edit("publish",[a,lunch,walk]);
    await edit("save",[lunch],409,{expectedVersion:old.version});
    await edit("publish",[lunch],409);
    await edit("publish",[lunch],200,{confirmReplace:true});
    expect((await f.get()).activeCourses).toHaveLength(0);
    await edit("publish",[{date,kind:"empty"}],200,{confirmReplace:true});
    expect((await read()).calendar.published).toEqual([]);
  });

  it("周六18点可以预排下一周，未放行不能部分发布，换日不覆盖旧草稿",async()=>{
    const f=await fixture(true,true);
    const {read,edit}=calendar(f);
    const entry={...lunch,date:"2026-11-09"};
    f.s.setNow(new Date("2026-11-07T09:59:59Z"));
    expect((await read()).calendar.millisecondsUntilRefresh).toBe(1000);
    await edit("save",[entry],422);
    f.s.setNow(new Date("2026-11-07T10:00:00Z"));
    const empty = {date:entry.date,kind:"empty"};
    await edit("publish",[empty],422,{confirmReplace:true});
    expect((await read()).calendar).toMatchObject({managed:false,clearedDates:[],withdrawableDates:[]});
    await edit("save",[empty]);
    expect((await read()).calendar.drafts).toEqual([empty]);
    await edit("save",[entry]);
    await edit("publish",[{...lunch,date:"2026-11-07"},entry],422);
    expect((await read()).calendar.published).toEqual([]);
    f.s.setNow(new Date("2026-11-08T16:00:00Z"));
    await edit("save",[entry],409,{date:"2026-11-08"});
    expect((await read()).calendar.drafts).toEqual([entry]);
  });

  it("完成午间活动再暂停，恢复不重开晚间活动",async()=>{
    const f=await fixture(true,true);
    const {edit}=calendar(f);
    await edit("publish",[lunch,{...walk,end:"20:25"}]);
    const [first]=(await f.get()).dayState.calendar.assignments;
    await f.post({...event,id:"lunch",recoveryAssignmentId:first.id});
    await edit("pause",undefined,200,{confirmReplace:true});
    await edit("resume");
    const state=(await f.get()).dayState.calendar;
    expect(state.assignments).toMatchObject([{id:first.id,completed:true}]);
  });

  it("旧设备迟到的实际练习占用处方周，只撤冲突的未开始日",async()=>{
    const f=await fixture(true,true);
    const {edit,read}=calendar(f);
    const later="2026-11-03",other="2026-11-06";
    await edit("publish",[formal(later,"A"),formal(other,"C")]);
    const active=(await f.get()).activeCourses.find((r:any)=>r.day==="A"&&!r.variant&&r.part===1);
    const session=buildSession(active.envelope.course,{
      startedAt:new Date(date+"T03:00:00Z"),endedAt:new Date(date+"T03:30:00Z"),
      feeling:"正好", symptoms,setsDone:{0:1}
    });
    await f.request("/api/mobile/sessions",{profileId:f.id,idempotencyKey:"old-phone-A",session},201);
    const schedule=await read();
    expect(schedule.calendar.published.map((e:any)=>e.date)).toEqual([other]);
    expect(schedule.calendar.staleDates).toContain(later);
    expect(schedule.calendar.notes.join()).toMatch(/部分安排已失效.*原意向仍保留.*当前模板和实际周次重新核对/);
    expect(schedule.calendar.drafts).toContainEqual(expect.objectContaining({ date: later, day: "A" }));
    expect(schedule.calendar.completed).toBe(1);
  });

  it("补传只认原活动编号和目标日期，不能跨日认领",async()=>{
    const f=await fixture(true,true);
    const {edit,read}=calendar(f);
    const tomorrow="2026-11-03";
    await edit("publish",[{...lunch,date:tomorrow}]);
    const row=(await read()).calendar.published[0];
    await f.post({...event,id:"another-day",recoveryAssignmentId:row.id},201,true);
    const week=(await read()).calendar;
    expect(week.recoveryCompleted).toBe(0);
    expect(week.locked).toEqual([]);
    expect(week.published[0].completed).toBe(false);
    await edit("save",[{...formal(date,"A"),picks:{unknown:"incorrect"}}],422);
  });

  it.each([["20:15",409],["20:20",201]])("晚归改为非训练日后，散步按实际版本核对预留至 %s",async(end,status)=>{
    const f=await fixture(true,true);
    const {edit,read}=calendar(f);
    await edit("publish",[formal(date,"A"),{...walk,end},lunch]);
    const row=(await read()).calendar.published.find((x:any)=>x.relaxId==="walk");
    const decision="按非训练日过";
    await f.post({...event,id:"late",decision,allowedRelax:["walk","stretch"]});
    const record={...event,id:"walk",decision,recoveryAssignmentId:row.id};
    await f.post(record,status);
    if(status===409) await f.post(record,201,true);
    expect((await read()).calendar.recoveryCompleted).toBe(status===201?1:0);
  });

  it("半量 D 不额外安排有氧或套用有氧配套的热身",async()=>{
    const f=await fixture(true,true);
    const result=await f.request(f.path+"/schedule/preview",{day:"D",half:true});
    const preview=result.preview;
    expect(preview.warmup.join(" ")).not.toContain("先做有氧");
    expect(preview.warmup.join(" ")).toContain("半量");
    expect(preview.stretch).toHaveLength(1);
    expect(preview.stretch[0]).toContain("实际动作");
  });

  it("长者三次 A 的批次彼此独立，撤回一天不动其余两天",async()=>{
    const {f,id}=await seniorReviewFixture();
    const {read,edit}=calendar(f,id);
    const original = await read();
    expect(original.calendar.notes.join()).toContain("上午");
    expect(original.calendar.notes.join()).not.toContain("周一");
    const first = original.dayPreview.A;
    const half = (await f.request("/api/profiles/"+id+"/schedule/preview",{day:"A",half:true})).preview;
    expect(first.balanceMinutes).toBe(8);
    expect(first.budgetMinutes).toBe((first.parts??[first]).reduce((sum:number,p:any)=>sum+p.minutes+11,8));
    expect(half.balanceMinutes).toBe(0);
    expect(half.stretch.join(" ")).not.toContain("做平衡");
    const days=[date,"2026-11-04","2026-11-06"];
    const verifyMissing = async (dates: string[]) => {
      const result = await edit("publish", dates.map(d => formal(d, "A")), 400, { confirmReplace: true });
      expect(result).toMatchObject({
        code: "CONFIRM_NO_FALL_REQUIRED",
        message: expect.stringMatching(/本人或家人.*发布本周安排.*发布下周安排.*按日发布.*正式课.*上次练完后.*摔倒、差点摔倒或头晕.*不能勾选继续/),
      });
      expect(result.message).not.toContain("发布跟练课程到手机");
    };
    await verifyMissing(days);
    expect(await read()).toMatchObject({ version: original.version, calendar: { managed: false, published: [] } });
    await edit("publish",days.map(d=>formal(d,"A")),200,{confirmedNoFall:true});
    const before=(await read()).calendar.published;
    expect(new Set(before.map((e:any)=>e.batchId)).size).toBe(3);
    await verifyMissing([days[1]]);
    expect((await read()).calendar.published).toEqual(before);
    await edit("publish",[{date:days[1],kind:"empty"}],200,{confirmReplace:true});
    const after=await read();
    expect(after.calendar.published).toEqual([before[0],before[2]]);
    expect(new Set(after.activeCourses.map((r:any)=>r.batchId))).toEqual(new Set([before[0].batchId,before[2].batchId]));
  });
});
