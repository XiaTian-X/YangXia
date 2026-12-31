// 周复盘要填什么（weekly-review skill 的网页版）：训练次数、不适从这一周的练习记录带入，
// 习惯项、按年龄段要记的数、稳态自查、减脂的每周项、每个动作的表现都从规则层和训练单推出来；
// 下一周怎么走（推到下一周 / 这一周重来 / 段末、周期末评估）也由这里算，网页只选。
import { weekDaySummary } from "./day-profile.ts";
import { hasSymptoms } from "./day.ts";
import type { FormField, FormSection } from "./assess-form.ts";
import { type AssessContext, ageAt, assessRules, cardioMode, cardioText, param, productInfo } from "./assess.ts";
import { addDays } from "./date.ts";
import { buildAssessContext, type ProfileBundle, type TemplateBundle } from "./engine.ts";
import { bodyStateOn, effectiveGoal, GOAL_REVERT, goalCardioHint, goalIssues, goalRules, severeObese, weekGoal } from "./goals.ts";
import { productCode, type Manifest } from "./manifest.ts";
import { sessionLessonTitle, hasTraining, maxWeek, ordinaryChoice, planType, roundWeek, type PlansData, type RulesData, trainingCount } from "./plan.ts";
import { directResume, localDate, pauseGapBlocksAdvance, pauseGapEvidence, REVIEW_FORMAT, weekGapEvidence } from "./progress.ts";
import { pausedWithoutTraining, trainingRules, trainingWeekOf, WEEK1_SYMPTOM_REASON, week1Decision, week1Passes } from "./training.ts";

type Obj = Record<string, any>;

export type NextChoice = "advance" | "repeat" | "end";

export interface ReviewSessionSummary {
  date: string;
  course: string;
  half: boolean;
  symptoms: string[];
  feeling: string;
  edited: boolean;
  variant: boolean;
  items: { exercise: string; name: string; setsDone: number; setsPlanned: number; feel?: string; spare?: number; reverted?: boolean }[];
}

export interface ReviewForm {
  seniorSwitch?: true;
  segment: number;
  week: number;
  start: string;
  /** 下一周（推到下一周或重来这一周）从哪天开始。 */
  nextStart: string;
  /** 这一段每周排几练（规则层"每周排的训练"；没有的为 null）。 */
  perWeek: number | null;
  /** 这一周的有氧和减脂的有氧台阶（和课程提示同一句；没有的为空）。 */
  cardio: string[];
  /**
   * 阶段 9 培训期：这一周是培训期（第几遍、掌握评估做了没有、下一周照放行表怎么走），
   * 或者是用完次数以后保留培训期提示的周（`afterMax`，写建议找谁）；不是的为 null。
   */
  training:
    | {
        attempt: number;
        maxRepeats: number;
        mastery: string;
        next: string;
        reason: string;
        refer?: string;
        /** 这一段练过的每一遍第 1 周（含这一周）：侧栏列"第几遍"。 */
        passes: { attempt: number; start: string; end: string; mastery: string }[];
      }
    | { afterMax: true; attempt: number; refer?: string }
    | null;
  /** 这一周最后一天。 */
  end: string;
  phase: string;
  type: string;
  product: string;
  age: string;
  /** 这一周（档案时区）手机回传的练习记录。 */
  sessions: ReviewSessionSummary[];
  /** 训练次数不能少于记录数。 */
  minTrainings: number;
  /** 记录里有疼痛、头晕、胸闷：复盘的"有不适"锁定为是。 */
  symptomsLocked: boolean;
  pauseGap?: ReturnType<typeof pauseGapEvidence>;
  /** 历史原周内已暂停，已存零练复盘且无正式练习，按规则应保留培训尝试。 */
  retainedAttempt?: boolean;
  half: boolean;
  sections: FormSection[];
  /** 下一周怎么走（allowed 为 false 的给出原因；有不适不能推到下一周）。 */
  next: { value: NextChoice; label: string; allowed: boolean; reason?: string }[];
}

