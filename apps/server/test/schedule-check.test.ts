import { afterEach, describe, expect, it } from "vitest";
import { ASSESS_FORMAT, DECLARATION, addDays } from "@yangxia/course-core";
import type { ScheduleCheckResponse } from "../src/api/contracts.ts";
import {
  createTestServer, extractSessionCookie, makeA06Profile, makeA13Profile, makeA18HomeProfile,
  passTrainingWeek, TEST_SETUP_CODE, type TestServerHandle,
} from "./helpers.ts";

const start = "2026-11-02";
const login = { username: "admin", password: "AdminPassword123" };
let server: TestServerHandle;
afterEach(() => server?.cleanup());

async function setup(age: "a06" | "a13" | "a18" | "empty" = "a18") {
  const s = server = await createTestServer();
  const db = s.ctx.getDb();
  const manifest = s.ctx.templates.current().manifest;
  const headers = { "Content-Type": "application/json" };
  let cookie = extractSessionCookie(await s.req("/api/setup/init", {
    method: "POST", headers, body: JSON.stringify({ ...login, setupCode: TEST_SETUP_CODE }),
  }));
  const move = async (date: string) => {
    s.setNow(new Date(date + "T03:00Z"));
    cookie = extractSessionCookie(await s.req("/api/auth/login", {
      method: "POST", headers, origin: "http://localhost", body: JSON.stringify(login),
    }));
  };
  const request = async (path: string, body?: unknown, status = 200) => {
    const r = await s.req(path, { method: body ? "POST" : "GET", headers, cookie, csrf: true, origin: "http://localhost",
      prepareAdultFixture: true, body: JSON.stringify(body) });
    const json = await r.json();
    expect(r.status, path + " " + JSON.stringify(json).slice(0, 450)).toBe(status);
    return json;
  };
  const profile = age === "a13" ? makeA13Profile(manifest) : age === "a06" ? makeA06Profile(manifest) : makeA18HomeProfile(manifest);
  const initialAssessment = age === "a18" ? { schema: ASSESS_FORMAT, kind: "入门", date: start, base: 0,
    tests: [{ id: "pushup-test", level: 2, value: 8 }] } : undefined;
  const { id } = await request("/api/profiles", { isManaged: age === "a06" || age === "a13", profile, initialAssessment }, 201);
  const path = "/api/profiles/" + id;
  const schedule = () => request(path + "/schedule");
  const check = (extra: object = {}, status = 200): Promise<ScheduleCheckResponse> => request(path + "/schedule/check", {
    expectedVersion: db.prepare("SELECT version FROM profiles WHERE id=?").get(id)?.version, day: "A", ...extra,
  }, status);
  const set = (change: (p: Record<string, any>) => void) => {
    const p = JSON.parse(String(db.prepare("SELECT profile_json FROM profiles WHERE id=?").get(id)?.profile_json));
    change(p);
    db.prepare("UPDATE profiles SET profile_json=? WHERE id=?").run(JSON.stringify(p), id);
  };
  return { s, db, id, path, check, schedule, set, move, request, cookie: () => cookie };
}

