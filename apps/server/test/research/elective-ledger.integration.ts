import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { DAY_FORMAT, reviewForm, trainingDates, weekDaySummary } from "@yangxia/course-core";
import { compareFlexWeek } from "../../../../packages/course-core/test/research/flex-day.ts";
import { createSession } from "../../src/auth/middleware.ts";
import type { AuthActor } from "../../src/auth/permissions.ts";
import { decryptAndVerifyBackup, exportEncryptedBackup } from "../../src/backup/backup.ts";
import { loadProfileState } from "../../src/db/bundle.ts";
import { calendarTotals } from "../../src/db/calendar.ts";
import { activityOwner } from "../../src/domain/activity-device.ts";
import { mobileIdentity, rotateGrant } from "../../src/domain/identity.ts";
import { revokeInTx, withdrawProfile, withdrawalsPath } from "../../src/domain/withdraw.ts";
import { dequeue, enqueue, fixtureSchema, rehearse, seatedVersion, sideKeys } from "./elective-ledger.ts";
import { createTestServer, makeA18HomeProfile, type TestServerHandle } from "../helpers.ts";

const start = "2026-11-02";
const date = "2026-11-04";
const endedAt = date + "T15:59:59.000Z"; // 上海当地日的最后一秒
const midnight = date + "T16:00:00.000Z";
const pair = { left: "back", right: "back" };
const checked = { preparation: "done", ending: "done", confirmed: true, evidence: "matched" };
const sides = { quad: pair, hamstring: pair, glute: pair, hipFlexor: pair, calf: pair };
const flex = { course: "flexibility", ...checked, sides, transfers: ["done", "done", "done", "done"], exit: "finished" };
const unused = { left: "none", right: "none" };
const midTurn = { ...flex, confirmed: false, ending: "none", exit: "early",
  sides: { ...sides, hipFlexor: unused, calf: unused }, transfers: ["done", "done", "partial", "none"] };
const noPractice = { ...midTurn, preparation: "none", sides: Object.fromEntries(sideKeys.map(key => [key, unused])),
  transfers: ["none", "none", "none", "none"] };
const firstHold = { ...noPractice, preparation: "done", sides: { ...noPractice.sides, quad: { left: "held", right: "none" } } };
const walk = { course: "steady-walk", ...checked, steady: "done", continuous: true };
const early = { ...walk, steady: "partial", ending: "none", confirmed: false, continuous: null };
let server: TestServerHandle;
afterEach(() => server?.cleanup());

function login(userId = "owner"): AuthActor {
  const { sessionId } = createSession(server.ctx.getDb(), { userId, kind: "mobile_account", now: server.getNow() });
  return { sessionId, sessionKind: "mobile_account", viaCookie: false, userId, username: userId, role: "member", boundProfileId: null };
}

async function fixture(course = flex.course, fileBackedDb = false) {
  server = await createTestServer({ fileBackedDb, now: new Date(date + "T12:00:00Z") });
  const { ctx } = server;
  const db = ctx.getDb();
  db.exec(fixtureSchema);
  const t = ctx.templates.current();
  const profile = makeA18HomeProfile(t.manifest, "试验甲", {
    startDate: "2026-10-26",
    segments: ["2026-10-26", start].map((day, i) => ({ n: 1, type: "标准", week: i + 1, start: day, product: "18-39岁-居家版" })),
  });
  const now = ctx.now().toISOString();
  for (const id of ["owner", "other"]) db.prepare(`INSERT INTO users(id,username,password_hash,role,created_at)
    VALUES (?,?,'unused','member',?)`).run(id, id, now);
  db.prepare(`INSERT INTO profiles(id,code,owner_user_id,profile_json,updated_at,created_at)
    VALUES ('p',?,'owner',?,?,?)`).run(profile.code, JSON.stringify(profile), now, now);
  const actor = login();
  const slot = {
    instanceId: mobileIdentity(db, actor.userId).instanceId, profileId: "p", grantId: loadProfileState(db, "p").meta.grant_id!,
    assignmentId: "slot", date, snapshot: "fixture-" + course,
  };
  // 仅使用合成安排的预留和待核的定量分项，不把约 20 秒进入或手动步骤折成固定秒数。
  const comparison = course === flex.course ? compareFlexWeek(t) : null;
  const reservedUntil = comparison ? new Date(ctx.now().getTime() + comparison.timing.reserved * 1000).toISOString() : null;
  if (comparison && new Set(comparison.positions.map(p => p.perSide)).size !== 1)
    throw Error("本次合成安排限五项各侧同量");
  db.prepare("INSERT INTO pilot_slots VALUES ('slot','p',?,?,?,?,?,?,?,1,?,?,?)")
    .run(slot.grantId, date, profile.timezone, start, course, slot.snapshot, t.templateHash, reservedUntil,
      comparison?.timing.preparationReference ?? null, comparison?.positions[0].perSide ?? null);
  const open = { ...slot, eventId: "one", action: { kind: "start" } };
  const close = (facts: unknown, end: string | null = reservedUntil ?? endedAt) => ({
    ...slot, eventId: "two", action: { kind: "close", startId: open.eventId, endedAt: end, facts },
  });
  const begin = () => {
    expect(rehearse(ctx, actor, open, "live")).toMatchObject({ result: "started", status: "accepted" });
    server.setNow(new Date(endedAt));
  };
  return { db, ctx, actor, open, close, begin };
}