const SYMPTOM_NAMES: Record<string, string> = { pain: "疼痛", dizzy: "头晕", chest: "胸闷" };

function exerciseName(m: Manifest, id: string): string {
  const ex = m.exercises.find((e) => e.id === id);
  return ex ? ex.short || ex.name : id;
}

/**
 * 现在这一周（档案 segments 的最后一项）的周复盘表单。
 * symptoms 是使用者在表单里勾的（没勾时只看记录）：它决定"推到下一周"能不能选。
 */
export function reviewForm(bundle: ProfileBundle, t: TemplateBundle, opts: { symptoms?: boolean; now?: Date } = {}): ReviewForm | { error: string } {
  const p = bundle.profile as Obj;
  const ss = (p.segments ?? []) as Obj[];
  if (!ss.length) return { error: "档案还没有 segments：先做入门评估、开第一段" };
  if (!t.plans || !t.rules) return { error: "模板缺训练单或规则层" };
  const plans = t.plans as PlansData;
  const rules = t.rules as RulesData;
  const idx = ss.length - 1;
  const e = ss[idx];
  const product = e.product ?? p.product;
  const info = t.manifest.products.find((x) => x.name === product);
  const plan = plans.products[product];
  // 6–12 岁家长版没有训练单（户外与游戏）：没有"每个动作的表现"
  if (!info) return { error: `模板里没有成品「${product}」` };
  const code = productCode(info);
  const phase = e.phase ?? "起始";
  const type = planType(e);
  const end = addDays(e.start, 6);
  const now = opts.now ?? new Date();
  const tctx = buildAssessContext(bundle, t, { now });
  const tz = tctx.timeZone;
  const today = localDate(now, tz);

  // 这一周的练习记录
  const sessions: ReviewSessionSummary[] = bundle.sessions
    .filter(s => typeof s.raw?.startedAt === "string")
    .map(({raw: r, displayTitle}) => ({ r, displayTitle, date: localDate(new Date(r.startedAt), tz) }))
    .filter(({ date }) => date >= e.start && date <= end)
    .sort((a, b) => (a.r.startedAt < b.r.startedAt ? -1 : 1))
    .map(({ r, date, displayTitle }) => ({
      date,
      course: displayTitle ?? sessionLessonTitle(r),
      half: r.course?.source?.half === true,
      symptoms: Object.entries(r.symptoms ?? {}).filter(([, v]) => v === true).map(([k]) => SYMPTOM_NAMES[k] ?? k),
      feeling: String(r.feeling ?? ""),
      edited: r.edited === true,
      variant: !!r.course?.source?.variant,
      items: ((r.items ?? []) as Obj[]).map((it) => ({
        exercise: it.exercise, name: exerciseName(t.manifest, it.exercise), setsDone: it.setsDone, setsPlanned: it.setsPlanned,
        ...(it.feel ? { feel: it.feel } : {}), ...(Number.isInteger(it.spare) ? { spare: it.spare } : {}), ...(it.reverted ? { reverted: true } : {}),
      })),
    }));
  // 训练次数的下限：同一天同一节课的几部分只算一次（模板 split.count: sameDayOnce）
  const dated = bundle.sessions
    .map((s) => s.raw as Obj)
    .filter((r) => typeof r?.startedAt === "string")
    .map((r) => ({ raw: r, date: localDate(new Date(r.startedAt), tz) }))
    .filter(({ date }) => date >= e.start && date <= end);
  const counted = trainingCount(dated);
  const daySummary = weekDaySummary(bundle, e.start);
  const symptomsLocked = hasSymptoms(daySummary.symptoms) || sessions.some((s) => s.symptoms.length > 0);
  const half = dated.some(({ raw }) => raw.course?.source?.half === true && hasTraining(raw));
  const direct = !bundle.calendar?.paused && directResume(tctx.profile.segments[idx], today, bundle);
  const pauseGap = bundle.calendar?.paused || direct ? weekGapEvidence(tctx, idx) : undefined;
  const symptoms = symptomsLocked || opts.symptoms === true;
  const sections: FormSection[] = [];

  // 这一周
  const week: FormField[] = [
    { key: "trainings", label: "这一周练了几次", required: true, input: { type: "int", min: counted, max: 14 }, value: counted,
      note: counted < sessions.length
        ? `手机回传的练习记录有 ${sessions.length} 条（全跳过的不计，拆成几部分的课同一天算一次，合 ${counted} 次）：不能少于它（没带手机练的照实加上）`
        : `手机回传的练习记录有 ${sessions.length} 条：不能少于它（没带手机练的照实加上）` },
    symptomsLocked
      ? { key: "symptoms", label: "这一周有没有疼痛、头晕、胸闷", required: true, input: { type: "yesno" }, readonly: true, value: true,
        note: "练习记录里写了：不能取消。下周不加量，按成品\"疼了怎么办\"处理；胸痛胸闷、头晕站不稳要建议就医" }
      : { key: "symptoms", label: "这一周有没有疼痛、头晕、胸闷", required: true, input: { type: "yesno" },
        note: "有的话下周不加量，按成品\"疼了怎么办\"处理；胸痛胸闷、头晕站不稳要建议就医" },
  ];
  if (info.age === "a18" || info.age === "a40") week.push({ key: "minimumTrainings", label: "其中最低可行几次（只计训练下限）", required: false, input: { type: "int", min: daySummary.minimumTrainings, max: 14 }, value: daySummary.minimumTrainings });
  sections.push({ id: "week", title: `第 ${e.n} 段第 ${e.week} 周（${e.start}–${end}）`, notes: half ? ["这一周练过半量课"] : [], fields: week });

  // 习惯：段末要考核的那几项（rules.habits 按成品、段型、周筛），不是每天打卡的全部
  // 起始期按段型和周次（段末照它算）；稳定期按"标准"段每周考核的那几项、轮内第几周（周期末照它算）
  const habitRules = assessRules(rules)?.habits ?? [];
  const habits = phase === "稳定"
    ? habitRules.filter((h) => h.products.includes(code) && h.segments.includes("标准") && h.per === "week" && h.weeks.includes(roundWeek(e.week)))
    : habitRules.filter((h) => h.products.includes(code) && h.segments.includes(type) && h.weeks.includes(e.week));
  if (habits.length) {
    // 调整值仅在这一段的第一项。重练与补填时仍按原段逐项读取，与计划单、段末结论一致。
    const targets = ss.find(s => s.n === e.n)?.habitTargets ?? {};
    const notes = [`这里只列${phase === "稳定" ? "周期末" : "段末"}要考核的几项。照打卡记录填，记不清的按没做到填。`];
    if (habits.some(h => h.per === "segment")) {
      notes.push("每周天数只作提醒，按四周累计判定。生病的日子不计入，段末按成品规则折算或不评。");
    }
    sections.push({ id: "habits", title: "习惯（这一周达标几天）", notes,
      fields: habits.map((h) => {
        const target = targets[h.habit];
        const minutes = target?.minutes ? `每次 ${target.minutes} 分钟，` : "";
        const line = target?.line ?? h.days;
        const criterion = h.per === "week"
          ? `${minutes}${target?.days ?? h.days} 天以上算达标`
          : `每周提醒 ${line / h.weeks.length} 天，四周基准 ${line} 天`;
        return { key: `habits.${h.habit}`, label: `${h.habit}：这一周达标几天（${criterion}）`,
          required: true, input: { type: "int", min: 0, max: 7 } };
      }) });
  }

  // 按年龄段
  if (info.age === "a65") {
    sections.push({ id: "a65", title: "这一周的摔倒、头晕", notes: ["有摔倒、差点摔倒、头晕的，这一轮后面不加量；摔倒的另做触发评估"], fields: [
      { key: "falls", label: "摔倒了几次", required: true, input: { type: "int", min: daySummary.falls, max: 20 }, ...(daySummary.falls ? { value: daySummary.falls } : {}) },
      { key: "nearFalls", label: "差点摔倒几次", required: true, input: { type: "int", min: daySummary.nearFalls, max: 20 }, ...(daySummary.nearFalls ? { value: daySummary.nearFalls } : {}) },
      { key: "dizzy", label: "头晕几次", required: true, input: { type: "int", min: daySummary.dizzy, max: 20 }, ...(daySummary.dizzy ? { value: daySummary.dizzy } : {}) },
      { key: "sickOrMeds", label: "这一周有生病或换药吗", required: false, input: { type: "yesno" },
        note: "只记有没有，不写病名和药名。有变化先暂停训练，只保存复盘，按成品问医生并核对触发评估和重筛。" },
      { key: "weightDrop", label: "体重有没有明显下降（不记数字）", required: false, input: { type: "yesno" } },
    ] });
  }
  if (info.age === "a06") {
    sections.push({ id: "a06", title: "这一周的身体情况", notes: [], fields: [
      { key: "sickDays", label: "孩子这一周生病几天", required: true, input: { type: "int", min: 0, max: 7 } },
    ] });
  }

  // 稳态自查：有间歇的成品，每一轮第 2 周问一次
  const interval = (rules.cardio ?? []).filter((c: Obj) => c.products.includes(code) && c.when === "selfCheckPassed");
  if (interval.length && roundWeek(e.week) === 2) {
    const q = interval.flatMap((c: Obj) => (c.quotes ?? []).map((x: Obj) => x.text));
    sections.push({ id: "cardio", title: "有氧：稳态自查", notes: q, fields: [
      { key: "steadyCheck", label: "这一周的稳态有氧做完能说完整句子、第二天不觉得累吗", required: true, input: { type: "yesno" },
        note: "答否时继续稳态，不会单凭这一项阻止进入下一周。答是后还要核对其他条件。有高血压（或没确认）、BMI 37.5 以上又没问过医生的一直做稳态。" },
    ] });
  }

  // 减脂的人：每周的有氧分钟、练完有没有没力气、体重（这一周"记"时，每周最多一次）
  const ar = assessRules(rules);
  const nowSenior = ar && ageAt(p, today, ar.assess).age === "a65";
  const gr = goalRules(rules);
  if (effectiveGoal(p, idx, gr, code) === "减脂") {
    const fields: FormField[] = [
      { key: "cardioMinutes", label: "这一周中等强度有氧大约做了几分钟", required: true, input: { type: "int", min: 0, max: 2000 } },
      { key: "tired", label: "练完有没有没力气", required: true, input: { type: "yesno" }, note: "有的话下一周退回上一个台阶" },
    ];
    if (!nowSenior && bodyStateOn(p, today) === "记" && bodyStateOn(p, e.start) === "记") fields.push({ key: "weight", label: "这一周称的体重（公斤，一周最多一次，可以不称）", required: false, input: { type: "decimal", min: 25, max: 300, step: 0.1 } });
    sections.push({ id: "goal", title: "减脂", notes: ["出现节食、焦虑就停记体重"], fields });
  }

  // 每个动作的表现：升级、加次数照它核对（成品的"达标"）
  const moves = new Set<string>();
  for (const r of plan?.rows ?? []) {
    if (!r.segments.includes(type) || !r.weeks.includes(e.week)) continue;
    if (!(r.reps_from === "progress" || r.levels)) continue;
    if (r.trim.kind === "skip") continue;
    const pick = ordinaryChoice(plan, r, p, rules);
    if (pick && t.manifest.exercises.some(x => x.id === pick)) moves.add(pick);
  }
  if (moves.size) {
    const fields: FormField[] = [];
    for (const m of moves) {
      const name = exerciseName(t.manifest, m);
      const seen = sessions.filter(s => !s.edited && !s.variant && !s.half).flatMap((s) => s.items.filter((it) => it.exercise === m).map((it) =>
        `${s.date}：${it.setsDone}/${it.setsPlanned} 组${it.feel ? `，感受"${it.feel}"` : ""}${it.spare !== undefined ? `，还能做 ${it.spare} 下` : ""}${it.reverted ? "，当场退回" : ""}`));
      const note = seen.length ? `记录里：${seen.join("；")}` : "这一周的普通课记录里没有这个动作";
      fields.push(
        { key: `moves.${m}.allAtTop`, label: `${name}：每组都做到区间上限了吗`, required: false, input: { type: "yesno" }, note },
        { key: `moves.${m}.spare`, label: `${name}：最后一组还剩几次余力`, required: false, input: { type: "int", min: 0, max: 30 } },
        { key: `moves.${m}.allDone`, label: `${name}：每组都做满现在的次数了吗`, required: false, input: { type: "yesno" } },
      );
      if (info.age === "a65") fields.push({ key: `moves.${m}.easyTwice`, label: `${name}：连着两次训练都轻松吗`, required: false, input: { type: "yesno" } });
    }
    sections.push({ id: "moves", title: "每个动作的表现（升级、加次数照它核对）", notes: ["只按普通课填写。调整过的课、当天替代版本和半量课不能作加量依据。不确定的可以不填，不填的动作下周不加量"], fields });
  }

  // 阶段 9 培训期：第 1 周照放行表（掌握了才进第 2 周，没掌握最多再练 maxRepeats 遍，用完次数照 afterMax）
  const tw = trainingWeekOf(tctx, idx);
  const d0 = tw.training ? week1Decision(tctx, idx) : null;
  // 放行表照存下的复盘算；这一周的复盘还没存，表单上答的不适（本人答有、练习记录锁定的、65 岁以上的摔倒头晕由网页带上）
  // 也照"有不适一律重来"——不然第 3 遍没掌握又有不适时，推不了第 2 周、又因为用完次数不能重来，复盘存不了
  let d = d0;
  if (d && symptoms && d.next !== "repeat") {
    d = { ...d, symptoms: true, next: "repeat", reason: WEEK1_SYMPTOM_REASON, refer: undefined };
  } else if (d && !d.symptoms && pauseGap && pausedWithoutTraining(tctx, tctx.profile.segments[idx])) {
    // 间隔练习不能消耗原周暂停所保留的培训尝试。
    d = { ...d, next: "repeat", reason: "原周暂停且没有正式训练，恢复后保留本次培训尝试", refer: undefined };
  } else if (d && d.next !== "repeat" && pauseGap && pauseGapBlocksAdvance(pauseGap, d)) {
    // 掌握与放行分开。只调整本次可选去向，不将间隔不适记成原周回答。
    d = { ...d, next: "repeat", reason: "原周结束后另有练习或不适，先核对限制，再重练第 1 周", refer: undefined };
  }
  const tbp = trainingRules(rules)?.byProduct[code];
  const training: ReviewForm["training"] = d
    ? { attempt: d.attempt, maxRepeats: d.maxRepeats, mastery: d.mastery, next: d.next, reason: d.reason, ...(d.refer ? { refer: d.refer } : {}), passes: week1Passes(tctx, idx) }
    : tw.afterMax ? { afterMax: true, attempt: tw.attempt, ...(tbp?.refer ? { refer: tbp.refer } : {}) } : null;

  // 下一周怎么走
  const max = maxWeek(phase, rules);
  const next: ReviewForm["next"] = [];
  if (e.week < max) {
    next.push(symptoms
      ? { value: "advance", label: `推到第 ${e.week + 1} 周`, allowed: false, reason: "这一周有不适：不能往上走，先重来这一周" }
      : d && d.next === "repeat"
        ? { value: "advance", label: `推到第 ${e.week + 1} 周`, allowed: false, reason: d.reason }
        : { value: "advance", label: `推到第 ${e.week + 1} 周`, allowed: true });
    next.push(d && d.next === "afterMax"
      ? { value: "repeat", label: `第 ${e.week} 周重来一次`, allowed: false, reason: `第 1 周最多练 ${1 + d.maxRepeats} 遍：照规则进第 2 周，保留培训期提示` }
      : { value: "repeat", label: `第 ${e.week} 周重来一次`, allowed: true });
  } else {
    next.push({ value: "end", label: phase === "稳定" ? "复盘后做周期末评估" : "复盘后做段末评估", allowed: true });
  }
  if (pauseGap?.restricted || pauseGap?.trained) {
    for (const choice of next) {
      if (choice.value === "advance" && pauseGapBlocksAdvance(pauseGap, d)) {
        choice.allowed = false;
        choice.reason = direct ? "原周结束后另有记录，保留原周复盘，不直接推周" : "暂停跨周后另有记录，保留原周复盘，不直接推周";
      } else if (choice.value === "advance" && choice.allowed) {
        choice.label = "核对间隔练习后进第 2 周，保留培训提示";
      }
      if (choice.value === "repeat" && pauseGap.restricted) {
        choice.allowed = true;
        delete choice.reason;
      }
    }
  }
  // 这一周的计划：每周几练、有氧（照课程提示的算法）
  const perWeek = ar ? param(ar.assess, type === "减量" ? "减量段每周排的训练" : "每周排的训练", code)?.number ?? null : null;
  const cardio: string[] = [];
  const seniorSwitch = nowSenior && info.age !== "a65";
  const pi = productInfo(t.manifest, product);
  if (pi && !seniorSwitch) {
    const cm = cardioMode(rules, p, pi, e.n, e.week, bundle.reviewData, { severe: severeObese(tctx, e.start, pi.code) });
    if (cm) cardio.push(cardioText(cm));
    const gh = goalCardioHint(tctx, idx);
    if (gh) cardio.push(gh);
  }
  return {
    segment: e.n, week: e.week, start: e.start, nextStart: direct && e.week < max ? today : addDays(e.start, 7), perWeek, cardio, training,
    end, phase, type, product, age: info.age, sessions, pauseGap, minTrainings: counted, symptomsLocked, half, sections, next,
    ...(seniorSwitch ? { seniorSwitch: true as const, next: [], training: null } : {}),
  };
}

