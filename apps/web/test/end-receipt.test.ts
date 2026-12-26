import { describe, expect, it } from "vitest";
import { checkEnd, clearDatedAnswers, datedEndForm, endWorkspace } from "../src/pages/end-receipt.ts";
import type { AssessmentFormResponse, AssessmentListItem, NextSegmentResponse, ProfileSummary, ReviewFormResponse } from "../src/types.ts";

describe("段末评估按末周和当前采取的唯一评估核对", () => {
  const start = "2026-11-23", date = "2026-11-30", segment = 1, product = "18-39岁-居家版";
  const source = { profileId:"p", start, segment, product, templateHash: "template", version: 6 };
  const record = { kind: "段末", date, segment, tests: [{ id: "pushup-test", value: 8, level: 2 }] };
  const sent = { ...source, version: 5, ids: ["old"], record };
  const row = { id: "new", kind: "段末", date, logicalPath: "new-path", record: { ...record, conclusion: {result:"添装备"} } } as AssessmentListItem;
  const old = { ...row, id: "old", logicalPath: "old-path" };
  const f = { version:6, templateHash:"template", today:date, form:{ product, segment, kind:"段末" }} as AssessmentFormResponse;
  const l = { version:6, assessments:[row, old] };
  const review = { version:6, templateHash:"template", today:date, form:{product, segment, phase:"起始",type:"标准", start, week:4},
    saved:{record:{start, week:4}} } as ReviewFormResponse;
  const profile = { id:"p", currentSegment:{n:1}, product } as ProfileSummary;
  const next = { version:6, segment, status:"ready", basis:{kind:"段末",assessment:"new-path",date},
    current:{ profileId:"p", templateHash:"template", today:date, last:{n:1, start, week:4, product, type:"标准", phase:"起始"}} } as NextSegmentResponse;
  const current = endWorkspace(f, l, review, next, profile);

  it("同一天的重复评估按开段依据识别，已知回执还要核对完整身份",()=>{
    expect(checkEnd(sent,current)).toBe("verified");
    const previous = endWorkspace(f,l,review,{...next,basis:{...next.basis!,assessment:"old-path"}},profile);
    expect(checkEnd(sent,previous)).toBe("changed");
    expect(checkEnd({...sent,receipt:{id:"other",logicalPath:"new-path"}},current)).toBe("changed");
    expect(checkEnd({...sent,receipt:{id:"new",logicalPath:"old-path"}},current)).toBe("changed");
  });
  it("原周、成品、模板版本、评估日期、答案任一不符都不认领",()=>{
    for (const diff of [{profileId:"other"},{start:date},{product:"其他成品"},{templateHash:"changed"},{segment:2},{version:7},{savedReview:false}])
      expect(checkEnd(sent,{...current,...diff})).toBe("changed");
    for (const diff of [{date:start},{tests:[{id:"pushup-test",value:9,level:2}]}])
      expect(checkEnd({...sent,record:{...record,...diff}},current)).toBe("changed");
  });
  it("更早的新增记录和开段依据分别核对，不能借不同答案或错误回执冒领",()=>{
    const earlier = "2026-11-29";
    const added = { ...row, date:earlier, record:{ ...row.record, date:earlier } };
    const workspace = endWorkspace(f,{...l,assessments:[old,added]},review,
      {...next,basis:{...next.basis!,assessment:"old-path"}},profile);
    const request = {...sent,record:{...record,date:earlier}};
    expect(workspace.latest?.id).toBe("old");
    expect(checkEnd(request,workspace)).toBe("verified");
    expect(checkEnd({...request,receipt:{id:"new",logicalPath:"new-path"}},workspace)).toBe("verified");
    expect(checkEnd({...request,receipt:{id:"old",logicalPath:"old-path"}},workspace)).toBe("changed");
    expect(checkEnd({...request,record:{...request.record,tests:[]}},workspace)).toBe("changed");
    expect(checkEnd(request,{...workspace,latest:undefined})).toBe("changed");
  });
  it("当日未选记录不带入数字、目标或同意。当前已停记时禁止倒填",()=>{
    const source = {...f.form, sections:[{id:"body",title:"身体数据",notes:[],fields:[]},{id:"goal",title:"目标",notes:["增肌"],fields:[]}],
      summary:[], bodyDates:[{from:start,rule:"omit" as const},{from:date,rule:"record" as const}]};
    expect(datedEndForm(source,date).form).toBe(source);
    expect(datedEndForm(source,start).form.sections.map(s=>s.id)).toEqual(["goal"]);
    expect(datedEndForm({...source,bodyDates:[{from:start,rule:"stopped"}]},start).blocked).toMatch(/不能补填/);
    expect(clearDatedAnswers({"body.weight":60,goal:"增肌",eatingCheck:"问过","goalConsent.date":date,"tests.x.value":8})).toEqual({"tests.x.value":8});
  });
  it("档案身份与读取版本要一致，重名、被归档、重复编号均不能当成唯一新记录",()=>{
    for (const rows of [[row,row], [row,{...row,id:"dup"}], [old,{...row,archivedSegment:1}]])
      expect(()=>endWorkspace(f,{...l,assessments:rows},review,next,profile)).toThrow();
    expect(()=>endWorkspace(f,l,review,next,{...profile,id:"other"})).toThrow();
    expect(()=>endWorkspace(f,l,{...review,version:7},next,profile)).toThrow();
    expect(()=>endWorkspace(f,l,review,{...next,current:{...next.current!,today:start}},profile)).toThrow();
  });
});
