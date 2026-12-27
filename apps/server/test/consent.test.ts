// 有记录的确认、撤回和删除、最低客户端版本、服务商在哪、备份设置（安全与适配 S1b）。
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { ASSESS_FORMAT, currentSegment, DECLARATION, healthVersion, REVIEW_FORMAT, riskVersion, safetySection } from "@yangxia/course-core";
import type { AgentEvent, AgentRuntime } from "../src/agent/runtime/interface.ts";
import { autoBackupTick, pruneExpired } from "../src/backup/auto.ts";
import { recoverInterruptedRestore, removeRestoreLeftovers, removeStaleTempDirs } from "../src/backup/backup.ts";
import { loadProfileState } from "../src/db/bundle.ts";
import { sha256Hex } from "../src/crypto/tokens.ts";
import { createServerContext } from "../src/context.ts";
import { openDatabase } from "../src/db/database.ts";
import { openServerDatabase } from "../src/db/open.ts";
import { MIGRATIONS } from "../src/db/schema.ts";
import { backupSettings, consentChannel } from "../src/db/settings.ts";
import { appendLedger, applyWithdrawals, readLedger, withdrawalsPath } from "../src/domain/withdraw.ts";
import { completeA18HomeEntryFixture, createTestServer, extractSessionCookie, makeA06Profile, makeA13Profile, makeA18HomeProfile, makeA65Profile, TEST_SETUP_CODE, type TestServerHandle } from "./helpers.ts";

const open: TestServerHandle[] = [];
afterEach(() => {
  while (open.length) open.pop()!.cleanup();
});

const JSON_HEADERS = { "Content-Type": "application/json" };
const PW = "AdminPassword123";

async function setup(opts: Parameters<typeof createTestServer>[0] = {}) {
  const srv = await createTestServer({ now: new Date("2026-11-02T03:00:00.000Z"), ...opts });
  open.push(srv);
  const init = await srv.req("/api/setup/init", { method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ username: "admin", password: PW, setupCode: TEST_SETUP_CODE }) });
  const admin = { cookie: extractSessionCookie(init), csrf: true, origin: "http://localhost" };
  const call = (who: Record<string, unknown>, path: string, method = "GET", body?: unknown, extra: Record<string, unknown> = {}) =>
    srv.req(path, { ...who, method, ...(body === undefined ? {} : { headers: JSON_HEADERS, body: JSON.stringify(body) }), ...extra });
  const user = async (username: string, role = "member") => (await (await call(admin, "/api/admin/users", "POST", { username, password: PW, role })).json()).user.id as string;
  const login = async (username: string, kind: "web" | "mobile_account") => {
    const r = await srv.req("/api/auth/login", { method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ username, password: PW, kind }) });
    return kind === "web" ? { cookie: extractSessionCookie(r), csrf: true, origin: "http://localhost" } : { token: (await r.json()).token as string };
  };
  const pair = async (profileId: string, owner: Record<string, unknown> = admin) => {
    const code = (await (await call(owner, `/api/profiles/${profileId}/pairing-code`, "POST", {})).json()).code;
    return { token: (await (await srv.req("/api/auth/pair", { method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ code }) })).json()).token as string };
  };
  const manifest = srv.ctx.templates.current().manifest;
  // 看的是哪一版：照现在的版本补上（要测"看过以后变了"的自己写）
  const health = () => healthVersion(consentChannel(srv.ctx.getDb()));
  const risk = (product: string) => riskVersion(safetySection(srv.ctx.templates.current().readProduct(product) ?? "") ?? "");
  const seen = async (who: Record<string, unknown>, path: string, body: Record<string, any>) => {
    if (body.seenVersion) return body.seenVersion;
    const { status } = await (await call(who, path)).json();
    // 越权用例即使取不到告知也要验证写入被拒。
    return status?.notices.find((n: any) => n.kind === body.kind && n.scope === (body.scope ?? "训练")
      && n.audience === (body.by ?? "本人"))?.version ?? "无权读取";
  };
  const withSeen = (cs: any[], product: string) => cs.map((x) => ({ seenVersion: x.kind === "健康信息" ? health() : risk(product), ...x }));
  const create = async (who: Record<string, unknown>, raw: Record<string, any>, path = "/api/profiles") => {
    const product = raw.profile ? currentSegment(raw.profile)?.product ?? raw.profile.product : raw.input?.answers?.product;
    const body = raw.consents ? { ...raw, consents: withSeen(raw.consents, String(product)) } : raw;
    const r = await call(who, path, "POST", body, { rawConsent: true });
    return { status: r.status, body: await r.json() };
  };
  const rows = (profileId: string) => srv.ctx.getDb().prepare("SELECT kind, scope, version, by_whom, via, session_kind, withdrawn_at FROM consents WHERE profile_id = ? ORDER BY rowid").all(profileId) as Record<string, any>[];
  const confirm = async (who: Record<string, unknown>, id: string, body: Record<string, any>) => {
    const path = `/api/profiles/${id}/consents`;
    return call(who, path, "POST", { seenVersion: await seen(who, path, body), ...body });
  };
  const mconfirm = async (who: Record<string, unknown>, id: string, body: Record<string, any>) =>
    call(who, "/api/mobile/consents", "POST", { seenVersion: await seen(who, "/api/mobile/consents?includeMenu=1&profileId=" + id, body), ...body });
  const entry = (id: string) => completeA18HomeEntryFixture(srv, admin.cookie, id);
  const publish = (id: string) => call(admin, `/api/profiles/${id}/courses/publish`, "POST", { week: 1, day: "A" });
  return { srv, admin, call, user, login, pair, manifest, create, rows, confirm, mconfirm, entry, publish };
}
const code = async (r: Response) => ((await r.json()) as { code?: string }).code;

describe("建档：先有健康信息的确认，才收筛查", () => {
  it("没带确认的不建，一行都不留；带了才建，谁、在哪、版本由服务端记，不信客户端", async () => {
    const { srv, admin, create, rows, manifest } = await setup();
    const profile = makeA18HomeProfile(manifest, "小夏");
    const no = await create(admin, { profile });
    expect(no.status).toBe(409);
    expect(no.body.code).toBe("CONSENT_REQUIRED");
    expect(no.body.message).toMatch(/本人还没确认「健康信息」/);
    expect((srv.ctx.getDb().prepare("SELECT COUNT(*) AS n FROM profiles").get() as { n: number }).n).toBe(0);
    // 光有风险告知不够
    expect((await create(admin, { profile, consents: [{ kind: "风险告知", by: "本人" }] })).status).toBe(409);
    const ok = await create(admin, { profile, consents: [{ kind: "健康信息", by: "本人", version: "H9-假", via: "手机" }, { kind: "风险告知", by: "本人" }] });
    expect(ok.status).toBe(201);
    expect(rows(ok.body.id)).toMatchObject([
      { kind: "健康信息", version: "H3-无", by_whom: "本人", via: "网页", session_kind: "web" },
      { kind: "风险告知", by_whom: "本人", via: "网页" },
    ]);
    expect(rows(ok.body.id)[1].version).toMatch(/^R1-/);
  });
  it("代管成年人要本人在场；未成年人是监护人，13–17 岁本人那一份可以之后再补", async () => {
    const { admin, create, rows, manifest } = await setup();
    const elder = { profile: makeA65Profile(manifest, "奶奶"), isManaged: true };
    expect((await create(admin, { ...elder, consents: [{ kind: "健康信息", by: "本人" }] })).body.code).toBe("CONSENT_IN_PERSON");
    const e = await create(admin, { ...elder, consents: [{ kind: "健康信息", by: "本人", inPerson: true }] });
    expect(rows(e.body.id)).toMatchObject([{ by_whom: "本人", via: "网页·当面" }]);
    const teen = await create(admin, { profile: makeA13Profile(manifest, "青青"), isManaged: true, consents: [{ kind: "健康信息", by: "监护人" }] });
    expect(teen.status).toBe(201);
    expect(rows(teen.body.id)).toMatchObject([{ by_whom: "监护人", via: "网页" }]);
    expect((await create(admin, { profile: makeA06Profile(manifest, "童童"), isManaged: true, consents: [{ kind: "健康信息", by: "本人", inPerson: true }] })).body.code).toBe("CONSENT_NOT_NEEDED");
  });
  it("向导建档（from-intake）：一样拦；带了健康信息的确认才建，安全须知可以一起带", async () => {
    const { srv, admin, call, create, rows } = await setup();
    const base = { stage: "18–39 岁", venue: "home", product: "18-39岁-居家版" };
    const items = (await (await call(admin, "/api/intake/form", "POST", base)).json()).form.screening.items as string[];
    const input = { answers: { ...base, screening: Object.fromEntries(items.map((x) => [x, "否"])), conditions: { 高血压: false } }, code: "向导", startDate: "2026-11-02", timezone: "Asia/Shanghai", wake: "07:00", birth: "1996-05", body: "不记", choices: ["table-row"] };
    const no = await create(admin, { input }, "/api/profiles/from-intake");
    expect(no).toMatchObject({ status: 409, body: { code: "CONSENT_REQUIRED" } });
    expect((srv.ctx.getDb().prepare("SELECT (SELECT COUNT(*) FROM profiles) + (SELECT COUNT(*) FROM consents) AS n").get() as { n: number }).n).toBe(0);
    const ok = await create(admin, { input, consents: [{ kind: "健康信息", by: "本人" }, { kind: "风险告知", by: "本人" }] }, "/api/profiles/from-intake");
    expect(ok.status).toBe(201);
    expect(rows(ok.body.id).map((r) => `${r.kind}${r.by_whom}${r.via}`)).toEqual(["健康信息本人网页", "风险告知本人网页"]);
  });
  it("看过以后告知变了（换了服务商、模板改了）：不记，请重新看", async () => {
    const { srv, admin, call, create, confirm, rows, manifest } = await setup();
    expect((await create(admin, { profile: makeA18HomeProfile(manifest, "小夏"), consents: [{ kind: "健康信息", by: "本人", seenVersion: "H1-openai-境外" }] })).body.code).toBe("CONSENT_CHANGED");
    expect((srv.ctx.getDb().prepare("SELECT COUNT(*) AS n FROM profiles").get() as { n: number }).n).toBe(0);
    const p = (await create(admin, { profile: makeA18HomeProfile(manifest, "小夏"), consents: [{ kind: "健康信息", by: "本人" }] })).body.id;
    expect(await code(await confirm(admin, p, { kind: "风险告知", by: "本人", seenVersion: "R1-旧的" }))).toBe("CONSENT_CHANGED");
    expect((await call(admin, `/api/profiles/${p}/consents`, "POST", { kind: "风险告知", by: "本人" })).status).toBe(400);
    const st = (await (await call(admin, `/api/profiles/${p}/consents`)).json()).status;
    expect(st.notices.map((n: any) => `${n.kind}${n.scope}`)).toEqual(["健康信息训练", "风险告知训练", "风险告知菜单"]); // 齐的也给全文，能再看一遍
    const risk = st.items.find((i: any) => i.kind === "风险告知" && i.scope === "训练").version;
    expect((await confirm(admin, p, { kind: "风险告知", by: "本人", seenVersion: risk })).status).toBe(201);
    expect(rows(p)).toHaveLength(2);
  });
});