/**
 * 下一周的目标照规则该退回保持吗（减脂停记、掉太快、BMI 太低、医生同意失效，增肌到线……）：
 * ctx 里的档案已经带上下一周那一项、复盘数据带上这一周的；该退的返回原因（规则原话），不用退的返回 null。
 */
export function nextWeekGoalRevert(ctx: AssessContext): string | null {
  const ss = (ctx.profile.segments ?? []) as Obj[];
  if (!ss.length || weekGoal(ss[ss.length - 1]) === "保持") return null;
  const path = `档案.json segments[${ss.length - 1}].goal`;
  const hit = goalIssues(ctx).find((i) => i.code === GOAL_REVERT && i.path === path);
  return hit ? hit.message : null;
}

/**
 * 这一周的复盘数据挡不挡往上推（成品"不适优先"：这一周有疼痛、头晕、胸闷、摔倒、差点摔倒的，下周不往上走）。
 * 挡的返回原因，网页和服务端用同一句。
 */
export function advanceBlockedBy(rec: Record<string, unknown>): string | null {
  if (rec.symptoms === true) return "这一周有疼痛、头晕或胸闷：不能推到下一周，先重来这一周，按成品\"疼了怎么办\"处理";
  const n = (k: string) => (typeof rec[k] === "number" ? (rec[k] as number) : 0);
  if (n("falls") > 0 || n("nearFalls") > 0 || n("dizzy") > 0) return "这一周有摔倒、差点摔倒或头晕：不能推到下一周，告诉医生；摔倒的要做一次触发评估";
  return null;
}

