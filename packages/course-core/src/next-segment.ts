// v4 阶段 9-0a：开下一段。段末、周期末评估之后，照结论算"下一段能怎么开"，选了再写进档案 segments。
// 服务端、网页、助手、命令行都用这一份（docs/v4 阶段 9-0 子方案（开下一段）.md r2）。规则全在已有的核对里：
// 这里只按结论拼出候选的一项，拼进档案跑整档核对，0 错误的才能选；不新写规则、不悄悄去掉被拒的候选。
import {
  type AssessContext,
  type AssessFile,
  ageAt,
  assessRules,
  pendingChangeReason,
  cycleEnd,
  doctorNeed,
  gap,
  lastEndRecord,
  productInfo,
  segmentEnd, seniorSwitchEnd,
} from "./assess.ts";
import { linkedTrigger } from "./trigger-links.ts";
import { profileDayState } from "./day-profile.ts";
import { addDays, dateInZone, resolveTimeZone } from "./date.ts";
import { auditProfileBundle, buildAssessContext, type ProfileBundle, reviewNamesOf, type TemplateBundle } from "./engine.ts";
import { GOAL_REVERT } from "./goals.ts";
import { bedtimeFor } from "./intake.ts";
import { progressRow, stableParam, startLevel } from "./plan.ts";
import { checkProgressLog, reviewDataName, reviewName, type SegmentEntry, validateProgressShape } from "./progress.ts";
import { segmentsOf, trainingApplies, trainingRule, type TrainingRuleId, trainingRules, trainingText } from "./training.ts";
import type { Issue } from "./types.ts";

type Obj = Record<string, any>;

export type NextOptionId =
  | "repeat-standard"
  | "repeat-reduced"
  | "enter-stable"
  | "enter-stable-maintain"
  | "cycle-continue"
  | "cycle-continue-maintain"
  | "cycle-back"
  | "senior-restart"
  | "child-restart"
  | "trigger-return"
  | "switch-product";

export interface NextSegmentOption {
  id: NextOptionId;
  /** 照结论 result 写。 */
  label: string;
  /** 新一项（`choose` 的 training 先按"不要"拼，提交时照本人答的写）。 */
  entry: SegmentEntry & Obj;
  /** 换了成品名的（进稳定期、回起始期）：档案顶层 product 一起改成它。 */
  productChange: string | null;
  training: "required" | "choose" | "none";
  trainingRule: TrainingRuleId;
  /** 判定原因：模板"培训期给谁"那一行的原话，或者"旧档案"。 */
  trainingWhy: string;
  /** 要照实告诉的话（结论原话在 basis.quotes）。 */
  tell: string[];
  /** 拼进档案以后整档核对不过：报错原文和下一步做什么。 */
  rejected: { issues: Issue[]; next: string } | null;
  /** 拼上以后才多出来的提醒。 */
  warnings: Issue[];
}

export type NextSegmentStatus =
  | "ready" // 有选项（可能都被拒，见 rejected）
  | "notFinished" // 最后一段还没练完
  | "needReview" // 最后一周的复盘还没写
  | "needAssessment" // 还缺触发、段末或周期末评估
  | "doctor" // 结论是先看医生
  | "unsupported" // 第一版不做的开法：请用助手或命令行
  | "blocked" // 现在的档案本身有错
  | "wait"; // 最后一周还没满 7 天

export interface NextSegmentOptions {
  status: NextSegmentStatus;
  /** 当前缺的评估。先问医生的情形仅表示后续还要核对哪一项。 */
  pendingAssessment?: { kind: "段末" | "周期末" }
    | { kind: "触发"; reason: "中断" | "生病" | "摔倒" | "生病住院" | "看完医生回来" };
  /** 给人看的一句话（ready 时为空）。 */
  message: string;
  /** 刚练完的那一段。 */
  segment: number | null;
  basis: { assessment: string; kind: "段末" | "周期末" | "触发"; date: string; result: string; quotes: string[]; adjustment?: string } | null;
  blocked: { reason: string; issues: Issue[] } | null;
  options: NextSegmentOption[];
  start: { earliest: string; latest: string; suggested: string } | null;
  waitUntil: string | null;
  unsupported: { kind: string; reason: string } | null;
}

export interface NextSegmentOpts {
  now?: Date;
  /** 按这一天拼候选（提交时用本人改过的日期重算）；不给就用建议的那天。 */
  start?: string;
  /** 整档核对换一种（服务端：不核对还在用的课，写入以后照旧作废）。默认 auditProfileBundle。 */
  audit?: (bundle: ProfileBundle) => Issue[];
}

