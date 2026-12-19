// 跨日准备使用内存库、合成档案与可控时钟，故意在每个实际日期重新登录。
import { afterEach, describe, expect, it } from "vitest";
import { addDays, ASSESS_FORMAT, DECLARATION, screeningFor, type EntryMatter } from "@yangxia/course-core";
import { createSession } from "../src/auth/middleware.ts";
import { putEntry } from "../src/db/calendar.ts";
import { decryptAndVerifyBackup, exportEncryptedBackup } from "../src/backup/backup.ts";
import { revokeInTx } from "../src/domain/withdraw.ts";
import { createTestServer, FAST_SCRYPT, makeA18HomeProfile, TEST_SETUP_CODE, type TestServerHandle } from "./helpers.ts";

type Data = Record<string, any>;
let server: TestServerHandle;
afterEach(() => server?.cleanup());
const monday = "2026-11-02",
  tuesday = "2026-11-03",
  wednesday = "2026-11-04",
  thursday = "2026-11-05";
const clock = (day: string) => new Date(day + "T03:00:00Z");
const root = "/api/intake/prepare";

async function setup(age = "a18", positive = false, fileBackedDb = false) {
  const s = (server = await createTestServer({ now: clock(monday), fileBackedDb }));
  const user = { username: "admin", password: "AdminPassword123" };
  const response = await s.req("/api/setup/init", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...user, setupCode: TEST_SETUP_CODE }),
  });
  let cookie = response.headers.get("set-cookie")!.split(";")[0];
  async function call(path: string, body?: Data, status = 200, method = body ? "POST" : "GET", rawConsent = false) {
    const res = await s.req(path, {
      method,
      cookie,
      rawConsent,
      csrf: method !== "GET",
      origin: "http://localhost",
      ...(body ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
    });
    const data = await res.json();
    expect(res.status, JSON.stringify(data).slice(0, 550)).toBe(status);
    return data as Data;
  }
  async function enter(day: string) {
    s.setNow(clock(day));
    const res = await s.req("/api/auth/login", {
      method: "POST",
      origin: "http://localhost",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(user),
    });
    cookie = res.headers.get("set-cookie")!.split(";")[0];
  }
  const older = age === "a40",
    code = "准备甲",
    timezone = "Asia/Shanghai";
  const product = older ? "40-64岁-健身房版" : "18-39岁-居家版";
  const screening = Object.fromEntries(
    screeningFor(s.ctx.templates.current().manifest, age)!.items.map((q, i) => [q, positive && i === 5 ? "是" : "否"]),
  );
  const input = {
    code,
    timezone,
    answers: {
      product,
      stage: older ? "40–64 岁" : "18–39 岁",
      screening,
      venue: older ? "gym" : "home",
      conditions: { 高血压: false },
    },
    startDate: monday,
    body: "不记",
    birth: older ? "1980-06" : "1994-03",
    choices: older ? [] : ["table-row"],
  };
  const consents: Data[] = [],
    receipts: Data = {};
  for (const kind of ["健康信息", "风险告知"]) {
    const query = new URLSearchParams({ kind, audience: "本人", age, product, preparation: "1" });
    const { notice } = await call("/api/consents/notice?" + query);
    const consent = { kind, by: "本人", seenVersion: notice.version };
    const { receipt } = await call("/api/intake/receipt", { consent, code, age, timezone, product, health: receipts.health });
    consents.push(consent);
    receipts[kind === "健康信息" ? "health" : "risk"] = receipt;
  }
  const fresh: Data = { input, consents, receipts, asOf: monday, gate: {} };
  const check = (r: Data) => call(root, { ...r, action: "check" });
  async function open(r: Data): Promise<Data> {
    const c = await check(r);
    const gate = { ...r.gate, dayChecked: c.gate.needsTest };
    const v = await call(root, { ...r, action: "open", ticket: c.ticket, gate });
    return {
      ...r,
      ticket: v.ticket,
      gate,
      initialAssessment: {
        kind: "入门",
        date: r.asOf,
        base: 0,
        ...(older ? { prereqs: r.gate.prereqs } : { tests: [{ id: "pushup-test", level: 2, value: 6 }] }),
      },
    };
  }
  const save = async (r: Data) => call(root, { ...r, action: "save", ticket: r.ticket ?? (await check(r)).ticket });
  const resume = async (id: string, day: string): Promise<Data> => {
    await enter(day);
    const d = await call(root + "/" + id);
    return { ...d, asOf: day, unchanged: true };
  };
  return { s, call, check, open, save, resume, fresh, enter };
}

async function oldProfile(fileBackedDb = false) {
  const h = await setup("a40", false, fileBackedDb);
  const { s, fresh, call, enter } = h;
  const p = makeA18HomeProfile(s.ctx.templates.current().manifest);
  const { stage, product, venue, screening, conditions } = fresh.input.answers;
  const profile = {
    ...p,
    stage,
    product,
    venue,
    conditions,
    age: "a40",
    birth: fresh.input.birth,
    choices: [],
    segments: [{ ...p.segments[0], product }],
    screening: { ...p.screening, answers: Object.entries(screening).map(([item, answer]) => ({ item, answer })) },
  };
  const { id } = await call("/api/profiles", { profile }, 201);
  const path = "/api/profiles/" + id;
  const info = () => call(path + "/entry-preparation");
  async function resume(day: string): Promise<Data> {
    if (day !== monday) await enter(day);
    const old = await info();
    expect(old.eligible, old.reason).toBe(true);
    return {
      repairId: id,
      repairVersion: old.version,
      asOf: day,
      input: { ...old.input, startDate: day },
      gate: { ...old.gate, noticeAccepted: true },
    };
  }
  const initial = await resume(monday);
  initial.gate = { noticeAccepted: true, prereqs: { checkup: true, bpOk: false }, bpMeasured: true, checkupReady: true };
  const progress = () => s.ctx.getDb().prepare("SELECT * FROM entry_repair_progress WHERE profile_id=?").get(id);
  return { ...h, initial, id, path, info, resume, progress };
}

