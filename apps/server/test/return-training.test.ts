import { createSession } from "../src/auth/middleware.ts";
import { afterEach, describe, expect, it } from "vitest";
import { addDays, ASSESS_FORMAT, buildSession, DAY_FORMAT, DECLARATION, buildReviewRecord } from "@yangxia/course-core";
import { createTestServer, extractSessionCookie, makeA18HomeProfile, screeningAllNo, passTrainingWeek, TEST_SETUP_CODE, type TestServerHandle } from "./helpers.ts";
import { loadProfileState } from "../src/db/bundle.ts";

let server: TestServerHandle | null;
afterEach(() => { server?.cleanup(); server = null; });

const day = (offset: number) => addDays("2026-11-02", offset);
const signIn = { username: "admin", password: "AdminPassword123" };


const products = ["18-39岁-居家版", "18-39岁-纯徒手版", "40-64岁-居家版", "40-64岁-纯徒手版"];
async function fixture(product = products[0]) {
  const headers: Record<string,string> = { "Content-Type": "application/json", "X-YangXia-Calendar": "1" };
  const s = server = await createTestServer();
  const init = await s.req("/api/setup/init", {
    method: "POST", headers, body: JSON.stringify({ ...signIn, setupCode: TEST_SETUP_CODE }),
  });
  let cookie = extractSessionCookie(init);
  async function at(offset: number) {
    s.setNow(new Date(day(offset) + "T03:00:00Z"));
    cookie = extractSessionCookie(await s.req("/api/auth/login", {
      method: "POST", headers, origin: "http://localhost", body: JSON.stringify(signIn),
    }));
  }
  async function request(path: string, body?: unknown, status = 200, method = body ? "POST" : "GET") {
    const r = await s.req(path, { prepareAdultFixture: true, method, headers, cookie, csrf: true, origin: "http://localhost",
      body: body ? JSON.stringify(body) : undefined });
    const result = await r.json();
    expect(r.status, path + " " + JSON.stringify(result).slice(0, 500)).toBe(status);
    return result;
  }
  const db = s.ctx.getDb(), manifest = s.ctx.templates.current().manifest;
  const older = product.startsWith("40"), bw = product.includes("徒手");
  const profile = makeA18HomeProfile(manifest,"测恢复",{ product, venue:bw?"bw":"home",
    choices: bw ? ["no-row-support"] : ["table-row"],
    ...(older ? {age:"a40",stage:"40–64 岁",birth:"1978-01",screening:screeningAllNo(manifest,"a40")} : {}) });
  profile.segments[0].product = product;
  const { id } = await request("/api/profiles", {
    profile, initialAssessment:{schema:ASSESS_FORMAT,date:day(0),kind:"入门",base:0,conclusion:{},
      ...(older?{prereqs:{checkup:true,bpOk:true}}:{}),
      tests:[{id:"pushup-test",level:2,value:8},...(bw?[{id:"wallsit-test",value:20}]:[])]},
  },201);
  const path = "/api/profiles/"+id;
  const state = () => loadProfileState(db,id,{now:s.ctx.now()});
  headers["X-YangXia-Grant"] = state().meta.grant_id!;
  const api = (route:string, body?:unknown,status?:number) => request(path+route,body,status);
  const clock = () => ({expectedVersion:state().meta.version,date:s.ctx.now().toISOString().slice(0,10),
    templateHash:s.ctx.templates.current().templateHash});
  const lesson = (n:number,half=false) => ({date:day(n),kind:"formal",day:"A",start:"16:00",end:"18:00",half});
  const form = async () => api("/reviews/form",{});
  const draft = async (trainings=0) => {
    const { form:f, returnDue } = await form();
    expect(returnDue).toBe(true);
    return { ...clock(),startDate:f.start,week:f.week,next:"repeat",operationId:crypto.randomUUID(),
      intervalChecked:true, gapClear:true, reviewMd:DECLARATION,reviewJson:buildReviewRecord(f,{
        trainings,symptoms:false,"habits.散步":0,"habits.冥想":0,
      }) };
  };
  const submit = async (body:object) => {
    const preview = await api("/return-training",{...body,preview:true});
    const confirmed = {...body,preview:false,confirmation:preview.confirmation};
    const outcome = await api("/return-training",confirmed);
    return { preview, confirmed, outcome };
  };
  const train = () => passTrainingWeek(s,cookie,id,day(0),1,{date:clock().date});
  const phone = async () => {
    const session=createSession(db,{ userId:state().meta.owner_user_id,kind:"mobile_account",boundProfileId:null,now:s.getNow() });
    const response=await s.req("/api/mobile/today?profileId="+id,{token:session.token,
      headers:{...headers,"X-YangXia-Activities":"1"}});
    expect(response.status).toBe(200);
    return response.json();
  };
  return {templates:s.ctx.templates.current(),phone,db, state, train, api, clock, lesson, headers, draft, submit, at, form, request, id};
}

