// v4 阶段 9（9c）：培训期的课估算超过上限时一天拆成几部分；服务端迁移 4 让一天的几部分各一条课程记录，一次发布（决定 8 A）。
// 走法：新手建档（第 1 周是培训期）→ 第 1 周三遍都没掌握（掌握评估全否、复盘重来）→ 照规则进第 2、3 周 → 发布第 3 周会拆的那一天。
import { afterEach, describe, expect, it } from "vitest";
import { ASSESS_FORMAT, DAY_FORMAT, SESSION_FORMAT, buildReviewRecord, buildSession, DECLARATION, fieldVisible, type Course, type ReviewForm } from "@yangxia/course-core";
import { invalidateCourseDayInTx } from "../src/domain/profile-ops.ts";
import { createTestServer, makeA18HomeProfile, screeningAllNo, TEST_SETUP_CODE, type TestServerHandle } from "./helpers.ts";

let srv: TestServerHandle | null = null;
afterEach(() => {
  srv?.cleanup();
  srv = null;
});

const day = (n: number) => new Date(Date.UTC(2026, 10, 2 + n)).toISOString().slice(0, 10);

async function setup() {
  const s = await createTestServer({ now: new Date("2026-11-02T03:00:00.000Z") });
  const res = await s.req("/api/setup/init", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "AdminPassword123", setupCode: TEST_SETUP_CODE }),
  });
  let cookie = (res.headers.get("set-cookie") ?? "").split(";")[0];
  const relogin = async () => {
    const r = await s.req("/api/auth/login", {
      method: "POST",
      origin: "http://localhost",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "AdminPassword123" }),
    });
    cookie = (r.headers.get("set-cookie") ?? "").split(";")[0];
  };
  const call = async (path: string, method = "GET", body?: unknown) =>
    s.req(path, { prepareAdultFixture:true,
      method,
      cookie,
      csrf: method !== "GET",
      origin: "http://localhost",
      ...(body !== undefined ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
    });
  return { s, call, relogin };
}

function fill(form: { sections: { fields: any[] }[] }, values: Record<string, unknown>): Record<string, unknown> {
  const out = { ...values };
  for (const f of form.sections.flatMap((x) => x.fields)) {
    if (!f.required || f.readonly || out[f.key] !== undefined || !fieldVisible(f, out)) continue;
    const inp = f.input as { type: string; min?: number; options?: { value: unknown }[] };
    out[f.key] = f.key.startsWith("habits.") ? 5 : inp.type === "yesno" ? false : inp.type === "enum" ? inp.options![0].value : inp.min ?? 0;
  }
  return out;
}

