// 首次建档的日期和前提由各入口共用。纯函数只看已核对的事实；身份、授权、版本和现场操作由调用端保证。
import { ageAt, assessRules, param, productInfo } from "./assess.ts";
import { daysBetween, isCalendarDate } from "./date.ts";
import { notCoveredItems, screeningFor } from "./intake.ts";
import type { Manifest } from "./manifest.ts";
import type { RulesData } from "./plan.ts";

type Obj = Record<string, any>;
type EntryRules = { manifest: Manifest; rules: RulesData | null };
const matterNames = {
  screening: "本次安全筛查",
  bone: "骨量情况",
  neverChecked: "从未体检",
  bp: "已量血压但前提未确认",
};
export type EntryMatter = keyof typeof matterNames;
type MatterDates = Partial<Record<EntryMatter, string>>;
type Base = 0 | 1 | 2;
type Matter = { id: EntryMatter; since: string; date?: string };
export interface EntryGateInput {
  today: string;
  assessmentDate?: string;
  prereqs?: { checkup?: boolean; bpOk?: boolean };
  checkupReady?: boolean;
  neverChecked?: boolean;
  bpMeasured?: boolean;
  facts?: MatterDates;
  opinions?: MatterDates;
  dayChecked?: boolean;
  activationBase?: Base;
}
export interface EntryEvidence {
  templateVersion: string;
  screeningDate: string;
  screeningYes: boolean;
  product: string;
  bone: boolean;
  activatedOn: string;
  dayChecked: boolean;
  activationBase?: Base;
  matters: Required<Matter>[];
  bpMeasured?: true;
  checkupReady?: true;
}
export interface EntryGateResult {
  ready: boolean;
  canTest: boolean;
  needsTest: boolean;
  matters: Matter[];
  blockers: string[];
  evidence?: EntryEvidence;
}
const object = (x: unknown): x is Obj => x !== null && typeof x === "object" && !Array.isArray(x);
const only = (x: Obj, keys: readonly string[]) => Object.keys(x).every((k) => keys.includes(k));
const validBase = (x: unknown): x is Base => x === 0 || x === 1 || x === 2;
const matterKey = (id: unknown): id is EntryMatter =>
  typeof id === "string" && Object.prototype.hasOwnProperty.call(matterNames, id);

export function screeningValidityDays(t: EntryRules, product: string): number | null {
  const ar = assessRules(t.rules);
  const info = productInfo(t.manifest, product);
  const days = ar && info && param(ar.assess, "筛查有效天数", info.code)?.number;
  return typeof days === "number" && Number.isInteger(days) && days > 0 ? days : null;
}

export function requiresTest(t: EntryRules, code: string): boolean {
  return !!assessRules(t.rules)?.assess.tests.some(
    (x) => x.products.includes(code) && x.timing.includes("入门") && x.id !== "body" && x.id !== "gym-weights",
  );
}

