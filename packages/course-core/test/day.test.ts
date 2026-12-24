import { describe, expect, it } from "vitest";
import {
  ACTIVITY_FORMAT, DAY_FORMAT, checkCourse, coursePartOf, dayEventBlock, decideReadiness, exportCourse, foldDay,
  adverseDays, buildAssessContext, offlineTiming, profileDayState, queryExternalMoves, readinessFor, validateDayEvent, weekDaySummary,
  type DayEvent, type ProfileBundle, type ReadinessEvent,
} from "../src/index.ts";
import { checkProgress } from "../src/progress.ts";
import { fixtureManifest, fixturePlans, fixtureReadProduct, fixtureRules } from "./helpers.ts";

const t = { manifest: fixtureManifest(), plans: fixturePlans(), rules: fixtureRules(), readProduct: fixtureReadProduct };
const adult = "18-39岁-纯徒手版", teen = "13-17岁-纯徒手版", senior = "65岁以上-椅子辅助版";
const date = "2026-11-02", tomorrow = "2026-11-03";
const symptoms = { pain: false, dizzy: false, chest: false };
const event = (patch: Partial<ReadinessEvent> = {}): ReadinessEvent => ({ schema: DAY_FORMAT, id: "e1", date, symptoms, decision: "照常", ...patch });
const start = (patch: Partial<ReadinessEvent> = {}) => event({ batchId: "batch1", courseRecordId: "row1", part: 1, parts: 2, variant: "", half: false, ...patch });
const activity: DayEvent = { schema: ACTIVITY_FORMAT, id: "a1", date, symptoms, minutes: 30, category: "跑步" };
const bundle = (dayEvents: DayEvent[]): ProfileBundle => ({ profile: { timezone: "Asia/Shanghai" }, sessions: [], dayEvents, reviewData: {}, assessments: [], courses: [], docs: [] });

