import { stepDownAdmin } from "../src/domain/admin-handover.ts";
// v4 阶段 9-0a：开下一段的接口和助手工具（docs/v4 阶段 9-0 子方案（开下一段）.md r2 第五、六节）。
// 照网页的走法：建档 → 四周复盘（表单）→ 段末评估（表单）→ 列选项 → 开第 2 段；409、重复提交、审计、旧课作废、撤回；助手不经确认不写、不代答培训期。
import { afterEach, describe, expect, it } from "vitest";
import { ASSESS_FORMAT, DAY_FORMAT, buildAssessmentRecord, buildReviewRecord, DECLARATION, fieldVisible, type AssessmentForm, type ReviewForm } from "@yangxia/course-core";
import type { AgentEvent, AgentRuntime, AgentTurnRequest } from "../src/agent/runtime/interface.ts";
import { createTestServer, screeningAllNo, passTrainingWeek, makeA06Profile, makeA13Profile, makeA18HomeProfile, TEST_SETUP_CODE, type TestServerHandle } from "./helpers.ts";

let srv: TestServerHandle | null = null;
afterEach(() => {
  srv?.cleanup();
  srv = null;
});

const day = (n: number) => new Date(Date.UTC(2026, 10, 2 + n)).toISOString().slice(0, 10);
const CLI = /npm run|档案\.json|course (export|assess|plan)/;