describe("谁能确认、记成谁（S1 细化方案 3.4）", () => {
  it("独立青少年可以用绑定手机单独看菜单；缺菜单不拦训练，菜单要双方各自确认", async () => {
    const { user, login, pair, create, rows, confirm, mconfirm, call, manifest } = await setup();
    await user("guardian");
    const owner = await login("guardian", "web");
    const p = (await create(owner, { profile: { ...makeA13Profile(manifest, "小青"), household: ["a13"] }, consents: [
      { kind: "健康信息", by: "监护人" }, { kind: "风险告知", by: "监护人" },
    ] })).body.id;
    const dev = await pair(p, owner);
    expect((await mconfirm(dev, p, { kind: "健康信息" })).status).toBe(201);
    expect((await mconfirm(dev, p, { kind: "风险告知" })).status).toBe(201);
    const assessed = await call(owner, `/api/profiles/${p}/assessments`, "POST", { record: { schema: ASSESS_FORMAT, kind: "入门", date: "2026-11-02", base: 0, tests: [] } });
    expect(assessed.ok, JSON.stringify(await assessed.clone().json())).toBe(true);
    const train = await (await call(dev, "/api/mobile/consents")).json();
    expect(train.blocked).toBe(false);
    expect(train.status.items.every((i: any) => i.scope === "训练")).toBe(true);
    const all = await (await call(dev, "/api/mobile/consents?includeMenu=1")).json();
    expect(all.blocked).toBe(false);
    const notice = all.status.notices.find((n: any) => n.scope === "菜单" && n.audience === "本人");
    expect(notice.text).toContain("全家餐饮");
    const menu = { kind: "风险告知", scope: "菜单", seenVersion: notice.version };
    expect((await mconfirm(dev, p, { ...menu, kind: "健康信息" })).status).toBe(400);
    expect(await code(await mconfirm(dev, p, { ...menu, seenVersion: "旧版" }))).toBe("CONSENT_CHANGED");
    expect((await mconfirm(await login("guardian", "mobile_account"), p, { ...menu, profileId: p })).status).toBe(403);
    expect((await mconfirm(dev, p, menu)).status).toBe(201);
    expect(rows(p).at(-1)).toMatchObject({ by_whom: "本人", scope: "菜单", via: "手机" });
    const save = () => call(owner, `/api/profiles/${p}/documents`, "POST", { docType: "menu", title: "第1周", contentMd: DECLARATION + "\n\n全家菜单" });
    expect(await code(await save())).toBe("CONSENT_REQUIRED");
    expect((await confirm(owner, p, { ...menu, by: "监护人" })).status).toBe(201);
    const saved = await save();
    expect(saved.ok, JSON.stringify(await saved.clone().json())).toBe(true);
    expect((await call(dev, "/api/mobile/withdraw", "POST", {})).ok).toBe(true);
    expect(await code(await mconfirm(dev, p, menu))).toBe("CONSENT_WITHDRAWN");
  });
  it("独立成年人：本人网页、本人手机；别的成员、管理员碰不到", async () => {
    const { admin, user, login, create, rows, confirm, manifest } = await setup();
    await user("alice");
    await user("bob");
    const alice = await login("alice", "web");
    const p = await create(alice, { profile: makeA18HomeProfile(manifest, "爱丽"), consents: [{ kind: "健康信息", by: "本人" }] });
    expect((await confirm(await login("alice", "mobile_account"), p.body.id, { kind: "风险告知", by: "本人" })).status).toBe(201);
    expect(rows(p.body.id).map((r) => r.via)).toEqual(["网页", "手机"]);
    expect((await confirm(admin, p.body.id, { kind: "风险告知", by: "本人", inPerson: true })).status).toBe(403);
    expect((await confirm(await login("bob", "web"), p.body.id, { kind: "风险告知", by: "本人" })).status).toBe(403);
    expect(await code(await confirm(alice, p.body.id, { kind: "风险告知", by: "监护人" }))).toBe("CONSENT_NOT_NEEDED");
  });
  it("代管成年人：本人的成员账号、绑定的手机是本人；管理员要在网页上、本人在场；管理员自己的手机不行", async () => {
    const { admin, user, login, pair, create, rows, confirm, mconfirm, manifest } = await setup();
    const m = await user("grandma");
    const p = (await create(admin, { profile: makeA65Profile(manifest, "奶奶"), isManaged: true, memberVerified: true, memberUserId: m, consents: [{ kind: "健康信息", by: "本人", inPerson: true }] })).body.id;
    const adminPhone = await login("admin", "mobile_account");
    expect(await code(await confirm(adminPhone, p, { kind: "风险告知", by: "本人", inPerson: true }))).toBe("CONSENT_ON_WEB");
    expect(await code(await mconfirm(adminPhone, p, { profileId: p, kind: "风险告知" }))).toBe("CONSENT_ON_WEB");
    expect(await code(await confirm(admin, p, { kind: "风险告知", by: "本人" }))).toBe("CONSENT_IN_PERSON");
    const dev = await pair(p);
    expect((await mconfirm(dev, p, { kind: "风险告知" })).status).toBe(201);
    expect((await mconfirm(await login("grandma", "mobile_account"), p, { profileId: p, kind: "健康信息" })).status).toBe(201);
    expect(rows(p).map((r) => `${r.kind}${r.by_whom}${r.via}${r.session_kind}`)).toEqual(["健康信息本人网页·当面web", "风险告知本人手机mobile_bound", "健康信息本人手机mobile_account"]);
    // 绑的设备只能确认自己绑的那份；网页那条确认接口它进不去
    const other = (await create(admin, { profile: makeA65Profile(manifest, "爷爷"), isManaged: true, consents: [{ kind: "健康信息", by: "本人", inPerson: true }] })).body.id;
    expect((await mconfirm(dev, p, { profileId: other, kind: "风险告知" })).status).toBe(403);
    expect((await confirm(dev, p, { kind: "风险告知", by: "本人" })).status).toBe(403);
  });
  it("13–17 岁：监护人只在网页；本人用成员账号、绑定的手机，或者本人在场当面；青少年账号顶不了监护人", async () => {
    const { admin, user, login, pair, create, rows, confirm, mconfirm, call, manifest } = await setup();
    const m = await user("xiaoming");
    const p = (await create(admin, { profile: makeA13Profile(manifest, "小明"), isManaged: true, memberVerified: true, memberUserId: m, consents: [{ kind: "健康信息", by: "监护人" }, { kind: "风险告知", by: "监护人" }] })).body.id;
    const teen = await login("xiaoming", "mobile_account");
    expect(await code(await confirm(teen, p, { kind: "风险告知", by: "监护人" }))).toBe("CONSENT_NOT_GUARDIAN");
    expect(await code(await confirm(await login("admin", "mobile_account"), p, { kind: "风险告知", by: "监护人" }))).toBe("CONSENT_ON_WEB");
    expect((await mconfirm(teen, p, { profileId: p, kind: "健康信息" })).status).toBe(201);
    const dev = await pair(p);
    const bound = await (await call(dev, "/api/mobile/consents")).json();
    expect(bound.blocked).toBe(true);
    expect(bound.status.items.filter((i: any) => i.status === "缺").map((i: any) => `${i.by}${i.kind}${i.canConfirm}`)).toEqual(["本人风险告知true"]);
    expect((await confirm(admin, p, { kind: "风险告知", by: "本人", inPerson: true })).status).toBe(201);
    expect(rows(p).at(-1)).toMatchObject({ by_whom: "本人", via: "网页·当面" });
    expect((await (await call(dev, "/api/mobile/consents")).json()).blocked).toBe(false);
  });
  it("不能把 owner、操作的人自己关联成本人（建档、改档案都拦）；另一位管理员关联的可以，那就是本人", async () => {
    const { srv, admin, user, login, call, create, confirm, rows, manifest } = await setup();
    const adminId = (srv.ctx.getDb().prepare("SELECT id FROM users WHERE username = 'admin'").get() as { id: string }).id;
    const wife = await user("wife", "admin");
    const base = { profile: makeA65Profile(manifest, "奶奶"), isManaged: true, consents: [{ kind: "健康信息", by: "本人", inPerson: true }] };
    expect((await create(admin, { ...base, memberUserId: adminId })).body.code).toBe("MEMBER_IS_MANAGER");
    const p = (await create(admin, base)).body.id;
    const link = (who: Record<string, unknown>, id: string | null) => call(who, `/api/profiles/${p}/member`, "POST", {
      username: id === wife ? "wife" : id ? "admin" : null, code: "奶奶",
      expectedVersion: srv.ctx.getDb().prepare("SELECT version FROM profiles WHERE id=?").get(p)?.version,
      samePerson: true, synced: true, understood: true,
    });
    expect(await code(await link(admin, adminId))).toBe("MEMBER_IS_MANAGER");
    const wifeWeb = await login("wife", "web");
    expect(await code(await link(wifeWeb, wife))).toBe("MEMBER_IS_MANAGER"); // 自己关联自己
    expect(await code(await link(wifeWeb, adminId))).toBe("MEMBER_IS_MANAGER"); // 关联 owner
    expect(await code(await confirm(wifeWeb, p, { kind: "风险告知", by: "本人" }))).toBe("CONSENT_IN_PERSON");
    expect((await link(admin, wife)).status).toBe(200);
    expect((await call(wifeWeb, "/api/auth/me")).status).toBe(401);
    const fresh = await login("wife", "web");
    expect((await confirm(fresh, p, { kind: "风险告知", by: "本人" })).status).toBe(201);
    expect(rows(p).at(-1)).toMatchObject({ by_whom: "本人", via: "网页" });
    expect((await link(admin, null)).status).toBe(200);
    // 库里以前就这样的：也不算本人
    srv.ctx.getDb().prepare("UPDATE profiles SET member_user_id = ? WHERE id = ?").run(adminId, p);
    expect(await code(await confirm(admin, p, { kind: "风险告知", by: "本人" }))).toBe("CONSENT_IN_PERSON");
  });
  it("6–12 岁：监护人在网页上；独立 13–17 岁：孩子的扫码手机是本人", async () => {
    const { srv, user, login, call, create, confirm, rows, mconfirm, manifest } = await setup();
    await user("parent");
    const parent = await login("parent", "web");
    const kid = (await create(parent, { profile: makeA06Profile(manifest, "童童"), consents: [{ kind: "健康信息", by: "监护人" }] })).body.id;
    expect((await confirm(parent, kid, { kind: "风险告知", by: "监护人" })).status).toBe(201);
    expect(await code(await confirm(await login("parent", "mobile_account"), kid, { kind: "风险告知", by: "监护人" }))).toBe("CONSENT_ON_WEB");
    const p = (await create(parent, { profile: makeA13Profile(manifest, "豆豆"), consents: [{ kind: "健康信息", by: "监护人" }] })).body.id;
    const pc = (await (await call(parent, `/api/profiles/${p}/pairing-code`, "POST", {})).json()).code;
    const dev = { token: (await (await srv.req("/api/auth/pair", { method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ code: pc }) })).json()).token as string };
    expect((await mconfirm(dev, p, { kind: "健康信息" })).status).toBe(201);
    expect(rows(p).at(-1)).toMatchObject({ by_whom: "本人", via: "手机", session_kind: "mobile_bound" });
    const a = srv.ctx.getDb().prepare("SELECT action, rule_or_reason FROM audit_logs WHERE profile_id = ? AND action = 'consent.confirm' ORDER BY rowid").all(kid) as any[];
    expect(a.map((x) => x.rule_or_reason)).toEqual(["consent_guardian", "consent_guardian"]);
  });
  it("家长给孩子建的独立档案：家长只算监护人，顶不了孩子本人", async () => {
    const { user, login, create, confirm, manifest } = await setup();
    await user("parent");
    const parent = await login("parent", "web");
    const p = await create(parent, { profile: makeA13Profile(manifest, "豆豆"), consents: [{ kind: "健康信息", by: "监护人" }] });
    expect(p.status).toBe(201);
    expect(await code(await confirm(parent, p.body.id, { kind: "健康信息", by: "本人", inPerson: true }))).toBe("CONSENT_NOT_SELF");
  });
  it("写确认不升档案版本、不清迟到不适的冲突标记；审计记版本、谁、哪种会话", async () => {
    const { srv, admin, create, confirm, manifest } = await setup();
    const p = (await create(admin, { profile: makeA18HomeProfile(manifest, "小夏"), consents: [{ kind: "健康信息", by: "本人" }] })).body.id;
    const db = srv.ctx.getDb();
    db.prepare("UPDATE profiles SET has_conflict = 1, conflict_json = '{}' WHERE id = ?").run(p);
    expect((await confirm(admin, p, { kind: "风险告知", by: "本人" })).status).toBe(201);
    expect(db.prepare("SELECT version, has_conflict FROM profiles WHERE id = ?").get(p)).toMatchObject({ version: 1, has_conflict: 1 });
    const a = db.prepare("SELECT fields_json FROM audit_logs WHERE profile_id = ? AND action = 'consent.confirm' ORDER BY rowid DESC").get(p) as { fields_json: string };
    expect(JSON.parse(a.fields_json)).toEqual(["风险告知", "训练", expect.stringMatching(/^R1-/), "本人", "web"]);
  });
  it("改档案、复盘顺带改的字段都写不进确认（导入见 migrate-backup.test.ts）；复盘也不因为缺确认拦", async () => {
    const s = await setup();
    const { srv, admin, call, create, rows, manifest } = s;
    const profile = makeA18HomeProfile(manifest, "小夏");
    const p = (await create(admin, { profile, consents: [{ kind: "健康信息", by: "本人" }] })).body.id;
    const fake = [{ kind: "风险告知", by: "本人", version: "R1-x", via: "手机", date: "2026-11-02" }];
    expect((await call(admin, `/api/profiles/${p}`, "PATCH", { patch: { consents: fake } })).status).toBe(200);
    const rp = await call(admin, `/api/profiles/${p}`, "PATCH", { replaceProfile: { ...(await (await call(admin, `/api/profiles/${p}`)).json()).profile, consents: fake } });
    expect(rp.status, JSON.stringify(await rp.clone().json())).toBe(200);
    // 旧版允许缺风险告知的档案记入门。直接装入合成历史，当前入口仍须拒绝新评估。
    expect(await code(await call(admin, `/api/profiles/${p}/entry-preparation`))).toBe("CONSENT_REQUIRED");
    const history = { schema: ASSESS_FORMAT, kind: "入门", date: "2026-11-02", base: 0,
      tests: [{ id: "pushup-test", level: 2, value: 8 }], conclusion: {} };
    srv.ctx.getDb().prepare(`INSERT INTO assessments
      (id,profile_id,kind,assess_date,logical_path,assessment_json,created_at)
      VALUES (?,?, '入门',?,'评估/2026-11-02-入门.json',?,?)`)
      .run("legacy-entry", p, history.date, JSON.stringify(history), srv.getNow().toISOString());
    s.srv.setNow(new Date("2026-11-09T03:00:00.000Z"));
    const again = { cookie: extractSessionCookie(await s.srv.req("/api/auth/login", { method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ username: "admin", password: PW, kind: "web" }) })), csrf: true, origin: "http://localhost" };
    const rev = await call(again, `/api/profiles/${p}/reviews`, "POST", {
      startDate: "2026-11-02", week: 1, profilePatch: { consents: fake },
      reviewJson: { schema: REVIEW_FORMAT, start: "2026-11-02", week: 1, trainings: 2, symptoms: false, habits: { 散步: 5, 冥想: 5 }, moves: [] },
      reviewMd: "> 本计划由养夏计划模板生成，未经专业审核，不是医学建议，不能替代医生的判断。\n\n第 1 周",
    });
    expect(rev.status, JSON.stringify(await rev.clone().json())).toBe(201); // 缺风险告知：周复盘照收
    expect(rows(p).map((r) => r.kind)).toEqual(["健康信息"]);
    expect((srv.ctx.getDb().prepare("SELECT COUNT(*) AS n FROM consents").get() as { n: number }).n).toBe(1);
  });
});