const SWITCH_REASONS = ["跨段", "换场地"];
const reasonsOf = (a: AssessFile): string[] => (a.raw?.kind === "触发" && Array.isArray(a.raw.reasons) ? a.raw.reasons : []);
const hasReason = (a: AssessFile, r: string) => reasonsOf(a).includes(r);
const errorsOf = (xs: Issue[]) => xs.filter((i) => i.level === "error");
const issueKey = (i: Issue) => `${i.level}|${i.path}|${i.message}`;
const phaseOf = (s: { phase?: string }) => (s.phase === "稳定" ? "稳定" : "起始");
const later = (...ds: string[]) => ds.reduce((a, b) => (b > a ? b : a));

function empty(status: NextSegmentStatus, message: string, extra: Partial<NextSegmentOptions> = {}): NextSegmentOptions {
  return { status, message, segment: null, basis: null, blocked: null, options: [], start: null, waitUntil: null, unsupported: null, ...extra };
}

/** 同一年龄段、场地，另一个阶段的成品名。 */
function familyProduct(templates: TemplateBundle, code: string, phase: "起始" | "稳定"): string | null {
  for (const p of templates.manifest.products) {
    const info = productInfo(templates.manifest, p.name);
    if (info && info.code === code && info.phase === phase) return p.name;
  }
  return null;
}

/** 拒绝的下一步：照报错的种类写一句（不改规则，只告诉先做什么）。 */
function nextStep(issues: Issue[], last: SegmentEntry): string {
  const text = issues.map((i) => i.message).join("\n");
  if (/训练次数不能少于练习记录数/.test(text)) return `第 ${last.week} 周复盘之后手机又补传了练习记录：先改第 ${last.week} 周复盘的训练次数，再来开下一段`;
  if (/跨段|满 40 岁|满 65 岁|满 18 岁/.test(text)) return "新一段开始那天已经换了年龄段：先做跨段的触发评估、换成对应的成品（见网页换版）";
  if (issues.some((i) => i.code === GOAL_REVERT || /\.goal\b/.test(i.path))) return "暂不能按这个目标开段。若下方的保持选项可用，可由本人改选；否则请先处理列出的限制。";
  return "照报错先处理，处理完再来开下一段";
}

interface Draft {
  id: NextOptionId;
  label: string;
  entry: Obj;
  productChange: string | null;
  switchAssessment?: string;
  tell: string[];
}

/**
 * 下一段能怎么开（9-0 子方案第二、三节）。只读：不改档案。
 * 前提：最后一段练完了（起始期第 4 周、稳定期第 12 周是最后一项，这一周的复盘写了），有这一段的段末 / 周期末评估（取最后一份）。
 */
