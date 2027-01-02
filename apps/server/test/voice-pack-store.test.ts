import { existsSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { createSession } from "../src/auth/middleware.ts";
import type { AuthActor, SessionKind } from "../src/auth/permissions.ts";
import { decryptAndVerifyBackup, exportEncryptedBackup, recoverInterruptedRestore } from "../src/backup/backup.ts";
import { newId, sha256Hex } from "../src/crypto/tokens.ts";
import { openDatabase, runMigrations } from "../src/db/database.ts";
import { MIGRATIONS } from "../src/db/schema.ts";
import { readVoicePack, voicePackRights } from "../src/domain/voice-pack-store.ts";
import { sourceStatements } from "../../../scripts/voice-pack-cli-schema.ts";
import { createTestServer, FAST_SCRYPT, type TestServerHandle } from "./helpers.ts";
import { publishVoice } from "./voice-fixture.ts";
import { syntheticPack } from "./voice-pack-fixture.ts";

const base = "/api/admin/voice-packs";
const sample = syntheticPack();
const second = syntheticPack("male", 1);
let server: TestServerHandle;
afterEach(() => server?.cleanup());

async function setup(fileBackedDb = false) {
  const s = server = await createTestServer({ fileBackedDb });
  const db = s.ctx.getDb();
  const now = s.getNow().toISOString();
  function user(name: string, admin = false) {
    const id = newId();
    db.prepare("INSERT INTO users (id,username,password_hash,role,created_at) VALUES (?,?,'x',?,?)")
      .run(id, name, admin ? "admin" : "member", now);
    return id;
  }
  function profile(owner: string, managed?: string) {
    const id = newId();
    db.prepare(`INSERT INTO profiles
      (id,code,owner_user_id,is_managed,member_user_id,profile_json,created_at,updated_at)
      VALUES (?,?,?,?,?,'{"age":"a18"}',?,?)`).run(id, id.slice(-6), owner, managed ? 1 : 0, managed ?? null, now, now);
    return id;
  }
  function session(userId: string, kind: SessionKind = "mobile_account", binding?: string) {
    const { token, sessionId } = createSession(db, { userId, kind, boundProfileId: binding, now: s.getNow() });
    const { role, username } = db.prepare("SELECT role,username FROM users WHERE id=?").get(userId)!;
    const actor = { userId, role, username, sessionId, sessionKind: kind, boundProfileId: binding ?? null, viaCookie: false } as AuthActor;
    return { actor, token, cookie: "yx_session=" + token };
  }
  const admin = user("示例作者", true);
  const id = profile(admin);
  const { cookie } = session(admin, "web");
  const mobile = session(admin);
  const post = { cookie, csrf: true, origin: "http://localhost", method: "POST" };
  const get = async (who = cookie) => {
    const res = await s.req(base, { cookie: who });
    expect(res.status).toBe(200);
    return res.json();
  };
  const send = async (path: string, data: object, status = 200, who = cookie) => {
    const res = await s.req(base + "/" + path, {
      ...post, cookie: who, headers: { "Content-Type": "application/json" }, body: JSON.stringify(data),
    });
    expect(res.status, await res.clone().text()).toBe(status);
    return res.json();
  };
  const upload = async (previewId: string, data = sample.body, status = 200, who = cookie) => {
    const res = await s.req(base + "/publish", {
      ...post, cookie: who, headers: { "Content-Type": "application/octet-stream", "X-YangXia-Preview": previewId }, body: data,
    });
    expect(res.status, await res.clone().text()).toBe(status);
    return res.json();
  };
  const change = async (id: string, action: string, status = 200, who = cookie) =>
    send("change", { action, id, version: (await get(who)).version }, status, who);
  const preview = async (extra: object = {}, status = 200) => send("preview", {
    ...sample.sheet, version: (await get()).version, scope: "self", targets: [], approved: true, ...extra,
  }, status);
  const publish = async (extra: object = {}, body = sample.body) => {
    const draft = await preview(extra);
    expect(draft.action).toBe("upload");
    return upload(draft.previewId, body);
  };
  const rights = (actor = mobile.actor, pid = id) => voicePackRights(s.ctx, actor, pid);
  const copies = () => readdirSync(join(s.ctx.config.dataDir, "private-voices")).filter(p => p.endsWith(".pack"));
  return { s, db, user, profile, session, admin, id, mobile, cookie, get, send, change, preview, publish, upload, rights, copies };
}

it("只接独立站点核定单，个人采用、核听未完、混用声明或超范围均拒绝，服务端从实物复算", async () => {
  const f = await setup();
  for (const bad of [
    { schema: "yangxia.adoption/1" }, { approved: false }, { allRolesReviewed: false }, { sourceRef: "../local" },
    { sourceKind: "recorded" }, { sourceStatement: undefined }, { permittedUse: "personal" },
    { validUntil: "2030-01-01" }, { revision: newId() }, { releaseSeq: 1 },
  ]) await f.preview(bad, 400);
  await f.preview({ permittedUse: "site-family" }, 400);
  await f.preview({ targets: ["self"] }, 409);
  await f.preview({ validUntil: f.s.getNow().toISOString() }, 409);
  for (const field of ["contentId", "compatId", "manifestSha256", "gzipSha256", "pcmSha256"]) {
    const p = await f.preview({ [field]: "0".repeat(64) });
    await f.upload(p.previewId, sample.body, 400);
  }
  const wrong = await f.preview({ timbre: "female" });
  await f.upload(wrong.previewId, sample.body, 400);
  expect((await f.get()).releases).toHaveLength(0);
  const other = f.session(f.admin, "web").cookie;
  const p = await f.preview();
  await f.upload(p.previewId, sample.body, 409, other);
  await f.send("scope", { previewId: p.previewId }, 409);
  expect((await f.s.req(base, { token: f.mobile.token })).status).toBe(403);
  await f.publish({ sourceKind: "recorded", sourceStatement: sourceStatements.recorded });
  expect(f.rights().packs[0].sourceKind).toBe("recorded");
});

it("相同原物、重封装均不新增修订、许可或副本，丢回执可查，同号异物及并发替换拒绝", async () => {
  const f = await setup();
  const { previewId } = await f.preview();
  const stale = await f.preview(second.sheet);
  const result = await f.upload(previewId);
  expect(await f.upload(previewId)).toEqual(result);
  expect(await f.send("receipt", { previewId })).toEqual(result);
  await f.send("receipt", { previewId }, 409, f.session(f.admin, "web").cookie);
  await f.upload(previewId, second.body, 409);
  await f.upload(stale.previewId, second.body, 409);
  const state = await f.get();
  const right = f.rights().packs[0];
  expect(right).toMatchObject({ releaseSeq: 1, canStart: true, bytes: sample.body.length });
  expect(readVoicePack(f.s.ctx, right).equals(sample.body)).toBe(true);
  expect(await f.preview()).toMatchObject({ action: "unchanged", releaseId: result.releaseId });
  const index = sample.body.subarray(4, sample.body.readUInt32BE() + 4);
  const reformatted = sha256Hex(JSON.stringify(JSON.parse(index.toString()), null, 2));
  expect(await f.preview({ manifestSha256: reformatted })).toMatchObject({ action: "unchanged" });
  expect(await f.get()).toEqual(state);
  expect(f.rights().packs[0]).toEqual(right);
  expect(f.copies()).toHaveLength(1);
  await f.change(result.releaseId, "revoke");
  expect(await f.upload(previewId)).toEqual(result);
  expect(f.rights().packs).toHaveLength(0);
  expect(() => readVoicePack(f.s.ctx, right)).toThrow();
});

it("隐私档案未在预览中就不能自动补发。只改范围不重传，不给保留对象续权", async () => {
  const f = await setup();
  const subject = f.user("成员");
  const target = "account:" + subject, self = "account:" + f.admin;
  const draft = { scope: "family", permittedUse: "site-family", targets: [target, self] };
  const p = await f.preview(draft);
  const before = await f.get();
  const id = f.profile(subject);
  const receiver = f.session(subject).actor;
  expect(await f.get()).toEqual(before);
  const { releaseId } = await f.upload(p.previewId);
  const original = f.rights().packs[0];
  expect(f.rights(receiver, id).packs).toHaveLength(0);
  expect(await f.preview(draft)).toMatchObject({ action: "unchanged" });
  expect(f.rights(receiver, id).packs).toHaveLength(0);
  const selection = { approved: true, version: (await f.get()).version, scope: "family", targets: draft.targets, releaseId };
  const changed = await f.send("preview", { ...selection, renew: [target] });
  expect(changed.action).toBe("scope");
  await f.upload(changed.previewId, sample.body, 409);
  const receipt = await f.send("scope", { previewId: changed.previewId });
  expect(await f.send("receipt", { previewId: changed.previewId })).toEqual(receipt);
  const granted = f.rights(receiver, id).packs[0];
  expect(granted.revision).toBe(original.revision);
  expect(f.rights().packs[0]).toEqual(original);
  const narrow = await f.preview({ ...draft, targets: [self] });
  await f.send("scope", { previewId: narrow.previewId });
  expect(f.rights(receiver, id).allowedPermissions).toEqual([]);
  expect(f.copies()).toHaveLength(1);
  const reAdd = await f.preview(draft);
  await f.send("scope", { previewId: reAdd.previewId });
  expect(f.rights(receiver, id).packs[0].permission).not.toBe(granted.permission);
  f.db.prepare("UPDATE profiles SET grant_id=? WHERE id=?").run(newId(), id);
  expect(f.rights(receiver, id).allowedPermissions).toEqual([]);
  expect(await f.preview(draft)).toMatchObject({ action: "unchanged" });
  expect(f.rights(receiver, id).allowedPermissions).toEqual([]);
});

it("代管、单个扫码、账号分权，重新扫码不继承。另一管理员不见私人短包、依据及接收者", async () => {
  const f = await setup();
  const subject = f.user("独立用户"), other = f.session(f.user("协管", true), "web").cookie;
  const managedId = f.profile(f.admin, subject);
  const managed = f.session(subject).actor;
  const bound = f.session(f.admin, "mobile_bound", managedId).actor;
  const targets = ["managed:" + managedId + ":" + subject, "device:" + bound.sessionId];
  const prior = await f.get(other);
  await f.publish();
  expect(await f.get(other)).toEqual(prior);
  const family = { scope: "family", permittedUse: "site-family", targets };
  const { releaseId } = await f.publish(family);
  expect(f.rights(managed, managedId).packs[0].scope).toBe("family");
  expect(f.rights(f.mobile.actor, managedId).packs).toHaveLength(0);
  expect(f.rights(bound, managedId).packs).toHaveLength(1);
  const later = f.session(f.admin, "mobile_bound", managedId).actor;
  expect(f.rights(later, managedId).packs).toHaveLength(0);
  const observed = await f.get(other);
  expect(observed.releases).toHaveLength(1);
  expect(observed.releases[0]).toMatchObject({ mine: false, targets: [] });
  expect(observed.releases[0]).not.toHaveProperty("sourceRef");
  expect(observed.releases[0]).not.toHaveProperty("contentId");
  await f.send("preview", { approved: true, scope: "family", targets, version: observed.version, releaseId }, 409, other);
  await f.change(releaseId, "default", 200, other);
  expect(f.rights(bound, managedId).packs[0].default).toBe(true);
  await f.change(releaseId, "stop", 200, other);
  expect(f.rights(bound, managedId).packs[0]).toMatchObject({ default: false, canStart: false });
  await f.change(releaseId, "revoke", 200, other);
  expect(f.rights(bound, managedId).allowedPermissions).toEqual([]);
  expect(f.rights().packs[0].scope).toBe("self");
  await f.change(releaseId, "delete", 409, other);
});

it("新旧并存，按原件显式回滚另起序号，复用同范围媒体，撤回或删除单一引用不影响同物他版", async () => {
  const f = await setup();
  const original = await f.publish();
  const first = f.rights().packs[0];
  const { seriesId } = first;
  await f.preview(second.sheet, 409);
  await f.preview({ ...second.sheet, seriesId: newId() }, 409);
  await f.preview({ ...second.sheet, seriesId, sourceRef: "other" }, 409);
  const newer = await f.publish({ ...second.sheet, seriesId }, second.body);
  expect(f.rights().packs.map(p => p.releaseSeq)).toEqual([2, 1]);
  expect(f.copies()).toHaveLength(2);
  await f.preview({ seriesId, rollbackOf: newer.releaseId }, 409);
  await f.preview({ seriesId, rollbackOf: original.releaseId, manifestSha256: sha256Hex("changed") }, 409);
  const rollback = await f.publish({ seriesId, rollbackOf: original.releaseId, prior: "stop" });
  const rights = f.rights();
  expect(rights.packs.map(p => [p.releaseSeq, p.canStart])).toEqual([[3, true], [2, false], [1, true]]);
  const latest = rights.packs[0];
  expect(latest.revision).not.toBe(first.revision);
  expect(latest.permission).not.toBe(first.permission);
  expect(f.copies()).toHaveLength(2);
  await f.change(original.releaseId, "delete", 409);
  await f.change(original.releaseId, "revoke");
  await f.change(original.releaseId, "delete");
  expect(readVoicePack(f.s.ctx, latest).equals(sample.body)).toBe(true);
  expect(f.copies()).toHaveLength(2);
  for (const id of [newer.releaseId, rollback.releaseId]) {
    await f.change(id, "revoke");
    await f.change(id, "delete");
  }
  expect(f.copies()).toHaveLength(0);
  await f.publish();
  expect(f.rights().packs[0]).toMatchObject({ seriesId, releaseSeq: 4 });
});

it("期限取站点、会话和七日最短值。预览跨到期日旧版去向需重选，过期不能续权", async () => {
  const f = await setup();
  const now = f.s.getNow().getTime();
  const old = await f.publish();
  const { seriesId } = f.rights().packs[0];
  const validUntil = new Date(now + 500).toISOString();
  const fresh = await f.publish({ seriesId, validUntil });
  expect(f.rights().packs[0].until).toBe(now + 500);
  expect(f.copies()).toHaveLength(1);
  const v = await f.get();
  const upcoming = await f.preview({ ...second.sheet, seriesId, prior: "revoke" });
  f.s.setNow(new Date(validUntil));
  const after = await f.get();
  expect(after.version).not.toBe(v.version);
  expect(after.releases[0].expired).toBe(true);
  await f.upload(upcoming.previewId, second.body, 409);
  await f.send("preview", {
    releaseId: fresh.releaseId, version: after.version, approved: true, scope: "self", targets: [], renew: ["self"],
  }, 409);
  expect(f.rights().packs.map(r => r.releaseSeq)).toEqual([1]);
  f.db.prepare("UPDATE auth_sessions SET expires_at=? WHERE id=?")
    .run(new Date(now + 1000).toISOString(), f.mobile.actor.sessionId);
  expect(f.rights().packs[0].until).toBe(now + 1000);
  const permission = f.rights().packs[0].permission;
  await f.change(old.releaseId, "stop");
  expect(f.rights().allowedPermissions).toEqual([permission]);
  await f.publish({ seriesId });
  expect(f.rights().packs[0]).toMatchObject({ releaseSeq: 3, canStart: true });
  expect(f.rights().packs[0].permission).not.toBe(permission);
  f.s.setNow(new Date(now + 1000));
  expect(f.rights().allowedPermissions).toEqual([]);
  f.s.setNow(new Date(now + 8 * 86_400_000));
  expect(f.rights(f.session(f.admin).actor).allowedPermissions).not.toContain(permission);
});

it("停用账号、离任及重新任命后，原授权与预览均不复活", async () => {
  const f = await setup();
  const subject = f.user("家庭接收者");
  const id = f.profile(subject), receiver = f.session(subject).actor;
  const draft = { scope: "family", permittedUse: "site-family", targets: ["account:" + subject] };
  await f.publish(draft);
  const { seriesId } = f.rights(receiver, id).packs[0];
  const pending = await f.preview({ ...second.sheet, ...draft, seriesId });
  f.db.prepare("UPDATE users SET disabled_at=? WHERE id=?").run(f.s.getNow().toISOString(), subject);
  f.db.prepare("UPDATE users SET disabled_at=NULL WHERE id=?").run(subject);
  expect(f.rights(receiver, id).packs).toEqual([]);
  await f.upload(pending.previewId, second.body, 409);
  expect(await f.preview(draft)).toMatchObject({ action: "unchanged" });
  await f.publish();
  f.db.prepare("UPDATE users SET role='member' WHERE id=?").run(f.admin);
  f.db.prepare("UPDATE users SET role='admin' WHERE id=?").run(f.admin);
  expect(f.rights().packs).toEqual([]);
  expect((await f.get()).releases.map((r: { status: string }) => r.status)).toEqual(["revoked", "revoked"]);
});

it("短包原件损坏时不以同内容免传或另授权，撤回清理不要求可播放", async () => {
  const f = await setup();
  const published = await f.publish();
  const pack = f.rights().packs[0];
  const file = join(f.s.ctx.config.dataDir, "private-voices", f.copies()[0]);
  const changed = Buffer.from(sample.body);
  changed[changed.length - 1] ^= 1;
  writeFileSync(file, changed);
  expect(() => readVoicePack(f.s.ctx, pack)).toThrow();
  await f.preview({}, 409);
  await f.preview({ renew: ["self"] }, 409);
  await f.change(published.releaseId, "revoke");
  await f.change(published.releaseId, "delete");
  expect(existsSync(file)).toBe(false);
});

it("021 升级不改变原讲解，短包须独立授权，重跑迁移不重复建库", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("PRAGMA foreign_keys=OFF; CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,name TEXT,applied_at TEXT)");
    for (const m of MIGRATIONS.filter(m => m.version <= 21)) {
      db.exec(m.sql);
      db.prepare("INSERT INTO schema_migrations VALUES (?,?,?)").run(m.version, m.name, "2026-11-01");
    }
    db.exec("PRAGMA foreign_keys=ON");
    const author = newId();
    db.prepare("INSERT INTO users VALUES (?, '样例', 'x', 'admin', '2026-11-01', NULL)").run(author);
    db.prepare(`INSERT INTO voice_releases(id,author_id,scope,status,revision,digest,choices,edit,updated_at)
      VALUES (?,?,'self','active',?,'old','[]',?,'2026-11-01')`).run(newId(), author, newId(), newId());
    const before = db.prepare("SELECT * FROM voice_releases").all();
    runMigrations(db);
    runMigrations(db);
    expect(db.prepare("SELECT * FROM voice_releases").all()).toEqual(before);
    expect(db.prepare("SELECT * FROM voice_pack_releases").all()).toEqual([]);
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally { db.close(); }
});

