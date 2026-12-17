import { afterEach, describe, expect, it } from "vitest";
import { addDays, ASSESS_FORMAT, DAY_FORMAT, DECLARATION, buildAssessContext, buildSession, trainingWeekOf } from "@yangxia/course-core";
import { createTestServer, extractSessionCookie, makeA18HomeProfile, makeA06Profile, passTrainingWeek, TEST_SETUP_CODE, type TestServerHandle } from "./helpers.ts";
import { loadProfileState } from "../src/db/bundle.ts";

let server: TestServerHandle | null;
afterEach(() => { server?.cleanup(); server = null; });

const day = (offset: number) => addDays("2026-11-02", offset);
const signIn = { username: "admin", password: "AdminPassword123" };
const headers = { "Content-Type": "application/json", "X-YangXia-Calendar": "1" };

async function fixture() {
  const s = server = await createTestServer();
  const init = await s.req("/api/setup/init", {
    method: "POST", headers, body: JSON.stringify({ ...signIn, setupCode: TEST_SETUP_CODE }),
  });
  let cookie = extractSessionCookie(init);
  async function at(offset: number) {
    s.setNow(new Date(day(offset) + "T03:00:00Z"));
    cookie = extractSessionCookie(await s.req("/api/auth/login", {
      method: "POST", headers, origin: "http://localhost", body: JSON.stringify(signIn),
    }));
  }
  async function request(path: string, body?: unknown, status = 200, method = body ? "POST" : "GET") {
    const r = await s.req(path, { prepareAdultFixture: true, method, headers, cookie, csrf: true, origin: "http://localhost",
      body: body ? JSON.stringify(body) : undefined });
    const result = await r.json();
    expect(r.status, path + " " + JSON.stringify(result).slice(0, 500)).toBe(status);
    return result;
  }
  const { id } = await request("/api/profiles", {
    profile: makeA18HomeProfile(s.ctx.templates.current().manifest),
    initialAssessment: { schema: ASSESS_FORMAT, date: day(0), kind: "入门", base: 0,
      tests: [{ id: "pushup-test", level: 2, value: 8 }], conclusion: {} },
  }, 201);
  const path = "/api/profiles/" + id;
  const schedule = () => request(path + "/schedule");
  const detail = async () => (await request(path)).profile;
  const change = async (action: "pause" | "resume", next?: "repeat" | "advance", status = 200) => {
    const { version } = await request(path);
    const templateHash = s.ctx.templates.current().templateHash;
    const date = s.ctx.now().toISOString().slice(0, 10);
    return request(path + "/calendar", { action, next, date, templateHash, expectedVersion: version, confirmReplace: true }, status);
  };
  const review = (offset: number, trainings: number, next?: "repeat" | "advance", status = 201) =>
    request(path + "/reviews", {
      startDate: day(offset), week: 1, reviewMd: DECLARATION, reviewJson: { trainings, symptoms: false, moves: [] }, next,
    }, status);
  const train = (offset: number) => passTrainingWeek(s, cookie, id, day(offset));
  const db = s.ctx.getDb();
  const context = () => buildAssessContext(loadProfileState(db, id).bundle, s.ctx.templates.current(), { now: s.ctx.now() });
  return { id, db, at, request, schedule, change, detail, path, review, train, context, templates: s.ctx.templates.current() };
}