describe("当天状态只保留执行限制和实际活动", () => {
  it("拒绝多余字段、缺项、虚假日期、冲突版本及越界活动", () => {
    for (const raw of [{ ...event(), answers: ["ill"] }, { ...activity, reason: "感冒" }, { ...activity, startedAt: date },
    { ...activity, minutes: 0 }, event({ date: "2026-02-30" }), event({ id: "../x" }), event({ decision: "生病停练" }),
    event({ decision: "精简版" }), start({ part: 3 }), start({ half: true, variant: "grip" }), start({ symptoms: { ...symptoms, dizzy: true } })]) {
      expect(validateDayEvent(raw), JSON.stringify(raw)).not.toEqual([]);
    }
    for (const raw of [event(), start(), activity]) expect(validateDayEvent(raw)).toEqual([]);
  });
  it("同报多项仍保留病后义务、全部不适并停止推荐放松；儿童无自查", () => {
    expect(readinessFor(t, "6-12岁-户外与游戏版（家长版）")).toBeNull();
    const spec = readinessFor(t, adult)!;
    expect(decideReadiness(spec, ["ill", "pain", "dizzy", "chest", "tired"])).toMatchObject({
      decision: "今天不练", symptoms: { pain: true, dizzy: true, chest: true }, recovery: "adult", variants: [], relax: []
    });
    expect(() => decideReadiness(spec, ["unknown"])).toThrow();
    expect(decideReadiness(readinessFor(t, senior)!, ["ill"]).recovery).toBe("senior");
  });
  it("按场地、活动和共同允许版本判定，不回落到更强版本", () => {
    const a = readinessFor(t, adult)!, y = readinessFor(t, teen)!;
    expect(decideReadiness(a, [], "D").variants).toEqual(["", "grip"]);
    expect(decideReadiness(a, ["sleep"]).relax).toEqual(["walk30"]);
    expect(decideReadiness(a, ["reluctant"]).variants.sort()).toEqual(["minimum-push", "minimum-squat"]);
    expect(decideReadiness(y, ["pe", "exam"], "A").variants).toEqual(["pe"]);
    expect(decideReadiness(y, ["pe"], "A")).toMatchObject({optionalRest:true,relax:[]});
    expect(decideReadiness(y, ["pe", "ill"], "A").optionalRest).toBe(false);
    expect(decideReadiness(y, ["pe"], "B").variants).toEqual(["short"]);
    expect(decideReadiness(y, ["cold", "exam"], "A").variants).toEqual([]);
    expect(decideReadiness(readinessFor(t, "18-39岁-健身房版")!, ["time"]).variants).toEqual([]);
  });
  it("补答核销乱序也只清对应的一条，迟报不适锁住报告日，证据归原周", () => {
    const original = event({decision:"今天不练", pending:true});
    const other = {...original,id:"other",date:tomorrow};
    const reply = {date:"2026-11-10",priorDate:date,priorId:original.id};
    const clear = event({...reply,id:"clear",checkedIds:[original.id]});
    const report = event({...reply,id:"late",decision:"今天不练",symptoms:{...symptoms,dizzy:true},fall:"near"});
    expect(validateDayEvent({...clear,checkedIds:[original.id,other.id]})).not.toEqual([]);
    const events = [clear,other,original,report];
    expect(foldDay(reply.date,events)).toMatchObject({pendingDates:{other:tomorrow},blocked:true});
    expect(weekDaySummary(bundle(events),date)).toMatchObject({dizzy:1,nearFalls:1,symptoms:{dizzy:true}});
    expect(weekDaySummary(bundle(events),reply.date)).toMatchObject({dizzy:0,nearFalls:0,symptoms:{dizzy:false}});
    expect(adverseDays(events).map(e=>e.date)).toEqual([date]);
  });

  it("头晕下限合并原日补答与练习，按档案日期去重，未完成和跨龄前的记录不丢失", () => {
    const original = event({ decision: "今天不练", pending: true });
    const report = event({ id: "reply", decision: "今天不练", date: "2026-11-10", priorId: original.id,
      priorDate: date, symptoms: { ...symptoms, dizzy: true } });
    const b = bundle([original, report]);
    b.sessions = ["2026-11-01T16:01:00Z", "2026-11-02T03:00:00Z", "2026-11-02T16:01:00Z"].map((startedAt, i) => ({
      name: String(i), raw: { startedAt, symptoms: { ...symptoms, dizzy: true }, items: [] },
    }));
    expect(weekDaySummary(b, date)).toMatchObject({ dizzy: 2, symptoms: { dizzy: true } });
    expect(weekDaySummary(b, report.date).dizzy).toBe(0);
    const now = new Date("2026-11-10T00:00Z");
    const key = date + "-第1周";
    b.reviewData[key + ".json"] = { start: date, week: 1, symptoms: true, dizzy: 1, trainings: 0 };
    const check = (product: string) => checkProgress({
      ...b.profile, age: "a65", product: senior,
      segments: [{ n: 1, product, type: "标准", week: 1, start: date },
        { n: product === senior ? 1 : 2, product: senior, type: "标准", week: 1, start: "2026-11-09" }],
    }, b.sessions, [key + ".md"], now, b.reviewData, "Asia/Shanghai", b.dayEvents, [], t.manifest);
    expect(check(senior)).toContainEqual(expect.objectContaining({ level: "error", message: expect.stringContaining("少记") }));
    expect(check("40-64岁-居家版")).toEqual([]);
  });

  it("同一天放松按具体项目取交集，旧限制和完成记录不会扩大范围", () => {
    const rest = event({decision:"按非训练日过",allowedRelax:["walk30","stretch"]});
    const done = event({decision:"按非训练日过",id:"done",relax:["walk"],relaxIds:["walk30"]});
    const state = foldDay(date,[rest,done]);
    expect(dayEventBlock(state,done)).toBeNull();
    expect(dayEventBlock(state,{...done,relaxIds:["slow"]})).not.toBeNull();
    expect(validateDayEvent({...done,relax:["ride"]})).not.toEqual([]);
    expect(validateDayEvent({...done,allowedRelax:["private"]})).not.toEqual([]);
    expect(foldDay(date,[{...rest,id:"second",allowedRelax:["slow","stretch"]}],state).allowedRelax).toEqual(["stretch"]);
    expect(foldDay(date,[{...rest,id:"old",allowedRelax:undefined}],state).allowedRelax).toEqual([]);
    expect(foldDay(tomorrow,[],state).allowedRelax).toBeUndefined();
  });

  it("按档案当地日期预告中断、筛查、跨龄与同意失效，已到硬边界不能顺延", () => {
    const b = bundle([]);
    b.profile = {age:"a18",birth:"1990-11",timezone:"Asia/Shanghai",screening:{date},
      segments:[{n:1,week:1,start:date,product:adult}]};
    const due = (time:string) => offlineTiming(buildAssessContext(b,t,{now:new Date(time)})).recheckOn;
    expect(due(date+"T04:00Z")).toBe("2026-11-08");
    b.profile.cardioClear = [{date:"2025-11-02"}];
    expect(due(date+"T04:00Z")).toBe(tomorrow);
    b.profile.cardioClear.push({date});
    expect(due(date+"T04:00Z")).toBe("2026-11-08");
    expect(offlineTiming(buildAssessContext(b,t,{now:new Date("2026-11-08T04:00Z")})).halfReminder).toBe(true);
    b.profile.cardioClear = [];
    b.profile.screening.date = "2025-11-02";
    expect(due(date+"T15:59:59Z")).toBe(tomorrow);
    expect(due(tomorrow+"T16:00Z")).toBe("2026-11-04");
    b.profile.screening.date = date;
    b.profile.birth = "1961-12";
    b.profile.segments[0].start = "2026-11-30";
    expect(due("2026-11-30T15:59Z")).toBe("2026-12-01");
    expect(due("2026-12-02T00:00Z")).toBe("2026-12-02");
  });

  it("跨日补完待核不解除病后限制，之后只能开关联的半量", () => {
    const stop = event({ pending: true, decision: "今天不练", recovery: "teen" });
    const today = foldDay(date, [stop]);
    const next = foldDay(tomorrow, [], today);
    expect(dayEventBlock(next, start({ date: tomorrow }))).toMatch(/补完/);
    const legacy = event({ date: tomorrow, id: "b", checkedIds: [stop.id] });
    expect(foldDay(tomorrow,[legacy,stop]).pendingDates).toEqual({e1:date});
    const check = { ...legacy, priorId: stop.id, priorDate: date };
    const state = foldDay(tomorrow, [check, stop]);
    expect(state.pendingIds).toEqual([]);
    expect(dayEventBlock(state, start({ date: tomorrow }))).toMatch(/半量/);
    expect(dayEventBlock(state, start({ id: "new", date: tomorrow, half: true, recoveredIds: [stop.id] }))).toBeNull();
    expect(profileDayState({ ...bundle([stop, check]), completedRecoveryIds: [stop.id] }, t, tomorrow).recoveries).toEqual([]);
  });
  it("必须就医和病后半量分别核对，其他运动胸闷也跨日保留", () => {
    const stop = event({ decision: "今天不练", medical: true, recovery: "adult" });
    const state = foldDay(tomorrow, [stop]);
    expect(dayEventBlock(state, start({ id: "x", date: tomorrow, half: true, recoveredIds: [stop.id] }))).toMatch(/医生/);
    const b = { ...bundle([stop]), clearedMedicalIds: [stop.id] };
    expect(profileDayState(b, t, tomorrow).medicalIds).toEqual([]);
    expect(profileDayState(b, t, tomorrow).recoveries).toHaveLength(1);
    expect(foldDay(tomorrow, [{ ...activity, symptoms: { ...symptoms, chest: true } }]).medicalIds).toEqual([activity.id]);
  });
  it("同一日不改口，同名精简版不同做法也要取交集", () => {
    const a = event({ decision: "精简版", allowedVariants: ["pe"] });
    const state = foldDay(date, [a]);
    expect(dayEventBlock(state, start({ id: "x", variant: "lower", decision: "精简版" }))).not.toBeNull();
    expect(dayEventBlock(state, start({ id: "x", variant: "pe", decision: "精简版" }))).toBeNull();
    const rest = event({ id: "b", decision: "按非训练日过", relax: ["walk"] });
    expect(dayEventBlock(foldDay(date, [rest, a]), activity)).not.toBeNull();
    expect(dayEventBlock(foldDay(date, [rest]), { ...activity, category: "散步" })).toBeNull();
  });
  it("开练幂等，按序接部分，早退或重发不能继续", () => {
    const first = start(), next = start({ id: "b", courseRecordId: "row2", part: 2 });
    const state = foldDay(date, [first, first]);
    expect(dayEventBlock(state, first)).toBeNull();
    expect(dayEventBlock(state, next)).not.toBeNull();
    state.closedStartIds.push(first.id);
    expect(dayEventBlock(state, first)).not.toBeNull();
    expect(dayEventBlock(state, next)).not.toBeNull();
    state.completedStartIds.push(first.id);
    expect(dayEventBlock(state, next)).toBeNull();
    expect(dayEventBlock(state, { ...next, batchId: "new" })).not.toBeNull();
    expect(dayEventBlock(foldDay(tomorrow, [], state), { ...next, date: tomorrow })).not.toBeNull();
  });
  it("其他活动及非训练日只汇总，保留不适；旧记录按档案时区占用当天", () => {
    const hurt = { ...activity, symptoms: { ...symptoms, pain: true } };
    const b = bundle([hurt, event({ decision: "按非训练日过", relax: ["breathe"] })]);
    expect(weekDaySummary(b, date)).toMatchObject({ minimumTrainings: 0, shortTrainings: 0, relax: { breathe: 1 }, activities: [{ category: "跑步", minutes: 30, count: 1 }], symptoms: hurt.symptoms });
    expect(profileDayState(b, t, date).blocked).toBe(true);
    b.sessions.push({ name: "旧记录", raw: { startedAt: date + "T16:30:00Z", symptoms } });
    expect(profileDayState(b, t, tomorrow).blocked).toBe(true);
  });
  it("库外表只查适用成品和名称，不返回未审核提示", () => {
    const r = t.rules.externalMoves!.find(x => x.products.length)!;
    const hits = queryExternalMoves(t, r.products[0], r.aliases[0] ?? r.name);
    expect(hits.some(x => x.name === r.name)).toBe(true);
    expect(hits.every(x => !("hint" in x))).toBe(true);
    const plank = queryExternalMoves(t, "18-39岁-居家版", "平板支撑").find(m => m.name === "平板支撑");
    expect(plank?.locations?.map(l => l.lesson)).toEqual(["腿臀训练", "上肢推拉合练（仅减量段）", "全身循环"]);
  });
});

