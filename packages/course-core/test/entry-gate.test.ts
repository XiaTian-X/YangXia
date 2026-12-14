import { describe, expect, it } from "vitest";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { ASSESS_FORMAT, checkAssessments, courseTimeIssues, doctorEvents, doctorNeed, validateAssessment } from "../src/assess.ts";
import { addDays, dateInZone, isCalendarDate } from "../src/date.ts";
import { assessmentForm } from "../src/assess-form.ts";
import { auditProfileBundle, buildAssessContext, entryTestBlock, evaluateAssessment, type ProfileBundle } from "../src/engine.ts";
import { entryGate, entryRecordProblem, legacyEntryBlock, screeningValidityDays, type EntryGateInput } from "../src/entry-gate.ts";
import { intakeForm, profileFromIntake } from "../src/forms.ts";
import { clearValid } from "../src/goals.ts";
import { presentIssue } from "../src/present.ts";
import { trainingRule } from "../src/training.ts";
import { clone, CONTRACTS, fixtureManifest, fixturePlans, fixtureReadProduct, fixtureRules, readJson } from "./helpers.ts";

const t = { manifest: fixtureManifest(), plans: fixturePlans(), rules: fixtureRules(), readProduct: fixtureReadProduct };
const today = "2026-12-14";
const now = new Date("2026-12-14T06:00:00Z");
const screen = "2026-12-11",
  approved = "2026-12-12",
  assessed = "2026-12-13";
const bp = {
  today,
  assessmentDate: assessed,
  prereqs: { checkup: true, bpOk: false },
  bpMeasured: true,
  checkupReady: true,
  facts: { bp: screen },
  opinions: { bp: approved },
};
type Obj = Record<string, any>;
type Base = 0 | 1 | 2;

function profile(age: "a18" | "a40" = "a40", venue = "gym", entryBase: Base = 0, activationBase?: Base, direct = false): Obj {
  const stage = age === "a18" ? "18–39 岁" : "40–64 岁";
  const product =
    (age === "a18" ? "18-39" : "40-64") + "岁-" + (venue === "gym" ? "健身房" : venue === "home" ? "居家" : "纯徒手") + "版";
  const answers = { stage, product, venue, direct, conditions: { 高血压: false } };
  const form = intakeForm(t, answers);
  const screening = Object.fromEntries(form.screening!.items.map((q) => [q, "否" as const]));
  const draft = profileFromIntake(t, {
    answers: { ...answers, screening },
    code: "样例",
    timezone: "Asia/Shanghai",
    startDate: today,
    screeningDate: screen,
    entryBase,
    activationBase,
    training: false,
    body: "不记",
    birth: age === "a18" ? "1996-01" : "1981-01",
    focus: ["训练"],
    choices: form.choiceGroups.map((g) => g.options[0].value),
  });
  if ("error" in draft) throw new Error(draft.error);
  return draft.profile;
}

function bundle(p: Obj): ProfileBundle {
  return { profile: p, timeZone: p.timezone, sessions: [], reviewData: {}, courses: [], assessments: [], docs: [] };
}

function admitted() {
  const p = profile();
  const g = entryGate(p, t, bp);
  Object.assign(p.screening, { doctorCleared: true, doctorDate: approved });
  const raw: Obj = {
    schema: ASSESS_FORMAT,
    kind: "入门",
    date: assessed,
    base: 0,
    prereqs: { ...bp.prereqs },
    entryEvidence: g.evidence,
  };
  const file = { name: "评估/" + assessed + "-入门.json", raw };
  const b = bundle(p);
  const ev = evaluateAssessment(b, t, "入门", file, { now, allowEntryEvidence: true });
  expect(ev.error).toBeUndefined();
  expect(ev.issues).toEqual([]);
  raw.conclusion = ev.conclusion;
  b.assessments.push(file);
  return { p, raw, file, b };
}

