import { afterEach, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { createTestServer, extractSessionCookie, makeA18HomeProfile, TEST_SETUP_CODE, type TestServerHandle } from "./helpers.ts";
import { createThread } from "../src/agent/store/threads.ts";
import { rotateGrant } from "../src/domain/identity.ts";

let s: TestServerHandle;
afterEach(() => s?.cleanup());
const password = "ExamplePass123";
const headers = { "Content-Type": "application/json" };
const post = (body: unknown) => ({ method: "POST", headers, body: JSON.stringify(body), csrf: true, origin: "http://localhost" });
async function setup(fileBackedDb = false) {
  s = await createTestServer({ fileBackedDb });
  const init = await s.req("/api/setup/init", post({ username: "admin", password, setupCode: TEST_SETUP_CODE }));
  const cookie = extractSessionCookie(init);
  const { user, sessionId } = await init.json();
  const send = (path: string, body: unknown) => s.req(path, { cookie, ...post(body) });
  const profile = makeA18HomeProfile(s.ctx.templates.current().manifest, "测试");
  const created = await send("/api/profiles", { profile });
  expect(created.status, await created.clone().text()).toBe(201);
  const id = (await created.json()).id as string;
  const issue = async () => (await (await send("/api/profiles/"+id+"/pairing-code", {})).json()).code as string;
  return { cookie, user, sessionId, send, id, issue };
}

it("旧页不能借同一账号的新 Cookie 读写、续期或退出，旧请求也不能清掉新 Cookie", async () => {
  const { cookie, sessionId } = await setup();
  const login = await s.req("/api/auth/login", post({ username:"ADMIN", password }));
  const next = extractSessionCookie(login);
  const stale = { cookie:next, rawIdentity:true, headers:{ ...headers, "X-YangXia-Session":sessionId } };
  expect((await s.req("/api/profiles", {cookie:next,rawIdentity:true})).status).toBe(409);
  expect((await s.req("/api/auth/me", {cookie:next,rawIdentity:true})).status).toBe(200);
  for (const path of ["/api/profiles","/api/auth/me","/api/agent/threads"])
    expect((await s.req(path,stale)).status).toBe(409);
  for (const path of ["/api/admin/users","/api/auth/refresh","/api/auth/logout"])
    expect((await s.req(path,{...post({username:"extra",password}),...stale})).status).toBe(409);
  expect(s.ctx.getDb().prepare("SELECT id FROM users WHERE username='extra'").get()).toBeUndefined();
  const out = await s.req("/api/auth/logout",{...post({}),cookie});
  expect(out.status).toBe(200);
  expect(out.headers.get("set-cookie")).toBeNull();
  expect((await s.req("/api/auth/me",{cookie})).status).toBe(401);
  expect((await s.req("/api/profiles",{cookie:next})).status).toBe(200);
});

it.each(["网页","停服命令"])("%s 重置密码撤销未用配对码，备份不能恢复旧密码和授权", async via => {
  const { user, cookie, send, issue } = await setup(true);
  const passphrase = "backup-pass-1234";
  const code = await issue();
  const backup = await send("/api/admin/backup/export",{passphrase});
  expect(backup.status).toBe(200);
  const backupBase64 = Buffer.from(await backup.arrayBuffer()).toString("base64");
  const next = "ChangedExample123";
  if (via === "网页") {
    const r = await send("/api/admin/users/"+user.id+"/reset-password",{password:next});
    expect(r.status, await r.clone().text()).toBe(200);
  } else {
    const r = spawnSync(process.execPath,[new URL("../src/cli.ts",import.meta.url).pathname,"reset-password","admin",next],{
      env:{...process.env,YANGXIA_DATA_DIR:s.tempDir,YANGXIA_DB_PATH:join(s.tempDir,"yangxia.sqlite")},encoding:"utf8",
    });
    expect(r.status,r.stderr).toBe(0);
  }
  expect((await s.req("/api/auth/me",{cookie})).status).toBe(401);
  expect((await s.req("/api/auth/pair",post({code}))).status).toBe(401);
  const login = await s.req("/api/auth/login",post({username:"admin",password:next}));
  const fresh = extractSessionCookie(login);
  const restore = await s.req("/api/admin/backup/restore",{cookie:fresh,...post({passphrase,backupBase64})});
  expect((await restore.json()).code).toBe("OWNERSHIP_HISTORY_MISSING");
  expect((await s.req("/api/profiles",{cookie:fresh})).status).toBe(200);
});

it("手机按实例、实际主体和授权区分，拒绝缺失或过期授权，旧会话仅兼容未变更的补传", async () => {
  const { user,id,issue } = await setup();
  const login = () => s.req("/api/auth/login",post({username:"ADMIN",password,kind:"mobile_account"}));
  const a = await (await login()).json();
  const code = await issue();
  expect((await s.req("/api/auth/pair",{...post({code}),rawIdentity:true})).status).toBe(426);
  const b = await (await s.req("/api/auth/pair",post({code}))).json();
  expect(a.mobileIdentity.principalId).toBe(user.id);
  expect(b.mobileIdentity).toEqual({instanceId:a.mobileIdentity.instanceId,principalId:id});
  for (const x of [a,b]) {
    const me = await (await s.req("/api/auth/me",{token:x.token})).json();
    expect(me.mobileIdentity).toEqual(x.mobileIdentity);
  }
  const list = async (token:string) => (await (await s.req("/api/mobile/profiles",{token})).json()).profiles[0];
  const first = await list(a.token);
  expect(first.grantId).toBeTruthy();
  expect(await list(b.token)).toMatchObject({id,grantId:first.grantId,grantChanged:false});
  const upload = async (token:string, grant?:string) => (await s.req("/api/mobile/day-events",{
    ...post({profileId:id,event:{},offline:true}),token,rawIdentity:true,headers:{...headers,...(grant?{"X-YangXia-Grant":grant}:{})},
  })).json();
  expect((await upload(a.token)).code).toBe("GRANT_CHANGED");
  const db = s.ctx.getDb();
  db.prepare("UPDATE auth_sessions SET identity_protocol=0 WHERE id=?").run(a.sessionId);
  for (const path of ["/api/mobile/profiles", "/api/mobile/today?profileId="+id])
    expect((await s.req(path,{token:a.token,rawIdentity:true})).status).toBe(426);
  expect((await list(a.token)).grantId).toBe(first.grantId);
  expect((await upload(a.token)).code).not.toBe("GRANT_CHANGED");
  rotateGrant(db,id,s.getNow());
  for (const x of [a,b]) expect((await s.req("/api/auth/me",{token:x.token})).status).toBe(401);
  const fresh = await (await login()).json();
  const current = await list(fresh.token);
  expect(current.grantChanged).toBe(true);
  expect(current.grantId).not.toBe(first.grantId);
  expect((await upload(fresh.token,first.grantId)).code).toBe("GRANT_CHANGED");
  expect((await upload(fresh.token,current.grantId)).code).not.toBe("GRANT_CHANGED");
});

it("助手按当前档案权限过滤，空参数只列无档案对话，旧对话不能绕过失权", async () => {
  const { cookie,user,id } = await setup();
  const db = s.ctx.getDb();
  const general = createThread(db,{userId:user.id,profileId:null});
  const old = createThread(db,{userId:user.id,profileId:id});
  const list = async (suffix:string) => (await (await s.req("/api/agent/threads"+suffix,{cookie})).json()).threads.map((t:{id:string})=>t.id);
  expect(await list("?profileId=")).toEqual([general.id]);
  expect(await list("?profileId="+id)).toEqual([old.id]);
  // 模拟未封存的旧关系，验证读取不只依赖封存标志。
  db.prepare("UPDATE profiles SET identity_state='history' WHERE id=?").run(id);
  expect(await list("")).toEqual([general.id]);
  expect((await s.req("/api/agent/threads/"+old.id,{cookie})).status).toBe(403);
  expect((await s.req("/api/agent/threads",{cookie,...post({profileId:id})})).status).toBe(403);
});

it.each(["application/json", "multipart/form-data; boundary=test"])(
  "普通写接口收到 %s 时，读完正文前已退出的会话不能写入",
  async contentType => {
    const { cookie, sessionId } = await setup();
    let loggedOut = false;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        // highWaterMark 为零，首次读取发生在会话初检之后。
        const logout = await s.req("/api/auth/logout", { cookie, ...post({}) });
        loggedOut = logout.status === 200;
        const payload = { items: [{ key: "test.late", value: "late" }] };
        controller.enqueue(new TextEncoder().encode(JSON.stringify(payload)));
        controller.close();
      },
    }, { highWaterMark: 0 });
    const req = new Request("http://localhost/api/admin/settings", {
      method: "PATCH",
      headers: { "Content-Type": contentType, Cookie: cookie, Origin: "http://localhost",
        "X-YangXia-CSRF": "1", "X-YangXia-Session": sessionId },
      body, duplex: "half",
    } as RequestInit);
    expect((await s.app.fetch(req)).status).toBe(401);
    expect(loggedOut).toBe(true);
    expect(s.ctx.getDb().prepare("SELECT 1 FROM app_settings WHERE key='test.late'").get()).toBeUndefined();
  },
);