function lesson(product: string, day: string, variant: string, patch: Record<string, any> = {}) {
  const profile = { product, choices: ["table-row", "door-row"], conditions: { 高血压: false }, segments: [{ n: 1, start: date, product, type: "标准", week: 2 }] };
  return exportCourse({ ...t, profile, week: 2, day, variant, ...patch });
}

describe("按适用训练单派生并逐课重算", () => {
  it("握力替代沿用 D 循环，使用 D 专属次数和呼吸", () => {
    const r = lesson(adult, "D", "grip"), ordinary = lesson(adult, "D", "");
    expect(r.issues.filter(i => i.level === "error")).toEqual([]);
    expect(r.course!.id).not.toBe(ordinary.course!.id);
    const c = r.course!;
    expect(c.blocks[0].items[2]).toMatchObject({ exercise: "superman", reps: 15, tempo: { up: 1, down: 1 } });
    expect(c.blocks[0].items[2].tempo?.top).toBeUndefined();
    expect(coursePartOf(c.id, c.source as any)).toBeNull();
    expect(coursePartOf(c.id, { ...c.source, variant: undefined } as any)).toBeUndefined();
    c.blocks[0].items[2].reps = 10;
    const issues = checkCourse(c, { ...t, profile: { product: adult, choices: ["table-row"], conditions: { 高血压: false }, segments: [{ n: 1, start: date, product: adult, type: "标准", week: 2 }] } });
    expect(issues.some(i => i.path.includes("reps"))).toBe(true);
  });
  it("考试周前三项保留纯文字位置；体育课 A 日只做指定两项", () => {
    const pe = lesson(teen, "A", "pe"), short = lesson(teen, "A", "short");
    expect(pe.course!.blocks[0].items).toHaveLength(2);
    expect(pe.follow).toHaveLength(0);
    expect(short.follow.length).toBeGreaterThan(0);
    expect(short.course!.blocks[0].items).toHaveLength(2);
  });
  it("最低可行取同周当前级一组，半量、培训和无依据版本拒绝", () => {
    const r = lesson(adult, "C", "minimum-push");
    expect(r.course!.blocks[0].items).toHaveLength(1);
    expect(r.course!.blocks[0].items[0].sets).toBe(1);
    expect(lesson(adult, "A", "short", { half: true }).course).toBeNull();
    expect(lesson(adult, "A", "short", { training: { keep: true, group: "training" } }).course).toBeNull();
    expect(lesson("18-39岁-健身房版", "A", "short").course).toBeNull();
  });
});