export function nextSegmentOptions(bundle: ProfileBundle, templates: TemplateBundle, opts: NextSegmentOpts = {}): NextSegmentOptions {
  const now = opts.now ?? new Date();
  const audit = opts.audit ?? ((b: ProfileBundle) => auditProfileBundle(b, templates, { now }));
  const p = bundle.profile;
  const ss = (Array.isArray(p?.segments) ? p.segments : []) as SegmentEntry[];
  const ar = assessRules(templates.rules);
  if (!ss.length) return empty("blocked", "档案还没有开第一段：先建档");
  if (!ar) return empty("blocked", "模板还没有评估规则：先更新模板");
  const last = ss[ss.length - 1];
  const stable = phaseOf(last) === "稳定";
  const cycleWeeks = templates.rules?.stable?.cycleWeeks ?? 12;
  const lastWeek = stable ? cycleWeeks : 4;
  const segment = last.n;
  const info = productInfo(templates.manifest, last.product);
  if (!info) return empty("blocked", `模板里没有成品「${last.product}」`, { segment });
  const day = dateInZone(now, resolveTimeZone(bundle.timeZone, p));
  const state = profileDayState(bundle, templates, day);
  if (state.conflict || state.pendingIds.length) return empty("blocked", "先核对重复开练或补完安全问题", { segment });
  if (state.medicalIds.length) return empty("doctor", "先问医生并完成本次限制的核对", { segment });
  if (state.fallIds.length) return empty("doctor", "先问医生并做摔倒触发评估", {
    segment, pendingAssessment: { kind: "触发", reason: "摔倒" },
  });
  const ctx = buildAssessContext(bundle, templates, { now });
  const change = pendingChangeReason(ctx);
  if (change) return empty("blocked", change, { segment });
  const first = ss.find(s => s.n === segment)!;
  const earliest = later(addDays(last.start, 7), day);
  const latest = addDays(day, 1);
  const start = opts.start ?? earliest;
  const triggers = bundle.assessments.filter(a => a.raw?.kind === "触发" && a.raw.date >= first.start && a.raw.date <= start)
    .sort((a,b) => String(a.raw.date).localeCompare(String(b.raw.date)));
  const swap = triggers.filter(a => !a.raw.prereqsOnly &&
    !(stable && (last.week % 4 !== 0 || a.raw.date < addDays(last.start, 7)) &&
      productInfo(templates.manifest, a.raw.product ?? "")?.age === "a40" && info.age === "a18"))
    .filter(a => SWITCH_REASONS.some(r => hasReason(a, r)) && a.raw.product && a.raw.product !== last.product).at(-1);
  const interruption = stable ? gap(ctx, info.code, start) : null;
  const limit = stableParam(templates.rules, info.code, "回起始期的中断天数")?.number;
  const long = interruption && limit !== undefined && interruption.days >= limit;
  const longTrigger = long && triggers.find(a => hasReason(a,"中断") && a.raw.date > interruption.last &&
    (gap(ctx,info.code,a.raw.date)?.days ?? 0) >= limit);
  const back = stable ? triggers.filter(a => hasReason(a,"回起始期") ||
    (hasReason(a,"看完医生回来") && a.raw.doctorRestart === true && a.raw.doctorCleared === true) ||
    a===longTrigger).at(-1) : undefined;
  const childSick = info.age === "a06" && ss.filter(s => s.n === segment)
    .reduce((n,s) => n + Number(ctx.reviewData[reviewDataName(s)]?.sickDays ?? 0), 0) > 7;
  const child = childSick ? triggers.filter(a => hasReason(a,"生病")).at(-1) : undefined;
  const sick = state.recoveries.filter(x => x.kind === "senior");
  let senior: AssessFile | undefined;
  if (info.age === "a65") {
    senior = triggers.filter(a => hasReason(a, "生病住院") && a.raw.doctorCleared === true &&
      typeof a.raw.eventDate === "string" && a.raw.eventDate >= first.start && a.raw.doctorDate >= a.raw.eventDate &&
      !((first as Obj).restart === "评估/" + a.name.split("/").pop() || (segment > 1 && a.raw.date === first.start && !sick.length))).at(-1);
    if (sick.length) {
      const linked = sick.map(e => triggers.filter(a => linkedTrigger(a.raw, bundle.dayEvents ?? [], e.id, "生病住院", day)).at(-1));
      if (linked.some(a => !a)) return empty("doctor", "生病后先问医生，完成生病住院触发评估、医生同意和跌倒自查。逐条核对并关联报告。", {
        segment, pendingAssessment: { kind: "触发", reason: "生病住院" },
      });
      senior = linked.at(-1);
    }
  }
  if (long && !longTrigger)
    return empty("needAssessment",`断了 ${interruption.days} 天，先做中断触发评估，再回起始期。`, {
      segment, pendingAssessment: { kind: "触发", reason: "中断" },
    });
  if (childSick && !child && !swap && last.week !== lastWeek) return empty("needAssessment", "这一段生病超过七天，先做生病触发评估", {
    segment, pendingAssessment: { kind: "触发", reason: "生病" },
  });
  const trigger = swap ?? senior ?? back ?? child;
  const hasReview = reviewNamesOf(bundle).includes(reviewName(last)) && bundle.reviewData[reviewDataName(last)];
  if (ageAt(p, day, ar.assess).age === "a65" && info.age !== "a65" &&
      !lastEndRecord(bundle.assessments, stable ? "周期末" : "段末", segment) &&
      productInfo(templates.manifest, swap?.raw.product ?? "")?.age !== "a65")
    return empty("blocked", "已满 65 岁，请停用旧课，按已做内容完成本周复盘，再从换场地或年龄段办理长者跨龄。不要补测旧版项目。", { segment });
  if (trigger && last.week !== lastWeek) {
    if (!hasReview) return empty("needReview", "先完成本周复盘", { segment });
    if (earliest > latest) return empty("wait", "本周满七天再开段", { segment, waitUntil: earliest });
    return triggered(first.type, (first as Obj).habitTargets);
  }
  function triggered(type: string, targets?: Obj): NextSegmentOptions {
    const t = trigger!;
    const product = swap?.raw.product ?? familyProduct(templates, info!.code, "起始");
    if (!product || productInfo(templates.manifest,product)?.phase !== "起始")
      return empty("blocked", "触发换版只能选适龄的起始期成品", {segment});
    const entry: Obj = { n: segment + 1, type: stable && last.week !== lastWeek ? "标准" : type, week: 1, start, product };
    if (!swap && !stable) {
      if (targets) entry.habitTargets = targets;
      entry.restart = "评估/" + t.name.split("/").pop();
    }
    const label = swap ? "换到" + product : senior ? "病后回起始期第一周" : child && !stable ? "病后从第一周重来" : "按触发评估回起始期";
    const draft: Draft = { id: swap ? "switch-product" : senior ? "senior-restart" : child ? "child-restart" : "trigger-return",
      label, entry, productChange: product === last.product ? null : product,
      switchAssessment: swap?.name,
      tell: [`从起始期${entry.type}段第 1 周开始。`, ...(swap ? ["换版后重新核对适用条件、进度和风险告知。"] : [])] };
    const option = evaluateDraft(bundle, templates, ctx, draft, audit, new Set(), last);
    return { ...empty("ready",""), segment, basis: { assessment:t.name,kind:"触发",date:t.raw.date,result:label,quotes:[] }, options:[option],
      start:{ earliest,latest,suggested:earliest } };
  }
  if (last.week !== lastWeek) {
    return empty("notFinished", `第 ${segment} 段现在是第 ${last.week} 周：练完第 ${lastWeek} 周、做完${stable ? "周期末" : "段末"}评估才开下一段`, { segment });
  }
  const reviews = reviewNamesOf(bundle);
  if (!reviews.includes(reviewName(last)) || !bundle.reviewData[reviewDataName(last)]) {
    return empty("needReview", `先写第 ${segment} 段第 ${lastWeek} 周的复盘，再做${stable ? "周期末" : "段末"}评估`, { segment });
  }
  const kind = stable ? "周期末" : "段末";
  const seniorEnd = swap && seniorSwitchEnd(ctx, last, swap.raw.product, start);
  if (seniorEnd) {
    if ("error" in seniorEnd) return empty("blocked", seniorEnd.error, { segment });
    if (earliest > latest) return empty("wait", "本周满七天再开段", { segment, waitUntil: earliest });
    const result = triggered(seniorEnd.type);
    result.options[0]?.tell.unshift(`已满 65 岁，不补测旧版项目。按原段复盘重算为“${seniorEnd.result}”，转入长者起始期${seniorEnd.type}段。`);
    return result;
  }
  const rec = lastEndRecord(bundle.assessments, kind, segment);
  if (!rec) return empty("needAssessment", `先做第 ${segment} 段的${kind}评估，照结论开下一段`, { segment, pendingAssessment: { kind } });

  const after = triggers.filter(a => hasReason(a, "看完医生回来") && a.raw.date >= rec.raw.date &&
    a.raw.doctorCleared === true && typeof a.raw.doctorDate === "string" && a.raw.doctorDate >= rec.raw.date && a.raw.doctorDate <= a.raw.date).at(-1);

  // 结论（照记录重算，不信记录里写的）
  let result: string;
  let quotes: string[];
  let endNext: { phase: string; type?: string; hold?: boolean } | string;
  let habitTargets: Record<string, Obj> = {};
  let upward = false;
  let downgraded = false;
  let hadSymptoms = false;
  let adjustment: string | undefined;
  if (!stable) {
    const dizzy = ((rec.raw.tests ?? []) as Obj[]).filter((t) => t?.stopReason === "头晕").length;
    let c = segmentEnd(p, segment, ctx.reviewData, ar, info.code, { dizzy });
    if (!("error" in c) && c.next === "不开" && after) c = segmentEnd(p, segment, ctx.reviewData, ar, info.code, { dizzy, afterDoctor:true });
    if ("error" in c) return empty("blocked", c.error, { segment });
    ({ result, quotes, habitTargets, upward, downgraded } = c);
    // 原本就应原样或减量时未必发生降级。升级提示仍要核对整段，包括重练前的每一遍。
    hadSymptoms = c.numbers.symptoms;
    // 因不适或最低可行降级时，目标行的次数范围并非本人实际训练次数。
    if (downgraded && ["a18","a40"].includes(info.age) && ["bw","home"].includes(info.venue)) {
      adjustment = c.numbers.symptoms ? "本段有不适记录，按原规则不进阶。" :
        "最低可行训练不计入进阶次数，核对后未达到进阶条件。";
    }
    endNext = c.next;
  } else {
    let c = cycleEnd(ctx, segment);
    if (!("error" in c) && c.next.phase === "不开" && after) {
      if (typeof after.raw.doctorRestart !== "boolean") return empty("doctor", "请在看完医生回来的评估中写清能接着练还是从头来", {
        segment, pendingAssessment: { kind: "触发", reason: "看完医生回来" },
      });
      c = after.raw.doctorRestart ? { ...c, next: { phase:"起始", type:"标准" } } : cycleEnd(ctx, segment, {afterDoctor:true});
    }
    if ("error" in c) return empty("blocked", c.error, { segment });
    ({ result, quotes } = c);
    endNext = c.next;
  }
  const basis: NonNullable<NextSegmentOptions["basis"]> = { assessment: rec.name, kind, date: String(rec.raw.date), result, quotes,
    ...(adjustment && { adjustment }) };
  const base = { segment, basis };

  // 开始日期：最后一周开始 + 7 天、评估日期、今天里最晚的一天，最晚明天
  const range = earliest <= latest ? { earliest, latest, suggested: earliest } : null;
  if (rec.raw.date > start) return empty("blocked","开始日期不能早于依据评估",{segment});
  // 先看医生
  const notOpen = typeof endNext === "string" ? endNext === "不开" : endNext.phase === "不开";
  if (notOpen) {
    return empty("doctor", `${kind}的结论是"${result}"：先看医生、做跌倒风险评估；医生同意以后做触发评估"看完医生回来"，再回来开下一段`, {
      ...base, pendingAssessment: { kind: "触发", reason: "看完医生回来" },
    });
  }

  if (!range) return { ...empty("wait", `这一周练完（${earliest}）再来开下一段`, base), waitUntil: earliest };
  if (childSick && !child && !swap) return empty("needAssessment","请先做生病触发评估，再从第一周重新开始", {
    ...base, pendingAssessment: { kind: "触发", reason: "生病" },
  });
  if (trigger) return triggered(typeof endNext === "string" ? (endNext === "减量" ? "减量" : "标准") : endNext.type ?? "标准", habitTargets);
  // 现在的档案本身有错：先处理
  const currentIssues = audit(bundle);
  // 末周补传导致的次数不足仍列出各候选及拒绝原因。每个候选和实际开段都要重查这项。
  const curErrors = errorsOf(currentIssues).filter(i => i.code !== "REVIEW_COUNT");
  if (curErrors.length) {
    return { ...empty("blocked", "档案现在有错：先处理这些，再来开下一段", base), blocked: { reason: "档案现在有错", issues: curErrors }, start: range };
  }
  const known = new Set(currentIssues.map(issueKey));

  // 候选
  const drafts: Draft[] = [];
  const goal = rec.raw.goal === "减脂" || rec.raw.goal === "增肌" ? rec.raw.goal : undefined;
  const reason = result === "添装备" ? "" : `（${result}）`;
  const a40Upgrade = info.age === "a40" ? [hadSymptoms
    ? "本段有过不适，新一段第 1 周先不升级。先有一周没有不适的复盘，再到「个人进度」核对升级条件。"
    : "上一段达标的动作，新一段第 1 周起可以升级（一次只升一样），走个人进度那一步"] : [];
  if (!stable) {
    const next = result === "不评重来" ? "标准" : endNext as string;
    if (next === "标准" || next === "减量") {
      const stableName = familyProduct(templates, info.code, "稳定");
      const enter = stableParam(templates.rules, info.code, "进稳定期的结论")?.value?.split("、").filter(Boolean) ?? [];
      const needHabits = stableParam(templates.rules, info.code, "进稳定期要习惯达标")?.value === "是";
      const canEnter = !!stableName && next === "标准" && enter.includes(result) && upward && !downgraded && !(needHabits && Object.keys(habitTargets).length);
      const repeat: Draft = {
        id: next === "标准" ? "repeat-standard" : "repeat-reduced",
        label: `再开一段${next}段${reason}`,
        entry: { n: segment + 1, type: next, week: 1, start, product: last.product, ...(Object.keys(habitTargets).length ? { habitTargets } : {}) },
        productChange: null,
        tell: [
          ...(result === "添装备" ? ["如选用单杠、弹力带，仍按成品核对适配条件，未开放的动作不替换原课"] : []),
          ...a40Upgrade,
        ],
      };
      // 65 岁以上"加一项"：加项只在稳定期落得了地，第一版不给"再跑起始期"这一种
      if (!(canEnter && info.age === "a65")) drafts.push(repeat);
      if (canEnter) {
        // 换成品（同一家族）：只留新成品这种段型也有的打卡项
        const keep = new Set(ar.habits.filter((h) => h.products.includes(info.code) && h.segments.includes("标准")).map((h) => h.habit));
        const targets = Object.fromEntries(Object.entries(habitTargets).filter(([h]) => keep.has(h)));
        drafts.push({
          id: "enter-stable",
          label: `进稳定期：${stableName}${reason}`,
          entry: { n: segment + 1, type: "标准", week: 1, start, product: stableName, phase: "稳定", ...(Object.keys(targets).length ? { habitTargets: targets } : {}), ...(goal ? { goal } : {}) },
          productChange: stableName,
          tell: [
            "难度级、次数、重量接着用，不重新建档",
            ...(info.age === "a65" ? ["稳定期加项要先问医生、一次只加一项；在家庭与档案里记录同意和加减项"] : []),
            ...((info.age === "a18" || info.age === "a40") && !goal ? ["这次按保持进稳定期，开段时按实际日期核对。"] : []),
          ],
        });
      }
    } else {
      return { ...empty("unsupported", `段末的结论是"${result}"：第一版网页上开不了，请用助手或命令行`, base), unsupported: { kind: "中途重来", reason: `段末的结论是"${result}"` }, start: range };
    }
  } else {
    const next = endNext as { phase: string; type?: string; hold?: boolean };
    if (next.phase === "稳定") {
      drafts.push({
        id: "cycle-continue",
        label: `接着开下一个周期（${result}）`,
        entry: { n: segment + 1, type: "标准", week: 1, start, product: last.product, phase: "稳定", ...(goal ? { goal } : {}) },
        productChange: null,
        tell: [
          "难度级、次数、重量接着用",
          ...(next.hold ? ["这个周期第一轮（头 4 周）不升级、不加项"] : []),
          ...(info.age === "a65" ? ["稳定期加项要先问医生、一次只加一项；在家庭与档案里记录同意和加减项"] : []),
        ],
      });
    } else if (next.phase === "起始" && next.type) {
      const back = familyProduct(templates, info.code, "起始");
      if (!back) return { ...empty("unsupported", `模板里没有「${info.code}」的起始期成品`, base), unsupported: { kind: "换成品", reason: "没有同一家族的起始期成品" } };
      drafts.push({
        id: "cycle-back",
        label: `回起始期${next.type}段：${back}（${result}）`,
        entry: { n: segment + 1, type: next.type, week: 1, start, product: back },
        productChange: back,
        tell: [
          "难度级、次数、重量接着用",
          ...(info.age === "a65" ? ["加项在这一段开始那天清零"] : []),
          ...a40Upgrade,
        ],
      });
    }
  }

  const options: NextSegmentOption[] = [];
  for (const d of drafts) {
    const opt = evaluateDraft(bundle, templates, ctx, d, audit, known, last);
    options.push(opt);
    // 照记录的目标拼上被门槛拦下：说明原因，按保持开（目标是保持时不核这些门槛）
    if (opt.rejected && d.entry.goal) {
      const { goal: g, ...entry } = d.entry;
      const why = opt.rejected.issues.map((i) => i.message).join("；");
      options.push(evaluateDraft(bundle, templates, ctx, {
        id: d.id === "enter-stable" ? "enter-stable-maintain" : "cycle-continue-maintain",
        label: `${d.label}，按保持开`,
        entry,
        productChange: d.productChange,
        tell: [`评估里选的${g}过不了门槛（${why}）：按保持开，目标是保持时不核这些门槛`, ...d.tell],
      }, audit, known, last));
    }
  }
  return { status: "ready", message: "", segment, basis, blocked: null, options, start: range, waitUntil: null, unsupported: null };
}