async function pairedFixture(f: Awaited<ReturnType<typeof setup>>) {
  await f.publish({ sourceKind: "recorded", sourceStatement: sourceStatements.recorded });
  await publishVoice(f.s, f.cookie);
  const pack = f.rights().packs[0];
  const long = f.db.prepare("SELECT * FROM voice_releases").get()!;
  f.db.prepare("INSERT INTO voice_pairings VALUES (?,?,?,?,?,?,?,?,?,?)")
    .run(newId(), f.admin, String(long.id), String(long.revision), String(long.digest), pack.contentId,
      pack.compatId, pack.revision, "fixture.pair", f.s.getNow().toISOString());
  return pack;
}

it.each(["short", "long"])("任一修订撤回只清理对应同声标识及本侧许可（%s）", async side => {
  const f = await setup();
  await pairedFixture(f);
  if (side === "short") {
    await f.change((await f.get()).releases[0].id, "revoke");
    expect(f.db.prepare("SELECT 1 FROM voice_grants").get()).toBeDefined();
  } else {
    await publishVoice(f.s, f.cookie);
    expect(f.rights().packs).toHaveLength(1);
  }
  expect(f.db.prepare("SELECT 1 FROM voice_pairings").get()).toBeUndefined();
});

it("加密备份和同机恢复不携带短包、许可、凭据、同声关联或旧站点代次", async () => {
  const f = await setup(true);
  const pack = await pairedFixture(f);
  const site = String(f.db.prepare("SELECT value FROM voice_epochs WHERE key='site'").get()!.value);
  const backup = await exportEncryptedBackup(f.db, "only-in-test", { scrypt: FAST_SCRYPT, now: f.s.getNow() });
  const { sqliteBytes } = await decryptAndVerifyBackup(backup.buffer, "only-in-test");
  for (const marker of [pack.contentId, pack.permission, pack.revision, pack.seriesId, site, "fixture.pair", sample.sheet.sourceRef])
    expect(sqliteBytes.includes(marker)).toBe(false);
  f.s.ctx.restoreSqliteBytes(sqliteBytes);
  const restored = f.s.ctx.getDb();
  for (const name of ["voice_pack_grants", "voice_pack_series", "voice_pack_releases", "voice_pairings", "voice_pack_receipts"])
    expect(restored.prepare("SELECT 1 FROM " + name).get()).toBeUndefined();
  expect(restored.prepare("SELECT value FROM voice_epochs WHERE key='site'").get()?.value).not.toBe(site);
  expect(f.rights().allowedPermissions).toEqual([]);
  expect(() => readVoicePack(f.s.ctx, pack)).toThrow();
});