describe("未点暂停，原周过期后从今天接续",()=>{
  it.each(products)("%s 未练也不默认零次，不空推四周，预览无副作用，恢复后半量发布",async product=>{
    const f=await fixture(product);
    await f.api("/calendar",{...f.clock(),action:"publish",pilotRevision:1,entries:[f.lesson(0)]});
    await f.at(35);
    const before=await f.api("/schedule");
    expect(before.calendar.returning).toMatchObject({start:day(0),end:day(6),gapRequired:true,
      saved:false,unmatched:[],blockers:[],attempt:1});
    const body=await f.draft(), version=f.clock().expectedVersion;
    const preview=await f.api("/return-training",{...body,preview:true});
    expect(preview).toMatchObject({start:day(35),end:day(41),gapRecorded:true,attempt:2,week:1,half:true});
    expect(f.state().bundle.profile.segments).toHaveLength(1);
    expect(f.state().bundle.assessments).toHaveLength(1);
    expect(f.state().meta.version).toBe(version);
    expect(f.state().bundle.reviewData).toEqual({});
    const q={...body,preview:false,confirmation:preview.confirmation};
    await f.api("/return-training",{...q,confirmation:"0".repeat(64)},409);
    expect(f.state().bundle.assessments).toHaveLength(1);
    const saved=await f.api("/return-training",q);
    expect(saved).toEqual({...preview,version:version+1});
    expect(await f.api("/return-training",q)).toEqual(saved);
    expect(f.state().bundle.profile.segments.map((x:{ start:string })=>x.start)).toEqual([day(0),day(35)]);
    expect(f.state().bundle.pausedWeekStarts??[]).toEqual([]);
    expect(f.state().bundle.resumeWeekStarts).toEqual([day(0)]);
    const schedule=await f.api("/schedule");
    expect(schedule.calendar).toMatchObject({returnStart:day(35),returnHalf:true,weekStart:day(35)});
    expect(schedule.calendar.returning).toBeUndefined();
    const receipt={operationId:q.operationId,confirmation:q.confirmation};
    expect(await f.api("/return-training/receipt",receipt)).toMatchObject({found:true,start:day(35),attempt:2,version:version+1});
    expect(await f.api("/return-training/receipt",{...receipt,confirmation:"1".repeat(64)})).toMatchObject({found:false});
    const publish={...f.clock(),action:"publish",pilotRevision:1,entries:[f.lesson(35,true)]};
    await f.api("/calendar/preview",publish);
    expect(f.state().activeCourseRows).toHaveLength(0);
    await f.api("/calendar",publish);
    expect(f.state().activeCourseRows.length).toBeGreaterThan(0);
    const phone=await f.phone();
    expect(phone.dayState.calendar.assignments).toMatchObject([{date:day(35),day:"A",half:true}]);
    expect(phone.activeCourses.length).toBeGreaterThan(0);
    expect(phone.dayState.starts).toEqual([]);
    expect((await f.api("/return-training/receipt",receipt)).currentVersion).toBe(version+2);
  });
  it("迟评当时仍是末周，开周后原件可重放，不允许追填原遍或挪到新周",async()=>{
    const f=await fixture();
    await f.at(15);
    const original=await f.train();
    await f.at(35);
    expect((await f.api("/schedule")).calendar.returning).toMatchObject({lateMastery:true,masteryDate:day(15)});
    const body={...await f.draft(4),next:"advance"};
    const { preview }=await f.submit(body);
    expect(preview).toMatchObject({week:2,keepTraining:false});
    const history=await f.api("/reviews/form",{startDate:day(0)});
    expect(history.returnWeek).toBe(true);
    expect(history.weeks[0].assessments).toContain("培训");
    const file=f.state().bundle.assessments.find(x=>x.raw.kind==="培训");
    expect(file?.beforeResume).toBe(true);
    expect(file?.raw).toEqual(original.assessment);
    await f.api("/assessments",{record:{...original.assessment,date:day(10)}},422);
    expect(f.state().bundle.assessments.filter(x=>x.raw.kind==="培训")).toHaveLength(1);
  });

  it("原周正数会改变中断门槛，错答时整单回滚，保存过的原周只读复用",async()=>{
    const f=await fixture();
    await f.at(29);
    expect((await f.api("/schedule")).calendar.returning).toMatchObject({gapRequired:true,gapIfTrained:false});
    const draft=await f.draft(1);
    await f.api("/return-training",{...draft,preview:true},422);
    expect(f.state().bundle.reviewData).toEqual({});
    const {startDate,week,reviewMd,reviewJson}=draft;
    await f.api("/reviews",{startDate,week,reviewJson,reviewMd},201);
    const before=await f.form();
    expect(before.saved.record.trainings).toBe(1);
    const body={...f.clock(),startDate,week,next:"repeat",operationId:draft.operationId,intervalChecked:true};
    await f.api("/return-training",{...body,reviewJson,reviewMd,preview:true},422);
    const {preview}=await f.submit(body);
    expect(preview.gapRecorded).toBe(false);
    expect(f.state().bundle.assessments).toHaveLength(1);
    expect((await f.api("/reviews/form",{startDate})).history).toEqual([]);
  });

  it("当日过时、半量混入常规均整批拒绝，已恢复的新周与未选日期草稿不丢失",async()=>{
    const f=await fixture();
    await f.at(35);
    const first=f.lesson(35,true), later={...f.lesson(37),day:"C"};
    await f.api("/calendar",{...f.clock(),action:"save",entries:[first,later],pilotRevision:1});
    await f.submit(await f.draft());
    const post={...f.clock(),action:"publish",pilotRevision:1};
    for(const entries of [[{...first,start:"08:00",end:"10:00"}],[first,later]]) {
      for(const path of ["/calendar/preview","/calendar"]) await f.api(path,{...post,entries},422);
    }
    expect(f.state().bundle.profile.segments).toHaveLength(2);
    expect(f.state().activeCourseRows).toHaveLength(0);
    expect((await f.api("/schedule")).calendar.drafts).toHaveLength(2);
    await f.api("/calendar",{...post,entries:[first]});
    expect((await f.api("/schedule")).calendar.drafts).toMatchObject([{date:day(37)}]);
  });

  it("同号换内容、跨日、换授权、另一端先保存均不可用旧确认",async()=>{
    const f=await fixture();
    await f.at(35);
    const body=await f.draft();
    const preview=await f.api("/return-training",{...body,preview:true});
    const q={...body,preview:false,confirmation:preview.confirmation};
    const grant=f.headers["X-YangXia-Grant"];
    f.headers["X-YangXia-Grant"]="different";
    await f.api("/return-training",q,409);
    f.headers["X-YangXia-Grant"]=grant;
    await f.api("/return-training",{...q,reviewMd:DECLARATION+"\n复核。"},409);
    await f.api("/return-training",{...q,templateHash:"stale"},409);
    await f.at(36);
    await f.api("/return-training",q,409);
    expect(f.state().bundle.reviewData).toEqual({});
    const current=await f.draft();
    const other=await f.api("/return-training",{...current,preview:true});
    await f.api("/calendar",{...f.clock(),action:"save",pilotRevision:1,entries:[f.lesson(36)]});
    await f.api("/return-training",{...current,preview:false,confirmation:other.confirmation},409);
    expect(f.state().bundle.profile.segments).toHaveLength(1);
    expect((await f.api("/schedule")).calendar.drafts).toHaveLength(1);
  });

  it("保存零练后第八天旧课实练，到恢复日可原样核对七天，间隔记录不挪回原周", async()=>{
    const f=await fixture();
    const item=await f.api("/courses/publish",{day:"A",week:1},201);
    await f.at(6);
    const original={startDate:day(0),week:1,reviewMd:DECLARATION,reviewJson:{trainings:0,symptoms:false,moves:[]}};
    await f.api("/reviews",original,201);
    await f.at(7);
    const date=day(7), symptoms={pain:false,dizzy:false,chest:false};
    await f.request("/api/mobile/day-events",{profileId:f.id,event:{
      schema:DAY_FORMAT,id:"return-gap-session",date,decision:"照常",symptoms,courseRecordId:item.id,
      batchId:item.batchId,variant:"",half:false,part:1,parts:item.parts.length,
    }},201);
    const session=buildSession(item.envelope.course,{
      startedAt:new Date(date+"T02:00:00Z"),endedAt:new Date(date+"T02:30:00Z"),feeling:"正好",symptoms,setsDone:{0:1},
    });
    await f.request("/api/mobile/sessions",{profileId:f.id,courseRecordId:item.id,startEventId:"return-gap-session",
      courseSnapshotHash:item.snapshotHash,session,idempotencyKey:"return-gap-session"},201);
    expect(f.state().meta.has_conflict).toBe(1);
    await f.at(14);
    expect((await f.api("/schedule")).calendar.returning).toMatchObject({intervalDates:[date],intervalTrainings:1});
    const read=await f.form();
    expect(read).toMatchObject({returnRecheck:true,form:{minTrainings:0},saved:{record:{trainings:0}}});
    const data={...original,expectedVersion:read.version,expectedDate:day(14),templateHash:f.clock().templateHash};
    await f.api("/reviews",{...data,templateHash:"old"},409);
    await f.api("/reviews",{...data,expectedDate:day(13)},409);
    expect(f.state().meta.has_conflict).toBe(1);
    await f.api("/reviews",data,201);
    expect(f.state().meta.has_conflict).toBe(0);
    expect((await f.form()).saved).toEqual(read.saved);
    const {preview}=await f.submit({...f.clock(),startDate:day(0),week:1,next:"repeat",operationId:crypto.randomUUID(),intervalChecked:true});
    expect(preview).toMatchObject({week:1,attempt:2,start:day(14)});
  });

  it("旧的无日期课只在本人确认恢复后停用，原周过期不再新发",async()=>{
    const f=await fixture();
    await f.at(13);
    await f.api("/courses/publish",{day:"A",week:1},201);
    await f.at(14);
    const ids=f.state().activeCourseRows.map(x=>x.id);
    expect(ids.length).toBeGreaterThan(0);
    await f.api("/courses/publish",{day:"B",week:1},422);
    const draft={...await f.draft(),gapClear:undefined};
    const preview=await f.api("/return-training",{...draft,preview:true});
    expect(preview.retired).toBe(ids.length);
    expect(f.state().activeCourseRows.map(x=>x.id)).toEqual(ids);
    await f.api("/return-training",{...draft,preview:false,confirmation:preview.confirmation});
    expect(f.state().activeCourseRows).toHaveLength(0);
  });

  it("原手机迟传间隔实练，保留这次练习后重新核对已发后周，不恢复失效的进阶",async()=>{
    const f=await fixture(), item=await f.api("/courses/publish",{day:"A",week:1},201);
    await f.at(6);
    await f.train();
    await f.at(14);
    await f.submit({...await f.draft(4),next:"advance",gapClear:undefined});
    await f.api("/calendar",{...f.clock(),action:"publish",entries:[f.lesson(14)],pilotRevision:1});
    expect(f.state().activeCourseRows.length).toBeGreaterThan(0);
    const date=day(8), symptoms={pain:false,dizzy:false,chest:false};
    await f.request("/api/mobile/day-events",{profileId:f.id,offline:true,event:{
      schema:DAY_FORMAT,id:"late-gap",date,decision:"照常",symptoms,courseRecordId:item.id,
      batchId:item.batchId,variant:"",half:false,part:1,parts:item.parts.length,
    }},201);
    const session=buildSession(item.envelope.course,{
      startedAt:new Date(date+"T02:00:00Z"),endedAt:new Date(date+"T02:30:00Z"),feeling:"正好",symptoms,setsDone:{0:1},
    });
    await f.request("/api/mobile/sessions",{profileId:f.id,courseRecordId:item.id,startEventId:"late-gap",
      courseSnapshotHash:item.snapshotHash,session,idempotencyKey:"late-gap"},201);
    const pending=await f.api("/day-overview");
    expect(pending.conflicts).toMatchObject([{date,options:[{id:"late-gap"}]}]);
    await f.api("/day-conflicts/resolve",{expectedVersion:pending.version,key:pending.conflicts[0].key,keep:["late-gap"]});
    expect(f.state().bundle.sessions).toHaveLength(1);
    expect(f.state().meta.has_conflict).toBe(1);
    expect(f.state().activeCourseRows).toHaveLength(0);
    expect((await f.phone()).activeCourseRecordIds).toEqual([]);
    const read=await f.api("/reviews/form",{focusConflict:true});
    expect(read.focus).toBe(day(0));
    expect(read.form.minTrainings).toBe(0);
    expect(read.saved.record.trainings).toBe(4);
    expect(read.form.pauseGap).toMatchObject({trained:true});
  });

  it("未交接时第八天实练不能追加为原周加量依据，不让已存进度到恢复日才反判",async()=>{
    const product=products[1], f=await fixture(product);
    const base={date:day(0),move:"squat",field:"level",to:1,rule:"建档"};
    await f.api("/progress-log",{entries:[base]});
    const {envelope:{course}}=await f.api("/courses/publish",{week:1,day:"A"},201);
    const ladder=f.templates.plans!.products[product].ladders?.squat??[];
    const items=course.blocks.flatMap((b:{items:object[]})=>b.items);
    const index=items.findIndex((it:{exercise:string})=>ladder.some(l=>l.exercise===it.exercise));
    expect(index).toBeGreaterThanOrEqual(0);
    await f.at(8);
    const session=buildSession(course,{startedAt:new Date(day(7)+"T01:00Z"),endedAt:new Date(day(7)+"T01:30Z"),
      feeling:"正好",symptoms:{pain:false,chest:false,dizzy:false},setsDone:{[index]:items[index].sets},
      perItem:{[index]:{feel:"做到上限还很轻松"}}});
    await f.request("/api/mobile/sessions",{profileId:f.id,session},201);
    const evidence=(await f.api("/progress/form")).form.evidence.sessions[0].value;
    const entry={date:day(8),move:"squat",field:"level",to:2,rule:"找级",evidence};
    const rejected=await f.api("/progress-log",{entries:[entry]},422);
    expect(JSON.stringify(rejected)).toContain("PROGRESS_GAP_EVIDENCE");
    expect(f.state().bundle.profile.progress.squat.level).toBe(1);
    await f.at(14);
    expect((await f.api("/schedule")).calendar.returning.blockers).toEqual([]);
    // 隔离副本还原没有可靠写入证明的旧进度。提示具体日期和核对入口，不用改写原件。
    const old=f.state().bundle.profile;
    old.progress.squat.level=2;
    old.progressLog.push(entry);
    f.db.prepare("UPDATE profiles SET profile_json=? WHERE id=?").run(JSON.stringify(old),f.id);
    const blocked=(await f.api("/schedule")).calendar.returning.blockers;
    expect(blocked).toContainEqual(expect.objectContaining({code:"PROGRESS_GAP_EVIDENCE",start:day(0),target:"review",
      message:expect.stringContaining(day(7))}));
    expect(f.state().bundle.profile.progressLog.at(-1)).toEqual(entry);
  });

  it("第 14 天偏移起转接续，旧调用不能盲推过期周。真实暂停走原入口",async()=>{
    const f=await fixture();
    await f.at(13);
    expect((await f.api("/schedule")).calendar.returning).toBeUndefined();
    await f.at(14);
    const {startDate,week,reviewJson,reviewMd}=await f.draft();
    expect((await f.api("/schedule")).calendar.returning).toMatchObject({gapRequired:false});
    await f.api("/reviews",{startDate,week,reviewJson,reviewMd,next:"repeat"},409);
    await f.train();
    await f.api("/calendar",{...f.clock(),action:"pause",confirmReplace:true});
    expect((await f.api("/schedule")).calendar.returning).toBeUndefined();
    await f.api("/reviews",{startDate,week,reviewJson,reviewMd},201);
    await f.api("/calendar",{...f.clock(),action:"resume",next:"advance"});
    expect(f.state().bundle.profile.segments.at(-1)).toMatchObject({week:2,start:day(14)});
    expect(f.state().bundle.assessments.find(a=>a.raw.kind==="培训")?.beforeResume).toBe(true);
  });
});
