// 真实 HTTP 路由和 SDK 适配，传输层只返回合成数据。绝不访问模型服务。
import { afterEach, describe, expect, it, vi } from "vitest";
import * as core from "@yangxia/course-core";
import { hasActiveProfileTurn, abortTurnsForProfile } from "../src/agent/service.ts";
import { readRanking } from "../src/domain/model-schedule.ts";
import { createTestServer, extractSessionCookie, makeA18HomeProfile, TEST_SETUP_CODE, type TestServerHandle } from "./helpers.ts";

let server: TestServerHandle | undefined;
afterEach(() => {
  server?.cleanup();
  server = undefined;
  vi.unstubAllGlobals();
});

const headers = { "Content-Type": "application/json" };
const recovery = (date: string, relaxId: string) => ({ kind:"recovery", date, relaxId, start:"19:30", end:"20:00" });
const wed = "2026-11-04", sun = "2026-11-08";
const entries = [recovery(wed,"stretch"), recovery(sun,"mindful")];

async function setup(provider = "deepseek") {
  const send = vi.fn(async (_url: unknown, _init?: RequestInit) => new Response("unavailable", { status: 429 }));
  vi.stubGlobal("fetch", send);
  const s = server = await createTestServer();
  const init = await s.req("/api/setup/init", { method:"POST", headers,
    body: JSON.stringify({ username:"admin", password:"AdminPassword123", setupCode:TEST_SETUP_CODE }) });
  const cookie = extractSessionCookie(init);
  async function req(path: string, body?: unknown, status = 200, method = body ? "POST" : "GET", as = cookie) {
    const res = await s.req(path, { method, headers, prepareAdultFixture: true, cookie:as, csrf:true,
      origin:"http://localhost", body: body ? JSON.stringify(body) : undefined });
    const json = await res.json();
    expect(res.status, path + " " + JSON.stringify(json).slice(0,350)).toBe(status);
    return json;
  }
  const settings = (items: { key:string; value:string }[]) =>
    req("/api/admin/settings", { items }, 200, "PATCH");
  if (provider) await settings([
    { key: "agent.provider", value: provider },
    { key: "agent.model", value: "test-model" },
    { key: "agent.apiKey", value: "test-only" },
    { key: "agent.providerRegion", value: "本机" },
    { key: "agent.baseUrl", value: "http://127.0.0.1:11434/v1" },
  ]);
  const { id } = await req("/api/profiles", {
    profile: makeA18HomeProfile(s.ctx.templates.current().manifest,"示例周"),
    initialAssessment: { schema: core.ASSESS_FORMAT, date: "2026-11-02", kind:"入门", base:0,
      tests:[{ id:"pushup-test", level:2, value:8 }], conclusion:{} },
  },201);
  const path = "/api/profiles/" + id;
  const read = () => req(path + "/schedule");
  const { templateHash,date,version } = await read();
  const snapshot = { templateHash,date,expectedVersion:version };
  const model = path + "/schedule/model";
  const prepare = (extra:Record<string,unknown>={}, status=200) =>
    req(model + "/prepare",{ ...snapshot, entries, preferences:["周日少外出"], holds:[], swap:[wed,sun], ...extra },status);
  const rank = (requestId:string,status=200) => req(model+"/rank", {requestId,confirmOnce:true}, status);
  const commit = (items:unknown) => req(path+"/calendar", { ...snapshot, entries:items, action:"publish",pilotRevision:1 });
  return { id,db:s.ctx.getDb(),s,req,send,settings,model,prepare,rank,read,commit };
}

function reply(summary:any, provider="deepseek") {
  const [a,b]=summary.候选;
  const text=JSON.stringify({order:[b.编号,a.编号],reason:b.匹配[0]});
  const body = provider==="openai"
    ? { id:"resp", created_at:1, model:"test-model", status:"completed", usage:{input_tokens:1,output_tokens:1},
        output:[{ type:"message", id:"msg", role:"assistant",content:[{type:"output_text",text,annotations:[]}] }] }
    : provider==="anthropic"
    ? {id:"msg",model:"test-model",type:"message",role:"assistant",stop_reason:"end_turn",
        content:[{type:"text",text}],usage:{input_tokens:1,output_tokens:1}}
    : { id:"reply", object:"chat.completion", created:1, model:"test-model",
        choices:[{index:0,message:{role:"assistant",content:text},finish_reason:"stop"}] };
  return Response.json(body);
}

