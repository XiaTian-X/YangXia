import { stepDownAdmin } from "../src/domain/admin-handover.ts";
// v4 阶段 9-0a：开下一段的接口和助手工具（docs/v4 阶段 9-0 子方案（开下一段）.md r2 第五、六节）。
// 照网页的走法：建档 → 四周复盘（表单）→ 段末评估（表单）→ 列选项 → 开第 2 段；409、重复提交、审计、旧课作废、撤回；助手不经确认不写、不代答培训期。
import { afterEach, describe, expect, it } from "vitest";
import { ACTIVITY_FORMAT, ASSESS_FORMAT, DAY_FORMAT, buildAssessmentRecord, buildReviewRecord, buildSession, DECLARATION, fieldVisible, type AssessmentForm, type Course, type ReviewForm } from "@yangxia/course-core";
import { loadProfileState } from "../src/db/bundle.ts";
import { putEntry } from "../src/db/calendar.ts";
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
async function toSegmentEnd(env: Awaited<ReturnType<typeof setup>>, patch: Record<string, unknown> = {}, offset = 0,
  opts: { trainings?: number[]; managed?: boolean } = {}) {
  const { s, call, relogin } = env;
  const at = (n: number) => day(offset + n);
  s.setNow(new Date(at(0) + "T03:00Z")); await relogin();
  const manifest = s.ctx.templates.current().manifest;
  const profile = makeA18HomeProfile(manifest, "开段甲", patch);
  profile.startDate = profile.segments[0].start = profile.screening.date = at(0);
  const tests = [{ id: "pushup-test", level: 2, value: 8 },
    ...(profile.venue === "bw" ? [{ id: "wallsit-test", value: 20 }] : [])];
  const created = await call("/api/profiles", "POST", {
    profile, isManaged: opts.managed,
    initialAssessment: { schema: ASSESS_FORMAT, date: at(0), kind: "入门", base: 2, conclusion: {},
      ...(profile.age === "a40" ? { prereqs: { checkup: true, bpOk: true } } : {}),
      ...(profile.venue === "gym" ? {} : { tests }) },
  });
  expect(created.status, await created.clone().text()).toBe(201);
  const pid = (await created.json()).id as string;
  await finishStarter(env, pid, offset, opts.trainings);
  return pid;
}

/** 五份复盘时，第 3 周重练一遍。两遍的记录按各自起日保存。 */
async function finishStarter(env: Awaited<ReturnType<typeof setup>>, pid: string, offset: number, trainings = [4, 4, 4, 4]) {
  const { s, call, relogin } = env;
  const at = (n: number) => day(offset + n);
  const weeks = trainings.length === 5 ? [1, 2, 3, 3, 4] : [1, 2, 3, 4];
  for (const [i, w] of weeks.entries()) {
    s.setNow(new Date(`${at(7 * (i + 1))}T02:00:00.000Z`));
    await relogin();
    if (w === 4) {
      // 第 4 周的课：开下一段以后照旧作废
      s.setNow(new Date(`${at(7 * i + 1)}T02:00:00.000Z`));
      await relogin();
      expect((await call(`/api/profiles/${pid}/courses/publish`, "POST", { week: 4, day: "A" })).status).toBe(201);
      s.setNow(new Date(`${at(7 * (i + 1))}T02:00:00.000Z`));
      await relogin();
    }
    const rf = (await (await call(`/api/profiles/${pid}/reviews/form`, "POST", { symptoms: false })).json()).form as ReviewForm;
    const reviewJson = buildReviewRecord(rf, fill(rf, { trainings: trainings[i], symptoms: false }));
    const r = await call(`/api/profiles/${pid}/reviews`, "POST", {
      startDate: at(7 * i), week: w, reviewJson, reviewMd: `${DECLARATION}\n\n第 ${w} 周`,
      ...(w < 4 ? { next: weeks[i + 1] === w ? "repeat" : "advance" } : {}),
    });
    expect(r.status, await r.clone().text()).toBe(201);
  }
  const ef = (await (await call(`/api/profiles/${pid}/assessments/form?kind=段末`)).json()).form as AssessmentForm;
  const record = buildAssessmentRecord(ef, fill(ef, { "tests.pushup-test.level": 3, "tests.pushup-test.value": 10 }), at(7 * weeks.length));
  const ar = await call(`/api/profiles/${pid}/assessments`, "POST", { record });
  expect(ar.status, await ar.clone().text()).toBe(201);
}

const starterProducts = ["18-39岁-居家版", "18-39岁-纯徒手版", "40-64岁-居家版", "40-64岁-纯徒手版"];

async function endReviewCase(product = starterProducts[0], trainings?: number[], managed = false) {
  const env = await setup();
  const { s, call } = env;
  srv = s;
  const older = product.startsWith("40");
  const venue = product.includes("居家") ? "home" : product.includes("徒手") ? "bw" : "gym";
  // 不管有没有重练，都让末周落在 11 月 23–29 日。
  const id = await toSegmentEnd(env, {
    product, venue, choices: venue === "bw" ? ["no-row-support"] : venue === "home" ? ["table-row"] : [],
    ...(older ? { age: "a40", stage: "40–64 岁", birth: "1978-01",
      screening: screeningAllNo(s.ctx.templates.current().manifest, "a40") } : {}),
  }, trainings?.length === 5 ? -7 : 0, { trainings, managed });
  const base = "/api/profiles/" + id;
  const db = s.ctx.getDb();
  const at = async (n: number) => {
    s.setNow(new Date(day(n) + "T02:00Z"));
    await env.relogin();
  };
  const originals = () => db.prepare("SELECT * FROM assessments WHERE profile_id=? ORDER BY id").all(id);
  const post = async (path: string, data: object, status = 201) => {
    const r = await call(base + path, "POST", data);
    const body = await r.json();
    expect(r.status, path + " " + JSON.stringify(body).slice(0, 600)).toBe(status);
    return body;
  };
  const next = async () => (await call(base + "/next-segment")).json();
  const ends = async () => (await (await call(base + "/assessments")).json()).assessments
    .filter((a: { kind: string }) => a.kind === "段末");
  const week = (start = 21) => post("/reviews/form", { startDate: day(start) }, 200);
  const draft = async (patch: object, start = 21) => {
    const { version, form, saved } = await week(start);
    return { expectedVersion: version, startDate: day(start), week: form.week, reviewMd: saved.md,
      reviewJson: { ...saved.record, ...patch } };
  };
  const preview = async (data: object, state: "update" | "unchanged" | "hold") => {
    const { preview } = await post("/reviews", { ...data, preview: true }, 200);
    expect(preview.requiresConfirmation).toBe(true);
    expect(preview.endRevision).toMatchObject({ state, operationId: expect.any(String), message: expect.any(String) });
    return preview;
  };
  const correct = async (patch: object, state: "update" | "unchanged" | "hold", start = 21) => {
    const data = await draft(patch, start);
    const p = await preview(data, state);
    await post("/reviews", { ...data, confirmation: p.confirmation });
    const receipt = await week(start);
    expect(receipt.version).toBe(data.expectedVersion + 1);
    expect(receipt.endReceipt).toMatchObject({ state, operationId: p.endRevision.operationId });
    expect(receipt.saved.record).toEqual(data.reviewJson);
    return receipt;
  };
  const pain = async (date: string) => {
    const event = { schema: DAY_FORMAT, id: "pain-" + date, date, decision: "今天不练",
      symptoms: { pain: true, dizzy: false, chest: false } };
    const response = await call("/api/mobile/day-events", "POST", { profileId: id, event, offline: true });
    expect(response.status, await response.clone().text()).toBe(201);
  };
  return { env, db, id, base, at, post, originals, next, ends, week, draft, preview, correct, pain };
}