describe("成人首次入门前提", () => {
  it("BMI 原题和开工前提取自当前成品，隐藏的旧题不再派生训练条件", () => {
    const form = intakeForm(t, {
      stage: "40–64 岁",
      product: "40-64岁-纯徒手版",
      venue: "bw",
      screening: { "过时的 BMI ≥ 28": "是" },
    });
    expect(form.screening!.bmi).toEqual({ item: "BMI ≥ 28", line: 28 });
    expect(form.entryPrereqs!.map((p) => p.id)).toEqual(["checkup", "bpOk"]);
    expect(form.conditions.some((q) => q.name === "重度肥胖")).toBe(false);
  });

  it("不用实测时不加当天操作，有实测必须等全部前提完成再由本人当天核对", () => {
    expect(entryGate(profile("a18"), t, { today })).toMatchObject({ needsTest: false, ready: true, matters: [] });
    for (const venue of ["bw", "home"]) {
      const p = profile("a18", venue);
      expect(entryGate(p, t, { today })).toMatchObject({ needsTest: true, canTest: true, ready: false });
      expect(entryGate(p, t, { today, dayChecked: true }).ready).toBe(true);
      expect(entryGate(profile("a40", venue), t, { today, dayChecked: true }).canTest).toBe(false);
    }
  });

  it("体检过期、从未体检、未拿到结果分别处理，既有意见不能替代体检", () => {
    const p = profile();
    const waiting = entryGate(p, t, { ...bp, checkupReady: false });
    expect(waiting.blockers.join()).toContain("等拿到");
    const expired = { today, prereqs: { checkup: false, bpOk: true }, neverChecked: false };
    expect(entryGate(p, t, expired)).toMatchObject({ ready: false, matters: [] });
    const first = { ...expired, neverChecked: true, opinions: { neverChecked: today } };
    expect(entryGate(p, t, first)).toMatchObject({ ready: false, matters: [{ id: "neverChecked" }] });
    const done = { today, prereqs: { checkup: true, bpOk: true }, checkupReady: true, facts: { neverChecked: screen } };
    expect(entryGate(p, t, done)).toMatchObject({ ready: false, matters: [{ id: "neverChecked", since: screen }] });
    expect(entryGate(p, t, { ...done, opinions: { neverChecked: approved } }).ready).toBe(true);
  });

  it("未量转已量仍为否用新事实日，单项意见不能扩大范围或追认已完成的测试", () => {
    const p = profile();
    const gate = (patch: Partial<EntryGateInput>) => entryGate(p, t, { ...bp, ...patch });
    expect(gate({ bpMeasured: false }).ready).toBe(false);
    expect(gate({ facts: { bp: assessed } }).ready).toBe(false);
    expect(gate({ opinions: { bp: today } }).ready).toBe(false);
    expect(gate({ opinions: { screening: approved } }).ready).toBe(false);
    p.conditions.骨质疏松 = true;
    p.screening.answers[0].answer = "是";
    const facts = { ...bp.facts, bone: screen };
    expect(gate({ facts })).toMatchObject({ ready: false, matters: [{ id: "screening" }, { id: "bone" }, { id: "bp" }] });
    const opinions = { ...bp.opinions, bone: assessed, screening: approved };
    expect(gate({ facts, opinions }).ready).toBe(true);
    p.screening.answers.find((a: Obj) => a.item.includes("怀孕")).answer = "是";
    expect(gate({ facts, opinions }).ready).toBe(false);
  });

  it("原题不全、未知事实、未确认的额外项目和不适用年龄均不通过", () => {
    const p = profile("a18");
    expect(entryGate(p, t, bp).ready).toBe(false);
    expect(entryGate(p, t, { today, opinions: { bp: approved } }).ready).toBe(false);
    p.screening.recheckPending = true;
    expect(entryGate(p, t, { today }).ready).toBe(false);
    expect(legacyEntryBlock(p)).toBeTruthy();
    delete p.screening.recheckPending;
    p.screening.answers.pop();
    expect(entryGate(p, t, { today }).ready).toBe(false);
    expect(entryGate(profile(), t, { ...bp, facts: { ...bp.facts, unknown: screen } as any }).ready).toBe(false);
    expect(entryGate(profile(), { ...t, rules: null }, bp).ready).toBe(false);
  });

  it("待核时不下发运动测试，触发附带实测也要核实日期和已有当天限制，补报事实不受影响", () => {
    const p = profile("a18", "home");
    const b = bundle(p);
    const form = assessmentForm(b, t, "触发", { now, entryPrereqsOnly: true });
    if ("error" in form) throw Error(form.error);
    expect(form.lines.join()).not.toMatch(/pushup-test/);
    expect(form.sections.map((x) => x.id)).not.toContain("tests");
    const raw = {
      schema: ASSESS_FORMAT,
      kind: "触发",
      date: today,
      reasons: ["换场地"],
      product: p.product,
      tests: [{ id: "pushup-test", level: 2, value: 5 }],
    };
    const submit = (record: Obj) => evaluateAssessment(b, t, "触发", { name: "触发", raw: record }, { now });
    expect(entryTestBlock(b, t, p.product, now)).toBeNull();
    expect(submit({ ...raw, date: assessed }).error).toMatch(/补录/);
    expect(submit(raw).error).toBeUndefined();
    b.dayConflict = true;
    expect(submit(raw).error).toMatch(/冲突/);
    const facts = { schema: ASSESS_FORMAT, kind: "触发", date: today, reasons: ["身体变化"] };
    expect(submit(facts).error).toBeUndefined();
    b.dayConflict = false;
    p.screening.answers[0].answer = "是";
    expect(submit(raw).error).toMatch(/医生/);
    expect(submit(facts).error).toBeUndefined();
  });
});