describe("可选模型排课", {timeout:30_000}, ()=>{
  it.each(["openai-compatible","deepseek","anthropic","openai"])("%s 只发本轮摘要，选择乙后再由本人发布",async provider=>{
    const f = await setup(provider);
    const p = await f.prepare();
    expect(p.summary.候选).toHaveLength(2);
    expect(f.send).not.toHaveBeenCalled();
    f.send.mockResolvedValueOnce(reply(p.summary,provider));
    const result = await f.rank(p.requestId);
    expect(f.send).toHaveBeenCalledTimes(1);
    const init = f.send.mock.calls[0][1]!;
    expect(init.redirect).toBe("error");
    const raw = String(init.body);
    expect(raw).toContain(p.summary.候选[1].编号);
    expect(raw).not.toContain(f.id);
    expect(raw).not.toMatch(/示例周|2026-|19:30|20:00|mindful|stretch|健康信息|templateHash|profileId|筛查|tools":\[\{/);
    expect(result).toMatchObject({same:false,reason:"周日少外出",entries:[recovery(wed,"mindful"),recovery(sun,"stretch")]});
    expect((await f.read()).calendar.published).toEqual([]);
    await f.rank(p.requestId,409);
    expect(f.send).toHaveBeenCalledTimes(1);
    await f.commit(result.entries);
    expect((await f.read()).calendar.published).toMatchObject(result.entries);
    expect(f.db.prepare("SELECT count(*) AS n FROM agent_threads").get()?.n).toBe(0);
    expect(f.db.prepare("SELECT count(*) AS n FROM audit_logs WHERE action='schedule.rank_once'").get()?.n).toBe(1);
  });
  it("未配置时不调用模型，原周照常发布",async()=>{
    const f=await setup("");
    expect(await f.req(f.model)).toMatchObject({available:false});
    await f.prepare({},409);
    await f.commit(entries);
    expect(f.send).not.toHaveBeenCalled();
  });
  it("活动搭配计入同周未改动的已发活动，不推荐把交替安排改成连续两次拉伸",async()=>{
    const f=await setup();
    const tue="2026-11-03", fri="2026-11-06";
    const draft={entries:[recovery(tue,"walk"),recovery(fri,"walk"),recovery(sun,"stretch")],
      preferences:["活动换着来"],swap:[fri,sun]};
    expect((await f.prepare(draft)).summary.候选).toHaveLength(2);
    const {version}=await f.commit([recovery(wed,"stretch")]);
    expect(await f.prepare({...draft,expectedVersion:version})).toEqual({ruleOnly:true});
    expect(f.send).not.toHaveBeenCalled();
  });
  it("正式课未通过真实出课核对时，候选预检和已获一次授权的排序都拒绝外发",async()=>{
    const f=await setup();
    const draft={entries:[{kind:"formal",date:wed,day:"C",start:"17:30",end:"19:25"}],
      swap:undefined,preferences:["主课早点结束"],alternate:{date:wed,start:"15:20",end:"17:20"}};
    const {requestId}=await f.prepare(draft);
    const check=vi.spyOn(core,"exportProfileCourse").mockReturnValue({
      course:null,envelope:null,follow:[],notes:[],preGateFailed:false,
      issues:[{level:"error",path:"",message:"合成出课失败"}],
    });
    try {
      await f.rank(requestId,422);
      await f.prepare(draft,422);
      expect(check).toHaveBeenCalled();
      expect(f.send).not.toHaveBeenCalled();
      expect(f.db.prepare("SELECT count(*) AS n FROM audit_logs WHERE action='schedule.rank_once'").get()?.n).toBe(0);
    } finally { check.mockRestore(); }
  });
  it("无有效备选、占位、撤销和迟到的提交均不外发",async()=>{
    const f=await setup();
    expect(await f.prepare({swap:undefined})).toEqual({ruleOnly:true});
    await f.prepare({holds:[{date:wed,start:"19:00",end:"21:00"}]},422);
    const {requestId}=await f.prepare();
    await f.req(f.model+"/cancel",{requestId});
    await f.rank(requestId,409);
    const p=await f.prepare();
    f.s.setNow(new Date("2026-11-03T03:00:00Z"));
    await f.rank(p.requestId,409);
    expect(f.send).not.toHaveBeenCalled();
  });
  it("双击、限流都不重试，仍可发布原课表",async()=>{
    const f=await setup();
    const {requestId}=await f.prepare();
    const [a]=await Promise.all([f.rank(requestId),f.rank(requestId,409)]);
    expect(a.ruleOnly).toBe(true);
    expect(f.send).toHaveBeenCalledTimes(1);
    await f.commit(entries);
    expect((await f.read()).calendar.published).toMatchObject(entries);
  });
  it("改课预览只比较另一可用时段，保留两次散步，冲突时零请求",async()=>{
    const f=await setup();
    const lunch = { ...recovery(wed,"lunch"), start:"12:00",end:"12:30" };
    const formal = {kind:"formal",date:wed,day:"C",start:"17:30",end:"19:25"};
    const base = { entries:[lunch,formal,recovery(wed,"walk")],swap:undefined,preferences:["主课早点结束"] };
    const alternate = {date:wed,start:"15:20",end:"17:20"};
    expect(await f.prepare({...base,alternate,holds:[{date:wed,start:"16:00",end:"16:30"}]})).toEqual({ruleOnly:true});
    expect(await f.prepare({...base,alternate:{...alternate,start:"12:15"}})).toEqual({ruleOnly:true});
    expect(f.send).not.toHaveBeenCalled();
    const p=await f.prepare({...base,alternate});
    f.send.mockResolvedValueOnce(reply(p.summary));
    expect((await f.rank(p.requestId)).entries).toEqual([lunch,{...formal,...alternate},recovery(wed,"walk")]);
    expect(f.send).toHaveBeenCalledOnce();
    expect(String(f.send.mock.calls[0][1]?.body)).not.toMatch(/17:20|2026-|lunch|walk|15:20/);
    expect((await f.read()).calendar.published).toEqual([]);
  });
  it("上游未回应超时后保留规则版，不重试、不显示迟到建议",async()=>{
    const f=await setup();
    const p=await f.prepare();
    let complete!:()=>void;
    f.send.mockImplementationOnce(async()=>new Promise<Response>(resolve=>{complete=()=>resolve(reply(p.summary));}));
    expect(await f.rank(p.requestId)).toEqual({ruleOnly:true});
    complete();
    expect(f.send).toHaveBeenCalledOnce();
    expect(f.send.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(hasActiveProfileTurn(f.db,f.id)).toBe(false);
    await f.rank(p.requestId,409);
  },20_000);
  it("换模型后旧授权失效，代管身份无权使用",async()=>{
    const f=await setup();
    const {requestId}=await f.prepare();
    await f.settings([{key:"agent.model",value:"another-model"}]);
    await f.rank(requestId,409);
    f.db.prepare("UPDATE profiles SET is_managed=1 WHERE id=?").run(f.id);
    expect((await f.req(f.model)).available).toBe(false);
    await f.prepare({},403);
    expect(f.send).not.toHaveBeenCalled();
  });
  it("档案撤回中断正在排序的请求，丢弃迟到响应",async()=>{
    const f=await setup();
    const p=await f.prepare();
    let late!:()=>void;
    f.send.mockImplementationOnce(async()=>new Promise<Response>(resolve=>{late=()=>resolve(reply(p.summary));}));
    const pending=f.rank(p.requestId);
    await vi.waitFor(()=>expect(f.send).toHaveBeenCalledOnce());
    expect(hasActiveProfileTurn(f.db,f.id)).toBe(true);
    expect(abortTurnsForProfile(f.db,f.id)).toBe(1);
    late();
    expect((await pending).ruleOnly).toBe(true);
    expect(hasActiveProfileTurn(f.db,f.id)).toBe(false);
  });
  it("无效代号、重复、不符理由、额外指令一律丢弃",async()=>{
    const f=await setup();
    const p=await f.prepare();
    const [a,b]=p.summary.候选.map((x:any)=>x.编号);
    for(const bad of [
      {order:[a,a],reason:"保留原方案"},{order:[a],reason:"保留原方案"},
      {order:[a,"extra"],reason:"保留原方案"},{order:[a,b],reason:"周日少外出"},
      {order:[a,b],reason:"保留原方案",publish:true},
    ]) expect(()=>readRanking(JSON.stringify(bad),p.summary)).toThrow();
    f.send.mockResolvedValueOnce(Response.json({choices:[{message:{role:"assistant",content:"{}"},finish_reason:"stop"}]}));
    expect(await f.rank(p.requestId)).toEqual({ruleOnly:true});
    expect((await f.read()).calendar.published).toEqual([]);
  });
});