async function setup(agent?: () => AgentRuntime, fileBackedDb = false) {
  const s = await createTestServer({ fileBackedDb, now: new Date("2026-11-02T03:00:00.000Z"), agentRuntimeFactory: agent });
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
  return { s, call, relogin, cookie: () => cookie };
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

async function adultTestForm(call: Awaited<ReturnType<typeof setup>>["call"], url: string, draft: object) {
  const checked = await call(url + "/form", "POST", draft);
  expect(checked.status, await checked.clone().text()).toBe(200);
  const { ticket, dayNotice, form } = await checked.json();
  expect(form).toBeUndefined();
  expect(dayNotice).toBeTruthy();
  const request = { ...draft, dayChecked: true, ticket };
  const opened = await call(url + "/form", "POST", request);
  expect(opened.status, await opened.clone().text()).toBe(200);
  return opened.json();
}

/** 建档（入门 base 2：再开一段时培训期是本人选）→ 四周复盘 → 第 4 周发过一节课 → 段末评估。 */
async function toSegmentEnd(env: Awaited<ReturnType<typeof setup>>, patch: Record<string, unknown> = {}, offset = 0) {
  const { s, call, relogin } = env;
  const at = (n: number) => day(offset + n);
  s.setNow(new Date(at(0) + "T03:00Z")); await relogin();
  const manifest = s.ctx.templates.current().manifest;
  const profile = makeA18HomeProfile(manifest, "开段甲", patch);
  profile.startDate = profile.segments[0].start = profile.screening.date = at(0);
  const created = await call("/api/profiles", "POST", {
    profile,
    initialAssessment: { schema: ASSESS_FORMAT, date: at(0), kind: "入门", base: 2, tests: [{ id: "pushup-test", level: 2, value: 8 }], conclusion: {} },
  });
  expect(created.status).toBe(201);
  const pid = (await created.json()).id as string;
  for (let w = 1; w <= 4; w++) {
    s.setNow(new Date(`${at(7 * w)}T02:00:00.000Z`));
    await relogin();
    if (w === 4) {
      // 第 4 周的课：开下一段以后照旧作废
      s.setNow(new Date(`${at(7 * 3 + 1)}T02:00:00.000Z`));
      await relogin();
      expect((await call(`/api/profiles/${pid}/courses/publish`, "POST", { week: 4, day: "A" })).status).toBe(201);
      s.setNow(new Date(`${at(28)}T02:00:00.000Z`));
      await relogin();
    }
    const rf = (await (await call(`/api/profiles/${pid}/reviews/form`, "POST", { symptoms: false })).json()).form as ReviewForm;
    const reviewJson = buildReviewRecord(rf, fill(rf, { trainings: 4, symptoms: false }));
    const r = await call(`/api/profiles/${pid}/reviews`, "POST", {
      startDate: at(7 * (w - 1)), week: w, reviewJson, reviewMd: `${DECLARATION}\n\n第 ${w} 周`, ...(w < 4 ? { next: "advance" } : {}),
    });
    expect(r.status).toBe(201);
  }
  const ef = (await (await call(`/api/profiles/${pid}/assessments/form?kind=段末`)).json()).form as AssessmentForm;
  const record = buildAssessmentRecord(ef, fill(ef, { "tests.pushup-test.level": 3, "tests.pushup-test.value": 10 }), at(28));
  const ar = await call(`/api/profiles/${pid}/assessments`, "POST", { record });
  expect(ar.status).toBe(201);
  return pid;
}

describe("开下一段：接口", () => {
  it("稳定期末周中断，触发评估办完后按缺项指向末周复盘、周期末评估和下一段", async () => {
    const { s, call, relogin } = await setup();
    srv = s;
    const product = "18-39岁-居家版（稳定期）";
    const profile = makeA18HomeProfile(s.ctx.templates.current().manifest, "中断甲", {
      product, focus: { areas: ["训练"] },
      segments: [{ n: 1, type: "标准", phase: "稳定", week: 1, start: day(0), product }],
    });
    const created = await call("/api/profiles", "POST", {
      profile, initialAssessment: { kind: "入门", date: day(0), base: 2, tests: [{ id: "pushup-test", level: 3, value: 10 }] },
    });
    expect(created.status, await created.clone().text()).toBe(201);
    const base = "/api/profiles/" + (await created.json()).id;
    const review = async (week: number) => {
      const form = (await (await call(base + "/reviews/form", "POST", { symptoms: false })).json()).form;
      const response = await call(base + "/reviews", "POST", {
        startDate: day((week - 1) * 7), week, reviewMd: DECLARATION,
        reviewJson: buildReviewRecord(form, fill(form, { trainings: 3, symptoms: false })),
        ...(week < 12 ? { next: "advance" } : {}),
      });
      expect(response.status, await response.clone().text()).toBe(201);
    };
    for (let w = 1; w < 12; w++) {
      s.setNow(new Date(day(7 * w) + "T03:00Z")); await relogin();
      await review(w);
    }
    const date = day(84 + 70);
    s.setNow(new Date(date + "T03:00Z")); await relogin();
    const task = async () => {
      const next = await (await call(base + "/next-segment")).json();
      const result = await (await call(base + "/schedule/check", "POST", { day: "A", expectedVersion: next.version })).json();
      expect(result.publish).toBe("blocked");
      return result.items.find((i: { code: string }) => i.code === "INTERRUPTION");
    };
    expect(await task()).toMatchObject({ target: "assess", kind: "触发", reason: "中断" });
    const submit = async (record: object) => {
      const response = await call(base + "/assessments", "POST", { record });
      expect(response.status, await response.clone().text()).toBe(201);
    };
    await submit({ kind: "触发", date, reasons: ["中断"] });
    expect(await task()).toMatchObject({ target: "review", start: day(77) });
    await review(12);
    const end = await task();
    expect(end).toMatchObject({ target: "assess", kind: "周期末" });
    expect(end).not.toHaveProperty("reason");
    expect(end.message).not.toContain("中断触发");
    const { form } = await (await call(base + "/assessments/form?kind=周期末")).json();
    await submit(buildAssessmentRecord(form, fill(form, {}), date));
    expect(await task()).toMatchObject({ target: "nextSegment" });
  });

  it("列选项 → 409 → 本人没答培训期 422 → 开第 2 段（审计、旧课作废）→ 重复提交 422；返回的报错不露命令行字样", async () => {
    const env = await setup();
    srv = env.s;
    const { call } = env;
    const pid = await toSegmentEnd(env);
    const got = await call(`/api/profiles/${pid}/next-segment`);
    expect(got.status).toBe(200);
    const opts = await got.json();
    expect(opts.declaration).toBe(DECLARATION);
    expect(opts.status).toBe("ready");
    expect(opts.basis).toMatchObject({ kind: "段末", result: "添装备" });
    expect(opts.start).toEqual({ earliest: day(28), latest: day(29), suggested: day(28) });
    expect(opts.options.map((o: { id: string }) => o.id)).toEqual(["repeat-standard", "enter-stable"]);
    expect(opts.options[0].training).toBe("choose");
    expect(JSON.stringify(opts)).not.toMatch(CLI);

    const stale = await call(`/api/profiles/${pid}/next-segment`, "POST", { optionId: "repeat-standard", start: day(28), trainingChoice: false, expectedVersion: opts.version - 1 });
    expect(stale.status).toBe(409);
    const noAnswer = await call(`/api/profiles/${pid}/next-segment`, "POST", { optionId: "repeat-standard", start: day(28), expectedVersion: opts.version });
    expect(noAnswer.status).toBe(422);
    expect((await noAnswer.json()).code).toBe("NEXT_SEGMENT_TRAINING_CHOICE");
    const outOfRange = await call(`/api/profiles/${pid}/next-segment`, "POST", { optionId: "repeat-standard", start: day(30), trainingChoice: false, expectedVersion: opts.version });
    expect(outOfRange.status).toBe(422);

    const ok = await call(`/api/profiles/${pid}/next-segment`, "POST", { optionId: "enter-stable", start: day(28), expectedVersion: opts.version });
    expect(ok.status).toBe(201);
    const body = await ok.json();
    expect(body.segments.at(-1)).toMatchObject({ n: 2, week: 1, phase: "稳定", product: "18-39岁-居家版（稳定期）", start: day(28), training: false });
    expect(body.invalidatedCourses.length).toBeGreaterThan(0);
    const detail = await (await call(`/api/profiles/${pid}`)).json();
    expect(detail.profile.product).toBe("18-39岁-居家版（稳定期）");
    const audit = await (await call(`/api/profiles/${pid}/audit`)).json();
    expect(audit.issues.filter((i: { level: string }) => i.level === "error")).toEqual([]);
    const log = srv.ctx.getDb().prepare("SELECT fields_json, rule_or_reason FROM audit_logs WHERE profile_id = ? AND action = 'segment.open_next'").all(pid) as { fields_json: string; rule_or_reason: string }[];
    expect(log.length).toBe(1);
    expect(JSON.parse(log[0].fields_json)).toEqual(expect.arrayContaining(["segments", "product"]));
    expect(log[0].rule_or_reason).toBe(`enter-stable:${opts.basis.assessment}`);

    // 重复提交：第 2 段已经开了，现在没有可开的
    const again = await call(`/api/profiles/${pid}/next-segment`, "POST", { optionId: "enter-stable", start: day(28), expectedVersion: body.version });
    expect(again.status).toBe(422);
    expect((await (await call(`/api/profiles/${pid}/next-segment`)).json()).status).toBe("notFinished");
  });

  it("撤回：开始日期没到、没发过课可以撤，档案回到第 4 周；开始了就不能撤", async () => {
    const env = await setup();
    srv = env.s;
    const { call } = env;
    const pid = await toSegmentEnd(env);
    const opts = await (await call(`/api/profiles/${pid}/next-segment`)).json();
    const ok = await (await call(`/api/profiles/${pid}/next-segment`, "POST", { optionId: "repeat-standard", start: day(29), trainingChoice: true, expectedVersion: opts.version })).json();
    expect(ok.segments.at(-1)).toMatchObject({ n: 2, start: day(29), training: true });
    // 刷新、切页以后：接口照样说还能撤回（网页照这个显示"开好了"和撤回）
    const reload = await (await call(`/api/profiles/${pid}/next-segment`)).json();
    expect(reload.undoable).toMatchObject({ segment: 2, start: day(29), training: true });
    const undo = await call(`/api/profiles/${pid}/next-segment/undo`, "POST", { expectedVersion: ok.version });
    expect(undo.status).toBe(200);
    const back = await undo.json();
    expect(back.segments.at(-1)).toMatchObject({ n: 1, week: 4 });
    const detail = await (await call(`/api/profiles/${pid}`)).json();
    expect(detail.profile.product).toBe("18-39岁-居家版");
    expect((await (await call(`/api/profiles/${pid}/next-segment`)).json()).status).toBe("ready");
    // 发过这一段的课：不能撤
    const v0 = (await (await call(`/api/profiles/${pid}/next-segment`)).json()).version;
    const again = await (await call(`/api/profiles/${pid}/next-segment`, "POST", { optionId: "repeat-standard", start: day(29), trainingChoice: false, expectedVersion: v0 })).json();
    expect((await call(`/api/profiles/${pid}/courses/publish`, "POST", { week: 1, day: "A" })).status).toBe(201);
    const v1 = (await (await call(`/api/profiles/${pid}`)).json()).version;
    expect((await (await call(`/api/profiles/${pid}/next-segment`)).json()).undoable).toBeNull();
    const pub = await call(`/api/profiles/${pid}/next-segment/undo`, "POST", { expectedVersion: v1 });
    expect(pub.status).toBe(422);
    expect((await pub.json()).code).toBe("NEXT_SEGMENT_UNDO_PUBLISHED");
    expect(again.segments.at(-1).n).toBe(2);
  });

  it("撤回：今天开始的一段已经开始了，不能撤", async () => {
    const env = await setup();
    srv = env.s;
    const { call } = env;
    const pid = await toSegmentEnd(env);
    const v = (await (await call(`/api/profiles/${pid}/next-segment`)).json()).version;
    const today = await (await call(`/api/profiles/${pid}/next-segment`, "POST", { optionId: "repeat-standard", start: day(28), trainingChoice: false, expectedVersion: v })).json();
    expect((await (await call(`/api/profiles/${pid}/next-segment`)).json()).undoable).toBeNull();
    const late = await call(`/api/profiles/${pid}/next-segment/undo`, "POST", { expectedVersion: today.version });
    expect(late.status).toBe(422);
  });
});

describe("开下一段：助手工具", () => {
  it("不经确认不写入；本人选培训期的不答就不发确认卡；确认后写进去", async () => {
    let step: (req: AgentTurnRequest) => AsyncIterable<AgentEvent> = async function*() {
      yield { type: "done", finishReason: "stop", text: "" };
    };
    const env = await setup(() => ({ id: "mock-llm", streamTurn: (req) => step(req) }));
    srv = env.s;
    const { call } = env;
    const pid = await toSegmentEnd(env);
    const t = await (await call("/api/agent/threads", "POST", { skill: "weekly-review", title: "开段", profileId: pid })).json();
    const threadId = t.thread.id as string;
    const results: Record<string, any> = {};
    step = async function*(req) {
      const inspect = req.tools.find((x) => x.name === "inspect_next_segment")!;
      const open = req.tools.find((x) => x.name === "open_next_segment")!;
      results.inspect = await inspect.execute({});
      results.noAnswer = await open.execute({ optionId: "repeat-standard", start: day(28) });
      results.staged = await open.execute({ optionId: "repeat-standard", start: day(28), trainingChoice: false });
      yield { type: "done", finishReason: "stop", text: "请确认开第 2 段。" };
    };
    const r = await call(`/api/agent/threads/${threadId}/messages`, "POST", { text: "这一段练完了，开下一段", skill: "weekly-review" });
    expect(r.status).toBe(200);
    await r.text();
    expect(results.inspect.ok).toBe(true);
    expect(results.inspect.data.options.map((o: { id: string }) => o.id)).toEqual(["repeat-standard", "enter-stable"]);
    expect(results.noAnswer.ok).toBe(false);
    expect(results.noAnswer.code).toBe("NEXT_SEGMENT_TRAINING_CHOICE");
    expect(results.staged.pendingConfirmation).toBe(true);
    expect(results.staged.preview).toMatchObject({ option: "repeat-standard", newEntry: { n: 2, start: day(28), training: false }, training: { result: "choose", answeredByPerson: false } });
    // 确认前还是第 1 段第 4 周
    expect((await (await call(`/api/profiles/${pid}`)).json()).profile.segments.length).toBe(4);
    const confirm = await call(`/api/agent/threads/${threadId}/confirm`, "POST", { confirmationId: results.staged.confirmationId, decision: "confirm" });
    expect(confirm.status).toBe(200);
    const after = (await (await call(`/api/profiles/${pid}`)).json()).profile.segments;
    expect(after.at(-1)).toMatchObject({ n: 2, week: 1, start: day(28), training: false });
  });
});

describe("网页补充开段", () => {
  it("换场地先核对新告知，预览不改档，版本过期回滚，提交保存评估且旧课作废", async () => {
    const env = await setup();
    srv = env.s;
    const oldLevel = { date: day(0), move: "pushup", field: "level", to: 3, rule: "建档" };
    const { call } = env, id = await toSegmentEnd(env, {
      progress: { pushup: { level: 3 } }, progressLog: [oldLevel],
    }), base = "/api/profiles/" + id;
    const product = "18-39岁-纯徒手版";
    const url = base + "/change-plan";
    const before = (await (await call(base + "/assessments")).json()).assessments.length;
    let state = await (await call(url + "?product=" + product)).json();
    while (state.need) {
      const n = state.need;
      const done = await call(url + "/confirm", "POST", { product, expectedVersion: state.version, confirmation: { kind: n.kind, by: n.by, seenVersion: n.notice.version } });
      expect(done.status, JSON.stringify(await done.clone().json())).toBe(200);
      state = await (await call(url + "?product=" + product)).json();
    }
    expect(state.questions.crossing).toBe(false);
    expect(state.questions.groups[0].options.map((x: any) => x.value)).toContain("no-row-support");
    const draft = { product, expectedVersion: state.version, asOf: state.today, wake: "07:00", answers: {}, conditions: { 高血压: false }, choices: ["door-row"] };
    for (const choices of [[], ["a13-bar-row"], ["door-row", "door-row"]]) {
      expect((await call(url + "/form", "POST", { ...draft, choices })).status).toBe(422);
    }
    expect((await call(url + "/form", "POST", { ...draft, dayChecked: true })).status).toBe(422);
    const { form, ticket } = await adultTestForm(call, url, draft);
    const values = fill(form, { "tests.pushup-test.level": 2, "tests.pushup-test.value": 8, "tests.wallsit-test.value": 20 });
    const data = { ...draft, values, ticket, commit: false };
    expect((await call(url, "POST", { ...data, ticket: undefined })).status).toBe(422);
    expect((await call(url, "POST", { ...data, commit: true, conditions: { 高血压: true } })).status).toBe(422);
    const preview = await call(url, "POST", data);
    expect(preview.status, await preview.clone().text()).toBe(200);
    expect((await (await call(base + "/assessments")).json()).assessments).toHaveLength(before);
    const stale = await call(url, "POST", { ...data, commit: true, expectedVersion: state.version - 1 });
    expect(stale.status).toBe(409);
    expect((await (await call(base + "/assessments")).json()).assessments).toHaveLength(before);
    const done = await call(url, "POST", { ...data, commit: true, trainingChoice: false });
    expect(done.status, await done.clone().text()).toBe(200);
    expect((await done.json()).saved).toBe(true);
    const p = (await (await call(base)).json()).profile;
    expect(p.product).toBe(product);
    expect(p.venue).toBe("bw");
    expect(p.choices).toEqual(["door-row"]);
    expect(p.progress).toEqual({});
    expect(p.progressLog).toMatchObject([oldLevel, { date: day(28), rule: "换版", evidence: expect.stringContaining("触发") }]);
    const publish = () => call(base + "/courses/publish", "POST", { week: 1, day: "C" });
    const issued = await publish();
    expect(issued.status, await issued.clone().text()).toBe(201);
    const version = (await (await call(base)).json()).version;
    const change = (choices: string[]) => call(base, "PATCH", { expectedVersion: version, patch: { choices } });
    expect((await change(["a13-bar-row"])).status).toBe(422);
    const updated = await change(["no-row-support"]);
    expect(updated.status, await updated.clone().text()).toBe(200);
    expect((await updated.json()).invalidatedCourses.length).toBeGreaterThan(0);
    expect((await publish()).status).toBe(201);
    expect(p.segments.at(-1)).toMatchObject({ n: 2, week: 1, product });
    expect((await (await call(base + "/assessments")).json()).assessments).toHaveLength(before + 1);
    expect((await call(url, "POST", { ...data, commit: true })).status).toBe(409);
  });

  it("减重同意和专业方案只追加实际日期，拒绝跨年龄项目、未来日期、过期版本", async () => {
    const env = await setup(); srv = env.s;
    const { call } = env, id = await toSegmentEnd(env), base = "/api/profiles/" + id, url = base + "/management";
    const state = await (await call(url)).json();
    const post = (change: object, expectedVersion = state.version) => call(url, "POST", { expectedVersion, change });
    expect((await post({ kind: "addClear", date: day(28), items: ["step"] })).status).toBe(422);
    expect((await post({ kind: "weightClear", date: day(29) })).status).toBe(422);
    expect((await post({ kind: "weightClear", date: day(28) })).status).toBe(200);
    expect((await post({ kind: "dietByPro", date: day(28), pro: true })).status).toBe(409);
    expect((await post({ kind: "dietByPro", date: day(28), pro: true }, state.version + 1)).status).toBe(200);
    const p = (await (await call(base)).json()).profile;
    expect((await post({ kind: "cardioClear", date: day(29) }, state.version + 2)).status).toBe(422);
    expect((await post({ kind: "cardioClear", date: day(27) }, state.version + 2)).status).toBe(200);
    expect((await (await call(url)).json()).latest).toMatchObject({ cardioClear: { date: day(27) }, weightClear: { date: day(28) } });
    expect(p.weightClear).toEqual([{ date: day(28) }]);
    expect(p.dietByPro).toEqual([{ date: day(28), pro: true }]);
  });
});

it("升入初中必须先由新角色看完告知，绑定手机只能签本人，换版复筛与开段一起保存", async () => {
  const env = await setup();
  srv = env.s;
  const { s, call, relogin } = env;
  const when = (i: number) => new Date(Date.UTC(2026, 7, 4 + i)).toISOString().slice(0, 10);
  async function advance(i: number) {
    s.setNow(new Date(when(i) + "T03:00Z"));
    await relogin();
  }
  await advance(0);
  const p = makeA06Profile(s.ctx.templates.current().manifest, "升学甲", { school: { stage: "小学", entry: 2020 } });
  p.startDate = p.segments[0].start = p.screening.date = when(0);
  const created = await call("/api/profiles", "POST", { profile: p, initialAssessment: { schema: ASSESS_FORMAT, kind: "入门", date: when(0), tests: [], conclusion: {} } });
  expect(created.status, await created.clone().text()).toBe(201);
  const id = (await created.json()).id, base = "/api/profiles/" + id;
  for (let w = 1; w <= 4; ++w) {
    await advance(w * 7);
    const rf = (await (await call(base + "/reviews/form", "POST", { symptoms: false })).json()).form;
    const reviewJson = buildReviewRecord(rf, fill(rf, { trainings: 4, symptoms: false, sickDays: 0 }));
    const r = await call(base + "/reviews", "POST", { startDate: when(7 * (w - 1)), week: w, reviewJson, reviewMd: DECLARATION + "\n\n本周", ...(w < 4 ? { next: "advance" } : {}) });
    expect(r.status, await r.clone().text()).toBe(201);
  }
  const end = (await (await call(base + "/assessments/form?kind=段末")).json()).form;
  const saved = await call(base + "/assessments", "POST", { record: buildAssessmentRecord({ ...end, lines: [] }, fill(end, {}), when(28), {}) });
  expect(saved.status, await saved.clone().text()).toBe(201);
  const product = "13-17岁-纯徒手版", url = base + "/change-plan";
  const read = async () => (await call(url + "?product=" + product)).json();
  const code = (await (await call(base + "/pairing-code", "POST", {})).json()).code;
  const pair = await s.req("/api/auth/pair", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code }) });
  expect(pair.status).toBe(201);
  const token = (await pair.json()).token;
  const mobile = (body?: object) => s.req("/api/mobile/change-notice" + (body ? "" : "?profileId=" + id + "&product=" + product), {
    method: body ? "POST" : "GET", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token }, body: body ? JSON.stringify(body) : undefined
  });
  let state = await read();
  expect(state.need?.kind, JSON.stringify(state)).toBe("健康信息");
  expect(state.questions).toBeUndefined();
  for (let i = 0; state.need && i < 4; i++) {
    const n = state.need, expectedVersion = state.version;
    const phoneNeed = (await (await mobile()).json()).need;
    const seenVersion = (n.by === "本人" ? phoneNeed : n).notice.version;
    expect((n.by === "本人" ? n : phoneNeed).notice).toBeUndefined();
    const web = () => call(url + "/confirm", "POST", { product, expectedVersion, confirmation: { kind: n.kind, by: n.by, seenVersion } });
    if (n.by === "本人") {
      expect((await web()).ok).toBe(false);
      expect(phoneNeed.canConfirm).toBe(true);
      const body = { product, expectedVersion, kind: n.kind, profileId: id, seenVersion };
      expect((await mobile({ ...body, seenVersion: "旧版" })).ok).toBe(false);
      const done = await mobile(body);
      expect(done.status, await done.clone().text()).toBe(200);
    } else {
      expect((await mobile({ product, expectedVersion, kind: n.kind, profileId: id, seenVersion })).ok).toBe(false);
      expect((await web()).ok).toBe(true);
    }
    state = await read();
  }
  expect(state.questions?.crossing, JSON.stringify(state)).toBe(true);
  const draft = {
    product, expectedVersion: state.version, asOf: state.today, wake: "07:00", screenDate: state.today, choices: ["door-row"],
    answers: Object.fromEntries(state.questions.items.map((item: string) => [item, "否"])), conditions: {}
  };
  const form = await call(url + "/form", "POST", draft);
  expect(form.status, await form.clone().text()).toBe(200);
  const values = fill((await form.json()).form, { "tests.pushup-test.level": 2, "tests.pushup-test.value": 8, "tests.wallsit-test.value": 20 });
  const done = await call(url, "POST", { ...draft, values, commit: true, outsideExamWeek: true });
  expect(done.status, await done.clone().text()).toBe(200);
  const after = (await (await call(base)).json()).profile;
  expect(after).toMatchObject({ stage: "初中", age: "a13", product });
  expect(after.segments.at(-1).screenedOn).toBe(when(28));
  await advance(29);
  const rescreen = await call(base, "PATCH", { patch: { screening: { ...after.screening, date: when(29) } } });
  expect(rescreen.status, await rescreen.clone().text()).toBe(200);
});

