// 评估要问、要测什么（入门、段末、周期末、触发）：命令行 course assess 列项和网页评估表单用同一份。
// 每一项都从模板规则层（rules.assess、fallRisk、goals）推出来，不另写一套；结论照旧由 evaluateAssessment 重算。
// lines 是命令行逐行打印的文字（和下沉之前逐字一致），sections 是给网页渲染的结构化字段。
import { type AssessContext, ageAt, ASSESS_FORMAT, assessRules, cycleEnd, endBodyRule, firstHeightDate, lineFor, param, pendingChangeReason, productInfo, REASONS, segmentEnd } from "./assess.ts";
import { addDays, dateInZone, isCalendarDate } from "./date.ts";
import { dayContext } from "./day-context.ts";
import { entryMethod, type EntryMethod } from "./entry-method.ts";
import { buildAssessContext, type ProfileBundle, type TemplateBundle } from "./engine.ts";
import { fallRiskRules, FRAIL, SEVERITY, SKIPPED, UNTESTED } from "./fallrisk.ts";
import { cycleGoals, dietByProOn } from "./goals.ts";
import { currentSegment, exportCourse, planDays, stableParam } from "./plan.ts";
import { masteryItems, masteryLocked, masteryRules, trainingWeekOf, week1Decision } from "./training.ts";

type Obj = Record<string, any>;

export type FieldInput =
  | { type: "yesno" }
  /** 是 / 否 / 说不清（说不清记 null）：跌倒风险自查只问老人本人的那几问。 */
  | { type: "yesnoUnsure" }
  | { type: "int"; min: number; max?: number }
  | { type: "decimal"; min: number; max: number; step: number }
  | { type: "enum"; options: { value: string | number; label: string }[] }
  | { type: "multi"; options: { value: string; label: string }[] }
  | { type: "date" }
  | { type: "dates" }
  | { type: "text"; maxLength: number }
  /** 一项步态测试：测了记 seconds、cane、siteOk、testedOn（tug 另有 chairOk）；或者没测成、按规则不测。 */
  | { type: "gait"; chair: boolean; untested: string[]; skipped: string[]; stops: string[] };

/** 只在别的项取某些值时才问。 */
export interface ShowIf {
  key: string;
  in: (string | number | boolean | null)[];
}

export interface FormField {
  /** 写进评估记录的位置（点分路径，如 prereqs.checkup、fallRisk.general.fell）；测试项写 tests.<id>.<字段>。 */
  key: string;
  label: string;
  input: FieldInput;
  required: boolean;
  note?: string;
  /** 只读、由服务端从档案带入（如健身房的重量取自个人进度）。 */
  readonly?: boolean;
  value?: unknown;
  /** 任一条成立才问。 */
  showIf?: ShowIf[];
}

export interface FormSection {
  id: string;
  title: string;
  notes: string[];
  fields: FormField[];
  /** 仅成人入门通过本次测试门禁、实际开表后提供。 */
  entryMethod?: EntryMethod;
}

export interface AssessmentForm {
  kind: "入门" | "段末" | "周期末" | "触发" | "培训";
  product: string;
  code: string;
  age: string;
  /** 段末、周期末、掌握评估：算的是第几段（记录的 segment）。 */
  segment: number | null;
  /** 成人段末、周期末的日期分界。仅传本段末周起的问项变化，不传测量值。 */
  bodyDates?: { from: string; rule: ReturnType<typeof endBodyRule> }[];
  /** 掌握评估：被评的那一周从哪天开始（记录的 start）。 */
  start?: string;
  /** 触发评估跨段、换场地时可以换成的成品（换了以后再取一次表单，列新成品的入门项）。 */
  switchProducts: string[];
  sections: FormSection[];
  /** 段末、周期末的汇总和结论（人话）。 */
  summary: string[];
  /** 命令行打印的文字。 */
  lines: string[];
  /** 掌握评估（培训）：网页照设计稿单独排版用的结构化内容（sections 里的字段照旧，记录照旧由 buildAssessmentRecord 组装）。 */
  mastery?: MasteryView;
}

/** 掌握评估的网页视图：被评的那一周、四项、被练习记录锁成否的那一项、本周课程的要领卡。 */
export interface MasteryView {
  symptoms: boolean;
  attempt: number;
  maxRepeats: number;
  start: string;
  end: string;
  /** 65 岁以上：要家人在场（字段 companion）。 */
  companion: boolean;
  items: { id: string; key: string; text: string }[];
  /** 练习记录里有动作最后一次记的是成品那一句：这一项按否算（网页锁成否、写原因）。 */
  locked: { id: string; key: string; reason: string } | null;
  /** 按当前档案排出的课程要领卡，含手动讲解。实际是否练过由本人核对。 */
  cards: { exercise: string; name: string; points: string; errors: string; force: string }[];
}

const KIND_LIST = ["入门", "段末", "周期末", "触发", "培训"] as const;
const HANDS = ["不用手", "扶椅子", "手撑"];
const STOPS = ["头晕", "腿软", "身体晃"];
const BIKE = ["稳态分钟", "间歇轮数"];