it("恢复中断换回旧库也撤销授权，保留最高序号和已撤回记录供清理", async () => {
  const f = await setup();
  await pairedFixture(f);
  const original = join(f.s.tempDir, "short-before.sqlite");
  f.db.exec("VACUUM INTO '" + original.replaceAll("'", "''") + "'");
  renameSync(original, original + ".pre-restore-interrupted.bak");
  expect(recoverInterruptedRestore(original)).toBe(true);
  const restored = openDatabase(original);
  try {
    expect(restored.prepare("SELECT highest FROM voice_pack_series").get()?.highest).toBe(1);
    expect(restored.prepare("SELECT status FROM voice_pack_releases").get()?.status).toBe("revoked");
    for (const name of ["voice_pack_grants", "voice_pairings", "voice_pack_receipts"])
      expect(restored.prepare("SELECT 1 FROM " + name).get()).toBeUndefined();
  } finally { restored.close(); }
});

it("异步读取前后都核授权。期间撤回、迟到的换版请求不补发，长讲解编辑独立", async () => {
  const f = await setup();
  const { previewId } = await f.preview();
  await publishVoice(f.s, f.cookie);
  const first = await f.upload(previewId);
  const { seriesId } = f.rights().packs[0];
  const update = await f.preview({ ...second.sheet, seriesId });
  let started!: () => void, release!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  const body = new ReadableStream({
    async pull(controller) {
      started();
      await resume;
      controller.enqueue(second.body);
      controller.close();
    },
  }, { highWaterMark: 0 });
  const post = {
    method: "POST", body, duplex: "half" as const, headers: {
      Cookie: f.cookie, Origin: "http://localhost", "X-YangXia-CSRF": "1", "Content-Type": "application/octet-stream",
      "X-YangXia-Session": String(f.db.prepare("SELECT id FROM auth_sessions WHERE token_hash=?")
        .get(sha256Hex(f.cookie.split("=")[1]))!.id), "X-YangXia-Preview": update.previewId,
    },
  };
  const pending = f.s.app.request(new Request("http://localhost" + base + "/publish", post));
  await ready;
  await f.change(first.releaseId, "revoke");
  release();
  expect((await pending).status).toBe(409);
  expect(f.rights().allowedPermissions).toEqual([]);
  expect(f.copies()).toHaveLength(1);
  expect(f.db.prepare("SELECT 1 FROM voice_grants").get()).toBeDefined();
});

