import { syntheticPack } from "./voice-pack-fixture.ts";
import { sourceStatements } from "../../../scripts/voice-pack-cli-schema.ts";

import { afterEach, expect, it } from "vitest";
import { ASSESS_FORMAT } from "@yangxia/course-core";
import { createTestServer, makeA18HomeProfile, TEST_SETUP_CODE, type TestServerHandle } from "./helpers.ts";
import { publishVoice, syntheticVoice } from "./voice-fixture.ts";
import { sha256Hex } from "../src/crypto/tokens.ts";

let server: TestServerHandle | undefined;
afterEach(() => { server?.cleanup(); server = undefined; });

async function setup() {
  const s = server = await createTestServer();
  const auth = { username: "voice-owner", password: "VoiceSample123!" };
  const post = (body: unknown) => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const init = await s.req("/api/setup/init", post({ ...auth, setupCode: TEST_SETUP_CODE }));
  const cookie = init.headers.get("set-cookie")!.split(";")[0];
  const web = async (url: string, body?: unknown) => {
    const res = await s.req(url, { cookie, csrf: true, origin: "http://localhost", prepareAdultFixture: true,
      ...(body === undefined ? {} : post(body)) });
    expect(res.ok, await res.clone().text()).toBe(true);
    return res.json();
  };
  const { id } = await web("/api/profiles", {
    profile: makeA18HomeProfile(s.ctx.templates.current().manifest, "校对甲"),
    initialAssessment: { schema: ASSESS_FORMAT, date: "2026-11-02", kind: "入门", base: 0,
      tests: [{ id: "pushup-test", level: 2, value: 8 }], conclusion: {} },
  });
  const publish = () => web(`/api/profiles/${id}/courses/publish`, { week: 1, day: "A" });
  const published = await publish();
  const { token } = await (await s.req("/api/auth/login", post({ ...auth, kind: "mobile_account" }))).json();
  const grant = s.ctx.getDb().prepare("SELECT grant_id FROM profiles WHERE id=?").get(id)!.grant_id;
  const headers = { "X-YangXia-Grant": String(grant), "X-YangXia-Voice": "1", "X-YangXia-Calendar": "1", "X-YangXia-Activities": "1" };
  const list = `/api/mobile/profiles/${id}/voices`;
  const read = async (who = token) => {
    const res = await s.req(list, { token: who, headers });
    expect(res.status, await res.clone().text()).toBe(200);
    return res.json();
  };
  const file = (v: Record<string, string>, who = token) =>
    s.req(`/api/mobile/courses/${v.courseRecordId}/voice`, { token: who, headers: {
      ...headers, "X-YangXia-Voice-Revision": v.revision, "X-YangXia-Voice-Permission": v.permission,
      "X-YangXia-Voice-Snapshot": v.snapshotHash,
    } });
  const pair = async () => {
    const { code } = await web(`/api/profiles/${id}/pairing-code`, {});
    return (await s.req("/api/auth/pair", post({ code }))).json();
  };
  return { s, cookie, web, published, publish, pair, token, list, read, file, headers };
}