it.each([false,true])("成年交接核对双方，撤销原访问，保留限制并阻止旧库恢复授权，原有青少年本人账号=%s", async linked => {
  const env = await setup(undefined, true);
  const { s, call } = env;
  srv = s;
  const when = (i: number) => new Date(Date.UTC(2026, 7, 4 + i)).toISOString().slice(0, 10);
  const login = async (username: string, password = "DemoPassword123") => {
    const r = await s.req("/api/auth/login", { method: "POST", origin: "http://localhost", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username, password }) });
    expect(r.status).toBe(200);
    const cookie = r.headers.get("set-cookie")!.split(";")[0];
    return (path: string, method = "GET", body?: unknown) => s.req(path, { prepareAdultFixture:true, method, cookie, csrf: method !== "GET", origin: "http://localhost", headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  };
  for (const username of ["guardian", "adult"]) expect((await call("/api/admin/users", "POST", { username, password: "DemoPassword123", role: linked && username==="guardian" ? "admin" : "member" })).status).toBe(201);
  s.setNow(new Date(when(0) + "T03:00Z"));
  let former = await login("guardian");
  const p = makeA13Profile(s.ctx.templates.current().manifest, "毕业甲", { school: { stage: "高中", entry: 2023 }, stage: "高中" });
  p.startDate = p.segments[0].start = when(0);
  p.screening.date = when(28-366); // 交接当天恰好超过筛查有效期。
  const memberId = String(s.ctx.getDb().prepare("SELECT id FROM users WHERE username='adult'").get()!.id);
  const created = await former("/api/profiles", "POST", { profile: p, ...(linked ? {isManaged:true,memberUserId:memberId,memberVerified:true} : {}), initialAssessment: { schema: ASSESS_FORMAT, kind: "入门", date: when(0), base: 2, tests: [], conclusion: {} } });
  expect(created.status, await created.clone().text()).toBe(201);
  const id = (await created.json()).id, base = "/api/profiles/" + id;
  if (linked) {
    await env.relogin();
    stepDownAdmin(s.ctx.getDb(),"guardian","admin",s.getNow(),s.tempDir);
    former = await login("guardian");
  }
  for (let w = 1; w <= 4; w++) {
    s.setNow(new Date(when(w * 7) + "T03:00Z")); former = await login("guardian");
    const rf = (await (await former(base + "/reviews/form", "POST", { symptoms: false })).json()).form;
    const reviewJson = buildReviewRecord(rf, fill(rf, { trainings: 3, symptoms: false }));
    const r = await former(base + "/reviews", "POST", { startDate: when(7 * (w - 1)), week: w, reviewJson, reviewMd: DECLARATION + "\n\n本周", ...(w < 4 ? { next: "advance" } : {}) });
    expect(r.status, await r.clone().text()).toBe(201);
  }
  const end = (await (await former(base + "/assessments/form?kind=段末")).json()).form;
  const endRec = buildAssessmentRecord({ ...end, lines: [] }, fill(end, { "tests.pushup-test.level": 2, "tests.pushup-test.value": 8 }), when(28));
  // 留给已成年的本人在接收并重新确认后补做段末评估。
  const thread = (await (await former("/api/agent/threads", "POST", { skill: "weekly-review", profileId: id, title: "此前对话" })).json()).thread.id;
  const verified = { code: p.code, adult: true, devices: true, access: true };
  const issue = async () => {
    const expectedVersion = (await (await former(base)).json()).version;
    const response = await former(base + "/handover", "POST", { ...verified, recipient: "adult", expectedVersion });
    expect(response.status, await response.clone().text()).toBe(200);
    return (await response.json()).id;
  };
  const product = "18-39岁-纯徒手版", url = base + "/change-plan";
  expect((await former(url + "?product=" + product)).ok).toBe(false);
  let adult = await login("adult");
  expect((await adult(base)).status).toBe(linked ? 200 : 403);
  expect((await (await adult("/api/auth/me")).json()).isTeen).toBe(linked);
  const accept = (code: string) => adult("/api/handover/accept", "POST", { ...verified, id: code, password: "NewSecretExample123" });
  const beforeReset = await issue();
  await env.relogin();
  const recipient = s.ctx.getDb().prepare("SELECT id FROM users WHERE username='adult'").get()!.id;
  // 即使重设为同一密码，旧邀请也不能继续接收。
  expect((await call("/api/admin/users/" + recipient + "/reset-password", "POST", {password:"DemoPassword123"})).status).toBe(200);
  adult = await login("adult");
  expect((await accept(beforeReset)).status).toBe(409);
  const cancelled = await issue();
  await former(base + "/handover", "DELETE");
  expect((await accept(cancelled)).status).toBe(409);
  const pendingInvitation = await issue();
  const pairing = (await (await former(base + "/pairing-code", "POST", {})).json()).code;
  const pair = await s.req("/api/auth/pair", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: pairing }) });
  const token = (await pair.json()).token;
  const phone = (path: string, body: object) => s.req("/api/mobile/" + path, { method: "POST", token, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  expect((await phone("withdraw", {})).ok).toBe(true);
  const consent = (await (await former(base + "/consents")).json()).status.items.find((i: { kind: string }) => i.kind === "健康信息");
  expect((await former(base + "/consents", "POST", { kind: "健康信息", by: "监护人", seenVersion: consent.version })).ok).toBe(true);
  expect((await phone("consents", { kind: "健康信息", seenVersion: consent.version })).ok).toBe(true);
  expect((await (await former(base)).json()).withdrawRequestedAt).toBeNull();
  expect((await accept(pendingInvitation)).status).toBe(409);
  const { backup } = await import("node:sqlite");
  const { readFileSync } = await import("node:fs");
  async function snapshot(name: string) {
    const path = s.tempDir + "/" + name;
    await backup(s.ctx.getDb(), path);
    return readFileSync(path);
  }
  const old = await snapshot("before.db");
  const accepted = await accept(await issue());
  expect(accepted.status, await accepted.clone().text()).toBe(200);
  expect((await former(base)).status).toBe(401);
  expect((await s.req("/api/mobile/profiles", { token })).status).toBe(401);
  expect((await adult(base)).status).toBe(401);
  former = await login("guardian");
  expect((await former(base)).status).toBe(403);
  expect((await former("/api/agent/threads/" + thread)).ok).toBe(false);
  expect((await (await former("/api/agent/threads")).json()).threads).toEqual([]);
  expect(() => s.ctx.restoreSqliteBytes(old)).toThrow(/交接/);
  adult = await login("adult", "NewSecretExample123");
  expect((await (await adult("/api/auth/me")).json()).isTeen).toBe(false);
  const pending = await snapshot("pending.db");
  expect((await adult(base + "/assessments/form?kind=段末")).ok).toBe(false);
  expect((await adult(base + "/pairing-code", "POST", {})).ok).toBe(false);
  let state = await (await adult(url + "?product=" + product)).json();
  expect(state.need?.by, JSON.stringify(state)).toBe("本人");
  expect(state.need.kind).toBe("健康信息");
  expect(state.questions).toBeUndefined();
  for (let i = 0; state.need && i < 2; i++) {
    const n = state.need;
    const response = await adult(url + "/confirm", "POST", { product, expectedVersion: state.version, confirmation: { kind: n.kind, by: n.by, seenVersion: n.notice.version } });
    expect(response.status, await response.clone().text()).toBe(200);
    state = await (await adult(url + "?product=" + product)).json();
  }
  expect(state.questions?.needsBirth, JSON.stringify(state)).toBe(true);
  expect(state.questions.annual).toBe(true);
  const saved = await adult(base + "/assessments", "POST", { record: endRec });
  expect(saved.status, await saved.clone().text()).toBe(201);
  state = await (await adult(url + "?product=" + product)).json();
  const draft = {
    product, expectedVersion: state.version, asOf: state.today, wake: "07:00", birth: "2008-01", screenDate: state.today, choices: ["no-row-support"],
    answers: Object.fromEntries(state.questions.items.map((item: string) => [item, "否"])), conditions: {}
  };
  const { form, ticket } = await adultTestForm(adult, url, draft);
  const values = fill(form, { "tests.pushup-test.level": 2, "tests.pushup-test.value": 8, "tests.wallsit-test.value": 20 });
  const done = await adult(url, "POST", { ...draft, values, ticket, commit: true });
  expect(done.status, await done.clone().text()).toBe(200);
  const after = (await (await adult(base)).json()).profile;
  expect(after).toMatchObject({ age: "a18", product });
  expect(after.segments).toHaveLength(5);
  expect(after.screening.annualFrom).toBe(when(28));
  const records=(await (await adult(base+"/assessments?kind=触发")).json()).assessments;
  expect(records.find((a:{kind:string})=>a.kind==="触发").record.reasons).toEqual(["跨段","满一年"]);
  const current = await snapshot("after.db");
  s.ctx.restoreSqliteBytes(pending);
  adult = await login("adult", "NewSecretExample123");
  const preview = (await (await adult(base + "/withdraw/preview")).json()).preview;
  const deleted = await adult(base + "/withdraw", "POST", { code: p.code, scopeHash: preview.scopeHash });
  expect(deleted.status, await deleted.clone().text()).toBe(200);
  s.ctx.restoreSqliteBytes(current);
  expect(s.ctx.getDb().prepare("SELECT id FROM profiles WHERE id=?").get(id)).toBeUndefined();
  const receipts=s.ctx.getDb().prepare("SELECT profile_id,former,owner FROM ownership_receipts").all();
  expect(receipts).toHaveLength(linked ? 4 : 2);
  expect(receipts.every(r => r.profile_id===null && r.former===null && r.owner===null)).toBe(true);
});