it("同号不可换原件，停止或撤回后不能重启。独立核定的相同文件重新发布不复用原许可", async () => {
  const f = await setup();
  const previous = await f.publish();
  const pack = f.rights().packs[0];
  expect(() => f.db.exec("UPDATE voice_pack_releases SET content_id='changed'")).toThrow(/immutable/);
  expect(() => f.db.exec("UPDATE voice_pack_series SET highest=highest-1")).toThrow(/sequence/);
  await f.change(previous.releaseId, "stop");
  expect(() => f.db.exec("UPDATE voice_pack_releases SET status='active'")).toThrow(/reopen/);
  await f.change(previous.releaseId, "revoke");
  expect(() => f.db.exec("UPDATE voice_pack_releases SET status='stopped'")).toThrow(/reopen/);
  await f.publish({ seriesId: pack.seriesId });
  const active = f.rights().packs[0];
  expect(active.permission).not.toBe(pack.permission);
  expect(active.revision).not.toBe(pack.revision);
  expect(f.copies()).toHaveLength(1);
  await f.change(previous.releaseId, "delete");
  expect(readVoicePack(f.s.ctx, active).equals(sample.body)).toBe(true);
});

it("声明前代关系需单独核定，不能引用自己。回执可跨预览超时回读，但不可无限重试", async () => {
  const f = await setup();
  await f.preview({ supersedes: sample.sheet.contentId }, 409);
  const prior = await f.preview();
  f.s.setNow(new Date(f.s.getNow().getTime() + 10 * 60_000));
  await f.upload(prior.previewId, sample.body, 409);
  const p = await f.preview({ supersedes: second.sheet.contentId });
  const result = await f.upload(p.previewId);
  expect(f.rights().packs[0].supersedes).toBe(second.sheet.contentId);
  expect(await f.send("receipt", { previewId: p.previewId })).toEqual(result);
  f.s.setNow(new Date(f.s.getNow().getTime() + 10 * 60_000));
  await f.send("receipt", { previewId: p.previewId }, 409);
  await f.upload(p.previewId, sample.body, 409);
  expect(f.rights().packs).toHaveLength(1);
});