describe("培训期的课拆成几部分：一天的几部分一次发布", () => {
  it("第 1 周三遍没掌握 → 第 3 周保留讲解、估算超过上限的那天拆成几部分，每部分一条课程记录；重新发布整天一起换掉", async () => {
    const { s, call, relogin } = await setup();
    srv = s;
    const manifest = s.ctx.templates.current().manifest;
    const created = await call("/api/profiles", "POST", {
      profile: makeA18HomeProfile(manifest, "拆分甲"),
      initialAssessment: { schema: ASSESS_FORMAT, date: day(0), kind: "入门", base: 0, tests: [{ id: "pushup-test", level: 2, value: 8 }], conclusion: {} },
    });
    expect(created.status).toBe(201);
    const pid = (await created.json()).id as string;
    const detail0 = await (await call(`/api/profiles/${pid}`)).json();
    expect(detail0.profile.segments[0].training).toBe(true);

    const review = async (start: string, week: number, next: "advance" | "repeat") => {
      const rf = (await (await call(`/api/profiles/${pid}/reviews/form`, "POST", { symptoms: false })).json()).form as ReviewForm;
      const r = await call(`/api/profiles/${pid}/reviews`, "POST", {
        startDate: start, week, reviewJson: buildReviewRecord(rf, fill(rf, { trainings: 3, symptoms: false })), reviewMd: `${DECLARATION}\n\n第 ${week} 周`, next,
      });
      expect(r.status, await r.clone().text()).toBe(201);
    };
    // 第 1 周练三遍，每遍周末的掌握评估都没掌握
    for (let k = 0; k < 3; k++) {
      s.setNow(new Date(`${day(7 * k + 6)}T10:00:00.000Z`));
      await relogin();
      const a = await call(`/api/profiles/${pid}/assessments`, "POST", {
        record: { schema: ASSESS_FORMAT, date: day(7 * k + 6), kind: "培训", segment: 1, start: day(7 * k), tests: ["covered", "breath", "form", "force"].map((id) => ({ id, value: 0 })) },
      });
      expect(a.status, await a.clone().text()).toBe(201);
      await review(day(7 * k), 1, k < 2 ? "repeat" : "advance");
    }
    s.setNow(new Date(`${day(27)}T10:00:00.000Z`));
    await relogin();
    await review(day(21), 2, "advance");
    s.setNow(new Date(`${day(29)}T02:00:00.000Z`));
    await relogin();
    const detail = await (await call(`/api/profiles/${pid}`)).json();
    expect(detail.profile.segments.at(-1)).toMatchObject({ week: 3, start: day(28) });

    // 找第 3 周拆了的那一天发布
    let published: any = null;
    for (const d of ["A", "B", "C", "D"]) {
      const r = await call(`/api/profiles/${pid}/courses/publish`, "POST", { week: 3, day: d });
      if (r.status !== 201) continue;
      const body = await r.json();
      if (body.parts.length > 1) { published = { day: d, body }; break; }
    }
    expect(published, "第 3 周要有一天拆成几部分").toBeTruthy();
    const parts = published.body.parts as { id: string; envelope: any }[];
    parts.forEach((p, i) => {
      expect(p.envelope.course.coaching.part).toEqual({ n: i + 1, of: parts.length });
      expect(p.envelope.course.coaching.training).toBe(true);
    });
    const rows = s.ctx.getDb().prepare("SELECT part, parts, status, course_id, legacy_path FROM courses WHERE profile_id = ? AND week = 3 AND day = ? ORDER BY part").all(pid, published.day) as any[];
    expect(rows.map((r) => [r.part, r.parts, r.status])).toEqual(parts.map((_, i) => [i + 1, parts.length, "active"]));
    expect(new Set(rows.map((r) => r.course_id)).size).toBe(parts.length);
    expect(rows[0].legacy_path).toMatch(/-第1部分\.json$/);
    // 重新发布：整天几部分一起换掉
    const again = await call(`/api/profiles/${pid}/courses/publish`, "POST", { week: 3, day: published.day });
    expect(again.status).toBe(201);
    const after = s.ctx.getDb().prepare("SELECT status, COUNT(*) AS n FROM courses WHERE profile_id = ? AND week = 3 AND day = ? GROUP BY status").all(pid, published.day) as any[];
    expect(Object.fromEntries(after.map((r) => [r.status, r.n]))).toEqual({ active: parts.length, superseded: parts.length });

    // 排课页：每天的估算和拆分预览照导出算，发布了的课带第几部分；手机 today 也带
    const sched = await (await call(`/api/profiles/${pid}/schedule`)).json();
    expect(sched.dayPreview[published.day].parts).toHaveLength(parts.length);
    expect(sched.dayPreview[published.day].training).toBe(true);
    const mine = sched.activeCourses.filter((c: any) => c.day === published.day);
    expect(mine.map((c: any) => [c.part, c.parts]).sort()).toEqual(parts.map((_, i) => [i + 1, parts.length]));
    // 照成品做的几项照原顺序分到对应的那一部分：每一项只出现在一部分里
    const follows = mine.flatMap((c: any) => c.envelope.follow.map((f: any) => f.name));
    expect(new Set(follows).size).toBe(follows.length);
    // 手机 today：课程带第几部分；档案带"保留培训期提示"（第 1 周练满 3 遍没掌握）
    const today = await (await call(`/api/mobile/today?profileId=${pid}`)).json();
    expect(today.profile.training).toMatchObject({ week: 3, afterMax: true, attempt: 3 });
    expect(today.activeCourses.filter((c: any) => c.day === published.day).map((c: any) => c.part).sort()).toEqual(parts.map((_, i) => i + 1));
    // 第 2 部分要和自己的快照比。确认回应丢失、整天又作废后重试，仍返回此刻的清单。
    const second = mine.find((c: any) => c.part === 2);
    const c = second.envelope.course;
    const upload = () => call("/api/mobile/sessions", "POST", {
      profileId: pid, idempotencyKey: "part-2", courseRecordId: second.id, courseSnapshotHash: second.snapshotHash,
      session: { schema: SESSION_FORMAT, course: { id: c.id, name: c.name, source: c.source },
        startedAt: day(29) + "T01:00:00.000Z", endedAt: day(29) + "T01:20:00.000Z",
        items: [{ exercise: c.blocks[0].items[0].exercise, setsPlanned: 2, setsDone: 2 }],
        feeling: "正好", symptoms: { pain: false, dizzy: false, chest: false } },
    });
    expect(second.snapshotHash).toBeTruthy();
    const saved = await (await upload()).json();
    expect(saved).toMatchObject({ status: "accepted", staleCourse: false, activeCourseRecordIds: expect.arrayContaining(mine.map((p: any) => p.id)) });
    // 作废其中一部分：整天几部分一起作废
    const inv = await call(`/api/profiles/${pid}/courses/${mine[0].id}/invalidate`, "POST", { reason: "换一天练" });
    expect(inv.status).toBe(200);
    expect((await inv.json()).ids).toHaveLength(parts.length);
    const left = s.ctx.getDb().prepare("SELECT COUNT(*) AS n FROM courses WHERE profile_id = ? AND week = 3 AND day = ? AND status = 'active'").get(pid, published.day) as any;
    expect(left.n).toBe(0);
    const duplicate = await (await upload()).json();
    expect(duplicate.status).toBe("duplicate");
    expect(duplicate.profileVersion).toBeGreaterThan(saved.profileVersion);
    for (const p of mine) expect(duplicate.activeCourseRecordIds).not.toContain(p.id);
    // 手机"今天"的作废列表写明第几部分（不显示成几条同名的"第 3 周 X 日"）
    const today2 = await (await call(`/api/mobile/today?profileId=${pid}`)).json();
    const gone = today2.invalidatedCourses.filter((c: any) => c.week === 3 && c.day === published.day);
    expect(gone.map((c: any) => [c.part, c.parts]).sort()).toEqual(parts.map((_, i) => [i + 1, parts.length]));
    // 自动作废（模板改动、找级）只命中其中一部分时，整天几部分一起作废
    const re = await call(`/api/profiles/${pid}/courses/publish`, "POST", { week: 3, day: published.day });
    expect(re.status).toBe(201);
    const rows2 = s.ctx.getDb().prepare("SELECT id FROM courses WHERE profile_id = ? AND week = 3 AND day = ? AND status = 'active' ORDER BY part").all(pid, published.day) as any[];
    expect(rows2).toHaveLength(parts.length);
    // 同一天重发后再补传旧记录，手机只能保留新课，练习记录也不能重复写入。
    const retried = await (await upload()).json();
    expect(retried.status).toBe("duplicate");
    expect(retried.activeCourseRecordIds).toEqual(expect.arrayContaining(rows2.map(r => r.id)));
    for (const p of mine) expect(retried.activeCourseRecordIds).not.toContain(p.id);
    expect(s.ctx.getDb().prepare("SELECT COUNT(*) AS n FROM workout_sessions").get()).toMatchObject({ n: 1 });
    const db = s.ctx.getDb();
    db.exec("BEGIN IMMEDIATE");
    const hit = invalidateCourseDayInTx(db, pid, rows2[rows2.length - 1].id, "模板改了第 2 部分的动作", new Date().toISOString());
    db.exec("COMMIT");
    expect(hit).toHaveLength(parts.length);
    expect((db.prepare("SELECT COUNT(*) AS n FROM courses WHERE profile_id = ? AND week = 3 AND day = ? AND status = 'active'").get(pid, published.day) as any).n).toBe(0);
    // 培训期截止点只由服务端写：改档案时带上别的日期，照旧保留原值
    const before = (await (await call(`/api/profiles/${pid}`)).json()).profile.trainingSince;
    const patched = await call(`/api/profiles/${pid}`, "PATCH", { patch: { trainingSince: day(60) } });
    expect(patched.status, await patched.clone().text()).toBe(200);
    expect((await (await call(`/api/profiles/${pid}`)).json()).profile.trainingSince).toBe(before);
  });
});