describe("表单日期和入门预判", () => {
  it.each([
    ["Asia/Shanghai", "2026-11-02T15:59:59.999Z", "2026-11-02", 1],
    ["Asia/Shanghai", "2026-11-02T16:00:00.000Z", "2026-11-03", 24 * 3600_000],
    ["America/New_York", "2026-03-08T05:00:00.000Z", "2026-03-08", 23 * 3600_000],
    ["America/New_York", "2026-11-01T04:00:00.000Z", "2026-11-01", 25 * 3600_000],
  ])("%s 当地日期与倒计时共用服务端时钟 %s", async (timezone, instant, today, millisecondsUntilDayChange) => {
    const { s, call, enter } = await setup();
    await enter(today);
    s.setNow(new Date(instant));
    const response = await call("/api/intake/form", { stage: "18–39 岁", timezone });
    expect(response).toMatchObject({ today, millisecondsUntilDayChange });
  });

  it("新建预判与开始共用开表凭据，重复预判不写入、不签发凭据，也不代替本次评估", async () => {
    const { s, call, fresh, open, check } = await setup();
    const entry = await open(fresh);
    const request = { ...entry, action: "review" };
    const checkTicket = (await check(fresh)).ticket;
    const changes = s.ctx.getDb().prepare("SELECT total_changes() AS n");
    const before = changes.get();
    const review = await call(root, request);
    expect(review).toEqual({ ok: true, conclusionText: [expect.stringContaining("新手培训")] });
    expect(await call(root, request)).toEqual(review);
    await call(root, { ...request, ticket: checkTicket }, 422);
    await call(root, { ...request, initialAssessment: undefined }, 422);
    await call(root, { ...request, gate: { dayChecked: false } }, 422);
    expect(changes.get()).toEqual(before);
    const { id } = await call(root, { ...entry, action: "start" }, 201);
    expect((await call("/api/profiles/" + id)).profile.segments[0].training).toBe(true);
  });

  it("实测前不显示测试方法，开表后只返回本成品的分项原文，保存和重开准备也不带入方法", async () => {
    const { call, fresh, check, save } = await setup();
    const pre = await check(fresh);
    expect(pre.form).toBeUndefined();
    const request = { ...fresh, ticket: pre.ticket, action: "open" };
    const blocked = await call(root, request, 422);
    expect(JSON.stringify([blocked, pre])).not.toMatch(/entryMethod|测出你俯卧撑的起始难度级/);
    const opened = await call(root, { ...request, gate: { dayChecked: true } });
    const tests = opened.form.sections.filter((s: Data) => s.entryMethod);
    expect(tests).toHaveLength(1);
    expect(tests[0].entryMethod).toMatchObject({ product: fresh.input.answers.product, section: "开始前的一次性准备" });
    expect(tests[0].entryMethod.text).toContain("测出你俯卧撑的起始难度级");
    expect(tests[0].entryMethod.how[0].label).toContain("推墙俯卧撑");
    const saved = await save(fresh);
    expect(JSON.stringify(await call(root + "/" + saved.id))).not.toMatch(/entryMethod|测出你俯卧撑的起始难度级/);
  });

  it("已存评估跨日按启用时的频率重新预判，不消耗待开始记录", async () => {
    const { s, fresh, call, save, open, check, resume } = await setup();
    const first = await open(fresh);
    first.initialAssessment.base = 2;
    first.input.training = false;
    const { id } = await save(first);
    const later = await resume(id, tuesday);
    later.gate.activationBase = 0;
    const ticket = (await check(later)).ticket;
    const review = { ...later, action: "review", ticket, initialAssessment: undefined };
    const db = s.ctx.getDb();
    const changes = db.prepare("SELECT total_changes() AS n");
    const before = changes.get();
    expect((await call(root, review)).conclusionText.join("")).toContain("包含新手培训");
    await call(root, { ...review, gate: { activationBase: 2 } }, 422);
    expect(changes.get()).toEqual(before);
    await call(root, { ...review, action: "start" });
  });

  it("待开始已到期，预判只读拒绝且不触发清理", async () => {
    const { s, fresh, call, save, open, enter } = await setup();
    const { id, version, expiresOn } = await save(await open(fresh));
    const asOf = addDays(expiresOn, 1);
    await enter(asOf);
    const changes = s.ctx.getDb().prepare("SELECT total_changes() AS n");
    const before = changes.get();
    await call(root, { ...fresh, input: { ...fresh.input, startDate: asOf }, id, version, asOf, action: "review" }, 404);
    expect(changes.get()).toEqual(before);
    expect((await call(root)).items).toEqual([]);
  });

  it("旧档预判先核对入门结论，调整开始日仍需另行确认", async () => {
    const { s, call, initial, save, resume, open, progress } = await oldProfile();
    await save(initial);
    const wed = await resume(wednesday);
    wed.gate.opinions = { bp: tuesday };
    const entry = await open(wed);
    const changes = s.ctx.getDb().prepare("SELECT total_changes() AS n");
    const before = changes.get();
    const preview = await call(root, { ...entry, action: "review" });
    expect(preview.conclusionText.join("")).toContain("体检、血压及所需意见已核对");
    expect(changes.get()).toEqual(before);
    await call(root, { ...entry, action: "start" }, 422);
    expect(progress()).toBeDefined();
    await call(root, { ...entry, action: "start", repairConfirmed: true });
  });

  it("仅单份有效准备详情给出未核对的意见，列表和重核中的记录不返回事项", async () => {
    const { call, fresh, save } = await setup("a40", true);
    fresh.gate = {
      prereqs: { checkup: false, bpOk: false },
      neverChecked: true,
      bpMeasured: true,
      opinions: { bp: monday },
    };
    const saved = await save(fresh);
    expect(saved.pendingOpinions).toBeUndefined();
    expect((await call(root)).items[0].pendingOpinions).toBeUndefined();
    const path = root + "/" + saved.id;
    expect((await call(path)).pendingOpinions).toEqual(["screening", "neverChecked"]);
    await call(path + "/recheck", { version: saved.version, partial: true });
    expect((await call(path)).pendingOpinions).toBeUndefined();
  });
});

describe("原档首次入门的补办进度", () => {
  it.each([true, false])("周一已量，周二意见（当天登记 %s），周三用原核对日补办，首周和评估一次写入", async (early) => {
    const { s, initial, save, id, resume, open, call, info, check, progress } = await oldProfile();
    const db = s.ctx.getDb();
    const original = db.prepare("SELECT profile_json FROM profiles").get();
    const saved = await save(initial);
    expect(saved).toMatchObject({ id, version: initial.repairVersion + 1, hasProgress: true });
    expect(await info()).toMatchObject({ hasProgress: true, gate: { bpMeasured: true }, expiresOn: saved.expiresOn });
    const row = progress()!;
    expect(JSON.parse(String(row.gate_json))).toEqual({ prereqs: initial.gate.prereqs, bpMeasured: true, checkupReady: true });
    expect(JSON.parse(String(row.facts_json))).toEqual({ bp: monday });
    expect((await call(root)).items).toEqual([]);
    await call(root, { ...initial, action: "check" }, 409);
    if (early) {
      const tue = await resume(tuesday);
      tue.gate.opinions = { bp: tuesday };
      await save(tue);
    }
    const wed = await resume(wednesday);
    if (early) expect(wed.gate.opinions).toEqual({ bp: tuesday });
    else wed.gate.opinions = { bp: tuesday };
    expect((await check(wed)).gate.matters).toEqual([{ id: "bp", since: monday, date: tuesday }]);
    const request = await open(wed);
    await call(root, { ...request, action: "save" }, 422);
    await call(root, { ...request, action: "start" }, 422);
    expect(progress()).toBeDefined();
    expect(db.prepare("SELECT profile_json FROM profiles").get()).toEqual(original);
    expect(db.prepare("SELECT 1 FROM assessments").get()).toBeUndefined();
    expect(db.prepare("SELECT 1 FROM entry_start_changes").get()).toBeUndefined();
    await call(root, { ...request, action: "start", repairConfirmed: true });
    expect(progress()).toBeUndefined();
    expect(db.prepare("SELECT original_start,new_start FROM entry_start_changes").all()).toEqual([
      { original_start: monday, new_start: wednesday },
    ]);
    const record = JSON.parse(String(db.prepare("SELECT assessment_json FROM assessments").get()!.assessment_json));
    expect(record).toMatchObject({
      date: wednesday,
      prereqs: { bpOk: false },
      entryEvidence: { matters: [{ id: "bp", since: monday, date: tuesday }] },
    });
  });

  it("从未体检的待办不会被改答清掉，未量改已量按新事实日核对", async () => {
    const { initial, save, resume, check, call } = await oldProfile();
    initial.gate = { noticeAccepted: true, prereqs: { checkup: false, bpOk: false }, neverChecked: true, bpMeasured: false };
    await save(initial);
    const wed = await resume(wednesday);
    wed.gate = { noticeAccepted: true, prereqs: { checkup: true, bpOk: false }, checkupReady: true, bpMeasured: true };
    wed.gate.opinions = { bp: tuesday };
    const pre = await check(wed);
    expect(pre.gate.matters).toEqual([
      { id: "neverChecked", since: monday },
      { id: "bp", since: wednesday, date: tuesday },
    ]);
    expect(pre.gate.canTest).toBe(false);
    await call(root, { ...wed, action: "save", ticket: pre.ticket }, 422);
    wed.gate.opinions = { bp: wednesday };
    await save(wed);
    const thu = await resume(thursday);
    expect((await check(thu)).gate.canTest).toBe(false);
    thu.gate.opinions.neverChecked = tuesday;
    expect((await check(thu)).gate.ready).toBe(true);
  });

  it("原题数相同但题干更新时只指引补筛，不能用旧页或自行拼入的题目开表", async () => {
    const { s, initial, id, info, call, check, progress } = await oldProfile();
    const ticket = (await check(initial)).ticket;
    s.ctx
      .getDb()
      .prepare("UPDATE profiles SET profile_json=json_set(profile_json,'$.screening.answers[0].item','旧题') WHERE id=?")
      .run(id);
    const detail = await info();
    expect(detail).toMatchObject({ eligible: false, complete: false, missingScreening: true });
    expect(detail.reason).toContain("请补齐安全筛查 → 打开筛查");
    expect(detail.input).toBeUndefined();
    for (const action of ["check", "save", "open", "start"]) await call(root, { ...initial, ticket, action }, 422);
    expect(progress()).toBeUndefined();
  });

  it("原档替换不解开已量待办，授权与提交必须绑定当前档案版本", async () => {
    const { initial, save, path, call, resume, check, info } = await oldProfile();
    initial.gate.opinions = { bp: monday };
    await call(root, { ...initial, isManaged: true, action: "check" }, 422);
    await call(root, { ...initial, gate: { ...initial.gate, noticeAccepted: false }, action: "check" }, 422);
    const saved = await save(initial);
    const r = await resume(monday);
    const pre = await check(r);
    const { profile } = await call(path);
    await call(path, { expectedVersion: saved.version, replaceProfile: profile }, 200, "PATCH");
    expect((await info()).gate.opinions).toBeUndefined();
    await call(root, { ...r, ticket: pre.ticket, action: "open" }, 409);
    const current = await resume(monday);
    current.gate.prereqs.bpOk = true;
    await call(root, { ...current, action: "check" }, 422);
  });

  it("其他管理员不能读取或写入独立档案的补办进度，原档缺确认也不能恢复或保存", async () => {
    const { s, path, call, initial, save, resume, check } = await oldProfile();
    await save(initial);
    const r = await resume(monday);
    const ticket = (await check(r)).ticket;
    const { user } = await call("/api/admin/users", { username: "admin2", role: "admin", password: "OtherAdmin123" }, 201);
    const db = s.ctx.getDb();
    const session = createSession(db, { userId: user.id, kind: "web", now: s.getNow() });
    const cookie = "yx_session=" + session.token;
    const request = { ...r, action: "save", ticket };
    expect((await s.req(path + "/entry-preparation", { cookie })).status).toBe(403);
    const result = await s.req(root, {
      method: "POST",
      cookie,
      csrf: true,
      origin: "http://localhost",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(request),
    });
    expect(result.status).toBe(403);
    db.prepare("DELETE FROM consents WHERE profile_id=? AND kind='风险告知'").run(initial.repairId);
    await call(path + "/entry-preparation", undefined, 409);
    await call(root, request, 409);
  });

  it.each(["撤回", "删除", "换绑"])("%s 后原档无残留补办内容", async (operation) => {
    const { s, id, call, path, initial, save, progress } = await oldProfile();
    await save(initial);
    expect(progress()).toBeDefined();
    if (operation === "撤回") revokeInTx(s.ctx.getDb(), id, s.getNow().toISOString());
    else if (operation === "换绑") s.ctx.getDb().prepare("UPDATE profiles SET grant_id='other',grant_changed=1 WHERE id=?").run(id);
    else {
      const { preview } = await call(path + "/withdraw/preview");
      await call(path + "/withdraw", { code: initial.input.code, scopeHash: preview.scopeHash });
    }
    expect(progress()).toBeUndefined();
  });

  it("拒绝补办前的加密备份，恢复时按原有效期清理并阻止回滚", async () => {
    const { initial, save, s, progress } = await oldProfile(true);
    const backup = async () => {
      const pass = "sample-passphrase";
      const { buffer } = await exportEncryptedBackup(s.ctx.getDb(), pass, { scrypt: FAST_SCRYPT, now: s.getNow() });
      return (await decryptAndVerifyBackup(buffer, pass)).sqliteBytes;
    };
    const before = await backup();
    const { expiresOn } = await save(initial);
    expect(() => s.ctx.restoreSqliteBytes(before)).toThrow(/缺少/);
    const current = await backup();
    s.setNow(clock(expiresOn));
    s.ctx.restoreSqliteBytes(current);
    expect(progress()).toBeDefined();
    s.setNow(clock(addDays(expiresOn, 1)));
    s.ctx.restoreSqliteBytes(current);
    expect(progress()).toBeUndefined();
    expect(() => s.ctx.restoreSqliteBytes(current)).toThrow(/缺少/);
  });
});