describe("拦在哪", () => {
  it("缺风险告知：发课、计划单、段末和周期末评估、开下一段、菜单都拦；触发评估、月度总结、交记录不拦；确认了就放开", async () => {
    const { admin, call, create, confirm, entry, manifest } = await setup();
    const p = (await create(admin, { profile: makeA18HomeProfile(manifest, "小夏"), consents: [{ kind: "健康信息", by: "本人" }] })).body.id;
    const publish = () => call(admin, `/api/profiles/${p}/courses/publish`, "POST", { week: 1, day: "A" });
    for (const r of [
      publish(),
      call(admin, `/api/profiles/${p}/plan-sheet`, "POST", {}),
      call(admin, `/api/profiles/${p}/assessments`, "POST", { record: { kind: "段末", date: "2026-11-02" } }),
      call(admin, `/api/profiles/${p}/assessments`, "POST", { record: { kind: "周期末", date: "2026-11-02" } }),
      call(admin, `/api/profiles/${p}/next-segment`, "POST", { optionId: "repeat-standard", start: "2026-12-01" }),
      call(admin, `/api/profiles/${p}/documents`, "POST", { docType: "menu", title: "第1周", contentMd: "x" }),
    ]) {
      const res = await r;
      expect(res.status).toBe(409);
      const b = await res.json();
      expect(b.code).toBe("CONSENT_REQUIRED");
      expect(b.details.gaps.length).toBeGreaterThan(0);
    }
    for (const r of [
      call(admin, `/api/profiles/${p}/assessments`, "POST", { record: { kind: "触发", date: "2026-11-02" } }),
      call(admin, `/api/profiles/${p}/documents`, "POST", { docType: "monthly_summary", title: "x", contentMd: "x" }),
      call(admin, "/api/mobile/sessions", "POST", { profileId: p, session: {} }),
    ]) expect(await code(await r)).not.toBe("CONSENT_REQUIRED");
    const today = await (await call(admin, `/api/mobile/today?profileId=${p}`)).json();
    expect(today.activeCourses).toEqual([]);
    expect(today.consentRequired.notices.map((n: any) => `${n.kind}${n.audience}`)).toEqual(["风险告知本人"]);
    expect(today.consentRequired.notices[0].text).toMatch(/安全须知/);
    expect((await confirm(admin, p, { kind: "风险告知", by: "本人" })).status).toBe(201);
    await entry(p);
    const pub = await publish();
    expect(pub.status).toBe(201);
    // 菜单另要全家餐饮模板的那一份
    expect(await code(await call(admin, `/api/profiles/${p}/documents`, "POST", { docType: "menu", title: "第1周", contentMd: "x" }))).toBe("CONSENT_REQUIRED");
    expect((await confirm(admin, p, { kind: "风险告知", by: "本人", scope: "菜单" })).status).toBe(201);
    expect(await code(await call(admin, `/api/profiles/${p}/documents`, "POST", { docType: "menu", title: "第1周", contentMd: "x" }))).not.toBe("CONSENT_REQUIRED");
    const t2 = await (await call(admin, `/api/mobile/today?profileId=${p}`)).json();
    expect(t2.consentRequired).toBeNull();
    expect(t2.activeCourses).toHaveLength(1);
  });
  it.each(["网页", "手机", "单课"])("%s 第一个跨过筛查期限时作废旧课，使用档案时区，重复读取不再升版本", async (first) => {
    const { srv, admin, call, create, entry, publish, manifest } = await setup();
    const profile = makeA18HomeProfile(manifest, "期限");
    profile.screening.date = "2025-11-03";
    const p = (await create(admin, { profile, consents: [{ kind: "健康信息", by: "本人" }, { kind: "风险告知", by: "本人" }] })).body.id;
    await entry(p);
    const cid = (await (await publish(p)).json()).id;
    const schedule = async () => (await call(admin, `/api/profiles/${p}/schedule`)).json();
    const today = async () => (await call(admin, `/api/mobile/today?profileId=${p}`)).json();
    const single = () => call(admin, `/api/mobile/courses/${cid}`);
    srv.setNow(new Date("2026-11-03T15:59:59Z"));
    const before = await schedule();
    expect(before.activeCourses.length).toBeGreaterThan(0);
    srv.setNow(new Date("2026-11-03T16:00:00Z"));
    if (first === "网页") expect((await schedule()).activeCourses).toEqual([]);
    else if (first === "手机") expect((await today()).activeCourses).toEqual([]);
    else expect(await code(await single())).toBe("COURSE_INVALIDATED");
    const after = await schedule();
    expect(after.version).toBe(before.version + 1);
    expect(after.dayPreview).toEqual({});
    expect(after.invalidatedCourses.some((x: any) => x.invalidatedReason.includes("满一年"))).toBe(true);
    expect((await today()).activeCourses).toEqual([]);
    expect(await code(await single())).toBe("COURSE_INVALIDATED");
    expect((await schedule()).version).toBe(after.version);
  });
  it("缺普通周复盘和短中断提醒不作废，超过长中断期限才作废", async () => {
    const { srv, admin, login, call, create, entry, publish, manifest } = await setup();
    const p = (await create(admin, { profile: makeA18HomeProfile(manifest, "中断"), consents: [{ kind: "健康信息", by: "本人" }, { kind: "风险告知", by: "本人" }] })).body.id;
    await entry(p);
    await publish(p);
    const today = async () => (await call(await login("admin", "web"), `/api/mobile/today?profileId=${p}`)).json();
    srv.setNow(new Date("2026-11-11T03:00:00Z"));
    expect((await today()).activeCourses.length).toBeGreaterThan(0);
    srv.setNow(new Date("2026-12-15T03:00:00Z"));
    const after = await today();
    expect(after.activeCourses).toEqual([]);
    expect(after.invalidatedCourses.some((x: any) => x.invalidatedReason.includes("中断"))).toBe(true);
  });
  it("《安全须知》变了：已发的课也取不了，单节课接口 409；重新确认就好", async () => {
    const { srv, admin, call, create, confirm, entry, manifest } = await setup();
    const p = (await create(admin, { profile: makeA18HomeProfile(manifest, "小夏"), consents: [{ kind: "健康信息", by: "本人" }, { kind: "风险告知", by: "本人" }] })).body.id;
    await entry(p);
    const cid = (await (await call(admin, `/api/profiles/${p}/courses/publish`, "POST", { week: 1, day: "A" })).json()).id;
    expect((await call(admin, `/api/mobile/courses/${cid}`)).status).toBe(200);
    expect((await call(admin, `/api/profiles/${p}/plan-sheet`, "POST", {})).ok).toBe(true);
    const plans = async () => (await (await call(admin, `/api/profiles/${p}/documents`)).json()).documents;
    expect(await plans()).toMatchObject([{ currentPlan: true }]);
    srv.ctx.getDb().prepare("UPDATE consents SET version = 'R1-old' WHERE kind = '风险告知'").run();
    expect(await plans()).toMatchObject([{ currentPlan: false }]);
    expect((await (await call(admin, `/api/mobile/today?profileId=${p}`)).json()).consentRequired.items.find((i: any) => i.kind === "风险告知").status).toBe("过期");
    expect(await code(await call(admin, `/api/mobile/courses/${cid}`))).toBe("CONSENT_REQUIRED");
    await confirm(admin, p, { kind: "风险告知", by: "本人" });
    expect((await call(admin, `/api/mobile/courses/${cid}`)).status).toBe(200);
    expect(await plans()).toMatchObject([{ currentPlan: true }]);
    srv.ctx.getDb().prepare("UPDATE courses SET status='invalidated' WHERE id=?").run(cid);
    for (const suffix of ["", "?withTimeline=1"]) {
      expect(await code(await call(admin, `/api/mobile/courses/${cid}${suffix}`))).toBe("COURSE_INVALIDATED");
    }
  });
  it("缺了（过期了）确认：排课接口在本人的手机上也不给课，管的人在网页上照看；作废课、触发评估照常", async () => {
    const { srv, admin, user, login, call, create, entry, publish, manifest } = await setup();
    const m = await user("laoli");
    const p = (await create(admin, { profile: makeA18HomeProfile(manifest, "老李"), isManaged: true, memberVerified: true, memberUserId: m, consents: [{ kind: "健康信息", by: "本人", inPerson: true }, { kind: "风险告知", by: "本人", inPerson: true }] })).body.id;
    await entry(p);
    const cid = (await (await publish(p)).json()).id;
    const phone = await login("laoli", "mobile_account");
    const count = async (who: Record<string, unknown>) => (await (await call(who, `/api/profiles/${p}/schedule`)).json()).activeCourses.length;
    expect(await count(phone)).toBe(1);
    srv.ctx.getDb().prepare("UPDATE consents SET version = 'R1-old' WHERE kind = '风险告知'").run();
    expect(await count(phone)).toBe(0);
    expect(await count(admin)).toBe(1);
    const form = (await (await call(admin, `/api/profiles/${p}/assessments/form?kind=${encodeURIComponent("触发")}`)).json()).form;
    expect(form).toBeTruthy();
    expect((await call(admin, `/api/profiles/${p}/courses/${cid}/invalidate`, "POST", { reason: "今天不练" })).status).toBe(200);
  });
  it("档案列表告诉管理的人缺几条；告知全文接口不用档案", async () => {
    const { admin, call, create, manifest } = await setup();
    await create(admin, { profile: makeA18HomeProfile(manifest, "小夏"), consents: [{ kind: "健康信息", by: "本人" }] });
    expect((await (await call(admin, "/api/profiles")).json()).profiles[0]).toMatchObject({ consentMissing: 1, withdrawRequestedAt: null });
    const n = await (await call(admin, `/api/consents/notice?kind=${encodeURIComponent("健康信息")}&audience=${encodeURIComponent("监护人")}&age=a13`)).json();
    expect(n.notice).toMatchObject({ version: "H3-无", audience: "监护人" });
    expect(n.notice.text).toMatch(/不发给任何人/);
    expect((await call(admin, `/api/consents/notice?kind=${encodeURIComponent("风险告知")}&audience=${encodeURIComponent("本人")}&age=a18&product=${encodeURIComponent("没有这份")}`)).status).toBe(422);
  });
});