it("已发课后单独发布声音，不重新发课。下载复核修订、授权、快照和有效批次", async () => {
  const { s, cookie, published, publish, token, list, read, file, headers } = await setup();
  expect((await read()).voices).toEqual([]);
  await publishVoice(s, cookie);
  const { voices, allowedPermissions, serverNow } = await read();
  expect(voices).toHaveLength(1);
  const v = voices[0];
  expect(v).toMatchObject({ itemIndex: 0, phaseGroup: "ex-0-explain", courseRecordId: published.parts[0].id,
    snapshotHash: published.parts[0].snapshotHash, digest: sha256Hex(Buffer.from(syntheticVoice())) });
  expect(allowedPermissions).toContain(v.permission);
  expect(v.until - serverNow).toBe(7 * 86400000);
  if (published.envelope.course.coaching?.speech) {
    // 即便原授权仍有效也不能凭旧的声音包能力领取使用新版播报的私有讲解。
    const legacy = await s.req(list, {token,headers,legacySpeech:true});
    expect(await legacy.json()).toMatchObject({ voices:[], allowedPermissions:[] });
    expect((await s.req(`/api/mobile/courses/${v.courseRecordId}/voice`, {token,legacySpeech:true,headers:{
      ...headers, "X-YangXia-Voice-Revision":v.revision, "X-YangXia-Voice-Permission":v.permission,
      "X-YangXia-Voice-Snapshot":v.snapshotHash,
    }})).status).toBe(404);
  }
  expect((await s.req(list, { cookie, headers })).ok).toBe(false);
  for (const key of ["X-YangXia-Grant", "X-YangXia-Voice"])
    expect((await s.req(list, { token, headers: { ...headers, [key]: "" } })).ok).toBe(false);
  for (const key of ["courseRecordId", "revision", "permission", "snapshotHash"]) {
    expect((await file({ ...v, [key]: "mismatch" })).status).toBe(404);
  }
  for (const rawIdentity of [true, false]) {
    const observe = async (id: string) => {
      const res = await s.req("/api/mobile/courses/" + id + "/voice", {
        rawIdentity, token, headers: { ...headers, "X-YangXia-Grant": "unknown" },
      });
      expect(res.ok).toBe(false);
      return [res.status, res.headers.get("cache-control"), await res.text()];
    };
    expect(await observe(v.courseRecordId)).toEqual(await observe("00000000-0000-4000-8000-000000000099"));
  }
  const wav = await file(v);
  expect(wav.status).toBe(200);
  expect(wav.headers.get("cache-control")).toContain("no-store");
  expect(sha256Hex(Buffer.from(await wav.arrayBuffer()))).toBe(v.digest);
  await publish();
  expect((await file(v)).status).toBe(404);
  expect((await read()).voices[0].courseRecordId).not.toBe(v.courseRecordId);
});

it("协议 2 在清单和录音的成功、不可用及客户端过旧响应中都标明支持，协议 1 保持原样", async () => {
  const { s, cookie, token, list, headers } = await setup();
  await publishVoice(s, cookie);
  const marker = "X-YangXia-Voice";
  expect((await s.req(list, { token, headers })).headers.has(marker)).toBe(false);
  const v2 = { ...headers, [marker]: "2" };
  const manifest = await s.req(list, { token, headers: v2 });
  expect(manifest.status).toBe(200);
  expect(manifest.headers.get(marker)).toBe("2");
  const [entry] = (await manifest.json()).voices;
  const url = `/api/mobile/courses/${entry.courseRecordId}/voice`;
  const file = await s.req(url, { token, headers: {
    ...v2, "X-YangXia-Voice-Revision":entry.revision, "X-YangXia-Voice-Permission":entry.permission,
    "X-YangXia-Voice-Snapshot":entry.snapshotHash, "X-YangXia-Voice-Script":entry.scriptId,
  } });
  expect(file.status).toBe(200);
  expect(file.headers.get(marker)).toBe("2");
  for (const path of [list, url]) {
    const refused = await s.req(path, { token, headers: { ...v2, "X-YangXia-Grant":"unknown" } });
    expect(refused.status).toBe(404);
    expect(refused.headers.get(marker)).toBe("2");
    const legacy = await s.req(path, { token, headers:v2, client:"" });
    expect(legacy.status).toBe(426);
    expect(legacy.headers.get(marker)).toBe("2");
  }
});