it.each([1, 4])("稳定期第 %i 周满四十，先补开工前提，不改版或提前开新段", async week => {
  const env = await setup(); srv = env.s;
  const offset = week === 4 ? -21 : 0;
  const { call, s } = env, id = await toSegmentEnd(env, { birth: "1986-12" }, offset), base = "/api/profiles/" + id;
  const next = await (await call(base + "/next-segment")).json();
  const enter = await call(base + "/next-segment", "POST", { optionId: "enter-stable", expectedVersion: next.version, start: day(offset + 28) });
  expect(enter.status, await enter.clone().text()).toBe(201);
  if (week === 4) {
    for (let w = 1; w < 4; w++) {
      s.setNow(new Date(day(7 + w * 7) + "T03:00Z")); await env.relogin();
      const rf = (await (await call(base + "/reviews/form", "POST", { symptoms: false })).json()).form;
      const reviewJson = buildReviewRecord(rf, fill(rf, { trainings: 3, symptoms: false }));
      const r = await call(base + "/reviews", "POST", { startDate: rf.start, week: w, reviewJson, reviewMd: DECLARATION + "\n\n本周", next: "advance" });
      expect(r.status, await r.clone().text()).toBe(201);
    }
  }
  s.setNow(new Date(day(29) + "T03:00Z"));
  const conditions = (await (await call(base + "/conditions")).json()).conditions;
  expect(conditions.some((c: { name: string }) => c.name === "骨质疏松")).toBe(true);
  const current = (await (await call(base)).json()).profile;
  const patch = (patch: object) => call(base, "PATCH", { patch });
  const bone = await patch({ conditions: { ...current.conditions, 骨质疏松: true } });
  expect(bone.status, await bone.clone().text()).toBe(200);
  const proof = await patch({ screening: { ...current.screening, doctorCleared: true, doctorDate: day(29) } });
  expect(proof.status, await proof.clone().text()).toBe(200);
  expect((await call(base + "/courses/publish", "POST", { week, day: "A" })).ok).toBe(false);
  const url = base + "/change-plan", product = "40-64岁-纯徒手版";
  let state = await (await call(url + "?product=" + product)).json();
  for (let i = 0; state.need && i < 2; i++) {
    const n = state.need;
    await call(url + "/confirm", "POST", { product, expectedVersion: state.version, confirmation: { kind: n.kind, by: n.by, seenVersion: n.notice.version } });
    state = await (await call(url + "?product=" + product)).json();
  }
  expect(state.questions.preliminary).toBe(true);
  const draft = { product, expectedVersion: state.version, asOf: state.today, answers: {}, conditions: {}, prereqs: { bpOk: true, checkup: true } };
  const no = await call(url + "/form", "POST", { ...draft, prereqs: { checkup: true } });
  expect(no.status).toBe(422);
  const form = await call(url + "/form", "POST", draft);
  expect(form.status, await form.clone().text()).toBe(200);
  expect((await form.json()).form.sections).toEqual([]);
  expect((await call(url, "POST", { ...draft, values: { "tests.pushup-test.value": 8 }, commit: true })).status).toBe(422);
  const done = await call(url, "POST", { ...draft, values: {}, commit: true });
  expect(done.status, await done.clone().text()).toBe(200);
  const p = (await (await call(base)).json()).profile;
  expect(p.age).toBe("a18");
  expect(p.segments.at(-1)).toMatchObject({ n: 2, week, phase: "稳定" });
  expect((await (await call(base + "/next-segment")).json()).status).toBe("notFinished");
});

