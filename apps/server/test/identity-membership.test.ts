import { DAY_FORMAT, dateInZone, profileDayState } from "@yangxia/course-core";
import { loadProfileState } from "../src/db/bundle.ts";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { MIGRATIONS } from "../src/db/schema.ts";
import { resolveDuplicate, reviewCandidates } from "../src/domain/identity-review.ts";
import { stepDownAdmin } from "../src/domain/admin-handover.ts";
import { verifyOwnership } from "../src/domain/ownership-ledger.ts";
import { createTestServer, extractSessionCookie, makeA06Profile, makeA13Profile, makeA18HomeProfile, TEST_SETUP_CODE } from "./helpers.ts";

const cleanup: (() => void)[] = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

async function family() {
  const s = await createTestServer();
  cleanup.push(s.cleanup);
  const password = "Membership1234";
  const call = (cookie: string, path: string, body?: unknown, method = body ? "POST" : "GET") =>
    s.req("/api/" + path, { cookie, csrf: true, origin: "http://localhost", method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const owner = extractSessionCookie(await call("", "setup/init", { username: "owner", password, setupCode: TEST_SETUP_CODE }));
  const user = async (username: string, role = "member") => {
    const { user } = await (await call(owner, "admin/users", { username, password, role })).json();
    const web = extractSessionCookie(await call("", "auth/login", { username, password, kind: "web" }));
    return { id: user.id, web };
  };
  return { s, call, owner, user, m: s.ctx.templates.current().manifest };
}

const verified = { samePerson: true, synced: true, understood: true };
describe("管理、监护和本人分别核对", () => {
  it("先核办理资格再查代号，不返回冲突记录的归属和内容，原身份请求仍可用", async () => {
    const { call, owner, user, m } = await family();
    const member = await user("linked");
    const check = (who: string, code?: string) => call(member.web, "intake/identity", { who, code });
    expect((await check("self")).status).toBe(200);
    for (const code of ["", "中 间", "甲/乙", "甲\\乙", "长".repeat(21)]) {
      expect((await (await check("self", code)).json()).code).toBe("INVALID_PROFILE_CODE");
    }
    expect(await (await check("self", "可用")).json()).toEqual({ ok: true });
    expect((await call(owner, "profiles", { profile: makeA18HomeProfile(m, "示例") })).status).toBe(201);
    const occupied = await check("self", "示例");
    expect(occupied.status).toBe(409);
    const body = await occupied.json();
    expect(body.code).toBe("PROFILE_CODE_CONFLICT");
    expect(JSON.stringify(body)).not.toMatch(/owner|示例|18-39/);
    expect((await check("managed", "示例")).status).toBe(403);
    expect((await check("managed", "可用")).status).toBe(403);
    expect((await (await call(owner, "intake/identity", { who: "self", code: "示例" })).json()).code).toBe("SUBJECT_IN_USE");
  });
  it("独立成人和代管本人共用一个位置，监护不占。儿童不能关联，青少年不能关联管理员或已有监护档的账号", async () => {
    const { call, owner, user, m } = await family();
    const a = await user("alice"), other = await user("other", "admin");
    const create = (profile: unknown, who: string, extra = {}) => call(owner, "profiles", {
      profile, isManaged: true, memberVerified: true, memberUserId: who, ...extra,
    });
    expect((await create(makeA06Profile(m), a.id)).status).toBe(400);
    expect((await create(makeA13Profile(m), other.id)).status).toBe(409);
    expect((await create(makeA18HomeProfile(m), a.id, { memberVerified: false })).status).toBe(400);
    expect((await call(a.web, "profiles", { profile: makeA06Profile(m) })).status).toBe(201);
    expect((await create(makeA13Profile(m), a.id)).status).toBe(409);
    expect((await call(a.web, "profiles", { profile: makeA18HomeProfile(m, "本人") })).status).toBe(201);
    expect((await create(makeA18HomeProfile(m, "另建"), a.id)).status).toBe(409);
    expect((await call(a.web, "profiles", { profile: makeA18HomeProfile(m, "重复") })).status).toBe(409);
  });

  it("共同管理者可查代管，不能办理未成年监护、当面确认、发码、换版、换绑和删除", async () => {
    const { call, owner, user, m } = await family();
    const other = await user("other", "admin");
    const { id } = await (await call(owner, "profiles", { profile: makeA13Profile(m, "少年"), isManaged: true })).json();
    const p = "profiles/" + id;
    expect(await (await call(other.web, p)).json()).toMatchObject({ canManage: true, canChangeMember: false, ownerUsername: "owner" });
    for (const by of ["监护人", "本人"]) {
      const r = await call(other.web, p + "/consents", { kind: "健康信息", by, seenVersion: "test", inPerson: true });
      expect(r.status).toBe(403);
    }
    expect((await call(other.web, p + "/pairing-code", {})).status).toBe(403);
    expect((await call(other.web, p + "/change-plan")).status).toBe(403);
    expect((await call(other.web, p + "/member", { ...verified, code: "少年", expectedVersion: 1, username: null })).status).toBe(403);
    expect((await call(other.web, p + "/withdraw/preview")).status).toBe(403);
    expect((await call(other.web, p + "/withdraw", { code: "少年" })).status).toBe(403);
    expect((await call(owner, p + "/pairing-code", {})).status).toBe(201);
  });

  it("换回原账号也不能恢复旧设备、对话、课程、本人确认或备份。监护确认保留", async () => {
    const { s, call, owner, user, m } = await family();
    const a = await user("alice");
    const b = await user("bobby");
    const phone = await (await call("", "auth/login", { username:"alice", password:"Membership1234", kind:"mobile_account" })).json();
    const { id } = await (await call(owner, "profiles", {
      profile: makeA13Profile(m, "少年"), isManaged: true, memberUserId: a.id, memberVerified: true,
    })).json();
    const db = s.ctx.getDb(), p = "profiles/" + id;
    const grant = async () => (await (await call(owner, p)).json()).grantId;
    expect((await call(a.web, p)).status).toBe(401);
    expect((await s.req("/api/mobile/profiles", {token:phone.token})).status).toBe(401);
    const beforeChange = extractSessionCookie(await call("", "auth/login", { username:"alice", password:"Membership1234" }));
    expect((await call(beforeChange, p)).status).toBe(200);
    const first = await grant();
    const issue = async () => (await (await call(owner, p + "/pairing-code", {})).json()).code;
    const { token } = await (await call("", "auth/pair", { code: await issue() })).json();
    const unused = await issue();
    const { thread } = await (await call(owner, "agent/threads", { profileId: id })).json();
    db.prepare(`INSERT INTO courses(id,profile_id,course_id,segment,week,day,status,course_json,snapshot_hash,created_at,updated_at)
      VALUES ('old',?,'old',1,1,'A','active','{}','test','2026','2026')`).run(id);
    const change = (expectedVersion: number, username: string, extra = {}) =>
      call(owner, p + "/member", { ...verified, code: "少年", expectedVersion, username, ...extra });
    expect((await call(owner, p, { memberUserId: null }, "PATCH")).status).toBe(400);
    expect((await change(1, "bobby", { synced: false })).ok).toBe(false);
    const r = await change(1, "bobby");
    expect(r.status, await r.clone().text()).toBe(200);
    const second = await grant();
    expect((await call(beforeChange, p)).status).toBe(401);
    expect((await call(b.web, p)).status).toBe(401);
    const stale = (path: string, body: object) => s.req("/api/"+p+path, {
      method:"POST", cookie:owner, csrf:true, origin:"http://localhost",
      headers:{"Content-Type":"application/json","X-YangXia-Grant":first}, body:JSON.stringify(body),
    });
    expect((await (await stale("/pairing-code",{})).json()).code).toBe("GRANT_CHANGED");
    const previous = db.prepare("SELECT version FROM consents WHERE profile_id=? AND kind='健康信息' AND by_whom='本人'").get(id)!;
    const rejected = await stale("/consents",{kind:"健康信息",by:"本人",seenVersion:previous.version,inPerson:true});
    expect((await rejected.json()).code).toBe("GRANT_CHANGED");
    expect((await call(a.web, p)).status).toBe(401);
    expect((await change(1, "alice")).status).toBe(409);
    expect((await change(2, "alice")).status).toBe(200);
    expect(new Set([first, second, await grant()]).size).toBe(3);
    expect((await call(a.web, p)).status).toBe(401);
    const fresh = extractSessionCookie(await call("", "auth/login", { username: "alice", password: "Membership1234", kind: "web" }));
    expect((await call(fresh, p)).status).toBe(200);
    expect((await call(owner, "agent/threads/" + thread.id)).ok).toBe(false);
    expect((await s.req("/api/mobile/profiles", { token })).status).toBe(401);
    expect((await call("", "auth/pair", { code: unused })).ok).toBe(false);
    expect(db.prepare("SELECT status FROM courses WHERE id='old'").get()?.status).toBe("invalidated");
    expect(db.prepare("SELECT DISTINCT by_whom FROM consents WHERE withdrawn_at IS NULL").all()).toEqual([{ by_whom: "监护人" }]);
    // 模拟只恢复第一次变更后的数据库，库外仍有第二份凭据。
    db.exec("DELETE FROM ownership_receipts WHERE rowid=(SELECT max(rowid) FROM ownership_receipts)");
    expect(() => verifyOwnership(db, s.tempDir)).toThrow(/权限变更/);
  });
});

async function upgrade(mixed = false) {
  const { s, m } = await family();
  const db = new DatabaseSync(":memory:");
  cleanup.push(() => db.close());
  for (const migration of MIGRATIONS.filter(x => x.version <= 10)) db.exec(migration.sql);
  for (const [id, role] of [["owner", "admin"], ["other", "admin"], ["teen", "member"]])
    db.prepare("INSERT INTO users(id,username,password_hash,role,created_at) VALUES (?,?, 'x',?,'2026')").run(id, id, role);
  const put = (profile: { code: string }, member: string | null = null) =>
    db.prepare(`INSERT INTO profiles(id,code,owner_user_id,is_managed,member_user_id,profile_json,updated_at,created_at)
      VALUES (?,?,'owner',?,?,?,'2026','2026')`).run(profile.code, profile.code, member ? 1 : 0, member, JSON.stringify(profile));
  put(makeA18HomeProfile(m, "甲"));
  put(makeA18HomeProfile(m, "乙"));
  put(makeA18HomeProfile(m, "旧代管"), "other");
  db.exec(`UPDATE users SET role='member' WHERE id='other';
    INSERT INTO audit_logs(id,actor_user_id,action,created_at) VALUES ('down','other','cli.admin_step_down','2026');
    INSERT INTO agent_threads(id,user_id,profile_id,created_at,updated_at) VALUES ('past','other','旧代管','2026','2026')`);
  put(makeA13Profile(m, "丙"), "teen");
  put(makeA13Profile(m, "丁"), "teen");
  if (mixed) db.exec("UPDATE profiles SET member_user_id='owner' WHERE id='丁'");
  db.exec(`INSERT INTO consents(id,profile_id,kind,version,by_whom,via,actor_user_id,session_kind,consent_date,created_at)
    VALUES ('good','丙','健康信息','x','监护人','网页','owner','web','2026','2026'),
           ('bad','丁','健康信息','x','监护人','网页','other','web','2026','2026')`);
  for (const migration of MIGRATIONS.filter(x => x.version > 10)) db.exec(migration.sql);
  const seen = reviewCandidates(db, "owner");
  const resolve = (code: string) => resolveDuplicate(db, s.tempDir, s.ctx.templates.current(), "owner", seen, code, s.getNow());
  const state = (id: string) => db.prepare("SELECT identity_state FROM profiles WHERE id=?").get(id)?.identity_state;
  return { db, resolve, state, s };
}

it("旧库保留历史，暂停冲突，作废非持有人监护确认。核实后只恢复一份独立档", async () => {
  const { db, resolve, state } = await upgrade();
  expect(["甲","乙","丙","丁"].map(state)).toEqual(["review","review","review","review"]);
  expect(db.prepare("SELECT id FROM consents WHERE withdrawn_at IS NULL").all()).toEqual([{ id: "good" }]);
  expect(db.prepare("SELECT count(*) n FROM consents").get()?.n).toBe(2);
  db.exec("UPDATE profiles SET has_conflict=1 WHERE id='甲'");
  expect(() => resolve("乙")).toThrow(/继续暂停/);
  expect(state("乙")).toBe("review");
  resolve("甲");
  expect([state("甲"),state("乙")]).toEqual(["active","history"]);
  expect(db.prepare("SELECT has_conflict FROM profiles WHERE id='甲'").get()?.has_conflict).toBe(1);
  expect(() => resolve("乙")).toThrow();
});

it("先删掉待核对档案不能用来解开另一份的暂停", async () => {
  const { db, resolve, state } = await upgrade();
  db.exec("DELETE FROM profiles WHERE id='乙'");
  expect(() => resolve("甲")).toThrow();
  expect(state("甲")).toBe("review");
  expect(db.prepare("SELECT review_incomplete FROM profiles WHERE id='甲'").get()?.review_incomplete).toBe(1);
});

it("独立和代管冲突不预选独立档。代管仍有冲突不能当作同人的历史，明确错绑才解除且保留限制", async () => {
  const { s, db, state, resolve } = await upgrade(true);
  expect(state("丁")).toBe("review");
  db.exec("UPDATE profiles SET has_conflict=1 WHERE id='丁'");
  expect(() => resolve("甲")).toThrow(/继续暂停/);
  expect(state("甲")).toBe("review");
  resolveDuplicate(db, s.tempDir, s.ctx.templates.current(), "owner", reviewCandidates(db, "owner"), "甲", s.getNow(), ["丁"]);
  expect(state("甲")).toBe("active");
  expect(db.prepare("SELECT member_user_id,has_conflict,identity_state FROM profiles WHERE id='丁'").get())
    .toMatchObject({ member_user_id: null, has_conflict: 1, identity_state: "active" });
});

it("两份代管重复关联须逐档核实。解除认错的关联，保留另一份的合格本人位置", async () => {
  const { s, db, state } = await upgrade();
  resolveDuplicate(db, s.tempDir, s.ctx.templates.current(), "teen", reviewCandidates(db, "teen"), "丙", s.getNow(), ["丁"]);
  expect(state("丙")).toBe("active");
  expect(db.prepare("SELECT member_user_id FROM profiles WHERE id='丙'").get()?.member_user_id).toBe("teen");
  expect(db.prepare("SELECT member_user_id FROM profiles WHERE id='丁'").get()?.member_user_id).toBeNull();
});

it("升级边界不能靠重新迁移旧库冒充，降权后仍有摘要权限也封存管理对话", async () => {
  const { db, s, state } = await upgrade();
  const earlier = await upgrade();
  verifyOwnership(db, s.tempDir);
  expect(() => verifyOwnership(earlier.db, s.tempDir, false)).toThrow(/身份升级/);
  expect(state("旧代管")).toBe("active");
  expect(db.prepare("SELECT sealed FROM agent_threads WHERE id='past'").get()?.sealed).toBe(1);
});

it("正常换绑先补答。升级已冻结旧设备时可核实同人换绑，原待答和停练仍在", async () => {
  const {s,call,owner,user,m} = await family();
  const old = await user("old"), next = await user("next");
  const {id} = await (await call(owner, "profiles", {
    profile:makeA18HomeProfile(m,"待答"),isManaged:true,memberUserId:old.id,memberVerified:true,
  })).json();
  const db = s.ctx.getDb(), date = dateInZone(s.getNow(),"Asia/Shanghai");
  const event = {schema:DAY_FORMAT,id:"stop",date,decision:"今天不练",pending:true,symptoms:{pain:false,dizzy:false,chest:false}};
  const recorded = await call(owner,"mobile/day-events",{profileId:id,event});
  expect(recorded.status,await recorded.clone().text()).toBe(201);
  const change = () => call(owner,"profiles/"+id+"/member",{
    ...verified,code:"待答",username:"next",expectedVersion:db.prepare("SELECT version FROM profiles WHERE id=?").get(id)?.version,
  });
  expect((await (await change()).json()).code).toBe("MEMBER_PENDING");
  db.prepare("UPDATE profiles SET identity_state='relink' WHERE id=?").run(id);
  expect((await change()).status).toBe(200);
  const {meta,bundle} = loadProfileState(db,id);
  expect(meta.member_user_id).toBe(next.id);
  expect(profileDayState(bundle,s.ctx.templates.current(),date)).toMatchObject({blocked:true,pendingIds:["stop"]});
});

it("当天只能精简跟练时，不能通过把该档转历史来恢复完整课", async () => {
  const {db,s,resolve,state} = await upgrade();
  const date = dateInZone(s.getNow(),"Asia/Shanghai");
  const event = {schema:DAY_FORMAT,id:"short",date,decision:"精简版",allowedVariants:["short"],symptoms:{pain:false,dizzy:false,chest:false}};
  db.prepare("INSERT INTO day_events(profile_id,id,local_day,event_json) VALUES ('甲',?,?,?)").run(event.id,date,JSON.stringify(event));
  expect(() => resolve("乙")).toThrow(/继续暂停/);
  expect(state("甲")).toBe("review");
  resolve("甲");
  expect(state("甲")).toBe("active");
  expect(profileDayState(loadProfileState(db,"甲").bundle,s.ctx.templates.current(),date).allowedVariants).toEqual(["short"]);
});

it("升级时原代管关系即使仍合法，也不能用变更前的账号会话重新确认", () => {
  const db = new DatabaseSync(":memory:");
  cleanup.push(() => db.close());
  for (const m of MIGRATIONS.filter(m => m.version <= 10)) db.exec(m.sql);
  for (const name of ["owner", "member", "stable"])
    db.prepare("INSERT INTO users(id,username,password_hash,role,created_at) VALUES (?,?, 'x',?,'2026')").run(name,name,name==="owner"?"admin":"member");
  for (const name of ["member","stable"])
    db.prepare(`INSERT INTO profiles(id,code,owner_user_id,is_managed,member_user_id,profile_json,updated_at,created_at)
      VALUES (?,?,'owner',1,?,'{"age":"a18"}','2026','2026')`).run(name,name,name);
  db.exec("INSERT INTO audit_logs(id,actor_user_id,profile_id,action,created_at) VALUES ('edit','owner','member','profile.update','2026')");
  const login = (id: string, user: string, kind: string) => db.prepare(`INSERT INTO auth_sessions
    (id,token_hash,user_id,kind,expires_at,absolute_expires_at,last_used_at,created_at)
    VALUES (?,?,?,?,'2027','2027','2026','2026')`).run(id,id,user,kind);
  db.exec(`INSERT INTO audit_logs(id,profile_id,action,created_at) VALUES
    ('created-member','member','profile.create','2026'),('created-stable','stable','profile.create','2026')`);
  const recorded = (id:string,user:string) => db.prepare("INSERT INTO audit_logs(id,actor_user_id,actor_session_id,action,created_at) VALUES (?,?,?,'auth.login','2026')").run("log-"+id,user,id);
  login("web","member","web");
  login("phone","member","mobile_account");
  login("unaffected","stable","mobile_account");
  recorded("unaffected","stable");
  for (const m of MIGRATIONS.filter(m => m.version > 10 && m.version <= 12)) db.exec(m.sql);
  login("renewed","member","mobile_account");
  recorded("renewed","member");
  // 012 已签发新协议会话，随后才在新建 / 导入时指给档案。所有时间相同，按实际先后核对。
  for (const kind of ["profile.create","profile.import_v1"]) {
    db.prepare("INSERT INTO users(id,username,password_hash,role,created_at) VALUES (?,?,'x','member','2026')").run(kind,kind);
    login(kind,kind,"mobile_account");
    recorded(kind,kind);
    db.prepare(`INSERT INTO profiles(id,code,owner_user_id,is_managed,member_user_id,profile_json,updated_at,created_at) VALUES (?,?,'owner',1,?,'{"age":"a18"}','2026','2026')`).run(kind,kind,kind);
    db.prepare("INSERT INTO audit_logs(id,profile_id,action,created_at) VALUES (?,?,?,'2026')").run("bound-"+kind,kind,kind);
  }
  db.exec("UPDATE auth_sessions SET identity_protocol=1 WHERE id IN ('renewed','profile.create','profile.import_v1')");
  for (const m of MIGRATIONS.filter(m => m.version > 12)) db.exec(m.sql);
  expect(db.prepare("SELECT identity_state FROM profiles WHERE id='member'").get()?.identity_state).toBe("active");
  expect(db.prepare("SELECT id FROM auth_sessions WHERE revoked_at IS NULL ORDER BY id").all())
    .toEqual([{id:"renewed"},{id:"unaffected"}]);
});

it("普通持有人可核实关联和删档，但不能连带删除家人的账号或独立对话", async () => {
  const {s,call,owner,user,m} = await family();
  await user("keeper", "admin");
  const person = await user("person");
  const {thread} = await (await call(person.web,"agent/threads",{title:"独立对话"})).json();
  const {id,version} = await (await call(owner,"profiles",{
    profile:makeA18HomeProfile(m,"核对"),isManaged:true,
  })).json();
  stepDownAdmin(s.ctx.getDb(),"owner","keeper",s.getNow(),s.tempDir);
  const login = async (username: string) =>
    extractSessionCookie(await call("", "auth/login", {username,password:"Membership1234"}));
  const ordinary = await login("owner");
  const path = "profiles/"+id;
  expect((await call(ordinary,path+"/member",{
    ...verified,expectedVersion:version,code:"核对",username:"person",
  })).status).toBe(200);
  const {preview} = await (await call(ordinary,path+"/withdraw/preview")).json();
  expect(preview.memberDeleted).toBe(false);
  expect((await call(ordinary,path+"/withdraw",{code:"核对",scopeHash:preview.scopeHash})).status).toBe(200);
  const fresh = await login("person");
  expect((await call(fresh,"agent/threads/"+thread.id)).status).toBe(200);
  expect((await call(fresh,path)).status).toBe(404);
});

it.each(["解除","删除"])("青少年档案%s后保留账号和独立对话，原登录及重新登录都不能获得成人权限", async op => {
  const {s,call,owner,user,m} = await family();
  const teen = await user("youth");
  const {thread} = await (await call(teen.web,"agent/threads",{title:"独立对话"})).json();
  const code = "小青";
  const {id,version} = await (await call(owner,"profiles",{
    profile:makeA13Profile(m,code),isManaged:true,memberVerified:true,memberUserId:teen.id,
  })).json();
  const p = "profiles/"+id;
  const login = async () => extractSessionCookie(await call("", "auth/login", {username:"youth",password:"Membership1234"}));
  const before = await login();
  if (op === "解除") {
    expect((await call(owner,p+"/member",{...verified,expectedVersion:version,code,username:null})).status).toBe(200);
    expect((await call(before,"auth/me")).status).toBe(401);
  } else {
    const {preview} = await (await call(owner,p+"/withdraw/preview")).json();
    expect((await call(owner,p+"/withdraw",{code,scopeHash:preview.scopeHash})).status).toBe(200);
    expect((await (await call(before,"auth/me")).json()).isTeen).toBe(true);
  }
  const again = await login();
  expect((await (await call(again,"auth/me")).json()).isTeen).toBe(true);
  expect((await call(again,"agent/threads/"+thread.id)).status).toBe(200);
  expect((await call(again,"intake/identity",{who:"self"})).status).toBe(403);
  expect((await call(again,"profiles",{profile:makeA18HomeProfile(m,"成人")})).status).toBe(403);
  expect((await call(again,"profiles/import-v1",{directoryPath:"x"})).status).toBe(403);
  const attempt = await call(owner,"profiles",{
    profile:makeA18HomeProfile(m,"代管成人"),isManaged:true,memberVerified:true,memberUserId:teen.id,
  });
  expect((await attempt.json()).code).toBe("TEEN_ACCOUNT_RESTRICTED");
  expect((await call(owner,"profiles",{
    profile:makeA13Profile(m,"再次关联"),isManaged:true,memberVerified:true,memberUserId:teen.id,
  })).status).toBe(201);
  expect(s.ctx.getDb().prepare("SELECT count(*) AS n FROM teen_accounts").get()?.n).toBe(1);
});