/** 测试项每个字段怎么填（字段名来自规则层 tests[].fields）。 */
function testField(test: string, f: string, ctx: { ladder?: { level: number; name: string }[]; cap?: number; progress?: Obj }): FormField {
  const key = `tests.${test}.${f}`;
  switch (f) {
    case "level":
      return { key, label: "做的是第几级", required: true, input: ctx.ladder?.length
        ? { type: "enum", options: ctx.ladder.map((l) => ({ value: l.level, label: `第 ${l.level} 级 · ${l.name}` })) }
        : { type: "int", min: 1 } };
    case "value":
      if (test === "wallsit-test") return { key, label: "坚持了几秒", required: true, input: { type: "int", min: 0, ...(ctx.cap !== undefined ? { max: ctx.cap } : { max: 600 }) },
        ...(ctx.cap !== undefined ? { note: `有高血压或没确认：最多 ${ctx.cap} 秒` } : {}) };
      if (test === "bike-test") return { key, label: "骑了多少（按方式填分钟或轮数）", required: true, input: { type: "int", min: 0, max: 300 } };
      if (test === "chair-stand-30s") return { key, label: "30 秒做了几次（没做完的写已经做了几次）", required: true, input: { type: "int", min: 0, max: 60 } };
      return { key, label: "做了几次", required: true, input: { type: "int", min: 0, max: 200 } };
    case "depth":
      return { key, label: "蹲的深度（照成品写法）", required: false, input: { type: "text", maxLength: 30 } };
    case "mode":
      return { key, label: "方式", required: true, input: { type: "enum", options: BIKE.map((x) => ({ value: x, label: x })) } };
    case "hands":
      return { key, label: "用手的方式", required: true, input: { type: "enum", options: HANDS.map((x) => ({ value: x, label: x })) } };
    case "done":
      return { key, label: "30 秒做完了吗", required: true, input: { type: "yesno" } };
    case "stopReason":
      return { key, label: "停下的原因", required: true, input: { type: "enum", options: STOPS.map((x) => ({ value: x, label: x })) }, showIf: [{ key: `tests.${test}.done`, in: [false] }] };
    case "move":
      return { key, label: "动作", required: true, input: { type: "text", maxLength: 40 }, readonly: true };
    default:
      return { key, label: f, required: true, input: { type: "text", maxLength: 60 } };
  }
}

// 段末先记本人意向。是否允许由开段日的 goalGate 和整档核对决定。
function goalSection(options: readonly string[], first: boolean, note: string): FormSection {
  const title = first ? "进入稳定期时的目标" : "下一周期的目标";
  if (options.length === 1 && options[0] === "保持")
    return { id: "goal", title, notes: [note], fields: [] };
  return { id: "goal", title, notes: [
    note, "开段时按实际日期、评估和医生同意重新核对。选减脂、增肌前照稳定期《目标》原文问进食困扰，只记问过或只能保持。选“只能保持”时，保存为保持。",
  ], fields: [
    { key: "goal", label: title, required: !first, input: { type: "enum", options: options.map(value => ({ value, label: value })) } },
    { key: "eatingCheck", label: "进食困扰那一问", required: true, input: { type: "enum", options: [
      { value: "问过", label: "问过（答了没有）" }, { value: "只能保持", label: "只能保持（不记答案）" },
    ] }, showIf: [{ key: "goal", in: ["减脂", "增肌"] }] },
    { key: "goalConsent.date", label: "医生或营养师同意增肌的日期（仅在需要时填）", required: false, input: { type: "date" }, showIf: [{ key: "goal", in: ["增肌"] }] },
  ] };
}

/**
 * 某个档案、某种评估要问什么、测什么。product 不写时取现在这一段的成品（触发评估跨段、换场地写新成品）。
 * 出错（种类不对、周期末不在稳定期、模板没有评估规则、没有这份成品）时返回 { error }。
 */
