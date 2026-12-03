import { describe, expect, it } from "vitest";
import {
  ACTIVITY_FORMAT, DAY_FORMAT, checkCourse, coursePartOf, dayEventBlock, decideReadiness, exportCourse, foldDay,
  profileDayState, queryExternalMoves, readinessFor, validateDayEvent, weekDaySummary,
  type DayEvent, type ProfileBundle, type ReadinessEvent,
} from "../src/index.ts";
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
  it("跨日补完待核不解除病后限制，之后只能开关联的半量", () => {
    const stop = event({ pending: true, decision: "今天不练", recovery: "teen" });
    const today = foldDay(date, [stop]);
    const next = foldDay(tomorrow, [], today);
    expect(dayEventBlock(next, start({ date: tomorrow }))).toMatch(/补完/);
    const check = event({ date: tomorrow, id: "b", checkedIds: [stop.id] });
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
