import { DatabaseSync } from "node:sqlite";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openDatabase } from "../src/db/database.ts";
import { afterEach, expect, it, vi } from "vitest";
import { gzipSync } from "node:zlib";
import { createSession } from "../src/auth/middleware.ts";
import type { AuthActor, SessionKind } from "../src/auth/permissions.ts";
import { atomicStageRestoreSqliteFile, decryptAndVerifyBackup, exportEncryptedBackup, recoverInterruptedRestore, runAutoBackup } from "../src/backup/backup.ts";
import { newId, sha256Hex } from "../src/crypto/tokens.ts";
import { stepDownAdmin } from "../src/domain/admin-handover.ts";
import { verifyOwnership } from "../src/domain/ownership-ledger.ts";
import { allowedVoicePermissions, resolveVoice } from "../src/domain/voice-store.ts";
import { createTestServer, FAST_SCRYPT, type TestServerHandle } from "./helpers.ts";
import { publishVoice, syntheticVoice } from "./voice-fixture.ts";

// 只观察实际交给压缩器的快照，不改变压缩过程。不能只在恢复端已清理后检查。
vi.mock("node:zlib", async importOriginal => {
  const real = await importOriginal<typeof import("node:zlib")>();
  return { ...real, gzipSync: vi.fn(real.gzipSync) };
});

const base = "/api/admin/voices";
let srv: TestServerHandle;
afterEach(() => srv?.cleanup());

async function setup(fileBackedDb = false) {
  const s = srv = await createTestServer({fileBackedDb});
  const db = s.ctx.getDb();
  const now = s.getNow().toISOString();
  function user(name: string, admin = false) {
    const id = newId();
    db.prepare("INSERT INTO users (id,username,password_hash,role,created_at) VALUES (?,?,'x',?,?)")
      .run(id, name, admin ? "admin" : "member", now);
    return id;
  }
  function profile(owner: string, managed?: string, code = "保密档案") {
    const id = newId();
    db.prepare(`INSERT INTO profiles
      (id,code,owner_user_id,is_managed,member_user_id,profile_json,created_at,updated_at)
      VALUES (?,?,?,?,?,'{"age":"a18"}',?,?)`).run(id, code, owner, managed ? 1 : 0, managed ?? null, now, now);
    return id;
  }
  function session(userId: string, kind: SessionKind = "mobile_account", binding?: string) {
    const {token,sessionId} = createSession(db, {userId,kind,boundProfileId:binding,now:s.getNow()});
    const {role,username} = db.prepare("SELECT role,username FROM users WHERE id=?").get(userId)!;
    const actor = {userId,role,username,sessionId,sessionKind:kind,boundProfileId:binding ?? null,viaCookie:false} as AuthActor;
    return { actor, token, cookie:"yx_session="+token };
  }
  const admin = user("录制者", true);
  const {cookie} = session(admin,"web");
  const post = { cookie, csrf:true, origin:"http://localhost", method:"POST" };
  const get = async (who = cookie) => {
    const res = await s.req(base, {cookie:who});
    expect(res.status).toBe(200);
    return res.json();
  };
  const send = async (path: string, data: object, status = 200, who = cookie) => {
    const res = await s.req(base + "/" + path, {
      ...post, cookie:who, headers:{"Content-Type":"application/json"}, body:JSON.stringify(data),
    });
    expect(res.status, await res.clone().text()).toBe(status);
    return res.json();
  };
  const upload = (id:string, data = syntheticVoice(), who = cookie) => s.req(base+"/publish", {
    ...post,cookie:who,headers:{"Content-Type":"audio/wav","X-YangXia-Preview":id},body:data,
  });
  const change = async (action: string, status = 200, who = cookie) => {
    const info = await get(who);
    return send("change", { action, id:info.releases[0].id, version:info.version }, status, who);
  };
  const select = async (targets: string[], renew?: string[]) => {
    const state = await get();
    return (await send("preview", {
      version:state.version,scope:"family",approved:true,targets,renew,releaseId:state.releases[0]?.id,
    })).previewId;
  };
  const resolve = (a: AuthActor,p: string) => resolveVoice(s.ctx,a,p);
  return { s, admin, db, cookie, user, profile, session, get, send, upload, select, resolve, change };
}