it("扫码绑定不继承发码人的授权。即使绑定同档，也只有点选的那次绑定能领取", async () => {
  const { s, web, cookie, read, file, pair } = await setup();
  const a = await pair();
  await publishVoice(s, cookie);
  const mine = (await read()).voices[0];
  expect((await read(a.token)).voices).toEqual([]);
  expect((await file(mine, a.token)).status).toBe(404);
  await publishVoice(s, cookie, ["device:" + a.sessionId]);
  const v = (await read(a.token)).voices[0];
  expect((await file(v, a.token)).status).toBe(200);
  const b = await pair();
  expect((await read(b.token)).voices).toEqual([]);
  expect((await file(v, b.token)).status).toBe(404);
  expect((await s.req("/api/admin/voices", { token: a.token })).status).toBe(403);
  const state = await web("/api/admin/voices");
  const family = state.releases.find((r: {scope:string}) => r.scope === "family");
  await web("/api/admin/voices/change", { id: family.id, version: state.version, action: "revoke" });
  expect((await read(a.token)).allowedPermissions).not.toContain(v.permission);
  expect((await file(v, a.token)).status).toBe(404);
  expect((await file(mine)).status).toBe(200);
});

async function shortSetup(recorded = false) {
  const setupResult = await setup();
  const {s,cookie,headers,web,list,token} = setupResult;
  const base = "/api/admin/voice-packs";
  const {sheet,body} = syntheticPack();
  const {previewId}=await web(base+"/preview",{
    ...sheet, ...(recorded?{sourceKind:"recorded",sourceStatement:sourceStatements.recorded}:{}),
    version:(await web(base)).version,scope:"self",targets:[],approved:true,
  });
  const res=await s.req(base+"/publish",{cookie,csrf:true,origin:"http://localhost",method:"POST",
    headers:{"Content-Type":"application/octet-stream","X-YangXia-Preview":previewId},body});
  expect(res.status,await res.clone().text()).toBe(200);
  const {releaseId}=await res.json();
  const v2={...headers,"X-YangXia-Voice":"2","X-YangXia-Voice-Pack":"1","X-YangXia-Voice-Plan":"1"};
  const path=list.replace(/voices$/,"voice-packs");
  const readPack=async(who=token)=>{
    const response=await s.req(path,{token:who,headers:v2});
    expect(response.headers.get("X-YangXia-Voice-Pack")).toBe("1");
    expect(response.status).toBe(200);
    return response.json();
  };
  const [pack]=(await readPack()).packs;
  expect(pack).toMatchObject({contentId:sheet.contentId,timbre:"male",sourceKind:recorded?"recorded":"synthetic"});
  const file=(changes:Record<string,string>={})=>s.req("/api/mobile/courses/"+pack.courseRecordId+"/voice-pack",{
    token,headers:{...v2,"X-YangXia-Voice-Revision":pack.revision,"X-YangXia-Voice-Permission":pack.permission,
      "X-YangXia-Voice-Snapshot":pack.snapshotHash,...changes},
  });
  const plan=async(snapshotHash=pack.snapshotHash,timbre="male")=>{
    const res=await s.req(list.replace(/voices$/,"voice-plan"),{token,method:"POST",headers:{...v2,"Content-Type":"application/json"},
      body:JSON.stringify({choices:[{courseRecordId:pack.courseRecordId,snapshotHash,timbre,shortRevision:pack.revision}]})});
    expect(res.status,await res.clone().text()).toBe(200);
    return res.json();
  };
  return {...setupResult,base,readPack,file,releaseId,pack,body,path,v2,plan};
}

it("没有任何长稿授权也能单独核短包。未点选的绑定、旧能力、错快照和停用均不可取",async()=>{
  const {s,token,base,readPack,file,web,releaseId,pack,body,path,headers,pair,read}=await shortSetup();
  expect((await read()).voices).toEqual([]);
  expect((await s.req(path,{token,headers})).ok).toBe(false);
  expect((await readPack((await pair()).token)).packs).toEqual([]);
  for(const name of ["Revision","Permission","Snapshot"]) expect((await file({["X-YangXia-Voice-"+name]:"stale"})).status).toBe(404);
  const downloaded=await file();
  expect(downloaded.headers.get("Cache-Control")).toContain("no-store");
  expect(Buffer.from(await downloaded.arrayBuffer()).equals(body)).toBe(true);
  await web(base+"/change",{version:(await web(base)).version,id:releaseId,action:"stop"});
  expect(await readPack()).toMatchObject({packs:[],allowedPermissions:[pack.permission]});
  expect((await file()).status).toBe(404);
  await web(base+"/change",{version:(await web(base)).version,id:releaseId,action:"revoke"});
  expect(await readPack()).toMatchObject({packs:[],allowedPermissions:[]});
});

