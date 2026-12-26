import { afterEach, describe, expect, it } from "vitest";
import { addDays, ASSESS_FORMAT, DAY_FORMAT, DECLARATION, buildAssessContext, buildSession, trainingWeekOf, week1Decision } from "@yangxia/course-core";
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
  const train = (offset: number, date = day(offset + 6)) => passTrainingWeek(s, cookie, id, day(offset), 1, { date });
  const db = s.ctx.getDb();
  const context = () => buildAssessContext(loadProfileState(db, id).bundle, s.ctx.templates.current(), { now: s.ctx.now() });
  return { id, db, at, request, schedule, change, detail, path, review, train, context, templates: s.ctx.templates.current() };
}

describe("暂停与恢复按档案当地的实际周核对", () => {
  it.each([6, 7])("先推周再补传原周不适，按实际补评日说明能否撤回（第 %i 天偏移）", async offset => {
    const f = await fixture();
    await f.at(7);
    await f.train(0, day(offset));
    await f.review(0, 4, "advance");
    await f.request("/api/mobile/day-events", { profileId: f.id, offline: true, event: {
      schema: DAY_FORMAT, id: "late-before-advance", date: day(6), decision: "今天不练",
      symptoms: { pain: true, dizzy: false, chest: false },
    } }, 201);
    const original = await f.request(f.path + "/reviews/form", { startDate: day(0) });
    expect(original.form.symptomsLocked).toBe(true);
    expect(original.weeks).toMatchObject([
      { start: day(0), assessments: ["入门", "培训"] },
      { start: day(7), assessments: [] },
    ]);
    const result = await f.request(f.path + "/reviews", {
      startDate: day(0), week: 1, expectedVersion: original.version, preview: true, repeatInstead: true,
      reviewJson: { trainings: 4, symptoms: true, moves: [] }, reviewMd: DECLARATION,
    }, offset === 7 ? 422 : 200);
    if (offset === 7) {
      expect(original.repeatBlocked).toContain("2026-11-09 补做的掌握评估属于 2026-11-02 开始的原周");
      expect(original.repeatBlocked).toContain("不能撤回");
      expect(result).toMatchObject({ code: "REVIEW_REPEAT_UNAVAILABLE", message: original.repeatBlocked });
    } else {
      expect(original.repeatBlocked).toBeNull();
      expect(result.preview.requiresConfirmation).toBe(true);
    }
    expect((await f.detail()).segments.at(-1)).toMatchObject({ week: 2, start: day(7) });
  });

  it("11 月 9 日补评后重练，掌握评估只列在 11 月 2 日起的原周，回执给出当前实际遍次", async () => {
    const f = await fixture();
    await f.at(7);
    await f.train(0, day(7));
    await f.review(0, 4, "repeat");
    const form = (startDate: string) => f.request(f.path + "/reviews/form", { startDate });
    const previous = await form(day(0));
    expect(previous.currentAttempt).toBe(2);
    expect(previous.weeks).toMatchObject([
      { start: day(0), assessments: ["入门", "培训"] },
      { start: day(7), assessments: [] },
    ]);
    const active = await form(day(7));
    expect(active).not.toHaveProperty("currentAttempt");
    expect(active.form.training).toMatchObject({ attempt: 2, mastery: "没做" });
    await f.at(13);
    await f.review(7, 1, "repeat");
    expect(await form(day(0))).not.toHaveProperty("currentAttempt");
    expect((await form(day(7))).currentAttempt).toBe(3);
    await f.at(20);
    await f.review(14, 1, "advance");
    expect(await form(day(14))).not.toHaveProperty("currentAttempt");
  });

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
    expect((await f.request(f.path + "/reviews/form", { startDate: day(0) })).currentAttempt).toBe(1);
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
    expect((await f.request(f.path + "/reviews/form", { startDate: day(14) })).currentAttempt).toBe(3);
    expect((await f.detail()).segments.at(-1)).toMatchObject({start:day(22),week:1});
  });

  it.each([
    { attempt: 2, late: true, pain: false, choice: "repeat" },
    { attempt: 3, late: false, pain: false, choice: "advance" },
    { attempt: 3, late: true, pain: false, choice: "advance" },
    { attempt: 3, late: true, pain: true, choice: "repeat" },
  ] as const)("培训末次和前一次跨周，原周复盘与间隔记录分别核对 %j", async ({ attempt, late, pain, choice }) => {
    const f = await fixture();
    const offset = (attempt - 1) * 7;
    for (let week = 0; week < offset; week += 7) {
      await f.at(week + 6);
      await f.review(week, 1, "repeat");
    }
    if (late) {
      await f.at(offset + 7);
      const date = day(offset + 7);
      const item = await f.request(f.path + "/courses/publish", { day: "A", week: 1 }, 201);
      const symptoms = { pain: false, dizzy: false, chest: false };
      await f.request("/api/mobile/day-events", { profileId: f.id, event: {
        schema: DAY_FORMAT, id: "gap-training", date, decision: "照常", symptoms, courseRecordId: item.id,
        batchId: item.batchId, variant: "", half: false, part: 1, parts: item.parts.length,
      } }, 201);
      const session = buildSession(item.envelope.course, {
        startedAt: new Date(date + "T02:00:00Z"), endedAt: new Date(date + "T02:30:00Z"),
        feeling: "正好", symptoms: { ...symptoms, pain }, setsDone: { 0: 1 },
      });
      await f.request("/api/mobile/sessions", { profileId: f.id, courseRecordId: item.id, startEventId: "gap-training",
        courseSnapshotHash: item.snapshotHash, session, idempotencyKey: "gap-training" }, 201);
    }
    await f.at(offset + 8);
    await f.change("pause");
    await f.change("resume", "advance", 409); // 原周复盘未交，不能凭间隔练习恢复
    await f.review(offset, 1);
    const { form } = await f.request(f.path + "/reviews/form", {});
    expect(form).toMatchObject({ pauseGap: { trained: late, restricted: pain }, minTrainings: 0, training: { attempt } });
    expect(form.next.filter((o: {allowed:boolean}) => o.allowed)).toMatchObject([{ value: choice }]);
    const { calendar } = await f.schedule();
    expect(calendar.resumeIssues).toEqual([]);
    expect(calendar.resumeChoices).toMatchObject([{ value: choice }]);
    if (late && choice === "advance") expect(calendar.resumeChoices[0].label).toMatch(/核对.*保留培训/);
    await f.change("resume", undefined, 422);
    await f.change("resume", choice === "repeat" ? "advance" : "repeat", 422);
    await f.change("resume", choice);
    expect((await f.detail()).segments.at(-1)).toMatchObject({ start: day(offset + 8), week: choice === "advance" ? 2 : 1 });
    expect(f.context().reviewData[day(offset) + "-第1周.json"]).toMatchObject({ trainings: 1, symptoms: false });
    if (choice === "advance") {
      expect(trainingWeekOf(f.context(), attempt)).toMatchObject({ afterMax: true, attempt });
      expect((await f.schedule()).calendar.paused).toBe(false);
      if (late) {
        const original = await f.request(f.path + "/reviews/form", { startDate: day(offset) });
        expect(original.repeatBlocked).toContain("保留培训");
        const correction = { startDate: day(offset), week: 1, reviewMd: DECLARATION, reviewJson: original.saved.record,
          repeatInstead: true, preview: true };
        await f.request(f.path + "/reviews", { ...correction, expectedVersion: original.version }, 422);
        // 恢复后才补报间隔中的不适，立即撤销上述例外。可预览撤回未练的推周，不改原周回答。
        await f.request("/api/mobile/day-events", { profileId: f.id, offline: true, event: {
          schema: DAY_FORMAT, id: "gap-pain", date: day(offset + 7), decision: "今天不练",
          symptoms: { pain: true, dizzy: false, chest: false },
        } }, 201);
        expect((await f.schedule()).hasConflict).toBe(true);
        const updated = await f.request(f.path + "/reviews/form", { focusConflict: true });
        expect(updated.form.start).toBe(day(offset));
        expect(updated.repeatBlocked).toBeNull();
        await f.request(f.path + "/reviews", { ...correction, expectedVersion: updated.version });
        expect(updated.saved.record.symptoms).toBe(false);
      }
    }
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

  it.each(["零练", "间隔练习", "后续已练", "后续已复盘", "原周掌握后补传"] as const)(
    "第三遍暂停恢复后按完整历史更正，保留间隔记录和当时结论 · %s", async scenario => {
      const f = await fixture();
      for (const start of [0, 7]) {
        await f.at(start + 6);
        await f.review(start, 1, "repeat");
      }
      await f.at(14);
      const course = await f.request(f.path + "/courses/publish", { day: "A", week: 1 }, 201);
      const savePractice = async (offset: number, difficult = false) => {
        const session = buildSession(course.envelope.course, {
          startedAt: new Date(day(offset) + "T02:00Z"), endedAt: new Date(day(offset) + "T02:30Z"),
          symptoms: { pain: false, dizzy: false, chest: false }, feeling: "正好", setsDone: { 0: 1 },
          ...(difficult ? { perItem: { 0: { feel: "做不到下限或后面几下变形" as const } } } : {}),
        });
        await f.request("/api/mobile/sessions", { profileId: f.id, courseRecordId: course.id,
          courseSnapshotHash: course.snapshotHash, session, idempotencyKey: "late-" + offset }, 201);
      };
      await f.at(19);
      await f.change("pause");
      const mastered = scenario === "原周掌握后补传";
      await f.at(20);
      if (mastered) await f.train(14);
      await f.review(14, 1);
      await f.at(22);
      if (scenario === "间隔练习") await savePractice(21);
      await f.change("resume", "advance");
      const startDate = day(14);
      const workspace = (extra = {}) => f.request(f.path + "/reviews/form", { startDate, ...extra });
      async function revise(trainings: number, repeatInstead: boolean, blocked = false) {
        const current = await workspace();
        const body = { expectedVersion: current.version, startDate, week: 1, reviewMd: DECLARATION,
          reviewJson: { ...current.saved.record, trainings }, repeatInstead };
        const { preview } = await f.request(f.path + "/reviews", { ...body, preview: true }, blocked ? 422 : 200);
        if (blocked) return;
        expect(preview.requiresConfirmation).toBe(true);
        await f.request(f.path + "/reviews", { ...body, confirmation: preview.confirmation }, 201);
      }
      if (mastered) {
        await savePractice(21);
        await savePractice(18, true);
        expect(week1Decision(f.context(), 2)).toMatchObject({ next: "week2", mastery: "掌握" });
        const old = await workspace();
        expect(old.form.retainedAttempt).toBeFalsy();
        expect(old.form.pauseGap.trained).toBe(true);
        expect(old.repeatBlocked).toBeNull();
        await revise(1, true);
      } else {
        if (scenario === "后续已练") await savePractice(22);
        if (scenario === "后续已复盘") {
          await f.at(28);
          await f.request(f.path + "/reviews", { startDate: day(22), week: 2, reviewMd: DECLARATION,
            reviewJson: { trainings: 1, symptoms: false, moves: [] } }, 201);
        }
        if (scenario === "间隔练习") {
          expect((await workspace()).repeatBlocked).toContain("保留培训");
          expect((await workspace({ symptoms: true })).repeatBlocked).toBeNull();
        }
        await revise(0, false);
        expect((await f.schedule()).hasConflict).toBe(true);
        const old = await workspace();
        expect(old.form.retainedAttempt).toBe(true);
        if (scenario === "后续已练" || scenario === "后续已复盘") {
          expect(old.repeatBlocked).toContain(scenario === "后续已练" ? "后续已有开练" : "后续已有复盘");
          await revise(0, true, true);
          return;
        }
        expect(old.repeatBlocked).toBeNull();
        await revise(1, true, true); // 不能在撤回时改回非零，沿用已失效的零练条件
        await revise(0, true);
        expect(trainingWeekOf(f.context(), 3)).toMatchObject({ training: true, attempt: 3 });
      }
      expect((await f.detail()).segments.at(-1)).toMatchObject({ start: day(22), week: 1 });
      expect((await f.schedule()).hasConflict).toBe(false);
      expect(f.context().sessions).toHaveLength(mastered ? 2 : scenario === "间隔练习" ? 1 : 0);
    },
  );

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
    expect((await publishA(422)).message).toMatch(/开练记录未匹配到练习记录.*先暂停计划.*同步所有设备.*每周状态与其他运动.*本人/);
    await f.change("pause");
    const issues = (await f.schedule()).calendar.resumeIssues.join();
    expect(issues).toMatch(/开练记录未匹配到练习记录.*同步所有设备.*每周状态与其他运动.*本人/);
    expect(issues.match(/每周状态与其他运动/g)).toHaveLength(1);
    expect(issues).not.toMatch(/先暂停|在.*复盘中核对/);
    // 同时有独立的复盘冲突时仍要分开提示和拦截。
    f.db.prepare("UPDATE profiles SET has_conflict=1 WHERE id=?").run(f.id);
    const both = (await f.schedule()).calendar.resumeIssues.join();
    expect(both).toContain("周复盘中核对冲突");
    expect(both).toContain("每周状态与其他运动");
    await f.change("resume", undefined, 409);
    f.db.prepare("UPDATE profiles SET has_conflict=0 WHERE id=?").run(f.id);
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