it("账号可为空。发布前新建档案、换录音或改别人均不扩大原范围，撤回后再确认也不复活", async () => {
  const f = await setup();
  const a = f.user("甲"), b = f.user("乙");
  const actor = f.session(a).actor;
  const target = "account:"+a, others = [target,"account:"+b];
  const preview = await f.select([target]);
  const id = f.profile(a);
  expect((await f.upload(preview)).ok).toBe(true);
  expect(f.resolve(actor,id)).toBeNull();
  await publishVoice(f.s,f.cookie,others);
  expect(f.resolve(actor,id)).toBeNull();
  await f.send("scope",{previewId:await f.select(others,[target])});
  const current = f.resolve(actor,id)!;
  expect(current.until).toBe(f.s.getNow().getTime()+7*86400000);
  const visible = await f.get();
  expect(JSON.stringify(visible)).not.toContain(id);
  expect(JSON.stringify(visible)).not.toContain("保密档案");
  f.db.prepare("UPDATE profiles SET withdraw_requested_at=? WHERE id=?").run(f.s.getNow().toISOString(),id);
  f.db.prepare("UPDATE profiles SET withdraw_requested_at=NULL WHERE id=?").run(id);
  expect(f.resolve(actor,id)).toBeNull();
  expect(await f.get()).toEqual(visible);
  await publishVoice(f.s,f.cookie,others);
  expect(f.resolve(actor,id)).toBeNull();
  await f.send("scope",{previewId:await f.select([target],[target])});
  expect(f.resolve(actor,id)!.permission).not.toBe(current.permission);
  f.db.prepare("DELETE FROM profiles WHERE id=?").run(id);
  const later = f.profile(a);
  await publishVoice(f.s,f.cookie,others);
  expect(f.resolve(actor,later)).toBeNull();
});

it("管理权限不代替本人，绑定限定单个会话。没有授权时网页管理员也收不到别人的声音", async () => {
  const f = await setup();
  const subject = f.user("家庭成员"), secondAdmin = f.user("代理", true);
  const id = f.profile(f.admin, subject);
  const member = f.session(subject).actor, admin = f.session(f.admin).actor;
  const paired = f.session(f.admin, "mobile_bound", id).actor, other = f.session(f.admin, "mobile_bound",id).actor;
  const otherCookie = f.session(secondAdmin, "web").cookie;
  const managed = "managed:"+id+":"+subject, device = "device:"+paired.sessionId;
  await publishVoice(f.s,f.cookie,["account:"+subject]);
  expect(f.resolve(member,id)).toBeNull();
  await f.send("scope",{previewId:await f.select([managed,device])});
  expect(f.resolve(member,id)).toBeTruthy();
  expect(f.resolve(admin,id)).toBeNull();
  expect(f.resolve(f.session(secondAdmin).actor,id)).toBeNull();
  expect(f.resolve(paired,id)).toBeTruthy();
  expect(f.resolve(other,id)).toBeNull();
  const expiry = f.s.getNow().getTime()+500;
  f.db.prepare("UPDATE auth_sessions SET expires_at=? WHERE id=?").run(new Date(expiry).toISOString(),paired.sessionId);
  expect(f.resolve(paired,id)?.until).toBe(expiry);
  const due = await f.select([device]);
  f.s.setNow(new Date(expiry));
  expect((await f.upload(due)).status).toBe(409);
  expect(f.resolve(paired,id)).toBeNull();
  expect((await f.get(otherCookie)).releases[0]).toMatchObject({mine:false,targets:[]});
  await f.change("stop",409,otherCookie);
  await f.change("revoke",200,otherCookie);
  expect(f.resolve(member,id)).toBeNull();
  expect((await f.get(otherCookie)).releases).toEqual([]);
});

it("仅自己优先，普通换声保留原许可。停止默认不续期，撤回再删除，两个范围互不覆盖", async () => {
  const f = await setup();
  const id = f.profile(f.admin), {actor,token} = f.session(f.admin);
  const other = f.session(f.user("另一位管理员", true),"web");
  expect((await f.s.req(base,{token})).status).toBe(403);
  await publishVoice(f.s,f.cookie);
  const mine = f.resolve(actor,id)!;
  expect((await f.get(other.cookie)).releases).toEqual([]);
  expect(sha256Hex(readFileSync(mine.path))).toBe(mine.digest);
  await publishVoice(f.s,f.cookie);
  const newer = f.resolve(actor,id)!;
  expect(newer.permission).toBe(mine.permission);
  expect(newer.revision).not.toBe(mine.revision);
  expect(existsSync(mine.path)).toBe(false);
  await f.change("delete",409);
  await publishVoice(f.s,f.cookie,["account:"+f.admin]);
  expect(f.resolve(actor,id)?.revision).toBe(newer.revision);
  const state = await f.get();
  const release = state.releases.find((r:{scope:string}) => r.scope==="self");
  const own = async (action:string) =>
    f.send("change",{id:release.id,version:(await f.get()).version,action});
  await own("stop");
  expect(f.resolve(actor,id)?.revision).not.toBe(newer.revision);
  expect(allowedVoicePermissions(f.s.ctx, actor,id)).toContain(newer.permission);
  await own("revoke");
  expect(allowedVoicePermissions(f.s.ctx, actor,id)).not.toContain(newer.permission);
  await own("delete");
  expect(existsSync(newer.path)).toBe(false);
});