export function assessmentForm(bundle: ProfileBundle, t: TemplateBundle, kind: string, opts: { product?: string; now?: Date; onboarding?: boolean; entryPrereqsOnly?: boolean; entryTestMethods?: boolean; handover?: boolean } = {}): AssessmentForm | { error: string } {
  const profile = bundle.profile as Obj;
  const ar = assessRules(t.rules);
  if (!ar) return { error: "模板还没有评估规则（rules.json 的 assess）：先把模板仓库更新到 v4 阶段 2 之后" };
  if (!(KIND_LIST as readonly string[]).includes(kind)) return { error: "种类写 入门 / 段末 / 周期末 / 触发 / 培训" };
  const seg = currentSegment(profile);
  if (seg && kind === "周期末" && seg.phase !== "稳定" && !(profile.segments as Obj[]).some((x) => x.phase === "稳定")) {
    return { error: "周期末评估只在稳定期第 12 周之后做；起始期每段第 4 周之后做的是段末评估" };
  }
  const product = opts.product ?? seg?.product ?? profile.product;
  const info = productInfo(t.manifest, product);
  if (!info) return { error: `模板里没有成品「${product}」` };

  const lines: string[] = [];
  const sections: FormSection[] = [];
  const summary: string[] = [];
  const ctx = buildAssessContext(bundle, t, { now: opts.now });
  const today = dateInZone(opts.now ?? new Date(), bundle.timeZone);
  const k = kind as AssessmentForm["kind"];
  const form: AssessmentForm = { kind: k, product, code: info.code, age: info.age, segment: null, switchProducts: [], sections, summary, lines };

  const nowSenior = ageAt(profile, today, ar.assess).age === "a65";
  const oldAdult = nowSenior && info.age !== "a65";
  if (oldAdult && kind !== "触发") {
    return { error: "满 65 岁当月起停用旧版。完成本周复盘后办理长者跨龄，不补测旧版项目。新测试须在医生同意后、有家人在场时做。" };
  }
  const change = pendingChangeReason(ctx);
  // 已完成成年交接及告知后，只补旧青少年段的复盘结论，不重测，不解除原限制。
  const handoverEnd = opts.handover && profile.age === "a13" && info.age === "a13" &&
    (kind === "段末" || kind === "周期末");
  if (change && kind !== "触发" && !handoverEnd) return { error: change };
  if (kind === "培训") return masteryForm(ctx, form, today);
  const head = `${kind}评估 · ${product}（未经专业审核，不是医学建议${info.age === "a65" ? "；65 岁以上的测试在医生同意以后、家人在场时做" : ""}）`;
  lines.push(head);
  const general: FormSection = { id: "general", title: "基本", notes: info.age === "a65" ? ["65 岁以上的测试在医生同意以后、家人在场时做"] : [], fields: [] };
  sections.push(general);

  if (kind === "触发") {
    lines.push(`原因（reasons）：${REASONS.join(" / ")}。回起始期限稳定期本人要求；摔倒、生病住院写那天 eventDate；医生建议从头来的加 doctorRestart: true`);
    lines.push("身体变化请先暂停训练，按成品核对，保存触发记录后本人完整重筛。旧课和旧的医生同意不能直接沿用。");
    if (change) general.notes.push(change);
    if (info.age === "a65") lines.push("已有摔倒或病后报告的，核对后把对应编号列在 dayEventIds。eventDate 写实际发生日，可以早于报告。旧评估补关联也要本人核对，不能按日期自动匹配。");
    lines.push(`跨段、换场地：product 写新成品，带上新成品入门的项目（加 --product <新成品名> 列出来）${opts.product ? "" : `；下面列的是「${product}」的`}`);
    const at = ageAt(profile, today, ar.assess);
    if (at.age && at.age !== info.age) lines.push(`现在推算是${at.stage}（${at.age}），「${product}」是 ${info.age}：跨段要换到 ${at.age} 的成品，用 --product 列它的项目`);
    general.fields.push(
      { key: "reasons", label: "这次评估的原因（可以多选）", required: true, input: { type: "multi", options: REASONS.map((x) => ({ value: x, label: x })) } },
      { key: "eventDates", label: "摔倒的日期（一周里摔了几次的每次都写）", required: true, input: { type: "dates" }, showIf: [{ key: "reasons", in: ["摔倒"] }],
        note: "最近那次同时记为 eventDate" },
      { key: "eventDate", label: "生病住院那天", required: true, input: { type: "date" }, showIf: [{ key: "reasons", in: ["生病住院"] }] },
      { key: "doctorRestart", label: "医生建议从头来吗", required: false, input: { type: "yesno" }, showIf: [{ key: "reasons", in: ["看完医生回来"] }] },
    );
    if (info.age !== "a65") general.fields.push(
      { key: "doctorCleared", label: "医生同意继续了吗", required: true, input: { type:"yesno" }, showIf:[{key:"reasons",in:["看完医生回来"]}] },
      { key: "doctorDate", label: "医生同意日期", required: true, input: { type:"date" }, showIf:[{key:"doctorCleared",in:[true]}] },
    );
    // 跨段、换场地：可以换成的起始期成品（同年龄段换场地；跨段换到推算出的年龄段）
    const targetAge = at.age && at.age !== info.age ? at.age : info.age;
    form.switchProducts = (t.manifest.products as (typeof t.manifest.products[number] & { phase?: string })[])
      .filter((p) => p.age === targetAge && p.phase === "起始" && p.name !== product)
      .map((p) => p.name);
    if (at.age && at.age !== info.age) general.notes.push(`现在推算是${at.stage}：跨段要换到 ${at.age} 的成品`);
  }
  if (kind === "段末" || kind === "周期末") {
    const segs = (profile.segments ?? []) as Obj[];
    if (kind === "段末" && seg) form.segment = seg.week === 4 || seg.n === 1 ? seg.n : seg.n - 1;
    if (kind === "周期末") {
      const stableNs = [...new Set(segs.filter((x) => x.phase === "稳定").map((x) => x.n))] as number[];
      const done = stableNs.filter((n) => segs.some((x) => x.n === n && x.week === (t.rules?.stable?.cycleWeeks ?? 12)));
      form.segment = done.length ? done[done.length - 1] : stableNs[stableNs.length - 1] ?? null;
    }
    const start = segs.filter(s => s.n === form.segment).at(-1)?.start;
    if (["a18","a40"].includes(info.age) && isCalendarDate(start)) {
      const first = firstHeightDate(ctx.assessments);
      const dates = new Set([start, first, profile.bodyStopDate, ...(Array.isArray(profile.bodyLog) ? profile.bodyLog.map(e => e?.date) : [])]);
      form.bodyDates = [];
      for (const from of [...dates].filter(d => isCalendarDate(d) && d >= start && d <= today).sort()) {
        const rule = endBodyRule(profile, from, first);
        if (form.bodyDates.at(-1)?.rule !== rule) form.bodyDates.push({ from, rule });
      }
    }
  }

  const timing = kind === "段末" || kind === "周期末" ? "段末" : "入门";
  const pres = ar.assess.prereqs.filter((x) => x.products.includes(info.code));
  if (pres.length) {
    const sec: FormSection = { id: "prereqs", title: "开工前提", notes: [], fields: [] };
    for (const pr of pres) {
      lines.push(`开工前提 ${pr.id}：${pr.ask}（是 / 否；${pr.note}）`);
      sec.fields.push({ key: `prereqs.${pr.id}`, label: pr.ask, required: kind === "入门" || kind === "触发", input: { type: "yesno" }, note: pr.note });
    }
    // 开工前提只在入门（或换到 40–64 岁版的触发）评估里记
    if (kind === "入门" || kind === "触发") sections.push(sec);
  }
  if (kind === "入门" && ["a18", "a40", "a13"].includes(info.age)) {
    lines.push("训练基础 base：最近 3 个月平均每周几天力量练习（0、1、2 及以上；18–64 岁徒手、居家是直接进稳定期的门槛之一，其余只记录）");
    general.fields.push({ key: "base", label: "最近 3 个月平均每周几天力量练习", required: true,
      input: { type: "enum", options: [{ value: 0, label: "0 天" }, { value: 1, label: "1 天" }, { value: 2, label: "2 天及以上" }] },
      note: "18–64 岁徒手、居家是直接进稳定期的门槛之一，其余只记录" });
  }


  const tests: FormSection = { id: "tests", title: "测试", notes: [], fields: [] };
  const body: FormSection = { id: "body", title: "身高、体重、腰围", notes: [], fields: [] };
  const cap = param(ar.assess, "高血压静蹲上限", info.code)?.number;
  const hyper = profile.conditions?.["高血压"] !== false;
  for (const x of ar.assess.tests.filter((x) => !change && !oldAdult && x.products.includes(info.code) && x.timing.includes(timing))) {
    if (opts.entryPrereqsOnly && timing === "入门" && ["a18", "a40"].includes(info.age) && x.id !== "body") continue;
    if (x.id === "body" && (profile.body !== "记" || nowSenior)) continue;
    lines.push(`测试 ${x.id}：记 ${x.fields.join("、")}；${x.judge}（${x.note}）`);
    if (x.id === "wallsit-test" && cap !== undefined && hyper) lines.push(`  这个人有高血压或没确认：静蹲最多 ${cap} 秒`);
    if (x.id === "body") {
      const hadHeight = ctx.assessments.some((a) => typeof a.raw?.body?.height === "number");
      if (timing === "入门" || !hadHeight) body.fields.push({ key: "body.height", label: "身高（厘米）", required: true, input: { type: "decimal", min: 100, max: 230, step: 0.5 } });
      body.fields.push(
        { key: "body.weight", label: "体重（公斤）", required: true, input: { type: "decimal", min: 25, max: 300, step: 0.1 } },
        { key: "body.waist", label: "腰围（厘米）", required: true, input: { type: "decimal", min: 40, max: 200, step: 0.5 } },
      );
      body.notes.push(timing === "段末" ? x.note.replace("身高只在入门记", hadHeight ?
        "已有身高，不用重复填写" : "之前没有记录身高，这次首次记录时填写") : x.note);
      continue;
    }
    if (x.id === "gym-weights") {
      // 只记录：取自档案的个人进度，不手填
      const prog = (profile.progress ?? {}) as Obj;
      for (const [move, v] of Object.entries(prog)) {
        if (typeof (v as Obj)?.weight !== "number") continue;
        // 问法用动作的中文名（个人进度的键是动作编号）
        const ex = t.manifest.exercises.find((e) => e.id === move);
        tests.fields.push({ key: `tests.gym-weights.${move}`, label: `${ex?.short || ex?.name || move}：现在的重量（公斤，取自个人进度）`, required: false, readonly: true, value: (v as Obj).weight, input: { type: "decimal", min: 0, max: 500, step: 0.5 } });
      }
      tests.notes.push(`${x.id}：${x.note}`);
      continue;
    }
    const ladder = x.id === "pushup-test" ? t.plans?.products[product]?.ladders?.pushup : undefined;
    const fields = x.fields.map((f) => testField(x.id, f, { ladder, cap: x.id === "wallsit-test" && hyper ? cap : undefined }));
    const method = kind === "入门" && opts.onboarding && opts.entryTestMethods && ["a18", "a40"].includes(info.age)
      ? entryMethod(t, product, x) : undefined;
    if (method) {
      sections.push({
        id: x.id, title: x.id === "pushup-test" ? "俯卧撑测试" : "靠墙静蹲测试",
        notes: [`复测：${x.judge}（${x.note}）`], fields, entryMethod: method,
      });
    } else {
      tests.fields.push(...fields);
      tests.notes.push(`${x.id}：${x.judge}（${x.note}）`);
    }
  }
  if (tests.fields.length || tests.notes.length) sections.push(tests);
  if (body.fields.length) sections.push(body);
  // 长者触发评估仍需核对跌倒自查的医生意见和家人陪护。
  if (info.age === "a65" && (tests.fields.length || change && kind === "触发")) {
    general.fields.push(
      { key: "companion", label: "测试时有家人在旁边", required: true, input: { type: "yesno" }, note: "65 岁以上的测试要家人在场时做" },
      { key: "doctorCleared", label: "医生同意做这些测试了吗", required: true, input: { type: "yesno" } },
      { key: "doctorDate", label: "医生同意的日期", required: true, input: { type: "date" }, showIf: [{ key: "doctorCleared", in: [true] }] },
    );
  }
  if (info.age === "a65" && kind === "段末") {
    lines.push("weightDrop：体重有没有明显下降（是 / 否，不记数字）");
    general.fields.push({ key: "weightDrop", label: "体重有没有明显下降（不记数字）", required: true, input: { type: "yesno" } });
  }
  if (info.age === "a65" && kind === "触发") {
    general.fields.push({ key: "fallAssessDone", label: "这一年做过跌倒风险评估没有（医院或社区卫生服务中心）", required: true, input: { type: "yesno" },
      showIf: [{ key: "reasons", in: ["满一年"] }] });
  }

  const fr = fallRiskRules(t.rules);
  if (fr && info.age === "a65" && kind !== "段末" && kind !== "周期末") {
    lines.push(`\n跌倒风险自查（fallRisk；照 WS/T 887—2026 第 5 章，不是正式评估；${kind === "触发" ? "跨段、满一年、摔倒、生病住院、身体变化、跌倒自查到期都要做" : "建档时要做"}）`);
    lines.push("第一部分 问卷（看医生之前可以做，原话照念）：");
    for (const q of fr.questions) lines.push(`  ${q.id}（${q.clause}，问${q.who}${q.part === "严重程度" ? "；一般性有\"是\"或说不清才问" : ""}）：${q.quotes.map((x) => x.text).join("")}`);
    lines.push(`  衰弱 5 条（${fr.frailMin} 条及以上算"是"）：${fr.frail.map((x) => `${x.id}「${x.quotes.map((q) => q.text).join("")}」`).join("；")}`);
    lines.push("  另问：needsSupport（在家走路也要扶墙或用助行器）、hardToStand（扶着椅子也很难自己站起来）、dizzy（经常头晕，或者站起来时眼前发黑）");
    const dz = (profile.screening?.answers ?? []).find((x: Obj) => /经常头晕/.test(x?.item ?? ""));
    if (dz) lines.push(`  （档案现在的安全筛查"经常头晕"是"${dz.answer}"，${profile.screening?.date ?? "没写日期"} 做的：问卷要和它对得上，不一样的先照实重做筛查；测步态那天有效的筛查是"是"的不在家测）`);
    lines.push("第二部分 步态（医生同意以后、家人在场时做；过去 12 个月跌倒过、高风险（含正式评估说高风险）、走路要扶、站起困难、经常头晕的不在家测）：");
    const before = "测之前照成品第〇章《跌倒风险自查》\"测之前\"那几条做：一人护在身边、一人计时，只有一个家人的先护后计时，护不过来就不测；地面防滑、清空、光线够，终点线外留减速的地方；穿包脚防滑的鞋，平时用手杖的照用；不把判定线念给老人听；头晕、腿软、身体晃立刻停下坐好";
    lines.push(`  ${before}`);
    const gaitText = (g: (typeof fr.gait)[number]) => g.id === "walk4m"
      ? `${g.distance} m，喊"开始"的同时按表、前脚脚跟超过终点线停表，用时超过 ${(g.distance ?? 4) / g.line} 秒阳性`
      : `背离开椅背时按表、背靠到椅背上时停表，超过 ${g.line} 秒阳性`;
    for (const g of fr.gait) lines.push(`  ${g.id}：${gaitText(g)}（按留余量的线 ${g.margin} 秒）；记 seconds（往大里取一位小数）、cane、siteOk${g.id === "tug" ? "、chairOk（有扶手和靠背、无轮子、约 46 cm）" : ""}、testedOn`);
    lines.push("  测不了写 { result: \"没测成\", reason }（中途停下的写 stopReason）；按规则不测写 { result: \"按规则不测\", reason }。");
    lines.push(`  看过结果的医生同意写 fallRiskSeen: true（同意的日期要在问卷之后 ${fr.askedValidDays} 天以内）；正式评估写 official { date, afterFall, level? }——自查前后 ${fr.officialRecentDays} 天以内的等级才并进结论`);

    // 结构化：问卷、衰弱、另问、步态、医生看过、正式评估
    const generalIds = new Set<string>(["fell", "unsteady", "fear"]);
    const unsure = new Set<string>(["unsteady", "fear"]);
    const anyGeneralYes: ShowIf[] = [...generalIds].map((id) => ({ key: `fallRisk.general.${id}`, in: [true, null] }));
    const ask: FormSection = { id: "fallRisk.ask", title: "跌倒风险自查 · 问卷（照 WS/T 887—2026，原话照念）", notes: [
      "这是在家做的自查，不是正式评估；结论只决定先不先问医生、要不要先做正式评估、多久再查",
      "只记每问的是 / 否，不记病名、用药、体重数字",
      ...(dz ? [`档案现在的安全筛查"经常头晕"是"${dz.answer}"：问卷要和它对得上，不一样的先照实重做筛查`] : []),
    ], fields: [{ key: "fallRisk.askedOn", label: "问卷做的日期", required: true, input: { type: "date" } }] };
    for (const q of fr.questions) {
      const text = q.quotes.map((x) => x.text).join("");
      if (generalIds.has(q.id)) {
        ask.fields.push({ key: `fallRisk.general.${q.id}`, label: `${text}（问${q.who}）`, required: true, input: unsure.has(q.id) ? { type: "yesnoUnsure" } : { type: "yesno" } });
      } else if ((SEVERITY as readonly string[]).includes(q.id)) {
        ask.fields.push({ key: `fallRisk.severity.${q.id}`, label: `${text}（问${q.who}）`, required: true, input: { type: "yesno" }, showIf: anyGeneralYes });
      }
    }
    for (const x of fr.frail) {
      if (!(FRAIL as readonly string[]).includes(x.id)) continue;
      ask.fields.push({ key: `fallRisk.frail.${x.id}`, label: x.quotes.map((q) => q.text).join(""), required: true, input: { type: "yesno" }, showIf: anyGeneralYes,
        note: `衰弱 5 条，${fr.frailMin} 条及以上算"是"` });
    }
    ask.fields.push(
      { key: "fallRisk.needsSupport", label: "在家走路也要扶墙或用助行器", required: true, input: { type: "yesno" } },
      { key: "fallRisk.hardToStand", label: "扶着椅子也很难自己站起来", required: true, input: { type: "yesno" } },
      { key: "fallRisk.dizzy", label: "经常头晕，或者站起来时眼前发黑", required: true, input: { type: "yesno" } },
    );
    sections.push(ask);
    const gait: FormSection = { id: "fallRisk.gait", title: "跌倒风险自查 · 步态（医生同意以后、家人在场时做）", notes: [
      "过去 12 个月跌倒过、高风险（含正式评估说高风险）、走路要扶、站起困难、经常头晕的不在家测",
      before,
      "不把判定线念给老人听",
    ], fields: [] };
    for (const g of fr.gait) {
      gait.fields.push({ key: `fallRisk.${g.id}`, label: g.id === "walk4m" ? `4 米走（${g.distance ?? 4} m）` : "起立行走（TUG）", required: true,
        input: { type: "gait", chair: g.id === "tug", untested: [...UNTESTED], skipped: [...SKIPPED], stops: [...STOPS] },
        note: g.id === "walk4m" ? "喊\"开始\"的同时按表、前脚脚跟超过终点线停表；秒数往大里取一位小数" : "背离开椅背时按表、背靠到椅背上时停表；椅子要有扶手和靠背、无轮子、约 46 cm；秒数往大里取一位小数" });
    }
    sections.push(gait);
    sections.push({ id: "fallRisk.doctor", title: "医生、正式评估", notes: [
      `看过结果的医生同意，日期要在问卷之后 ${fr.askedValidDays} 天以内`,
      `正式评估：自查前后 ${fr.officialRecentDays} 天以内的等级才并进结论`,
    ], fields: [
      { key: "fallRiskSeen", label: "医生看过这次自查的结果、同意了吗", required: false, input: { type: "yesno" } },
      { key: "official.date", label: "正式跌倒风险评估的日期（做过才填）", required: false, input: { type: "date" } },
      { key: "official.afterFall", label: "正式评估是在最近一次摔倒之后做的吗", required: false, input: { type: "yesno" }, showIf: [{ key: "official.date", in: ["*"] }] },
      { key: "official.level", label: "医生说的等级", required: false, input: { type: "enum", options: ["低", "中", "高"].map((x) => ({ value: x, label: x })) }, showIf: [{ key: "official.date", in: ["*"] }] },
    ] });
  }

  if (opts.onboarding && kind === "入门" && seg?.phase === "稳定" && ["a18", "a40"].includes(info.age) && profile.body === "记") {
    sections.push(goalSection(["保持", "减脂", "增肌"], true,
      "留空按保持。直接进入的首轮都按保持，第二轮起才执行目标。医生或营养师另给了减重方案时只选保持，建档后在家庭与档案登记。"));
  }

  if (kind === "周期末") {
    const segs = profile.segments as Obj[];
    const stableNs = [...new Set(segs.filter((x) => x.phase === "稳定").map((x) => x.n))] as number[];
    const done = stableNs.filter((n) => segs.some((x) => x.n === n && x.week === (t.rules?.stable?.cycleWeeks ?? 12)));
    const n = done.length ? done[done.length - 1] : stableNs[stableNs.length - 1];
    const end = done.length ? cycleEnd(ctx, n) : null;
    if (!end) summary.push(`周期末结论：现在是稳定期第 ${seg?.week} 周，第 ${t.rules?.stable?.cycleWeeks ?? 12} 周的周复盘做完才算`);
    else if ("error" in end) summary.push(`周期末结论：${end.error}`);
    else {
      summary.push(`第 ${n} 段（稳定期）：12 周训练 ${end.trainings} 次；达标周数 ${Object.entries(end.habitWeeks).map(([h, w]) => `${h} ${w}`).join("、")}`);
      const a65 = productInfo(t.manifest, (segs.find((x: Obj) => x.n === n) ?? {}).product)?.age === "a65";
      summary.push(`结论：${end.result}；下一段：${end.next.phase === "不开" ? "先不开：周期末以后看医生，做触发评估\"看完医生回来\"写明 doctorRestart（true 回起始期第 1 周；false 照后面几条再算一次）"
        : end.next.phase === "稳定" ? `下一周期${end.next.hold ? (a65 ? "（第一轮不加项）" : "（第一轮不升级）") : ""}` : `回起始期${end.next.type}段`}`);
      for (const q of end.quotes) summary.push(`  原文：${q}`);
      if (end.next.phase === "稳定") {
        const cg = cycleGoals(ctx, n);
        if (cg) {
          const only = profile.body !== "记" ? "现在不记录体重腰围，只能保持。" :
            dietByProOn(profile, today) ? "正在按专业方案执行饮食，只能保持。" :
            cg.goals.length === 1 && cg.goals[0] === "保持" ? cg.why : "";
          summary.push(only ? `下一周期目标：保持。${only}` :
            `下一周期能选的目标（还没算周期末量的体重腰围；写好记录再跑一次，结论的 goals 照重算的写）：${cg.goals.join("、")}——${cg.why}。选减脂、增肌的，照第八章开头原话问一次进食困扰（eatingCheck），记 goal`);
          if (!nowSenior && ["a18", "a40"].includes(info.age)) {
            sections.push(goalSection(only ? ["保持"] : cg.goals, false, only || cg.why));
          }
        }
      }
    }
  }
  if (kind === "段末" && seg) {
    const n = seg.week === 4 || seg.n === 1 ? seg.n : seg.n - 1;
    if (n !== seg.n) summary.push(`（第 ${seg.n} 段已经开了，这里算的是第 ${n} 段的段末）`);
    const end = segmentEnd(profile, n, ctx.reviewData, ar, info.code);
    if ("error" in end) summary.push(`段末结论：${end.error}`);
    else {
      const capW = param(ar.assess, seg.type === "减量" ? "减量段每周排的训练" : "每周排的训练", info.code)?.value;
      const first = (profile.segments as Obj[]).find(s => s.n === n);
      const hab = Object.entries(end.numbers.habits).map(([h, xs]) => {
        const counts = `${h} ${xs.map(x => x.days).join("/")}`;
        if (info.age !== "a06") return counts;
        const rule = ar.habits.find(x => x.habit === h && x.products.includes(info.code) && x.segments.includes(first?.type) && x.per === "segment");
        const base = first?.habitTargets?.[h]?.line ?? rule?.days;
        if (base === undefined) return counts;
        const line = end.result === "不评重来" ? "本轮不评" : `按病日折算后 ${lineFor(base, end.numbers.sickInWeeks)} 天`;
        return `${counts} 天（四周基准 ${base} 天，${line}）`;
      }).join("；");
      summary.push([capW ? `四周训练 ${end.numbers.trainings}（每周最多算 ${capW} 次）` : "", hab ? `打卡：${hab}` : "",
        end.numbers.sick ? `生病 ${end.numbers.sick} 天` : "", end.numbers.falls ? `摔倒、差点摔倒、头晕 ${end.numbers.falls} 次` : "",
        end.numbers.symptoms ? "这一段有过不适" : ""].filter(Boolean).join("；"));
      if (end.numbers.eligibleTrainings !== undefined) summary.push(`其中可用于进阶的训练 ${end.numbers.eligibleTrainings} 次，最低可行只算下限`);
      summary.push(`结论：${end.result}${end.downgraded ? "（未满足进阶条件，保持原阶段）" : ""}；下一段：${end.next}${end.extras.length ? `；附加：${end.extras.join("、")}` : ""}${Object.keys(end.habitTargets).length ? `；习惯目标 ${JSON.stringify(end.habitTargets)}` : ""}`);
      for (const q of end.quotes) summary.push(`  原文：${q}`);
      const entry = stableParam(t.rules, info.code, "进稳定期的结论")?.value?.split("、") ?? [];
      if (!nowSenior && ["a18", "a40"].includes(info.age) && end.upward && !end.downgraded && end.next === "标准" && entry.includes(end.result)) {
        const only = profile.body !== "记" ? "现在不记录体重腰围，只能保持。" :
          dietByProOn(profile, today) ? "正在按专业方案执行饮食，只能保持。" : "";
        const note = only || "不选就按保持。若需登记减重同意或已有自己的方案，请到家庭与档案。";
        sections.push(goalSection(only ? ["保持"] : ["保持", "减脂", "增肌"], true, note));
        summary.push(only ? `若进入稳定期，目标为保持。${only}` : `若进入稳定期，可以先记目标意向。每次开段仍需核对。${note}`);
      }
      if (end.next === "不开") {
        const after = segmentEnd(profile, n, ctx.reviewData, ar, info.code, { afterDoctor: true });
        if (!("error" in after)) summary.push(`医生同意、做了"看完医生回来"的触发评估以后：照后面几条走——${after.result}${after.downgraded ? "（往上的降级）" : ""}；下一段：${after.next}${Object.keys(after.habitTargets).length ? `；习惯目标 ${JSON.stringify(after.habitTargets)}` : ""}`);
      }
    }
  }
  lines.push(...summary);
  return form;
}