export function entryGate(profile: Obj, t: EntryRules, input: EntryGateInput): EntryGateResult {
  const blockers: string[] = [];
  const matters: Matter[] = [];
  const stop = (message: string) => blockers.push(message);
  const { today, prereqs, activationBase } = input;
  const testDate = input.assessmentDate ?? today;
  const sc = profile.screening;
  const screenDate = sc?.date;
  const product = profile.product;
  const ar = assessRules(t.rules);
  const info = productInfo(t.manifest, product);
  if (
    !ar ||
    !info ||
    !t.manifest.version ||
    !["a18", "a40"].includes(info.age) ||
    info.age !== profile.age ||
    !["起始", "稳定"].includes(info.phase)
  ) {
    return { ready: false, canTest: false, needsTest: false, matters, blockers: ["请先核对成人年龄段、计划和评估规则"] };
  }

  const older = info.age === "a40";
  const needsTest = requiresTest(t, info.code);
  const validDays = screeningValidityDays(t, product);
  if (
    !isCalendarDate(today) ||
    !isCalendarDate(testDate) ||
    !isCalendarDate(screenDate) ||
    screenDate > testDate ||
    testDate > today
  ) {
    stop("请核对实际筛查和入门评估日期，筛查不能晚于评估，评估不能晚于今天");
  } else {
    if (validDays === null || daysBetween(today, screenDate) > validDays) stop("请按当前年龄段重新完成安全筛查");
    if ([screenDate, today].some((d) => ageAt(profile, d, ar.assess).age !== profile.age))
      stop("请核对出生年月，重新选择适用年龄段");
  }
  if (activationBase !== undefined && !validBase(activationBase)) stop("请核对开始时最近三个月的训练频率");
  const questions = screeningFor(t.manifest, info.age);
  if (sc?.recheckPending) stop("已报告安全情况有变化，请先重新核对全部筛查项");
  const answers: Obj[] = Array.isArray(sc?.answers) ? sc.answers : [];
  const yes = new Set(answers.filter((a) => a?.answer === "是").map((a) => a.item));
  if (
    !questions?.items.length ||
    questions.kind !== "any" ||
    answers.length !== questions.items.length ||
    !questions.items.every((item) => answers.some((a) => a?.item === item && (a.answer === "是" || a.answer === "否")))
  ) {
    stop("请按当前原题逐项完成安全筛查");
  }
  if (notCoveredItems(t.manifest, info.age).some((x) => yes.has(x.item))) stop("这份计划不适用，请先查看成品说明");
  for (const dates of [input.facts, input.opinions]) {
    if (
      dates !== undefined &&
      (!object(dates) ||
        !only(dates, Object.keys(matterNames)) ||
        Object.values(dates).some((d) => !isCalendarDate(d) || d > today))
    )
      stop("请核对待办事项和日期");
  }
  if (
    prereqs !== undefined &&
    (!object(prereqs) || !only(prereqs, ["checkup", "bpOk"]) || Object.values(prereqs).some((v) => typeof v !== "boolean"))
  )
    stop("请核对本次入门前提");
  if (
    [input.checkupReady, input.bpMeasured, input.neverChecked, input.dayChecked].some(
      (v) => v !== undefined && typeof v !== "boolean",
    )
  )
    stop("请核对开工前提和当天要求");
  if (!older && [prereqs, input.checkupReady, input.bpMeasured, input.neverChecked].some((v) => v !== undefined))
    stop("当前计划不适用这组开工前提");
  const add = (id: EntryMatter) => {
    const since = input.facts?.[id] ?? (id === "screening" ? screenDate : today);
    const date = input.opinions?.[id];
    matters.push({ id, since, ...(date !== undefined ? { date } : {}) });
    if (!isCalendarDate(since) || since < screenDate || since > testDate || (id === "screening" && since !== screenDate)) {
      stop(matterNames[id] + "的核对日期不适用于这次评估，请先核对");
    } else if (!date) {
      stop(matterNames[id] + "尚需本次医生同意，暂不测试或开始训练");
    } else if (!isCalendarDate(date) || date < since || date > testDate) {
      stop(matterNames[id] + "的医生同意日期须在本次事项发生后、评估前（含当天）");
    }
  };
  if (yes.size) add("screening");
  const bone = older && profile.conditions?.骨质疏松 === true;
  if (bone) add("bone");
  if (older) {
    if (prereqs?.checkup !== true) stop("请先完成近一年内的体检并拿到结果，不用填写体检报告");
    else if (input.checkupReady !== true) stop("请等拿到体检结果后继续，不用填写体检报告");
    if (prereqs?.checkup === false && typeof input.neverChecked !== "boolean") stop("请核对以前是否做过体检");
    // 即使等到了结果，也不能遗忘当时“从未体检”的待办。
    if (input.neverChecked === true || input.facts?.neverChecked !== undefined) add("neverChecked");
    if (typeof prereqs?.bpOk !== "boolean") stop("请核对血压前提");
    else if (prereqs.bpOk === false) {
      if (input.bpMeasured !== true) stop("请先按成品要求量过血压，不用填写数值");
      else add("bp");
    } else if (input.bpMeasured === false) stop("血压前提和是否已经量过不一致，请重新核对");
  }
  if ([input.facts, input.opinions].some((items) => Object.keys(items ?? {}).some((k) => !matters.some((m) => m.id === k))))
    stop("已有事项或医生意见与本次待办不对应，请重新核对");
  const canTest = blockers.length === 0;
  if (canTest && needsTest && input.dayChecked !== true) stop("请本人按成品核对今天的停止和恢复要求，再继续运动测试");
  const result: EntryGateResult = { ready: blockers.length === 0, canTest, needsTest, matters, blockers };
  if (result.ready) {
    result.evidence = {
      templateVersion: t.manifest.version,
      product,
      screeningDate: screenDate,
      screeningYes: yes.size > 0,
      bone,
      activatedOn: today,
      dayChecked: needsTest,
      ...(older ? { checkupReady: true, bpMeasured: true } : {}),
      ...(activationBase !== undefined ? { activationBase } : {}),
      matters: matters.map((m) => ({ id: m.id, since: m.since, date: m.date! })),
    };
  }
  return result;
}