it.each(["self", "family"])("停止后旧预览和旧编号都不能恢复录音，重新添加同音色另发许可（%s）", async scope => {
  const f = await setup();
  const recipient = scope === "self" ? f.admin : f.user("接收者");
  const id = f.profile(recipient);
  const { actor } = f.session(recipient);
  const targets = scope === "self" ? [] : ["account:" + recipient];
  const draft = { approved: true, scope, targets, timbre: "male", scriptId: "T022-r1" };
  const add = async (version: string) => {
    const { previewId } = await f.send("preview", { ...draft, version });
    const response = await f.upload(previewId);
    expect(response.status).toBe(200);
    return response.json();
  };
  const original = await add((await f.get()).version);
  const old = f.resolve(actor, id)!;
  const replace = { ...draft, releaseId: original.releaseId, version: original.version };
  const pending = await f.send("preview", replace);
  await f.change("stop");
  const stopped = await f.get();
  expect((await f.upload(pending.previewId)).status).toBe(409);
  await f.send("preview", { ...replace, version: stopped.version }, 409);
  expect(f.resolve(actor, id)).toBeNull();
  const added = await add(stopped.version);
  const active = f.resolve(actor, id)!;
  expect(added.releaseId).not.toBe(original.releaseId);
  expect(active.permission).not.toBe(old.permission);
  expect(allowedVoicePermissions(f.s.ctx, actor, id)).toContain(old.permission);
  await f.send("change", { action: "revoke", id: original.releaseId, version: added.version });
  expect(allowedVoicePermissions(f.s.ctx, actor, id)).toEqual([active.permission]);
});

it("发布仅接受明确的本人授权、同会话及完整规范稿，重试不重复发布，过期或冲突不覆盖", async () => {
  const f = await setup();
  const a = f.user("甲"), targets = ["account:"+a];
  const data = {version:(await f.get()).version,scope:"family",targets};
  await f.send("preview",data,400);
  await f.send("preview",{...data,approved:false},400);
  await f.send("preview",{...data,approved:true,targets:[]},409);
  const p = await f.select(targets), earlier = await f.select(targets);
  expect((await f.upload(p,syntheticVoice(),f.session(f.admin,"web").cookie)).status).toBe(409);
  const invalid = syntheticVoice();
  invalid.fill(0,62 + 35*88200,62 + 40*88200);
  const rejected = await f.upload(p,invalid);
  expect(rejected.status).toBe(400);
  expect((await rejected.json()).message).toContain("第 5 段");
  expect((await f.upload(p,invalid.slice(10))).status).toBe(400);
  expect((await f.upload(p,new Uint8Array(invalid.length+1))).status).toBe(400);
  expect((await f.upload(p)).ok).toBe(true);
  const state = await f.get();
  expect((await f.upload(p)).ok).toBe(true);
  expect((await f.upload(earlier)).status).toBe(409);
  expect(await f.get()).toEqual(state);
  const later = await f.select(targets);
  f.s.setNow(new Date(f.s.getNow().getTime()+10*60000));
  expect((await f.upload(later)).status).toBe(409);
});

it("账号停用和管理员离任切断许可，恢复账号不能自动重新开放", async () => {
  const f = await setup();
  const subject = f.user("甲"), target = "account:"+subject, id = f.profile(subject);
  const a = f.session(subject).actor;
  await publishVoice(f.s,f.cookie,[target]);
  const old = f.resolve(a,id)!;
  const stale = await f.select([target]);
  f.db.prepare("UPDATE users SET disabled_at='停用' WHERE id=?").run(subject);
  expect(f.resolve(a,id)).toBeNull();
  f.db.prepare("UPDATE users SET disabled_at=NULL WHERE id=?").run(subject);
  expect((await f.upload(stale)).status).toBe(409);
  expect(f.resolve(a,id)).toBeNull();
  await f.send("scope",{previewId:await f.select([target],[target])});
  expect(f.resolve(a,id)!.permission).not.toBe(old.permission);
  f.db.prepare("UPDATE users SET role='member' WHERE id=?").run(f.admin);
  f.db.prepare("UPDATE users SET role='admin' WHERE id=?").run(f.admin);
  expect(f.resolve(a,id)).toBeNull();
});