/** 同一年龄内升学，在新段或稳定期新一轮的边界重新计算作息。 */
export function advanceSchool(profile: Obj, templates: TemplateBundle, date: string): void {
  const ar = assessRules(templates.rules);
  if (!ar || profile.age !== "a13") return;
  const at = ageAt(profile,date,ar.assess);
  if (at.age !== profile.age || !at.stage || at.stage === profile.stage) return;
  profile.stage = at.stage;
  const bedtime = bedtimeFor(templates.manifest, at.stage, profile.wake);
  if (bedtime) profile.bedtime = bedtime;
}

/** 跨龄后的复筛会替换当前日期。只为跨龄那段的第一周保留当时的有效筛查日期。 */
export function preserveSwitchScreening(profile:Obj,templates:TemplateBundle) {
  const ss:Obj[]=profile.segments ?? [];
  const date=profile.screening?.date;
  if (typeof date!=="string") return;
  profile.segments=ss.map((s,i)=>{
    if (!i || s.n===ss[i-1].n || s.screenedOn || date>s.start || date<ss.find(e=>e.n===ss[i-1].n)!.start) return s;
    const old=productInfo(templates.manifest,ss[i-1].product)?.age;
    const next=productInfo(templates.manifest,s.product)?.age;
    return old && next===profile.age && old!==next ? {...s,screenedOn:date} : s;
  });
}

