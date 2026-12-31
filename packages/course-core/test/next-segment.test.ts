// v4 阶段 9-0a：开下一段（docs/v4 阶段 9-0 子方案（开下一段）.md r2 第六节）。用真实模板（不在时跳过）。
// 每个用例搭一份能过整档核对的档案：入门评估、每周复盘（.md 和 .json）、段末 / 周期末评估都照表单和命令重算的结论写。
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ASSESS_FORMAT,
  DAY_FORMAT,
  profileDayState, weekDaySummary, validateAssessment, fallRiskConclusion, fallRiskRules, preExportErrors,
  assessmentForm,
  auditProfileBundle,
  buildAssessmentRecord,
  dateInZone,
  fieldVisible,
  DECLARATION,
  evaluateAssessment,
  nextSegmentOptions,
  openNextSegment,
  PROFILE_FORMAT,
  REVIEW_FORMAT,
  SESSION_FORMAT,
  type ProfileBundle,
  type TemplateBundle,
} from "../src/index.ts";
import { loadTemplates, templatesDir } from "../src/node.ts";
import { confirmAll, fixtureManifest, fixtureReadProduct, fixtureRules, fixturePlans } from "./helpers.ts";

type Obj = Record<string, any>;
const dayAt = (n: number) => new Date(Date.UTC(2026, 0, 5 + n)).toISOString().slice(0, 10);
const day = dayAt;
const noon = (d: string) => new Date(`${d}T04:00:00.000Z`); // 上海时间中午

const FAM: Record<string, Obj> = {
  home: { stage: "18–39 岁", age: "a18", venue: "home", product: "18-39岁-居家版", birth: "1995-05", body: "不记", conditions: { 高血压: false, 没地方跳: false }, choices: ["table-row"], habits: { 散步: 5, 冥想: 5 } },
  a40: { entry: { "prereqs.checkup": true, "prereqs.bpOk": true }, stage: "40–64 岁", age: "a40", venue: "home", product: "40-64岁-居家版", birth: "1975-05", body: "不记", conditions: { 高血压: false, 没地方跳: false }, choices: ["table-row"], habits: { 散步: 5, 冥想: 5 } },
  gym: { stage: "18–39 岁", age: "a18", venue: "gym", product: "18-39岁-健身房版", birth: "1995-05", body: "不记", conditions: { 高血压: false }, habits: { 散步: 5, 冥想: 5 } },
  a13: { stage: "初中", age: "a13", venue: "bw", product: "13-17岁-纯徒手版", school: { stage: "初中", entry: 2024 }, conditions: { 家长在旁边: true }, choices: ["table-row"], habits: { 动够60分钟: 5, 按时上床: 5 } },
  a06: { stage: "小学", age: "a06", venue: "play", product: "6-12岁-户外与游戏版（家长版）", school: { stage: "小学", entry: 2022 }, habits: { 动够60分钟: 5, 按时上床: 5, 视屏少于2小时: 5 }, rv: { sickDays: 0 } },
  a65: { stage: "65 岁以上", age: "a65", venue: "chair", product: "65岁以上-椅子辅助版", birth: "1955-05", habitBase: { 散步: 20 }, conditions: { 家里没有别人: false }, habits: { 散步: 5, 放松: 5 }, rv: { falls: 0, nearFalls: 0, dizzy: 0 },
    entry: { companion: true, doctorCleared: true, doctorDate: "2026-01-05", "tests.chair-stand-30s.value": 10, "tests.chair-stand-30s.hands": "扶椅子", "tests.chair-stand-30s.done": true,
      "fallRisk.askedOn": "2026-01-05", "fallRisk.general.fell": false, "fallRisk.general.unsteady": false, "fallRisk.general.fear": false, "fallRisk.needsSupport": false, "fallRisk.hardToStand": false, "fallRisk.dizzy": false,
      "fallRisk.walk4m": { seconds: 3.5, cane: false, siteOk: true, testedOn: "2026-01-05" }, "fallRisk.tug": { seconds: 9, cane: false, siteOk: true, chairOk: true, testedOn: "2026-01-05" } },
    end: { companion: true, doctorCleared: true, doctorDate: "2026-01-05", weightDrop: false, "tests.chair-stand-30s.value": 10, "tests.chair-stand-30s.hands": "扶椅子", "tests.chair-stand-30s.done": true } },
};

/** 表单的必填项照给的值、没给的照最小值填（只为走到下一步）。 */
function fill(form: Obj, values: Obj): Obj {
  const out: Obj = { ...values };
  for (const f of form.sections.flatMap((x: Obj) => x.fields)) {
    if (!f.required || f.readonly || out[f.key] !== undefined || !fieldVisible(f, out)) continue;
    const inp = f.input as Obj;
    out[f.key] = inp.type === "yesno" ? false : inp.type === "enum" ? inp.options[0].value : inp.min ?? 1;
  }
  return out;
}

function record(bundle: ProfileBundle, t: TemplateBundle, kind: string, date: string, values: Obj = {}): { name: string; raw: Obj } {
  const form = assessmentForm(bundle, t, kind, { now: noon(date) });
  if ("error" in form) throw new Error(form.error);
  const raw = buildAssessmentRecord(form, fill(form, values), date) as Obj;
  const name = `评估/${date}-${kind}.json`;
  const ev = evaluateAssessment(bundle, t, kind, { name, raw }, { now: noon(date) });
  return { name, raw: { ...raw, conclusion: ev.conclusion ?? {} } };
}

interface Flow { bundle: ProfileBundle; now: Date; endDate: string }

/**
 * 一段起始期（或稳定期 12 周）练完、最后一周复盘写了、段末 / 周期末评估做了。
 * 旧档案（没有 trainingSince）没有培训期，走得最短；`trainings` 是每周的训练次数。
 */