/** 旧接口没有分项凭据，不能用未核实的意见或跨日补录补全新测试。既有历史只读重放不走此处。 */
export function legacyEntryBlock(profile: Obj, raw?: Obj): string | null {
  if (!["a18", "a40"].includes(profile.age)) return null;
  const sc = profile.screening;
  if (
    sc?.recheckPending ||
    !isCalendarDate(sc?.date) ||
    !Array.isArray(sc?.answers) ||
    !sc.answers.length ||
    sc.answers.some((a: Obj) => a?.answer !== "是" && a?.answer !== "否")
  )
    return "请先完成安全筛查";
  const date = raw?.date ?? profile.startDate;
  if (!isCalendarDate(date) || sc.date > date) return "请先核对实际筛查日和入门评估日，不能在测试后才筛查";
  if (!isCalendarDate(profile.startDate) || date > profile.startDate)
    return "请核对实际入门日期。错过首次开始日时，在网页的档案设置查看能否重新确定首次开始日";
  if (sc.answers.some((a: Obj) => a.answer === "是") || (profile.age === "a40" && profile.conditions?.骨质疏松 === true)) {
    const since = profile.boneKnownSince > sc.date ? profile.boneKnownSince : sc.date;
    if (sc.doctorCleared !== true || !isCalendarDate(sc.doctorDate) || sc.doctorDate < since || sc.doctorDate > date) {
      return "本次筛查或骨量情况需要先核对医生意见，暂不进行入门测试";
    }
  }
  if (raw && profile.age === "a40" && (raw.prereqs?.checkup !== true || raw.prereqs?.bpOk !== true)) {
    return "入门前提尚未核实。请在网页核对体检和血压，不能用通用意见代替";
  }
  return null;
}