async function openFuture(product = starterProducts[0], trainings?: number[], managed = false) {
  const x = await endReviewCase(product, trainings, managed);
  await x.post("/next-segment", { optionId:"enter-stable", start:day(29), expectedVersion:(await x.next()).version });
  return x;
}

describe.each(starterProducts)("开段后更正原周 · %s", { timeout: 20_000 }, product => {
  it.each(["补传","补记","只存后续办"])("%s后联办保留原件，只撤回未来一段，断网可查同一笔", async mode => {
    const { db, id, next, post, originals, ends, week, draft, pain } = await openFuture(product, undefined, mode === "只存后续办");
    const before = originals();
    if (mode !== "补记") await pain(day(27));
    if (mode === "只存后续办") {
      const data = await draft({symptoms:true});
      const p = await post("/reviews", {...data,preview:true}, 200);
      await post("/reviews", {...data,confirmation:p.preview.confirmation});
    }
    const origin = await week();
    expect(origin.crossSegment).toMatchObject({ segment:2, start:day(29), blocked:false, corrected:mode === "只存后续办" });
    if (mode==="补传") expect(origin.crossSegment.reportDate).toBe(day(27));
    const data = {...await draft({symptoms:true}), undoNextSegment:true};
    const {preview:p}=await post("/reviews", {...data,preview:true},200);
    expect(p.withdrawal).toEqual({segment:2,start:day(29)});
    expect(p.endRevision.changes).toMatchObject([{from:"添装备",to:"原样"}]);
    expect(p.requiresConfirmation).toBe(true);
    expect((await week()).weeks).toHaveLength(5);
    expect(await week()).toEqual(origin);
    await post("/reviews",data,409);
    expect(await week()).toEqual(origin);
    const submission = {...data,confirmation:p.confirmation};
    await post("/reviews",submission);
    await post("/reviews",submission,409);
    const result = await post("/reviews/form",{startDate:day(21),receiptOperationId:p.endRevision.operationId},200);
    expect(result.endReceipt).toMatchObject({operationId:p.endRevision.operationId,state:"update",message:expect.stringContaining(day(29))});
    expect(result.weeks).toHaveLength(4);
    expect(result.saved.record.symptoms).toBe(true);
    expect(result.history).toHaveLength(1);
    expect(originals()).toEqual(before);
    expect((await ends())[0].revisions).toHaveLength(1);
    expect((await next()).current.last.n).toBe(1);
    expect((await next()).options.some((o:{id:string})=>o.id==="enter-stable")).toBe(false);
    expect(db.prepare("SELECT count(*) n FROM courses WHERE profile_id=? AND status='active'").get(id)?.n).toBe(0);
    expect(db.prepare("SELECT count(*) n FROM audit_logs WHERE profile_id=? AND action='segment.undo_with_review'").get(id)?.n).toBe(1);
  });
});