describe("大模型服务商：换了只停助手、不停课；在哪要说清楚", () => {
  const runtime = (): AgentRuntime => ({
    async *streamTurn(): AsyncIterable<AgentEvent> {
      yield { type: "done", finishReason: "stop", text: "好" };
    },
  }) as unknown as AgentRuntime;
  const patch = (s: Awaited<ReturnType<typeof setup>>, items: { key: string; value: string | null }[]) => s.call(s.admin, "/api/admin/settings", "PATCH", { items });
  it("换服务商：课照发、助手停；重新确认健康信息才恢复；取消服务商、恢复备份没了 Key 都不算过期", async () => {
    const s = await setup({ agentRuntimeFactory: runtime });
    const { srv, admin, call, create, confirm, manifest } = s;
    const p = (await create(admin, { profile: makeA18HomeProfile(manifest, "小夏"), consents: [{ kind: "健康信息", by: "本人" }, { kind: "风险告知", by: "本人" }] })).body.id;
    await s.entry(p);
    const thread = (await (await call(admin, "/api/agent/threads", "POST", { profileId: p })).json()).thread.id;
    const say = () => call(admin, `/api/agent/threads/${thread}/messages`, "POST", { text: "在吗" });
    expect((await say()).status).toBe(200);
    expect((await patch(s, [{ key: "agent.provider", value: "openai" }])).status).toBe(200);
    expect(await code(await say())).toBe("CONSENT_REQUIRED");
    expect((srv.ctx.getDb().prepare("SELECT COUNT(*) AS n FROM agent_messages WHERE role = 'user'").get() as { n: number }).n).toBe(1);
    const today = await (await call(admin, `/api/mobile/today?profileId=${p}`)).json();
    expect(today.consentRequired).toBeNull();
    expect(today.consentSuggested.items.find((i: any) => i.kind === "健康信息").status).toBe("过期");
    expect((await call(admin, `/api/profiles/${p}/courses/publish`, "POST", { week: 1, day: "A" })).status).toBe(201);
    expect((await (await confirm(admin, p, { kind: "健康信息", by: "本人" })).json()).version).toBe("H3-openai-境外");
    expect((await say()).status).toBe(200);
    // 取消服务商（恢复备份也会没有 Key）：确认过的都算
    await patch(s, [{ key: "agent.provider", value: null }]);
    expect((await say()).status).toBe(200);
  });
  it("OpenAI 兼容、自己填了地址的：管理员没选在哪，助手不能用；换地址自动清掉、要重选；乱写的值拒收", async () => {
    const s = await setup({ agentRuntimeFactory: runtime });
    const { srv, admin, call, create, manifest } = s;
    const p = (await create(admin, { profile: makeA18HomeProfile(manifest, "小夏"), consents: [{ kind: "健康信息", by: "本人" }] })).body.id;
    const thread = (await (await call(admin, "/api/agent/threads", "POST", { profileId: p })).json()).thread.id;
    const say = () => call(admin, `/api/agent/threads/${thread}/messages`, "POST", { text: "在吗" });
    const db = srv.ctx.getDb();
    await patch(s, [{ key: "agent.provider", value: "openai-compatible" }, { key: "agent.baseUrl", value: "http://10.0.0.5:8000/v1" }]);
    expect(consentChannel(db)).toEqual({ channel: "服务端", provider: "openai-compatible", region: null, label: "自定义服务 10.0.0.5:8000" });
    expect(await code(await say())).toBe("PROVIDER_REGION_REQUIRED");
    await patch(s, [{ key: "agent.providerRegion", value: "本机" }]);
    expect(consentChannel(db).region).toBe("本机");
    expect(await code(await say())).toBe("CONSENT_REQUIRED");
    const r = await (await patch(s, [{ key: "agent.baseUrl", value: "https://api.example.com/v1" }])).json();
    expect(r.updatedKeys).toContain("agent.providerRegion");
    expect(consentChannel(db).region).toBeNull();
    // 同一次里重新选了的不清；没变的不清
    await patch(s, [{ key: "agent.baseUrl", value: "https://b.example.com/v1" }, { key: "agent.providerRegion", value: "境外" }]);
    await patch(s, [{ key: "agent.baseUrl", value: "https://b.example.com/v1" }, { key: "agent.model", value: "m" }]);
    expect(consentChannel(db).region).toBe("境外");
    // 官方服务商按预设；自己填了地址的看不出来
    await patch(s, [{ key: "agent.provider", value: "deepseek" }, { key: "agent.baseUrl", value: null }]);
    expect(consentChannel(db).region).toBe("境内");
    await patch(s, [{ key: "agent.baseUrl", value: "https://proxy.example.com" }]);
    expect(consentChannel(db).region).toBeNull();
    // 官方服务商填了地址，实际发给那个地址：告知写地址，和官方不是同一版
    await patch(s, [{ key: "agent.providerRegion", value: "境内" }]);
    expect(consentChannel(db)).toMatchObject({ provider: "deepseek", region: "境内", label: "自定义服务 proxy.example.com" });
    expect(healthVersion(consentChannel(db))).toMatch(/^H3-deepseek\.[0-9a-z]+-境内$/);
    expect((await s.confirm(admin, p, { kind: "健康信息", by: "本人" })).status).toBe(201);
    const au = db.prepare("SELECT fields_json AS f FROM audit_logs WHERE profile_id = ? AND action = 'consent.confirm' ORDER BY rowid DESC").get(p) as { f: string };
    expect(JSON.parse(au.f)).toContain(healthVersion(consentChannel(db))); // 审计里记得下这一版
    // 换一家地址，同一次重选了一样的地区：也是换了
    await patch(s, [{ key: "agent.provider", value: "openai-compatible" }, { key: "agent.baseUrl", value: "https://a.example.com/v1" }, { key: "agent.providerRegion", value: "境内" }]);
    const before = healthVersion(consentChannel(db));
    await patch(s, [{ key: "agent.baseUrl", value: "https://b.example.com/v1" }, { key: "agent.providerRegion", value: "境内" }]);
    expect(healthVersion(consentChannel(db))).not.toBe(before);
    for (const items of [[{ key: "agent.providerRegion", value: "国内" }], [{ key: "agent.provider", value: "x" }], [{ key: "backup.keepCount", value: "0" }], [{ key: "backup.autoEnabled", value: "yes" }], [{ key: "backup.lastAutoAt", value: "2026" }]]) {
      expect((await patch(s, items)).status, JSON.stringify(items)).toBe(400);
    }
  });
  it("填过 Key、没写服务商的，按实际用的默认 DeepSeek 算", async () => {
    const s = await setup();
    await s.call(s.admin, "/api/admin/settings", "PATCH", { items: [{ key: "agent.apiKey", value: "k", isSecret: true }] });
    expect(consentChannel(s.srv.ctx.getDb())).toMatchObject({ provider: "deepseek", region: "境内" });
  });
});