function flow(t: TemplateBundle, fam: string, o: { off?: number; weeks?: number; stable?: boolean; trainings?: number; review?: (w: number) => Obj; endValues?: Obj; extra?: Obj; endDate?: (lastStart: string) => string } = {}): Flow {
  const f = FAM[fam];
  const off = o.off ?? 0;
  const day = (k: number) => dayAt(off + k);
  const n = o.weeks ?? (o.stable ? 12 : 4);
  const product = o.stable ? `${f.product}（稳定期）` : f.product;
  const segs = Array.from({ length: n }, (_, i) => ({ n: 1, type: "标准", week: i + 1, start: day(7 * i), product, ...(o.stable ? { phase: "稳定" } : {}) }));
  const items = t.manifest.intake.screening.find((x) => x.age === f.age)?.items ?? [];
  const shift = (v: Obj | undefined): Obj => JSON.parse(JSON.stringify(v ?? {}).replaceAll("2026-01-05", day(0)));
  const { habits, rv, ...rest0 } = f;
  const { end: end0, entry: entry0, ...rest } = rest0;
  const end = shift(end0);
  const entry = shift(entry0);
  const profile: Obj = {
    schema: PROFILE_FORMAT, code: `测${fam}`, timezone: "Asia/Shanghai", startDate: day(0), segments: segs,
    screening: { answers: items.map((item: string) => ({ item, answer: "否" })), doctorCleared: f.age === "a65", date: day(0), ...(f.age === "a65" ? { doctorDate: day(0) } : {}) },
    progress: {}, progressLog: [], ...rest, product, ...(o.stable ? { focus: { areas: ["训练"] } } : {}), ...o.extra,
  };
  const bundle: ProfileBundle = { profile, timeZone: "Asia/Shanghai", sessions: [], reviewData: {}, courses: [], assessments: [], docs: [] };
  bundle.assessments.push(record(bundle, t, "入门", day(0), o.stable ? { base: 2, "tests.pushup-test.level": 3, "tests.pushup-test.value": 10 } : { base: 0, ...entry }));
  for (const [i, s] of segs.entries()) {
    const name = `${s.start}-第${s.week}周`;
    bundle.reviewData[`${name}.json`] = { schema: REVIEW_FORMAT, start: s.start, week: s.week, trainings: o.trainings ?? 4, checkinDays: 6, symptoms: false, moves: [], habits, ...rv, ...o.review?.(i + 1) };
    bundle.docs.push({ name: `复盘/${name}.md`, text: `${DECLARATION}\n\n第 ${s.week} 周`, kind: "review" });
  }
  const lastStart = segs[segs.length - 1].start;
  const endDate = o.endDate?.(lastStart) ?? day(7 * (n - 1) + 6);
  bundle.assessments.push(record(bundle, t, o.stable ? "周期末" : "段末", endDate, { ...end, ...o.endValues }));
  return { bundle, now: noon(endDate), endDate };
}

const errs = (b: ProfileBundle, t: TemplateBundle, now: Date) => auditProfileBundle(b, t, { now }).filter((i) => i.level === "error").map((i) => `${i.path}：${i.message}`);