describe("跨段联办边界", {timeout:20_000},()=>{
  it.each([
    { symptom: 31, received: 36, blocked: false },
    { symptom: 31, received: 37, blocked: true },
    { symptom: 36, received: 36, blocked: true },
  ])("原末周过期接续，只有间隔不适且新段未开始才联办撤回（不适 +$symptom 天，收到 +$received 天）", async ({ symptom, received, blocked }) => {
    const { db, id, at, next, post, originals, week, draft, pain } = await endReviewCase();
    await at(36);
    const old = await week(), raw = originals();
    await post("/next-segment", { optionId: "enter-stable", start: day(37), expectedVersion: (await next()).version });
    if (received === 37) await at(received);
    await pain(day(symptom));
    const held = await week();
    expect(held.focus).toBe(day(21));
    expect(held.form).toMatchObject({ symptomsLocked: false, pauseGap: { restricted: true } });
    expect(held.crossSegment).toMatchObject({ segment: 2, start: day(37), blocked });
    expect(held.crossSegment.reportDate).toBe(symptom < received ? day(symptom) : undefined);
    const data = { ...await draft({}), undoNextSegment: true };
    if (blocked) {
      expect((await post("/reviews", { ...data, preview: true }, 422)).code).toBe("CROSS_SEGMENT_BLOCKED");
      expect((await week()).weeks).toHaveLength(5);
    } else {
      const { preview } = await post("/reviews", { ...data, preview: true }, 200);
      expect(preview.withdrawal).toEqual({ segment: 2, start: day(37) });
      expect(preview.endRevision.changes).toMatchObject([{ from: "添装备", to: "原样" }]);
      await post("/reviews", { ...data, confirmation: preview.confirmation });
      const read = await week();
      expect(read.weeks).toHaveLength(4);
      expect(read.endReceipt).toMatchObject({ state: "update" });
      expect(read.history).toEqual(old.history);
      expect(db.prepare("SELECT undone_by FROM resume_evidence WHERE profile_id=?").get(id)?.undone_by).toBe(read.version);
      expect((await next()).options).not.toContainEqual(expect.objectContaining({ id: "enter-stable" }));
    }
    expect((await week()).saved).toEqual(old.saved);
    expect(originals()).toEqual(raw);
  });

  it("原周补填动作表现时预览列出动作和实际值，预览不会修改复盘", async () => {
    const { post, week, draft } = await openFuture();
    const before = await week();
    const entry = { move: "pushup", allAtTop: false, spare: 0, allDone: true };
    const request = await draft({ moves: [entry] });
    const { preview } = await post("/reviews", { ...request, preview: true }, 200);
    expect(preview.changes).toContain("新增俯卧撑的动作表现（余力次数 0、每组达到上限 否、每组做满 是）");
    expect(await week()).toEqual(before);
  });

  it("原选标准段仍适用，单独更正保留新段，不能反复要求撤回或自动续办",async()=>{
    const {post,draft,week,next,originals}=await endReviewCase();
    await post("/next-segment",{optionId:"repeat-standard",trainingChoice:false,start:day(29),expectedVersion:(await next()).version});
    const before = originals(), input = await draft({symptoms:true});
    expect((await post("/reviews",{...input,undoNextSegment:true,preview:true},422)).code).toBe("CROSS_SEGMENT_UNCHANGED");
    const {preview:p}=await post("/reviews",{...input,preview:true},200);
    await post("/reviews",{...input,confirmation:p.confirmation});
    const after = await week();
    expect(after.crossSegment).toMatchObject({blocked:true,corrected:true,message:expect.stringContaining("目前只能查看")});
    expect(after.saved.record.symptoms).toBe(true);
    expect(after.weeks).toHaveLength(5);
    expect(originals()).toEqual(before);
  });

  it("换模板后重读不出现无效续办，旧预览不能确认，原周和测量仍在",async()=>{
    const {post,draft,week,env,originals,preview}=await openFuture();
    const prior=originals(), request={...await draft({symptoms:true}),undoNextSegment:true};
    const p=await preview(request,"update");
    const current=env.s.ctx.templates.current();
    const old=current.templateHash;
    try {
      Object.assign(current,{templateHash:"b".repeat(64)});
      expect((await week()).crossSegment).toMatchObject({blocked:true,message:expect.stringContaining("模板")});
      await post("/reviews",{...request,confirmation:p.confirmation},422);
      expect((await week()).history).toEqual([]);
      expect(originals()).toEqual(prior);
    } finally { Object.assign(current,{templateHash:old}); }
  });

  it("同日两份评估联办后按办理号回读，旧版本提交、其他周均不能冒领",async()=>{
    const {post,draft,week,next,ends,preview}=await endReviewCase();
    await post("/assessments",{record:(await ends())[0].record});
    await post("/next-segment",{optionId:"enter-stable",start:day(29),expectedVersion:(await next()).version});
    const request={...await draft({symptoms:true}),undoNextSegment:true};
    const p=await preview(request,"update");
    expect(p.endRevision.changes).toHaveLength(2);
    await post("/reviews",{...request,confirmation:p.confirmation});
    expect((await ends()).map((x:{revisions:unknown[]})=>x.revisions.length)).toEqual([1,1]);
    expect((await week()).endReceipt.operationId).toBe(p.endRevision.operationId);
    expect((await post("/reviews/form",{startDate:day(14),receiptOperationId:p.endRevision.operationId},200)).endReceipt).toBeUndefined();
  });

  it("次数变化仍可保持原开段时不撤回，跨过进阶线才可预览；不接受重复、混合或陈旧确认",async()=>{
    const {next,week,post,draft,preview}=await openFuture(starterProducts[0],[4,4,4,3]);
    const keep={...await draft({trainings:2}),undoNextSegment:true};
    expect((await post("/reviews",{...keep,preview:true},422)).code).toBe("CROSS_SEGMENT_UNCHANGED");
    const request={...await draft({trainings:1}),undoNextSegment:true};
    const p=await preview(request,"update");
    for (const mix of [{repeatInstead:true},{next:"repeat"},{profilePatch:{}}])
      await post("/reviews",{...request,...mix,confirmation:p.confirmation},422);
    await post("/reviews",{...request,reviewMd:request.reviewMd+"。",confirmation:p.confirmation},409);
    await post("/reviews",{...request,undoNextSegment:false,confirmation:p.confirmation},409);
    expect((await next()).current.last.n).toBe(2);
    expect((await week()).history).toHaveLength(0);
    await post("/reviews",{...request,confirmation:p.confirmation});
    expect((await next()).current.last.n).toBe(1);
  });

  it("联办各步写入失败都完整回滚，保留原报告、复盘和评估，原编号仍可重试",async()=>{
    const {db,id,originals,post,week,draft,preview,pain,ends}=await openFuture();
    await pain(day(27));
    const before=await week(), raw=originals(), history=await ends();
    const request={...await draft({symptoms:true}),undoNextSegment:true};
    const p=await preview(request,"update");
    const body={...request,confirmation:p.confirmation};
    for (const step of [
      "INSERT ON review_versions", "UPDATE ON reviews", "UPDATE OF profile_json ON profiles",
      "INSERT ON assessment_revisions", "INSERT ON end_review_receipts",
      "INSERT ON audit_logs WHEN NEW.action='segment.undo_with_review'",
    ]) {
      db.exec(`CREATE TEMP TRIGGER fail_step BEFORE ${step} BEGIN SELECT RAISE(ABORT,'test_fail_step'); END`);
      try {
        await post("/reviews",body,500);
      } finally {
        db.exec("DROP TRIGGER fail_step");
      }
      expect(await week(),step).toEqual(before);
      expect(await ends(),step).toEqual(history);
      expect(originals(),step).toEqual(raw);
      expect(db.prepare("SELECT count(*) n FROM day_events WHERE profile_id=?").get(id)?.n,step).toBe(1);
      expect(db.prepare("SELECT count(*) n FROM end_review_receipts WHERE profile_id=?").get(id)?.n,step).toBe(0);
    }
    await post("/reviews",body);
    expect((await week()).weeks).toHaveLength(4);
    expect((await week()).endReceipt.operationId).toBe(p.endRevision.operationId);
  });

  it("跨到新段起日，撤回不能继续；只存原周更正也不撤回新段",async()=>{
    const {env,week,post,draft,preview}=await openFuture();
    const request={...await draft({symptoms:true}),undoNextSegment:true};
    const p=await preview(request,"update");
    env.s.setNow(new Date(day(28)+"T16:00:00.000Z"));
    await env.relogin();
    expect((await week()).crossSegment).toMatchObject({blocked:true,message:expect.stringContaining("开始日期")});
    await post("/reviews",{...request,confirmation:p.confirmation},422);
    const only={...request,undoNextSegment:false};
    const first=await post("/reviews",{...only,preview:true},200);
    await post("/reviews",{...only,confirmation:first.preview.confirmation});
    expect((await week()).weeks).toHaveLength(5);
    expect((await week()).saved.record.symptoms).toBe(true);
  });

  it.each(["published","retired","empty","draft"])("新段仅有日历 %s，不能借没有 courses 记录或已经撤下放行，保留纯草稿",async kind=>{
    const {db,id,env,post,draft,week}=await openFuture();
    const current=loadProfileState(db,id).bundle.profile;
    const row=putEntry(db,id,kind==="empty"?{date:day(29),kind:"empty"}:
      {date:day(29),kind:"recovery",relaxId:"lunch",start:"12:00",end:"12:30"},
      current.product,env.s.ctx.templates.current().templateHash,kind==="draft"?undefined:day(29));
    if(kind==="retired")db.prepare("UPDATE calendar_entries SET status='retired' WHERE id=?").run(row);
    const prior=db.prepare("SELECT * FROM calendar_entries WHERE id=?").get(row);
    const request={...await draft({symptoms:true}),undoNextSegment:true};
    expect((await week()).crossSegment.blocked).toBe(kind!=="draft");
    const response=await post("/reviews",{...request,preview:true},kind==="draft"?200:422);
    if(kind==="draft")await post("/reviews",{...request,confirmation:response.preview.confirmation});
    expect(db.prepare("SELECT * FROM calendar_entries WHERE id=?").get(row)).toEqual(prior);
    expect((await week()).weeks).toHaveLength(kind==="draft"?4:5);
  });

  it("本周真实迟传之外还有来源不明的独立冲突，不凭同一种冲突名称清掉它",async()=>{
    const {db,id,draft,post,week,pain}=await openFuture();
    await pain(day(27));
    db.prepare(`UPDATE profiles SET conflict_json=json_insert(conflict_json,'$.issues[#]',json(?)) WHERE id=?`)
      .run(JSON.stringify({path:"其他周",message:"原始记录待核"}),id);
    expect((await week()).crossSegment.blocked).toBe(true);
    await post("/reviews",{...await draft({symptoms:true}),undoNextSegment:true,preview:true},422);
    expect(db.prepare("SELECT has_conflict FROM profiles WHERE id=?").get(id)?.has_conflict).toBe(1);
  });
});