describe("本人在手机上撤回：立即停课、停助手，等网页上删", () => {
  it("撤回前打开的网页和手机确认不能恢复或补记，恢复后仍拒绝旧版。再次撤回即使同一毫秒也要重读", async () => {
    const { admin, call, create, manifest, pair, confirm, mconfirm, rows, srv } = await setup();
    const p = (await create(admin, { profile: makeA18HomeProfile(manifest, "小夏"), consents: [{ kind: "健康信息", by: "本人" }] })).body.id;
    const dev = await pair(p);
    const notices = async () => {
      const { status } = await (await call(dev, "/api/mobile/consents?includeMenu=1")).json();
      return status.notices.map((n: any) => {
        // 安卓按条目与全文的版本相同来组装阅读步骤。
        expect(status.items).toContainEqual(expect.objectContaining({ kind: n.kind, scope: n.scope, version: n.version }));
        return { kind: n.kind, scope: n.scope, seenVersion: n.version };
      });
    };
    const old = await notices();
    expect(old).toHaveLength(3);
    const withdraw = async () => {
      const requestId = "00000000-0000-4000-8000-00000000a001";
      const res = await call(dev, "/api/mobile/withdraw", "POST", { requestId });
      expect(res.status).toBe(200);
      const receipt = await res.json();
      const actual = await (await call(dev, "/api/mobile/consents")).json();
      expect(receipt).toMatchObject({ ok: true, requestId, profileId: p, invalidatedCourses: expect.any(Number),
        withdrawRequestedAt: actual.status.withdrawRequestedAt });
      expect(Date.parse(receipt.withdrawRequestedAt)).toBeGreaterThan(0);
    };
    const originals = rows(p);
    const ledger = withdrawalsPath(srv.tempDir);
    const beforeLedger = readLedger(ledger);
    expect(await code(await call(dev, "/api/mobile/withdraw", "POST", {}, { body: '{"requestId":' }))).toBe("INVALID_JSON");
    expect((await call(dev, "/api/mobile/withdraw", "POST", {requestId: "bad"})).ok).toBe(false);
    expect(rows(p)).toEqual(originals);
    expect(readLedger(ledger)).toEqual(beforeLedger);
    expect((await (await call(dev, "/api/mobile/consents")).json()).status.withdrawRequestedAt).toBeNull();
    await withdraw();
    expect(await code(await confirm(admin, p, { ...old[0], by: "本人" }))).toBe("CONSENT_CHANGED");
    expect(await code(await mconfirm(dev, p, old[0]))).toBe("CONSENT_CHANGED");
    expect(await code(await mconfirm(dev, p, old[1]))).toBe("CONSENT_CHANGED");
    expect(rows(p).every(r => r.withdrawn_at)).toBe(true);
    const fresh = await notices();
    const {preview} = await (await call(admin, `/api/profiles/${p}/withdraw/preview`)).json();
    const resumed = await (await mconfirm(dev, p, fresh[0])).json();
    const staleDeletion = await call(admin, `/api/profiles/${p}/withdraw`, "POST", {code:"小夏",scopeHash:preview.scopeHash});
    expect(await code(staleDeletion)).toBe("WITHDRAW_PREVIEW_CHANGED");
    expect(resumed.status.withdrawRequestedAt).toBeNull();
    for (const stale of old) expect(await code(await confirm(admin, p, { ...stale, by: "本人" }))).toBe("CONSENT_CHANGED");
    for (const wanted of fresh.slice(1)) expect((await mconfirm(dev, p, wanted)).status).toBe(201);
    expect(rows(p).filter(r => !r.withdrawn_at).map(r => r.version)).toEqual(old.map((n: any) => n.seenVersion));
    await withdraw();
    expect(await code(await mconfirm(dev, p, fresh[0]))).toBe("CONSENT_CHANGED");
    expect((await (await call(dev, "/api/mobile/consents")).json()).status.withdrawRequestedAt).toBeTruthy();
  });
  it("换版也要按撤回后的告知确认，恢复后旧页面和换新版号的旧告知都不能提交", async () => {
    const { admin, call, create, manifest, pair, mconfirm } = await setup();
    const id = (await create(admin, { profile: makeA18HomeProfile(manifest, "小夏"), consents: [{ kind: "健康信息", by: "本人" }] })).body.id;
    const dev = await pair(id), product = "18-39岁-纯徒手版";
    const path = "/api/profiles/" + id + "/change-plan";
    const read = async () => (await (await call(admin, path + "?product=" + product)).json());
    const old = await read();
    expect(old.need.kind).toBe("风险告知");
    expect((await call(dev, "/api/mobile/withdraw", "POST", {})).status).toBe(200);
    expect((await mconfirm(dev, id, { kind: "健康信息" })).status).toBe(201);
    const fresh = await read();
    const submit = (expectedVersion: number, seenVersion: string) =>
      call(dev, "/api/mobile/change-notice", "POST", { profileId: id, product, expectedVersion, kind: "风险告知", seenVersion });
    expect(await code(await submit(old.version, old.need.notice.version))).toBe("VERSION_CONFLICT");
    expect(await code(await submit(fresh.version, old.need.notice.version))).toBe("CONSENT_CHANGED");
    expect((await submit(fresh.version, fresh.need.notice.version)).status).toBe(200);
  });
  it("课作废、取不到课、不收记录、助手停；管理员不能替人撤回；本人重新确认就恢复", async () => {
    const { srv, admin, call, pair, login, create, confirm, mconfirm, entry, rows, manifest } = await setup({ agentRuntimeFactory: () => ({ async *streamTurn() { yield { type: "done", finishReason: "stop", text: "" }; } }) as unknown as AgentRuntime });
    const p = (await create(admin, { profile: makeA18HomeProfile(manifest, "老李"), isManaged: true, consents: [{ kind: "健康信息", by: "本人", inPerson: true }, { kind: "风险告知", by: "本人", inPerson: true }] })).body.id;
    await entry(p);
    expect((await call(admin, `/api/profiles/${p}/courses/publish`, "POST", { week: 1, day: "A" })).status).toBe(201);
    const thread = (await (await call(admin, "/api/agent/threads", "POST", { profileId: p })).json()).thread.id;
    const dev = await pair(p);
    expect(await code(await call(await login("admin", "mobile_account"), "/api/mobile/withdraw", "POST", { profileId: p }))).toBe("CONSENT_ON_WEB");
    expect(await (await call(dev, "/api/mobile/withdraw", "POST", {})).json()).toMatchObject({ ok: true, invalidatedCourses: 1 });
    const today = await (await call(dev, "/api/mobile/today")).json();
    expect(today.activeCourses).toEqual([]);
    expect(today.consentRequired.withdrawRequestedAt).toBeTruthy();
    expect(today.invalidatedCourses[0].invalidatedReason).toMatch(/撤回了同意/);
    expect(await code(await call(dev, "/api/mobile/sessions", "POST", { session: {} }))).toBe("CONSENT_WITHDRAWN");
    expect(await code(await call(admin, `/api/agent/threads/${thread}/messages`, "POST", { text: "在吗" }))).toBe("CONSENT_WITHDRAWN");
    expect(await code(await call(admin, `/api/profiles/${p}/courses/publish`, "POST", { week: 1, day: "A" }))).toBe("CONSENT_WITHDRAWN");
    expect((await (await call(admin, "/api/profiles")).json()).profiles[0].withdrawRequestedAt).toBeTruthy();
    expect(rows(p).every((r) => r.withdrawn_at)).toBe(true);
    expect(await code(await call(admin, `/api/profiles/${p}/pairing-code`, "POST", {}))).toBe("CONSENT_WITHDRAWN");
    expect(await code(await call(admin, `/api/profiles/${p}/assessments`, "POST", { record: { schema: ASSESS_FORMAT, kind: "入门", date: "2026-11-02", base: 0, tests: [] } }))).toBe("CONSENT_WITHDRAWN");
    expect(await code(await call(admin, `/api/profiles/${p}/assessments`, "POST", { record: { schema: ASSESS_FORMAT, kind: "触发", date: "2026-11-02" } }))).not.toBe("CONSENT_WITHDRAWN");
    srv.setNow(new Date("2026-11-03T03:00:00.000Z"));
    // 只重新确认风险告知不恢复；健康信息也确认了才恢复
    await mconfirm(dev, p, { kind: "风险告知" });
    expect((await (await call(dev, "/api/mobile/today")).json()).consentRequired).not.toBeNull();
    await mconfirm(dev, p, { kind: "健康信息" });
    expect((await (await call(dev, "/api/mobile/today")).json()).consentRequired).toBeNull();
    expect((srv.ctx.getDb().prepare("SELECT withdraw_requested_at AS w FROM profiles WHERE id = ?").get(p) as { w: unknown }).w).toBeNull();
    expect((await confirm(admin, p, { kind: "健康信息", by: "本人", inPerson: true })).status).toBe(201);
  });
  it("撤回以后恢复旧备份：照样停着；重新确认恢复以后再恢复旧备份，要再确认一次（旧的确认早作废了）", async () => {
    const s = await setup({ fileBackedDb: true });
    const { srv, admin, call, pair, create, entry, publish, manifest } = s;
    const p = (await create(admin, { profile: makeA18HomeProfile(manifest, "老李"), isManaged: true, consents: [{ kind: "健康信息", by: "本人", inPerson: true }, { kind: "风险告知", by: "本人", inPerson: true }] })).body.id;
    await entry(p);
    expect((await publish(p)).status).toBe(201);
    const backup = Buffer.from(await (await call(admin, "/api/admin/backup/export", "POST", { passphrase: "backup-pass-1234" })).arrayBuffer()).toString("base64");
    srv.setNow(new Date("2026-11-02T04:00:00.000Z"));
    const dev = await pair(p);
    expect((await call(dev, "/api/mobile/withdraw", "POST", {})).status).toBe(200);
    const restore = async () => {
      expect((await call(admin, "/api/admin/backup/restore", "POST", { passphrase: "backup-pass-1234", backupBase64: backup })).status).toBe(200);
      expect((await call(admin, "/api/auth/me")).status).toBe(401);
      Object.assign(admin, await s.login("admin", "web"));
    };
    const today = async () => (await (await call(admin, `/api/mobile/today?profileId=${p}`)).json());
    await restore();
    let t = await today();
    expect(t.activeCourses).toEqual([]);
    expect(t.consentRequired.withdrawRequestedAt).toBe("2026-11-02T04:00:00.000Z");
    const displayed = t.consentRequired.items[0].version;
    expect(displayed).not.toBe("H3-无");
    const late = () => s.confirm(admin, p, { kind: "健康信息", by: "本人", inPerson: true, seenVersion: "H3-无" });
    expect(await code(await late())).toBe("CONSENT_CHANGED");
    expect(await code(await publish(p))).toBe("CONSENT_WITHDRAWN");
    // 本人重新确认：恢复
    srv.setNow(new Date("2026-11-02T05:00:00.000Z"));
    for (const kind of ["健康信息", "风险告知"]) expect((await s.confirm(admin, p, { kind, by: "本人", inPerson: true })).status).toBe(201);
    expect((await today()).consentRequired).toBeNull();
    expect(readLedger(withdrawalsPath(srv.tempDir)).map((e) => e.kind)).toEqual(["撤回请求", "恢复"]);
    // 旧版没有 resumes 字段，正常顺序的恢复仍生效。
    const oldLedger = readLedger(withdrawalsPath(srv.tempDir)).map(({ resumes: _resumes, ...rest }) => JSON.stringify(rest));
    writeFileSync(withdrawalsPath(srv.tempDir), oldLedger.join("\n") + "\n");
    await restore();
    t = await today();
    expect(t.consentRequired.withdrawRequestedAt).toBeNull();
    expect(t.consentRequired.items.map((i: any) => i.status)).toEqual(["缺", "缺"]);
    expect(t.consentRequired.items[0].version).toBe(displayed);
    expect(await code(await late())).toBe("CONSENT_CHANGED");
    expect(t.activeCourses).toEqual([]);
  });
  it.each([false, true])("恢复写文件失败后同毫秒再次撤回，恢复旧备份仍停用（旧版已补写=%s）", async oldBackfill => {
    const { srv, admin, call, pair, create, manifest, mconfirm, rows } = await setup({ fileBackedDb: true });
    const id = (await create(admin, { profile: makeA18HomeProfile(manifest, "小夏"), consents: [{ kind: "健康信息", by: "本人" }] })).body.id;
    const dev = await pair(id);
    const passphrase = "backup-pass-1234";
    const backupBase64 = Buffer.from(await (await call(admin, "/api/admin/backup/export", "POST", { passphrase })).arrayBuffer()).toString("base64");
    const ledger = withdrawalsPath(srv.tempDir);
    const withdraw = async () => expect((await call(dev, "/api/mobile/withdraw", "POST", {})).status).toBe(200);
    await withdraw();
    const first = readLedger(ledger)[0];
    renameSync(ledger, ledger + ".saved");
    mkdirSync(ledger);
    try {
      expect((await mconfirm(dev, id, { kind: "健康信息" })).status).toBe(201);
    } finally {
      rmSync(ledger, { recursive: true });
      renameSync(ledger + ".saved", ledger);
    }
    await withdraw();
    if (oldBackfill) {
      const recovery = srv.ctx.getDb().prepare("SELECT id, actor_user_id AS actor FROM withdrawals WHERE profile_id=? AND kind='恢复'").get(id)!;
      appendLedger(ledger, { kind: "恢复", id: String(recovery.id), profileId: id, at: first.at, actorUserId: String(recovery.actor), memberUserId: null });
    }
    applyWithdrawals(srv.ctx.getDb(), ledger);
    expect((await call(admin, "/api/admin/backup/restore", "POST", { passphrase, backupBase64 })).status).toBe(200);
    const db = srv.ctx.getDb();
    applyWithdrawals(db, ledger);
    expect(db.prepare("SELECT withdraw_requested_at FROM profiles WHERE id=?").get(id)?.withdraw_requested_at).toBe(first.at);
    expect(rows(id).every(r => r.withdrawn_at)).toBe(true);
    expect(readLedger(ledger)).toMatchObject([first, { kind: "撤回请求" }, { kind: "恢复", resumes: first.id }]);
  });
  it("平常重启不动确认和课：撤回 → 恢复 → 又确认、发课 → 重启；再撤回 → 重启照停；时钟回拨也一样", async () => {
    const s = await setup({ fileBackedDb: true });
    const { srv, admin, call, pair, confirm, entry, publish, create, manifest } = s;
    const p = (await create(admin, { profile: makeA18HomeProfile(manifest, "老李"), isManaged: true, consents: [{ kind: "健康信息", by: "本人", inPerson: true }, { kind: "风险告知", by: "本人", inPerson: true }] })).body.id;
    await entry(p);
    const dev = await pair(p);
    const at = (t: string) => srv.setNow(new Date(`2026-11-02T${t}:00.000Z`));
    const restart = () => applyWithdrawals(srv.ctx.getDb(), withdrawalsPath(srv.tempDir));
    const state = async () => {
      const t = await (await call(admin, `/api/mobile/today?profileId=${p}`)).json();
      const db = srv.ctx.getDb();
      const n = (sql: string) => (db.prepare(sql).get(p) as { n: number }).n;
      return [t.consentRequired === null, !!t.consentRequired?.withdrawRequestedAt, n("SELECT COUNT(*) AS n FROM courses WHERE profile_id = ? AND status = 'active'"), n("SELECT COUNT(*) AS n FROM consents WHERE profile_id = ? AND withdrawn_at IS NULL")];
    };
    const withdraw = async () => expect((await call(dev, "/api/mobile/withdraw", "POST", {})).status).toBe(200);
    const again = async (...kinds: string[]) => { for (const kind of kinds) expect((await confirm(admin, p, { kind, by: "本人", inPerson: true })).status).toBe(201); };
    at("04:00");
    expect((await publish(p)).status).toBe(201);
    await withdraw();
    expect(await state()).toEqual([false, true, 0, 0]);
    await again("风险告知"); // 只重新确认风险告知：重启以后照停，那条还在
    restart();
    expect(await state()).toEqual([false, true, 0, 1]);
    at("05:00");
    await again("健康信息");
    expect((await publish(p)).status).toBe(201);
    expect(await state()).toEqual([true, false, 1, 2]);
    restart();
    restart();
    expect(await state()).toEqual([true, false, 1, 2]);
    at("04:30"); // 时钟往回校
    await withdraw();
    expect(await state()).toEqual([false, true, 0, 0]);
    restart();
    expect(await state()).toEqual([false, true, 0, 0]);
    at("04:10"); // 又往回校，再确认
    await again("健康信息", "风险告知");
    restart();
    expect(await state()).toEqual([true, false, 0, 2]);
    expect(readLedger(withdrawalsPath(srv.tempDir)).map((e) => e.kind)).toEqual(["撤回请求", "恢复", "撤回请求", "恢复"]);
    // 恢复的那一行没写进文件（断电）：下次打开从表里补
    const lines = readFileSync(withdrawalsPath(srv.tempDir), "utf8").trim().split("\n");
    writeFileSync(withdrawalsPath(srv.tempDir), `${lines.slice(0, -1).join("\n")}\n`);
    restart();
    expect(await state()).toEqual([true, false, 0, 2]);
    expect(readLedger(withdrawalsPath(srv.tempDir))).toHaveLength(4);
  });
});

