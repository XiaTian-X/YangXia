// v4 阶段 9（新手培训期）：培训期就是起始期某一段的第 1 周（含重复的），照第 1 周的处方练，加呼吸练习和讲解，
// 周末做掌握评估，掌握了进第 2 周。规则全在模板（rules.json 的 training、breathCue、assess.mastery，plans.json 的 cues），
// 这里只照它判定、核对，不新写规则。方案：docs/v4 阶段 9 主仓库细化方案（新手培训期·自托管版）.md（r2 定稿）。
import { adverseDays } from "./day-profile.ts";
import type { AssessContext, AssessFile } from "./assess.ts";
import { dateInZone, resolveTimeZone } from "./date.ts";
import { productCode, type Manifest } from "./manifest.ts";
import { dayRows, hasTraining, planDays, type PlansData, type RulesData, type TrainingExport } from "./plan.ts";
import { directResume, reviewDataName, type SegmentEntry, weekGapEvidence } from "./progress.ts";
import type { Issue } from "./types.ts";

type Obj = Record<string, any>;

// ---------- 模板发布的数据 ----------

export type TrainingRuleId = "none" | "firstInFamily" | "seniorNewSegment" | "unfinished" | "choose";

export interface TrainingByProduct {
  week: number;
  maxRepeats: number;
  missingAssessment?: string;
  repeatWeek?: string;
  countRepeats?: boolean;
  afterMax?: { next: number; keep: string[]; assess: boolean };
  symptomWeek?: { advance: boolean; countsAsRepeat: boolean };
  refer?: string;
  chooseDefault?: string;
  plainDay?: string;
  explain?: { order: string[]; firstSetOnly: boolean; circuit: string; breathingSource: string; charsPerSecond: number };
  split?: Obj;
  breathing?: { text: string; inhale: number; exhale: number; count: number; seconds: number; posture: string };
}

export interface TrainingRules {
  products: string[];
  order: TrainingRuleId[];
  who: { id: TrainingRuleId; result: "required" | "choose" | "none"; products: string[]; quotes?: Obj[]; note?: string }[];
  byProduct: Record<string, TrainingByProduct>;
  params?: Obj[];
}

export interface MasteryRules {
  kind: string;
  results: string[];
  next: { mastered: string; notMastered: string; maxReached: string };
  feel?: { blocks?: string };
  items: { id: string; products: string[]; must: boolean; text: string; note?: string }[];
  byProduct: Record<string, { when: string; line: string; feel?: string; companion?: boolean }>;
}

/**
 * 模板够不够新：`training`、`breathCue`、`assess.mastery`、`plans.json` 的 `cues` 都要有（按字段判断，不按版本号）。
 * 没有就不出培训期，照起始期第 1 周练（上级方案第十节第 6 条 A）。
 */
export function trainingRules(rules: RulesData | null | undefined, plans?: PlansData | null): TrainingRules | null {
  const r = rules as Obj | null | undefined;
  if (!r?.training || !r.breathCue || !r.assess?.mastery) return null;
  if (plans && !Object.values(plans.products).some((p) => (p as Obj).cues)) return null;
  return r.training as TrainingRules;
}

export function masteryRules(rules: RulesData | null | undefined): MasteryRules | null {
  return ((rules as Obj | null | undefined)?.assess?.mastery as MasteryRules | undefined) ?? null;
}

// ---------- 段 ----------

interface Seg { n: number; first: number; entries: SegmentEntry[]; product: string; code: string | null; phase: string }

const phaseOf = (s: SegmentEntry) => (s.phase === "稳定" ? "稳定" : "起始");

function codeOf(m: Manifest, product: string): string | null {
  const p = m.products.find((x) => x.name === product);
  return p ? productCode(p) : null;
}