describe("场地只在现场核对，版本不能替代其他限制", () => {
  it("成人低杠只替换标准 C1，按基础下限，不能借用档案里的重量或难度", () => {
    const p = {product:adult,choices:["no-row-support"],conditions:{高血压:false},progress:{"table-row":{level:3,reps:15}},
      segments:[{ n:1,start:date,product:adult,type:"标准",week:3 }]};
    const course = lesson(adult,"C","low-bar",{profile:p,week:3}).course!;
    expect(course.blocks[0].items[0]).toMatchObject({exercise:"low-bar-row",figure:"low-bar-row",reps:8,sets:4,rest:90,tempo:{up:1,top:1,down:3}});
    expect(lesson(adult,"C","",{profile:p}).follow.some(x=>x.name.includes("略过划船"))).toBe(true);
    for (const patch of [{half:true},{training:{keep:true,group:"training"}},{day:"D"},{variant:"high-bar"}])
      expect(lesson(adult,"C","low-bar",patch).course).toBeNull();
    const spec = readinessFor(t,adult)!;
    expect(decideReadiness(spec,[],"C").variants).toContain("low-bar");
    expect(decideReadiness(spec,["reluctant"],"C").variants).not.toContain("low-bar");
    expect(validateDayEvent(start({variant:"low-bar"}))).not.toEqual([]);
    expect(validateDayEvent(start({variant:"low-bar",equipmentChecked:true}))).toEqual([]);
    expect(validateDayEvent(start({equipmentChecked:true}))).not.toEqual([]);
  });

  it.each([1, 3, 5])("成人第 %i 周只引用低杠处方，其他动作保留自身依据", (week) => {
    const stable = week > 4;
    const product = stable ? adult + "（稳定期）" : adult;
    const profile = { product, choices: ["door-row"], segments: [
      { n: 1, start: date, product, type: "标准", phase: stable ? "稳定" : "起始", week },
    ] };
    const items = (variant: string) => lesson(product, "C", variant, { profile, week }).course!.blocks.flatMap(b => b.items);
    const [row, ...rest] = items("low-bar");
    expect(row).toMatchObject({ sets: week === 3 ? 4 : 3, reps: 8, tempo: { down: week === 3 ? 3 : 2 } });
    expect(row.quote.join("")).toContain("固定低杠反向划船");
    expect(row.quote.join("")).not.toMatch(/桌下|8–15/);
    expect(rest.map(i => i.quote)).toEqual(items("").slice(1).map(i => i.quote));
    expect(readinessFor(t, product)!.bars![0].checks.join("")).toContain("不加背包");
  });

  it.each([true, false])("家长压桌条件为 %s 时，低杠和门框不再问压桌，桌下仍须确认", present => {
    const profile = { product: teen, choices: ["door-row"], conditions: { 家长在旁边: present },
      segments: [{ n: 1, start: date, product: teen, type: "标准", week: 2 }] };
    for (const variant of ["", "low-bar"]) {
      const r = lesson(teen, "C", variant, { profile });
      expect(r.course!.blocks[0].items[0].exercise).toBe(variant ? "a13-bar-row" : "door-row");
      expect(r.checks!.some(c => c.condition === "家长在旁边")).toBe(false);
    }
    profile.choices.unshift("table-row");
    const c = lesson(teen, "C", "", { profile });
    expect(c.checks!.some(x => x.condition === "家长在旁边")).toBe(present);
  });

  it("旧档选择低杠也能退回无杠安排，C5 不重复毛巾；单选低杠仍按青少年条件", () => {
    const p = {product:teen,choices:["a13-bar-row"],conditions:{家长在旁边:false},segments:[{n:1,start:date,product:teen,type:"标准",week:2}]};
    const base = lesson(teen,"C","",{profile:p});
    expect(base.follow.filter(x=>x.name.includes("毛巾"))).toHaveLength(1);
    expect(base.follow.some(x=>x.name.includes("墙面天使"))).toBe(true);
    expect(base.course!.blocks.flatMap(b=>b.items).some(x=>x.exercise==="a13-bar-row")).toBe(false);
    const bar = lesson(teen,"C","low-bar",{profile:p});
    expect(bar.course!.blocks.flatMap(b=>b.items).some(x=>x.exercise==="a13-bar-row")).toBe(true);
    expect(bar.follow.some(x=>x.name==="a13-towel-row-seated")).toBe(true);
    expect(lesson(teen,"A","low-bar",{profile:p}).course).toBeNull();
  });

  it.each([["A","swap-smith","gym-smith-squat","gym-goblet-squat"],["A","swap-leg","gym-leg-press","gym-goblet-squat"],
    ["B","swap-press","gym-seated-press","gym-standing-press"],["C","swap-row","gym-seated-row","gym-cs-row"]])(
    "健身房 %s 日 %s 单独替换，不在其他训练日沿用", (day,variant,from,to)=>{
      const gym = "18-39岁-健身房版";
      const r=lesson(gym,day,variant);
      expect(r.issues.filter(x=>x.level==="error")).toEqual([]);
      const items=r.course!.blocks.flatMap(b=>b.items);
      expect(items.filter(x=>x.exercise===to)).toHaveLength(1);
      expect(items.some(x=>x.exercise===from)).toBe(false);
      expect(lesson(gym,"D",variant).course).toBeNull();
      expect(lesson(gym,day,variant,{half:true}).course).toBeNull();
    });
});