it("发布回执固定本次写入的编号和版本。丢回执只查询，不借后续变更推进或恢复授权", async () => {
  const f = await setup();
  const member = f.user("甲");
  const targets = ["account:" + member];
  const previewId = await f.select(targets);
  const receipt = (id: string, status = 200, cookie = f.cookie) => f.send("receipt", { previewId: id }, status, cookie);
  await receipt(previewId, 409);
  await receipt(newId(), 409);
  expect((await f.get()).releases).toEqual([]);
  const response = await f.upload(previewId);
  const state = await f.get();
  const first = { ok: true, releaseId: state.releases[0].id, version: state.version };
  expect(await response.json()).toEqual(first);
  expect(await receipt(previewId)).toEqual(first);
  await receipt(previewId, 409, f.session(f.admin, "web").cookie);
  const second = await f.send("preview", { approved:true, scope:"family", targets, timbre:"male", version:first.version });
  const scope = await f.select(targets);
  await f.send("scope", { previewId: scope });
  await receipt(scope, 409);
  await f.change("revoke");
  const after = await f.get();
  expect(after.version).not.toBe(first.version);
  expect(await receipt(previewId)).toEqual(first);
  expect(await (await f.upload(previewId)).json()).toEqual(first);
  expect((await f.upload(second.previewId)).status).toBe(409);
  await f.send("preview", { approved:true, scope:"family", targets, timbre:"male", version:first.version }, 409);
  expect(await f.get()).toEqual(after);
  f.s.setNow(new Date(f.s.getNow().getTime() + 10 * 60_000));
  await receipt(previewId, 409);
});

it.each(["self", "family"])("发布、撤回并删除后即使列表相同也不能再用旧预览（%s）", async scope => {
  const f = await setup();
  const other = f.session(f.user("同管", true), "web").cookie;
  const targets = scope === "self" ? [] : ["account:" + f.admin];
  const initial = await f.get();
  const observed = await f.get(other);
  const draft = { approved:true, scope, targets, version:initial.version };
  const { previewId } = await f.send("preview", draft);
  await publishVoice(f.s, f.cookie, scope === "self" ? undefined : targets);
  await f.change("revoke");
  await f.change("delete");
  const current = await f.get();
  expect(current.releases).toEqual([]);
  expect(current.version).not.toBe(initial.version);
  expect((await f.upload(previewId)).status).toBe(409);
  await f.send("preview", draft, 409);
  if (scope === "self") expect(await f.get(other)).toEqual(observed);
  else expect((await f.get(other)).version).not.toBe(observed.version);
});

it("版本只跟随可见的接收对象变化，独立档案不出现在其他管理员的版本里", async () => {
  const f = await setup();
  const member = f.user("家庭成员");
  const managed = f.user("代管成员");
  const first = await f.get();
  const draft = { approved:true, scope:"family", targets:["account:" + member], version:first.version };
  const { previewId } = await f.send("preview", draft);
  const privateId = f.profile(member);
  f.session(member, "mobile_bound", privateId);
  expect(await f.get()).toEqual(first);
  f.db.prepare("UPDATE profiles SET withdraw_requested_at=? WHERE id=?").run(f.s.getNow().toISOString(), privateId);
  expect(await f.get()).toEqual(first);
  const managedId = f.profile(f.admin, managed, "可见档案");
  const next = await f.get();
  expect(next.version).not.toBe(first.version);
  await f.send("preview", draft, 409);
  expect((await f.upload(previewId)).status).toBe(409);
  f.session(f.admin, "mobile_bound", managedId);
  const device = await f.get();
  expect(device.version).not.toBe(next.version);
  f.user("新成员");
  expect((await f.get()).version).not.toBe(device.version);
});