const stopEvidence = { approved: true, reason: "pronunciation", evidence: "review-321" };
it("按已核内容永久停用同范围所有别名，旧预览、换音色、回滚和删后重传均不能复活", async () => {
  const f = await setup();
  const one = await f.publish();
  const original = f.rights().packs[0];
  const alias = syntheticPack();
  const n = alias.body.readUInt32BE(0);
  const index = Buffer.from(JSON.stringify({
    ...JSON.parse(alias.body.subarray(4, n + 4).toString()), timbre: "female",
  }));
  const header = Buffer.alloc(4);
  header.writeUInt32BE(index.length);
  const two = await f.publish({ timbre: "female", sourceRef: "alternate", manifestSha256: sha256Hex(index) },
    Buffer.concat([header, index, alias.body.subarray(4 + n)]));
  await f.change(two.releaseId, "stop");
  const unrelated = await f.publish({ ...second.sheet, sourceRef: "different" }, second.body);
  const pending = await f.preview({ sourceRef: "pending" });
  const state = await f.get();
  const input = { ...stopEvidence, id: one.releaseId, version: state.version };
  expect(state.releases.find((r: { id: string }) => r.id === one.releaseId)).toMatchObject({
    blocked: false, blockCount: 2, canBlock: true,
  });
  await f.send("block", { ...input, contentId: sample.sheet.contentId }, 400);
  await f.send("block", { ...input, approved: false }, 400);
  await f.send("block", { ...input, evidence: "" }, 400);
  await f.send("block", { ...input, reason: "another" }, 400);
  await f.send("block", { ...input, version: "0".repeat(64) }, 409);
  expect(f.rights().blockedContentIds).toEqual([]);
  await f.send("block", input);
  expect(f.rights().blockedContentIds).toEqual([original.contentId]);
  expect(f.rights().packs.map(p => p.contentId)).toEqual([second.sheet.contentId]);
  expect(f.rights().allowedPermissions).not.toContain(original.permission);
  expect(() => readVoicePack(f.s.ctx, original)).toThrow();
  const result = await f.get();
  expect(result.blockedIds).toEqual([one.releaseId]);
  expect(result.releases.filter((r: { blocked: boolean }) => r.blocked)).toHaveLength(2);
  expect(JSON.stringify(result)).not.toContain(stopEvidence.evidence);
  expect(JSON.stringify(f.rights())).not.toContain(stopEvidence.evidence);
  for (const r of result.releases) {
    if (r.id === unrelated.releaseId) expect(r.status).toBe("active");
    else expect(r).toMatchObject({ status: "revoked", blocked: true, canBlock: false });
  }
  await f.send("block", input, 409);
  await f.upload(pending.previewId, sample.body, 409);
  await f.preview({ seriesId: original.seriesId, rollbackOf: one.releaseId }, 409);
  await f.change(one.releaseId, "delete");
  await f.change(two.releaseId, "delete");
  await f.preview({ sourceRef: "new-source", timbre: "female" }, 409);
  expect(f.rights().blockedContentIds).toEqual([original.contentId]);
  expect((await f.get()).blockedIds).toEqual([one.releaseId]);
});