describe("入门日期和跨日重放", () => {
  it("四个日期分别保留，原题否与已满足并存，专项同意仍按原触发日", () => {
    const { p, raw, b } = admitted();
    expect([p.screening.date, p.screening.doctorDate, raw.date, p.startDate]).toEqual([screen, approved, assessed, today]);
    expect([p.segments[0].start, p.trainingSince]).toEqual([today, today]);
    expect(raw.prereqs.bpOk).toBe(false);
    expect(raw.conclusion).toMatchObject({ needDoctor: true, entryPrereqsMet: true });
    expect(auditProfileBundle(b, t, { now }).filter((x) => x.level === "error")).toEqual([]);
    const ctx = buildAssessContext(b, t, { now });
    expect(doctorNeed(ctx)).toMatchObject({ needed: true, ok: true, after: screen });
    expect(doctorEvents(ctx, "goals").at(-1)?.date).toBe(assessed);
    p.weightClear = p.cardioClear = [{ date: approved }];
    expect(clearValid(ctx, "cardioClear", today, "a40·gym")).toEqual({ valid: false, after: assessed });
    expect(clearValid(ctx, "weightClear", today, "a40·gym", { waitDoctor: true })).toEqual({ valid: false, after: assessed });
    p.weightClear = [{ date: assessed }];
    expect(clearValid(ctx, "weightClear", today, "a40·gym", { waitDoctor: true }).valid).toBe(true);
    p.screening.date = today;
    p.screening.answers[0].answer = "是";
    expect(entryRecordProblem(p, t, raw, p.product)).toBeNull();
    expect(entryRecordProblem(p, t, raw, p.product, true)).toBeTruthy();
    expect(doctorNeed(ctx)).toMatchObject({ ok: false, after: today });
  });

  it("旧记录没有新依据时仍从评估日判定，旧入口不能靠通用日期提交未核实的前提", () => {
    const { p, raw, b } = admitted();
    delete raw.entryEvidence;
    delete raw.conclusion.entryPrereqsMet;
    expect(doctorNeed(buildAssessContext(b, t, { now }))).toMatchObject({ ok: false, after: assessed });
    p.screening.doctorDate = today;
    expect(legacyEntryBlock(p, raw)).toBeTruthy();
    expect(doctorNeed(buildAssessContext(b, t, { now })).ok).toBe(true);
  });

  it("存量依据只能只读复核，禁止原样重投、追加、伪挂首段或异日启用", () => {
    const { p, raw, file, b } = admitted();
    expect(evaluateAssessment(bundle(p), t, "入门", file, { now }).error).toBeTruthy();
    expect(evaluateAssessment(b, t, "入门", file, { now, allowEntryEvidence: true }).error).toBeTruthy();
    expect(
      evaluateAssessment(bundle(p), t, "入门", file, { now: new Date("2026-12-15T00:00:00Z"), allowEntryEvidence: true }).error,
    ).toBeTruthy();
    b.assessments.push({ name: "另一份", raw: { ...raw, entryEvidence: undefined } });
    expect(checkAssessments(buildAssessContext(b, t, { now })).some((i) => i.message.includes("另一份"))).toBe(true);
    expect(entryRecordProblem(p, t, raw, "40-64岁-居家版")).toBeTruthy();
    delete p.trainingSince;
    expect(entryRecordProblem(p, t, raw, p.product)).toBeTruthy();
    p.trainingSince = today;
    p.segments[0].start = assessed;
    expect(entryRecordProblem(p, t, raw, p.product)).toBeTruthy();
  });

  it("契约和运行时均拒多余隐私字段、日期缺失或假测试，篡改顺序和事项也不能沿用", () => {
    const { raw } = admitted();
    const ajv = new Ajv2020({ allErrors: true, strict: false });
    addFormats(ajv);
    const valid = ajv.compile(readJson(CONTRACTS + "assessment.schema.json") as object);
    expect(valid(raw), JSON.stringify(valid.errors)).toBe(true);
    for (const edit of [
      (r: Obj) => {
        r.entryEvidence.matters[0].note = "无关信息";
      },
      (r: Obj) => {
        r.tests = [{ id: "pushup-test", value: 1, level: 2, note: "无关" }];
      },
      (r: Obj) => {
        r.tests = [{ id: "pushup-test", value: 1 }];
      },
      (r: Obj) => {
        delete r.entryEvidence.templateVersion;
      },
      (r: Obj) => {
        delete r.entryEvidence.matters[0].since;
      },
      (r: Obj) => {
        r.entryEvidence.screeningDate = "2026-02-29";
      },
      (r: Obj) => {
        r.kind = "触发";
      },
      (r: Obj) => {
        delete r.base;
      },
    ]) {
      const bad = clone(raw);
      edit(bad);
      expect(valid(bad)).toBe(false);
      expect(validateAssessment(bad).some((x) => x.path === "entryEvidence")).toBe(true);
    }
    for (const m of [
      [],
      [{ id: "bp", since: assessed, date: approved }],
      [...raw.entryEvidence.matters, ...raw.entryEvidence.matters],
    ]) {
      const bad = { ...raw, entryEvidence: { ...raw.entryEvidence, matters: m } };
      expect(validateAssessment(bad).some((x) => x.path === "entryEvidence")).toBe(true);
    }
  });

  it("真实日历日、时区零点、筛查有效期最后一天及次日、年龄跨月", () => {
    expect(isCalendarDate("2024-02-29")).toBe(true);
    expect(isCalendarDate("2026-02-29")).toBe(false);
    expect(dateInZone(new Date("2026-12-13T16:00:00Z"), "Asia/Shanghai")).toBe(today);
    const p = profile("a18");
    const days = screeningValidityDays(t, p.product)!;
    p.screening.date = addDays(today, -days);
    expect(entryGate(p, t, { today }).ready).toBe(true);
    expect(entryGate(p, t, { today: addDays(today, 1) }).ready).toBe(false);
    p.birth = "1986-12";
    expect(entryGate(p, t, { today }).ready).toBe(false);
    const older = profile();
    older.birth = "1961-12";
    expect(entryGate(older, t, bp).ready).toBe(false);
  });

  it("未来首段不出课也不能先评估", () => {
    const { p, b, file } = admitted();
    p.startDate = p.segments[0].start = addDays(today, 1);
    expect(courseTimeIssues(buildAssessContext(b, t, { now })).some((i) => i.code === "ENTRY_NOT_STARTED")).toBe(true);
    expect(auditProfileBundle(b, t, { now }).some((i) => i.level === "error" && i.message.includes("第 1 周"))).toBe(true);
    expect(evaluateAssessment(bundle(p), t, "入门", file, { now, allowEntryEvidence: true }).error).toMatch(/开始/);
  });

  it("成人缺入门时按实际网页选项指路", () => {
    const missing = checkAssessments(buildAssessContext(bundle(profile()), t, { now })).find(
      (i) => i.code === "ENTRY_ASSESSMENT_MISSING",
    )!;
    expect(presentIssue(missing).message).toMatch(/家庭与档案.*继续入门评估.*重新确定首次开始日/);
  });

  it.each([
    [2, 1],
    [1, 2],
    [2, 2],
  ] as const)("评估频率 %i 启用频率 %i，培训和直接进入复核使用两次依据", (base, activationBase) => {
    const eligible = base === 2 && activationBase === 2;
    for (const direct of [false, true]) {
      const p = profile("a18", "home", base, activationBase, direct);
      const g = entryGate(p, t, { today, assessmentDate: assessed, activationBase, dayChecked: true });
      const raw = {
        schema: ASSESS_FORMAT,
        kind: "入门",
        date: assessed,
        base,
        entryEvidence: g.evidence,
        tests: [{ id: "pushup-test", level: 3, value: 8 }],
      };
      const b = bundle(p);
      b.assessments = [{ name: "评估/" + assessed + "-入门.json", raw }];
      const ctx = buildAssessContext(b, t, { now });
      expect(g.ready).toBe(true);
      if (direct) expect(checkAssessments(ctx).some((i) => i.message.includes("直接进稳定期要"))).toBe(!eligible);
      else {
        expect(p.segments[0].training).toBe(!eligible);
        expect(trainingRule(ctx, 0).result).toBe(eligible ? "choose" : "required");
      }
    }
  });
});