function candidateProfile(profile: Obj, d: Draft, templates: TemplateBundle): Obj {
  const out: Obj = { ...profile, segments: [...profile.segments, d.entry] };
  if (d.productChange) {
    out.product = d.productChange;
    const target = templates.manifest.products.find(x => x.name === d.productChange);
    if (target && profile.venue !== undefined) out.venue = target.venue;
  }
  preserveSwitchScreening(out,templates);
  advanceSchool(out, templates, d.entry.start);
  const plan = templates.plans?.products[d.entry.product];
  const previous = templates.plans?.products[profile.segments.at(-1)?.product];
  if (d.switchAssessment && previous && plan && previous.code !== plan.code) {
    // 换家族后由新训练单取起始级和下限。保留历史，不能沿用旧级号或推定器械重量。
    const evidence = "评估/" + d.switchAssessment.split("/").pop();
    out.progressLog = [...(profile.progressLog ?? []), { date: d.entry.start, rule: "换版", evidence }];
    out.progress = {};
  }
  if (d.entry.restart && plan && templates.rules) {
    for (const [move, v] of Object.entries(profile.progress ?? {}) as [string,Obj][]) {
      const row = progressRow(plan, templates.rules, out, d.entry.type, 1, move);
      const initial = { level:plan.ladders[move] ? startLevel(plan.ladders[move]) : undefined, reps:row?.reps?.min };
      for (const [field,to] of Object.entries(initial)) {
        if (to === undefined || !(v[field] > to)) continue;
        out.progress = {...out.progress, [move]:{...out.progress[move],[field]:to}};
        out.progressLog = [...(out.progressLog ?? []), {date:d.entry.start,move,field,to,rule:"重来",evidence:d.entry.restart}];
      }
    }
  }
  // 旧档案（没有 trainingSince）第一次开新段：写上这一段的开始日期，这一段按没有培训期，之后开的段照常判定
  if (typeof out.trainingSince !== "string") out.trainingSince = d.entry.start;
  return out;
}