describe("暂停与恢复按档案当地的实际周核对", () => {
  it("当天暂停撤下原有课程，恢复不复活旧课、不能指定下一周", async () => {
    const f = await fixture();
    await f.request(f.path + "/courses/publish", { day: "A", week: 1 }, 201);
    const before = await f.detail();
    await f.change("pause");
    expect((await f.schedule()).activeCourses).toEqual([]);
    expect((await f.request(f.path + "/courses/publish", { day: "B", week: 1 }, 409)).code).toBe("PLAN_PAUSED");
    await f.at(3);
    await f.change("resume", "advance", 422);
    await f.change("resume");
    expect(await f.detail()).toEqual(before);
    const after = await f.schedule();
    expect(after.activeCourses).toEqual([]);
    expect(after.calendar.paused).toBe(false);
    expect((await f.change("resume", undefined, 409)).code).toBe("RESUME_BLOCKED");
  }, 30_000);

  it("跨过多个自然周只封存原周，暂停的零训练周不消耗培训次数", async () => {
    const f = await fixture();
    await f.at(3);
    await f.change("pause");
    await f.at(18);
    expect((await f.schedule()).calendar.resumeIssues.join()).toContain("周复盘");
    await f.change("resume", undefined, 409);
    expect((await f.review(0, 0, "repeat", 409)).code).toBe("PLAN_PAUSED");
    await f.review(0, 0);
    expect((await f.schedule()).calendar.resumeChoices).toEqual([]);
    await f.change("resume", "advance", 422);
    await f.change("resume");
    expect((await f.detail()).segments).toMatchObject([{start:day(0),week:1},{start:day(18),week:1}]);
    const { form } = await f.request(f.path + "/reviews/form", {});
    expect(form.training).toMatchObject({ attempt: 1, passes: [{start:day(18)}] });
    const ctx = f.context();
    expect(trainingWeekOf(ctx, 1).attempt).toBe(1);
    // 切回原复盘或收到迟到的实际训练，均须重新核算，不能永久保留豁免。
    ctx.sessions.push({name:"late",raw:{startedAt:day(2)+"T01:00:00Z",items:[{setsDone:1}]}});
    expect(trainingWeekOf(ctx, 1).attempt).toBe(2);
  });

  it("最后一次培训暂停且零练，也不能因遍次用尽被迫升周", async () => {
    const f = await fixture();
    for (const offset of [0, 7]) {
      await f.at(offset + 6);
      await f.review(offset, 1, "repeat");
    }
    await f.at(15);
    await f.change("pause");
    await f.at(22);
    await f.review(14, 0);
    await f.change("resume");
    expect(trainingWeekOf(f.context(), 3)).toMatchObject({training:true, attempt:3});
    expect((await f.detail()).segments.at(-1)).toMatchObject({start:day(22),week:1});
  });

  it("完成训练和掌握评估后，跨周恢复仍需明确选择", async () => {
    const f = await fixture();
    await f.at(5);
    await f.change("pause");
    await f.at(6);
    await f.train(0);
    await f.review(0, 2);
    await f.at(10);
    const { calendar } = await f.schedule();
    expect(calendar.resumeChoices.map((c: {value:string})=>c.value)).toContain("advance");
    await f.change("resume", undefined, 422);
    await f.change("resume", "advance");
    expect((await f.detail()).segments.at(-1)).toMatchObject({start:day(10),week:2});
  });

  it.each([4,9])("第 %i 天暂停，恢复时不将暂停期间已存评估判成事后补录", async offset => {
    const f = await fixture();
    await f.at(offset);
    await f.change("pause");
    await f.at(15);
    const record = {
      schema: ASSESS_FORMAT, date: day(15), kind: "培训", segment: 1, start: day(0),
      tests: ["covered","breath","form","force"].map(id => ({id,value:1})),
    };
    await f.request(f.path + "/assessments", { record }, 201);
    await f.review(0, 2);
    await f.at(16);
    expect((await f.schedule()).calendar.resumeIssues).toEqual([]);
    await f.change("resume", "advance");
    expect((await f.detail()).segments.at(-1)).toMatchObject({start:day(16),week:2});
    await f.at(17);
    expect((await f.request(f.path + "/assessments", { record }, 422)).code).toBe("ASSESSMENT_VALIDATION_FAILED");
    expect(f.context().assessments.filter(a => a.raw.kind === "培训")).toHaveLength(1);
  });

  it("暂停不重置中断，在第 28 天按长中断要求评估", async () => {
    const f = await fixture();
    await f.change("pause");
    await f.at(27);
    await f.review(0, 0);
    expect((await f.schedule()).calendar.resumeIssues).toEqual([]);
    await f.at(28);
    expect((await f.schedule()).calendar.resumeIssues.join()).toContain("中断");
    await f.change("resume", undefined, 409);
    expect((await f.detail()).segments).toHaveLength(1);
    expect((await f.schedule()).calendar.paused).toBe(true);
  });

  it("有开练回执未收练习时，即使回执是暂停前一天也不能跳过同步", async () => {
    const f = await fixture();
    const item = await f.request(f.path + "/courses/publish", { day: "A", week: 1 }, 201);
    await f.request("/api/mobile/day-events", { profileId: f.id, event: {
      schema: DAY_FORMAT, id: "unsettled", date: day(0), decision: "照常", symptoms: {pain:false,dizzy:false,chest:false},
      courseRecordId: item.id, batchId: item.batchId, variant: "", half: false, part: 1, parts: item.parts.length,
    } }, 201);
    await f.at(1);
    const publishA = async (status: number) => {
      const {version, templateHash, date} = await f.schedule();
      return f.request(f.path + "/calendar", {
        action:"publish", expectedVersion:version, date, templateHash, confirmReplace:true,
        entries:[{ date, kind:"formal", day:"A", start:"14:00", end:"17:00" }],
      }, status);
    };
    expect((await publishA(422)).message).toContain("先暂停");
    await f.change("pause");
    expect((await f.schedule()).calendar.resumeIssues.join()).toContain("开练记录未配对");
    await f.change("resume", undefined, 409);
    const overview = () => f.request(f.path + "/day-overview");
    const first = await overview();
    expect(first.conflicts).toMatchObject([{ date:day(0), options:[] }]);
    const confirm = (version: number, key: string, keep: string[], status = 200) =>
      f.request(f.path + "/day-conflicts/resolve", { expectedVersion:version, key, keep }, status);
    await confirm(first.version, first.conflicts[0].key, []);
    await f.change("resume");
    expect(f.context().sessions).toHaveLength(0);
    expect(f.context().dayEvents?.map(e => e.id)).toContain("unsettled");
    // 确认当时未练后，次日可以重新安排 A。若后来另一设备送回实际完成量，重新核对，不沿用先前的选择。
    await publishA(200);
    const session = buildSession(item.envelope.course, {
      startedAt:new Date(day(0)+"T02:00:00Z"), endedAt:new Date(day(0)+"T02:30:00Z"),
      feeling:"正好", symptoms:{pain:false,dizzy:false,chest:false}, setsDone:{0:1},
    });
    await f.request("/api/mobile/sessions", {
      profileId:f.id, courseRecordId:item.id, startEventId:"unsettled", courseSnapshotHash:item.snapshotHash,
      session, idempotencyKey:"unsettled-late",
    }, 201);
    const late = await overview();
    expect(late.conflicts).toMatchObject([{ date:day(0), options:[{id:"unsettled"}] }]);
    await confirm(first.version, first.conflicts[0].key, [], 409);
    await confirm(late.version, late.conflicts[0].key, ["unsettled"]);
    expect(f.context().sessions).toHaveLength(1);
    expect((await overview()).conflicts).toEqual([]);
    await f.at(2);
    expect((await publishA(422)).message).toContain("同一处方周");
  }, 30_000);

  it("第八天新增不适，单列核对，保留原复盘并限制推进", async () => {
    const f = await fixture();
    await f.at(5);
    await f.change("pause");
    await f.at(6);
    await f.train(0);
    await f.review(0, 2);
    await f.at(10);
    await f.request("/api/mobile/day-events", { profileId: f.id, offline:true, event: {
      schema:DAY_FORMAT, id:"pain-after-week", date:day(7), decision:"今天不练", symptoms:{pain:true,dizzy:false,chest:false},
    } }, 201);
    const { calendar } = await f.schedule();
    expect(calendar.resumeIssues).toEqual([]);
    expect(calendar.resumeChoices.map((c: {value:string})=>c.value)).toEqual(["repeat"]);
    await f.change("resume", "advance", 422);
    await f.change("resume", "repeat");
    expect((await f.detail()).segments.at(-1)).toMatchObject({start:day(10),week:1});
    expect(f.context().reviewData[day(0)+"-第1周.json"]).toMatchObject({trainings:2,symptoms:false});
  });

  it("处方周过后才暂停，间隔期间的不适不回写前七天的复盘",async()=>{
    const f=await fixture();
    await f.at(6);
    await f.train(0);
    await f.review(0,2);
    await f.at(9);
    await f.change("pause");
    await f.at(12);
    await f.request("/api/mobile/day-events",{profileId:f.id,offline:true,event:{
      schema:DAY_FORMAT,id:"gap-pain",date:day(10),decision:"今天不练",symptoms:{pain:true,dizzy:false,chest:false}
    }},201);
    const {calendar}=await f.schedule();
    expect(calendar.resumeIssues).toEqual([]);
    expect(calendar.resumeChoices.map((o:{value:string})=>o.value)).toEqual(["repeat"]);
    await f.change("resume","repeat");
    expect(f.context().reviewData[day(0)+"-第1周.json"]).toMatchObject({trainings:2,symptoms:false});
  });

  it("儿童家长版不允许进入不能恢复的周历暂停",async()=>{
    const f=await fixture();
    const {id}=await f.request("/api/profiles",{isManaged:true,profile:makeA06Profile(f.templates.manifest)},201);
    const base="/api/profiles/"+id;
    const current=await f.request(base+"/schedule");
    expect(current.calendar).toBeUndefined();
    await f.request(base+"/calendar",{action:"pause",date:day(0),expectedVersion:current.version,templateHash:current.templateHash},422);
    expect((await f.request(base+"/schedule")).version).toBe(current.version);
  });

  it("整周已过才暂停不能将普通零练周追认为暂停豁免", async () => {
    const f = await fixture();
    await f.at(8);
    await f.change("pause");
    await f.review(0, 0);
    await f.change("resume", "repeat");
    expect(trainingWeekOf(f.context(), 1).attempt).toBe(2);
  });

  it("暂停也能补交停练事实，胸闷限制跨日保留", async () => {
    const f = await fixture();
    await f.change("pause");
    await f.request("/api/mobile/day-events", { profileId: f.id, event: {
      schema:DAY_FORMAT, id:"during-pause", date:day(0), decision:"今天不练", symptoms:{pain:false,dizzy:false,chest:true},
    } }, 201);
    await f.at(1);
    expect((await f.schedule()).calendar.resumeIssues.join()).toContain("医生");
    await f.change("resume", undefined, 409);
    expect((await f.schedule()).calendar.paused).toBe(true);
  });
});
