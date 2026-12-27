import { describe, expect, it } from "vitest";
import { decideReadiness, type ReadinessSpec } from "../src/day.ts";
import { fixtureRules } from "./helpers.ts";

const products = fixtureRules().readiness!.byProduct;
const senior = "65岁以上-椅子辅助版", teen = "13-17岁-纯徒手版";
const waiting = /几分钟.*缓解|慢慢走走|停下、坐下|立即停下，坐好/;

for (const phase of ["", "（稳定期）"]) describe("分龄停练提示 " + (phase || "起始期"), () => {
  const older = products[senior + phase], youth = products[teen + phase];
  it("新旧版晕倒条件都在进食说明前，不把持续头晕说成已晕倒", () => {
    for (const spec of [older, youth]) {
      const legacy = { ...spec, questions: spec.questions.map(q => q.id === "dizzyMedical"
        ? { ...q, notice: "停练，照安全须知就医。" } : q) };
      for (const rules of [spec, legacy]) {
        const result = decideReadiness(rules, spec.age === "a65" ? ["glucoseSymptoms", "dizzyMedical"] : ["dizzyMedical"]);
        expect(result.medical).toBe(true);
        expect(result.notices[0]).toMatch(/^如有人晕倒.*120.*就医/);
        expect(result.notices.join("")).not.toContain("已经晕倒");
        if (spec.age === "a13") expect(result.notices[0]).toContain("大人");
        else {
          expect(result.notices.slice(1).join("")).toContain("不能安全吞咽");
          expect(result.notices.join("")).not.toMatch(/才可以吃糖|先吃糖/);
        }
      }
    }
  });
  it("旧版等待文字单独读入也只显示当前指引，不改写题目", () => {
    for (const spec of [older, youth]) {
      const notice = spec.age === "a65" ? "坐下休息几分钟仍不缓解" : "胸痛、胸闷休息几分钟不缓解";
      const rules = { ...spec, questions: spec.questions.map(q => q.id === "chest" ? { ...q, notice } : q) };
      const r = decideReadiness(rules, ["chest"]);
      expect(r.notices[0]).toContain("120");
      expect(r.notices.join("")).not.toContain("几分钟");
      expect(rules.questions.find(q=>q.id === "chest")?.notice).toBe(notice);
    }
  });
  it.each([["chest","sleep"],["chest","tired"],["glucoseChest","sleep"],["glucoseSpeech","chest"],
    ["glucoseDizzy","chest"],["glucoseSymptoms","chest"]])("长者 %s 与 %s 先呈现紧急处理且不建议散步", (a,b) => {
    const r = decideReadiness(older,[a,b]);
    expect(r).toMatchObject({decision:"今天不练",medical:true,symptoms:{chest:true},variants:[],relax:[],optionalRest:false});
    const note = r.notices.join("");
    expect(note).not.toMatch(waiting);
    expect(r.notices[0]).toContain("120");
    if (a.startsWith("glucose")) {
      expect(note).toContain("吞咽");
      expect(note).toMatch(/不(要)?喂/);
      expect(note).not.toMatch(/先吃糖|才可以吃糖|才可吃糖/);
    }
    if(a === "glucoseSpeech") expect(note).toContain("说话不清");
  });
  it("单独疲劳不增加就医或不适，低血糖单项保留有条件的处理",()=>{
    for (const id of ["sleep","tired"]) {
      const r=decideReadiness(older,[id]);
      expect(r.decision).toBe("今天不练");
      expect(r.symptoms.chest).toBe(false);
      expect(r.medical).toBeUndefined();
      expect(r.notices.join("")).not.toMatch(/120|慢慢走走/);
    }
    const sugar=decideReadiness(older,["glucoseSymptoms"]).notices.join("");
    expect(sugar).toMatch(/清醒.*吞咽.*吃糖/);
    expect(sugar).toContain("扶稳");
    expect(sugar).not.toMatch(waiting);
  });
  it("病后与天热、撞头停止信号不互相覆盖",()=>{
    const r = decideReadiness(youth,["hot","illChest","head-medical"],"A");
    const note=r.notices.join("");
    expect(r).toMatchObject({decision:"今天不练",medical:true,recovery:"teen",variants:[],relax:[]});
    expect(note).not.toMatch(/几分钟.*缓解|少做一组/);
    expect(note).toMatch(/撞头|昏迷/);
    expect(note).toMatch(/家长|大人/);
    expect(note).toMatch(/病后/);
    expect(r.notices[0]).toMatch(/胸.*120/);
  });
  it("旧规则按来源纠正旧句，不改写原告知和其他就医信息",()=>{
    function legacy(spec: ReadinessSpec, text: Record<string,string>){
      return {...spec,questions:spec.questions.map(q=>({...q,notice:text[q.id]??q.notice}))};
    }
    const s=legacy(older,{chest:"立即停下，坐好，告诉家人，先问医生。胸痛、胸闷或胸口发紧，坐下休息几分钟仍不缓解或伴大汗、气短，马上打 120。",
      sleep:"只在家慢慢走走或者休息。",calf:"单侧小腿，按原要求就医。"});
    const before=JSON.stringify(s);
    const r=decideReadiness(s,["sleep","calf","chest"]);
    expect(r.notices[0]).toMatch(/120.*扶稳/);
    expect(r.notices.join("")).toContain("单侧小腿");
    expect(r.notices.join("")).not.toMatch(waiting);
    expect(JSON.stringify(s)).toBe(before);
    const y=legacy(youth,{illChest:"马上停下，告诉家长，去医院检查。胸痛、胸闷休息几分钟不缓解，或伴大汗、喘不上气、晕倒，马上打 120。恢复前还要核对病后条件。"});
    expect(decideReadiness(y,["illChest"]).notices[0]).toMatch(/120.*家长.*病后/);
  });
});