function evaluateDraft(bundle: ProfileBundle, templates: TemplateBundle, ctx: AssessContext, d: Draft, audit: (b: ProfileBundle) => Issue[], known: Set<string>, last: SegmentEntry): NextSegmentOption {
  // 培训期照 9b 的判定（拼上以后这一段是最后一段）
  const draftProfile = candidateProfile(bundle.profile, { ...d, entry: { ...d.entry } }, templates);
  const segs = segmentsOf(draftProfile, templates.manifest);
  const k = segs.length - 1;
  const applies = trainingApplies(draftProfile, segs[k]);
  const { rule, result } = trainingRule({ ...ctx, profile: draftProfile }, k);
  const tr = trainingRules(templates.rules, templates.plans);
  const code = segs[k].code ?? "";
  const row = tr?.who.find((w) => w.id === rule && w.products.includes(code));
  const trainingWhy = !applies
    ? "这一段开始时档案还没有培训期这一项（旧档案第一次开新段）：按没有培训期"
    : (row?.quotes ?? []).map((q) => String(q.text)).join("；") || "没有培训期";
  const entry = { ...d.entry, training: result === "required" } as SegmentEntry & Obj;
  const profile = candidateProfile(bundle.profile, { ...d, entry }, templates);
  const issues = audit({ ...bundle, profile });
  const errors = errorsOf(issues);
  // 新成品会从空进度开始，不能因此掩盖原档案里的手改或缺失日志。
  if (d.switchAssessment && templates.plans && templates.rules) {
    const shape = validateProgressShape(bundle.profile);
    const prior = shape.length ? shape : checkProgressLog(bundle.profile, templates.plans, templates.rules,
      bundle.sessions, bundle.reviewData, ctx.now, bundle.assessments, ctx.timeZone, bundle.dayEvents, bundle.publishedProgress);
    // 当前范围是目标条件下的限制，旧进度不会带入。新段的有效范围已由上方整档核对。
    errors.push(...errorsOf(prior).filter(i => i.code !== "PROGRESS_RANGE"));
  }
  const medical = doctorNeed({...ctx,profile});
  if (!medical.ok) errors.push({level:"error",path:"screening",message:`${medical.reason}，先请医生核对能否继续。`});
  const text = tr ? trainingText(tr, code) : null;
  const tell = [
    ...d.tell,
    ...(profile.stage !== bundle.profile.stage ? [`同步改为${profile.stage}，按起床时间重算上床时间${profile.bedtime ?? ""}。`] : []),
    ...((profile.progressLog ?? []).slice(bundle.profile.progressLog?.length ?? 0).map((x: Obj) => x.rule === "换版"
      ? "旧进度保留在历史记录中。从新段首日按这份成品的起始级和次数下限练。需要记录的级别、次数或器械重量按新成品重新建档。"
      : `按重来规则回退${templates.manifest.exercises.find(e=>e.id===x.move)?.short ?? x.move}至${x.field==="level" ? "级别" : "次数"}${x.to}。`)),
    ...(result === "required" && text ? [text] : []),
    ...(result === "choose" && text ? [`这一段第 1 周要不要培训期，要本人答（选了就有，没选按不要；一段开始以后不补、不撤）。${text}`] : []),
  ];
  return {
    id: d.id,
    label: d.label,
    entry,
    productChange: d.productChange,
    training: result,
    trainingRule: rule,
    trainingWhy,
    tell,
    rejected: errors.length ? { issues: errors, next: nextStep(errors, last) } : null,
    warnings: issues.filter((i) => i.level === "warning" && !known.has(issueKey(i))),
  };
}