it.each([[1, false], [4, false], [4, true], [12, false]] as const)("满六十五岁时在第 %i 周，已有末评 %s，停旧课并按长者条件跨龄", async (weeks, assessed) => {
  const env = await setup(); srv = env.s;
  const { call, s, relogin } = env, manifest = s.ctx.templates.current().manifest;
  const stable = weeks === 12;
  const old = "40-64岁-居家版" + (stable ? "（稳定期）" : "");
  const start = day(29 - 7 * weeks), today = day(29);
  s.setNow(new Date(start + "T03:00Z")); await relogin();
  const p = makeA18HomeProfile(manifest, "跨龄甲", {
    age: "a40", stage: "40–64 岁", birth: "1961-12", product: old, startDate: start,
    ...(stable ? { focus: { areas: ["训练"] } } : {}),
    body: "记",
    segments: [{ n: 1, type: "标准", week: 1, start, product: old, ...(stable ? { phase: "稳定" } : {}) }], screening: screeningAllNo(manifest, "a40", start)
  });
  const created = await call("/api/profiles", "POST", {
    profile: p, initialAssessment: {
      schema: ASSESS_FORMAT, kind: "入门", date: start, base: 2,
      body: { height: 175, weight: 70, waist: 80 },
      prereqs: { bpOk: true, checkup: true }, tests: [{ id: "pushup-test", level: 3, value: 10 }], conclusion: {}
    }
  });
  expect(created.status, await created.clone().text()).toBe(201);
  const id = (await created.json()).id, base = "/api/profiles/" + id;
  async function review(startDate: string, week: number, senior = false) {
    const rf = (await (await call(base + "/reviews/form", "POST", { symptoms: false })).json()).form;
    const reviewJson = buildReviewRecord(rf, fill(rf, { trainings: weeks === 4 ? 1 : 3, symptoms: false, ...(senior ? { falls: 0, nearFalls: 0, dizzy: 0 } : {}) }));
    const r = await call(base + "/reviews", "POST", { startDate, week, reviewJson, reviewMd: DECLARATION + "\n\n本周", ...(week < (senior ? 4 : weeks) ? { next: "advance" } : {}) });
    expect(r.status, await r.clone().text()).toBe(201);
  }
  for (let week = 1; week <= weeks; week++) {
    const offset = 29 - 7 * (weeks - week);
    s.setNow(new Date(day(assessed && week === weeks ? offset - 1 : offset) + "T03:00Z")); await relogin();
    await review(day(offset - 7), week);
  }
  if (assessed) {
    const { form } = await (await call(base + "/assessments/form?kind=段末")).json();
    const record = buildAssessmentRecord(form, fill(form, {
      "tests.pushup-test.level": 3, "tests.pushup-test.value": 10, "body.weight": 70, "body.waist": 80,
    }), day(28));
    const saved = await call(base + "/assessments", "POST", { record });
    expect(saved.status, await saved.clone().text()).toBe(201);
    s.setNow(new Date(today + "T03:00Z"));
  }
  expect((await call(base + "/assessments/form?kind=" + (stable ? "周期末" : "段末"))).status).toBe(422);
  expect((await call(base + "/courses/publish", "POST", { week: weeks, day: "A" })).ok).toBe(false);
  const url = base + "/change-plan", product = "65岁以上-椅子辅助版";
  let state = await (await call(url + "?product=" + product)).json();
  for (let i = 0; state.need && i < 2; i++) {
    const n = state.need;
    await call(url + "/confirm", "POST", { product, expectedVersion: state.version, confirmation: { kind: n.kind, by: n.by, seenVersion: n.notice.version } });
    state = await (await call(url + "?product=" + product)).json();
  }
  const draft = {
    product, expectedVersion: state.version, asOf: today, wake: "07:00", walk: 20, screenDate: today, doctorDate: today,
    answers: Object.fromEntries(state.questions.items.map((item: string) => [item, "否"])), conditions: { 家里没有别人: false }
  };
  expect((await call(url + "/form", "POST", { ...draft, doctorDate: undefined })).status).toBe(422);
  const form = await call(url + "/form", "POST", draft);
  expect(form.status, await form.clone().text()).toBe(200);
  const f = (await form.json()).form;
  expect(JSON.stringify(f)).not.toContain("body.weight");
  const tests = { companion: true, "tests.chair-stand-30s.value": 10, "tests.chair-stand-30s.hands": "扶椅子", "tests.chair-stand-30s.done": true };
  const values = fill(f, {
    ...tests, "fallRisk.askedOn": today, "fallRisk.general.fell": false, "fallRisk.general.unsteady": false, "fallRisk.general.fear": false,
    "fallRisk.walk4m": { seconds: 3.5, cane: false, siteOk: true, testedOn: today }, "fallRisk.tug": { seconds: 9, cane: false, siteOk: true, chairOk: true, testedOn: today }
  });
  expect((await call(url, "POST", { ...draft, values: { ...values, companion: false }, commit: true })).ok).toBe(false);
  const done = await call(url, "POST", { ...draft, values, commit: true });
  expect(done.status, await done.clone().text()).toBe(200);
  const switched = (await (await call(base)).json()).profile;
  expect(switched.segments.at(-1)).toMatchObject({ n: 2, week: 1, product, type: weeks === 4 ? "减量" : "标准" });
  expect(switched.body).toBe("不记");
  if (weeks !== 1) return;
  s.setNow(new Date(day(35) + "T03:00Z")); await relogin();
  await passTrainingWeek(s, env.cookie(), id, today, 2, { companion: true });
  for (let week = 1; week <= 4; ++week) {
    s.setNow(new Date(day(29 + week * 7) + "T03:00Z")); await relogin();
    await review(day(29 + (week - 1) * 7), week, true);
  }
  const end = (await (await call(base + "/assessments/form?kind=段末")).json()).form;
  const record = buildAssessmentRecord({ ...end, lines: [] }, fill(end, { ...tests, doctorCleared: true, doctorDate: today, weightDrop: false }), day(57));
  const saved = await call(base + "/assessments", "POST", { record });
  expect(saved.status, await saved.clone().text()).toBe(201);
  const next = await (await call(base + "/next-segment")).json();
  const enter = await call(base + "/next-segment", "POST", { optionId: "enter-stable", expectedVersion: next.version, start: day(57) });
  expect(enter.status, await enter.clone().text()).toBe(201);
  const manage = base + "/management";
  const current = async () => (await call(manage)).json();
  const items = (await current()).items.map((x: { id: string }) => x.id);
  expect(items.length).toBeGreaterThan(1);
  const post = async (change: object, status = 200) => {
    const response = await call(manage, "POST", { expectedVersion: (await current()).version, change: { date: day(57), ...change } });
    expect(response.status, await response.clone().text()).toBe(status);
  };
  const add = { kind: "addOnLog", item: items[0], action: "加" };
  await post(add, 422);
  await post({ kind: "addClear", items });
  await post(add);
  await post({ ...add, item: items[1] }, 422);
  await post({ ...add, action: "减" });
  await post({ ...add, item: items[1] }, 422);
  // 合成旧档缺历史意见。之后的日期不能追认过去，也不能引导倒填到已有记录之前。
  const check = async () => (await call(base + "/schedule/check", "POST", {
    expectedVersion: (await current()).version, day: "A", confirmedNoFall: true,
  })).json();
  const db = s.ctx.getDb();
  expect((await check()).items).not.toContainEqual(expect.objectContaining({ code: "ADD_CLEAR" }));
  s.setNow(new Date(day(58) + "T03:00Z"));
  db.prepare("UPDATE profiles SET profile_json=json_set(profile_json,'$.addClear[0].date',?) WHERE id=?").run(day(58), id);
  expect((await check()).items).toContainEqual(expect.objectContaining({ code: "ADD_CLEAR", target: null }));
  await post({ kind: "addClear", items }, 422);
  db.prepare("UPDATE profiles SET profile_json=json_remove(profile_json,'$.addClear') WHERE id=?").run(id);
  expect((await check()).items).toContainEqual(expect.objectContaining({ code: "ADD_CLEAR", target: "clearance" }));
  await post({ kind: "addClear", items });
  expect((await check()).items).not.toContainEqual(expect.objectContaining({ code: "ADD_CLEAR" }));
});