describe("开下一段：第三节的每一行", () => {
  it("真实模板：居家段末添装备——再跑一段或进稳定期（不预选）；写进去以后整档 0 错误；旧档案写上 trainingSince、那一段没有培训期", async () => {
    if (!(await templatesDir())) return;
    const t = await loadTemplates();
    const { bundle, now, endDate } = flow(t, "home");
    expect(errs(bundle, t, now)).toEqual([]);
    const r = nextSegmentOptions(bundle, t, { now });
    expect(r.status).toBe("ready");
    expect(r.basis).toMatchObject({ kind: "段末", result: "添装备", date: endDate });
    expect(r.start).toEqual({ earliest: day(28), latest: day(28), suggested: day(28) });
    expect(r.options.map((o) => o.id)).toEqual(["repeat-standard", "enter-stable"]);
    expect(r.options.every((o) => o.rejected === null)).toBe(true);
    expect(r.options[0].tell.join()).toMatch(/单杠、弹力带/);
    const enter = r.options[1];
    expect(enter.entry).toMatchObject({ n: 2, type: "标准", week: 1, start: day(28), product: "18-39岁-居家版（稳定期）", phase: "稳定", training: false });
    expect(enter.productChange).toBe("18-39岁-居家版（稳定期）");
    expect(enter.tell.join()).toMatch(/按保持进稳定期/);
    // 格式对、却不存在的日期（落在可选范围里）不能写进档案
    expect(openNextSegment(bundle, t, { optionId: r.options[0].id, start: "2026-11-31", now })).toMatchObject({ code: "BAD_START" });
    for (const o of r.options) {
      const w = openNextSegment(bundle, t, { optionId: o.id, start: day(28), now });
      if ("error" in w) throw new Error(w.error);
      expect(w.profile.trainingSince).toBe(day(28));
      expect(w.profile.product).toBe(o.productChange ?? "18-39岁-居家版");
      expect(w.profile.segments.at(-1).training).toBe(false);
      expect(errs({ ...bundle, profile: w.profile }, t, now)).toEqual([]);
    }
  });

  it("真实模板：段末减量 → 再开一段减量段；40–64 岁提醒可以升级", async () => {
    if (!(await templatesDir())) return;
    const t = await loadTemplates();
    const { bundle, now } = flow(t, "a40", { trainings: 1 });
    const r = nextSegmentOptions(bundle, t, { now });
    expect(r.basis?.result).toBe("减量");
    expect(r.options.map((o) => o.id)).toEqual(["repeat-reduced"]);
    expect(r.options[0].entry).toMatchObject({ type: "减量", product: "40-64岁-居家版" });
    expect(r.options[0].tell.join()).toMatch(/可以升级/);
    const w = openNextSegment(bundle, t, { optionId: "repeat-reduced", start: day(28), now });
    if ("error" in w) throw new Error(w.error);
    expect(errs({ ...bundle, profile: w.profile }, t, now)).toEqual([]);
  });

  it.each([4, 3, 2])("40–64 岁每周 %i 练：末周不适时等一周无不适复盘，不因原结论已经是原样或减量而漏提示", async trainings => {
    if (!(await templatesDir())) return;
    const t = await loadTemplates();
    for (const symptoms of [false, true]) {
      const { bundle, now } = flow(t, "a40", { trainings, review:w => ({ symptoms:w === 4 && symptoms }) });
      const options = nextSegmentOptions(bundle, t, { now }).options;
      const repeat = options.find(o => o.id === (trainings === 2 ? "repeat-reduced" : "repeat-standard"))!;
      expect(repeat.rejected).toBeNull();
      const text = repeat.tell.join();
      expect(text.includes("第 1 周起可以升级")).toBe(!symptoms);
      expect(text.includes("一周没有不适的复盘")).toBe(symptoms);
    }
  });

  it("第 4 周后间隔不适停用旧进阶候选，进入后段再补报也不得绕过重放", () => {
    const t = { manifest: fixtureManifest(), plans: fixturePlans(), rules: fixtureRules(), readProduct: fixtureReadProduct };
    const { bundle } = flow(t, "a40");
    const now = noon(day(35));
    bundle.resumeWeekStarts = [day(21)];
    const stable = openNextSegment(bundle, t, { optionId: "enter-stable", start: day(35), now });
    if ("error" in stable) throw Error(stable.error);
    expect(errs({ ...bundle, profile: stable.profile }, t, now)).toEqual([]);
    const old = structuredClone(bundle.assessments);
    bundle.dayEvents = [{ schema: DAY_FORMAT, id: "gap-pain", date: day(28), decision: "今天不练",
      symptoms: { pain: true, chest: false, dizzy: false } }];
    const result = nextSegmentOptions(bundle, t, { now });
    expect(result.basis).toMatchObject({ result: "原样" });
    expect(result.status).toBe("blocked");
    expect(result.blocked?.issues.map(i => i.code)).toEqual(["CONCLUSION_MISMATCH"]);
    expect(result.options).toEqual([]);
    const revised = structuredClone(bundle);
    revised.assessments = revised.assessments.filter(a => a.raw.kind !== "段末");
    revised.assessments.push(record(revised, t, "段末", day(35)));
    const options = nextSegmentOptions(revised, t, { now }).options;
    expect(options.map(o => o.id)).toEqual(["repeat-standard"]);
    expect(options[0].tell.join()).toContain("一周没有不适的复盘");
    expect(options[0].rejected).toBeNull();
    const after = errs({ ...bundle, profile: stable.profile }, t, now).join();
    expect(after).toContain("才能进稳定期");
    expect(after).toContain("写的结论和按规则重算的不一致");
    expect(bundle.reviewData[day(21) + "-第4周.json"].symptoms).toBe(false);
    expect(bundle.assessments).toEqual(old);
  });

  it("真实模板：健身房进入下一阶段 → 能进健身房稳定期", async () => {
    if (!(await templatesDir())) return;
    const t = await loadTemplates();
    const { bundle, now } = flow(t, "gym");
    const r = nextSegmentOptions(bundle, t, { now });
    expect(r.basis?.result).toBe("进入下一阶段");
    expect(r.options.map((o) => o.id)).toEqual(["repeat-standard", "enter-stable"]);
    expect(r.options.find((o) => o.id === "enter-stable")?.rejected).toBeNull();
  });

  it("真实模板：13–17 岁到了进阶线、习惯都达标 → 能进稳定期；带着降过的习惯目标的只能再跑起始期", async () => {
    if (!(await templatesDir())) return;
    const t = await loadTemplates();
    const ok = flow(t, "a13", { trainings: 3 });
    const r = nextSegmentOptions(ok.bundle, t, { now: ok.now });
    expect(r.options.map((o) => o.id)).toEqual(["repeat-standard", "enter-stable"]);
    expect(r.options.every((o) => !o.rejected)).toBe(true);
    const low = flow(t, "a13", { trainings: 3, review: () => ({ habits: { 动够60分钟: 2, 按时上床: 5 } }) });
    const r2 = nextSegmentOptions(low.bundle, t, { now: low.now });
    expect(r2.options.map((o) => o.id)).toEqual(["repeat-standard"]);
    expect(r2.options[0].entry.habitTargets).toBeTruthy();
    const w = openNextSegment(low.bundle, t, { optionId: "repeat-standard", start: day(28), now: low.now });
    if ("error" in w) throw new Error(w.error);
    expect(errs({ ...low.bundle, profile: w.profile }, t, low.now)).toEqual([]);
  });

  it("真实模板：65 岁以上加一项 → 只给进稳定期；摔倒头晕 → 先看医生、不给选项", async () => {
    if (!(await templatesDir())) return;
    const t = await loadTemplates();
    const up = flow(t, "a65", { trainings: 3 });
    const r = nextSegmentOptions(up.bundle, t, { now: up.now });
    expect(r.basis?.result).toBe("加一项");
    expect(r.options.map((o) => o.id)).toEqual(["enter-stable"]);
    expect(r.options[0].tell.join()).toMatch(/加项要先问医生/);
    const fall = flow(t, "a65", { trainings: 3, review: (w) => (w === 2 ? { falls: 1 } : {}) });
    const r2 = nextSegmentOptions(fall.bundle, t, { now: fall.now });
    expect(r2.status).toBe("doctor");
    expect(r2.options).toEqual([]);
    expect(r2.message).toMatch(/先看医生/);
  });

  it("真实模板：周期末达标 → 接着开下一个周期；训练没达标 → 回起始期减量段，顶层 product 跟着改", async () => {
    if (!(await templatesDir())) return;
    const t = await loadTemplates();
    const ok = flow(t, "home", { stable: true });
    const r = nextSegmentOptions(ok.bundle, t, { now: ok.now });
    expect(r.basis).toMatchObject({ kind: "周期末", result: "达标" });
    expect(r.options.map((o) => o.id)).toEqual(["cycle-continue"]);
    expect(r.options[0].entry).toMatchObject({ n: 2, phase: "稳定", product: "18-39岁-居家版（稳定期）" });
    const w = openNextSegment(ok.bundle, t, { optionId: "cycle-continue", start: day(84), now: ok.now });
    if ("error" in w) throw new Error(w.error);
    expect(errs({ ...ok.bundle, profile: w.profile }, t, ok.now)).toEqual([]);
    const low = flow(t, "home", { stable: true, trainings: 1 });
    const r2 = nextSegmentOptions(low.bundle, t, { now: low.now });
    expect(r2.basis?.result).toBe("训练没达标");
    expect(r2.options.map((o) => o.id)).toEqual(["cycle-back"]);
    expect(r2.options[0]).toMatchObject({ productChange: "18-39岁-居家版", entry: { type: "减量", product: "18-39岁-居家版" } });
    const w2 = openNextSegment(low.bundle, t, { optionId: "cycle-back", start: day(84), now: low.now });
    if ("error" in w2) throw new Error(w2.error);
    expect(w2.profile.product).toBe("18-39岁-居家版");
    expect(errs({ ...low.bundle, profile: w2.profile }, t, low.now)).toEqual([]);
  });
});