/** 这一项现在要不要问（showIf 任一条成立；"*" 表示那一项填了任何值）。 */
export function fieldVisible(field: FormField, values: Record<string, unknown>): boolean {
  if (!field.showIf?.length) return true;
  return field.showIf.some((c) => {
    const v = values[c.key];
    if (c.in.includes("*")) return v !== undefined && v !== "" && v !== null;
    return Array.isArray(v) ? v.some((x) => c.in.includes(x)) : c.in.includes(v as never);
  });
}

/** 表单里要填、现在却没填的项（只看现在要问的）。 */
export function missingFields(form: AssessmentForm, values: Record<string, unknown>): FormField[] {
  return form.sections.flatMap((s) => s.fields).filter((f) => f.required && !f.readonly && fieldVisible(f, values)
    && (values[f.key] === undefined || values[f.key] === "" || (Array.isArray(values[f.key]) && !(values[f.key] as unknown[]).length)
      || (f.input.type === "gait" && !gaitComplete(values[f.key], f.input.chair))));
}

/**
 * 步态一项填完了没有：测了的要有秒数、测的日期，用没用手杖、场地合不合格（起立行走另有椅子合不合格）都答了（不替人预答"否"）；
 * 没测成的要有原因（中途停下的还要停下的原因）；按规则不测的要有原因。
 */