export function evidenceProblem(r: Obj): string | null {
  const e: unknown = r.entryEvidence;
  if (e === undefined) return null;
  if (
    !only(r, [
      "schema",
      "kind",
      "date",
      "product",
      "entryEvidence",
      "base",
      "prereqs",
      "body",
      "tests",
      "goal",
      "eatingCheck",
      "goalConsent",
      "bodyBeforeStop",
      "wallSitWithoutHypertension",
      "conclusion",
    ])
  )
    return "本次入门记录只保留已核实的项目";
  if (
    !object(e) ||
    r.kind !== "入门" ||
    !only(e, [
      "templateVersion",
      "product",
      "screeningDate",
      "screeningYes",
      "bone",
      "activatedOn",
      "dayChecked",
      "activationBase",
      "matters",
      "bpMeasured",
      "checkupReady",
    ]) ||
    typeof e.templateVersion !== "string" ||
    !/^[-.\w+]{1,64}$/.test(e.templateVersion) ||
    typeof e.product !== "string" ||
    !e.product ||
    typeof e.screeningYes !== "boolean" ||
    typeof e.bone !== "boolean" ||
    typeof e.dayChecked !== "boolean" ||
    (e.activationBase !== undefined && !validBase(e.activationBase)) ||
    !isCalendarDate(e.screeningDate) ||
    !isCalendarDate(e.activatedOn) ||
    !isCalendarDate(r.date) ||
    e.screeningDate > r.date ||
    r.date > e.activatedOn ||
    !Array.isArray(e.matters) ||
    e.matters.length > 4 ||
    !validBase(r.base) ||
    (r.product !== undefined && r.product !== e.product)
  )
    return "入门依据的日期、成品或训练频率不完整";
  if (
    r.tests !== undefined &&
    (!Array.isArray(r.tests) ||
      r.tests.some(
        (test: Obj) =>
          !object(test) ||
          !Number.isInteger(test.value) ||
          test.value < 0 ||
          (test.id === "pushup-test"
            ? !only(test, ["id", "level", "value"]) || !Number.isInteger(test.level) || test.level < 1
            : test.id !== "wallsit-test" || !only(test, ["id", "value", "depth"])),
      ) ||
      new Set(r.tests.map((test: Obj) => test.id)).size !== r.tests.length)
  )
    return "请按成品核对本次入门测试项目和实际结果，不能重复或附加其他信息";
  const seen = new Set<EntryMatter>();
  for (const m of e.matters) {
    if (
      !object(m) ||
      !only(m, ["id", "since", "date"]) ||
      !matterKey(m.id) ||
      seen.has(m.id) ||
      !isCalendarDate(m.since) ||
      !isCalendarDate(m.date) ||
      m.since < e.screeningDate ||
      m.date < m.since ||
      m.date > r.date ||
      (m.id === "screening" && m.since !== e.screeningDate)
    )
      return "入门核实事项重复、缺日期或先后顺序错误";
    seen.add(m.id);
  }
  if (seen.has("screening") !== e.screeningYes || seen.has("bone") !== e.bone || seen.has("bp") !== (r.prereqs?.bpOk === false)) {
    return "入门核实事项与筛查或开工前提不符";
  }
  if (r.prereqs !== undefined) {
    if (
      !object(r.prereqs) ||
      !only(r.prereqs, ["checkup", "bpOk"]) ||
      r.prereqs.checkup !== true ||
      typeof r.prereqs.bpOk !== "boolean" ||
      e.bpMeasured !== true ||
      e.checkupReady !== true
    )
      return "开工前提需要完成体检、取得结果并核实血压";
  } else if (e.bpMeasured !== undefined || e.checkupReady !== undefined || e.bone || seen.has("neverChecked")) {
    return "本次入门不适用这组开工前提";
  }
  return null;
}

/** 复核历史时只看当时的依据，不拿新筛查日或新意见倒推过去。 */
export function entryRecordProblem(profile: Obj, t: EntryRules, r: Obj, product: string, fresh = false): string | null {
  const e: EntryEvidence | undefined = r.entryEvidence;
  if (e === undefined) return null;
  const shape = evidenceProblem(r);
  if (shape) return shape;
  const info = productInfo(t.manifest, product);
  const rules = assessRules(t.rules);
  if (
    !info ||
    !rules ||
    !["a18", "a40"].includes(info.age) ||
    e.product !== product ||
    e.activatedOn !== profile.startDate ||
    e.activatedOn !== profile.segments?.[0]?.start ||
    e.activatedOn !== profile.trainingSince ||
    e.dayChecked !== requiresTest(t, info.code) ||
    (info.age === "a40") !== (r.prereqs !== undefined) ||
    [e.screeningDate, e.activatedOn].some((date) => ageAt(profile, date, rules.assess).age !== info.age)
  )
    return "入门依据与第一段、年龄或运动测试不符";
  if (fresh) {
    if (e.templateVersion !== t.manifest.version) return "入门依据对应的成品版本已变化，请重新核对";
    const result = entryGate(profile, t, {
      today: e.activatedOn,
      assessmentDate: r.date,
      dayChecked: e.dayChecked,
      prereqs: r.prereqs,
      checkupReady: e.checkupReady,
      bpMeasured: e.bpMeasured,
      activationBase: e.activationBase,
      facts: Object.fromEntries(e.matters.map((m) => [m.id, m.since])),
      opinions: Object.fromEntries(e.matters.map((m) => [m.id, m.date])),
    });
    if (
      !result.ready ||
      result.evidence?.screeningYes !== e.screeningYes ||
      result.evidence.bone !== e.bone ||
      result.matters.length !== e.matters.length ||
      e.screeningDate !== profile.screening?.date
    )
      return "入门依据已变化，请重新核对本次事项";
    if (
      e.matters.length &&
      (profile.screening.doctorCleared !== true ||
        profile.screening.doctorDate !==
          e.matters
            .map((m) => m.date)
            .sort()
            .at(-1))
    )
      return "入门依据与本次医生同意记录不符";
  }
  return null;
}