it("仅自己发布前新增或重新关联本人的独立档案，原选择失效，另一位管理员的列表和版本不变", async () => {
  const f = await setup();
  const other = f.session(f.user("另一位管理员", true), "web").cookie;
  const observed = await f.get(other);
  const draft = { approved: true, scope: "self", targets: [], version: (await f.get()).version };
  const id = f.profile(f.admin);
  await f.send("preview", draft, 409);
  const next = await f.get();
  expect(JSON.stringify(next)).not.toContain(id);
  const { previewId } = await f.send("preview", { ...draft, version: next.version });
  f.db.prepare("UPDATE profiles SET grant_id=? WHERE id=?").run(newId(), id);
  expect((await f.upload(previewId)).status).toBe(409);
  expect((await f.get()).releases).toEqual([]);
  expect(await f.get(other)).toEqual(observed);
});

it.each(["离任", "已有 021 库的停用记录", "其他稿本仍在用"])("默认音色只随仍有效的家庭讲解保留（%s）", async scenario => {
  const f = await setup();
  const successor = f.user("接任", true);
  const { cookie } = f.session(successor, "web");
  const publish = async (who: string, setDefaultTimbre: boolean) => {
    const { previewId } = await f.send("preview", {
      version: (await f.get(who)).version, scope: "family", approved: true,
      targets: ["account:" + successor], timbre: "male", setDefaultTimbre,
    }, 200, who);
    expect((await f.upload(previewId, syntheticVoice(), who)).status).toBe(200);
  };
  await publish(f.cookie, true);
  expect((await f.get(cookie)).defaultTimbre).toBe("male");
  if (scenario === "其他稿本仍在用") {
    f.db.prepare(`INSERT INTO voice_releases(id,author_id,scope,status,script_id,timbre,revision,digest,choices,edit,updated_at)
      VALUES(?,?,'family','active','T023-r1','male',?,'synthetic','[]',?,?)`)
      .run(newId(), successor, newId(), newId(), f.s.getNow().toISOString());
  }
  if (scenario === "已有 021 库的停用记录") {
    f.db.prepare("UPDATE users SET disabled_at=? WHERE id=?").run(f.s.getNow().toISOString(), f.admin);
  } else {
    stepDownAdmin(f.db, "录制者", "接任", f.s.getNow(), f.s.tempDir);
    if (scenario === "离任") expect(f.db.prepare("SELECT value FROM voice_epochs WHERE key='default_timbre'").get()).toBeUndefined();
  }
  const expected = scenario === "其他稿本仍在用" ? "male" : "default";
  expect((await f.get(cookie)).defaultTimbre).toBe(expected);
  await publish(cookie, false);
  expect((await f.get(cookie)).defaultTimbre).toBe(expected);
});

it("家庭备份和自动备份不含授权、文件内容及修订标记，同机恢复保留旧文件也不重新开放", async () => {
  const f = await setup(true);
  const id = f.profile(f.admin), a = f.session(f.admin).actor;
  await publishVoice(f.s,f.cookie);
  const voice = f.resolve(a,id)!;
  const options = {scrypt:FAST_SCRYPT,now:f.s.getNow()};
  const pass = "synthetic-only";
  const gzip = vi.mocked(gzipSync);
  gzip.mockClear();
  const manual = await exportEncryptedBackup(f.db,pass,options);
  const auto = await runAutoBackup(f.db,f.s.ctx.config.backupDir,pass,1,options);
  const oldEpoch = f.db.prepare("SELECT value FROM voice_epochs WHERE key='site'").get()!.value;
  const markers = [voice.revision, voice.permission, voice.digest, String(oldEpoch), "T022-r1/00"];
  expect(gzip).toHaveBeenCalledTimes(2);
  for (const [raw] of gzip.mock.calls) {
    if (!Buffer.isBuffer(raw)) throw Error("未取得原始数据库快照");
    expect(raw.subarray(0, 15).toString()).toBe("SQLite format 3");
    for (const marker of markers) expect(raw.includes(marker)).toBe(false);
    const path = join(f.s.tempDir, "check-voice-snapshot.sqlite");
    writeFileSync(path, raw, {mode:0o600});
    const snapshot = new DatabaseSync(path, {readOnly:true});
    try {
      for (const table of ["voice_epochs", "voice_releases", "voice_grants"])
        expect(snapshot.prepare("SELECT COUNT(*) AS n FROM " + table).get()?.n).toBe(0);
    } finally { snapshot.close(); }
  }
  gzip.mockClear();
  for (const buffer of [manual.buffer,readFileSync(auto.filePath)]) {
    const {sqliteBytes} = await decryptAndVerifyBackup(buffer,pass);
    for (const marker of markers) expect(sqliteBytes.includes(marker)).toBe(false);
  }
  expect(f.resolve(a,id)).toEqual(voice);
  const restored = await decryptAndVerifyBackup(manual.buffer,pass);
  f.s.ctx.restoreSqliteBytes(restored.sqliteBytes);
  expect((await f.s.req(base,{cookie:f.cookie})).status).toBe(401);
  const db = f.s.ctx.getDb();
  expect(db.prepare("SELECT id FROM voice_releases").all()).toHaveLength(0);
  expect(db.prepare("SELECT permission FROM voice_grants").all()).toHaveLength(0);
  expect(db.prepare("SELECT value FROM voice_epochs WHERE key='site'").get()!.value).not.toBe(oldEpoch);
  const login = createSession(db,{userId:f.admin,kind:"mobile_account",now:f.s.getNow()});
  expect(f.resolve({...a,sessionId:login.sessionId},id)).toBeNull();
});