describe("开下一段：前提、被拒、日期", () => {
  it("真实模板：没练完、没写最后一周复盘、没做段末评估时不给选项", async () => {
    if (!(await templatesDir())) return;
    const t = await loadTemplates();
    const { bundle, now } = flow(t, "home");
    const three = { ...bundle, profile: { ...bundle.profile, segments: bundle.profile.segments.slice(0, 3) } };
    expect(nextSegmentOptions(three, t, { now }).status).toBe("notFinished");
    expect(nextSegmentOptions({ ...bundle, docs: bundle.docs.slice(0, 3) }, t, { now }).status).toBe("needReview");
    expect(nextSegmentOptions({ ...bundle, assessments: bundle.assessments.slice(0, 1) }, t, { now })).toMatchObject({
      status: "needAssessment", pendingAssessment: { kind: "段末" },
    });
  });

  it("真实模板：第 4 周没满 7 天返回哪天再来；开始日期超出范围被拒；choose 的不答不写", async () => {
    if (!(await templatesDir())) return;
    const t = await loadTemplates();
    const early = flow(t, "home", { endDate: (s) => day(7 * 3 + 3) });
    const r = nextSegmentOptions(early.bundle, t, { now: noon(day(7 * 3 + 4)) });
    expect(r.status).toBe("wait");
    expect(r.waitUntil).toBe(day(28));
    const { bundle, now } = flow(t, "home");
    const bad = openNextSegment(bundle, t, { optionId: "repeat-standard", start: day(30), now });
    expect(bad).toMatchObject({ code: "BAD_START" });
    // 晚两天来开：范围是今天到明天
    const later = nextSegmentOptions(bundle, t, { now: noon(day(30)) });
    expect(later.start).toEqual({ earliest: day(30), latest: day(31), suggested: day(30) });
    // 有 trainingSince 的档案、建档时 base 2：再开一段起始期是本人选
    const withSince = { ...bundle, profile: { ...bundle.profile, trainingSince: day(0), segments: bundle.profile.segments.map((s: Obj, i: number) => (i === 0 ? { ...s, training: false } : s)) } };
    withSince.assessments = [{ ...bundle.assessments[0], raw: { ...bundle.assessments[0].raw, base: 2 } }, bundle.assessments[1]];
    const rc = nextSegmentOptions(withSince, t, { now });
    expect(rc.status).toBe("ready");
    const rep = rc.options.find((o) => o.id === "repeat-standard")!;
    expect(rep.training).toBe("choose");
    expect(openNextSegment(withSince, t, { optionId: "repeat-standard", start: day(28), now })).toMatchObject({ code: "TRAINING_CHOICE" });
    const yes = openNextSegment(withSince, t, { optionId: "repeat-standard", start: day(28), now, trainingChoice: true });
    if ("error" in yes) throw new Error(yes.error);
    expect(yes.profile.segments.at(-1).training).toBe(true);
    expect(yes.profile.trainingSince).toBe(day(0));
    expect(errs({ ...withSince, profile: yes.profile }, t, now)).toEqual([]);
  });

  it("真实模板：第 4 周复盘之后补传了练习记录——候选照样列出、标被拒、写下一步", async () => {
    if (!(await templatesDir())) return;
    const t = await loadTemplates();
    const { bundle, now } = flow(t, "home", { review: (w) => (w === 4 ? { trainings: 0 } : {}) });
    const sess = (d: string) => ({ name: `打卡/${d}.json`, raw: { schema: SESSION_FORMAT, course: { id: "c_abcdef12", name: "x", source: { product: "18-39岁-居家版", segment: 1, week: 4, day: "A", type: "标准" } }, startedAt: `${d}T01:00:00.000Z`, endedAt: `${d}T01:30:00.000Z`, feeling: "正好", items: [{ exercise: "squat", setsPlanned: 1, setsDone: 1 }], symptoms: { pain: false, dizzy: false, chest: false } } });
    const b = { ...bundle, sessions: [sess(day(22))] as never };
    const r = nextSegmentOptions(b, t, { now });
    expect(r.status).toBe("ready");
    expect(r.options.length).toBeGreaterThan(0);
    for (const o of r.options) {
      expect(o.rejected?.next).toMatch(/补传了练习记录/);
    }
    expect(openNextSegment(b, t, { optionId: r.options[0].id, start: day(28), now })).toMatchObject({ code: "REJECTED" });
  });

  it("真实模板：现在的档案有错返回先处理；依据评估取最后一份", async () => {
    if (!(await templatesDir())) return;
    const t = await loadTemplates();
    const { bundle, now, endDate } = flow(t, "home");
    const broken = { ...bundle, profile: { ...bundle.profile, product: "18-39岁-纯徒手版" } };
    const r = nextSegmentOptions(broken, t, { now });
    expect(r.status).toBe("blocked");
    expect(r.blocked?.issues.length).toBeGreaterThan(0);
    // 同一段两份段末：取后一份
    const second = { ...bundle.assessments[1], name: `评估/${endDate}-段末-2.json` };
    const r2 = nextSegmentOptions({ ...bundle, assessments: [...bundle.assessments, second] }, t, { now });
    expect(r2.basis?.assessment).toBe(second.name);
  });
});