const oldSeated = "wall-first-seated-v1";
const currentSeated = "wall-first-seated-v2";
const revisions = [[oldSeated, currentSeated], [currentSeated, oldSeated]] as const;
// 只在独立合成库中设定一条假定已存在的记录。没有在线开练路径，不改写第一版的历史。
async function seatedHistory(route: string = seatedVersion) {
  const f = await fixture(route);
  const { actor, db, ctx, open } = f;
  expect(() => rehearse(ctx, actor, open, "live")).toThrow(/原安排/);
  expect(() => rehearse(ctx, actor, { ...open, route }, "live")).toThrow(/不能开始/);
  const { instanceId, profileId, grantId, assignmentId, snapshot, date, eventId, action } = open;
  db.prepare("INSERT INTO pilot_events VALUES (?,?,'first',?,?,?,'started',1,0)").run(eventId, assignmentId,
    activityOwner(assignmentId, actor), JSON.stringify({ instanceId, profileId, grantId, assignmentId, snapshot,
      date, eventId, route, action }), ctx.now().toISOString());
  server.setNow(new Date(midnight));
  return f;
}

describe("仅在合成库演练选修记录", () => {
  it.each(revisions)(
    "三站两坐 %s 与 %s 身份不互认，原件跨日补传和回查只核实收件", async (route, other) => {
      const { db, ctx, actor, open, close } = await seatedHistory(route);
      expect(seatedVersion).toBe(currentSeated);
      const before = db.prepare("SELECT * FROM pilot_events WHERE phase='first'").get();
      const event = (version: string) => ({ ...close({ ...flex, course: version }), route: version });
      const record = event(route);
      const wrong = event(other);
      expect(rehearse(ctx, actor, { ...open, route }, "lookup")).toMatchObject({
        status: "duplicate", restricted: true, receiptOnly: true, canStart: false, canResume: false,
      });
      for (const bad of [wrong, { ...record, route: other }, { ...wrong, route }, { ...record, route: undefined },
        event("wall-first-seated-v3"), { ...close({ ...flex, course: route, repeats: 2 }), route }])
        expect(() => rehearse(ctx, actor, bad, "backfill")).toThrow();
      expect(db.prepare("SELECT * FROM pilot_events").all()).toEqual([before]);
      const accepted = rehearse(ctx, actor, record, "backfill");
      expect(accepted).toMatchObject({ result: "pending", restricted: true, canStart: false, canResume: false });
      const stored = db.prepare("SELECT * FROM pilot_events ORDER BY id").all();
      expect(stored[0]).toEqual(before);
      expect(JSON.parse(String(stored[1].body))).toEqual(record);
      const retry = rehearse(ctx, actor, record, "lookup");
      expect(retry).toEqual({ ...accepted, status: "duplicate" });
      expect(rehearse(ctx, actor, record, "backfill")).toEqual(retry);
      expect(() => rehearse(ctx, actor, wrong, "lookup")).toThrow(/原安排/);
      expect(db.prepare("SELECT * FROM pilot_events ORDER BY id").all()).toEqual(stored);
      const phone = new DatabaseSync(":memory:");
      try {
        phone.exec("CREATE TABLE pending(id TEXT PRIMARY KEY, owner TEXT, body TEXT)");
        enqueue(phone, actor, record);
        expect(() => enqueue(phone, actor, wrong)).toThrow(/不替换/);
        expect(dequeue(phone, actor, record, { ...retry, restricted: false })).toBe(false);
        expect(dequeue(phone, actor, record, { ...retry, result: "complete" })).toBe(false);
        expect(dequeue(phone, actor, record, retry)).toBe(true);
        // 同一事件号、同一安排、同为待核，也不能凭另一手位版本的旧回执清队列。
        enqueue(phone, actor, wrong);
        expect(dequeue(phone, actor, wrong, retry)).toBe(false);
        expect(phone.prepare("SELECT id FROM pending").all()).toEqual([{ id: wrong.eventId }]);
      } finally { phone.close(); }
    });

  it.each(revisions)(
    "同号安排由 %s 变成 %s，不能把原开练挪到另一手位版本", async (route, other) => {
      const { db, ctx, actor, close } = await seatedHistory(route);
      db.prepare("UPDATE pilot_slots SET course=?").run(other);
      const event = { ...close({ ...flex, course: other }), route: other };
      expect(() => rehearse(ctx, actor, event, "backfill")).toThrow(/原开练/);
      expect(db.prepare("SELECT phase FROM pilot_events").all()).toEqual([{ phase: "first" }]);
    });

  it.each([oldSeated, currentSeated].flatMap(route => ["early", "stop"].map(exit => ({ route, exit }))))(
    "$route 绕椅途中 $exit 仅保留三站的部分。旧版结案、缺版本、错回执不能替代", async ({ route, exit }) => {
      const { db, ctx, actor, close } = await seatedHistory(route);
      const event = { ...close({ ...midTurn, course: route, exit,
        sides: { ...sides, glute: unused, hamstring: unused } }, date + "T12:07:00Z"), route };
      expect(() => rehearse(ctx, actor, close(flex), "backfill")).toThrow(/原安排/);
      expect(() => rehearse(ctx, actor, { ...event, route: undefined }, "backfill")).toThrow();
      expect(() => rehearse(ctx, actor, { ...close(midTurn), route }, "backfill")).toThrow();
      const receipt = rehearse(ctx, actor, event, "backfill");
      expect(receipt).toMatchObject({ status: "accepted", restricted: true, result: "partial", canResume: false });
      expect(JSON.parse(String(db.prepare("SELECT body FROM pilot_events WHERE phase='close'").get()!.body))).toEqual(event);
      const phone = new DatabaseSync(":memory:");
      try {
        phone.exec("CREATE TABLE pending(id TEXT PRIMARY KEY, owner TEXT, body TEXT)");
        enqueue(phone, actor, event);
        expect(dequeue(phone, actor, event, { ...receipt, restricted: false })).toBe(false);
        expect(dequeue(phone, actor, event, { ...receipt, result: "complete" })).toBe(false);
        expect(dequeue(phone, actor, close(midTurn), receipt)).toBe(false);
        expect(dequeue(phone, actor, event, rehearse(ctx, actor, event, "lookup"))).toBe(true);
      } finally { phone.close(); }
    });

  it("不能拿原五项开练号换成三站两坐结案", async () => {
    const { db, ctx, actor, begin, close } = await fixture();
    begin();
    db.prepare("UPDATE pilot_slots SET course=?").run(seatedVersion);
    const event = { ...close({ ...flex, course: seatedVersion }), route: seatedVersion };
    expect(() => rehearse(ctx, actor, event, "backfill")).toThrow(/原开练/);
  });

  it.each([flex, midTurn])("三站两坐十侧齐全或照旧顺序中止均只待核，第 %# 例", async facts => {
    const { db, ctx, actor, close } = await seatedHistory();
    const event = { ...close({ ...facts, course: seatedVersion }, endedAt), route: seatedVersion };
    expect(rehearse(ctx, actor, event, "backfill")).toMatchObject({ result: "pending", restricted: true });
    expect(db.prepare("SELECT id FROM pilot_events WHERE result='complete'").all()).toHaveLength(0);
  });

  it("仰卧后的转位尚未完成，但后两项仍填完整，要保留矛盾原件待核", async () => {
    const { db, ctx, actor, begin, close } = await fixture();
    begin();
    const event = close({ ...midTurn, sides });
    expect(rehearse(ctx, actor, event, "live")).toMatchObject({ status: "accepted", result: "pending" });
    expect(JSON.parse(String(db.prepare("SELECT body FROM pilot_events WHERE phase='close'").get()!.body))).toEqual(event);
  });

  it("离线客户端仅改变五项的字段顺序，原号可核对，不新增结案", async () => {
    const { ctx, actor, begin, close } = await fixture();
    begin();
    const retry = close({ ...flex, sides: Object.fromEntries(Object.entries(sides).reverse()) });
    const first = rehearse(ctx, actor, close(flex), "live");
    const phone = new DatabaseSync(":memory:");
    try {
      phone.exec("CREATE TABLE pending(id TEXT PRIMARY KEY, owner TEXT, body TEXT)");
      enqueue(phone, actor, retry);
      enqueue(phone, actor, close(flex));
      expect(() => enqueue(phone, actor, close(midTurn))).toThrow(/不替换/);
      const duplicate = rehearse(ctx, actor, retry, "backfill");
      expect(duplicate).toEqual({ ...first, status: "duplicate" });
      expect(dequeue(phone, actor, close(midTurn), duplicate)).toBe(false);
      expect(dequeue(phone, actor, close(flex), duplicate)).toBe(true);
      expect(dequeue(phone, actor, retry, first)).toBe(false);
    } finally { phone.close(); }
  });
  it.each(["2026-11-03", date])("选项仍在也不能越过 %s 未解除的不适限制", async day => {
    const { db, ctx, actor, open } = await fixture();
    const stop = { schema: DAY_FORMAT, id: "stop", date: day, decision: "今天不练",
      symptoms: { chest: true, pain: false, dizzy: false } };
    db.prepare("INSERT INTO day_events VALUES ('p','stop',?,?)").run(day, JSON.stringify(stop));
    expect(() => rehearse(ctx, actor, open, "live")).toThrow(/不能开始/);
    expect(db.prepare("SELECT id FROM pilot_events").all()).toHaveLength(0);
  });

  it.each([
    [flex, "complete"],
    [{ ...flex, sides: { ...sides, glute: { right: "back" } } }, "pending"],
    [{ ...flex, sides: { ...sides, glute: { right: "back", left: "none" } }, confirmed: false }, "pending"],
    [{ ...flex, sides: { ...sides, hipFlexor: { left: "held", right: "partial" } }, confirmed: false }, "pending"],
    [{ ...flex, transfers: ["done", "done", "unknown", "done"] }, "pending"],
    [{ ...flex, transfers: ["done", "done", "partial", "none"], confirmed: false }, "pending"],
    [{ ...flex, transfers: ["done", "done", "partial", "none"] }, "pending"],
    [{ ...flex, evidence: "missing" }, "pending"],
    [{ ...flex, confirmed: false }, "pending"],
    [midTurn, "partial"],
    [{ ...midTurn, confirmed: true }, "pending"],
    [{ ...midTurn, preparation: "none" }, "pending"],
    [{ ...midTurn, ending: "done" }, "pending"],
    [{ ...midTurn, exit: "finished" }, "pending"],
    [{ ...midTurn, transfers: ["done", "done", "partial"] }, "pending"],
    [{ ...flex, transfers: ["done", "done", "done"] }, "pending"],
    [{ ...flex, exit: "early" }, "pending"],
    [{ ...flex, exit: "stop" }, "pending"],
    [{ ...flex, exit: undefined }, "pending"],
    [{ ...flex, ending: "partial", exit: "early", confirmed: false }, "partial"],
    [{ ...flex, ending: "none", exit: "early", confirmed: false }, "partial"],
    [{ ...flex, ending: "unknown", exit: "early", confirmed: false }, "pending"],
    [noPractice, "unpracticed"],
    [walk, "complete"],
    [{ ...walk, continuous: null }, "pending"],
    [{ ...walk, continuous: false, confirmed: false }, "partial"],
    [{ ...walk, continuous: false }, "pending"],
    [early, "partial"],
    [{ ...early, continuous: true }, "pending"],
    [{ ...early, confirmed: true }, "pending"],
    [{ ...early, evidence: "conflict" }, "pending"],
    [{ ...early, evidence: "missing" }, "pending"],
    [{ ...walk, steady: "none", ending: "done" }, "pending"],
    [{ ...walk, preparation: "none", steady: "none", ending: "none" }, "pending"],
    [{ ...walk, preparation: "none", steady: "none", ending: "none", continuous: null, confirmed: false }, "unpracticed"],
  ] as const)("按本人逐项记录核对，第 %# 例", async (facts, result) => {
    const { db, ctx, actor, begin, close } = await fixture(facts.course);
    begin();
    const event = close(facts);
    expect(rehearse(ctx, actor, event, "live")).toMatchObject({ result, status: "accepted" });
    const row = db.prepare("SELECT body FROM pilot_events WHERE phase='close'").get()!;
    expect(JSON.parse(String(row.body))).toEqual(event);
    expect(rehearse(ctx, actor, event, "backfill")).toMatchObject({ result, status: "duplicate" });
    expect(() => rehearse(ctx, actor, { ...event, eventId: "extra" }, "live")).toThrow(/已经结案/);
    expect(db.prepare("SELECT id FROM pilot_events WHERE result='complete'").all()).toHaveLength(result === "complete" ? 1 : 0);
  });

  it.each(sideKeys)("%s 不能用已核的九侧补足另一侧，缺证仍能保存原件", async key => {
    const { ctx, actor, begin, close } = await fixture();
    begin();
    const event = close({ ...flex, sides: { ...sides, [key]: { left: "back" } } });
    expect(rehearse(ctx, actor, event, "live")).toMatchObject({ status: "accepted", result: "pending" });
  });

  it.each(sideKeys.flatMap((key, i) => ["left", "right"].map(side => ({ key, i, side }))))(
    "$key · $side 未回位，另一侧未做。不准补下一步或把已知部分计为完整", async ({ key, i, side }) => {
      const { ctx, actor, begin, close } = await fixture();
      begin();
      const event = close({ ...midTurn,
        sides: Object.fromEntries(sideKeys.map((k, n) =>
          [k, n < i ? pair : k === key ? { ...unused, [side]: "held" } : unused])),
        transfers: flex.transfers.map((_, n) => n < i ? "done" : "none") });
      expect(rehearse(ctx, actor, event, "live")).toMatchObject({ result: "partial" });
      expect(() => rehearse(ctx, actor, close(flex), "backfill")).toThrow(/编号冲突/);
      expect(rehearse(ctx, actor, event, "lookup")).toMatchObject({ status: "duplicate", result: "partial" });
    });

  it.each([1, 2, 3, 4])("第 %i 次转位失去支撑，次日只收部分原件，停止优先且不能续练", async n => {
    const i = n - 1;
    const { db, ctx, actor, begin, close, open } = await fixture();
    begin();
    const event = close({ ...midTurn, exit: "stop",
      sides: Object.fromEntries(sideKeys.map((key, n) => [key, n <= i ? pair : unused])),
      transfers: flex.transfers.map((_, n) => n < i ? "done" : n === i ? "partial" : "none") });
    const phone = new DatabaseSync(":memory:");
    try {
      phone.exec("CREATE TABLE pending(id TEXT PRIMARY KEY, owner TEXT, body TEXT)");
      enqueue(phone, actor, event);
      server.setNow(new Date(midnight));
      const receipt = rehearse(ctx, actor, event, "backfill");
      expect(receipt).toMatchObject({ date, status: "accepted", result: "partial", restricted: true });
      expect(dequeue(phone, actor, event, { ...receipt, restricted: false })).toBe(false);
      expect(dequeue(phone, actor, event, { ...receipt, result: "complete" })).toBe(false);
      expect(dequeue(phone, actor, event, rehearse(ctx, actor, event, "backfill"))).toBe(true);
      expect(() => rehearse(ctx, actor, { ...open, eventId: "again" }, "live")).toThrow(/不能开始/);
      expect(JSON.parse(String(db.prepare("SELECT body FROM pilot_events WHERE phase='close'").get()!.body))).toEqual(event);
    } finally { phone.close(); }
  });

  it.each([
    ["12:10:00.000", false, true, "pending"],
    ["12:10:00.001", false, true, "pending"],
    ["12:10:00.029", false, true, "pending"],
    ["12:20:00.000", false, false, "complete"],
    ["12:20:00.001", true, false, "complete"],
    ["16:00:00.000", true, true, "pending"],
    [null, null, true, "pending"],
  ] as const)("以实际结束 %s 判断原日和预留。超窗不否定实际完成，也不催退", async (end, overrun, restricted, result) => {
    const { ctx, actor, begin, close } = await fixture();
    begin();
    server.setNow(new Date(midnight));
    const event = close(flex, end && date + "T" + end + "Z");
    const receipt = rehearse(ctx, actor, event, "backfill");
    expect(receipt).toMatchObject({ date, overrun, restricted, result });
    expect(rehearse(ctx, actor, event, "lookup")).toEqual({ ...receipt, status: "duplicate" });
  });

  it("前三项和途中转位不能在开始的同一时刻都已发生，部分原件仍留存", async () => {
    const { db, ctx, actor, begin, close } = await fixture();
    begin();
    const event = close(midTurn, date + "T12:00:00.000Z");
    const receipt = rehearse(ctx, actor, event, "backfill");
    expect(receipt).toMatchObject({ result: "pending", restricted: true, clockConflict: true });
    const phone = new DatabaseSync(":memory:");
    try {
      phone.exec("CREATE TABLE pending(id TEXT PRIMARY KEY, owner TEXT, body TEXT)");
      enqueue(phone, actor, event);
      expect(dequeue(phone, actor, event, { ...receipt, result: "partial" })).toBe(false);
      expect(dequeue(phone, actor, event, { ...receipt, clockConflict: false })).toBe(false);
      expect(dequeue(phone, actor, event, { ...receipt, canResume: true })).toBe(false);
      expect(dequeue(phone, actor, event, rehearse(ctx, actor, event, "lookup"))).toBe(true);
    } finally { phone.close(); }
    expect(JSON.parse(String(db.prepare("SELECT body FROM pilot_events WHERE phase='close'").get()!.body))).toEqual(event);
  });

  // 只核合成时钟的分辨率。时间恰好容纳结构不说明真实练习可以这样做。
  it.each([
    [noPractice, "12:00:00.000", "unpracticed"],
    [{ ...noPractice, preparation: "partial" }, "12:00:00.000", "pending"],
    [{ ...noPractice, preparation: "partial" }, "12:00:00.001", "partial"],
    [firstHold, "12:05:00.000", "pending"],
    [firstHold, "12:05:00.001", "partial"],
    [midTurn, "12:08:00.017", "pending"],
    [midTurn, "12:08:00.018", "partial"],
  ] as const)("已核部分和未实练的时钟边界，第 %# 例", async (facts, time, result) => {
    const { ctx, actor, begin, close } = await fixture();
    begin();
    expect(rehearse(ctx, actor, close(facts, date + "T" + time + "Z"), "live"))
      .toMatchObject({ result, clockConflict: result === "pending" });
  });

  it("失去支撑后回查原开练只核历史。迟到的首传回执和重复收件都不授权续练", async () => {
    const { db, ctx, actor, open, close } = await fixture();
    const delayed = rehearse(ctx, actor, open, "live");
    server.setNow(new Date(endedAt));
    const receipt = rehearse(ctx, actor, close({ ...midTurn, exit: "stop" }), "live");
    expect(receipt).toMatchObject({ result: "partial", restricted: true });
    const readOnly = { receiptOnly: true, canStart: false, canResume: false };
    expect(delayed).toMatchObject({ ...readOnly, result: "started" });
    for (const mode of ["lookup", "live", "backfill"] as const)
      expect(rehearse(ctx, actor, open, mode)).toMatchObject({ ...readOnly, result: "started",
        status: "duplicate", closed: true, restricted: true });
    expect(() => rehearse(ctx, actor, { ...open, eventId: "new" }, "live")).toThrow(/不能开始/);
    expect(db.prepare("SELECT id FROM pilot_events").all()).toHaveLength(2);
  });

  it("停止压过整节确认。未判清的侧别不能改口补齐，停止不替代不适报告", async () => {
    const { db, ctx, actor, begin, close } = await fixture();
    begin();
    const event = close({ ...flex, exit: "stop", evidence: "missing" }, endedAt);
    expect(rehearse(ctx, actor, event, "live")).toMatchObject({ result: "pending", restricted: true, overrun: true });
    expect(() => rehearse(ctx, actor, close(flex, endedAt), "backfill")).toThrow(/编号冲突/);
    const stop = { schema: DAY_FORMAT, id: "same-day", date, decision: "今天不练",
      symptoms: { chest: false, pain: false, dizzy: true } };
    db.prepare("INSERT INTO day_events VALUES ('p','same-day',?,?)").run(date, JSON.stringify(stop));
    const { bundle } = loadProfileState(db, "p");
    expect(reviewForm(bundle, ctx.templates.current(), { now: ctx.now() })).toMatchObject({ symptomsLocked: true, minTrainings: 0 });
  });

  it("先跳过则没有开练，不能用播放、续练或仅称完成结案", async () => {
    const { db, ctx, actor, open, close } = await fixture();
    for (const kind of ["play", "resume", "complete"]) {
      expect(() => rehearse(ctx, actor, { ...open, action: { kind } }, "live")).toThrow();
    }
    expect(() => rehearse(ctx, actor, open, "backfill")).toThrow(/不能开始/);
    expect(rehearse(ctx, actor, open, "lookup")).toBeNull();
    expect(rehearse(ctx, actor, { ...open, eventId: "skip", action: { kind: "skip" } }, "live"))
      .toMatchObject({ result: "skipped", startId: null });
    expect(() => rehearse(ctx, actor, open, "live")).toThrow(/不能开始/);
    expect(() => rehearse(ctx, actor, close(flex), "live")).toThrow(/原开练/);
    expect(db.prepare("SELECT result FROM pilot_events").all()).toEqual([{ result: "skipped" }]);
  });

  it("两台手机按同档锁串行抵达。丢回执只查原号，换身份、异文及错版都不接管", async () => {
    const { db, ctx, actor, open, close, begin } = await fixture();
    const second = login();
    begin();
    expect(rehearse(ctx, actor, open, "lookup")).toMatchObject({ status: "duplicate", startId: "one" });
    expect(() => rehearse(ctx, second, open, "live")).toThrow(/编号冲突/);
    expect(() => rehearse(ctx, second, { ...open, eventId: "other" }, "live")).toThrow(/不能开始/);
    expect(() => rehearse(ctx, actor, { ...open, action: { kind: "skip" } }, "live")).toThrow(/编号冲突/);
    expect(() => rehearse(ctx, second, close(flex), "live")).toThrow(/原开练/);
    expect(() => rehearse(ctx, login("other"), open, "lookup")).toThrow(/权限/);
    for (const patch of [{ snapshot: "old" }, { date: start }, { assignmentId: "new" }, { instanceId: "old" }, { grantId: "old" }])
      expect(() => rehearse(ctx, actor, { ...close(flex), ...patch }, "backfill")).toThrow();
    for (const facts of [walk, { ...flex, note: "不收自由文字" },
      { ...flex, sides: { ...sides, calf: { left: "back", track: [] } } }, { ...flex, generatedByModel: true }])
      expect(() => rehearse(ctx, actor, close(facts), "live")).toThrow();
    expect(() => rehearse(ctx, actor, close(flex, midnight), "live")).toThrow(/结束时间/);
    expect(rehearse(ctx, actor, close(flex), "live")).toMatchObject({ result: "complete" });
    expect(() => rehearse(ctx, actor, close({ ...flex, confirmed: false }), "backfill")).toThrow(/编号冲突/);
    rotateGrant(db, "p", ctx.now());
    expect(() => rehearse(ctx, actor, close(flex), "lookup")).toThrow(/登录/);
    expect(() => rehearse(ctx, login(), close(flex), "lookup")).toThrow(/授权/);
  });

  it("同安排编号误指向新版时不把原开练移给新版，原始事实仍可核对", async () => {
    const { db, ctx, actor, begin, close } = await fixture();
    begin();
    db.exec("UPDATE pilot_slots SET snapshot='new'");
    expect(() => rehearse(ctx, actor, { ...close(flex), snapshot: "new" }, "backfill")).toThrow(/原开练/);
    expect(db.prepare("SELECT result FROM pilot_events").all()).toEqual([{ result: "started" }]);
  });

  it.each([[endedAt, "complete"], [midnight, "pending"], [null, "pending"]] as const)(
    "次日补传按原日和实际结束时间 %s 核对，不进原课、活动、训练日期与复盘", async (end, result) => {
      const { db, ctx, actor, close, begin } = await fixture(walk.course);
      const original = () => {
        const { bundle } = loadProfileState(db, "p");
        return {
          totals: calendarTotals(db, "p", bundle, start), summary: weekDaySummary(bundle, start),
          dates: trainingDates(bundle.profile.segments, bundle.sessions, bundle.reviewData, "2026-11-08", bundle.timeZone),
          review: reviewForm(bundle, ctx.templates.current(), { now: new Date(midnight) }),
        };
      };
      const before = original();
      begin();
      server.setNow(new Date(midnight));
      expect(rehearse(ctx, actor, close(walk, end), "backfill")).toMatchObject({ date, result });
      expect(original()).toEqual(before);
      expect(before).toMatchObject({ totals: { formal: 0, recovery: 0, completed: 0, recoveryCompleted: 0 },
        dates: [], review: { minTrainings: 0, sessions: [] } });
    });

  it("离线写失败不作已存。重新打开队列，停用后只收原件，乱序或他人回执不出队，不适另存", async () => {
    const { ctx, actor, db, open, close, begin } = await fixture(walk.course);
    const path = join(server.tempDir, "phone.sqlite");
    let phone = new DatabaseSync(path);
    try {
      const event = close(early);
      begin();
      phone.exec("CREATE TABLE pending(id TEXT PRIMARY KEY, owner TEXT, body TEXT); PRAGMA query_only=ON");
      expect(() => enqueue(phone, actor, event)).toThrow();
      phone.exec("PRAGMA query_only=OFF");
      enqueue(phone, actor, event);
      enqueue(phone, actor, event);
      expect(() => enqueue(phone, actor, close(walk))).toThrow(/不替换/);
      phone.close();
      phone = new DatabaseSync(path);
      server.setNow(new Date(midnight));
      const saved = JSON.parse(String(phone.prepare("SELECT body FROM pending").get()!.body));
      expect(saved).toEqual(event);
      db.exec("UPDATE pilot_slots SET enabled=0");
      const stop = { schema: DAY_FORMAT, id: "stop", date, decision: "今天不练", symptoms: { chest: true, pain: false, dizzy: false } };
      db.prepare("INSERT INTO day_events VALUES ('p','stop',?,?)").run(date, JSON.stringify(stop));
      const receipt = rehearse(ctx, actor, saved, "backfill");
      expect(receipt).toMatchObject({ status: "accepted", result: "partial", restricted: true });
      for (const wrong of [null, { status: "accepted" }, { ...receipt, digest: "other" }, { ...receipt, startId: "other" },
        { ...receipt, result: "complete" }, { ...receipt, restricted: undefined }, { ...receipt, safetyOnly: true },
        { ...receipt, kind: "day" }, rehearse(ctx, actor, open, "lookup")]) {
        expect(dequeue(phone, actor, saved, wrong)).toBe(false);
      }
      expect(dequeue(phone, login(), saved, receipt)).toBe(false);
      expect(dequeue(phone, actor, saved, rehearse(ctx, actor, saved, "backfill"))).toBe(true);
      const { bundle } = loadProfileState(db, "p");
      expect(bundle.dayEvents).toEqual([stop]);
      expect(reviewForm(bundle, ctx.templates.current(), { now: ctx.now() })).toMatchObject({ symptomsLocked: true, minTrainings: 0 });
    } finally { phone.close(); }
  });

  it("仅选修档由现有加密备份恢复。停用保留历史，暂停收件与整档删除分开，旧备份不复活", async () => {
    const { ctx, actor, begin, open, close } = await fixture(flex.course, true);
    const rows = () => ({
      slots: ctx.getDb().prepare("SELECT * FROM pilot_slots").all(),
      events: ctx.getDb().prepare("SELECT * FROM pilot_events ORDER BY id").all(),
    });
    const disable = (flag: 0 | 1) => ctx.getDb().prepare("UPDATE pilot_slots SET enabled=?").run(flag);
    disable(0);
    expect(() => rehearse(ctx, actor, open, "live")).toThrow(/不能开始/);
    disable(1);
    begin();
    disable(0);
    expect(rehearse(ctx, actor, close(flex), "backfill")).toMatchObject({ restricted: true, result: "pending" });
    const before = rows();
    expect(before.events).toHaveLength(2);
    const pass = "fixture-only-backup";
    const { buffer } = await exportEncryptedBackup(ctx.getDb(), pass, { scrypt: ctx.scrypt });
    const { sqliteBytes } = await decryptAndVerifyBackup(buffer, pass);
    ctx.restoreSqliteBytes(sqliteBytes);
    expect(rows()).toEqual(before);
    expect(() => rehearse(ctx, actor, open, "lookup")).toThrow(/登录/);
    const fresh = login();
    expect(() => rehearse(ctx, fresh, open, "lookup")).toThrow(/编号冲突/);
    revokeInTx(ctx.getDb(), "p", ctx.now().toISOString());
    expect(() => rehearse(ctx, fresh, close(flex), "backfill")).toThrow(/撤回/);
    expect(rows()).toEqual(before);
    withdrawProfile(ctx.getDb(), withdrawalsPath(ctx.config.dataDir), { profileId: "p", actorUserId: fresh.userId,
      actorSessionId: fresh.sessionId, now: ctx.now(), checkAndAbort: () => expect(rows()).toEqual(before) });
    expect(rows()).toEqual({ slots: [], events: [] });
    ctx.restoreSqliteBytes(sqliteBytes);
    expect(rows()).toEqual({ slots: [], events: [] });
  });
});