describe("成人准备与真实日期", () => {
  it("筛查、同意、评估、启用分四天，保留各日原据且一次启用", async () => {
    const { call, s, fresh, save, resume, open, check } = await setup("a18", true);
    const pending = await check(fresh);
    expect(pending.gate.canTest).toBe(false);
    expect(pending.form).toBeUndefined();
    await call(root, { ...fresh, action: "open", ticket: pending.ticket }, 422);
    const saved = await save(fresh);
    expect((await call("/api/profiles")).profiles).toHaveLength(0);
    expect((await call(root)).items).toHaveLength(1);
    const wed = await resume(saved.id, wednesday);
    wed.gate.opinions = { screening: tuesday };
    const done = await save(await open(wed));
    expect(done.hasEntry).toBe(true);
    const thu = await resume(saved.id, thursday);
    const req = { ...thu, initialAssessment: undefined, action: "start", ticket: (await check(thu)).ticket };
    expect((await call(root, req)).id).toBe(saved.id);
    expect((await call(root, req)).id).toBe(saved.id);
    expect((await call(root)).items).toHaveLength(0);
    const db = s.ctx.getDb();
    const p = JSON.parse(String(db.prepare("SELECT profile_json FROM profiles").get()!.profile_json));
    expect(p).toMatchObject({
      screening: { date: monday, doctorDate: tuesday },
      startDate: thursday,
      trainingSince: thursday,
      segments: [{ start: thursday, week: 1 }],
    });
    expect(db.prepare("SELECT assess_date FROM assessments").all()).toEqual([{ assess_date: wednesday }]);
    expect(db.prepare("SELECT consent_date FROM consents").all()).toEqual([{ consent_date: monday }, { consent_date: monday }]);
    expect(db.prepare("SELECT count(*) n FROM courses").get()?.n).toBe(0);
    await call("/api/profiles/" + saved.id + "/plan-sheet", { expectedVersion: 1 }, 201);
  });
  it("已量但拿不准按原事项日核对，不以评估日重新起算", async () => {
    const { fresh, save, resume, open, call, check } = await setup("a40");
    fresh.gate = { prereqs: { checkup: true, bpOk: false }, bpMeasured: true, checkupReady: true };
    const saved = await save(fresh);
    const wed = await resume(saved.id, wednesday);
    wed.gate.opinions = { bp: tuesday };
    const result = await check(wed);
    expect(result.gate.matters).toEqual([{ id: "bp", since: monday, date: tuesday }]);
    expect(result.gate.needsTest).toBe(false);
    const made = await call(root, { ...(await open(wed)), action: "start" });
    await call("/api/profiles/" + made.id + "/plan-sheet", { expectedVersion: 1 }, 201);
  });
  it("从未体检仍待核，未量变已量仍为否是新事项", async () => {
    const { fresh, save, resume, check } = await setup("a40");
    fresh.gate = { prereqs: { checkup: false, bpOk: false }, neverChecked: true, bpMeasured: false };
    const saved = await save(fresh);
    const wed = await resume(saved.id, wednesday);
    wed.gate = { prereqs: { checkup: true, bpOk: false }, checkupReady: true, bpMeasured: true, opinions: { bp: tuesday } };
    const { gate } = await check(wed);
    expect(gate.matters.map((x: { id: EntryMatter; since: string }) => [x.id, x.since])).toEqual([
      ["neverChecked", monday],
      ["bp", wednesday],
    ]);
    expect(gate.ready).toBe(false);
    wed.gate.opinions = { bp: wednesday, neverChecked: tuesday };
    expect((await check(wed)).gate.ready).toBe(true);
    wed.gate.checkupReady = false;
    expect((await check(wed)).gate.ready).toBe(false);
  });
  it("未核对、改答、跨日或换身份后均不能拿旧凭据提交", async () => {
    const { s, call, fresh, check, open } = await setup();
    const pre = await check(fresh);
    expect(pre.gate.canTest).toBe(true);
    expect(pre.form).toBeUndefined();
    await call(root, { ...fresh, action: "open", ticket: pre.ticket }, 422);
    const request = { ...(await open(fresh)), action: "start" };
    await call(root, { ...request, ticket: pre.ticket }, 422);
    await call(root, { ...request, input: { ...fresh.input, code: "其他人" } }, 409);
    await call(
      root,
      { ...request, input: { ...fresh.input, answers: { ...fresh.input.answers, conditions: { 高血压: true } } } },
      422,
    );
    s.setNow(clock(tuesday));
    await call(root, request, 422);
    expect((await call("/api/profiles")).profiles).toHaveLength(0);
  });
  it("第二页收紧后立即作废旧评估，删除后不再可用", async () => {
    const { call, fresh, save, check, open } = await setup();
    const saved = await save(await open(fresh));
    const data = await call(root + "/" + saved.id);
    const old = { ...data, asOf: monday, unchanged: true };
    const ticket = (await check(old)).ticket;
    const { version } = await call(root + "/" + saved.id + "/recheck", { version: saved.version });
    await call(root, { ...old, ticket, action: "start" }, 409);
    const refreshed = await call(root + "/" + saved.id);
    expect(refreshed.initialAssessment).toBeUndefined();
    expect(refreshed.input.answers.screening).toBeUndefined();
    await call(root + "/" + saved.id, { version }, 200, "DELETE");
    await call(root + "/" + saved.id, undefined, 404);
  });
  it("原空档的修复需明确确认；沿用原归属、筛查日与真实首段", async () => {
    const { s, call, enter, open } = await setup();
    const profile = makeA18HomeProfile(s.ctx.templates.current().manifest);
    const { id } = await call("/api/profiles", { profile }, 201);
    await enter(tuesday);
    const old = await call("/api/profiles/" + id + "/entry-preparation");
    expect(old.eligible, old.reason).toBe(true);
    const r = await open({
      repairId: id,
      repairVersion: old.version,
      input: { ...old.input, startDate: tuesday },
      gate: { noticeAccepted: true },
      asOf: tuesday,
    });
    await call(root, { ...r, action: "start" }, 422);
    expect((await call(root, { ...r, action: "start", repairConfirmed: true })).id).toBe(id);
    expect((await call("/api/profiles/" + id + "/entry-preparation")).eligible).toBe(false);
    const p = JSON.parse(String(s.ctx.getDb().prepare("SELECT profile_json FROM profiles").get()!.profile_json));
    expect(p).toMatchObject({ screening: { date: monday }, startDate: tuesday, trainingSince: tuesday });
  });

  it("删除进度同时撤销保存前和恢复后签发的凭据，不能去掉编号重新开始", async () => {
    const { fresh, call, save, open } = await setup();
    const before = await open(fresh);
    const saved = await save(before);
    const after = await call(root + "/" + saved.id);
    await call(root + "/" + saved.id, { version: saved.version }, 200, "DELETE");
    await call(root, { ...before, action: "start" }, 409);
    await call(root, { ...fresh, consents: after.consents, receipts: after.receipts, action: "check" }, 409);
    expect((await call("/api/profiles")).profiles).toHaveLength(0);
  });
  it("启用先完成，另一页才报告变化，立即作废活跃课，全部复筛后才能重新发课", async () => {
    const { fresh, call, save, open, check } = await setup();
    const { id, version } = await save(await open(fresh));
    const original = { ...(await call(root + "/" + id)), unchanged: true, asOf: monday };
    await save(original);
    const waiting = { ...(await call(root + "/" + id)), unchanged: true, asOf: monday };
    await call(root, { ...waiting, action: "start", ticket: (await check(waiting)).ticket });
    const path = "/api/profiles/" + id;
    const publish = () => call(path + "/courses/publish", { week: 1, day: "A" }, 201);
    await publish();
    const changed = await call(root + "/" + id + "/recheck", { version }, 409);
    expect(changed.code).toBe("PREPARATION_ACTIVATED");
    const detail = await call(path);
    expect(detail.missingScreening).toBe(12);
    expect((await call("/api/mobile/today?profileId=" + id)).activeCourses).toHaveLength(0);
    await call(path + "/plan-sheet", {}, 422);
    await call(path + "/courses/publish", { week: 1, day: "A" }, 422);
    const { recheckPending: _, ...screening } = detail.profile.screening;
    const patch = { expectedVersion: detail.version, patch: { screening } };
    await call(path, patch, 422, "PATCH");
    await call(path, { ...patch, screeningReviewed: true }, 200, "PATCH");
    await call(root + "/" + id + "/recheck", { version }, 409);
    expect((await call(path)).missingScreening).toBe(0);
    await publish();
    // 迟到删除与已处理改答是两个独立的操作。
    await call(root + "/" + id, { version }, 409, "DELETE");
    expect((await call(path)).missingScreening).toBe(12);
    await call(path + "/courses/publish", { week: 1, day: "A" }, 422);
  });
  it("同日先确认血压事项，后来才明确骨量情况，不能复用该日期自动放行", async () => {
    const { fresh, open, call } = await setup("a40");
    fresh.gate = { prereqs: { checkup: true, bpOk: false }, checkupReady: true, bpMeasured: true, opinions: { bp: monday } };
    const { id } = await call(root, { ...(await open(fresh)), action: "start" }, 201);
    const path = "/api/profiles/" + id;
    const result = await call(path, { patch: { conditions: { 高血压: false, 骨质疏松: true } } }, 200, "PATCH");
    expect(result.profile.screening).toMatchObject({ doctorCleared: false, doctorDate: monday });
    await call(path + "/plan-sheet", {}, 422);
  });
  it("原空档尚有年度复评时只能联办，不能通过原补办请求消除待办", async () => {
    const { s, call, enter } = await setup();
    const p = makeA18HomeProfile(s.ctx.templates.current().manifest);
    const { id } = await call("/api/profiles", { profile: p }, 201);
    s.ctx
      .getDb()
      .prepare("UPDATE profiles SET profile_json=json_set(profile_json,'$.screening.annualFrom',?) WHERE id=?")
      .run(monday, id);
    await enter(tuesday);
    const info = await call("/api/profiles/" + id + "/entry-preparation");
    expect(info).toMatchObject({ eligible: true, annual: true, annualFrom: monday });
    const old = {
      input: { ...info.input, startDate: tuesday },
      repairId: id,
      repairVersion: info.version,
      asOf: tuesday,
      gate: { noticeAccepted: true },
    };
    for (const action of ["check", "open", "start"]) await call(root, { ...old, action }, 422);
    expect(s.ctx.getDb().prepare("SELECT 1 FROM assessments").get()).toBeUndefined();
  });
  it("旧入口和客户端拼的测试记录不能代替当前会话的授权", async () => {
    const { s, call, fresh, open } = await setup();
    const { initialAssessment } = await open(fresh);
    const profile = makeA18HomeProfile(s.ctx.templates.current().manifest);
    await call("/api/intake/entry-form", { input: fresh.input }, 422);
    await call("/api/profiles/from-intake", { input: fresh.input, initialAssessment }, 422);
    await call("/api/profiles", { profile, initialAssessment }, 422, "POST", true);
    await call("/api/intake/form", { ...fresh.input.answers, code: "其他人", healthReceipt: fresh.receipts.health }, 409);
    await call(
      "/api/intake/form",
      { ...fresh.input.answers, code: fresh.input.code, birth: "1960-01", healthReceipt: fresh.receipts.health },
      422,
    );
  });

  it("启用频率绑定核对凭据，重新保存不丢失，后来降低频率不能免培训", async () => {
    const { s, fresh, call, save, open, check, resume } = await setup();
    const first = await open(fresh);
    first.initialAssessment.base = 2;
    first.input.training = false;
    const { id } = await save(first);
    const later = await resume(id, tuesday);
    later.gate.activationBase = 0;
    const ticket = (await check(later)).ticket;
    await call(root, { ...later, action: "start", ticket, gate: { activationBase: 2 } }, 422);
    await save({ ...later, ticket });
    const again = await resume(id, wednesday);
    expect(again.gate.activationBase).toBe(0);
    expect(again.frequencyDate).toBe(tuesday);
    await call(root, { ...again, action: "check", gate: {} }, 422);
    await call(root, { ...again, action: "start", ticket: (await check(again)).ticket });
    const data = JSON.parse(String(s.ctx.getDb().prepare("SELECT assessment_json FROM assessments").get()!.assessment_json));
    expect(data).toMatchObject({ base: 2, entryEvidence: { activationBase: 0, activatedOn: wednesday } });
    expect((await call("/api/profiles/" + id)).profile.segments[0].training).toBe(true);
  });
  it("修复旧档不把一个通用日期自动填给两项意见", async () => {
    const { s, fresh, call, enter, check } = await setup("a40", true);
    const p = makeA18HomeProfile(s.ctx.templates.current().manifest);
    const { stage, product, venue, screening } = fresh.input.answers;
    const profile = {
      ...p,
      stage,
      product,
      venue,
      age: "a40",
      birth: fresh.input.birth,
      choices: [],
      conditions: { 高血压: false, 骨质疏松: true },
      segments: [{ ...p.segments[0], product }],
      screening: {
        date: monday,
        doctorDate: monday,
        doctorCleared: true,
        answers: Object.entries(screening).map(([item, answer]) => ({ item, answer })),
      },
    };
    const { id } = await call("/api/profiles", { profile }, 201);
    await enter(tuesday);
    const info = await call("/api/profiles/" + id + "/entry-preparation");
    expect(info.previousDoctorDate).toBe(monday);
    expect(info.gate.opinions).toBeUndefined();
    const data = {
      repairId: id,
      repairVersion: info.version,
      asOf: tuesday,
      input: { ...info.input, startDate: tuesday },
      gate: { ...info.gate, noticeAccepted: true, prereqs: { checkup: true, bpOk: true }, checkupReady: true },
    };
    const { gate } = await check(data);
    expect(gate.ready).toBe(false);
    expect(gate.matters.map((m: Data) => m.id)).toEqual(["screening", "bone"]);
    await call(root, { ...data, action: "start", repairConfirmed: true }, 422);
  });

  it("只改前提时中途退出，原筛查日保留，原已通过的体检和血压不恢复", async () => {
    const { call, fresh, save, open, resume, check } = await setup("a40");
    fresh.gate = { prereqs: { checkup: true, bpOk: true }, checkupReady: true };
    const { id, version } = await save(await open(fresh));
    await call(root + "/" + id + "/recheck", { version, partial: true });
    const data = await resume(id, tuesday);
    expect(data.pendingPrereqs).toBe(true);
    expect(data.initialAssessment).toBeUndefined();
    expect(data.gate.prereqs).toBeUndefined();
    const status = await check(data);
    expect(status.screeningDate).toBe(monday);
    expect(status.gate.canTest).toBe(false);
    await call(root, { ...data, action: "open", ticket: status.ticket }, 422);
  });
  it("旧标签页报告变化时已有新进度，暂停最新资格并要求重新打开", async () => {
    const { call, fresh, open, save, check } = await setup();
    const { id, version } = await save(await open(fresh));
    await save({ ...(await call(root + "/" + id)), unchanged: true, asOf: monday });
    const pre = { ...(await call(root + "/" + id)), unchanged: true, asOf: monday };
    const { ticket } = await check(pre);
    await call(root + "/" + id + "/recheck", { version, partial: true }, 409);
    await call(root, { ...pre, ticket, action: "start" }, 409);
    expect((await call(root + "/" + id)).reviewRequired).toBe(true);
  });
  it("直接进入时超过测量时效，保留真实评估，经本人改选保持才可启用", async () => {
    const { s, fresh, call, save, check, resume } = await setup();
    const input = { ...fresh.input, body: "记", focus: ["训练"], answers: { ...fresh.input.answers, direct: true } };
    const product = "18-39岁-居家版（稳定期）";
    const q = new URLSearchParams({ kind: "风险告知", age: "a18", product, audience: "本人" });
    fresh.consents[1].seenVersion = (await call("/api/consents/notice?" + q)).notice.version;
    fresh.receipts.risk = (
      await call("/api/intake/receipt", {
        age: "a18",
        code: input.code,
        timezone: input.timezone,
        product,
        health: fresh.receipts.health,
        consent: fresh.consents[1],
      })
    ).receipt;
    const data = { ...fresh, input };
    const gate = { dayChecked: true };
    const opened = await call(root, { ...data, gate, action: "open", ticket: (await check(data)).ticket });
    const entry = {
      ...data,
      gate,
      ticket: opened.ticket,
      initialAssessment: {
        kind: "入门",
        date: monday,
        base: 2,
        tests: [{ id: "pushup-test", level: 3, value: 10 }],
        goal: "减脂",
        eatingCheck: "问过",
        body: { height: 175, weight: 80, waist: 95 },
      },
    };
    const weak = { ...entry, initialAssessment: { ...entry.initialAssessment, base: 1 } };
    const blocked = await call(root, { ...weak, action: "review" }, 422);
    expect(blocked.code).toBe("ENTRY_INVALID");
    expect(blocked.details.issues.some((i: Data) => i.message.includes("俯卧撑"))).toBe(true);
    expect(await call(root, { ...weak, action: "start" }, 422)).toEqual(blocked);
    const review = await call(root, { ...entry, action: "review" });
    expect(review.conclusionText.join("")).toContain("直接进入稳定期");
    expect(s.ctx.getDb().prepare("SELECT 1 FROM profiles").get()).toBeUndefined();
    const { id } = await save(entry);
    const later = await resume(id, "2026-12-05");
    const pending = await check(later);
    expect(pending.goalChange.join("")).toContain("保持");
    await call(root, { ...later, action: "review", ticket: pending.ticket }, 422);
    await call(root, { ...later, action: "start", ticket: pending.ticket }, 422);
    later.keepGoal = true;
    const approved = { ...later, ticket: (await check(later)).ticket };
    await call(root, { ...approved, action: "review" });
    await call(root, { ...approved, action: "start" });
    expect((await call("/api/profiles/" + id)).profile.segments[0].goal).toBe("保持");
    const a = s.ctx.getDb().prepare("SELECT assess_date,assessment_json FROM assessments").get()!;
    expect(a.assess_date).toBe(monday);
    expect(JSON.parse(String(a.assessment_json)).goal).toBe("减脂");
  });
  it.each(["停记", undefined])("原空档身体数据选项 %s，补入门时不收数字也不覆盖原选项", async (body) => {
    const { s, call, open } = await setup();
    const p = makeA18HomeProfile(s.ctx.templates.current().manifest, "未记", { body, ...(body ? { bodyStopDate: monday } : {}) });
    const { id } = await call("/api/profiles", { profile: p }, 201);
    const info = await call("/api/profiles/" + id + "/entry-preparation");
    expect(info.input.body).toBe("不记");
    const r = await open({
      repairId: id,
      repairVersion: info.version,
      input: info.input,
      gate: { noticeAccepted: true },
      asOf: monday,
    });
    await call(root, { ...r, action: "start" });
    expect((await call("/api/profiles/" + id)).profile.body).toBe(body);
  });

  it("换区先核对已存日期，保留实际筛查、两项确认和测试日期，旧页面立即失效", async () => {
    const { s, call, open, save, check, fresh, enter } = await setup();
    const { id, version } = await save(await open(fresh));
    const path = root + "/" + id;
    const zone = { timezone: "America/Los_Angeles", version };
    await call(path + "/timezone", zone, 422);
    expect((await call(path)).version).toBe(version);
    await enter(thursday);
    const old = { ...(await call(path)), asOf: thursday, unchanged: true };
    const ticket = (await check(old)).ticket;
    const moved = await call(path + "/timezone", zone);
    expect(moved.today).toBe(wednesday);
    await call(root, { ...old, action: "start", ticket }, 409);
    const data: Data = { ...(await call(path)), asOf: wednesday, unchanged: true };
    expect(data.input.timezone).toBe(zone.timezone);
    expect(data.initialAssessment.date).toBe(monday);
    await call(root, { ...data, action: "start", ticket: (await check(data)).ticket });
    const p = (await call("/api/profiles/" + id)).profile;
    expect(p).toMatchObject({ timezone: zone.timezone, screening: { date: monday }, startDate: wednesday });
    for (const row of s.ctx.getDb().prepare("SELECT consent_date,confirmed_at FROM consents").all()) {
      expect(row).toMatchObject({ consent_date: monday, confirmed_at: clock(monday).toISOString() });
    }
  });
  it("另一页启用后删除准备记录会先暂停，正式档案仍须本人另行撤回", async () => {
    const { fresh, open, save, call, check } = await setup();
    const { id, version } = await save(await open(fresh));
    const data = { ...(await call(root + "/" + id)), asOf: monday, unchanged: true };
    await call(root, { ...data, action: "start", ticket: (await check(data)).ticket });
    const conflict = await call(root + "/" + id, { version }, 409, "DELETE");
    expect(conflict.message).toContain("撤回并删除");
    expect((await call("/api/profiles/" + id)).missingScreening).toBe(12);
  });

  it("只换模型渠道仍可核对和启用，原确认不能冒充新渠道确认", async () => {
    const { s, call, save, fresh, resume, open } = await setup();
    const { id } = await save(fresh);
    await call("/api/admin/settings", { items: [{ key: "agent.provider", value: "openai" }] }, 200, "PATCH");
    const data = await resume(id, tuesday);
    expect(data.staleHealth).toBe(false);
    await call("/api/intake/form", { ...data.input.answers, code: data.code, healthReceipt: data.receipts.health });
    await call(root, { ...(await open(data)), action: "start" });
    const saved = s.ctx.getDb().prepare("SELECT version,consent_date FROM consents WHERE kind='健康信息'").get()!;
    expect(saved).toMatchObject({ version: "H3-无", consent_date: monday });
    const status = (await call("/api/profiles/" + id + "/consents")).status;
    expect(status.items.find((i: Data) => i.kind === "健康信息").status).toBe("过期");
  });
  it("改前提后原已知骨量情况不能通过删掉选项放行", async () => {
    const { fresh, call, save, check } = await setup("a40");
    fresh.input.answers.conditions.骨质疏松 = true;
    fresh.gate = { prereqs: { checkup: true, bpOk: true }, checkupReady: true };
    const { id, version } = await save(fresh);
    const updated = await call(root + "/" + id + "/recheck", { version, partial: true });
    delete fresh.input.answers.conditions.骨质疏松;
    const req = { ...fresh, id, version: updated.version, unchanged: true };
    const gate = await check(req);
    expect(gate.gate.canTest).toBe(false);
    await call(root, { ...req, action: "save", ticket: gate.ticket }, 422);
  });

  it("旧页删除先于新版启用到达，原持有人的删除仍有效且可幂等重试", async () => {
    const { call, save, fresh, open, check } = await setup();
    const { id, version } = await save(await open(fresh));
    const path = root + "/" + id;
    await save({ ...(await call(path)), asOf: monday, unchanged: true });
    const current = { ...(await call(path)), asOf: monday, unchanged: true };
    const ticket = (await check(current)).ticket;
    await call(path, { version }, 200, "DELETE");
    await call(path, { version }, 200, "DELETE");
    await call(root, { ...current, ticket, action: "start" }, 404);
    expect((await call("/api/profiles")).profiles).toHaveLength(0);
  });
});