it("换版预览后补传当天停止记录，旧提交和重新预览都不能跨过限制", async () => {
  const env = await setup(); srv = env.s;
  const { call } = env, id = await toSegmentEnd(env), base = "/api/profiles/" + id, url = base + "/change-plan", product = "18-39岁-纯徒手版";
  const read = async () => (await call(url + "?product=" + product)).json();
  let state = await read();
  for (let i = 0; state.need && i < 2; i++) {
    const n = state.need;
    await call(url + "/confirm", "POST", { product, expectedVersion: state.version, confirmation: { kind: n.kind, by: n.by, seenVersion: n.notice.version } });
    state = await read();
  }
  const draft = { product, expectedVersion: state.version, asOf: state.today, wake: "07:00", answers: {}, conditions: {}, choices: ["table-row"] };
  const { form, ticket } = await adultTestForm(call, url, draft);
  const values = fill(form, { "tests.pushup-test.level": 2, "tests.pushup-test.value": 8, "tests.wallsit-test.value": 20 });
  const preview = await call(url, "POST", { ...draft, values, ticket, commit: false });
  expect(preview.status, await preview.clone().text()).toBe(200);
  const before = await (await call(base + "/assessments")).json();
  const upload = await call("/api/mobile/day-events", "POST", { profileId: id, offline: true, event: { schema: DAY_FORMAT, id: "late-stop", date: state.today, decision: "今天不练", symptoms: { pain: false, dizzy: false, chest: false } } });
  expect(upload.status, await upload.clone().text()).toBe(201);
  expect((await call(url, "POST", { ...draft, values, ticket, commit: true })).status).toBe(409);
  expect((await call(url, "POST", { ...draft, expectedVersion: (await read()).version, values, ticket, commit: false })).status).toBe(422);
  expect((await (await call(base + "/assessments")).json()).assessments).toEqual(before.assessments);
  expect((await (await call(base)).json()).profile.product).toBe("18-39岁-居家版");
});