describe("青少年每天只按本次适用的规则开始", () => {
  for (const product of [teen, teen + "（稳定期）"]) {
    const spec = readinessFor(t, product)!;
    const decide = (...selected: string[]) => decideReadiness(spec, selected, "A");
    it(product + " 撞头当天停止，需就医时跨日保留，天热不能抵消停练", () => {
      expect(decide().variants).not.toContain("hot");
      const hit = decide("hit-head", "hot");
      expect(hit).toMatchObject({ decision: "今天不练", variants: [], relax: [], optionalRest: false });
      expect(hit.medical).toBeUndefined();
      for (const extra of [["pe"], ["hot", "pe", "exam"], ["cold", "tired"]]) {
        expect(decide("hit-head", ...extra).notices).toEqual(decide("hit-head").notices);
        expect(decide("hit-head", "head-medical", ...extra).notices).toEqual(decide("hit-head", "head-medical").notices);
      }
      const stop = event({ decision: hit.decision, symptoms: hit.symptoms });
      expect(foldDay(date, [stop]).blocked).toBe(true);
      expect(foldDay(tomorrow, [stop])).toMatchObject({ blocked: false, medicalIds: [] });
      for (const ids of [["head-medical"], ["hit-head", "head-medical", "hot", "pain", "ill"]]) {
        const r = decide(...ids);
        expect(r).toMatchObject({ decision: "今天不练", medical: true, variants: [], relax: [] });
        expect(foldDay(tomorrow, [event({ medical: r.medical, decision: r.decision })]).medicalIds).toEqual(["e1"]);
      }
    });
    it(product + " 天热只给对应版本，其他调整无共同做法就不开练", () => {
      expect(decide("hot")).toMatchObject({ decision: "精简版", variants: ["hot"], optionalRest: false, relax: [] });
      for (const id of ["tired", "testSoon"]) {
        const r = decide("hot", id);
        expect(r).toMatchObject({ decision: "按非训练日过", variants: [], relax: [] });
        expect(r.notices.join("")).toContain("先休息");
      }
      for (const id of ["pe", "cold", "exam"]) {
        expect(decide("hot", id)).toMatchObject({ variants: [], optionalRest: false, relax: [] });
        expect(decide("hot", id).notices.join("")).toContain("先不开始");
      }
    });
    it(product + " 旧题、重复题、缺依据或减量规则不完整时不默认照常", () => {
      for (const id of ["hit-head", "head-medical", "hot"]) {
        const q = spec.questions.find(q => q.id === id)!;
        for (const questions of [spec.questions.filter(i => i.id !== id), [...spec.questions, q]]) {
          expect(() => decideReadiness({ ...spec, questions }, [])).toThrow(/联网刷新/);
        }
      }
      const corrupt = [
        { questions: spec.questions.map(q => q.id === "head-medical" ? { ...q, medical: false } : q) },
        { schedule: undefined },
        ...[{ setsLess: 2 }, { levelsDown: 0 }, { levelsDown: 1 }, { evidence: [] }].map(patch => ({
          variants: spec.variants.map(v => v.id === "hot" ? { ...v, ...patch } : v),
        })),
      ];
      for (const bad of corrupt) expect(() => decideReadiness({ ...spec, ...bad }, [])).toThrow(/联网刷新/);
    });
  }
  it("天热不混用半量、其他做法、拆课和放松项目，隔天重新核对", () => {
    const hot = start({ decision: "精简版", variant: "hot", allowedVariants: ["hot"], parts: 1 });
    expect(validateDayEvent(hot)).toEqual([]);
    for (const patch of [{ half: true }, { parts: 2 }, { allowedVariants: ["hot", "lower"] }, { allowedRelax: ["walk30"] }]) {
      expect(validateDayEvent({ ...hot, ...patch }).some(i => i.path === "allowedVariants")).toBe(true);
    }
    expect(foldDay(tomorrow, [hot]).allowedVariants).toBeUndefined();
    expect(() => decideReadiness(readinessFor(t, adult)!, ["hot"])).toThrow();
  });
  it("补答标记只对应一条原始待核记录，旧事件仍可读取", () => {
    const old = event({ date: tomorrow, priorDate: date, priorId: "pending1", checkedIds: ["pending1"] });
    const fresh = { ...old, teenSafetyChecked: true };
    expect(validateDayEvent(old)).toEqual([]);
    expect(validateDayEvent(fresh)).toEqual([]);
    for (const patch of [{ teenSafetyChecked: false }, { priorDate: undefined, priorId: undefined },
      { checkedIds: ["other"] }, { decision: "今天不练", checkedIds: undefined }]) {
      expect(validateDayEvent({ ...fresh, ...patch })).not.toEqual([]);
    }
  });
});