export function gaitComplete(v: unknown, chair: boolean): boolean {
  if (typeof v !== "object" || v === null) return false;
  const g = v as Record<string, unknown>;
  if (g.result === "没测成") return typeof g.reason === "string" && (g.reason !== "中途停下" || typeof g.stopReason === "string");
  if (g.result === "按规则不测") return typeof g.reason === "string";
  return typeof g.seconds === "number" && g.seconds > 0 && typeof g.testedOn === "string" && g.testedOn !== ""
    && typeof g.cane === "boolean" && typeof g.siteOk === "boolean" && (!chair || typeof g.chairOk === "boolean");
}

/**
 * 把表单填的值（键是 FormField.key）组装成评估记录（yangxia.assessment/1，不含 conclusion：由服务端重算）。
 * 不问的项（showIf 不成立）不写；测试项 tests.<id>.<字段> 合成 tests 数组；健身房重量按个人进度一项一条；
 * 摔倒的多个日期写 eventDates，最近那次同时写 eventDate。
 */
export function buildAssessmentRecord(form: AssessmentForm, values: Record<string, unknown>, date: string, opts: { switched?: boolean } = {}): Record<string, unknown> {
  const rec: Record<string, any> = { schema: ASSESS_FORMAT, date, kind: form.kind };
  if (form.segment !== null && (form.kind === "段末" || form.kind === "周期末" || form.kind === "培训")) rec.segment = form.segment;
  if (form.kind === "培训" && form.start) rec.start = form.start;
  const tests = new Map<string, Record<string, unknown>>();
  const gym: Record<string, unknown>[] = [];
  const set = (path: string, v: unknown) => {
    const parts = path.split(".");
    let o = rec;
    for (const p of parts.slice(0, -1)) o = o[p] ??= {};
    o[parts[parts.length - 1]] = v;
  };
  for (const f of form.sections.flatMap((s) => s.fields)) {
    if (!fieldVisible(f, values)) continue;
    const v = f.readonly ? f.value : values[f.key];
    if (v === undefined || v === "") continue;
    if (f.key.startsWith("tests.gym-weights.")) { gym.push({ id: "gym-weights", move: f.key.slice("tests.gym-weights.".length), value: v }); continue; }
    if (f.key.startsWith("tests.")) {
      const [, id, field] = f.key.split(".");
      const tt = tests.get(id) ?? { id };
      tt[field] = v;
      tests.set(id, tt);
      continue;
    }
    if (f.key === "eventDates" && Array.isArray(v)) {
      // 空行不算一个日期
      const ds = [...new Set((v as unknown[]).filter((d): d is string => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d)))].sort();
      if (!ds.length) continue;
      if (ds.length > 1) rec.eventDates = ds;
      rec.eventDate = ds[ds.length - 1];
      continue;
    }
    set(f.key, v);
  }
  if (tests.size || gym.length) rec.tests = [...tests.values(), ...gym];
  // 掌握评估每项只记是（1）/ 否（0）
  if (form.kind === "培训" && Array.isArray(rec.tests)) rec.tests = rec.tests.map((t: Record<string, unknown>) => ({ id: t.id, value: t.value === true ? 1 : 0 }));
  // 跨段、换场地的触发评估：product 写新成品（表单是按新成品取的）
  if (opts.switched) rec.product = form.product;
  if (rec.eatingCheck === "只能保持") {
    rec.goal = "保持";
    delete rec.goalConsent;
  }
  return rec;
}

