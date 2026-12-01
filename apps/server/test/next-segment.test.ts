// v4 阶段 9-0a：开下一段的接口和助手工具（docs/v4 阶段 9-0 子方案（开下一段）.md r2 第五、六节）。
// 照网页的走法：建档 → 四周复盘（表单）→ 段末评估（表单）→ 列选项 → 开第 2 段；409、重复提交、审计、旧课作废、撤回；助手不经确认不写、不代答培训期。
import { afterEach, describe, expect, it } from "vitest";
import { ASSESS_FORMAT, buildAssessmentRecord, buildReviewRecord, DECLARATION, fieldVisible, type AssessmentForm, type ReviewForm } from "@yangxia/course-core";
import type { AgentEvent, AgentRuntime, AgentTurnRequest } from "../src/agent/runtime/interface.ts";
import { createTestServer, makeA18HomeProfile, TEST_SETUP_CODE, type TestServerHandle } from "./helpers.ts";

let srv: TestServerHandle | null = null;
afterEach(() => {
  srv?.cleanup();
  srv = null;
});

const day = (n: number) => new Date(Date.UTC(2026, 10, 2 + n)).toISOString().slice(0, 10);
const CLI = /npm run|档案\.json|course (export|assess|plan)/;

async function setup(agent?: () => AgentRuntime) {
  const s = await createTestServer({ now: new Date("2026-11-02T03:00:00.000Z"), agentRuntimeFactory: agent });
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
    s.req(path, {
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

/** 建档（入门 base 2：再开一段时培训期是本人选）→ 四周复盘 → 第 4 周发过一节课 → 段末评估。 */
async function toSegmentEnd(env: Awaited<ReturnType<typeof setup>>) {
  const { s, call, relogin } = env;
  const manifest = s.ctx.templates.current().manifest;
  const created = await call("/api/profiles", "POST", {
    profile: makeA18HomeProfile(manifest, "开段甲"),
    initialAssessment: { schema: ASSESS_FORMAT, date: day(0), kind: "入门", base: 2, tests: [{ id: "pushup-test", level: 2, value: 8 }], conclusion: {} },
  });
  expect(created.status).toBe(201);
  const pid = (await created.json()).id as string;
  for (let w = 1; w <= 4; w++) {
    s.setNow(new Date(`${day(7 * w)}T02:00:00.000Z`));
    await relogin();
    if (w === 4) {
      // 第 4 周的课：开下一段以后照旧作废
      s.setNow(new Date(`${day(7 * 3 + 1)}T02:00:00.000Z`));
      await relogin();
      expect((await call(`/api/profiles/${pid}/courses/publish`, "POST", { week: 4, day: "A" })).status).toBe(201);
      s.setNow(new Date(`${day(28)}T02:00:00.000Z`));
      await relogin();
    }
    const rf = (await (await call(`/api/profiles/${pid}/reviews/form`, "POST", { symptoms: false })).json()).form as ReviewForm;
    const reviewJson = buildReviewRecord(rf, fill(rf, { trainings: 4, symptoms: false }));
    const r = await call(`/api/profiles/${pid}/reviews`, "POST", {
      startDate: day(7 * (w - 1)), week: w, reviewJson, reviewMd: `${DECLARATION}\n\n第 ${w} 周`, ...(w < 4 ? { next: "advance" } : {}),
    });
    expect(r.status).toBe(201);
  }
  const ef = (await (await call(`/api/profiles/${pid}/assessments/form?kind=段末`)).json()).form as AssessmentForm;
  const record = buildAssessmentRecord(ef, fill(ef, { "tests.pushup-test.level": 3, "tests.pushup-test.value": 10 }), day(28));
  const ar = await call(`/api/profiles/${pid}/assessments`, "POST", { record });
  expect(ar.status).toBe(201);
  return pid;
}

describe("开下一段：接口", () => {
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
    let step: (req: AgentTurnRequest) => AsyncIterable<AgentEvent> = async function* () {
      yield { type: "done", finishReason: "stop", text: "" };
    };
    const env = await setup(() => ({ id: "mock-llm", streamTurn: (req) => step(req) }));
    srv = env.s;
    const { call } = env;
    const pid = await toSegmentEnd(env);
    const t = await (await call("/api/agent/threads", "POST", { skill: "weekly-review", title: "开段", profileId: pid })).json();
    const threadId = t.thread.id as string;
    const results: Record<string, any> = {};
    step = async function* (req) {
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