describe("开下一段：触发换版和病后重来", () => {
  it("同家族进稳定期沿用进度，换场地从新成品起步，预览不掩盖原档手改", () => {
    const t = { manifest: fixtureManifest(), plans: fixturePlans(), rules: fixtureRules(), readProduct: fixtureReadProduct };
    const log = [{ date: day(0), move: "pushup", field: "level", to: 3, rule: "建档" }];
    const { bundle, now, endDate } = flow(t, "home", { extra: { progress: { pushup: { level: 3 } }, progressLog: log } });
    const stable = openNextSegment(bundle, t, { now, optionId: "enter-stable", start: day(28) });
    if ("error" in stable) throw Error(JSON.stringify(stable));
    expect(stable.profile.progress).toEqual(bundle.profile.progress);
    expect(stable.profile.progressLog).toEqual(log);

    const product = "18-39岁-纯徒手版";
    const form = assessmentForm(bundle, t, "触发", { now, product });
    if ("error" in form) throw Error(form.error);
    const values = fill(form, { "tests.pushup-test.level": 2, "tests.pushup-test.value": 8, "tests.wallsit-test.value": 20 });
    const raw: Obj = buildAssessmentRecord(form, values, endDate, { switched: true });
    raw.reasons = ["换场地"];
    const name = `评估/${endDate}-触发.json`;
    raw.conclusion = evaluateAssessment(bundle, t, "触发", { name, raw }, { now, product }).conclusion ?? {};
    bundle.assessments.push({ name, raw });
    const preview = nextSegmentOptions(bundle, t, { now }).options[0];
    expect(preview.tell.join()).toContain("旧进度保留");
    expect(bundle.profile.progressLog).toEqual(log);
    const opened = openNextSegment(bundle, t, { now, optionId: "switch-product", start: day(28) });
    if ("error" in opened) throw Error(JSON.stringify(opened));
    expect(opened.profile.progress).toEqual({});
    expect(opened.profile.progressLog).toEqual([...log, { date: day(28), rule: "换版", evidence: name }]);
    bundle.profile.progress.pushup.level = 4;
    expect(nextSegmentOptions(bundle, t, { now }).options[0].rejected?.issues.map(i => i.message).join()).toContain("重放");
  });
  it("真实模板：段末之后做了换场地的触发评估 → 换成品；稳定期断了超过 56 天 → 回起始期；满一年复筛照常开", async () => {
    if (!(await templatesDir())) return;
    const t = await loadTemplates();
    const { bundle, now, endDate } = flow(t, "home");
    const sw = { name: `评估/${endDate}-触发.json`, raw: { schema: ASSESS_FORMAT, date: endDate, kind: "触发", reasons: ["换场地"], product: "18-39岁-健身房版", conclusion: {} } };
    const r = nextSegmentOptions({ ...bundle, assessments: [...bundle.assessments, sw] }, t, { now });
    expect(r.options[0].id).toBe("switch-product");
    expect(r.options[0].entry.product).toBe(sw.raw.product);
    const back = { name: `评估/${endDate}-触发.json`, raw: { schema: ASSESS_FORMAT, date: endDate, kind: "触发", reasons: ["回起始期"], conclusion: {} } };
    const returned = nextSegmentOptions({...bundle,assessments:[...bundle.assessments,back]},t,{now});
    expect(returned.options.some(o=>o.id==="trigger-return")).toBe(false);
    const yearly = { name: `评估/${endDate}-触发.json`, raw: { schema: ASSESS_FORMAT, date: endDate, kind: "触发", reasons: ["满一年"], conclusion: {} } };
    expect(nextSegmentOptions({ ...bundle, assessments: [...bundle.assessments, yearly] }, t, { now }).unsupported).toBeNull();
    const st = flow(t, "home", { stable: true });
    const gone = nextSegmentOptions(st.bundle, t, { now: noon(day(84 + 70)) });
    expect(gone.status).toBe("needAssessment");
    expect(gone.pendingAssessment).toEqual({ kind: "触发", reason: "中断" });
    expect(gone.message).toMatch(/断了/);
    const comeback = day(84 + 70);
    st.bundle.assessments.push({name:`评估/${comeback}-触发.json`,raw:{schema:ASSESS_FORMAT,date:comeback,kind:"触发",reasons:["中断"],conclusion:{}}});
    const onlyAssessment = openNextSegment(st.bundle,t,{now:noon(comeback),start:comeback,optionId:"trigger-return"});
    expect(onlyAssessment).toMatchObject({code:"REJECTED",issues:expect.arrayContaining([expect.objectContaining({requirement:"gapScreen"})])});
    st.bundle.profile.screening.date=comeback;
    const opened = openNextSegment(st.bundle,t,{now:noon(comeback),start:comeback,optionId:"trigger-return"});
    if ("error" in opened) throw new Error(opened.error);
    expect(opened.profile.segments.at(-1)).toMatchObject({week:1,product:FAM.home.product,type:"标准"});
  });

  it("真实模板：6–12 岁段末照常给再跑一段；生病超过 7 天（不评重来）需触发评估", async () => {
    if (!(await templatesDir())) return;
    const t = await loadTemplates();
    const f = flow(t, "a06");
    expect(errs(f.bundle, t, f.now)).toEqual([]);
    const r = nextSegmentOptions(f.bundle, t, { now: f.now });
    expect(r.status).toBe("ready");
    expect(r.options.map((o) => o.id)).toEqual(["repeat-standard"]);
    const w = openNextSegment(f.bundle, t, { optionId: "repeat-standard", start: day(28), now: f.now });
    if ("error" in w) throw new Error(w.error);
    expect(errs({ ...f.bundle, profile: w.profile }, t, f.now)).toEqual([]);
    const sick = flow(t, "a06", { review: (k) => (k <= 2 ? { sickDays: 4 } : {}) });
    const r2 = nextSegmentOptions(sick.bundle, t, { now: sick.now });
    expect(r2.basis?.result).toBe("不评重来");
    expect(r2.status).toBe("needAssessment");
    expect(r2.pendingAssessment).toEqual({ kind: "触发", reason: "生病" });
    sick.bundle.assessments.push({name:`评估/${sick.endDate}-触发.json`,raw:{schema:ASSESS_FORMAT,date:sick.endDate,kind:"触发",reasons:["生病"],conclusion:{}}});
    const opened = openNextSegment(sick.bundle,t,{now:sick.now,start:day(28),optionId:"child-restart"});
    if ("error" in opened) throw new Error(opened.error);
    expect(opened.profile.segments.at(-1).restart).toContain("触发");
    expect(errs({...sick.bundle,profile:opened.profile},t,sick.now)).toEqual([]);
  });
});