it("上传过程中撤回优先于替换，迟到的正文不能重新发布", async () => {
  const f = await setup();
  const member = f.user("接收者");
  const target = ["account:"+member];
  const p = f.profile(member), a = f.session(member).actor;
  await publishVoice(f.s,f.cookie,target);
  const before = f.resolve(a,p)!;
  const previewId = await f.select(target);
  const wav = syntheticVoice();
  let started!: () => void, release!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  const body = new ReadableStream({
    async pull(c) {
      started();
      await resume;
      c.enqueue(wav);
      c.close();
    },
  }, { highWaterMark:0 });
  const post = {
    method:"POST", body, duplex:"half" as const, headers:{
      Cookie:f.cookie, Origin:"http://localhost", "X-YangXia-CSRF":"1", "Content-Type":"audio/wav",
      "X-YangXia-Session": String(f.db.prepare("SELECT id FROM auth_sessions WHERE token_hash=?")
        .get(sha256Hex(f.cookie.split("=")[1]))!.id), "X-YangXia-Preview":previewId,
    }
  };
  const pending = f.s.app.request(new Request("http://localhost"+base+"/publish",post));
  await ready;
  await f.change("revoke");
  release();
  expect((await pending).status).toBe(409);
  expect(f.resolve(a,p)).toBeNull();
  expect((await f.get()).releases[0].status).toBe("revoked");
  expect(existsSync(before.path)).toBe(true);
});

it.each(["rollback","interrupted"])("备份恢复中断换回原库，旧授权仍然停用（%s）", async kind => {
  const f = await setup();
  f.profile(f.admin);
  await publishVoice(f.s,f.cookie);
  const original = join(f.s.tempDir,"prior.sqlite");
  f.db.exec("VACUUM INTO '" + original.replaceAll("'","''") + "'");
  if (kind==="rollback") {
    const staged = atomicStageRestoreSqliteFile(original, Buffer.from("临时文件"));
    staged.rollback();
  } else {
    renameSync(original,original+".pre-restore-interrupted.bak");
    expect(recoverInterruptedRestore(original)).toBe(true);
  }
  const db = openDatabase(original);
  try {
    expect(db.prepare("SELECT 1 FROM users").get()).toBeTruthy();
    expect(db.prepare("SELECT status FROM voice_releases").get()!.status).toBe("revoked");
    expect(db.prepare("SELECT 1 FROM voice_grants").get()).toBeUndefined();
  } finally { db.close(); }
});

it("还没有发布时恢复失败换回原库，原会话仍在也必须重新确认录音范围", async () => {
  const f = await setup(true);
  const targets = ["account:"+f.admin];
  const before = await f.get();
  expect(before.releases).toEqual([]);
  const pending = await f.select(targets);
  const backup = await exportEncryptedBackup(f.db,"rollback-only",{scrypt:FAST_SCRYPT});
  const {sqliteBytes} = await decryptAndVerifyBackup(backup.buffer,"rollback-only");
  // 备份以后新增交接凭据，使候选库被拒，回到相同账号、会话、站点和空发布列表。
  f.db.prepare("INSERT INTO ownership_receipts VALUES (?,NULL,NULL,NULL)").run("a".repeat(64));
  verifyOwnership(f.db, f.s.ctx.config.dataDir);
  expect(() => f.s.ctx.restoreSqliteBytes(sqliteBytes)).toThrow(/交接/);
  const current = await f.get();
  expect(current.version).not.toBe(before.version);
  expect((await f.upload(pending)).status).toBe(409);
  expect((await f.get()).releases).toEqual([]);
  expect((await f.upload(await f.select(targets))).status).toBe(200);
});