it("高中毕业但未满十八岁，按原角色确认后只补年月，继续按高中处理", async () => {
  const env = await setup(); srv = env.s;
  const { s, call, relogin } = env;
  s.setNow(new Date("2026-08-31T03:00Z")); await relogin();
  const p = makeA13Profile(s.ctx.templates.current().manifest, "未满甲", { school: { stage: "高中", entry: 2023 }, stage: "高中" });
  p.startDate = p.segments[0].start = p.screening.date = "2026-08-31";
  const created = await call("/api/profiles", "POST", { profile: p, initialAssessment: { schema: ASSESS_FORMAT, kind: "入门", date: p.startDate, base: 2, tests: [], conclusion: {} } });
  expect(created.status, await created.clone().text()).toBe(201);
  const id = (await created.json()).id, base = "/api/profiles/" + id;
  s.setNow(new Date("2026-09-01T03:00Z")); await relogin();
  const info = (await (await call("/api/profiles")).json()).profiles[0];
  expect(info.graduateWithoutBirth).toBe(true);
  const send = (birth: string) => call(base + "/graduate", "POST", { expectedVersion: info.version, birth });
  expect((await send("2008-05")).status).toBe(422);
  const result = await send("2008-12");
  expect(result.status, await result.clone().text()).toBe(200);
  expect((await (await call(base)).json()).profile).toMatchObject({ birth: "2008-12", age: "a13", stage: "高中" });
});