const expiry = "2027-11-02",
  annualDay = "2027-11-03",
  afterAnnual = "2027-11-04";

async function annualFixture(
  opts: {
    fileBackedDb?: boolean;
    older?: boolean;
    positive?: boolean;
    managed?: boolean;
    body?: boolean;
    venue?: "bw" | "gym" | "home";
  } = {},
) {
  const h = await setup(opts.older ? "a40" : "a18", false, opts.fileBackedDb);
  const { s, call, enter, fresh } = h;
  const db = s.ctx.getDb();
  const answers = fresh.input.answers;
  const venue = opts.venue ?? (opts.older ? "gym" : "home");
  const product = (opts.older ? "40-64岁-" : "18-39岁-") + { bw: "纯徒手版", home: "居家版", gym: "健身房版" }[venue];
  const profile = makeA18HomeProfile(s.ctx.templates.current().manifest, "合成旧档", {
    age: opts.older ? "a40" : "a18",
    stage: answers.stage,
    product,
    venue,
    birth: fresh.input.birth,
    choices: venue === "gym" ? [] : venue === "bw" ? ["no-row-support"] : ["table-row"],
    segments: [{ n: 1, type: "标准", week: 1, start: monday, product }],
    body: opts.body ? "记" : "不记",
    screening: {
      date: monday,
      doctorCleared: false,
      answers: Object.entries(answers.screening).map(([item, answer]) => ({ item, answer })),
    },
  });
  const { id } = await call("/api/profiles", { profile, isManaged: opts.managed ?? false }, 201);
  const path = "/api/profiles/" + id,
    repair = path + "/entry-preparation";
  const info = () => call(repair);
  const read = () => call(path);
  const screen = async (date: string, positive = false) => {
    const original = await read();
    const sc = original.profile.screening;
    if (positive) sc.answers.find((x: Data) => x.item.includes("BMI")).answer = "是";
    return call(
      path,
      { expectedVersion: original.version, screeningReviewed: true, patch: { screening: { ...sc, date } } },
      200,
      "PATCH",
    );
  };
  const request = (data: Data): Data => ({
    repairId: id,
    repairVersion: data.version,
    input: { ...data.input, startDate: data.today },
    asOf: data.today,
    annual: true,
    neverStarted: true,
    annualReviewed: true,
    gate: {
      ...data.gate,
      noticeAccepted: true,
      ...(opts.older && !data.gate.prereqs ? { prereqs: { checkup: true, bpOk: true }, checkupReady: true, bpMeasured: true } : {}),
    },
  });
  const preview = async (r: Data) => {
    const ready = await h.open(r);
    if (opts.body) ready.initialAssessment.body = { height: 171, weight: 60, waist: 78 };
    if (venue === "gym") delete ready.initialAssessment.tests;
    else ready.initialAssessment.tests = [{ id: "pushup-test", level: 2, value: 6 }];
    if (venue === "bw") ready.initialAssessment.tests.push({ id: "wallsit-test", value: 30, depth: "大腿和地面平行" });
    const result = await call(root, { ...ready, action: "review" });
    expect(result.reviewTicket).toBeTruthy();
    return { ...ready, action: "start", annualConfirmed: true, repairConfirmed: true, reviewTicket: result.reviewTicket } as Data;
  };
  await enter(expiry);
  expect(await info()).toMatchObject({ annual: false, eligible: true });
  await enter(annualDay);
  expect(await info()).toMatchObject({ annual: true, annualFrom: annualDay, eligible: false, needsScreening: true });
  const expired = await read();
  await call(
    path,
    {
      expectedVersion: expired.version,
      screeningReviewed: true,
      patch: { screening: { ...expired.profile.screening, date: expiry } },
    },
    409,
    "PATCH",
  );
  await screen(annualDay, opts.positive);
  const detail = await info();
  expect(detail).toMatchObject({ eligible: true, annual: true, screeningDate: annualDay, annualFrom: annualDay, repair: true });
  return { ...h, db, id, path, repair, screen, read, info, request, preview, detail };
}

