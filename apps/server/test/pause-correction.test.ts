import { expect, it } from "vitest";
import { ASSESS_FORMAT, DAY_FORMAT, DECLARATION } from "@yangxia/course-core";
import { createTestServer, extractSessionCookie, makeA18HomeProfile, TEST_SETUP_CODE } from "./helpers.ts";

it.each([false, true])("暂停后补传前周不适，预览更正只能撤销尚未开始的推周（后续已开练 %s）", async started => {
  const s = await createTestServer();
  const headers = {"Content-Type":"application/json","X-YangXia-Calendar":"1"};
  const credentials = { username:"admin", password:"AdminPassword123" };
  const signIn = async (path:string,data:object) => extractSessionCookie(await s.req(path,{
    method:"POST", headers, origin:"http://localhost", body:JSON.stringify(data),
  }));
  try {
    let cookie = await signIn("/api/setup/init",{...credentials, setupCode:TEST_SETUP_CODE});
    const request = async (path:string,body?:object,status=body ? 201 : 200) => {
      const r=await s.req(path,{prepareAdultFixture:true,method:body?"POST":"GET",cookie,headers,csrf:true,
        origin:"http://localhost",body:body ? JSON.stringify(body) : undefined});
      const result=await r.json();
      expect(r.status, path+" "+JSON.stringify(result).slice(0,350)).toBe(status);
      return result;
    };
    const startDate = "2026-11-02", date = "2026-11-09";
    const {id}=await request("/api/profiles", {
      profile:makeA18HomeProfile(s.ctx.templates.current().manifest, "复核甲"),
      initialAssessment: { schema: ASSESS_FORMAT, date:startDate, kind: "入门", base: 2,
        tests:[{id:"pushup-test",level:3,value:10}], conclusion:{} },
    });
    const path="/api/profiles/"+id;
    s.setNow(new Date(date+"T03:00:00Z"));
    cookie=await signIn("/api/auth/login",credentials);
    const original = { startDate, week:1, reviewJson:{trainings:2,symptoms:false,moves:[]},reviewMd:DECLARATION+"\n\n原周" };
    await request(path+"/reviews",{...original,next:"advance"});
    const symptoms={pain:false,dizzy:false,chest:false};
    if(started) {
      const published=await request(path+"/courses/publish",{day:"A",week:2});
      await request("/api/mobile/day-events",{profileId:id,event:{
        schema:DAY_FORMAT,id:"current",date,decision:"照常",symptoms,
        courseRecordId:published.id,batchId:published.batchId,part:1,parts:published.parts.length,variant:"",half:false,
      }});
    }
    const schedule=()=>request(path+"/schedule");
    const change=async(action:string,status:number)=>{
      const {version,templateHash}=await schedule();
      return request(path+"/calendar",{date,action,expectedVersion:version,templateHash,confirmReplace:true},status);
    };
    await change("pause",200);
    await request("/api/mobile/day-events",{profileId:id,offline:true,event:{
      schema:DAY_FORMAT,id:"late-pain",date:startDate,decision:"今天不练",symptoms:{...symptoms,pain:true},
    }});
    await change("resume",409);
    const form=()=>request(path+"/reviews/form",{startDate},200);
    const before=await form();
    expect(before.form.symptomsLocked).toBe(true);
    const correction={...original,expectedVersion:before.version,reviewJson:{...original.reviewJson,symptoms:true},repeatInstead:true};
    const save=(extra:object,status:number)=>request(path+"/reviews",{...correction,...extra},status);
    if(started) {
      await save({preview:true},422);
      expect((await form()).repeatBlocked).toBeTruthy();
      return;
    }
    await save({preview:true,next:"advance"},409);
    await save({preview:true,profilePatch:{conditions:{}}},409);
    const {preview} = await save({preview:true},200);
    expect(preview.requiresConfirmation).toBe(true);
    expect((await form()).saved.record.symptoms).toBe(false);
    await save({},409);
    await save({confirmation:preview.confirmation},201);
    const after=await form();
    expect(after.history[0].record.symptoms).toBe(false);
    expect(after.saved.record.symptoms).toBe(true);
    expect(after.weeks.map((w:{week:number})=>w.week)).toEqual([1,1]);
    expect((await schedule()).calendar).toMatchObject({paused:true,resumeIssues:[]});
    await change("resume",200);
  } finally { s.cleanup(); }
});