describe("开下一段：拼上以后才出现的错误", () => {
  it("真实模板：周期末记录选了减脂、过不了门槛——接着开被拒，同时给按保持开（0 错误）", async () => {
    if (!(await templatesDir())) return;
    const t = await loadTemplates();
    const { bundle, now } = flow(t, "home", { stable: true, extra: { bodyLog: [{ date: day(0), body: "不记" }] } });
    const end = bundle.assessments[1];
    end.raw = { ...end.raw, goal: "减脂", eatingCheck: "问过" };
    expect(errs(bundle, t, now)).toEqual([]);
    const r = nextSegmentOptions(bundle, t, { now });
    expect(r.options.map((o) => o.id)).toEqual(["cycle-continue", "cycle-continue-maintain"]);
    expect(r.options[0].entry.goal).toBe("减脂");
    expect(r.options[0].rejected?.next).toMatch(/若下方的保持选项可用.*本人改选.*处理列出的限制/);
    expect(r.options[0].rejected?.next).not.toContain("可以按保持开");
    const keep = r.options[1];
    expect(keep.rejected).toBeNull();
    expect(keep.entry).not.toHaveProperty("goal");
    expect(keep.tell[0]).toMatch(/过不了门槛/);
    const w = openNextSegment(bundle, t, { optionId: "cycle-continue-maintain", start: day(84), now });
    if ("error" in w) throw new Error(w.error);
    expect(errs({ ...bundle, profile: w.profile }, t, now)).toEqual([]);
  });

  it("真实模板：新一段开始那天满 65 岁——候选被拒、下一步是做跨段的触发评估；时区按档案", async () => {
    if (!(await templatesDir())) return;
    const t = await loadTemplates();
    // 2026-02-01 起四周，新一段最早 2026-03-01：出生 1961-03，三月起按 65 岁以上
    const f = flow(t, "a40", { off: 27, extra: { birth: "1961-03" } });
    expect(dayAt(27 + 28)).toBe("2026-03-01");
    expect(errs(f.bundle, t, f.now)).toEqual([]);
    const r = nextSegmentOptions(f.bundle, t, { now: f.now });
    expect(r.status).toBe("ready");
    expect(r.options.length).toBeGreaterThan(0);
    for (const o of r.options) expect(o.rejected?.next).toMatch(/跨段的触发评估/);
    // 上海已经是第二天（UTC 还是前一天）：日期范围按档案时区算
    const late = nextSegmentOptions(f.bundle, t, { now: new Date(`${f.endDate}T17:00:00.000Z`) });
    expect(late.start).toEqual({ earliest: dayAt(27 + 28), latest: dayAt(27 + 29), suggested: dayAt(27 + 28) });
  });
});