describe("只在能证实未开始的原档中补办年度复评及入门", () => {
  it.each([0, 8])("旧空档保留草稿、已发布留空和暂停，先补办再由使用者于 %i 天后恢复", async (delay) => {
    const f = await annualFixture({ older: true, managed: true, venue: "gym" });
    const { db, id, path, call, info, detail } = f;
    const hash = f.s.ctx.templates.current().templateHash;
    const product = detail.input.answers.product;
    putEntry(db, id, { kind: "empty", date: annualDay }, product, hash, monday);
    const draft = { kind: "formal" as const, date: annualDay, day: "A", start: "08:00", end: "10:00" };
    putEntry(db, id, draft, product, hash);
    db.prepare("INSERT INTO plan_pauses(id,profile_id,local_day,started_at,week_start) VALUES(?,?,?,?,?)")
      .run("before-entry", id, annualDay, clock(annualDay).toISOString(), monday);
    const schedule = () => call(path + "/schedule");
    const { calendar, version } = await schedule();
    expect(calendar).toMatchObject({ entryRequired: true, paused: true });
    const check = await call(path + "/schedule/check", { expectedVersion: version, day: "A" });
    expect(check.items).toMatchObject([{ target: "entry", reason: "补办入门和年度复评" }]);
    const old = await info();
    expect(old).toMatchObject({ eligible: true, annual: true });
    await call(root, await f.preview(f.request(old)));
    const after = await schedule();
    expect(after.calendar).toMatchObject({ paused: true, weekStart: annualDay, resumeIssues: [], drafts: [draft] });
    expect(after.calendar.entryRequired).toBeFalsy();
    const date = addDays(annualDay, delay);
    if (delay) {
      await f.enter(date);
      await call(path + "/reviews", { startDate: annualDay, week: 1, reviewMd: DECLARATION,
        reviewJson: { trainings: 0, symptoms: false, moves: [] } }, 201);
    }
    const expectedVersion = (await schedule()).version;
    await call(path + "/calendar", { expectedVersion, templateHash: hash, date, action: "resume" });
    expect(await schedule()).toMatchObject({ calendar: { paused: false, weekStart: date, published: [] }, activeCourses: [] });
    expect(db.prepare("SELECT count(*) AS n FROM calendar_entries WHERE profile_id=?").get(id)?.n).toBe(2);
    expect(db.prepare("SELECT week_start,resumed_on FROM plan_pauses WHERE profile_id=?").get(id))
      .toMatchObject({ week_start: monday, resumed_on: date });
  });

  it("独立活动已发布或已撤回也算真实历史，拒绝补办但仍可暂停", async () => {
    const { s, id, call, path, info } = await oldProfile();
    const db = s.ctx.getDb();
    const { templateHash, version, date } = await call(path + "/schedule");
    const activity = putEntry(db, id, { kind: "recovery", date, relaxId: "lunch", start: "12:00", end: "12:30" },
      "40-64岁-健身房版", templateHash, monday);
    expect(await info()).toMatchObject({ eligible: false, blockedReason: "history" });
    await call(path + "/calendar", { expectedVersion: version, templateHash, date, action: "pause", confirmReplace: true });
    expect(db.prepare("SELECT status FROM calendar_entries WHERE id=?").get(activity)?.status).toBe("retired");
    expect(await info()).toMatchObject({ eligible: false, blockedReason: "history" });
  });

  const adults = [false, true].flatMap((older) =>
    (["bw", "home", "gym"] as const).flatMap((venue) => [false, true].map((body) => ({ older, venue, body }))),
  );
  it.each([...adults, { managed: true }])("按原档保留年度依据，两条评估同日只写一次 %j", async (opts) => {
    const f = await annualFixture(opts);
    const { db, call, detail, info, id } = f;
    const r = f.request(detail);
    for (const key of ["annualReviewed", "neverStarted", "annual"]) await call(root, { ...r, [key]: false, action: "check" }, 422);
    const start = await f.preview(r);
    await call(root, { ...start, annualConfirmed: false }, 422);
    await call(root, { ...start, reviewTicket: undefined }, 422);
    await call(root, { ...start, repairConfirmed: false }, 422);
    await call(root, { ...start, initialAssessment: { ...start.initialAssessment, base: 1 } }, 422);
    expect(db.prepare("SELECT 1 FROM assessments").get()).toBeUndefined();
    const ok = await call(root, start);
    expect(ok).toMatchObject({
      id,
      version: detail.version + 1,
      receipt: { annual: true, previousStart: monday, date: annualDay },
    });
    const { profile } = await f.read();
    expect(profile).toMatchObject({
      startDate: annualDay,
      trainingSince: annualDay,
      screening: { date: annualDay, annualFrom: annualDay },
    });
    const rows = db
      .prepare("SELECT assessment_json FROM assessments WHERE profile_id=? ORDER BY kind")
      .all(id)
      .map((x) => JSON.parse(String(x.assessment_json)));
    expect(rows).toHaveLength(2);
    expect(rows.find((x) => x.kind === "入门")).toMatchObject({
      entryEvidence: { screeningDate: annualDay, activatedOn: annualDay },
    });
    expect(rows.find((x) => x.kind === "触发")).toEqual({
      schema: ASSESS_FORMAT,
      date: annualDay,
      kind: "触发",
      reasons: ["满一年"],
      conclusion: {},
    });
    expect(await info()).toMatchObject({
      complete: true,
      receipt: { annual: true, entryId: ok.receipt.entryId, annualId: ok.receipt.annualId },
    });
    expect((await call(f.path + "/schedule")).activeCourses).toEqual([]);
    const checked = await call(f.path + "/schedule/check", { expectedVersion: ok.version, week: 1, day: "A" });
    expect(checked).toMatchObject({ plan: "checked", publish: "checked" });
    await f.enter(afterAnnual);
    expect(await call(root, start)).toMatchObject({ id, version: ok.version, receipt: ok.receipt });
    expect(db.prepare("SELECT COUNT(*) AS n FROM assessments").get()?.n).toBe(2);
  });
  it("第二条写入失败回滚，保留真实重筛和暂存日期，原票可在当日重试", async () => {
    const f = await annualFixture({ older: true });
    const r = f.request(f.detail);
    r.gate.prereqs.bpOk = false;
    await f.save(r);
    await f.enter(afterAnnual);
    const again = f.request(await f.info());
    again.gate.opinions = { bp: annualDay };
    const start = await f.preview(again);
    f.db.exec(
      "CREATE TRIGGER fail_second BEFORE INSERT ON assessments WHEN NEW.kind='触发' BEGIN SELECT RAISE(ABORT,'test'); END;",
    );
    await f.call(root, start, 500);
    for (const table of ["assessments", "entry_start_changes"])
      expect(f.db.prepare("SELECT 1 FROM " + table).get()).toBeUndefined();
    expect((await f.read()).profile).toMatchObject({ startDate: monday, screening: { date: annualDay, annualFrom: annualDay } });
    expect(await f.info()).toMatchObject({ hasProgress: true, gate: { prereqs: { bpOk: false } } });
    f.db.exec("DROP TRIGGER fail_second");
    await f.call(root, start);
    expect(f.db.prepare("SELECT 1 FROM entry_repair_progress").get()).toBeUndefined();
    const raw = JSON.parse(
      String(f.db.prepare("SELECT assessment_json FROM assessments WHERE kind='入门'").get()?.assessment_json),
    );
    expect(raw.entryEvidence.matters).toContainEqual({ id: "bp", date: annualDay, since: annualDay });
    const savedNotice = f.db.prepare("SELECT fields_json FROM audit_logs WHERE action='profile.entry_prepare'").get();
    const startedNotice = f.db.prepare("SELECT notice_version FROM entry_start_changes").get();
    expect(startedNotice?.notice_version).toMatch(/-A[0-9a-f]{10}$/);
    expect(JSON.parse(String(savedNotice?.fields_json))).toContain(startedNotice?.notice_version);
  });
  it("18–39 岁只保存本次筛查的适用意见。必须重新核对年度条件，临时数字不进入原档", async () => {
    const f = await annualFixture({ positive: true });
    const body = {
      expectedVersion: f.detail.version,
      asOf: annualDay,
      answer: "没确认",
      noticeAccepted: true,
      annualReviewed: true,
      neverStarted: true,
    };
    expect(f.detail.annualCondition?.name).toBe("重度肥胖");
    await f.call(root, { ...f.request(f.detail), action: "check" }, 422);
    await f.call(f.repair + "/condition", { ...body, height: 172 }, 400);
    const next = await f.call(f.repair + "/condition", body);
    expect(next.annualCondition).toBeUndefined();
    const r = f.request(next);
    expect(r.input.answers.conditions.重度肥胖).toBeUndefined();
    r.gate.opinions = { screening: annualDay };
    await f.call(root, { ...r, gate: { ...r.gate, bpMeasured: true }, action: "check" }, 422);
    await f.save(r);
    await f.enter(afterAnnual);
    const again = await f.info();
    expect(again.gate.opinions).toEqual({ screening: annualDay });
    expect(again.annualCondition).toBeUndefined();
    await f.call(root, await f.preview(f.request(again)));
  });
  it.each([false, true])("报告变化独立收紧，迟到和重复送达不丢失、不重复锁定。已启用 %s", async (started) => {
    const f = await annualFixture();
    const start = await f.preview(f.request(f.detail));
    if (start) expect(start.reviewTicket).toBeTruthy();
    if (started) {
      await f.call(root, start);
      f.s.setNow(new Date(f.s.getNow().getTime() + 3 * 3600_000));
    }
    const body = { expectedVersion: f.detail.version, recheckTicket: f.detail.recheckTicket };
    await f.call(f.repair + "/recheck", body);
    const result = await f.read();
    expect(result.profile.screening.recheckPending).toBe(true);
    if (!started) await f.call(root, start, 422);
    await f.screen(annualDay);
    const before = await f.read();
    expect(before.profile.screening.recheckPending).toBeUndefined();
    await f.call(f.repair + "/recheck", body);
    expect((await f.read()).version).toBe(before.version);
    if (!started) expect(await f.info()).toMatchObject({ eligible: true, annual: true });
  });
  it("预览后手机新登录阻止提交，登出不消除旧授权，手机只指明办理限制", async () => {
    const f = await annualFixture();
    const start = await f.preview(f.request(f.detail));
    const userId = String(f.db.prepare("SELECT owner_user_id FROM profiles").get()!.owner_user_id);
    const token = createSession(f.db, { userId, kind: "mobile_account", now: f.s.getNow() }).token;
    const today = await f.s.req("/api/mobile/today?profileId=" + f.id, { token });
    expect((await today.json()).entryAction).toBe("history_locked");
    expect(await f.info()).toMatchObject({
      eligible: false,
      blockedReason: "devices",
      reason: expect.stringContaining("手机曾获准访问"),
    });
    await f.call(root, start, 422);
    f.db.prepare("UPDATE auth_sessions SET revoked_at=? WHERE kind='mobile_account'").run(f.s.getNow().toISOString());
    expect((await f.info()).eligible).toBe(false);
    expect(f.db.prepare("SELECT 1 FROM assessments").get()).toBeUndefined();
  });
  it("联办后不能用旧备份恢复未开始的资格，当前备份恢复两份关联记录和回执", async () => {
    const f = await annualFixture({ fileBackedDb: true });
    const backup = async () => {
      const pass = "synthetic-passphrase";
      const { buffer } = await exportEncryptedBackup(f.s.ctx.getDb(), pass, { scrypt: FAST_SCRYPT, now: f.s.getNow() });
      return (await decryptAndVerifyBackup(buffer, pass)).sqliteBytes;
    };
    const before = await backup();
    const request = await f.preview(f.request(f.detail));
    const submitted = await f.call(root, request);
    expect(() => f.s.ctx.restoreSqliteBytes(before)).toThrow(/缺少/);
    const after = await backup();
    f.s.ctx.restoreSqliteBytes(after);
    await f.enter(afterAnnual);
    expect(await f.info()).toMatchObject({ complete: true, receipt: submitted.receipt });
    expect(await f.call(f.repair + "/result", { reviewTicket: request.reviewTicket })).toMatchObject({
      status: "matched",
      date: annualDay,
    });
    expect(f.s.ctx.getDb().prepare("SELECT COUNT(*) AS n FROM assessments").get()?.n).toBe(2);
  });
  it("原首日已是今天仍需核对设备和两项用途，首日不变时会留回执", async () => {
    const f = await annualFixture();
    f.db
      .prepare(
        "UPDATE profiles SET profile_json=json_set(profile_json,'$.startDate',?,'$.segments[0].start',?,'$.trainingSince',?) WHERE id=?",
      )
      .run(annualDay, annualDay, annualDay, f.id);
    const detail = await f.info();
    expect(detail).toMatchObject({ repair: false, annual: true, needDeviceCheck: true, eligible: true });
    await f.call(root, { ...f.request(detail), neverStarted: false, action: "check" }, 422);
    const start = await f.preview(f.request(detail));
    const result = await f.call(root, { ...start, repairConfirmed: false });
    expect(result.receipt).toMatchObject({ annual: true, previousStart: annualDay, date: annualDay });
    expect((await f.info()).complete).toBe(true);
  });
  it("核对失联请求按本次预览区分他页提交，缺一条不能报成功或覆盖", async () => {
    const f = await annualFixture();
    const start = await f.preview(f.request(f.detail));
    const result = (reviewTicket = start.reviewTicket) => f.call(f.repair + "/result", { reviewTicket });
    expect(await result()).toEqual({ status: "pending" });
    await f.call(root, start);
    await f.enter(afterAnnual);
    expect(await result()).toEqual({ status: "matched", date: annualDay });
    expect(await result("another-ticket")).toMatchObject({ status: "other" });
    f.db.prepare("DELETE FROM assessments WHERE kind='触发'").run();
    expect(await result()).toEqual({ status: "incomplete" });
    expect(await f.info()).toMatchObject({ complete: false, eligible: false, historyTarget: "assessments" });
    await f.call(root, start, 409);
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM assessments").get()?.n).toBe(1);
  });
  it("暂存过期清除意见和日期，重新筛查后仍核对原先未完成的两项", async () => {
    const f = await annualFixture({ older: true });
    const r = f.request(f.detail);
    r.gate = {
      noticeAccepted: true,
      prereqs: { checkup: false, bpOk: false },
      neverChecked: true,
      bpMeasured: true,
      opinions: { bp: annualDay },
    };
    await f.save(r);
    const newDate = "2028-11-04";
    await f.enter(newDate);
    expect((await f.info()).needsScreening).toBe(true);
    expect(f.db.prepare("SELECT 1 FROM entry_repair_progress").get()).toBeUndefined();
    await f.screen(newDate);
    const detail = await f.info();
    expect(detail).toMatchObject({ hasProgress: false, needsProgressReview: true });
    expect(detail.gate.opinions).toBeUndefined();
    const g = f.request(detail);
    g.gate = { ...g.gate, prereqs: { checkup: true, bpOk: false }, checkupReady: true, bpMeasured: true };
    const checked = await f.check(g);
    expect(checked.gate.matters).toEqual([
      { id: "neverChecked", since: newDate },
      { id: "bp", since: newDate },
    ]);
    expect(checked.gate.ready).toBe(false);
    g.gate.opinions = { bp: newDate, neverChecked: newDate };
    await f.call(root, await f.preview(g));
    expect(f.db.prepare("SELECT entry_bp_pending,entry_checkup_pending FROM profiles").get()).toEqual({
      entry_bp_pending: 0,
      entry_checkup_pending: 0,
    });
  });
  it("将满 65 岁的档案只承诺保留到上月底，跨龄不复用暂存", async () => {
    const f = await annualFixture({ older: true });
    f.db.prepare("UPDATE profiles SET profile_json=json_set(profile_json,'$.birth','1963-01') WHERE id=?").run(f.id);
    const info = await f.info();
    expect(info.expiresOn).toBe("2027-12-31");
    const r = f.request(info);
    r.gate.checkupReady = false;
    expect((await f.check(r)).expiresOn).toBe(info.expiresOn);
    expect((await f.save(r)).expiresOn).toBe(info.expiresOn);
    await f.enter("2028-01-01");
    expect(await f.info()).toMatchObject({ eligible: false, blockedReason: "age" });
    expect(f.db.prepare("SELECT 1 FROM entry_repair_progress").get()).toBeUndefined();
  });
  it("只在网页能显示日期所在周时才给当天记录的查看入口", async () => {
    const f = await annualFixture();
    f.db.prepare("INSERT INTO day_events(profile_id,id,local_day,event_json) VALUES (?,'synthetic',?,'{}')").run(f.id, annualDay);
    const blocked = await f.info();
    expect(blocked.reason).toContain(annualDay);
    expect(blocked.reason).toContain("原设备核对");
    expect(blocked.historyTarget).toBeUndefined();
    f.db.prepare("UPDATE day_events SET local_day=?").run(monday);
    expect((await f.info()).historyTarget).toBe("day");
  });
  it("既有文档优先指到可查的日期和位置，不能再提示重置原档", async () => {
    const f = await annualFixture();
    const stamp = f.s.getNow().toISOString();
    f.db
      .prepare(
        "INSERT INTO documents(id,profile_id,doc_type,title,legacy_path,content_md,created_at,updated_at) VALUES ('plan',?,'plan','计划','计划/1.md','合成',?,?)",
      )
      .run(f.id, stamp, stamp);
    const detail = await f.info();
    expect(detail).toMatchObject({ eligible: false, blockedReason: "history", historyTarget: "docs" });
    expect(detail.reason).toContain(annualDay);
    expect(detail.reason).toContain("饮食与模板");
    const status = await f.call(f.path + "/schedule/check", { expectedVersion: detail.version, week: 1, day: "A" });
    expect(status.items).toContainEqual(expect.objectContaining({ historyTarget: "docs", reason: "查看原记录" }));
  });
  it.each([true, false])("绑定手机不能根据网页指引分辨评估是否齐全 %s", async (done) => {
    const f = await annualFixture();
    if (done) await f.call(root, await f.preview(f.request(f.detail)));
    const userId = String(f.db.prepare("SELECT owner_user_id FROM profiles").get()!.owner_user_id);
    const { token } = createSession(f.db, { userId, kind: "mobile_bound", boundProfileId: f.id, now: f.s.getNow() });
    const today = await f.s.req("/api/mobile/today?profileId=" + f.id, { token });
    expect((await today.json()).entryAction).toBe("review_on_web");
  });
  it("仅缺入门的空档首次通过手机登录也会看到旧授权说明", async () => {
    const { s, id } = await oldProfile();
    const db = s.ctx.getDb();
    const userId = String(db.prepare("SELECT owner_user_id FROM profiles").get()!.owner_user_id);
    const { token } = createSession(db, { userId, kind: "mobile_account", now: s.getNow() });
    const today = await s.req("/api/mobile/today?profileId=" + id, { token });
    expect((await today.json()).entryAction).toBe("history_locked");
  });
});