it("超过筛查有效期后可以先更新答案，满一年评估未补仍停课", async () => {
  const env = await setup(); srv = env.s;
  const { s, call } = env, manifest = s.ctx.templates.current().manifest;
  const p = makeA18HomeProfile(manifest, "复筛甲", { screening: screeningAllNo(manifest, "a18", day(-365)) });
  const made = await call("/api/profiles", "POST", {
    profile: p, initialAssessment: {
      schema: ASSESS_FORMAT, kind: "入门", date: day(0), base: 2,
      tests: [{ id: "pushup-test", level: 2, value: 8 }], conclusion: {}
    }
  });
  expect(made.status, await made.clone().text()).toBe(201);
  const base = "/api/profiles/" + (await made.json()).id;
  s.setNow(new Date(day(1) + "T03:00Z"));
  const update = () => call(base, "PATCH", { patch: { screening: { ...p.screening, date: day(1) } } });
  const saved = await update();
  expect(saved.status, await saved.clone().text()).toBe(200);
  expect((await (await update()).json()).profile.screening.annualFrom).toBe(day(1));
  const publish = () => call(base + "/courses/publish", "POST", { week: 1, day: "A" });
  expect((await publish()).ok).toBe(false);
  const record = { schema: ASSESS_FORMAT, date: day(1), kind: "触发", reasons: ["满一年"] };
  const result = await call(base + "/assessments", "POST", { record });
  expect(result.status, await result.clone().text()).toBe(201);
  expect((await publish()).status).toBe(201);
});