it("单版撤回不阻止内置或其他版本，随后按内容停用只告知原收件账号与设备", async () => {
  const f = await setup();
  const member = f.user("已授权"), hidden = f.user("无授权");
  const pid = f.profile(f.admin, member), otherId = f.profile(hidden);
  const receiver = f.session(member).actor, outsider = f.session(hidden).actor;
  const bound = f.session(f.admin, "mobile_bound", pid).actor;
  const otherAdmin = f.session(f.user("协管人", true), "web").cookie;
  const before = await f.get(otherAdmin);
  const personal = await f.publish();
  expect(await f.get(otherAdmin)).toEqual(before);
  await f.send("block", { ...stopEvidence, id: personal.releaseId, version: before.version }, 409, otherAdmin);
  const family = { scope: "family", permittedUse: "site-family",
    targets: ["managed:" + pid + ":" + member, "device:" + bound.sessionId] };
  const one = await f.publish(family);
  const two = await f.publish({ ...family, sourceRef: "copy" });
  await f.change(one.releaseId, "revoke");
  expect(f.rights(receiver, pid).blockedContentIds).toEqual([]);
  expect(f.rights(receiver, pid).packs).toHaveLength(1);
  const current = await f.get(otherAdmin);
  expect(current.releases[0]).toMatchObject({ id: two.releaseId, blockCount: 1, canBlock: true });
  const input = { ...stopEvidence, id: two.releaseId, version: current.version, reason: "rights" };
  await f.send("block", input, 200, otherAdmin);
  expect(await f.get(otherAdmin)).toMatchObject({ releases: [], blockedIds: [two.releaseId] });
  expect(f.rights(receiver, pid).blockedContentIds).toEqual([sample.sheet.contentId]);
  expect(f.rights(bound, pid).blockedContentIds).toEqual([sample.sheet.contentId]);
  expect(f.rights(f.session(f.admin, "mobile_bound", pid).actor, pid).blockedContentIds).toEqual([]);
  expect(f.rights(outsider, otherId).blockedContentIds).toEqual([]);
  expect(f.rights().blockedContentIds).toEqual([]);
  expect(f.rights().packs).toHaveLength(1);
  await f.preview({ ...family, sourceRef: "other" }, 409);
  f.db.prepare("UPDATE profiles SET grant_id=? WHERE id=?").run(newId(), pid);
  expect(f.rights(receiver, pid).blockedContentIds).toEqual([]);
  expect(f.rights(bound, pid).blockedContentIds).toEqual([]);
});