/** 造一份什么都有的代管档案：课程、练习记录、评估、文档、助手对话和确认卡、扫码码、绑定设备。 */
async function fullProfile(s: Awaited<ReturnType<typeof setup>>, mark: string, memberUserId?: string) {
  const { srv, admin, call, pair, create, manifest, entry, publish } = s;
  const r = await create(admin, { profile: makeA18HomeProfile(manifest, mark), isManaged: true, ...(memberUserId ? { memberUserId, memberVerified: true } : {}), consents: [{ kind: "健康信息", by: "本人", inPerson: true }, { kind: "风险告知", by: "本人", inPerson: true }] });
  const p = r.body.id as string;
  await entry(p);
  const published = await publish(p);
  expect(published.status, await published.text()).toBe(201);
  expect((await call(admin, `/api/profiles/${p}/plan-sheet`, "POST", {})).status).toBe(201);
  const thread = (await (await call(admin, "/api/agent/threads", "POST", { profileId: p, title: `${mark}的对话` })).json()).thread.id as string;
  const db = srv.ctx.getDb();
  const now = "2026-11-02T03:00:00.000Z";
  db.prepare("INSERT INTO agent_messages (id, thread_id, role, content_json, created_at) VALUES (?, ?, 'user', ?, ?)").run(`${p}-m`, thread, JSON.stringify({ text: `${mark}说膝盖疼` }), now);
  db.prepare("INSERT INTO agent_pending_confirmations (id, thread_id, user_id, profile_id, tool_name, summary, payload_json, expires_at, created_at) VALUES (?, ?, (SELECT user_id FROM agent_threads WHERE id = ?), ?, 'x', ?, '{}', ?, ?)").run(`${p}-c`, thread, thread, p, `${mark}的卡`, now, now);
  db.prepare("INSERT INTO workout_sessions (id, profile_id, course_id, started_at, session_json, created_at, updated_at) VALUES (?, ?, 'c', ?, ?, ?, ?)").run(`${p}-s`, p, now, JSON.stringify({ note: `${mark}备注` }), now, now);
  db.prepare("INSERT INTO audit_logs (id, profile_id, action, fields_json, created_at) VALUES (?, ?, 'session.submit', '[\"symptoms\"]', ?)").run(`${p}-a`, p, now);
  const dev = await pair(p);
  return { p, dev, thread };
}

const bytesOf = (dir: string) => readdirSync(dir).filter((f) => /\.sqlite/.test(f)).map((f) => readFileSync(join(dir, f)));
const contains = (dir: string, mark: string) => bytesOf(dir).some((b) => b.includes(Buffer.from(mark, "utf8")));

async function withdraw(call: Awaited<ReturnType<typeof setup>>["call"], who: Record<string, unknown>, id: string, code: string) {
  const path = `/api/profiles/${id}/withdraw`;
  const { preview } = await (await call(who, path + "/preview")).json();
  return call(who, path, "POST", { code, scopeHash: preview?.scopeHash });
}

it("没有预览、成员或绑定设备变了都不删除，也不记撤回", async () => {
  const s = await setup();
  const { srv, admin, call, user, pair } = s;
  const member = await user("oldmember");
  const other = await user("newmember");
  const { p } = await fullProfile(s, "核对", member);
  const path = `/api/profiles/${p}/withdraw`;
  const preview = async () => (await (await call(admin, path + "/preview")).json()).preview.scopeHash;
  const reject = async (scopeHash?: string) => {
    expect(await code(await call(admin, path, "POST", { code: "核对", scopeHash }))).toBe("WITHDRAW_PREVIEW_CHANGED");
  };
  await reject();
  const first = await preview();
  await pair(p);
  await reject(first);
  const second = await preview();
  const db = srv.ctx.getDb();
  db.prepare("UPDATE profiles SET member_user_id = ? WHERE id = ?").run(other, p);
  await reject(second);
  expect(db.prepare("SELECT id FROM profiles WHERE id = ?").get(p)).toBeTruthy();
  expect(db.prepare("SELECT id FROM withdrawals WHERE profile_id = ?").get(p)).toBeUndefined();
});

describe("撤回之前给人看的、列表、服务商名字", () => {
  it("预览：能管的人才看得到；手机几台、保留成员账号、备份多久清；列表写拦没拦；服务商名字和在哪", async () => {
    const s = await setup();
    const { srv, admin, call, user, login, create, manifest } = s;
    const member = await user("laowang");
    await user("bob");
    const { p } = await fullProfile(s, "预览", member);
    expect((await (await call(admin, `/api/profiles/${p}/withdraw/preview`)).json()).preview).toEqual({ dayRecords: 0, scopeHash: expect.stringMatching(/^[a-f0-9]{64}$/), devices: 1, memberUsername: "laowang", memberDeleted: false, backupKeep: "最多 7 天" });
    for (const who of ["laowang", "bob"]) expect((await call(await login(who, "web"), `/api/profiles/${p}/withdraw/preview`)).status, who).toBe(403);
    const list = async () => (await (await call(admin, "/api/profiles")).json()).profiles.find((x: any) => x.id === p);
    expect(await list()).toMatchObject({ consentBlocked: false, consentMissing: 0 });
    // 换了服务商：有一条要重新看，不拦课
    await call(admin, "/api/admin/settings", "PATCH", { items: [{ key: "agent.provider", value: "openai" }] });
    expect(await list()).toMatchObject({ consentBlocked: false, consentMissing: 1 });
    srv.ctx.getDb().prepare("UPDATE consents SET version = 'R1-old' WHERE kind = '风险告知'").run();
    expect(await list()).toMatchObject({ consentBlocked: true, consentMissing: 2 });
    expect(await (await call(await login("bob", "web"), "/api/agent/info")).json()).toMatchObject({ providerName: "OpenAI", providerRegion: "境外" });
    const alice = await login("bob", "web");
    await create(alice, { profile: makeA18HomeProfile(manifest, "别人"), consents: [{ kind: "健康信息", by: "本人" }] });
    expect((await (await call(admin, "/api/admin/settings")).json()).profileTotal).toBe(2); // 管理员看不到的也算在全家里
    // OpenAI 兼容没填地址：写实际用的那个
    await call(admin, "/api/admin/settings", "PATCH", { items: [{ key: "agent.provider", value: "openai-compatible" }, { key: "agent.providerRegion", value: "本机" }] });
    expect((await (await call(admin, "/api/agent/info")).json()).providerName).toBe("自定义服务 127.0.0.1:11434");
  });
});