/** 下一周的 segments 项：habitTargets、restart、training 只写在一段的第一项，不抄过去。 */
export function nextWeekEntry(profile: Obj, choice: NextChoice, resumedOn?: string): Obj | null {
  const ss = (profile.segments ?? []) as Obj[];
  const e = ss[ss.length - 1];
  if (!e || choice === "end") return null;
  const { habitTargets: _h, restart: _r, training: _t, priorGoal: _g, ...base } = e;
  return { ...base, week: choice === "advance" ? e.week + 1 : e.week, start: resumedOn ?? addDays(e.start, 7) };
}

/**
 * 每个动作的表现只填了一部分的：还要填的那几项。复盘数据的格式要每组都做到上限（allAtTop）、最后一组余力（spare）都有，
 * 缺了这个动作整项不记、加量也就没有依据——所以填了这个动作的任何一项，这两项就要补上。
 */
export function partialMoveFields(form: ReviewForm, values: Record<string, unknown>): FormField[] {
  const fields = form.sections.flatMap((s) => s.fields).filter((f) => f.key.startsWith("moves."));
  const filled = (k: string) => values[k] !== undefined && values[k] !== "";
  const out: FormField[] = [];
  for (const move of new Set(fields.map((f) => f.key.split(".")[1]))) {
    const own = fields.filter((f) => f.key.split(".")[1] === move);
    if (!own.some((f) => filled(f.key))) continue;
    for (const f of own) if ((f.key.endsWith(".allAtTop") || f.key.endsWith(".spare")) && !filled(f.key)) out.push(f);
  }
  return out;
}