it("撤回后按内容停用仍通知原档案，权限更新和其他个人档案不继承", async () => {
  const f = await setup();
  const { releaseId } = await f.publish();
  await f.change(releaseId, "revoke");
  expect(f.rights().blockedContentIds).toEqual([]);
  await f.send("block", { ...stopEvidence, id: releaseId, version: (await f.get()).version });
  expect(f.rights().blockedContentIds).toEqual([sample.sheet.contentId]);
  expect(f.rights(f.mobile.actor, f.profile(f.admin, f.user("代管者"))).blockedContentIds).toEqual([]);
  expect(f.rights(f.session(f.admin).actor).blockedContentIds).toEqual([sample.sheet.contentId]);
  f.db.prepare("UPDATE profiles SET withdraw_requested_at=? WHERE id=?").run(f.s.getNow().toISOString(), f.id);
  expect(f.rights().blockedContentIds).toEqual([]);
  expect(f.db.prepare("SELECT * FROM voice_pack_recipients").all()).toEqual([]);
});

it("022 升级留住当时真实授权，重复迁移无副作用，已撤回旧版不猜测受众", async () => {
  const f = await setup();
  const { releaseId } = await f.publish();
  const original = f.rights().packs[0];
  const db = f.db;
  // 等价还原升级前的 022 关系，不造接收人。
  db.exec(`DROP TRIGGER record_voice_pack_recipient; DROP TRIGGER drop_voice_pack_recipients;
    DROP TRIGGER forget_bound_recipients; DROP TRIGGER reject_blocked_voice_pack;
    DROP TABLE voice_pack_blocks; DROP TABLE voice_pack_recipients;
    DELETE FROM schema_migrations WHERE version=23`);
  runMigrations(db);
  runMigrations(db);
  expect(f.rights().packs[0]).toEqual(original);
  expect(db.prepare("SELECT count(*) n FROM voice_pack_recipients").get()?.n).toBe(1);
  expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  await f.send("block", { ...stopEvidence, id: releaseId, version: (await f.get()).version });
  expect(f.rights().blockedContentIds).toEqual([original.contentId]);
  expect(f.rights().packs).toEqual([]);
});