describe("开下一段：命令行", () => {
  // 开命令行子进程：超时放宽到 30 秒
  it("真实模板：只列不写；带选项和日期才写；本人选培训期的不带 --training 不写", { timeout: 30_000 }, async () => {
    if (!(await templatesDir())) return;
    const t = await loadTemplates();
    // 最后一周今天结束（命令行按真实的今天算）
    const today = dateInZone(new Date(), "Asia/Shanghai");
    const off = Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse("2026-01-05T00:00:00Z")) / 86_400_000) - 27;
    const { bundle } = flow(t, "home", { off });
    bundle.profile.trainingSince = bundle.profile.startDate;
    bundle.profile.segments[0].training = false;
    bundle.assessments[0].raw.base = 2;
    const root = mkdtempSync(join(tmpdir(), "yangxia-next-"));
    try {
      const d = join(root, "测home");
      const put = (rel: string, text: string) => { mkdirSync(dirname(join(d, rel)), { recursive: true }); writeFileSync(join(d, rel), text); };
      put("档案.json", JSON.stringify(bundle.profile, null, 2));
      for (const a of bundle.assessments) put(a.name, JSON.stringify(a.raw, null, 2));
      for (const [k, v] of Object.entries(bundle.reviewData)) put(`复盘/${k}`, JSON.stringify(v, null, 2));
      for (const doc of bundle.docs) put(doc.name, doc.text);
      const cli = new URL("../src/cli.ts", import.meta.url).pathname;
      const run = (...args: string[]) => spawnSync("node", [cli, "next-segment", d, ...args], { encoding: "utf8" });
      const before = readFileSync(join(d, "档案.json"), "utf8");
      const list = run();
      expect(list.status).toBe(0);
      expect(list.stdout).toMatch(/repeat-standard/);
      expect(list.stdout).toMatch(/enter-stable/);
      expect(list.stdout).toMatch(/本人选/);
      expect(readFileSync(join(d, "档案.json"), "utf8")).toBe(before);
      const tomorrow = new Date(Date.parse(`${today}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
      // 列选项不要确认；写之前要（安全与适配 S1）
      const noConsent = run("repeat-standard", tomorrow, "--training", "要");
      expect(noConsent.status).toBe(1);
      expect(noConsent.stdout).toMatch(/还没有确认，不开下一段/);
      expect(readFileSync(join(d, "档案.json"), "utf8")).toBe(before);
      confirmAll(d, t, bundle.profile);
      const noAnswer = run("repeat-standard", tomorrow);
      expect(noAnswer.status).toBe(1);
      expect(noAnswer.stdout).toMatch(/要本人答/);
      expect(readFileSync(join(d, "档案.json"), "utf8")).toBe(before);
      const ok = run("repeat-standard", tomorrow, "--training", "要");
      expect(ok.status).toBe(0);
      expect(ok.stdout).toMatch(/第 2 段第 1 周.*第 1 周是培训期/);
      const after = JSON.parse(readFileSync(join(d, "档案.json"), "utf8"));
      expect(after.segments.at(-1)).toMatchObject({ n: 2, week: 1, start: tomorrow, training: true });
      const check = spawnSync("node", [cli, "profile", "check", d], { encoding: "utf8" });
      expect(check.stdout).toMatch(/0 个错误/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("当天状态影响开段", () => {
  const t = { manifest: fixtureManifest(), plans: fixturePlans(), rules: fixtureRules(), readProduct: fixtureReadProduct };
  it("最低可行只算训练下限，按周先扣再封顶，不把原样误判为减量", async () => {
    const a = flow(t, "home", { review: w => ({ trainings: w === 1 ? 5 : 4, minimumTrainings: w === 1 ? 1 : 0 }) });
    expect(nextSegmentOptions(a.bundle, t, { now: a.now }).options.some(o => o.id === "enter-stable")).toBe(true);
    const b = flow(t, "home", { review: w => ({ trainings: 4, minimumTrainings: w === 1 ? 3 : 0 }) });
    const result = nextSegmentOptions(b.bundle, t, { now: b.now });
    expect(result.basis?.result).toBe("原样");
    expect(result.options.map(o => o.id)).toEqual(["repeat-standard"]);
  });
  it("老年起始期病后要求真实触发评估、医生同意和自查，重新从第 1 周开始", async () => {
    const { bundle } = flow(t, "a65", { trainings: 3 });
    bundle.profile.segments = bundle.profile.segments.slice(0, 2);
    bundle.assessments = bundle.assessments.slice(0, 1);
    for (const k of Object.keys(bundle.reviewData)) if (k.slice(0, 10) > day(7)) delete bundle.reviewData[k];
    bundle.docs = bundle.docs.slice(0, 2);
    const now = noon(day(13));
    bundle.dayEvents = [{ schema: DAY_FORMAT, id: "ill", date: day(13), decision: "生病停练", recovery: "senior", symptoms: { pain: false, dizzy: false, chest: false } }];
    expect(nextSegmentOptions(bundle, t, { now })).toMatchObject({
      status: "doctor", pendingAssessment: { kind: "触发", reason: "生病住院" },
    });
    const first = bundle.assessments[0].raw;
    const fallRisk = JSON.parse(JSON.stringify(first.fallRisk).replaceAll(day(0), day(12)));
    bundle.profile.screening.doctorDate = day(12);
    const trigger = { name: "评估/" + day(12) + "-触发.json", raw: { schema: first.schema, kind: "触发", date: day(12), reasons: ["生病住院"], eventDate: day(9), doctorCleared: true, doctorDate: day(12), companion: true, tests: [], fallRisk, conclusion: first.conclusion } };
    bundle.assessments.push(trigger);
    // 先有真实评估，次日才报告。只有本人核对并显式关联，才可以照这次评估重开。
    expect(nextSegmentOptions(bundle, t, { now }).status).toBe("doctor");
    Object.assign(trigger.raw, { dayEventIds: ["ill"] });
    const result = nextSegmentOptions(bundle, t, { now });
    expect(result.options.map(o => o.id)).toEqual(["senior-restart"]);
    expect(result.options[0].rejected).toBeNull();
    const next = openNextSegment(bundle, t, { now, optionId: "senior-restart", start: day(14) });
    if ("error" in next) throw Error(JSON.stringify(next));
    expect(next.profile.segments.at(-1)).toMatchObject({ n: 2, week: 1, restart: trigger.name });
    bundle.profile = next.profile;
    expect(profileDayState(bundle, t, day(14)).recoveries).toEqual([]);
    expect(preExportErrors(bundle, t, { now: noon(day(14)) })).toEqual([]);
    bundle.dayEvents.push({ ...bundle.dayEvents[0], id: "later" });
    expect(profileDayState(bundle, t, day(14)).recoveries.map(e => e.id)).toEqual(["later"]);
  });

  it("跨周补报摔倒按发生日计一次。旧评估可补关联，同日另报须重新核对", () => {
    const { bundle } = flow(t, "a65", { trainings: 3 });
    bundle.profile.segments = bundle.profile.segments.slice(0, 2);
    bundle.assessments = bundle.assessments.slice(0, 1);
    for (const k of Object.keys(bundle.reviewData)) if (k.slice(0, 10) > day(7)) delete bundle.reviewData[k];
    bundle.docs = bundle.docs.slice(0, 2);
    const actual = day(4), assessed = day(5), reported = day(9);
    const screening = bundle.profile.screening;
    screening.date = screening.doctorDate = assessed;
    screening.answers.find((a: Obj) => a.item.includes("最近一年摔倒过")).answer = "是";
    const report = { schema: DAY_FORMAT, id: "first", date: reported, decision: "今天不练", fall: "fall", symptoms: { pain: false, dizzy: false, chest: false } } as const;
    bundle.dayEvents = [report];
    const skipped = { result: "按规则不测", reason: "跌倒过" };
    const fallRisk = {
      askedOn: assessed, general: { fell: true, unsteady: false, fear: false }, needsSupport: false, hardToStand: false, dizzy: false,
      severity: { twoPlus: false, medical: false, helpUp: false, syncope: false }, frail: { fatigue: false, stairs: false, walk: false, illness: false, weightLoss: false }, walk4m: skipped, tug: skipped
    };
    const official = { date: assessed, afterFall: true };
    const raw: Obj = {
      schema: ASSESS_FORMAT, kind: "触发", date: assessed, reasons: ["摔倒"], eventDate: actual,
      doctorCleared: true, doctorDate: assessed, fallRisk, fallRiskSeen: true, official, tests: [],
      conclusion: { fallRisk: fallRiskConclusion(fallRisk, fallRiskRules(t.rules)!, { official }) }
    };
    const file = { name: "评估/" + assessed + "-触发.json", raw };
    bundle.assessments.push(file);
    const locked = () => profileDayState(bundle, t, reported).fallIds;
    expect(locked()).toEqual(["first"]);
    raw.dayEventIds = ["first"];
    expect(locked()).toEqual([]);
    bundle.dayEvents.push({ ...report, id: "second" });
    expect(locked()).toEqual(["second"]);
    raw.dayEventIds.push("second");
    expect(locked()).toEqual([]);
    expect(weekDaySummary(bundle, day(0)).falls).toBe(1);
    expect(weekDaySummary(bundle, day(7))).toMatchObject({ falls: 0, fallReports: 2 });
    expect(preExportErrors(bundle, t, { now: noon(reported) }).some(i => i.code === "REVIEW_FALL_COUNT")).toBe(true);
    const first = bundle.reviewData[Object.keys(bundle.reviewData).sort()[0]];
    first.falls = 1;
    expect(preExportErrors(bundle, t, { now: noon(reported) }).some(i => i.message.includes("不能推到"))).toBe(true);
    for (const patch of [{ dayEventIds: ["unknown"] }, { dayEventIds: ["first", "first"] }, { reasons: ["生病住院"] },
      { eventDate: day(10), date: day(12), doctorDate: day(11) }, { doctorDate: day(3) }, { doctorDate: day(6) }, { doctorCleared: false }]) {
      const invalid = { ...raw, ...patch };
      const candidate = { ...file, raw: invalid };
      const ev = evaluateAssessment(bundle, t, "触发", candidate, { now: noon(day(13)) });
      expect([...validateAssessment(invalid), ...ev.issues].some(x => x.path.includes("dayEventIds"))).toBe(true);
      expect(profileDayState({ ...bundle, assessments: [candidate] }, t, day(13)).fallIds).toContain("first");
    }
  });
});

it("成人首次进稳定期由段末表单记录目标，进食困扰只能保持时不记录细节",async()=>{
  if (!(await templatesDir())) return;
  const t=await loadTemplates();
  const {bundle,now,endDate}=flow(t,"home",{extra:{body:"记",bodyLog:[{date:day(0),body:"记"}]}});
  bundle.assessments[0]=record(bundle,t,"入门",day(0),{base:0,"body.height":170,"body.weight":73,"body.waist":90});
  for (const eatingCheck of ["问过","只能保持"]) {
    bundle.assessments[1]=record(bundle,t,"段末",endDate,{goal:"减脂",eatingCheck,"body.weight":73,"body.waist":90});
    expect(bundle.assessments[1].raw).toMatchObject({eatingCheck,goal:eatingCheck==="问过"?"减脂":"保持"});
    const opened=openNextSegment(bundle,t,{optionId:"enter-stable",start:day(28),now});
    if ("error" in opened) throw new Error(JSON.stringify(opened.issues));
    expect(opened.profile.segments.at(-1).goal??"保持").toBe(eatingCheck==="问过"?"减脂":"保持");
  }
});

it("同一年龄段初中升高中，新段重算上床时间并保留入学资料",async()=>{
  if (!(await templatesDir())) return;
  const t=await loadTemplates();
  const off=Math.round((Date.parse("2026-08-04")-Date.parse(day(0)))/86400000);
  const {bundle,now}=flow(t,"a13",{off,extra:{school:{stage:"初中",entry:2023},wake:"07:00"}});
  const opened=openNextSegment(bundle,t,{optionId:"repeat-standard",start:day(off+28),now});
  if ("error" in opened) throw new Error(JSON.stringify(opened));
  expect(opened.profile.stage).toBe("高中");
  expect(opened.profile.bedtime).toMatch(/^\d\d:\d\d$/);
  expect(opened.profile.school).toEqual(bundle.profile.school);
});