describe("推进前的证据和已生成的计划单", () => {
  async function ok(r: Response, status: number) {
    expect(r.status, await r.clone().text()).toBe(status);
    return r.json() as Promise<Record<string, any>>;
  }

  async function gymWeightWeek(priorVariant = "swap-cable") {
    const { s, call, relogin } = await setup();
    srv = s;
    const product = "18-39岁-健身房版";
    const profile = makeA18HomeProfile(s.ctx.templates.current().manifest, "替代甲", {
      product, venue: "gym", choices: [], segments: [{ n: 1, type: "标准", week: 1, start: day(0), product }],
    });
    const { id } = await ok(await call("/api/profiles", "POST", {
      profile, trainingChoice: false, initialAssessment: { date: day(0), kind: "入门", base: 2, tests: [] },
    }), 201);
    const base = "/api/profiles/" + id;
    const today = async () => ok(await call("/api/mobile/today?profileId=" + id), 200);
    const post = async (url: string, body: unknown, status = 201) => ok(await call(url, "POST", body), status);
    const weight = (date: string, rule: string, to: number) => post(base + "/progress-log", {
      entries: [{ date, move: "gym-seated-row", field: "weight", rule, to }],
    }, 200);
    const advance = async (week: number) => {
      s.setNow(new Date(day(7 * week - 1) + "T03:00:00Z"));
      await relogin();
      const { form } = await post(base + "/reviews/form", { symptoms: false }, 200);
      await post(base + "/reviews", {
        startDate: day(7 * (week - 1)), week, next: "advance", reviewMd: DECLARATION,
        reviewJson: buildReviewRecord(form, fill(form, { trainings: 4, symptoms: false })),
      });
      s.setNow(new Date(day(7 * week) + "T03:00:00Z"));
      await relogin();
    };
    const publish = (week: number) => post(base + "/courses/publish", { week, day: "C" });
    const lesson = async (variant = "swap-cable") => {
      const row = (await today()).activeCourses.find((c: { variant: string; day: string }) => c.day === "C" && c.variant === variant);
      expect(row).toBeDefined();
      const event = {
        schema: DAY_FORMAT, id: "open-" + row.week, date: day(7 * (row.week - 1)), decision: "照常",
        symptoms: { pain: false, dizzy: false, chest: false }, ...(variant ? { equipmentChecked: true } : {}),
        courseRecordId: row.id, batchId: row.batchId, variant: row.variant, half: false, part: row.part, parts: row.parts,
      };
      return { row, event, profileId: id };
    };
    const complete = async (variant: string) => {
      const { row, event, profileId } = await lesson(variant);
      const started = await post("/api/mobile/day-events", { profileId, event });
      expect(started.activeCourseRecordIds).toContain(row.id);
      const course: Course = row.envelope.course;
      s.setNow(new Date(event.date + "T04:00:00Z"));
      const session = buildSession(course, {
        startedAt: new Date(event.date + "T03:01:00Z"), endedAt: new Date(event.date + "T03:21:00Z"),
        feeling: "正好", symptoms: event.symptoms,
        setsDone: Object.fromEntries(course.blocks.flatMap(b => b.items).map((item, i) => [i, item.sets!])),
      });
      const saved = await post("/api/mobile/sessions", {
        profileId, courseRecordId: row.id, courseSnapshotHash: row.snapshotHash, startEventId: event.id,
        idempotencyKey: "gym", completed: true, session,
      });
      expect(saved.hasConflict).toBe(false);
      return row;
    };
    await weight(day(0), "建档", 20);
    await advance(1);
    await publish(2);
    const prior = await lesson(priorVariant);
    await advance(2);
    return { s, base, today, post, publish: () => publish(3), increase: (date = day(14)) => weight(date, "加重", 25), prior, lesson, complete };
  }

  // 现在是 day(14)，进度允许提前登记到明天。无论填哪一天，已含这条日志的课都在登记之后。
  it.each([day(14), day(15)])("先登记加重（%s）再发课，选替代、交记录和作废课程都不推翻已登记的加重", async date => {
    const { base, today, post, publish, increase, complete } = await gymWeightWeek();
    await increase(date);
    await publish();
    const row = await complete("swap-cable");
    await post(base + "/courses/" + row.id + "/invalidate", { reason: "调整日期" }, 200);
    await publish();
    expect((await today()).profile.hasConflict).toBe(false);
  });

  it.each([day(14), day(15)])("先发课再登记加重（%s），旧替代随整批撤下，重发后可练", async date => {
    const { today, post, publish, increase, lesson, complete } = await gymWeightWeek();
    await publish();
    const { profileId, event } = await lesson();
    await increase(date);
    expect((await today()).activeCourses).toEqual([]);
    await post("/api/mobile/day-events", { profileId, event }, 409);
    await publish();
    expect((await complete("swap-cable")).batchId).not.toBe(event.batchId);
  });

  it("发课后补录前一天的加重，也须撤下未包含这条进度的旧批次", async () => {
    const { s, today, publish, increase } = await gymWeightWeek();
    s.setNow(new Date(day(15) + "T03:00:00Z"));
    await publish();
    await increase(day(14));
    expect((await today()).activeCourses).toEqual([]);
    await publish();
    expect((await today()).activeCourses.map((c: { variant: string }) => c.variant)).toContain("swap-cable");
  });

  it.each([[day(14), false], [day(14), true], [day(15), true]] as const)("上周替代开练迟到须撤课，加重后才发布的普通课不能补作依据（加重日期 %s，已练普通课=%s）", async (date, ordinary) => {
    const { base, today, post, publish, increase, lesson, complete, prior: { profileId, event } } = await gymWeightWeek();
    await increase(date);
    await publish();
    const current = await lesson();
    if (ordinary) await complete("");
    const body = { profileId, event, offline: true };
    const receipt = await post("/api/mobile/day-events", body);
    expect(receipt.activeCourseRecordIds).toEqual([]);
    expect((await post("/api/mobile/day-events", body, 200)).status).toBe("duplicate");
    const now = await today();
    expect(now.profile.hasConflict).toBe(true);
    expect(now.profile.conflict.message).toContain("坐姿划船");
    expect(now.activeCourses).toEqual([]);
    await post("/api/mobile/day-events", { profileId, event: { ...current.event, id: "retry" } }, 409);
    expect((await post(base + "/courses/publish", { week: 3, day: "C" }, 409)).code).toBe("PROFILE_CONFLICT_UNRESOLVED");
  });

  it.each(["启动", "取课"])("旧库已有支撑划船替代和无依据加重，%s时拦下，重复核对不重复升版", async (first) => {
    const { s, base, post, today, publish, increase, prior: { profileId, event } } = await gymWeightWeek("swap-row");
    await increase();
    await publish();
    const db = s.ctx.getDb();
    // 合成旧库还没有低位划船，且第 2 周支撑划船的开练记录没挡下第 3 周加重。
    db.prepare("DELETE FROM courses WHERE profile_id=? AND variant='swap-cable'").run(profileId);
    const before = await today();
    expect(before.activeCourses.map((c: { variant: string }) => c.variant).sort()).toEqual(["", "swap-row"]);
    db.prepare("INSERT INTO day_events(profile_id,id,local_day,event_json) VALUES (?,?,?,?)")
      .run(profileId, event.id, event.date, JSON.stringify(event));
    const recheck = () => s.ctx.templates.recheckAll(db, s.getNow()).coursesInvalidated;
    if (first === "启动") expect(recheck()).toBe(2);
    const checked = await today();
    expect(checked.activeCourses).toHaveLength(0);
    expect(checked.profile).toMatchObject({ hasConflict: true, version: before.profile.version + 1 });
    expect(checked.profile.conflict.message).toContain("坐姿划船");
    expect(checked.profile.conflict.message).toMatch(/同步所有设备.*网页「评估与复盘」.*保持停课.*保留实际记录/);
    expect(await post(base + "/reviews/form", { focusConflict: true }, 200)).toMatchObject({ focus: day(7) });
    expect(recheck()).toBe(0);
    expect((await today()).profile.version).toBe(checked.profile.version);
  });

  it("推进前补传使结论失效，不能借追加周次跳过重评。同日更正后允许重练，旧单转历史", async () => {
    const { s, call, relogin } = await setup();
    srv = s;
    const created = await ok(await call("/api/profiles", "POST", {
      profile: makeA18HomeProfile(s.ctx.templates.current().manifest),
      initialAssessment: { date: day(0), kind: "入门", base: 0, tests: [{ id: "pushup-test", level: 2, value: 8 }] },
    }), 201);
    const base = "/api/profiles/" + created.id;
    const pub = await ok(await call(base + "/courses/publish", "POST", { week: 1, day: "A" }), 201);
    await ok(await call(base + "/plan-sheet", "POST", {}), 201);
    s.setNow(new Date(day(6) + "T10:00:00Z"));
    await relogin();
    const assess = (pass: boolean, expectedVersion?: number) => call(base + "/assessments", "POST", { expectedVersion,
      record: { date: day(6), kind: "培训", segment: 1, start: day(0),
        tests: ["covered", "breath", "form", "force"].map(id => ({ id, value: id === "form" && !pass ? 0 : 1 })) } });
    const first = await ok(await assess(true), 201);
    const c = pub.envelope.course;
    const session = { schema: SESSION_FORMAT, course: { id: c.id, name: c.name, source: c.source },
      startedAt: day(5) + "T01:00:00.000Z", endedAt: day(5) + "T01:20:00.000Z",
      items: [{ exercise: c.blocks[0].items[0].exercise, setsPlanned: 2, setsDone: 2, feel: "做不到下限或后面几下变形" }],
      feeling: "正好", symptoms: { pain: false, dizzy: false, chest: false } };
    await ok(await call("/api/mobile/sessions", "POST", {
      profileId: created.id, courseRecordId: pub.id, courseSnapshotHash: pub.snapshotHash, session,
    }), 201);
    const rf = (await (await call(base + "/reviews/form", "POST", { symptoms: false })).json()).form as ReviewForm;
    const review = (next: string) => call(base + "/reviews", "POST", {
      startDate: day(0), week: 1, reviewJson: buildReviewRecord(rf, fill(rf, { trainings: 3, symptoms: false })),
      reviewMd: DECLARATION + "\n\n第 1 周", next,
    });
    expect((await ok(await review("advance"), 422)).code).toBe("MASTERY_CHANGED");
    const detail = await (await call(base)).json();
    expect(detail.profile.segments).toHaveLength(1);
    const segs = [...detail.profile.segments, { ...detail.profile.segments[0], start: day(7), week: 2, training: undefined }];
    expect((await ok(await call(base, "PATCH", { patch: { segments: segs } }), 422)).code).toBe("MASTERY_CHANGED");
    await ok(await assess(false, first.version), 409);
    const corrected = await ok(await assess(false), 201);
    expect(corrected.assessment.conclusion.result).toBe("没掌握");
    await ok(await review("advance"), 422);
    await ok(await review("repeat"), 201);
    const docs = () => call(base + "/documents").then(r => r.json()).then(r => r.documents as any[]);
    expect((await docs()).filter(d => d.currentPlan)).toHaveLength(0);
    expect((await docs()).some(d => d.docType === "plan" && d.readonlyLegacy)).toBe(true);
    s.setNow(new Date(day(7) + "T10:00:00Z"));
    await relogin();
    await ok(await call(base + "/plan-sheet", "POST", {}), 201);
    expect((await docs()).filter(d => d.currentPlan).map(d => d.weekStart)).toEqual([day(7)]);
  });

  it.each([true, false])("收紧条件与旧静蹲测量、计划单（已有单 %s）", async made => {
    const { s, call } = await setup();
    srv = s;
    const product = "18-39岁-纯徒手版";
    const initialAssessment = { date: day(0), kind: "入门", base: 0, tests: [
      { id: "pushup-test", level: 2, value: 8 }, { id: "wallsit-test", value: 45, depth: "大腿和地面平行" },
    ] };
    const profile = makeA18HomeProfile(s.ctx.templates.current().manifest, "静蹲甲", {
      product, venue: "bw", segments: [{ n: 1, type: "标准", week: 1, start: day(0), product }],
    });
    const created = await ok(await call("/api/profiles", "POST", { profile, initialAssessment }), 201);
    const base = "/api/profiles/" + created.id;
    await ok(await call(base + "/courses/publish", "POST", { week: 1, day: "B" }), 201);
    if (made) await ok(await call(base + "/plan-sheet", "POST", {}), 201);
    const patch = { conditions: made ? { 高血压: true } : {} };
    await ok(await call(base, "PATCH", { patch: { ...patch, wake: "25:99" } }), 422);
    const rows = () => s.ctx.getDb().prepare("SELECT assessment_json FROM assessments WHERE profile_id=?").all(created.id) as { assessment_json: string }[];
    expect(JSON.parse(rows()[0].assessment_json).wallSitWithoutHypertension).toBeUndefined();
    const changed = await ok(await call(base, "PATCH", { patch }), 200);
    expect(changed.invalidatedCourses).toHaveLength(1);
    expect(JSON.parse(rows()[0].assessment_json)).toMatchObject({ wallSitWithoutHypertension: true, tests: initialAssessment.tests });
    if (made) {
      expect(changed.profile.screening.recheckPending).toBe(true);
      await ok(await call(base + "/plan-sheet", "POST", {}), 422);
      await ok(await call(base, "PATCH", {
        expectedVersion: changed.version, screeningReviewed: true,
        patch: { screening: screeningAllNo(s.ctx.templates.current().manifest, "a18", day(0)) },
      }), 200);
    }
    const fresh = await ok(await call(base + "/plan-sheet", "POST", {}), 201);
    expect(fresh.contentMd).not.toContain("派克俯卧撑");
    await ok(await call(base + "/assessments", "POST", { record: { ...initialAssessment, wallSitWithoutHypertension: true } }), 422);
    await ok(await call(base + "/assessments", "POST", { record: initialAssessment }), 422);
  });

  it("按次轮换用已练记录，计划、预览和发布选同一动作。手选时另按本次选择预览", async () => {
    const { s, call, relogin } = await setup();
    srv = s;
    const product = "18-39岁-健身房版";
    const profile = makeA18HomeProfile(s.ctx.templates.current().manifest, "轮换甲", {
      product, venue: "gym", segments: [{ n: 1, type: "标准", week: 1, start: day(0), product }],
    });
    const created = await ok(await call("/api/profiles", "POST", { profile, initialAssessment: { date: day(0), kind: "入门", base: 0, tests: [] } }), 201);
    const base = "/api/profiles/" + created.id;
    let week = 1;
    const publish = (extra = {}) => call(base + "/courses/publish", "POST", { week, day: "A", ...extra });
    const first = await ok(await publish(), 201);
    const c = first.envelope.course;
    await ok(await call("/api/mobile/sessions", "POST", {
      profileId: created.id, courseRecordId: first.id, courseSnapshotHash: first.snapshotHash,
      session: { schema: SESSION_FORMAT, course: { id: c.id, name: c.name, source: c.source },
        startedAt: day(0) + "T01:00:00.000Z", endedAt: day(0) + "T01:20:00.000Z",
        items: [{ exercise: c.blocks[0].items[0].exercise, setsPlanned: 2, setsDone: 2 }],
        feeling: "正好", symptoms: { pain: false, dizzy: false, chest: false } },
    }), 201);
    s.setNow(new Date(day(6) + "T03:00:00Z"));
    await relogin();
    await ok(await call(base + "/assessments", "POST", {
      record: { date: day(6), kind: "培训", segment: 1, start: day(0),
        tests: ["covered", "breath", "form", "force"].map(id => ({ id, value: 1 })) },
    }), 201);
    const rf = (await ok(await call(base + "/reviews/form", "POST", { symptoms: false }), 200)).form as ReviewForm;
    await ok(await call(base + "/reviews", "POST", {
      startDate: day(0), week, reviewJson: buildReviewRecord(rf, fill(rf, { trainings: 4, symptoms: false })),
      reviewMd: DECLARATION + "\n\n第 1 周", next: "advance",
    }), 201);
    s.setNow(new Date(day(7) + "T03:00:00Z"));
    await relogin();
    week = 2;
    const sched = await ok(await call(base + "/schedule"), 200);
    expect(JSON.stringify(sched.dayPreview.A)).toContain("平板");
    const sheet = await ok(await call(base + "/plan-sheet", "POST", {}), 201);
    expect(sheet.contentMd.split("### B 日")[0]).toContain("平板");
    const second = await ok(await publish(), 201);
    expect(second.envelope.course.source.picks.A6A7).toBe("plank");
    const picks = { A6A7: "dead-bug" };
    const custom = await ok(await call(base + "/schedule/preview", "POST", { day: "A", picks }), 200);
    expect(JSON.stringify(custom.preview)).toContain("死虫");
    const selected = await ok(await publish({ picks }), 201);
    expect(selected.envelope.course.source.picks).toEqual(picks);
    // 自动轮换此刻会选平板，取课复核仍应保留手选的死虫。
    const today = await ok(await call(`/api/mobile/today?profileId=${created.id}`), 200);
    expect(today.activeCourses).toContainEqual(expect.objectContaining({ id: selected.id }));
  });

  it("满 40 岁尚未换版时才明确骨量低，停用旧同意，不加记变更日期，重新填写后放行", async () => {
    const { s, call, relogin } = await setup();
    srv = s;
    const manifest = s.ctx.templates.current().manifest;
    const start = "2026-11-30", today = "2026-12-01";
    s.setNow(new Date(start + "T03:00:00Z"));
    await relogin();
    const profile = makeA18HomeProfile(manifest, "换版前", {
      birth: "1986-12", startDate: start, screening: screeningAllNo(manifest, "a18", start, true),
    });
    profile.segments[0].start = start;
    const initialAssessment = { date: start, kind: "入门", base: 0, tests: [{ id: "pushup-test", level: 2, value: 8 }] };
    const created = await ok(await call("/api/profiles", "POST", { profile, initialAssessment }), 201);
    const base = "/api/profiles/" + created.id;
    const publish = () => call(base + "/courses/publish", "POST", { week: 1, day: "A" });
    await ok(await publish(), 201);
    s.setNow(new Date(today + "T03:00:00Z"));
    await relogin();
    const changed = await ok(await call(base, "PATCH", { patch: { conditions: { 高血压: false, 骨质疏松: true } } }), 200);
    expect(changed.profile.boneKnownSince).toBeUndefined();
    expect(changed.profile.screening).toMatchObject({ doctorCleared: false, doctorDate: start });
    expect(changed.invalidatedCourses).toHaveLength(1);
    await ok(await publish(), 422);
    expect(changed.profile.screening.recheckPending).toBe(true);
    const checked = await ok(await call(base, "PATCH", {
      expectedVersion: changed.version, screeningReviewed: true,
      patch: { screening: screeningAllNo(manifest, "a18", today) },
    }), 200);
    await ok(await publish(), 422);
    const screening = { ...checked.profile.screening, doctorCleared: true, doctorDate: today };
    await ok(await call(base, "PATCH", { patch: { screening } }), 200);
    await ok(await publish(), 201);
  });

  it("后来得知骨量低，旧的医生同意不放行。条件可保存，计划和课同时暂停", async () => {
    const { s, call, relogin } = await setup();
    srv = s;
    const manifest = s.ctx.templates.current().manifest;
    const product = "40-64岁-居家版";
    const profile = makeA18HomeProfile(manifest, "中年甲", {
      age: "a40", stage: "40–64 岁", birth: "1978-01", product, screening: screeningAllNo(manifest, "a40", day(0), true),
      segments: [{ n: 1, type: "标准", week: 1, start: day(0), product }],
    });
    const initialAssessment = { date: day(0), kind: "入门", base: 0, prereqs: { checkup: true, bpOk: true }, tests: [{ id: "pushup-test", level: 2, value: 8 }] };
    const created = await ok(await call("/api/profiles", "POST", { profile, initialAssessment }), 201);
    const base = "/api/profiles/" + created.id;
    const publish = () => call(base + "/courses/publish", "POST", { week: 1, day: "A" });
    await ok(await publish(), 201);
    await ok(await call(base + "/plan-sheet", "POST", {}), 201);
    s.setNow(new Date(day(1) + "T10:00:00Z"));
    await relogin();
    const changed = await ok(await call(base, "PATCH", { patch: { conditions: { 高血压: false, 骨质疏松: true }, boneKnownSince: day(0) } }), 200);
    expect(changed.profile.boneKnownSince).toBe(day(1));
    expect(changed.invalidatedCourses).toHaveLength(1);
    await ok(await publish(), 422);
    await ok(await call(base + "/plan-sheet", "POST", {}), 422);
    expect(changed.profile.screening.recheckPending).toBe(true);
    await ok(await call(base, "PATCH", {
      expectedVersion: changed.version, screeningReviewed: true,
      patch: { screening: screeningAllNo(manifest, "a40", day(1)) },
    }), 200);
    await ok(await publish(), 422);
    await ok(await call(base, "PATCH", { patch: { screening: screeningAllNo(manifest, "a40", day(1), true) } }), 200);
    await ok(await publish(), 201);
  });
});