it("同机恢复旧备份保留后续内容停用，不把停用依据或已收对象转到通用备份", async () => {
  const f = await setup(true);
  const { releaseId } = await f.publish();
  const before = await exportEncryptedBackup(f.db, "only-in-test", { scrypt: FAST_SCRYPT, now: f.s.getNow() });
  await f.send("block", { ...stopEvidence, id: releaseId, version: (await f.get()).version });
  const after = await exportEncryptedBackup(f.db, "only-in-test", { scrypt: FAST_SCRYPT, now: f.s.getNow() });
  const candidate = await decryptAndVerifyBackup(after.buffer, "only-in-test");
  for (const marker of [sample.sheet.contentId, releaseId, stopEvidence.evidence]) expect(candidate.sqliteBytes.includes(marker)).toBe(false);
  const old = await decryptAndVerifyBackup(before.buffer, "only-in-test");
  f.s.ctx.restoreSqliteBytes(old.sqliteBytes);
  const db = f.s.ctx.getDb();
  expect(db.prepare("SELECT count(*) n FROM voice_pack_grants").get()?.n).toBe(0);
  expect(db.prepare("SELECT release_id FROM voice_pack_blocks").get()?.release_id).toBe(releaseId);
  expect(db.prepare("SELECT count(*) n FROM voice_pack_recipients").get()?.n).toBe(1);
  expect(f.rights().blockedContentIds).toEqual([]);
  const { sessionId } = createSession(db, { userId: f.admin, kind: "mobile_account", boundProfileId: null, now: f.s.getNow() });
  expect(f.rights({ ...f.mobile.actor, sessionId }).blockedContentIds).toEqual([sample.sheet.contentId]);
});

it("同一家庭跨发布人停用，默认与同声失效，保留其他范围及独立长稿，不给旁人透露私域", async () => {
  const f = await setup();
  await pairedFixture(f);
  const oldGrant = f.rights().packs[0];
  const personalId = (await f.get()).releases[0].id;
  const other = f.session(f.user("同站协管", true), "web").cookie;
  const family = { scope: "family", permittedUse: "site-family", targets: ["account:" + f.admin] };
  const first = await f.publish(family);
  const draft = await f.send("preview", { ...family, ...sample.sheet, permittedUse: "site-family",
    version: (await f.get(other)).version, approved: true }, 200, other);
  const second = await f.upload(draft.previewId, sample.body, 200, other);
  await f.change(first.releaseId, "default");
  const current = await f.get(other);
  expect(current.releases.map((r: { blockCount: number }) => r.blockCount)).toEqual([2, 2]);
  expect(f.rights().packs).toHaveLength(3);
  await f.send("block", { ...stopEvidence, version: current.version, id: first.releaseId }, 200, other);
  expect(f.db.prepare("SELECT 1 FROM voice_epochs WHERE key='pack-default'").get()).toBeUndefined();
  expect(f.db.prepare("SELECT status FROM voice_pack_releases WHERE id=?").get(second.releaseId)?.status).toBe("revoked");
  expect(f.db.prepare("SELECT status FROM voice_pack_releases WHERE id=?").get(personalId)?.status).toBe("active");
  // 同一实际收件人不能借另一个同物许可取件，但原私人目录对协管不可见。
  expect(f.rights().packs).toEqual([]);
  expect(() => readVoicePack(f.s.ctx, oldGrant)).toThrow();
  expect((await f.get(other)).releases.some((r: { id: string }) => r.id === personalId)).toBe(false);
  await f.send("block", { ...stopEvidence, id: personalId, version: (await f.get()).version });
  expect(f.db.prepare("SELECT 1 FROM voice_pairings").get()).toBeUndefined();
  expect(f.db.prepare("SELECT 1 FROM voice_grants").get()).toBeDefined();
  expect(f.rights().blockedContentIds).toEqual([sample.sheet.contentId]);
});

it("恢复中断时换回原库，已停内容和受影响对象仍在且不保留播放授权", async () => {
  const f = await setup();
  const { releaseId } = await f.publish();
  await f.send("block", { ...stopEvidence, id: releaseId, version: (await f.get()).version });
  const dbPath = join(f.s.tempDir, "after-stop.sqlite");
  const path = dbPath + ".pre-restore-staged.bak";
  f.db.exec("VACUUM INTO '" + path.replaceAll("'", "''") + "'");
  expect(recoverInterruptedRestore(dbPath)).toBe(true);
  const restored = openDatabase(dbPath);
  try {
    expect(restored.prepare("SELECT release_id FROM voice_pack_blocks").get()?.release_id).toBe(releaseId);
    expect(restored.prepare("SELECT count(*) n FROM voice_pack_recipients").get()?.n).toBe(1);
    expect(restored.prepare("SELECT 1 FROM voice_pack_grants").get()).toBeUndefined();
    expect(restored.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally { restored.close(); }
});