it("真实录音关联只对原课、原短包和已核长稿有效。移除后保留原听取权限", async()=>{
  const {s,token,cookie,web,pack,plan,v2,list}=await shortSetup(true);
  await publishVoice(s,cookie);
  const path="/api/admin/voice-pairings";
  const change=async(action:string)=>{
    const {releases,version}=await web("/api/admin/voices");
    return web(path,{action,longId:releases[0].id,longVersion:version,shortRevision:pack.revision,approved:true,evidence:"check-1"});
  };
  expect((await(await s.req(list,{token,headers:v2})).json()).supportsPlan).toBe(true);
  expect((await plan()).voices[0].pairingId).toBeUndefined();
  await change("pair");
  const result=await plan();
  const [entry]=result.voices;
  expect(entry).toMatchObject({requestedTimbre:"male",shortContentId:pack.contentId,shortCompatId:pack.compatId});
  expect(result.allowedPairings).toEqual([entry.pairingId]);
  expect((await plan("f".repeat(64))).voices).toEqual([]);
  expect((await plan(undefined,"female")).voices[0].pairingId).toBeUndefined();
  const get=()=>s.req("/api/mobile/courses/"+entry.courseRecordId+"/voice",{token,headers:{...v2,
    "X-YangXia-Voice-Timbre":"male","X-YangXia-Short-Revision":pack.revision,"X-YangXia-Voice-Pairing":entry.pairingId,
    "X-YangXia-Voice-Revision":entry.revision,"X-YangXia-Voice-Permission":entry.permission,"X-YangXia-Voice-Snapshot":entry.snapshotHash}});
  expect((await get()).status).toBe(200);
  await change("remove");
  expect((await get()).status).toBe(404);
  expect(await plan()).toMatchObject({allowedPairings:[],allowedPermissions:[entry.permission]});
  expect((await web(path)).pairs).toEqual([]);
});

it("内容停用须区分普通撤回，只有曾获准的原档案能收到限制，失去新课也能收紧", async () => {
  const {s, token, base, readPack, file, releaseId, pack, path, v2, web, pair} = await shortSetup();
  const receive = async (who = token) => {
    const response = await s.req(path, {token:who, headers:{...v2,"X-YangXia-Voice-Blocks":"1"}});
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    return response.json();
  };
  const other = await pair();
  expect(await receive()).toMatchObject({contentControl:1,blockedContentIds:[]});
  await web(base+"/change", {version:(await web(base)).version, id:releaseId, action:"revoke"});
  expect(await receive()).toMatchObject({allowedPermissions:[],packs:[],blockedContentIds:[]});
  await web(base+"/block", {version:(await web(base)).version,id:releaseId,approved:true,
    reason:"pronunciation", evidence:"demo-001"});
  expect((await file()).status).toBe(404);
  expect(await receive()).toMatchObject({allowedPermissions:[],packs:[],blockedContentIds:[pack.contentId]});
  expect(await receive(other.token)).toMatchObject({allowedPermissions:[],packs:[],blockedContentIds:[]});
  expect(await readPack()).not.toHaveProperty("blockedContentIds");
  await web(base+"/change", {version:(await web(base)).version, id:releaseId, action:"delete"});
  s.ctx.getDb().prepare("UPDATE courses SET status='invalidated' WHERE id=?").run(pack.courseRecordId);
  expect(await receive()).toMatchObject({allowedPermissions:[],packs:[],blockedContentIds:[pack.contentId]});
});