describe("撤回并删除", () => {
  it("要输代号、在网页上；级联删干净，绑定的设备失效；审计只留确认和撤回；库文件里找不到删掉的内容", async () => {
    const s = await setup({ fileBackedDb: true });
    const { srv, admin, call, login } = s;
    const MARK = "擦除标记甲乙丙";
    const member = await s.user("laowang");
    const { p, dev } = await fullProfile(s, MARK, member);
    // 独立对话及账号保留，档案对话和属于该档的记录删除。
    const memberWeb = await login("laowang", "web");
    const independent = (await (await call(memberWeb, "/api/agent/threads", "POST", { title: "成员的对话" })).json()).thread.id;
    srv.ctx.getDb().prepare("INSERT INTO agent_messages(id,thread_id,role,content_json,created_at) VALUES (?,?,?,?,?)")
      .run("kept", independent, "user", JSON.stringify({text:"独立内容"}), srv.getNow().toISOString());
    expect(contains(srv.tempDir, MARK)).toBe(true);
    expect(await code(await call(admin, `/api/profiles/${p}/withdraw`, "POST", { code: "不对" }))).toBe("WITHDRAW_CODE_MISMATCH");
    expect(await code(await call(await login("admin", "mobile_account"), `/api/profiles/${p}/withdraw`, "POST", { code: MARK }))).toBe("WITHDRAW_ON_WEB");
    expect((await call(await login("laowang", "web"), `/api/profiles/${p}/withdraw`, "POST", { code: MARK })).status).toBe(403);
    const r = await (await withdraw(call, admin, p, MARK)).json();
    expect(r).toMatchObject({ ok: true, deletedMember: false, scrubbed: true });
    const db = srv.ctx.getDb();
    const tables = (db.prepare("SELECT m.name AS t, c.name AS col FROM sqlite_master m JOIN pragma_table_info(m.name) c WHERE m.type = 'table' AND c.name IN ('profile_id', 'bound_profile_id')").all() as { t: string; col: string }[]).filter((x) => !["audit_logs", "withdrawals"].includes(x.t));
    expect(tables.length).toBeGreaterThan(8);
    for (const { t, col } of tables) expect((db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE ${col} = ?`).get(p) as { n: number }).n, t).toBe(0);
    expect(db.prepare("SELECT id FROM agent_messages").all()).toEqual([{id:"kept"}]);
    expect(db.prepare("SELECT id FROM agent_threads").all()).toEqual([{id:independent}]);
    expect((await call(memberWeb, "/api/agent/threads/"+independent)).status).toBe(200);
    expect((await call(memberWeb, "/api/profiles/"+p)).status).toBe(404);
    expect(db.prepare("SELECT scrubbed_at FROM withdrawals WHERE profile_id = ?").get(p)).toMatchObject({ scrubbed_at: expect.any(String) });
    expect(db.prepare("SELECT id FROM users WHERE id = ?").get(member)).toBeDefined();
    const acts = (db.prepare("SELECT DISTINCT action FROM audit_logs WHERE profile_id = ?").all(p) as { action: string }[]).map((a) => a.action).sort();
    expect(acts).toEqual(["consent.confirm", "profile.withdraw"]);
    expect((await call(dev, "/api/mobile/today")).status).toBe(401);
    expect((await call(admin, `/api/profiles/${p}`)).status).toBe(404);
    expect(contains(srv.tempDir, MARK)).toBe(false);
    expect(contains(srv.tempDir, "膝盖疼")).toBe(false);
    expect(readLedger(withdrawalsPath(srv.tempDir))).toMatchObject([{ profileId: p, memberUserId: null }]);
    expect(readFileSync(withdrawalsPath(srv.tempDir), "utf8")).not.toContain(MARK);
  });
  it("独立成年人自己删；成员账号还有别的档案、是管理员的不删，只解除关联", async () => {
    const s = await setup();
    const { srv, admin, call, user, login, create, manifest } = s;
    const alice = await user("alice");
    const aliceWeb = await login("alice", "web");
    const own = (await create(aliceWeb, { profile: makeA18HomeProfile(manifest, "爱丽"), consents: [{ kind: "健康信息", by: "本人" }] })).body.id;
    expect((await withdraw(call, admin, own, "爱丽")).status).toBe(403);
    expect((await withdraw(call, aliceWeb, own, "爱丽")).status).toBe(200);
    expect((await (await call(aliceWeb, "/api/profiles")).json()).profiles).toEqual([]);
    // 监护关系不占本人位置，删除本人代管档不能删掉这个监护账号。
    expect((await create(aliceWeb, { profile: makeA06Profile(manifest, "小童"), consents: [{ kind: "健康信息", by: "监护人" }] })).status).toBe(201);
    const managed = (await fullProfile(s, "共用", alice)).p;
    expect(await (await withdraw(call, admin, managed, "共用")).json()).toMatchObject({ deletedMember: false });
    expect(srv.ctx.getDb().prepare("SELECT 1 FROM users WHERE id = ?").get(alice)).toBeTruthy();
    const wife = await user("wife", "admin");
    const p2 = (await fullProfile(s, "管理员的", wife)).p;
    expect((await withdraw(call, admin, p2, "管理员的")).status).toBe(200);
    expect(srv.ctx.getDb().prepare("SELECT 1 FROM users WHERE id = ?").get(wife)).toBeTruthy();
  });
  it("升级前留下的助手建档确认卡：点确认也不建，告诉去建档向导", async () => {
    const { srv, admin, call } = await setup();
    const thread = (await (await call(admin, "/api/agent/threads", "POST", { title: "旧对话" })).json()).thread.id as string;
    const db = srv.ctx.getDb();
    db.prepare("INSERT INTO agent_pending_confirmations (id, thread_id, user_id, profile_id, tool_name, summary, payload_json, expires_at, created_at) VALUES ('00000000-0000-4000-8000-000000000001', ?, (SELECT user_id FROM agent_threads WHERE id = ?), NULL, 'create_profile', '建档', '{}', '2026-11-02T03:10:00.000Z', '2026-11-02T03:00:00.000Z')").run(thread, thread);
    const r = await call(admin, `/api/agent/threads/${thread}/confirm`, "POST", { confirmationId: "00000000-0000-4000-8000-000000000001", decision: "confirm" });
    expect([r.status, await code(r)]).toEqual([410, "TOOL_REMOVED"]);
  });
  it("助手正在回复时删：先中止那一轮，不会写坏", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    const s = await setup({
      agentRuntimeFactory: () => ({
        async *streamTurn(req: { signal: AbortSignal }) {
          yield { type: "text_delta", text: "想一想" } as AgentEvent;
          await Promise.race([gate, new Promise<void>((r) => req.signal.addEventListener("abort", () => r(), { once: true }))]);
          yield { type: "done", finishReason: "stop", text: "说完了" } as AgentEvent;
        },
      }) as unknown as AgentRuntime,
    });
    const { srv, admin, call } = s;
    const { p, thread } = await fullProfile(s, "边聊边删");
    const res = await call(admin, `/api/agent/threads/${thread}/messages`, "POST", { text: "在吗" });
    const reader = res.body!.getReader();
    await reader.read();
    const del = await (await withdraw(call, admin, p, "边聊边删")).json();
    expect(del).toMatchObject({ ok: true, abortedTurns: 1 });
    release();
    while (!(await reader.read()).done) { /* 读完这一轮 */ }
    expect((srv.ctx.getDb().prepare("SELECT COUNT(*) AS n FROM agent_messages").get() as { n: number }).n).toBe(0);
  });
});

it("课程只认可发布时已有且仍吻合的进度前缀，旧库没有摘要则从头核对", async () => {
  const s = await setup();
  const { p } = await fullProfile(s, "进度");
  const db = s.srv.ctx.getDb();
  expect(db.prepare("SELECT progress_count, progress_hash FROM courses WHERE profile_id = ?").get(p))
    .toMatchObject({ progress_count: 0, progress_hash: sha256Hex("[]") });
  const e = { date: "2026-11-02", rule: "减量", move: "pushup", field: "level", to: 1 };
  db.prepare("UPDATE courses SET progress_count = 1, progress_hash = ? WHERE profile_id = ?").run(sha256Hex(JSON.stringify([e])), p);
  const profile = loadProfileState(db, p).bundle.profile;
  const known = (progressLog: unknown[]) => loadProfileState(db, p, { profile: { ...profile, progressLog } }).activeCourseItems[0].publishedProgressCount;
  expect(known([e])).toBe(1);
  expect(known([e, e])).toBe(1);
  expect(known([{ ...e, to: 2 }])).toBe(0);
  db.prepare("UPDATE courses SET progress_count = NULL, progress_hash = NULL WHERE profile_id = ?").run(p);
  expect(known([e])).toBe(0);
});

it("复盘附带同日加项时，核对依据包含正在提交的不适", async () => {
  const { admin, call, create, manifest, srv } = await setup();
  const profile = makeA65Profile(manifest, "同日复盘");
  const created = await create(admin, { profile, consents: [{ kind: "健康信息", by: "本人" }] });
  expect(created.status).toBe(201);
  // 只核对加项门禁收到的本次复盘，其他历史缺项不能代替这条不适错误。
  const start = "2026-10-27", date = "2026-11-02";
  const product = profile.product + "（稳定期）";
  // 模拟已经存在的残缺历史。复盘不能通过附带修改把档案挪到不存在的一周。
  const segments = [{ n: 2, week: 1, start, product, type: "标准", phase: "稳定" }];
  srv.ctx.getDb().prepare("UPDATE profiles SET profile_json=json_set(profile_json, '$.segments', json(?)) WHERE id=?")
    .run(JSON.stringify(segments), created.body.id);
  const res = await call(admin, `/api/profiles/${created.body.id}/reviews`, "POST", {
    startDate: start, week: 1, reviewJson: { symptoms: true, trainings: 1 }, reviewMd: DECLARATION,
    profilePatch: {
      addClear: [{ date, items: ["sit3sets"] }],
      addOnLog: [{ date, item: "sit3sets", action: "加", why: "上一轮达标" }],
    },
  });
  expect(res.status).toBe(422);
  expect(await res.text()).toContain("这一轮已经有不适");
});

it.each(["notes_json", "follow_json", "checks_json"])("手机取课会重查交付的 %s，课程动作没变也不再下发过时安排", async field => {
  const s = await setup();
  const { p, dev } = await fullProfile(s, "交付核对");
  const db = s.srv.ctx.getDb();
  const today = async () => (await (await s.call(dev, "/api/mobile/today")).json()).activeCourses;
  expect((await today()).length).toBeGreaterThan(0);
  const old = field === "notes_json" ? ["有氧：旧安排"] : [{ name: "旧安排" }];
  db.prepare(`UPDATE courses SET ${field} = ? WHERE profile_id = ?`).run(JSON.stringify(old), p);
  expect(await today()).toEqual([]);
  expect(db.prepare("SELECT status FROM courses WHERE profile_id = ?").get(p)).toMatchObject({ status: "invalidated" });
});

it("同版本启动和恢复都重查有效课，正确课程不动，候选库检查失败回滚", async () => {
  const s = await setup({ fileBackedDb: true });
  const { ctx, tempDir } = s.srv;
  const a = (await fullProfile(s, "旧课")).p;
  const b = (await fullProfile(s, "正常课")).p;
  const db = ctx.getDb();
  // 模拟旧模板少了当前训练单要求的内容，保持版本号不变。
  db.prepare("UPDATE courses SET course_json = json_set(course_json, '$.blocks', json('[]')) WHERE profile_id = ?").run(a);
  const save = (name: string) => {
    const file = join(tempDir, name);
    ctx.getDb().prepare("VACUUM INTO ?").run(file);
    return readFileSync(file);
  };
  const old = save("old.sqlite");
  const check = () => {
    const status = (id: string) => ctx.getDb().prepare("SELECT status FROM courses WHERE profile_id = ?").get(id);
    expect(status(a)).toMatchObject({ status: "invalidated" });
    expect(status(b)).toMatchObject({ status: "active" });
    expect(ctx.templates.recheckAll(ctx.getDb(), ctx.now()).coursesInvalidated).toBe(0);
  };
  createServerContext({ db, config: ctx.config, masterKey: ctx.masterKey, templates: ctx.templates, now: ctx.now });
  check();
  ctx.restoreSqliteBytes(old);
  check();
  const broken = join(tempDir, "broken.sqlite");
  writeFileSync(broken, old);
  const candidate = new DatabaseSync(broken);
  candidate.exec("CREATE TRIGGER fail_check BEFORE UPDATE OF status ON courses BEGIN SELECT RAISE(ABORT, 'test rollback'); END");
  candidate.close();
  expect(() => ctx.restoreSqliteBytes(readFileSync(broken))).toThrow(/test rollback/);
  check();
});

describe("撤回过的档案不复活", () => {
  it.each([false,true])("网页和停服恢复均按原账本重放删除，旧版曾连带删除账号=%s", async legacy => {
    const s = await setup({ fileBackedDb: true });
    const { srv, admin, call } = s;
    const MARK = "复活标记丁戊己";
    const member = await s.user("laozhang");
    const { p } = await fullProfile(s, MARK, member);
    const backup = Buffer.from(await (await call(admin, "/api/admin/backup/export", "POST", { passphrase: "backup-pass-1234" })).arrayBuffer());
    if (legacy) {
      // 模拟旧版已经执行过的删除，不能按今天的规则复活账号。
      appendLedger(withdrawalsPath(srv.tempDir), {
        id:"legacy-delete",kind:"删除",profileId:p,at:srv.getNow().toISOString(),actorUserId:null,memberUserId:member,
      });
    } else {
      expect((await withdraw(call, admin, p, MARK)).status).toBe(200);
    }
    const res = await call(admin, "/api/admin/backup/restore", "POST", { passphrase: "backup-pass-1234", backupBase64: backup.toString("base64") });
    expect(res.status).toBe(200);
    const gone = (db: DatabaseSync) => {
      expect(db.prepare("SELECT 1 FROM profiles WHERE id = ?").get(p)).toBeUndefined();
      expect(!!db.prepare("SELECT 1 FROM users WHERE id = ?").get(member)).toBe(!legacy);
      expect((db.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE profile_id = ? AND action = 'session.submit'").get(p) as { n: number }).n).toBe(0);
      expect((db.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE profile_id = ? AND rule_or_reason = 'withdraw_reapplied'").get(p) as { n: number }).n).toBeGreaterThan(0);
    };
    gone(srv.ctx.getDb());
    expect(contains(srv.tempDir, MARK)).toBe(false);
    // 离线：停服务，用命令恢复
    srv.ctx.close();
    const file = join(srv.tempDir, "old.yxbackup");
    writeFileSync(file, backup);
    const cli = spawnSync("node", [new URL("../src/cli.ts", import.meta.url).pathname, "backup-restore", file, "backup-pass-1234"], { encoding: "utf8", env: { ...process.env, YANGXIA_DATA_DIR: srv.tempDir, YANGXIA_DB_PATH: join(srv.tempDir, "yangxia.sqlite") } });
    expect(cli.status, cli.stderr).toBe(0);
    expect(contains(srv.tempDir, MARK)).toBe(false);
    const db = openServerDatabase({ dbPath: join(srv.tempDir, "yangxia.sqlite"), dataDir: srv.tempDir });
    gone(db);
    db.close();
  }, 30_000);
  it("换机：新机器没有撤回记录文件，按备份里带的表补出来；半行、重复执行都没事", () => {
    const dir = mkdtempSync(join(tmpdir(), "yangxia-wd-"));
    try {
      const dbPath = join(dir, "yangxia.sqlite");
      const ledger = withdrawalsPath(dir);
      let db = openDatabase(dbPath);
      db.prepare("INSERT INTO users (id, username, password_hash, role, created_at) VALUES ('u', 'u', 'x', 'admin', 't')").run();
      const add = (id: string) => db.prepare("INSERT INTO profiles (id, code, owner_user_id, profile_json, updated_at, created_at) VALUES (?, ?, 'u', '{}', 't', 't')").run(id, id);
      add("p1");
      add("p2");
      db.prepare("INSERT INTO withdrawals (id, kind, profile_id, at) VALUES ('w1', '删除', 'p1', '2026-11-02')").run();
      db.close();
      db = openServerDatabase({ dbPath, dataDir: dir });
      expect((db.prepare("SELECT id FROM profiles").all() as { id: string }[]).map((r) => r.id)).toEqual(["p2"]);
      expect(readLedger(ledger).map((e) => e.profileId)).toEqual(["p1"]);
      db.close();
      writeFileSync(ledger, `${readFileSync(ledger, "utf8")}{"profileId":"p`); // 断电写了半行
      appendLedger(ledger, { id: "w2", kind: "删除", profileId: "p2", at: "2026-11-03", actorUserId: null, memberUserId: null });
      expect(readLedger(ledger).map((e) => e.profileId)).toEqual(["p1", "p2"]);
      for (let i = 0; i < 2; i++) {
        db = openServerDatabase({ dbPath, dataDir: dir });
        expect((db.prepare("SELECT COUNT(*) AS n FROM profiles").get() as { n: number }).n).toBe(0);
        expect((db.prepare("SELECT COUNT(*) AS n FROM withdrawals").get() as { n: number }).n).toBe(2);
        db.close();
      }
      expect(readLedger(ledger)).toHaveLength(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("擦除做不成（磁盘不够）：删除照样成功，说没擦完；下次打开补擦，不会起不来", async () => {
    const s = await setup({ fileBackedDb: true });
    const { srv, admin, call } = s;
    const { p } = await fullProfile(s, "磁盘不够");
    const db = srv.ctx.getDb();
    const exec = db.exec.bind(db);
    db.exec = (sql: string) => { if (/^VACUUM/.test(sql)) throw new Error("database or disk is full"); return exec(sql); };
    const r = await withdraw(call, admin, p, "磁盘不够");
    expect(await r.json()).toMatchObject({ ok: true, scrubbed: false });
    expect(applyWithdrawals(db, withdrawalsPath(srv.tempDir))).toBe(0); // 还是擦不成：不抛错
    db.exec = exec;
    applyWithdrawals(db, withdrawalsPath(srv.tempDir));
    expect(db.prepare("SELECT scrubbed_at FROM withdrawals WHERE profile_id = ?").get(p)).toMatchObject({ scrubbed_at: expect.any(String) });
  });
  it("写了撤回记录、数据库那一步没做成：补一行取消，档案留着，下次打开不会悄悄删", async () => {
    const s = await setup({ fileBackedDb: true });
    const { srv, admin, call, pair } = s;
    const { p } = await fullProfile(s, "没删成");
    const db = srv.ctx.getDb();
    const exec = db.exec.bind(db);
    let fail = true;
    db.exec = (sql: string) => { if (fail && /^COMMIT/.test(sql)) { fail = false; throw new Error("disk I/O error"); } return exec(sql); };
    expect((await withdraw(call, admin, p, "没删成")).status).toBe(500);
    db.exec = exec;
    expect(readLedger(withdrawalsPath(srv.tempDir))).toEqual([]);
    expect(applyWithdrawals(db, withdrawalsPath(srv.tempDir))).toBe(0);
    expect((await call(admin, `/api/profiles/${p}`)).status).toBe(200);
    // 手机撤回也一样
    const dev = await pair(p);
    fail = true;
    db.exec = (sql: string) => { if (fail && /^COMMIT/.test(sql)) { fail = false; throw new Error("disk I/O error"); } return exec(sql); };
    expect((await call(dev, "/api/mobile/withdraw", "POST", {})).status).toBe(500);
    db.exec = exec;
    expect(readLedger(withdrawalsPath(srv.tempDir))).toEqual([]);
  });
  it("恢复中断留下的旧库：撤回删除时一起清；正式库没了就换回来，不开空库", async () => {
    const s = await setup({ fileBackedDb: true });
    const { srv, admin, call } = s;
    const { p } = await fullProfile(s, "残留标记");
    const dbPath = join(srv.tempDir, "yangxia.sqlite");
    for (const f of ["pre-restore-ab.bak", "restore-cd.tmp"]) writeFileSync(`${dbPath}.${f}`, "残留标记");
    expect((await withdraw(call, admin, p, "残留标记")).status).toBe(200);
    expect(contains(srv.tempDir, "残留标记")).toBe(false);
    const dir = mkdtempSync(join(tmpdir(), "yangxia-rc-"));
    try {
      const path = join(dir, "yangxia.sqlite");
      writeFileSync(`${path}.pre-restore-ab.bak`, "旧库");
      expect(recoverInterruptedRestore(path)).toBe(true);
      expect(readFileSync(path, "utf8")).toBe("旧库");
      expect(recoverInterruptedRestore(path)).toBe(false);
      // 新库改了名、内容没落盘（0 字节）：一样换回来
      writeFileSync(`${path}.pre-restore-cd.bak`, "旧库二");
      writeFileSync(path, "");
      expect(recoverInterruptedRestore(path)).toBe(true);
      expect(readFileSync(path, "utf8")).toBe("旧库二");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("清残留：现在的库没有账号就不清（那个 .bak 可能是唯一的一份）；清不掉的只说一声、不抛错；过期的临时目录启动时清", () => {
    const dir = mkdtempSync(join(tmpdir(), "yangxia-lo-"));
    try {
      const path = join(dir, "yangxia.sqlite");
      const db = openDatabase(path);
      const bak = `${path}.pre-restore-ab.bak`;
      writeFileSync(bak, "旧库");
      expect(removeRestoreLeftovers(path, db)).toEqual([bak]);
      expect(existsSync(bak)).toBe(true);
      db.prepare("INSERT INTO users (id, username, password_hash, role, created_at) VALUES ('u', 'u', 'x', 'admin', 't')").run();
      expect(removeRestoreLeftovers(path, db)).toEqual([]);
      expect(existsSync(bak)).toBe(false);
      db.close();
      mkdirSync(join(dir, "yangxia-bkp-old"));
      mkdirSync(join(dir, "yangxia-bkp-new"));
      utimesSync(join(dir, "yangxia-bkp-old"), 1, 1);
      expect(removeStaleTempDirs(Date.now(), dir)).toEqual([]);
      expect(readdirSync(dir).filter((f) => f.startsWith("yangxia-bkp-"))).toEqual(["yangxia-bkp-new"]);
      expect(removeStaleTempDirs(Date.now(), join(dir, "没有这个目录"))).toEqual([]);
      const locked = join(dir, "yangxia-restore-locked");
      mkdirSync(join(locked, "x"), { recursive: true });
      chmodSync(locked, 0o500);
      utimesSync(locked, 1, 1);
      if (process.getuid?.() !== 0) expect(removeStaleTempDirs(Date.now(), dir)).toEqual([locked]);
      chmodSync(locked, 0o700);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("删了、没来得及擦（崩溃）：下次打开补擦", () => {
    const dir = mkdtempSync(join(tmpdir(), "yangxia-ns-"));
    try {
      const dbPath = join(dir, "yangxia.sqlite");
      const MARK = "没擦干净的内容".repeat(400);
      let db = openDatabase(dbPath);
      db.exec("PRAGMA secure_delete = OFF;");
      db.prepare("INSERT INTO audit_logs (id, action, rule_or_reason, created_at) VALUES ('a', 'x', ?, 't')").run(MARK);
      db.exec("DELETE FROM audit_logs;");
      db.prepare("INSERT INTO withdrawals (id, kind, profile_id, at) VALUES ('w1', '删除', 'p1', '2026-11-02')").run();
      db.close();
      expect(contains(dir, "没擦干净的内容")).toBe(true);
      db = openServerDatabase({ dbPath, dataDir: dir });
      expect(contains(dir, "没擦干净的内容")).toBe(false);
      expect(db.prepare("SELECT scrubbed_at FROM withdrawals").get()).toMatchObject({ scrubbed_at: expect.any(String) });
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("第一次升到这一版：以前删过、还留在空闲页里的内容也擦掉", () => {
    const dir = mkdtempSync(join(tmpdir(), "yangxia-sd-"));
    try {
      const dbPath = join(dir, "yangxia.sqlite");
      const old = new DatabaseSync(dbPath);
      old.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL);");
      for (const m of MIGRATIONS.filter((x) => x.version < 5)) {
        old.exec(m.sql);
        old.prepare("INSERT INTO schema_migrations VALUES (?, ?, 't')").run(m.version, m.name);
      }
      old.exec("PRAGMA secure_delete = OFF;");
      old.prepare("INSERT INTO audit_logs (id, action, rule_or_reason, created_at) VALUES ('a', 'x', ?, 't')").run("以前删过的内容".repeat(400));
      old.exec("DELETE FROM audit_logs;");
      // 没有撤回表的旧库（旧备份恢复出来的）：先迁移，再照撤回记录文件删
      old.prepare("INSERT INTO users (id, username, password_hash, role, created_at) VALUES ('u', 'u', 'x', 'admin', 't')").run();
      old.prepare("INSERT INTO profiles (id, code, owner_user_id, profile_json, updated_at, created_at) VALUES ('p9', 'p9', 'u', '{}', 't', 't')").run();
      old.close();
      expect(contains(dir, "以前删过的内容")).toBe(true);
      appendLedger(withdrawalsPath(dir), { id: "w9", kind: "删除", profileId: "p9", at: "2026-11-03", actorUserId: null, memberUserId: null });
      const db = openServerDatabase({ dbPath, dataDir: dir });
      expect((db.prepare("SELECT COUNT(*) AS n FROM profiles").get() as { n: number }).n).toBe(0);
      expect(db.prepare("SELECT value_enc AS v FROM app_settings WHERE key = 'system.secureDeleteSince'").get()).toMatchObject({ v: "5" });
      expect((db.prepare("PRAGMA secure_delete;").get() as { secure_delete: number }).secure_delete).toBe(1);
      db.close();
      expect(contains(dir, "以前删过的内容")).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("最低客户端版本（决定 8）", () => {
  it("取课、扫码配对、手机账号登录要够新；交练习记录、登出、网页登录永远放行", async () => {
    const { srv, admin, call, create, login, pair, manifest } = await setup();
    const p = (await create(admin, { profile: makeA18HomeProfile(manifest, "小夏"), isManaged: true, consents: [{ kind: "健康信息", by: "本人", inPerson: true }] })).body.id;
    const dev = await pair(p);
    for (const client of ["", "android/1", "android/x", "ios/9"]) {
      for (const r of [
        call(dev, "/api/mobile/today", "GET", undefined, { client }),
        call(dev, "/api/mobile/courses/x", "GET", undefined, { client }),
        srv.req("/api/auth/pair", { method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ code: "0".repeat(32) }), client }),
        srv.req("/api/auth/login", { method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ username: "admin", password: PW, kind: "mobile_account" }), client }),
      ]) {
        const res = await r;
        expect(res.status, client).toBe(426);
        expect(await res.json()).toMatchObject({
          code: "UPGRADE_REQUIRED", details: { minAndroidVersionCode: 3 },
          message: expect.stringMatching(/原手机.*不要卸载或清数据.*今天.*待传记录/),
        });
      }
    }
    const oldBuild = await srv.req("/api/mobile/today", { token: dev.token, headers: { "X-YangXia-Course": "" } });
    expect(oldBuild.status).toBe(426);
    // 旧版扫了真的码：426，码没用掉；登录被 426 也不算失败次数
    const real = (await (await call(admin, `/api/profiles/${p}/pairing-code`, "POST", {})).json()).code;
    const redeem = (client: string) => srv.req("/api/auth/pair", { method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ code: real }), client });
    expect((await redeem("android/1")).status).toBe(426);
    expect((await redeem("android/2")).status).toBe(426);
    expect((await redeem("android/3")).status).toBe(201);
    for (let i = 0; i < 12; i++) await srv.req("/api/auth/login", { method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ username: "admin", password: "错的", kind: "mobile_account" }), client: "android/1" });
    expect((await srv.req("/api/auth/login", { method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ username: "admin", password: PW }), client: "" })).status).toBe(200);
    expect((await call(dev, "/api/mobile/sessions", "POST", { session: {} }, { client: "" })).status).not.toBe(426);
    expect((await call(dev, "/api/auth/logout", "POST", {}, { client: "" })).status).toBe(200);
    expect((await login("admin", "mobile_account")).token).toBeTruthy();
  });
});

describe("定期备份", () => {
  it("开了、配了口令、到间隔才备；上次时间存进库里，重启不提前；状态接口不显示口令", async () => {
    const { srv, admin, call } = await setup();
    const db = srv.ctx.getDb();
    const deps = { getDb: () => db, backupDir: srv.ctx.config.backupDir, passphrase: "auto-backup-passphrase-1234", scrypt: srv.ctx.scrypt };
    const t0 = new Date("2026-11-02T03:00:00.000Z");
    const at = (h: number) => new Date(t0.getTime() + h * 3_600_000);
    expect((await autoBackupTick(deps, t0)).filePath).toBeNull();
    await call(admin, "/api/admin/settings", "PATCH", { items: [{ key: "backup.autoEnabled", value: "true" }, { key: "backup.intervalHours", value: "12" }] });
    expect((await autoBackupTick({ ...deps, passphrase: undefined }, t0)).filePath).toBeNull();
    expect((await autoBackupTick(deps, t0)).filePath).toMatch(/yangxia-auto-20261102-030000/);
    expect(backupSettings(db).lastAutoAt).toBe(t0.toISOString());
    expect((await autoBackupTick(deps, at(11))).filePath).toBeNull();
    // 备份没做成（口令太短、磁盘满）：照样清过期的
    writeFileSync(join(srv.ctx.config.backupDir, "yangxia-auto-20260901-000000.yxbackup"), "x");
    await expect(autoBackupTick({ ...deps, passphrase: "短" }, at(12))).rejects.toThrow();
    expect(readdirSync(srv.ctx.config.backupDir)).not.toContain("yangxia-auto-20260901-000000.yxbackup");
    expect((await autoBackupTick(deps, at(12))).filePath).not.toBeNull();
    const st = await (await call(admin, "/api/admin/backup/status")).json();
    expect(st).toEqual({ limits: { fileBytes: 60 * 1048576, databaseBytes: 200 * 1048576 }, lastFailure: null, passphraseConfigured: true, autoEnabled: true, intervalHours: 12, keepCount: 7, lastAutoAt: at(12).toISOString(), files: 2, newest: at(12).toISOString() });
  });
  it("按时间清过期的：开着的至少留最新一份，关掉了全清；别的文件不动", () => {
    const dir = mkdtempSync(join(tmpdir(), "yangxia-bk-"));
    try {
      const put = (n: string) => writeFileSync(join(dir, n), "x");
      for (const n of ["yangxia-auto-20261001-000000.yxbackup", "yangxia-auto-20261002-000000.yxbackup", "手动.yxbackup"]) put(n);
      const now = new Date("2026-11-02T00:00:00.000Z");
      expect(pruneExpired(dir, { autoEnabled: true, intervalHours: 24, keepCount: 7 }, now)).toEqual(["yangxia-auto-20261001-000000.yxbackup"]);
      expect(pruneExpired(dir, { autoEnabled: false, intervalHours: 24, keepCount: 7 }, now)).toEqual(["yangxia-auto-20261002-000000.yxbackup"]);
      expect(readdirSync(dir)).toEqual(["手动.yxbackup"]);
      expect(pruneExpired(join(dir, "没有"), { autoEnabled: false, intervalHours: 24, keepCount: 7 }, now)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