describe.each(starterProducts)("段末后更正复盘 · %s", { timeout: 20_000 }, product => {
  it.each([false, true])("本人补记不适，手机已有迟传为 %s，确认一次、保留原件并停用旧选项", async late => {
    const { db, id, next, post, originals, ends, week, draft, preview, pain } = await endReviewCase(product);
    const raw = originals(), before = (await ends())[0], originalWeek = await week();
    const old = await next();
    expect(old.options).toContainEqual(expect.objectContaining({ id: "enter-stable" }));
    if (late) {
      await pain(day(27));
      expect((await next()).options).toEqual([]);
      expect((await week()).form.symptomsLocked).toBe(true);
      await post("/reviews", await draft({ symptoms: false }), 422);
    }
    const data = await draft({ symptoms: true });
    const p = await preview(data, "update");
    expect(p.endRevision.changes).toMatchObject([{ date: day(28), from: "添装备", to: "原样" }]);
    expect((await week()).saved).toEqual(originalWeek.saved);
    expect((await week()).history).toEqual([]);
    expect(await ends()).toEqual([before]);
    const confirmed = { ...data, confirmation: p.confirmation };
    await post("/reviews", confirmed);
    // 模拟没收到保存回执。按原周重读，再核对当前依据和原件。
    const read = await week();
    expect(read.endReceipt).toMatchObject({ operationId: p.endRevision.operationId, state: "update" });
    expect(read.saved.record.symptoms).toBe(true);
    expect(read.history).toMatchObject([{ record: originalWeek.saved.record, md: originalWeek.saved.md }]);
    expect((await week(14)).endReceipt).toBeUndefined();
    expect(originals()).toEqual(raw);
    const [item] = await ends();
    expect(item).toMatchObject({ id: before.id, date: day(28), originalConclusionText: before.conclusionText,
      record: { ...before.record, conclusion: { result: "原样", downgraded: true } },
      revisions: [{ from: "添装备", to: "原样", at: expect.any(String) }] });
    expect(item.conclusionText.join("")).toContain("原样");
    expect(loadProfileState(db, id).bundle.assessments.find(a => a.raw.kind === "段末")?.raw).toEqual(item.record);
    const current = await next();
    expect(current.basis).toMatchObject({ result: "原样", date: day(28), assessment: before.logicalPath });
    expect(current.options.map((o: { id: string }) => o.id)).toEqual(["repeat-standard"]);
    if (product.startsWith("40")) {
      expect(current.options[0].tell.join()).toContain("一周没有不适的复盘");
      expect(current.options[0].tell.join()).not.toContain("第 1 周起可以升级");
    }
    expect(current.current.last.n).toBe(1);
    await post("/reviews", confirmed, 409);
    await post("/next-segment", { optionId: "enter-stable", start: day(28), expectedVersion: old.version }, 409);
    await post("/next-segment", { optionId: "enter-stable", start: day(28), expectedVersion: current.version }, 422);
    expect((await ends())[0].revisions).toHaveLength(1);
  });

  it("更正 15→14 不改结论，14→13 不再进阶，恢复 14 后扣最低可行仍不能进阶", async () => {
    const { correct, ends, next, originals } = await endReviewCase(product, [4, 4, 4, 3]);
    const raw = originals();
    await correct({ trainings: 2 }, "unchanged");
    expect((await next()).basis.result).toBe("添装备");
    expect((await ends())[0].revisions ?? []).toHaveLength(0);
    await correct({ trainings: 1 }, "update");
    expect((await next()).basis.result).toBe("原样");
    await correct({ trainings: 2 }, "update");
    expect((await next()).basis.result).toBe("添装备");
    const read = await correct({ minimumTrainings: 1 }, "update");
    expect(read.history.map((h: { record: { trainings: number } }) => h.record.trainings)).toEqual([2, 1, 2, 3]);
    expect((await ends())[0]).toMatchObject({ record: { conclusion: { result: "原样", downgraded: true } },
      revisions: [{ from: "添装备", to: "原样" }, { from: "原样", to: "添装备" }, { from: "添装备", to: "原样" }] });
    expect(originals()).toEqual(raw);
    expect((await next()).basis.adjustment).toContain("最低可行");
  });

  it("第八天另记，重练按最后一遍计次数，前一遍迟传不适仍影响整段", async () => {
    const { week, next, pain, correct, ends } = await endReviewCase(product, [4, 4, 1, 4, 2]);
    await pain(day(28));
    expect((await week()).form.symptomsLocked).toBe(false);
    expect((await ends())[0].record.conclusion.result).toBe("添装备");
    await pain(day(13));
    expect((await week(7)).form).toMatchObject({ week: 3, symptomsLocked: true });
    expect((await week(14)).form).toMatchObject({ week: 3, symptomsLocked: false });
    await correct({ symptoms: true }, "update", 7);
    expect((await week(14)).saved.record).toMatchObject({ trainings: 4, symptoms: false });
    expect((await week()).saved.record.symptoms).toBe(false);
    if (product.startsWith("40")) expect((await next()).options[0].tell.join()).toContain("一周没有不适的复盘");
    expect((await ends())[0].record.conclusion).toMatchObject({ result: "原样", downgraded: true });
    expect((await next()).options).not.toContainEqual(expect.objectContaining({ id: "enter-stable" }));
  });

  it("减量段从 9 练改为 8 练，保留上一段原件且不再回标准段", async () => {
    const { env, id, next, post, correct, ends } = await endReviewCase(product, [3, 3, 3, 2]);
    const first = (await ends())[0];
    const prev = await next();
    expect(prev.basis.result).toBe("减量");
    await post("/next-segment", { optionId: "repeat-reduced", start: day(28), trainingChoice: false, expectedVersion: prev.version });
    await finishStarter(env, id, 28, [3, 2, 2, 2]);
    expect((await next()).basis.result).toBe("回标准段");
    await correct({ trainings: 1 }, "update", 49);
    const second = await next();
    expect(second.basis).toMatchObject({ result: "减量", date: day(56) });
    expect(second.options.map((o: { id: string }) => o.id)).toEqual(["repeat-reduced"]);
    if (product.startsWith("40")) {
      expect(second.options[0].tell.join()).toContain("第 1 周起可以升级");
      await correct({ symptoms:true }, "unchanged", 49);
      const repeated = (await next()).options[0];
      expect(repeated.id).toBe("repeat-reduced");
      expect(repeated.tell.join()).toContain("一周没有不适的复盘");
      expect(repeated.tell.join()).not.toContain("第 1 周起可以升级");
    }
    expect(await ends()).toContainEqual(first);
  });
});

// 升级前没有第 0 版凭据。把另一份同日合成原件按旧格式放进测试库，已认证的记录不动。
function legacyEnd(c: Awaited<ReturnType<typeof endReviewCase>>, audited: boolean) {
  const path = `评估/${day(28)}-段末-2.json`;
  c.db.prepare(`INSERT INTO assessments(id,profile_id,kind,assess_date,logical_path,assessment_json,created_at)
    SELECT 'old-end',profile_id,kind,assess_date,?,assessment_json,coalesce(?,created_at) FROM assessments
    WHERE profile_id=? AND kind='段末'`).run(path, audited ? null : day(28) + "T02:01:00.000Z", c.id);
  if (audited) c.db.prepare(`INSERT INTO audit_logs(id,profile_id,action,rule_or_reason,created_at)
    SELECT 'legacy-assessment',profile_id,'assessment.submit','assess:段末',created_at FROM assessments WHERE id='old-end'`).run();
  return path;
}