/** 已保存的值按表单键回填。补传增加的最低次数只作下限，不替本人改写旧值。 */
export function reviewValues(form: ReviewForm, saved?: Record<string, any>): Record<string, unknown> {
  const out: Obj = {};
  for (const f of form.sections.flatMap(s => s.fields)) {
    const [group, id, key] = f.key.split(".");
    const v = group === "habits" ? saved?.habits?.[id] : group === "moves" ?
      saved?.moves?.find((m: Obj) => m.move === id)?.[key] : saved?.[group];
    if (f.readonly || v !== undefined || f.value !== undefined) out[f.key] = f.readonly ? f.value : v ?? f.value;
  }
  return out;
}

/** 照表单填的值组装复盘数据（yangxia.review/1）。动作只写 allAtTop、spare 都填了的。 */
export function buildReviewRecord(form: ReviewForm, values: Record<string, unknown>, saved?: Obj): Record<string, unknown> {
  const rec: Obj = { schema: REVIEW_FORMAT, start: form.start, week: form.week };
  const habits: Obj = {};
  const moves = new Map<string, Obj>();
  for (const f of form.sections.flatMap((s) => s.fields)) {
    const v = f.readonly ? f.value : values[f.key];
    if (v === undefined || v === "") continue;
    if (f.key.startsWith("habits.")) habits[f.key.slice(7)] = v;
    else if (f.key.startsWith("moves.")) {
      const [, move, field] = f.key.split(".");
      const m = moves.get(move) ?? { move };
      m[field] = v;
      moves.set(move, m);
    } else rec[f.key] = v;
  }
  if (form.symptomsLocked) rec.symptoms = true;
  if (rec.minimumTrainings === 0) delete rec.minimumTrainings;
  if (Object.keys(habits).length) rec.habits = habits;
  rec.moves = [...moves.values()].filter((m) => typeof m.allAtTop === "boolean" && Number.isInteger(m.spare));
  // 旧记录中表单没有的项目（含备注和当时的动作）不得因本次表单变化丢失。
  const offered = new Set(form.sections.flatMap(s => s.fields.map(f => f.key)));
  for (const [k, value] of Object.entries(saved ?? {})) {
    if (k !== "habits" && k !== "moves" && !offered.has(k) && rec[k] === undefined) rec[k] = value;
  }
  for (const [k, value] of Object.entries(saved?.habits ?? {}))
    if (!offered.has(`habits.${k}`)) (rec.habits ??= {})[k] = value;
  for (const m of saved?.moves ?? []) {
    const cur = rec.moves.find((x: Obj) => x.move === m.move);
    if (!offered.has(`moves.${m.move}.allAtTop`)) rec.moves.push(m);
    else if (cur) for (const [key, value] of Object.entries(m))
      if (!offered.has(`moves.${m.move}.${key}`)) cur[key] = value;
  }
  if (form.half) rec.half = true;
  // 头晕也是不适
  if (Number.isInteger(rec.dizzy) && rec.dizzy > 0) rec.symptoms = true;
  return rec;
}