describe("排课前按本次操作和选择核对", () => {
  it("只读试算，不写计划单或课程；拒绝过期版本、日期、模板和撤回后的请求", async () => {
    const f = await setup();
    const { version, date, templateHash } = await f.schedule();
    expect(await f.check({ date, templateHash })).toMatchObject({
      profileId: f.id, version, plan: "checked", publish: "checked", date: start, templateHash,
    });
    expect(f.db.prepare("SELECT (SELECT COUNT(*) FROM courses)+(SELECT COUNT(*) FROM documents) AS n").get()?.n).toBe(0);
    expect((await f.schedule()).version).toBe(version);
    for (const patch of [{ expectedVersion: version + 1 }, { date: "2026-11-03" }, { templateHash: "old" }]) {
      expect(await f.check(patch, 409)).toMatchObject({ code: "VERSION_CONFLICT" });
    }
    await f.check({ published: true }, 400);
    await f.check({ expectedVersion: undefined }, 400);
    // 检查成功后仍须在正式操作中重核。
    f.db.prepare("UPDATE profiles SET withdraw_requested_at=? WHERE id=?").run(start, f.id);
    expect(await f.check({}, 409)).toMatchObject({ code: "CONSENT_WITHDRAWN" });
    await f.request(f.path + "/courses/publish", { week: 1, day: "A", expectedVersion: version }, 409);
  });

  it("训练单不可用时先指向刷新，核对未完成不算放行", async () => {
    const f = await setup();
    const products = f.s.ctx.templates.current().plans!.products;
    const name = "18-39岁-居家版";
    const original = products[name];
    try {
      delete products[name];
      const result = await f.check();
      expect(result).toMatchObject({ plan: "unchecked", publish: "unchecked" });
      expect(result.items).toContainEqual(expect.objectContaining({
        code: "UNVERIFIED", target: null, affects: ["plan", "publish"],
        message: expect.stringMatching(/未完成.*刷新.*仍有问题.*部署者.*档案.*模板.*服务/),
      }));
    } finally { products[name] = original; }
    expect(await f.check()).toMatchObject({ plan: "checked", publish: "checked" });
  });

  it("有预览仍可缺医生意见、入门和确认，多周缺复盘不截断，也不允许先做测试", async () => {
    const f = await setup("empty");
    expect((await f.schedule()).dayPreview.A).toBeTruthy();
    const empty = await f.check();
    expect(empty).toMatchObject({ plan: "blocked", publish: "blocked" });
    expect(empty.items[0]).toMatchObject({ target: "entry", reason: "继续入门评估" });
    await f.move("2026-11-10");
    expect((await f.check()).items[0]).toMatchObject({ target: "entry", reason: "重新确定首次开始日" });
    f.set(p => { p.screening.answers[0].answer = "是"; });
    const ids = (await f.check()).items;
    expect(ids[0]).toMatchObject({ code: "DOCTOR_REQUIRED", target: "doctor", level: "stop" });
    expect(ids[1]).toMatchObject({ code: "ENTRY_ASSESSMENT_MISSING", target: null });
    await f.request(f.path + "/plan-sheet", {}, 422);
    await f.request(f.path + "/courses/publish", { week: 1, day: "A" }, 422);
    f.db.prepare("DELETE FROM consents WHERE profile_id=?").run(f.id);
    await f.move("2026-12-29");
    f.set(p => { p.segments = Array.from({ length: 9 }, (_, i) => ({ ...p.segments[0], start: addDays(start, i * 7) })); });
    const all = await f.check();
    expect(all.items[0]).toMatchObject({ target: "consent", kind: "健康信息", by: "本人" });
    expect(all.items[1]).toMatchObject({ target: "consent", kind: "风险告知" });
    expect(all.items.filter(x => x.code === "REVIEW_MISSING").map(x => x.start))
      .toEqual(Array.from({ length: 8 }, (_, i) => addDays(start, i * 7)));
    expect(JSON.stringify(all)).not.toMatch(/doctorDate|\.json|command|npm run|answers/);
  });

  it("仅缺其他训练日的器材不挡当前日，周计划单仍受限", async () => {
    const f = await setup();
    f.set(p => { p.choices = []; });
    const a = await f.check();
    expect(a).toMatchObject({ plan: "blocked", publish: "checked" });
    expect(a.items).toContainEqual(expect.objectContaining({ target: "choices", affects: ["plan"] }));
    expect(await f.check({ day: "C" })).toMatchObject({ plan: "blocked", publish: "blocked" });
    await f.request(f.path + "/plan-sheet", {}, 422);
    await f.request(f.path + "/courses/publish", { week: 1, day: "C" }, 422);
    await f.request(f.path + "/courses/publish", { week: 1, day: "A" }, 201);
  });

  it("没有练过不能把起始日说成上次练习；提醒和先做触发评估分开", async () => {
    const f = await setup();
    await f.move("2026-11-11");
    const short = await f.check();
    expect(short.publish).toBe("checked");
    const item = short.items.find(i => i.code === "HALF_REMINDER");
    expect(item).toMatchObject({ level: "notice", target: "half" });
    expect(item?.message).toContain("没有训练记录");
    expect(item?.message).not.toContain("最后一次训练");
    expect(short.items).toContainEqual(expect.objectContaining({ code: "REVIEW_DUE", start }));
    expect(short.items).toContainEqual(expect.objectContaining({
      code: "MASTERY", start, kind: "培训", target: "assess", level: "notice", affects: [],
      message: expect.stringMatching(/2026-11-02.*掌握评估.*未做按未掌握处理/),
    }));
    await f.move("2026-12-16");
    for (const half of [false, true]) {
      const long = await f.check({ half });
      expect(long.publish).toBe("blocked");
      expect(long.items).toContainEqual(expect.objectContaining({ code: "INTERRUPTION", reason: "中断", target: "assess" }));
      expect(long.items.some(x => x.target === "half")).toBe(false);
      await f.request(f.path + "/courses/publish", { week: 1, day: "A", half }, 422);
    }
    await f.request(f.path + "/assessments", { record: { schema: ASSESS_FORMAT, kind: "触发", date: "2026-12-16", reasons: ["中断"] } }, 201);
    expect((await f.check()).items).toContainEqual(expect.objectContaining({ code: "HALF_REQUIRED", target: "half" }));
    expect(await f.check({ half: true })).toMatchObject({ publish: "checked", plan: "checked" });
    await f.request(f.path + "/courses/publish", { week: 1, day: "A" }, 422);
    await f.request(f.path + "/courses/publish", { week: 1, day: "A", half: true }, 201);
  });

  it("仅文字只有在完整检查无错误、确实没有可导出的动作时才提示", async () => {
    const f = await setup();
    const t = f.s.ctx.templates.current();
    const name = "18-39岁-居家版";
    const original = t.plans!.products[name];
    const product = structuredClone(original);
    for (const row of product.rows) if (row.day === "A") row.trim = { kind: "add-if-time" };
    t.plans!.products[name] = product;
    try {
      const text = await f.check();
      expect(text.publish).toBe("blocked");
      expect(text.items).toContainEqual(expect.objectContaining({ code: "TEXT_ONLY", target: null }));
      expect((await f.check({ day: "B" })).publish).toBe("checked");
      expect((await f.check({ day: "无此训练日" })).items.some(x => x.code === "TEXT_ONLY")).toBe(false);
    } finally { t.plans!.products[name] = original; }
  });

  it("未开始的空档由首次补办重新核对日期，不能用占位日期引导中断复评", async () => {
    const f = await setup("empty");
    await f.move("2026-12-16");
    const check = await f.check();
    expect(check.items).toMatchObject([{ target: "entry", reason: "重新确定首次开始日" }]);
    expect(await f.request(f.path + "/entry-preparation")).toMatchObject({ eligible: true, repair: true });
    expect(check).toMatchObject({ plan: "blocked", publish: "blocked" });
  });

  it("未办入门时不写入空周、正式草稿或暂停，过期后仍可补办", async () => {
    const f = await setup("empty");
    for (const day of [start, "2026-12-16"]) {
      await f.move(day);
      const { version, date, templateHash } = await f.schedule();
      const empty = [{ date, kind: "empty" }];
      const formal = [{ date, kind: "formal", day: "A", start: "09:00", end: "11:00" }];
      for (const op of [
        { action: "save", entries: empty }, { action: "publish", entries: empty },
        { action: "save", entries: formal }, { action: "publish", entries: formal }, { action: "pause" },
      ]) {
        const result = await f.request(f.path + "/calendar", {
          expectedVersion: version, date, templateHash, confirmReplace: true, ...op,
        }, 422);
        expect(result.message).toContain("入门");
      }
      expect(await f.schedule()).toMatchObject({ version, calendar: { entryRequired: true, managed: false, drafts: [] } });
      expect(await f.request(f.path + "/entry-preparation")).toMatchObject({ eligible: true });
      expect((await f.check()).items[0]).toMatchObject({ target: "entry" });
      for (const table of ["calendar_entries", "plan_pauses"])
        expect(f.db.prepare(`SELECT 1 FROM ${table} WHERE profile_id=?`).get(f.id)).toBeUndefined();
    }
  });

  it("整周预览区分发布留空、正式占用和建议，不把未发布的意向算进已占用", async () => {
    const f = await setup();
    const { version, templateHash, date, calendar } = await f.schedule();
    expect(calendar.knownFormal).toEqual([]);
    expect(calendar.notes.join()).toMatch(/正式训练和相邻日期.*训练周.*周一.*次数不重置/);
    expect(calendar.suggestions.length).toBeGreaterThan(0);
    const formal = { date, kind: "formal", day: "A", start: "08:00", end: "10:00" };
    const empty = { date: addDays(date, 1), kind: "empty" };
    await f.request(f.path + "/calendar", { action: "publish", expectedVersion: version, date, templateHash,
      entries: [formal, empty] });
    await f.request(f.path + "/calendar", { action: "save", expectedVersion: version + 1, date, templateHash,
      entries: [{ ...formal, date: addDays(date, 2), day: "B" }] });
    const updated = await f.schedule();
    expect(updated.calendar).toMatchObject({ entryRequired: false, policy: { start, days: updated.days },
      knownFormal: [[date, "A"]], clearedDates: [empty.date], drafts: [{ day: "B" }] });
    f.db.prepare("UPDATE calendar_entries SET template_hash='previous-template' WHERE profile_id=? AND local_day=?")
      .run(f.id, empty.date);
    expect((await f.schedule()).calendar.clearedDates).toEqual([empty.date]);
  });

  it("空档超期后先重筛，核实原题后指向联办，普通触发仍不能单交", async () => {
    const f = await setup("empty");
    f.set(p => { p.screening.recheckPending = true; });
    expect((await f.check()).items[0]).toMatchObject({ target: "screening", reason: "补题" });
    f.set(p => { delete p.screening.recheckPending; p.screening.date = "2025-10-01"; });
    expect((await f.check()).items[0]).toMatchObject({ target: "screening", reason: "重筛" });
    f.set(p => { p.screening.date = start; p.screening.annualFrom = "2026-10-02"; });
    const annual = await f.check();
    expect(annual.items).toMatchObject([{target:"entry",reason:"补办入门和年度复评"}]);
    expect(annual).toMatchObject({plan:"blocked",publish:"blocked"});
    expect(await f.request(f.path + "/entry-preparation")).toMatchObject({ eligible: true,annual:true });
    const blocked = await f.request(f.path + "/assessments", {
      record: { kind: "触发", date: start, reasons: ["满一年"] },
    }, 422);
    expect(blocked.details.issues).toContainEqual(expect.objectContaining({ code: "ENTRY_ASSESSMENT_MISSING" }));
  });

  it("正式入门后欠年度复评时，仍可完成满一年触发评估", async () => {
    const f = await setup();
    f.set(p => { p.screening.annualFrom = "2026-10-02"; });
    expect((await f.check()).items).toContainEqual(expect.objectContaining({ target: "assess", kind: "触发", reason: "满一年" }));
    await f.request(f.path + "/assessments", { record: { kind: "触发", date: start, reasons: ["满一年"] } }, 201);
    expect((await f.check()).items.some(i => i.reason === "满一年")).toBe(false);
  });

  it("重练后以最后一次第 2 周定位稳态自查；条件未确认不要求登记专项医生日期", async () => {
    const f = await setup();
    const review = (week: number, offset: number, next: "repeat" | "advance") => f.request(f.path + "/reviews", {
      startDate: addDays(start, offset), week, reviewJson: {
        trainings: 3, symptoms: false, habits: { 散步: 5, 冥想: 5 }, moves: [],
      }, reviewMd: DECLARATION, next,
    }, 201);
    await f.move(addDays(start, 6));
    await passTrainingWeek(f.s, f.cookie(), f.id, start);
    await review(1, 0, "advance");
    await f.move(addDays(start, 13));
    await review(2, 7, "repeat");
    await f.move(addDays(start, 20));
    await review(2, 14, "advance");
    await f.move(addDays(start, 21));
    const steady = await f.check();
    expect(steady.items).toContainEqual(expect.objectContaining({
      code: "STEADY_CHECK", target: "review", start: addDays(start, 14), level: "notice",
      affects: [], message: expect.stringMatching(/第 2 周.*2026-11-16.*稳态自查.*仍按稳态安排/),
    }));
    expect(steady.publish).toBe("checked");
    f.set(p => { delete p.conditions.高血压; });
    const conditions = await f.check();
    expect(conditions.publish).toBe("checked");
    expect(conditions.items.filter(i => i.target)).toMatchObject([{ code: "CARDIO_CONDITION", target: "conditions", level: "notice" }]);
    await f.move(addDays(start, 28));
    const reminder = (await f.check()).items.find(x => x.code === "HALF_REMINDER");
    expect(reminder?.message).toContain("按练习或复盘记录");
  });

  it("家长版没有可发布的训练日；缺监护人确认时不要求本人办理", async () => {
    const f = await setup("a06");
    f.db.prepare("DELETE FROM consents WHERE profile_id=?").run(f.id);
    const result = await f.check({ day: undefined });
    expect(result.items.filter(i => i.target === "consent").map(i => i.by)).toEqual(["监护人", "监护人"]);
    expect(result.items).toContainEqual(expect.objectContaining({ code: "PARENT_GUIDE", target: null, affects: ["publish"] }));
  });

  it("青少年告知按当面和监护人拆分，缺期间不跳评估", async () => {
    const f = await setup("a13");
    f.db.prepare("DELETE FROM consents WHERE profile_id=?").run(f.id);
    const result = await f.check();
    const roles = result.items.filter(i => i.target === "consent");
    expect(roles.map(i => [i.kind, i.by])).toEqual([
      ["健康信息", "监护人"], ["健康信息", "本人"], ["风险告知", "监护人"], ["风险告知", "本人"],
    ]);
    expect(roles[1]?.message).toContain("本人在场");
    expect(result.items.find(i => i.kind === "入门")?.target).toBeNull();
  });
});