describe("段末后更正复盘 · 原件和确认", { timeout: 20_000 }, () => {
  it("过期末周今天收到的不适，次日进入间隔时重新核定，原周不用改成有不适",async()=>{
    const c = await endReviewCase();
    const before = await c.week(), raw = c.originals();
    await c.at(36);
    await c.pain(day(36));
    await c.at(37);
    expect((await c.next()).options).toEqual([]);
    expect(await c.week()).toMatchObject({focus:day(21),endRepair:{start:day(21),canRepair:true}});
    const saved = await c.correct({},"update");
    expect(saved.saved).toEqual(before.saved);
    expect(saved.endRepair).toBeUndefined();
    expect(c.originals()).toEqual(raw);
    expect((await c.ends())[0].record.conclusion.result).toBe("原样");
  });

  it.each([false, true])("原段末评估后补传间隔不适，保留原周和原件，修订后仍能重放（已暂停 %s）", async paused => {
    const { env, at, week, pain, next, correct, originals, ends, post } = await endReviewCase(starterProducts[2]);
    const raw = originals(), old = await week(), [before] = await ends();
    if (paused) await post("/calendar", { action: "pause", date: day(28), expectedVersion: old.version,
      templateHash: env.s.ctx.templates.current().templateHash, confirmReplace: true }, 200);
    await at(paused ? 33 : 36);
    if (!paused) expect((await next()).options).toContainEqual(expect.objectContaining({ id: "enter-stable" }));
    await pain(day(31));
    expect((await next()).options).toEqual([]);
    const held = await week();
    expect(held).toMatchObject({ focus: day(21), endRepair: { start: day(21), canRepair: true } });
    expect(held.form).toMatchObject({ symptomsLocked: false, pauseGap: { restricted: true, trained: false } });
    const saved = await correct({}, "update");
    expect(saved.endRepair).toBeUndefined();
    expect(saved.saved).toEqual(old.saved);
    expect(saved.history).toEqual(old.history);
    expect((await ends())[0]).toMatchObject({ id: before.id, date: day(28), originalConclusionText: before.conclusionText,
      record: { conclusion: { result: "原样", downgraded: true } }, revisions: [{ from: "添装备", to: "原样" }] });
    // 第 0 版尚未收到间隔事实，第 1 版已据此降级。两版都要核实，继续更正不能清除限制。
    await correct({ trainings: 3 }, "unchanged");
    expect(originals()).toEqual(raw);
    if (paused) return;
    const current = await next();
    expect(current.options.map((o: { id: string }) => o.id)).toEqual(["repeat-standard"]);
    expect(current.options[0].tell.join()).toContain("一周没有不适的复盘");
  });

  it("同日旧件缺少间隔记录的历史依据，不猜测原评估当时是否已知", async () => {
    const c = await endReviewCase();
    legacyEnd(c, true);
    const raw = c.originals();
    await c.at(36);
    await c.pain(day(31));
    expect(await c.week()).toMatchObject({ focus: day(21), endRepair: { start: day(21), canRepair: false } });
    const held = await c.preview(await c.draft({}), "hold");
    expect(held.endRevision.message).toContain("间隔限制");
    expect((await c.next()).options).toEqual([]);
    expect(c.originals()).toEqual(raw);
  });

  it("末周已过期才补传原七天内的不适，仍须本人更正原周", async () => {
    const { at, pain, week, post, draft, correct } = await endReviewCase();
    await at(36);
    await pain(day(27));
    const held = await week();
    expect(held.focus).toBe(day(21));
    expect(held.endRepair).toBeUndefined();
    expect(held.form).toMatchObject({ symptomsLocked: true, pauseGap: { restricted: false } });
    expect((await post("/reviews", { ...await draft({}), preview: true }, 422)).code).toBe("REVIEW_SYMPTOMS_MISMATCH");
    const saved = await correct({ symptoms: true }, "update");
    expect(saved.history).toMatchObject([{ record: { symptoms: false } }]);
  });

  it("实际接续后再做段末，保留重练前已知的间隔限制并逐版核实", async () => {
    const { env, db, id, base, at, post, week, pain, next, correct, originals, ends } = await endReviewCase();
    const { s } = env;
    await post("/next-segment", { optionId: "repeat-standard", trainingChoice: false, start: day(28),
      expectedVersion: (await next()).version });
    await at(43);
    await pain(day(38));
    const { form, version } = await week(28);
    expect(form).toMatchObject({ symptomsLocked: false, pauseGap: { restricted: true } });
    const request = { startDate: day(28), week: 1, next: "repeat", date: day(43), intervalChecked: true,
      expectedVersion: version, templateHash: s.ctx.templates.current().templateHash, operationId: crypto.randomUUID(),
      reviewJson: buildReviewRecord(form, fill(form, { trainings: 3, symptoms: false })), reviewMd: DECLARATION };
    const resume = async (confirmation?: string) => {
      const r = await s.req(base + "/return-training", { method: "POST", cookie: env.cookie(), csrf: true,
        origin: "http://localhost", headers: { "Content-Type": "application/json", "X-YangXia-Calendar": "1",
          "X-YangXia-Grant": loadProfileState(db, id).meta.grant_id! },
        body: JSON.stringify({ ...request, preview: !confirmation, confirmation }) });
      expect(r.status, await r.clone().text()).toBe(200);
      return r.json();
    };
    const preview = await resume();
    expect(await resume(preview.confirmation)).toMatchObject({ start: day(43), week: 1 });
    await finishStarter(env, id, 43);
    const raw = originals();
    expect((await week(28)).saved.record).toMatchObject({ trainings: 3, symptoms: false });
    expect((await next()).basis.result).toBe("原样");
    // 13 练本就保持原样，恢复 16 练后仍因间隔不适降为原样。两次修订的差异在降级依据。
    await correct({ trainings: 1 }, "update", 64);
    const currentEnd = async () => (await ends()).find((a: { date: string }) => a.date === day(71));
    expect((await currentEnd()).record.conclusion.downgraded).toBeUndefined();
    await correct({ trainings: 4 }, "update", 64);
    expect(await currentEnd()).toMatchObject({
      record: { conclusion: { result: "原样", downgraded: true } },
      revisions: [{ from: "原样", to: "原样" }, { from: "原样", to: "原样" }],
    });
    expect(originals()).toEqual(raw);
  });

  it("同一条旧审计不能证明额外的同日原件", async () => {
    const c = await endReviewCase();
    legacyEnd(c, true);
    c.db.prepare("DELETE FROM audit_logs WHERE id='legacy-assessment'").run();
    const held = await c.correct({symptoms:true},"hold");
    expect(held.endRepair).toMatchObject({canRepair:false});
    expect(held.endRepair.message).toContain("逐份核实");
  });

  it("首次核实旧件不倒回段末前的更正，第二次更新仍有可重放的依据", async () => {
    const c = await endReviewCase();
    const { db, id } = c;
    legacyEnd(c,true);
    db.prepare(`INSERT INTO review_versions(review_id,profile_version,review_json,review_md,changed_at)
      SELECT id, 3, json_set(review_json,'$.trainings',2),review_md,? FROM reviews WHERE profile_id=? AND start_date=?`)
      .run(day(20)+"T03:00:00.000Z",id,day(0));
    await c.correct({trainings:1},"update");
    await c.correct({trainings:4},"update");
    for (const record of await c.ends()) expect(record.revisions).toHaveLength(2);
  });
  it("同一份复盘换序提交不影响以后核对，迟传未写回原周时不能用别周结论解除限制", async () => {
    const { draft, next, ends, correct, pain, post, preview } = await endReviewCase();
    const original = await draft({});
    const reordered = { ...original, reviewJson: Object.fromEntries(Object.entries(original.reviewJson).reverse()) };
    const confirmation = (await preview(reordered,"unchanged")).confirmation;
    await post("/reviews",{ ...reordered, confirmation });
    await pain(day(27));
    const unrelated = await draft({trainings:3},0);
    const hold = await preview(unrelated,"hold");
    await post("/reviews",{...unrelated, confirmation:hold.confirmation});
    expect((await ends())[0].revisions ?? []).toHaveLength(0);
    expect((await next()).options).toHaveLength(0);
    await correct({symptoms:true},"update");
    expect((await ends())[0].revisions).toHaveLength(1);
    expect((await next()).basis.result).toBe("原样");
  });
  it.each(starterProducts)("%s 补核已存的历史更正，同日新旧两份一并核实，不重复记复盘", async product => {
    const c = await endReviewCase(product);
    const { env, db, id, next, week, correct, ends, originals } = c;
    const last = legacyEnd(c, true);
    const raw = originals();
    const old = await week();
    // 模拟旧服务已经保存不适，并留下了当时的复盘、版本和冲突定位。
    const at = day(28) + "T03:00:00.000Z";
    env.s.setNow(new Date(at));
    db.prepare(`INSERT INTO review_versions(review_id,profile_version,review_json,review_md,changed_at)
      SELECT id,?,review_json,review_md,? FROM reviews WHERE profile_id=? AND start_date=?`)
      .run(old.version, at, id, day(21));
    db.prepare("UPDATE reviews SET review_json=?, updated_at=? WHERE profile_id=? AND start_date=?")
      .run(JSON.stringify({ ...old.saved.record, symptoms: true }), at, id, day(21));
    const conflict = { kind: "late_session_conflict", reviewStart: day(21), detectedAt: at,
      issues: [{ path: day(28) + " 的段末评估 conclusion", message: "结论与当前不一致" }] };
    db.prepare("UPDATE profiles SET version=version+1, has_conflict=1, conflict_json=?, updated_at=? WHERE id=?")
      .run(JSON.stringify(conflict), at, id);
    const held = await week();
    expect(held.endRepair).toMatchObject({ canRepair: true, start: day(21), message: expect.any(String) });
    expect((await next()).options).toEqual([]);
    const fixed = await correct({}, "update");
    expect(fixed.endRepair).toBeUndefined();
    expect(fixed.history).toEqual(held.history);
    expect(fixed.saved).toEqual(held.saved);
    expect(originals()).toEqual(raw);
    const all = await ends();
    expect(all).toHaveLength(2);
    for (const end of all) {
      expect(end.record.conclusion.result).toBe("原样");
      expect(end.revisions).toMatchObject([{ from: "添装备", to: "原样" }]);
    }
    expect((await next()).basis).toMatchObject({ date: day(28), assessment: last, result: "原样" });
  });

  it("同日有一份旧件查不到原审计，只保存更正，不修订任一份，也不让新评估掩盖失配", async () => {
    const c = await endReviewCase();
    const { db, id, next, week, correct, post, originals } = c;
    legacyEnd(c, false);
    const raw = originals();
    const held = await correct({ symptoms: true }, "hold");
    expect(held.endRepair).toMatchObject({ canRepair: false, start: day(21) });
    expect(held.endRepair.message).toMatch(/核实|缺少/);
    expect((await next()).options).toEqual([]);
    expect(db.prepare("SELECT ordinal FROM assessment_revisions WHERE profile_id=? AND ordinal>0").all(id)).toEqual([]);
    const record = JSON.parse(String(raw.find(a => a.kind === "段末")!.assessment_json));
    await post("/assessments", { record, expectedVersion: held.version }, 422);
    expect(originals()).toEqual(raw);
    expect((await week()).saved.record.symptoms).toBe(true);
  });

  it("代管只能确认当前原周和本次更正，跨日、夹带改档、过时请求均不写入", async () => {
    const { env, base, week, draft, next, preview, post, ends, originals } = await endReviewCase(starterProducts[3], undefined, true);
    const raw = originals();
    const data = await draft({ symptoms: true });
    const p = await preview(data, "update");
    const submit = { ...data, confirmation: p.confirmation };
    // 扫码设备就算拿到预览结果也不能代办或查看个人评估。
    const { code } = await post("/pairing-code", {});
    const headers = { "Content-Type": "application/json" };
    const pair = await env.s.req("/api/auth/pair", { method: "POST", headers, body: JSON.stringify({ code }) });
    expect(pair.status).toBe(201);
    const { token } = await pair.json();
    expect((await env.s.req(base + "/assessments", { token })).status).toBe(403);
    expect((await env.s.req(base + "/reviews", { method: "POST", token, headers, body: JSON.stringify(submit) })).status).toBe(403);
    await post("/reviews", data, 409);
    await post("/reviews", { ...submit, reviewMd: data.reviewMd + "改动" }, 409);
    await post("/reviews", { ...submit, reviewJson: { ...data.reviewJson, trainings: 3 } }, 409);
    await post("/reviews", { ...submit, profilePatch: { body: "不记" } }, 422);
    env.s.setNow(new Date(day(29) + "T02:00Z"));
    await post("/reviews", submit, 409);
    expect((await week()).history).toEqual([]);
    expect(originals()).toEqual(raw);
    const fresh = await preview(data, "update");
    expect(fresh.endRevision.operationId).not.toBe(p.endRevision.operationId);
    await post("/reviews", { ...data, confirmation: fresh.confirmation });
    expect((await ends())[0].date).toBe(day(28));
    const opts = await next();
    await post("/next-segment", { optionId: "repeat-standard", trainingChoice: false, start: day(29), expectedVersion: opts.version });
    expect((await week()).endReceipt).toBeUndefined();
    expect((await next()).current.last.n).toBe(2);
  });

  it("另一端补录更早的测量，旧预览作废，逐份核对后仍按实际评估日及同日序号选依据", async () => {
    const { db, id, post, next, draft, preview, ends, originals } = await endReviewCase();
    const [first] = await ends();
    const sameDay = await post("/assessments", { record: first.record });
    const old = await draft({ trainings: 1 });
    const p = await preview(old, "update");
    expect(p.endRevision.changes).toHaveLength(2);
    const earlier = await post("/assessments", { record: { ...first.record, date: day(27) } });
    const raw = originals();
    await post("/reviews", { ...old, confirmation: p.confirmation }, 409);
    const changed = { ...old, expectedVersion: earlier.version };
    await post("/reviews", { ...changed, confirmation: p.confirmation }, 409);
    expect(db.prepare("SELECT ordinal FROM assessment_revisions WHERE profile_id=? ORDER BY ordinal")
      .all(id).map(r => r.ordinal)).toEqual([0, 0, 0]);
    const fresh = await preview(changed, "update");
    expect(fresh.endRevision.changes.map((c: { date: string }) => c.date).sort()).toEqual([day(27), day(28), day(28)]);
    await post("/reviews", { ...changed, confirmation: fresh.confirmation });
    expect(originals()).toEqual(raw);
    expect((await next()).basis).toMatchObject({ result: "原样", assessment: sameDay.logicalPath, date: day(28) });
  });

  it("旧档其他周缺声明，保留拦截，更正、修订和回执都不能写入", async () => {
    const { db, id, draft, post, originals, week } = await endReviewCase();
    const data = await draft({ symptoms: true });
    const raw = originals();
    db.prepare("UPDATE reviews SET review_md='缺少声明' WHERE profile_id=? AND week=1").run(id);
    const refused = await post("/reviews", { ...data, preview: true }, 422);
    expect(refused.details.issues).toContainEqual(expect.objectContaining({ level: "error", message: expect.stringContaining("声明") }));
    const read = await week();
    expect(read.version).toBe(data.expectedVersion);
    expect(read.history).toEqual([]);
    expect(read.endReceipt).toBeUndefined();
    expect(originals()).toEqual(raw);
    expect(db.prepare("SELECT ordinal FROM assessment_revisions WHERE profile_id=? AND ordinal>0").all(id)).toEqual([]);
  });

  it("成人健身房未开放段末自助修订，不能借试点更新", async () => {
    const { post, draft, week, originals } = await endReviewCase("18-39岁-健身房版");
    const raw = originals();
    await post("/reviews", { ...await draft({ symptoms: true }), preview: true }, 422);
    expect((await week()).saved.record.symptoms).toBe(false);
    expect(originals()).toEqual(raw);
  });
});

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
    expect(opts.current).toMatchObject({ profileId: pid, count: 4, today: day(28), last: { week:4, start:day(21) } });
    const outdated = await call(`/api/profiles/${pid}/assessments`, "POST", {
      expectedVersion: opts.version, templateHash: "old", record: { kind:"段末", segment:1, date:day(28) },
    });
    expect(outdated.status).toBe(409);
    expect((await outdated.json()).code).toBe("ASSESSMENT_TEMPLATE_CHANGED");
    for (const changed of [{expectedDate: day(27)}, {templateHash: "outdated"}]) {
      const refused = await call(`/api/profiles/${pid}/next-segment`, "POST", {
        optionId: "enter-stable", start: day(28), expectedVersion: opts.version, ...changed,
      });
      expect(refused.status).toBe(409);
      expect((await refused.json()).code).toBe("SEGMENT_CONTEXT_CHANGED");
    }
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
    const read = await (await call(`/api/profiles/${pid}/next-segment`)).json();
    expect(read.undoable).toBeNull();
    expect(read.current).toMatchObject({ profileId:pid, count:5, previousStart: day(21), templateHash:opts.current.templateHash,
      last:{ n:2, week:1, phase:"稳定", start:day(28), training:false, goal:"保持" } });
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

  it.each([
    { optionId: "repeat-standard", trainingChoice: false },
    { optionId: "repeat-standard", trainingChoice: true },
    { optionId: "enter-stable", trainingChoice: undefined },
  ])("明天开段的无日期课可预发，起日前取课、热身、开练和回执均不放行 $optionId $trainingChoice", async choice => {
    const env = await setup();
    const { s, call } = env;
    srv = s;
    const profileId = await toSegmentEnd(env, {}, 26);
    const path = "/api/profiles/" + profileId;
    const date = "2026-12-26", start = "2026-12-27";
    const headers = { "Content-Type": "application/json", "X-YangXia-Calendar": "1" };
    const { token } = await (await s.req("/api/auth/login", { method: "POST", headers,
      body: JSON.stringify({ username: "admin", password: "AdminPassword123", kind: "mobile_account" }) })).json();
    expect(token).toBeTruthy();
    const get = async (suffix: string, expected = 200) => {
      const r = await s.req("/api/mobile/" + suffix, { token, headers });
      expect(r.status).toBe(expected);
      return r.json();
    };
    const today = () => get("today?profileId=" + profileId);
    const next = await (await call(path + "/next-segment")).json();
    const opened = await call(path + "/next-segment", "POST", { ...choice, start, expectedVersion: next.version });
    expect(opened.status).toBe(201);
    const before = await today();
    expect(before.dayState.calendar).toMatchObject({ weekStart: start, weekEnd: "2027-01-02", hintDate: date, through: start });
    expect(before.dayState.calendar).not.toHaveProperty("awaitingStart");
    const response = await call(path + "/courses/publish", "POST", { week: 1, day: "A" });
    expect(response.status).toBe(201);
    const course = await response.json();
    const withheld = await today();
    expect(withheld.activeCourses).toEqual([]);
    expect(withheld.activeCourseRecordIds).toEqual([]);
    expect(withheld.dayState.calendar).toMatchObject({ managed: false, awaitingStart: true });
    const previous = withheld.invalidatedCourses.find((c: { segment: number }) => c.segment === 1);
    expect((await get("courses/" + previous.id, 409)).code).toBe("COURSE_INVALIDATED");
    const direct = "courses/" + course.id + "?withTimeline=1";
    expect((await get(direct, 409)).code).toBe("COURSE_NOT_STARTED");
    const symptoms = { pain: false, dizzy: false, chest: false };
    const post = async (event: object, expected: number, offline = false) => {
      const r = await s.req("/api/mobile/day-events", { method: "POST", token, headers,
        body: JSON.stringify({ profileId, event, offline }) });
      expect(r.status).toBe(expected);
      return r.json();
    };
    const base = { schema: DAY_FORMAT, date, decision: "照常", symptoms };
    const guide = { ...base, id: "warmup", guide: "warmup", guideCourseRecordId: course.id };
    const open = { ...base, id: "first", batchId: course.batchId, courseRecordId: course.id,
      variant: "", half: false, part: 1, parts: course.parts.length };
    for (const event of [guide, open]) expect((await post(event, 409)).message).toContain(start);
    // 仍可记其他运动，补传昨日实际活动。上传回执同样不能提前启用新段。
    const walk = { schema: ACTIVITY_FORMAT, id: "walk", date, symptoms, category: "散步", minutes: 15 };
    expect((await post(walk, 201)).activeCourseRecordIds).toEqual([]);
    const late = await post({ ...walk, id: "prior", date: "2026-12-25" }, 201, true);
    expect(late.activeCourseRecordIds).toEqual([]);
    expect(late.dayState.starts).toEqual([]);
    const version = async () => (await s.req("/api/mobile/profiles/" + profileId + "/version",
      { token, headers: { ...headers, "X-YangXia-Grant": before.profile.grantId } })).json();
    s.setNow(new Date("2026-12-26T09:59:59Z"));
    const original = await version();
    expect(original.date).toBe(date);
    expect(original).not.toHaveProperty("nextStart");
    s.setNow(new Date("2026-12-26T10:00:00Z"));
    expect(await version()).toMatchObject({ version: original.version, date, nextStart: "2026-12-28" });
    expect((await today()).dayState.calendar).toMatchObject({ through: "2027-01-03", nextStart: "2026-12-28" });
    s.setNow(new Date("2026-12-26T16:00:00Z"));
    expect(await version()).toMatchObject({ version: original.version, date: start });
    const fresh = await today();
    expect(fresh.dayState.calendar).not.toHaveProperty("awaitingStart");
    expect(fresh.activeCourseRecordIds).toContain(course.id);
    expect((await get(direct)).precomputedPlan.timeline.events.length).toBeGreaterThan(0);
    await post({ ...guide, date: start }, 201);
    expect((await post({ ...open, date: start }, 201)).dayState.starts).toMatchObject([{ id: "first", courseRecordId: course.id }]);
  }, 30_000);

  it.each([false, true])("新段提前开练仅按原回执保留事实，不计训练或抹去不适（次日补传 %s）", async late => {
    const env = await setup();
    const { s, call } = env;
    srv = s;
    const profileId = await toSegmentEnd(env, {}, 26);
    const db = s.ctx.getDb();
    const path = "/api/profiles/" + profileId;
    const date = "2026-12-26", start = "2026-12-27";
    const next = await (await call(path + "/next-segment")).json();
    expect((await call(path + "/next-segment", "POST", {
      optionId: "repeat-standard", trainingChoice: false, start, expectedVersion: next.version,
    })).status).toBe(201);
    const row = await (await call(path + "/courses/publish", "POST", { week: 1, day: "A" })).json();
    const course: Course = row.envelope.course;
    const symptoms = { pain: false, dizzy: false, chest: false };
    const event = { schema: DAY_FORMAT, id: "early", date, symptoms, decision: "照常", courseRecordId: row.id,
      batchId: row.batchId, variant: "", half: false, part: 1, parts: row.parts.length };
    const setsDone = Object.fromEntries(course.blocks.flatMap(b => b.items.map(i => b.kind === "circuit" ? b.rounds : i.sets ?? 1))
      .map((sets, index) => [index, sets]));
    const session = buildSession(course, { setsDone, feeling: "正好", symptoms: { ...symptoms, chest: late },
      startedAt: new Date(date + "T01:00Z"), endedAt: new Date(date + "T01:40Z") });
    const save = (extra = {}) => call("/api/mobile/sessions", "POST", { profileId, session, completed: true,
      idempotencyKey: "early", startEventId: event.id, courseRecordId: row.id, courseSnapshotHash: row.snapshotHash, ...extra });
    if (late) {
      s.setNow(new Date(start + "T03:00Z"));
      await env.relogin();
    }
    // 没有该批次的真实开练依据，不能凭客户端声称提前练过就绕过段起日核对。
    expect((await save()).status).toBe(422);
    for (const status of ["accepted", "duplicate"]) {
      const ack = await call("/api/mobile/day-events", "POST", { profileId, event, offline: true });
      expect(await ack.json()).toMatchObject({ status, dayState: { conflict: true, conflictIds: [event.id], completedStartIds: [] } });
    }
    const overview = async () => (await call(path + "/day-overview")).json();
    expect((await overview()).conflicts).toMatchObject([{ date, availableFrom: start, options: [] }]);
    expect((await save({ courseSnapshotHash: "x".repeat(64) })).status).toBe(422);
    expect((await save({ session: { ...session, startedAt: "2026-12-25T01:00:00Z" } })).status).toBe(422);
    for (const status of ["accepted", "duplicate"]) {
      expect(await (await save()).json()).toMatchObject({ status, staleCourse: true, dayState: { completedStartIds: [] } });
    }
    expect(db.prepare("SELECT completed, stale_course, has_symptoms FROM workout_sessions WHERE profile_id=?").all(profileId))
      .toEqual([{ completed: 0, stale_course: 1, has_symptoms: Number(late) }]);
    const { conflicts, version } = await overview();
    expect(conflicts).toMatchObject([{ date, options: [{ id: event.id, availableFrom: start }] }]);
    const confirm = (keep: string[]) => call(path + "/day-conflicts/resolve", "POST", { key: conflicts[0].key, expectedVersion: version, keep });
    expect((await confirm([event.id])).status).toBe(422);
    expect((await confirm([])).status).toBe(200);
    expect(loadProfileState(db, profileId).bundle.sessions).toHaveLength(0);
    const today = await (await call("/api/mobile/today?profileId=" + profileId)).json();
    expect(today.dayState.conflict).toBe(false);
    if (late) expect(today.dayState.medicalIds).toHaveLength(1);
  }, 30_000);

  it("历史段归档后仅按原批次识别提前开练，不按新段起日处理原周记录", async () => {
    const env = await setup();
    const { s, call } = env;
    srv = s;
    const profileId = await toSegmentEnd(env);
    const path = "/api/profiles/" + profileId;
    const [row] = (await (await call(path + "/schedule")).json()).activeCourses;
    expect(row).toMatchObject({ segment: 1, week: 4 });
    const next = await (await call(path + "/next-segment")).json();
    expect((await call(path + "/next-segment", "POST", {
      optionId: "repeat-standard", trainingChoice: false, start: day(28), expectedVersion: next.version,
    })).status).toBe(201);
    expect((await call(path + "/archive-segment", "POST", { segment: 1 })).status).toBe(200);
    for (const date of [day(20), day(23)]) {
      const event = { schema: DAY_FORMAT, date, id: "start-" + date, decision: "照常",
        symptoms: { pain: false, dizzy: false, chest: false }, courseRecordId: row.id,
        batchId: row.batchId, variant: row.variant, half: row.half, part: row.part, parts: row.parts };
      expect((await call("/api/mobile/day-events", "POST", { profileId, event, offline: true })).status).toBe(201);
    }
    const { conflicts } = await (await call(path + "/day-overview")).json();
    expect(conflicts).toMatchObject([{ date: day(20), availableFrom: day(21) }, { date: day(23) }]);
    expect(conflicts[1]).not.toHaveProperty("availableFrom");
  }, 30_000);

  it("明天的新段在撤回窗口内，今天不能归档上一段，起日到了才可归档", async () => {
    const env = await setup();
    srv = env.s;
    const id = await toSegmentEnd(env);
    const path = "/api/profiles/" + id;
    const current = async () => (await env.call(path + "/next-segment")).json();
    const before = await current();
    const open = await env.call(path+"/next-segment","POST", { optionId:"repeat-standard",trainingChoice:true,
      start:day(29),expectedVersion:before.version });
    expect(open.status).toBe(201);
    const after = await current();
    const archive = () => env.call(path + "/archive-segment","POST",{segment:1,expectedVersion:after.version});
    expect(after.current.archiveWait).toBe(day(29));
    const early = await archive();
    expect(early.status).toBe(422);
    expect((await early.json()).code).toBe("ARCHIVE_UNDO_WINDOW");
    expect((await current()).undoable?.segment).toBe(2);
    env.s.setNow(new Date(day(29)+"T02:00Z"));
    await env.relogin();
    expect((await archive()).status).toBe(200);
    const archived = await current();
    expect(archived.current.previousArchived).toBe(true);
    const again = await env.call(path + "/archive-segment","POST",{segment:1,expectedVersion:archived.version});
    expect((await again.json()).version).toBe(archived.version);
    expect((await current()).version).toBe(archived.version);
    // 旧档案曾在开始前归档。退回测试时钟后应保持归档，不能再承诺可以撤回。
    env.s.setNow(new Date(day(28)+"T03:00Z"));
    await env.relogin();
    const restored = await current();
    expect(restored.undoable).toBeNull();
    expect(restored.current.undoBlocked).toContain("已归档");
    const rejected = await env.call(path+"/next-segment/undo","POST",{expectedVersion:restored.version});
    expect((await rejected.json()).code).toBe("NEXT_SEGMENT_UNDO_ARCHIVED");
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
  it("新段尚可撤回时助手也不能生成归档上一段的确认卡", async () => {
    let result: unknown;
    const env = await setup(() => ({ id:"mock-llm", async *streamTurn(req) {
      result = await req.tools.find(tool => tool.name === "archive_segment")!.execute({segment:1});
      yield { type:"done" as const, finishReason:"stop", text:"请保留上一段。" };
    }}));
    srv = env.s;
    const {call} = env;
    const id = await toSegmentEnd(env), path = "/api/profiles/" + id + "/next-segment";
    const state = async () => (await call(path)).json();
    const opened = await call(path,"POST",{ optionId:"repeat-standard",trainingChoice:false,start:day(29),expectedVersion:(await state()).version });
    expect(opened.status).toBe(201);
    const before = await state();
    const t = await (await call("/api/agent/threads","POST",{ skill:"weekly-review",title:"核对归档",profileId:id })).json();
    const response = await call(`/api/agent/threads/${t.thread.id}/messages`,"POST",{ text:"归档第一段" });
    await response.text();
    expect(result).toMatchObject({ok:false,code:"ARCHIVE_UNDO_WINDOW"});
    expect(await state()).toMatchObject({ version:before.version,undoable:{segment:2} });
  },30_000);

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
  if (linked) {
    const report = await adult(base + "/assessments", "POST", {
      record: { kind: "触发", date: state.today, reasons: ["身体变化"] },
    });
    expect(report.status, await report.clone().text()).toBe(201);
    const oldForm = await adult(base + "/assessments/form?kind=段末");
    expect(oldForm.status, await oldForm.clone().text()).toBe(200);
    expect((await oldForm.json()).form.sections.some((s: any) => s.id === "tests")).toBe(false);
    expect((await adult(base + "/assessments/form?kind=入门")).ok).toBe(false);
  }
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
  if (linked) {
    expect(after.screening.reviewedChanges).toBe(1);
    expect(after.screening.recheckPending).toBeUndefined();
  }
  const records=(await (await adult(base+"/assessments?kind=触发")).json()).assessments;
  expect(records.find((a:{kind:string; record:{reasons:string[]}})=>a.kind==="触发" && a.record.reasons.includes("跨段")).record.reasons).toEqual(["跨段","满一年"]);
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
  const pending = await bone.json();
  expect(pending.profile.screening.recheckPending).toBe(true);
  const checked = await call(base, "PATCH", {
    expectedVersion: pending.version, screeningReviewed: true,
    patch: { screening: screeningAllNo(s.ctx.templates.current().manifest, "a18", day(29)) },
  });
  expect(checked.status, await checked.clone().text()).toBe(200);
  const proof = await patch({ screening: { ...(await checked.json()).profile.screening, doctorCleared: true, doctorDate: day(29) } });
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