/** 档案的段：同一段号连着的几项是一段。 */
export function segmentsOf(profile: Obj, m: Manifest): Seg[] {
  const ss = (Array.isArray(profile?.segments) ? profile.segments : []) as SegmentEntry[];
  const out: Seg[] = [];
  ss.forEach((s, i) => {
    const last = out[out.length - 1];
    if (last && last.n === s.n) last.entries.push(s);
    else out.push({ n: s.n, first: i, entries: [s], product: s.product, code: codeOf(m, s.product), phase: phaseOf(s) });
  });
  return out;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * 这一段要不要判定培训期（截止点 `trainingSince`，r2 决定 10）：档案没有这一项的是旧档案，整份按没有；
 * 有的，开始日期晚于它的段要判定；正好在它那天开始的，只有建档的第一段判定（旧档案第一次开新段时写上的那一段按没有）。
 */
export function trainingApplies(profile: Obj, seg: Seg): boolean {
  const since = profile?.trainingSince;
  if (typeof since !== "string" || !DATE.test(since)) return false;
  const start = seg.entries[0].start;
  return start > since || (start === since && seg.first === 0);
}

/** 培训期一句话说明（建档、开下一段同一句）：照模板数据写呼吸练习多少秒、最多再练几遍。 */
export function trainingText(tr: TrainingRules, code: string): string | null {
  const bp = tr.byProduct[code];
  if (!bp) return null;
  const b = bp.breathing;
  return `第 1 周是培训期：照第 1 周的处方练，${b ? `每次训练开头先做 ${b.seconds} 秒呼吸练习，` : ""}每个动作第一组前讲解要领和发力；周末做掌握评估，掌握了进第 2 周，没掌握最多再练 ${bp.maxRepeats} 遍`;
}

// ---------- 判定（谁有培训期） ----------

/** 第 1 周排定的训练日里是否存在可导出的训练行。 */
function week1HasCourse(ctx: AssessContext, seg: Seg): boolean {
  const plan = ctx.plans?.products[seg.product];
  if (!plan || !ctx.rules) return false;
  const days = planDays(plan, seg.entries[0].type, 1);
  return days.some((d) => dayRows(plan, ctx.rules!, ctx.profile, seg.entries[0].type, 1, d).some((r) => (r as Obj).export?.ok));
}

/** 入门评估的 base（最近 3 个月平均每周几天力量练习，2 = 2 天及以上）；没有就按不是 2（偏向有培训期）。 */
function entryBase(ctx: AssessContext): number | null {
  const first = (ctx.profile.segments as SegmentEntry[])[0];
  const a = ctx.assessments.filter((x) => x.raw?.kind === "入门" && typeof x.raw.date === "string" && x.raw.date <= first.start).pop();
  const original = typeof a?.raw?.base === "number" ? a.raw.base : null;
  // 等待开练期间频率改变时两次都达线才可选择，不能自动获得免培训资格。
  return original === 2 ? a?.raw?.entryEvidence?.activationBase ?? original : original;
}

export type TrainingOutcome = "mastered" | "maxed" | "unfinished" | "ongoing";

/** 每次培训期的结局（`unfinished` 和"有过有结论的培训期"共用）。 */
export function trainingHistory(ctx: AssessContext): { n: number; code: string | null; outcome: TrainingOutcome }[] {
  const tr = trainingRules(ctx.rules);
  if (!tr) return [];
  const segs = segmentsOf(ctx.profile, ctx.manifest);
  const out: { n: number; code: string | null; outcome: TrainingOutcome }[] = [];
  segs.forEach((seg, k) => {
    if (seg.entries[0].training !== true || !trainingApplies(ctx.profile, seg)) return;
    const reached2 = seg.entries.some((e) => e.week >= 2);
    if (reached2) {
      const lastWeek1 = seg.entries.filter((e) => e.week === 1).pop()!;
      out.push({ n: seg.n, code: seg.code, outcome: masteryOf(ctx, seg, lastWeek1) === "掌握" ? "mastered" : "maxed" });
    } else out.push({ n: seg.n, code: seg.code, outcome: k === segs.length - 1 ? "ongoing" : "unfinished" });
  });
  return out;
}

/**
 * 这一段（`segIndex` 是 `segmentsOf` 里的第几段）照模板 `training.order` 判定：返回命中的规则和结论。
 * 只在一段开始之前判定一次（`decideAt: segmentStart`），结果记进这一段第一项的 `training`。
 */
export function trainingRule(ctx: AssessContext, segIndex: number): { rule: TrainingRuleId; result: "required" | "choose" | "none" } {
  const tr = trainingRules(ctx.rules, ctx.plans);
  const segs = segmentsOf(ctx.profile, ctx.manifest);
  const seg = segs[segIndex];
  const none = { rule: "none" as const, result: "none" as const };
  if (!tr || !seg || !seg.code || !tr.products.includes(seg.code) || !trainingApplies(ctx.profile, seg)) return none;
  const code = seg.code;
  const age = code.split("·")[0];
  const earlier = segs.slice(0, segIndex);
  const hist = trainingHistory({ ...ctx, profile: { ...ctx.profile, segments: (ctx.profile.segments as SegmentEntry[]).slice(0, seg.first) } });
  const preds: Record<TrainingRuleId, () => boolean> = {
    none: () => seg.phase === "稳定" || !week1HasCourse(ctx, seg),
    firstInFamily: () => {
      if (seg.phase !== "起始" || earlier.some((x) => x.code === code)) return false;
      if (segIndex > 0 || age === "a65") return true;
      return entryBase(ctx) !== 2;
    },
    seniorNewSegment: () => seg.phase === "起始" && segIndex > 0,
    unfinished: () => {
      if (seg.phase !== "起始") return false;
      const last = hist.filter((h) => h.code === code).pop();
      return !!last && last.outcome !== "mastered";
    },
    choose: () => seg.phase === "起始",
  };
  for (const id of tr.order) {
    const row = tr.who.find((w) => w.id === id && w.products.includes(code));
    if (row && preds[id]?.()) return { rule: id, result: row.result };
  }
  return none;
}

// ---------- 第 1 周的放行 ----------

export type Mastery = "掌握" | "没掌握" | "没做";

/** 被评的那一周（按 `start`，不按评估日期）最后一份掌握评估的结论。 */
/** 文件名末尾的序号："…-培训.json" 是 1，"…-培训-2.json" 是 2（同一天同一种做了几份）。 */
function recordSeq(name: string): number {
  const m = /-(\d+)\.json$/.exec(name);
  return m ? Number(m[1]) : 1;
}

/** 评估记录按日期、同一天按文件名的序号排（不按读进来的先后：命令行按文件名读，"-2" 排在没有序号的前面）。 */
export function sortRecords(list: AssessFile[]): AssessFile[] {
  return list
    .map((a, i) => ({ a, i }))
    .sort((x, y) => {
      const dx = String(x.a.raw?.date ?? "");
      const dy = String(y.a.raw?.date ?? "");
      if (dx !== dy) return dx < dy ? -1 : 1;
      return recordSeq(x.a.name) - recordSeq(y.a.name) || x.i - y.i;
    })
    .map((x) => x.a);
}

export function latestMastery(ctx: AssessContext, n: number, start: string): AssessFile | undefined {
  // 同一周做了几份的，按日期、同一天按文件名的序号（"-2"、"-3"）取最后一份，不按读进来的先后
  return sortRecords(ctx.assessments.filter((x) => x.raw?.kind === "培训" && x.raw.segment === n && x.raw.start === start)).pop();
}

function masteryOf(ctx: AssessContext, seg: Seg, e: SegmentEntry): Mastery {
  const a = latestMastery(ctx, seg.n, e.start);
  // 未推周的最后一遍以刚补传的练习为准。历史只按当时的结论。
  if (a && ctx.profile.segments?.at(-1)?.start === e.start && seg.code && masteryLocked(ctx, seg.code, e.start)) return "没掌握";
  const r = a?.raw?.conclusion?.result;
  return r === "掌握" ? "掌握" : a ? "没掌握" : "没做";
}

function weekSymptoms(ctx: AssessContext, e: SegmentEntry): boolean {
  if (adverseDays(ctx.dayEvents, ctx.assessments).some(x => x.date >= e.start && x.date <= addDays(e.start, 6))) return true;
  const rv = ctx.reviewData[reviewDataName(e)];
  if (ctx.profile.segments?.at(-1)?.start === e.start) {
    const tz = resolveTimeZone(ctx.timeZone, ctx.profile);
    if (ctx.sessions.some(({ raw }) => {
      if (!(raw.symptoms?.pain || raw.symptoms?.dizzy || raw.symptoms?.chest) || !Number.isFinite(Date.parse(raw.startedAt))) return false;
      const day = dateInZone(new Date(raw.startedAt), tz);
      return day >= e.start && day <= addDays(e.start, 6);
    })) return true;
  }
  if (!rv) return false;
  const n = (k: string) => (typeof rv[k] === "number" ? rv[k] : 0);
  return rv.symptoms === true || n("falls") > 0 || n("nearFalls") > 0 || n("dizzy") > 0;
}

/** 培训期第 1 周有不适：一律重来（算一遍），不管掌握没有、用没用完次数。 */
export const WEEK1_SYMPTOM_REASON = "这一周有不适：不往第 2 周走，再练一遍第 1 周（算一遍）；照成品\"疼了怎么办\"处理";

export interface Week1Decision {
  /** 这一段第几遍练第 1 周（1 起）。 */
  attempt: number;
  maxRepeats: number;
  symptoms: boolean;
  mastery: Mastery;
  /** 下一周：进第 2 周 / 只能重来第 1 周 / 用完次数照 afterMax 进第 2 周（保留培训期提示）。 */
  next: "week2" | "repeat" | "afterMax";
  reason: string;
  refer?: string;
}

/** 只有服务端核实的暂停区间和已保存的零练复盘才能豁免。迟到的练习记录立即使豁免失效。 */
export function pausedWithoutTraining(ctx: Pick<AssessContext, "pausedWithinWeek" | "reviewData" | "timeZone" | "profile" | "sessions">, week: SegmentEntry): boolean {
  if (!ctx.pausedWithinWeek?.includes(week.start) || ctx.reviewData[reviewDataName(week)]?.trainings !== 0) return false;
  const zone = resolveTimeZone(ctx.timeZone, ctx.profile);
  const end = addDays(week.start, 6);
  return !ctx.sessions.some(({raw}) => {
    if (!hasTraining(raw) || !Number.isFinite(Date.parse(raw.startedAt))) return false;
    const day = dateInZone(new Date(raw.startedAt), zone);
    return day >= week.start && day <= end;
  });
}

// 保留原掌握评估所用的当时遍次，后续第 1 周只统计实际用过的尝试。
function passesTo(ctx: AssessContext, seg: Seg, entryIndex: number) {
  const current = entryIndex - seg.first;
  return seg.entries.slice(0, current + 1)
    .filter((e, i) => e.week === 1 && (i === current || !pausedWithoutTraining(ctx, e)));
}

/**
 * 培训期一周结束以后下一周怎么走（方案 4.2 的表）。`entryIndex` 是档案 `segments` 里的下标，要是有培训期的段里第 1 周的一项。
 * 不是培训期的周返回 null。`profile check` 和复盘表单用同一个函数。
 */
export function week1Decision(ctx: AssessContext, entryIndex: number): Week1Decision | null {
  const tr = trainingRules(ctx.rules);
  const ss = ctx.profile.segments as SegmentEntry[];
  const e = ss?.[entryIndex];
  if (!tr || !e || e.week !== 1) return null;
  const seg = segmentsOf(ctx.profile, ctx.manifest).find((s) => s.first <= entryIndex && entryIndex < s.first + s.entries.length);
  if (!seg || seg.entries[0].training !== true || !trainingApplies(ctx.profile, seg) || !seg.code) return null;
  const bp = tr.byProduct[seg.code];
  if (!bp) return null;
  const attempt = passesTo(ctx, seg, entryIndex).length;
  const maxRepeats = bp.maxRepeats;
  const symptoms = weekSymptoms(ctx, e);
  const mastery = masteryOf(ctx, seg, e);
  const base = { attempt, maxRepeats, symptoms, mastery };
  if (symptoms) return { ...base, next: "repeat", reason: WEEK1_SYMPTOM_REASON };
  if (mastery === "掌握") return { ...base, next: "week2", reason: "掌握评估：掌握了，照常进第 2 周" };
  if (attempt < 1 + maxRepeats) {
    return { ...base, next: "repeat", reason: mastery === "没做" ? "这一周还没做掌握评估（没做按没掌握算）：先做评估，掌握了才进第 2 周" : `掌握评估：还没掌握，再练一遍第 1 周（最多再练 ${maxRepeats} 遍）` };
  }
  return {
    ...base,
    next: "afterMax",
    reason: `第 1 周已经练了 ${attempt} 遍还没掌握：照规则进第 2 周，之后这一段保留呼吸练习、全程提示和讲解，不再评估`,
    ...(bp.refer ? { refer: bp.refer } : {}),
  };
}

/** 这一段到 `entryIndex` 为止练过的每一遍第 1 周：开始、结束日期和掌握评估的结论（复盘页侧栏列"第几遍"用）。 */
export function week1Passes(ctx: AssessContext, entryIndex: number): { attempt: number; start: string; end: string; mastery: Mastery }[] {
  const seg = segmentsOf(ctx.profile, ctx.manifest).find((s) => s.first <= entryIndex && entryIndex < s.first + s.entries.length);
  if (!seg) return [];
  return passesTo(ctx, seg, entryIndex)
    .map((x, k) => ({ attempt: k + 1, start: x.start, end: addDays(x.start, 6), mastery: masteryOf(ctx, seg, x) }));
}

/**
 * 掌握评估那一周的提示：练习记录里有动作最后一次记的感受是成品写的那一句（"做不到下限或后面几下变形"），
 * 模板写明的那一项（要领）按否算——列出是哪几个动作（练习记录里的动作 ID），网页照这个把那一项锁成否、写原因。
 */
export function masteryLocked(ctx: AssessContext, code: string, start: string): { item: string; feel: string; moves: string[] } | null {
  const mr = masteryRules(ctx.rules);
  const feel = mr?.byProduct[code]?.feel;
  const item = mr?.feel?.blocks;
  if (!feel || !item) return null;
  const moves = Object.entries(lastFeels(ctx, start, addDays(start, 6))).filter(([, v]) => v === feel).map(([k]) => k);
  return moves.length ? { item, feel, moves } : null;
}

/** 这一周是不是培训期的周（有培训期的段的第 1 周），或者用完次数以后保留培训期提示的周。 */
export function trainingWeekOf(ctx: AssessContext, entryIndex: number): { training: boolean; afterMax: boolean; attempt: number } {
  const ss = ctx.profile.segments as SegmentEntry[];
  const e = ss?.[entryIndex];
  const no = { training: false, afterMax: false, attempt: 0 };
  if (!e || !trainingRules(ctx.rules)) return no;
  const seg = segmentsOf(ctx.profile, ctx.manifest).find((s) => s.first <= entryIndex && entryIndex < s.first + s.entries.length);
  if (!seg || seg.entries[0].training !== true || !trainingApplies(ctx.profile, seg)) return no;
  if (e.week === 1) return { training: true, afterMax: false, attempt: passesTo(ctx, seg, entryIndex).length };
  const lastWeek1 = seg.entries.map((x, k) => ({ x, i: seg.first + k })).filter(({ x }) => x.week === 1).pop();
  const d = lastWeek1 ? week1Decision(ctx, lastWeek1.i) : null;
  return d?.next === "afterMax" ? { training: false, afterMax: true, attempt: d.attempt } : no;
}

/**
 * 导出这一段第 `week` 周（这一段最后一次出现的那一项）的课时，培训期的内容要不要带、播放设置照模板 breathCue 的哪一组：
 * 培训期那一周、用完次数以后保留提示的周带（training 组）；有过有结论的培训期（掌握了、或用完次数）照 after 组；从来没有过的照 untrained。
 */
export function trainingExportFor(ctx: AssessContext, week: number): TrainingExport {
  const none: TrainingExport = { keep: false, group: "untrained" };
  if (!trainingRules(ctx.rules, ctx.plans)) return none;
  const ss = (Array.isArray(ctx.profile?.segments) ? ctx.profile.segments : []) as SegmentEntry[];
  if (!ss.length) return none;
  const n = ss[ss.length - 1].n;
  let idx = -1;
  for (let i = ss.length - 1; i >= 0 && ss[i].n === n; i--) if (ss[i].week === week) { idx = i; break; }
  const w = idx >= 0 ? trainingWeekOf(ctx, idx) : null;
  if (w && (w.training || w.afterMax)) return { keep: true, group: "training" };
  const had = trainingHistory(ctx).some((h) => h.outcome === "mastered" || h.outcome === "maxed");
  return { keep: false, group: had ? "after" : "untrained" };
}

// ---------- 掌握评估（第五种评估 kind: "培训"） ----------

/** 这一家族的四项自查（模板原文）。 */
export function masteryItems(rules: RulesData | null | undefined, code: string): MasteryRules["items"] {
  return (masteryRules(rules)?.items ?? []).filter((x) => x.products.includes(code));
}

/** 被评的那一周：档案里 `start` 等于它、有培训期的段的第 1 周那一项。 */
function assessedEntry(ctx: AssessContext, r: Obj): { seg: Seg; index: number } | null {
  const ss = ctx.profile.segments as SegmentEntry[];
  const index = ss.findIndex((e) => e.start === r.start && e.n === r.segment && e.week === 1);
  if (index < 0) return null;
  const seg = segmentsOf(ctx.profile, ctx.manifest).find((s) => s.first <= index && index < s.first + s.entries.length)!;
  return { seg, index };
}

/** 这一周每个动作最后一次记的感受（练习记录按开始时间排）。 */
function lastFeels(ctx: AssessContext, start: string, end: string): Record<string, string> {
  const out: Record<string, string> = {};
  const recs = ctx.sessions
    .map((s) => s.raw as Obj)
    .filter((r) => typeof r?.startedAt === "string")
    .sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
  // 按档案时区算是哪一天（早上 8 点前的课按 UTC 会算到前一天，漏掉这一周第一天早上练的）
  const tz = resolveTimeZone(ctx.timeZone, ctx.profile);
  for (const r of recs) {
    const d = dateInZone(new Date(r.startedAt), tz);
    if (d < start || d > end) continue;
    for (const it of (r.items ?? []) as Obj[]) if (it.skipped !== true && it.setsDone !== 0 && typeof it.feel === "string") out[it.exercise] = it.feel;
  }
  return out;
}

const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** 掌握评估的结论（由命令重算）：必做项全是 1 才算掌握；这一周有动作最后一次记的是"做不到下限或后面几下变形"的，要领那一项按否算。 */
/**
 * 掌握评估的结论。`opts.blocked` 给了就照它（评估那一刻锁成否的项），不照现在的练习记录重算——
 * 核对时用来分清"写错了"和"评估以后才补传的记录改了"。
 */
export function masteryConclusion(ctx: AssessContext, f: AssessFile, opts: { blocked?: string[] } = {}): Obj | null {
  const mr = masteryRules(ctx.rules);
  const r = f.raw;
  const at = assessedEntry(ctx, r);
  if (!mr || !at || !at.seg.code) return null;
  const code = at.seg.code;
  const items = masteryItems(ctx.rules, code);
  const bp = mr.byProduct[code];
  const tests = (Array.isArray(r.tests) ? r.tests : []) as Obj[];
  const valueOf = (id: string) => tests.find((t) => t.id === id)?.value;
  const blocked = new Set<string>(opts.blocked ?? []);
  const feelLine = bp?.feel;
  if (!opts.blocked && feelLine && mr.feel?.blocks) {
    const feels = lastFeels(ctx, r.start, addDays(r.start, 6));
    if (Object.values(feels).includes(feelLine)) blocked.add(mr.feel.blocks);
  }
  const companionOk = !bp?.companion || r.companion === true;
  const mastered = companionOk && items.filter((x) => x.must).every((x) => valueOf(x.id) === 1 && !blocked.has(x.id));
  // 下一步按 4.2 的表（这份评估当成这一周最后一份）
  const withThis = { ...ctx, assessments: [...ctx.assessments.filter((a) => a.name !== f.name), { ...f, raw: { ...r, conclusion: { result: mastered ? "掌握" : "没掌握" } } }] };
  const d = week1Decision(withThis, at.index);
  return {
    result: mastered ? "掌握" : "没掌握",
    next: d?.next === "week2" ? mr.next.mastered : d?.next === "afterMax" ? mr.next.maxReached : mr.next.notMastered,
    attempt: d?.attempt ?? 1,
    ...(blocked.size ? { blocked: [...blocked] } : {}),
  };
}

/** 掌握评估这一份的核对（`checkRecord` 对"培训"走这里）。 */
export function masteryIssues(ctx: AssessContext, f: AssessFile): Issue[] {
  const out: Issue[] = [];
  const err = (path: string, message: string) => out.push({ level: "error", path: `${f.name}${path ? " " + path : ""}`, message });
  const mr = masteryRules(ctx.rules);
  if (!mr) return [{ level: "error", path: f.name, message: "模板还没有掌握评估的规则（rules.json 的 assess.mastery）：先更新模板" }];
  const r = f.raw;
  const at = assessedEntry(ctx, r);
  if (!at) {
    err("start", `被评的那一周对不上：档案里没有第 ${r.segment} 段、${r.start} 开始的第 1 周`);
    return out;
  }
  if (at.seg.entries[0].training !== true || !trainingApplies(ctx.profile, at.seg)) err("start", `第 ${r.segment} 段没有培训期，不做掌握评估`);
  const code = at.seg.code ?? "";
  const items = masteryItems(ctx.rules, code);
  const tests = (Array.isArray(r.tests) ? r.tests : []) as Obj[];
  const ids = items.map((x) => x.id);
  tests.forEach((t, i) => {
    if (!ids.includes(t.id)) err(`tests[${i}]`, `自查项「${t.id}」不属于这份成品（只有 ${ids.join("、")}）`);
    if (t.value !== 0 && t.value !== 1) err(`tests[${i}].value`, "掌握评估每项只记是（1）/ 否（0）");
    const extra = Object.keys(t).filter((k) => k !== "id" && k !== "value");
    if (extra.length) err(`tests[${i}]`, `掌握评估每项只记 id、value，多了 ${extra.join("、")}`);
  });
  for (const id of ids) if (!tests.some((t) => t.id === id)) err("tests", `少了自查项「${id}」：四项都要逐项答是 / 否`);
  if (typeof r.date === "string" && r.date < addDays(r.start, 6)) err("date", `掌握评估在这一周的周末复盘时做（${addDays(r.start, 6)} 起）`);
  // 已经往后走了（下一项排上了）还补做这一遍的评估：最晚到下一周结束（不然用完次数照 afterMax 进了第 2 周以后，补一份"掌握"就撤掉了培训期提示）
  const next = (ctx.profile.segments as SegmentEntry[])[at.index + 1];
  // 仅豁免追加所致的日期上限。已核实的暂停期间原件和直接接续前原件分别核对，正文不能自证。
  const original = (ctx.profile.segments as SegmentEntry[])[at.index];
  const retained = next && r.date <= next.start && (
    (f.pausedBeforeResume === true && ctx.pausedWeekStarts?.includes(r.start)) ||
    (f.beforeResume === true && ctx.assessments.includes(f) && (r.product === undefined || r.product === original.product) &&
      next.n === original.n && next.product === original.product && directResume(original, next.start, ctx))
  );
  if (next && !retained && typeof r.date === "string" && r.date > addDays(r.start, 13)) err("date", `这一周之后已经排了下一周：掌握评估最晚 ${addDays(r.start, 13)} 做，之后不能补`);
  const bp = mr.byProduct[code];
  if (bp?.companion && r.companion !== true) err("companion", "65 岁以上的掌握评估要家人在场（没有家人在场的按没做评估算）");
  for (const k of ["body", "base", "prereqs", "fallRisk", "goal", "reasons"]) if (r[k] !== undefined) err(k, `掌握评估只记四项是 / 否、被评的那一周和日期，不记 ${k}`);
  return out;
}

// ---------- 档案核对 ----------

/** `profile check`：每段第一项的 `training` 照规则重放；第 1 周照 4.2 的表放行。 */
export function trainingIssues(ctx: AssessContext): Issue[] {
  const out: Issue[] = [];
  const err = (path: string, message: string) => out.push({ level: "error", path: `档案.json ${path}`, message });
  const p = ctx.profile;
  if (p.trainingSince !== undefined && !(typeof p.trainingSince === "string" && DATE.test(p.trainingSince))) err("trainingSince", "trainingSince 是日期 YYYY-MM-DD（这天以后开始的段判定培训期）");
  const ss = (Array.isArray(p.segments) ? p.segments : []) as SegmentEntry[];
  // 截止点只能是建档那天，或者旧档案第一次开新段那一段的开始日期——不能挪到以后（挪了新手就跳过了培训期）
  if (typeof p.trainingSince === "string" && DATE.test(p.trainingSince) && p.trainingSince !== p.startDate && !ss.some((e, i) => e.start === p.trainingSince && (i === 0 || ss[i - 1].n !== e.n))) {
    err("trainingSince", `trainingSince 只能是建档那天（${p.startDate ?? "startDate"}）或者某一段开始的那天，现在是 ${p.trainingSince}`);
  }
  if (p.trainingSince === undefined && ss.some((e) => typeof e.training === "boolean")) err("trainingSince", "档案里有段写了有没有培训期（training），却没有 trainingSince：培训期判定的截止点不能删");
  // 不是建档那天的截止点：只有旧档案第一次开新段才会这样（那一段按没有培训期）。从数据上分不出是不是手改的，提醒一句
  if (typeof p.trainingSince === "string" && typeof p.startDate === "string" && p.trainingSince !== p.startDate) {
    out.push({ level: "warning", path: "档案.json trainingSince", message: `培训期截止点（${p.trainingSince}）不是建档那天（${p.startDate}）：只有阶段 9 以前建的档案第一次开新段才会这样；不是的话照建档那天改回来，不然那一段起的培训期判定会被跳过` });
  }
  ss.forEach((e, i) => {
    if (e.training !== undefined && typeof e.training !== "boolean") err(`segments[${i}].training`, "training 是 true / false（这一段有没有培训期）");
  });
  const segs = segmentsOf(p, ctx.manifest);
  if (!trainingRules(ctx.rules, ctx.plans)) {
    if (segs.some((s) => s.entries[0].training === true)) out.push({ level: "warning", path: "档案.json segments", message: "档案里有培训期，模板还没有培训期的规则：先更新模板（这时按没有培训期核对）" });
    return out;
  }
  segs.forEach((seg, k) => {
    for (const [j, e] of seg.entries.entries()) if (j > 0 && e.training !== undefined) err(`segments[${seg.first + j}].training`, "training 只写在一段的第一项（开这一段时判定一次）");
    if (!trainingApplies(p, seg)) {
      if (seg.entries[0].training === true) err(`segments[${seg.first}].training`, "这一段开始时档案还没有培训期（trainingSince 之前，或者是旧档案第一次开新段的那一段）：按没有培训期");
      return;
    }
    const { rule, result } = trainingRule(ctx, k);
    const on = seg.entries[0].training;
    if (typeof on !== "boolean") err(`segments[${seg.first}].training`, `这一段要写有没有培训期（规则：${rule}，${result === "required" ? "一定有" : result === "choose" ? "本人选" : "没有"}）`);
    else if (result === "required" && !on) err(`segments[${seg.first}].training`, `这一段一定有培训期（规则 ${rule}）`);
    else if (result === "none" && on) err(`segments[${seg.first}].training`, `这一段没有培训期（规则 ${rule}）`);
    // 第 1 周往第 2 周走：照放行表
    for (let j = 0; j + 1 < seg.entries.length; j++) {
      const cur = seg.entries[j];
      const nxt = seg.entries[j + 1];
      if (cur.week !== 1) continue;
      if (pausedWithoutTraining(ctx, cur)) {
        if (nxt.week !== cur.week) err(`segments[${seg.first + j + 1}]`, "暂停期间没有正式训练，恢复时应保留培训周次");
        continue;
      }
      const d = week1Decision(ctx, seg.first + j);
      if (nxt.week >= 2 && d && d.next === "repeat") err(`segments[${seg.first + j + 1}]`, `培训期第 ${d.attempt} 遍之后不能进第 ${nxt.week} 周：${d.reason}`);
      // 用完次数（第 1 周最多练 1 + maxRepeats 遍）：只能照 afterMax 进第 2 周，不能再练第 1 周（有不适的那一遍照旧只能重来）
      if (nxt.week === 1 && d && d.next === "afterMax" && weekGapEvidence(ctx, seg.first + j)?.restricted) continue;
      if (nxt.week === 1 && d && d.next === "afterMax") err(`segments[${seg.first + j + 1}]`, `培训期第 1 周已经练了 ${d.attempt} 遍（最多 ${1 + d.maxRepeats} 遍）：照规则进第 2 周，保留培训期提示，不能再练第 1 周`);
    }
  });
  return out;
}