/**
 * 掌握评估（阶段 9，第五种）：培训期那一周（有培训期的段的第 1 周，含重复的）周末复盘时做；
 * 照模板 assess.mastery 列这一家族的四项自查（逐项是 / 否，不打分）；65 岁以上家人在场。结论由命令重算。
 */
function masteryForm(ctx: AssessContext, form: AssessmentForm, today: string): AssessmentForm | { error: string } {
  const ss = (ctx.profile.segments ?? []) as Obj[];
  const idx = ss.length - 1;
  const e = ss[idx];
  const tw = trainingWeekOf(ctx, idx);
  if (!e || !tw.training) return { error: "现在不是培训期的那一周：掌握评估只在有培训期的段第 1 周（含重复的）周末复盘时做" };
  if (form.product !== e.product) return { error: "掌握评估只能核对当前培训周的成品" };
  const end = addDays(e.start, 6);
  if (today < end) return { error: `培训期这一周到 ${end} 才练完：周末复盘时再做掌握评估` };
  const items = masteryItems(ctx.rules, form.code);
  const mr = masteryRules(ctx.rules);
  const bp = mr?.byProduct[form.code];
  form.segment = e.n;
  form.start = e.start;
  const d = week1Decision(ctx, idx);
  form.summary.push(`第 ${e.n} 段 · 培训期第 ${tw.attempt} 遍（${e.start} — ${end}）`);
  if (d) form.summary.push(`第 1 周最多再练 ${d.maxRepeats} 遍；没做评估按没掌握算`);
  const notes: string[] = ["逐项照实答是 / 否，不打分；不确定的答否（多练一遍比少练安全）"];
  if (bp?.feel && mr?.feel?.blocks) notes.push(`这一周练习记录里有动作最后一次记的是"${bp.feel}"的，"要领"那一项按否算`);
  const fields: FormField[] = items.map((x) => ({ key: `tests.${x.id}.value`, label: x.text, required: true, input: { type: "yesno" } }));
  form.sections.length = 0;
  if (bp?.companion) {
    form.sections.push({ id: "general", title: "基本", notes: ["65 岁以上的掌握评估要家人在场"], fields: [
      { key: "companion", label: "评估时有家人在旁边", required: true, input: { type: "yesno" } },
    ] });
  }
  form.sections.push({ id: "mastery", title: "掌握评估：四项自查", notes, fields });
  // 与排课共用条件、器材、轮换和难度选择。原文允许逐项阅读同一份讲解，手动卡也按顺序列出。
  const plan = ctx.plans?.products[form.product];
  const lock = masteryLocked(ctx, form.code, e.start);
  const cards: MasteryView["cards"] = [];
  if (plan && ctx.plans && ctx.rules) {
    for (const day of planDays(plan, e.type ?? "标准", 1)) {
      const { course } = exportCourse({
        plans: ctx.plans, rules: ctx.rules, manifest: ctx.manifest, profile: ctx.profile,
        week: 1, day, ...dayContext(ctx, 1, day),
      });
      if (!course) continue;
      const items = course.blocks.flatMap(b => b.items.map(({ exercise, name, cues }) => ({ exercise, name, cues })));
      if (course.coaching?.manualStand) items.unshift(course.coaching.manualStand);
      const manual = course.coaching?.manualAlternate;
      if (manual) items.splice(manual.at, 0, manual);
      for (const { exercise, name, cues } of items) {
        if (!cues || cards.some(card => card.exercise === exercise)) continue;
        cards.push({ exercise, name, points: cues.points, errors: cues.errors, force: cues.force });
      }
    }
  }
  const cardName = (id: string) => cards.find(c => c.exercise === id)?.name ?? plan?.cues?.[id]?.name ?? id;
  form.mastery = {
    attempt: tw.attempt,
    symptoms: d?.symptoms ?? false,
    maxRepeats: d?.maxRepeats ?? 0,
    start: e.start,
    end,
    companion: !!bp?.companion,
    items: items.map((x) => ({ id: x.id, key: `tests.${x.id}.value`, text: x.text })),
    locked: lock && items.some((x) => x.id === lock.item)
      ? { id: lock.item, key: `tests.${lock.item}.value`, reason: `练习记录里${lock.moves.map((m) => `「${cardName(m)}」`).join("")}最后一次的感受是"${lock.feel}"：这一项按否算` }
      : null,
    cards,
  };
  form.lines.push(`培训评估 · ${form.product}（未经专业审核，不是医学建议）`);
  form.lines.push(...form.summary);
  form.lines.push(`记录写 kind: "培训"、segment: ${e.n}、start: "${e.start}"、tests: [{ id, value: 1 是 / 0 否 }]${bp?.companion ? "、companion: true（家人在场）" : ""}`);
  for (const x of items) form.lines.push(`  ${x.id}：${x.text}`);
  return form;
}