export type OpenNextSegmentResult =
  | { profile: Obj; option: NextSegmentOption; basis: NonNullable<NextSegmentOptions["basis"]> }
  | { error: string; code: "NOT_READY" | "BAD_START" | "NO_OPTION" | "REJECTED" | "TRAINING_CHOICE" | "AUDIT_FAILED"; issues: Issue[] };

/**
 * 照选的那一项写出新档案（不落盘：命令行、服务端各自写）。按给的开始日期在这里重算选项，不信调用方拼的；
 * `choose` 的培训期一定要本人答（trainingChoice），助手不代答。
 */
/** 真实存在的日期（"2026-11-31" 格式对、却不存在，不能写进档案）。 */
function realDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

export function openNextSegment(
  bundle: ProfileBundle,
  templates: TemplateBundle,
  input: { optionId: string; start: string; trainingChoice?: boolean; now?: Date; audit?: (bundle: ProfileBundle) => Issue[] },
): OpenNextSegmentResult {
  const pre = nextSegmentOptions(bundle, templates, { now: input.now, audit: input.audit });
  if (pre.status !== "ready" || !pre.start || !pre.basis) return { error: pre.message || "现在开不了下一段", code: "NOT_READY", issues: pre.blocked?.issues ?? [] };
  if (!realDate(input.start) || input.start < pre.start.earliest || input.start > pre.start.latest) {
    return { error: `开始日期要在 ${pre.start.earliest} 到 ${pre.start.latest} 之间`, code: "BAD_START", issues: [] };
  }
  const r = input.start === pre.start.suggested ? pre : nextSegmentOptions(bundle, templates, { now: input.now, audit: input.audit, start: input.start });
  if (r.status !== "ready" || !r.basis) return { error: r.message || "现在开不了下一段", code: "NOT_READY", issues: r.blocked?.issues ?? [] };
  const opt = r.options.find((o) => o.id === input.optionId);
  if (!opt) return { error: `没有"${input.optionId}"这个选项（现在能选：${r.options.map((o) => o.id).join("、") || "无"}）`, code: "NO_OPTION", issues: [] };
  if (opt.rejected) return { error: `这一项拼进档案核对不过：${opt.rejected.next}`, code: "REJECTED", issues: opt.rejected.issues };
  let entry = opt.entry;
  if (opt.training === "choose") {
    if (typeof input.trainingChoice !== "boolean") return { error: "这一段第 1 周要不要培训期，要本人答（要 / 不要）", code: "TRAINING_CHOICE", issues: [] };
    entry = { ...entry, training: input.trainingChoice };
  }
  const profile = candidateProfile(bundle.profile, {
    ...opt, entry, switchAssessment: opt.id === "switch-product" ? r.basis.assessment : undefined,
  }, templates);
  const audit = input.audit ?? ((b: ProfileBundle) => auditProfileBundle(b, templates, { now: input.now }));
  const errors = errorsOf(audit({ ...bundle, profile }));
  if (errors.length) return { error: "拼进档案核对不过", code: "AUDIT_FAILED", issues: errors };
  return { profile, option: { ...opt, entry }, basis: r.basis };
}
