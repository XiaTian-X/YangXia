import { afterEach, describe, expect, it } from "vitest";
import { DECLARATION, DAY_FORMAT, ACTIVITY_FORMAT, ASSESS_FORMAT, buildSession, evaluateAssessment, inspectEndSummary, type Course } from "@yangxia/course-core";
import { createTestServer, extractSessionCookie, makeA18HomeProfile, makeA65Profile, TEST_SETUP_CODE, type TestServerHandle } from "./helpers.ts";
import { loadProfileState } from "../src/db/bundle.ts";

const date = "2026-11-02";
const symptoms = { pain: false, dizzy: false, chest: false };
const stop = { schema: DAY_FORMAT, id: "stop", date, decision: "今天不练", symptoms };
const activity = { schema: ACTIVITY_FORMAT, id: "activity", date, category: "游泳", minutes: 24, symptoms };
let server: TestServerHandle;
afterEach(() => server?.cleanup());

async function fixture(bw = false) {
  const s = server = await createTestServer({ now: new Date(date + "T06:00:00Z") });
  const headers = { "Content-Type": "application/json" };
  const init = await s.req("/api/setup/init", {
    method: "POST", headers, body: JSON.stringify({
      username: "admin", password: "AdminPassword123", setupCode: TEST_SETUP_CODE,
    })
  });
  const cookie = extractSessionCookie(init);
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
  return { s, id, path, profile, request, get, post, publish, start, save, cookie, db: s.ctx.getDb() };
}

// 这些用例覆盖培训机制启用前的合成旧档，当时的入门记录也没有准备阶段的日期凭据。
function restorePreTrainingFixture(f: Awaited<ReturnType<typeof fixture>>) {
  f.db.prepare("UPDATE profiles SET profile_json=? WHERE id=?").run(JSON.stringify(f.profile), f.id);
  f.db.prepare("UPDATE assessments SET assessment_json=json_remove(assessment_json,'$.entryEvidence') WHERE profile_id=? AND kind='入门'").run(f.id);
}

describe("当天状态按档案合并，记录与练习分开", () => {
  it("两个动作同时超过新上限时，先保存限制，再分两次减量，全部合规前不能出课", async () => {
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
      await f.request(f.path, { expectedVersion: await version(), patch: { conditions: {} } }, 200, "PATCH");
      const reduce = async (move: string, to: number, status = 200) => f.request(f.path + "/progress-log", {
        expectedVersion: await version(), entries: [{ date, move, field: "reps", rule: "减量", to }],
      }, status);
      await reduce("plank", 20, 422);
      await reduce("plank", 30);
      await f.request(f.path + "/courses/publish", { week: 1, day: "A" }, 422);
      await reduce("wall-sit", 30);
      await f.publish();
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

  it("同批发布不同强度，不能混用，作废任一版本会撤下同批全部课程", async () => {
    const f = await fixture();
    // 培训机制启用前的合成旧档，第一周也能检验各版本的身份和重发。
    restorePreTrainingFixture(f);
    const pub = await f.publish();
    expect(pub.variants).toContain("short");
    const r = await f.get();
    const short = r.activeCourses.find((c: any) => c.variant === "short");
    expect(short.batchId).toBe(pub.batchId);
    expect(short.envelope.course.source.variant).toBe("short");
    expect(short.courseId).not.toBe(pub.envelope.course.id);
    await f.post({ ...stop, decision: "精简版", allowedVariants: ["short"] });
    await f.post(f.start(r.activeCourses.find((c: any) => !c.variant)), 409);
    await f.post({ ...f.start(short), decision: "精简版" });
    await f.request(f.path + "/courses/" + short.id + "/invalidate", { reason: "整批核对" });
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

async function seniorReviewFixture() {
  const f = await fixture();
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
  expect((await f.request(path + "/reviews", old, 422)).code).toBe("REVIEW_EVIDENCE");
  const corrected = { ...old, reviewJson: { ...old.reviewJson, dizzy: 1 } };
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
