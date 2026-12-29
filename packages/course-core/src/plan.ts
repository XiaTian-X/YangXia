// 训练单（模板 dist/data/plans.json，yangxia.plans/1）和规则参数（rules.json，yangxia.rules/1）：
// - exportCourse：按档案（成品、段、周、进度、条件、器材）把某一天导出成课程，agent 只选哪一天，不填数字；
// - checkPlanCourse：用同一份档案重新导出一遍，和课程逐项比对（"和训练单 + 档案进度逐项核对"）。
// 训练单和成品正文的一致性由模板仓库的 check.py 保证（表格独立推一遍比对、原句逐字核对、漏转核对）。
import { courseLabel, isLessonProduct, lessonDayText, matchesLessonCatalog, recordedTitle, type LessonCatalog } from "./lesson-label.ts";
import { COURSE_VARIANTS, gymSlotForMove, gymSlotSwap, isTeenSafetyReady, type VariantRule } from "./day.ts";
import type { Manifest, ManifestExercise } from "./manifest.ts";
import { breathFloor } from "./settings.ts";
import { followOfPart, splitUnits, standEstimate } from "./split.ts";
import type { Block, Coaching, Course, CourseCues, CourseItem, Issue, Tempo } from "./types.ts";

export const PLANS_FORMAT = "yangxia.plans/1";
export const RULES_FORMAT = "yangxia.rules/1";

export interface Reps {
  min: number;
  max: number;
  unit: "reps" | "seconds";
}
export type Trim =
  | { kind: "keep" | "skip" | "add-if-time" | "choose" }
  | { kind: "cut-if-late"; n: number }
  | { kind: "rotate"; unit: "session" | "week"; group: string };

export interface PlanRow {
  balance?: Record<string, string>;
  manualStand?: true;
  cardio?: true;
  /** 原文没有固定停顿秒数，保留手动卡。 */
  manualAlternate?: true;
  /** 兼容旧导出器，带交替标记的行仍保留 export.ok=false。次数按每侧。 */
  alternate?: CourseItem["alternate"];
  segments: string[];
  weeks: number[];
  day: string;
  block: "sets" | "circuit";
  order: number;
  moves: string[];
  sets: number | null;
  reps: Reps | null;
  reps_from: "progress" | "week" | null;
  levels: number[] | null;
  rest: number | null;
  condition: { name: string; value: boolean } | null;
  trim: Trim;
  export: { ok: true } | { ok: false; reason: string };
  quotes: { section: string; text: string }[];
  note: string;
  /** 标准段每一周的出处原文（组数、次数、休息摘自正文哪几句）。 */
  evidence?: Record<string, string[]>;
  /** 这个位置在正文里写的呼吸节奏（D 日循环用循环那里的）。 */
  breathing?: string;
  /** 健身房稳定期：这一行走双进阶（周表定次数的主项；原文的例外动作没有）。 */
  double?: boolean;
}

export interface LadderLevel {
  level: number;
  name: string;
  exercise: string;
  start: boolean;
  /** 第 1 段（这一轮）这份成品能不能用。 */
  usable: boolean;
  /** 以后几段才能用：{成品代码: 从第几段起}。 */
  later?: Record<string, number>;
  export: { ok: true } | { ok: false; reason: string };
  tempo: { down?: number; bottom?: number; top?: number };
}

export interface ProductPlan {
  lessonCatalog?: LessonCatalog;
  sourceWeeks?: number[];
  code: string;
  age: string;
  venue: string;
  segments: Record<string, { days: string[]; daysByWeek?: Record<string, string[]> }>;
  rows: PlanRow[];
  ladders: Record<string, LadderLevel[]>;
  /** 起始 / 稳定（v4 阶段 3）。稳定期成品的 code 是家族代码（和起始期成品一样），rows 的段型是"稳定"、周次 1–12。 */
  phase?: string;
  /** 稳定期成品：同一家族的起始期成品名。 */
  base?: string | null;
  /** 阶段 9：每个进跟练的动作一张要领卡（阶梯里两级以上共用一个动作 ID 的，按 levels 换做法）。 */
  cues?: Record<string, PlanCue>;
}

export interface PlanCue {
  name: string;
  how: string;
  points: string;
  errors: string;
  force: string;
  levels?: { ladder: string; level: number; name: string; how: string; from?: number }[];
}

export interface PlansData {
  format: string;
  version: string;
  products: Record<string, ProductPlan>;
}

export interface RulesData {
  readiness?: { version: number; byProduct: Record<string, import('./day.ts').ReadinessSpec> };
  externalMoves?: import('./day.ts').ExternalMove[];
  format: string;
  conditions: Record<string, { ask: string; products: string[]; default: boolean; text: boolean; per_session?: boolean; note: string }>;
  progress: { rule: string; products: string[]; value: { min: number; max: number } | null | string; note: string }[];
  slowdown: { products: string[]; weeks: number[]; moves: string[] | null; down: number; circuits: boolean }[];
  /** 稳定期参数和周期末规则（v4 阶段 3）。 */
  stable?: {
    cycleWeeks: number;
    roundWeeks: number;
    params: { name: string; products: string[]; value: string; number?: number; note: string }[];
    nextCycle: { products?: string[]; order: number; when: { kind: string }[]; result: string; next: { phase: string; type?: string; hold?: boolean }; quotes: { section: string; text: string }[]; note: string }[];
    /** 65 岁以上稳定期的加项（v4 阶段 6b，设计值 A65_ADD_ONE）：训练单不动，导出时按这张表改次数上限、组数。 */
    addOns?: AddOnDef[];
  };
  /** 每一轮哪几周稳态、哪几周间歇。 */
  cardio?: { products: string[]; phase?: string; weeks: number[]; mode: string; duration?: string; when: string; quotes: { section: string; text: string }[]; note: string }[];
  /** 由两项条件合起来的组合条件。 */
  derivedConditions?: { name: string; all: { name: string; value: boolean }[] }[];
  /** 动作示意动图（v4 阶段 7）：共用图的级、条件变体登记了才显示；skip 的动作不生成动图。 */
  motion?: {
    levels: { family: string; ladder: string; level: number; name: string; clip: string }[];
    variants: { family: string; exercise: string; condition: string; value: boolean }[];
    skip: string[];
    /** 这个家族不显示这个动作的动图（图上的做法不是这个家族起步时的做法）。 */
    hide?: { family: string; exercise: string }[];
  };
}

export interface AddOnDef {
  products: string[];
  id: string;
  move: string;
  kind: "repsMax" | "sets" | "follow";
  number?: number;
  group?: string;
  requires?: { name: string; value: boolean };
  requiresEachTime?: string;
  quotes: { section: string; text: string }[];
  note: string;
}

/** 这个家族的加项定义（没有的返回空）。 */
export const addOnDefs = (rules: RulesData | null | undefined, code: string): AddOnDef[] => (rules?.stable?.addOns ?? []).filter((a) => a.products.includes(code));

/**
 * 只看档案就能重放的加项（某一天以前）：addOnLog 的"加""减"按日期走；回到起始期（或换了家族）的那一段一开始就清零。
 * 医生同意失效、看完医生回来清零要看评估记录，见 senior.ts 的 activeAddOns。
 */
export function addOnsFromLog(profile: Obj, date: string): string[] {
  const ss = (profile.segments ?? []) as Obj[];
  const log = (Array.isArray(profile.addOnLog) ? profile.addOnLog : []).filter((e: Obj) => typeof e?.date === "string" && e.date <= date);
  const clears = ss.filter((s) => typeof s.start === "string" && s.start <= date && s.phase !== "稳定").map((s) => s.start as string);
  // 同一天先处理换段清零，再按日志顺序回放，和 addOnIssues 核对每条之前的状态一致。
  const evs = [...clears.map((d) => ({ d, k: 0, item: "" })), ...log.map((e: Obj) => ({ d: e.date as string, k: e.action === "减" ? 2 : 1, item: e.item as string }))]
    .sort((a, b) => (a.d < b.d ? -1 : a.d > b.d ? 1 : 0));
  const on = new Set<string>();
  for (const e of evs) {
    if (e.k === 0) on.clear();
    else if (e.k === 1) on.add(e.item);
    else on.delete(e.item);
  }
  return [...on];
}

/** 按加项改训练单这一行（只改次数上限、组数；训练单本身不动）。 */
export function withAddOns(r: PlanRow, defs: AddOnDef[], active: string[]): PlanRow {
  let x = r;
  for (const d of defs) {
    if (!active.includes(d.id) || !r.moves.includes(d.move) || typeof d.number !== "number") continue;
    if (d.kind === "repsMax" && x.reps) x = { ...x, reps: { ...x.reps, max: d.number } };
    if (d.kind === "sets" && x.block === "sets") x = { ...x, sets: d.number };
  }
  return x;
}

export const ROUND_WEEKS = 4;
/** 一段最多几周：起始期 4，稳定期 12（一个周期）。 */
export const maxWeek = (phase: string | undefined, rules?: RulesData | null) => (phase === "稳定" ? rules?.stable?.cycleWeeks ?? 12 : 4);
/** 这一周是这一轮的第几周（稳定期每 4 周一轮；起始期就是周次本身）。 */
export const roundWeek = (week: number) => ((week - 1) % ROUND_WEEKS) + 1;
/** 训练单里的段型：稳定期的段取"稳定"行，起始期按档案的段型（标准 / 减量）。 */
export const planType = (seg: { phase?: string; type?: string }) => (seg.phase === "稳定" ? "稳定" : seg.type ?? "标准");
/** 稳定期参数（按家族代码取）。 */
export function stableParam(rules: RulesData | null | undefined, code: string, name: string): { value: string; number?: number } | undefined {
  return rules?.stable?.params.find((x) => x.name === name && x.products.includes(code));
}

/**
 * 稳定期"习惯达标周数"：值写一个数（每个打卡项都是它），或者按打卡项写（"散步 9、放松 7"）。
 * 返回这个打卡项要达标几周（没登记的返回 undefined）。
 */
export function habitPassWeeks(rules: RulesData | null | undefined, code: string, habit: string): number | undefined {
  const p = stableParam(rules, code, "习惯达标周数");
  if (!p) return undefined;
  if (typeof p.number === "number") return p.number;
  for (const part of p.value.split("、")) {
    const m = /^(.+?)\s*(\d+)$/.exec(part.trim());
    if (m && m[1] === habit) return Number(m[2]);
  }
  return undefined;
}

type Obj = Record<string, any>;

/** 档案最后一段：成品、段型、第几段、第几周。 */
export function currentSegment(profile: Obj): { product: string; type: string; n: number; week: number; phase: string } | null {
  const segs = profile?.segments;
  if (!Array.isArray(segs) || !segs.length) return null;
  const s = segs[segs.length - 1] ?? {};
  return { product: s.product ?? profile.product, type: s.type ?? "标准", n: s.n ?? 1, week: s.week ?? 1, phase: s.phase ?? "起始" };
}

/** 只有原题恰好答过一次且明确答否，才可继续核对其他陪护方式。 */
export function requiresFamily(answers: unknown, question?: string): boolean {
  const found = question && Array.isArray(answers) ? answers.filter(x => x?.item === question) : [];
  return found.length !== 1 || found[0].answer !== "否";
}

/** 条件取值：档案记了就用档案的，没记按规则层的"没确认时"。 */
export function conditionValue(rules: RulesData, profile: Obj, name: string): boolean {
  // 组合条件（如"高血压没问过医生"）：每一项都成立才成立，各项没确认时按各自的"没确认时"
  const d = rules.derivedConditions?.find((x) => x.name === name);
  if (d) return d.all.every((part) => conditionValue(rules, profile, part.name) === part.value);
  const v = profile?.conditions?.[name];
  const c = rules.conditions[name];
  // 没记的按规则层的"没确认时"；规则层也没有这个条件的，取正文以外的那一边（保守）
  return typeof v === "boolean" ? v : c ? c.default : true;
}

/** 这一段（第 n 段）、这一周允许的难度级：第 1 段按训练单这一行的"级"；第 2 段起按阶梯表"成品 + 以后"放开（成品："下一轮第 1 周直接用最后定下的级"）。 */
export function allowedLevels(p: ProductPlan, row: PlanRow | null, round: number, rules?: RulesData): Set<number> {
  const out = new Set<number>();
  // 条件变体（不是正文那一边）写的级是上限，哪一轮都生效（如骨质疏松：单腿硬拉只到扶墙那一级）
  const c = row?.condition;
  const variant = !!c && !!rules && rules.conditions[c.name] && c.value !== rules.conditions[c.name].text;
  for (const mv of row?.moves ?? []) {
    const ladder = p.ladders[mv];
    if (!ladder) continue;
    for (const lv of ladder) {
      const later = lv.later?.[p.code];
      const ok = round <= 1 ? lv.usable && (row?.levels ?? []).includes(lv.level) : lv.usable || (later !== undefined && later <= round);
      if (ok && (!variant || (row?.levels ?? []).includes(lv.level))) out.add(lv.level);
    }
  }
  return out;
}

/**
 * 第几轮 = 同一个年龄段里已经练完的 4 周轮数 + 1：
 * - 起始期的段练到第 4 周算一轮（换成品、没练满 4 周就新开的段不算：
 *   "下一轮才用"的级、40–64 岁推迟的升级要真的练完一轮）；
 * - 稳定期的段每满 4 周算一轮（被提前截断的只算练满的 4 周）；正在进行的稳定段，前面练完的 4 周也算。
 * 直接进稳定期的人从第 1 轮起；从起始期升上来的人，稳定期第 1–4 周至少是第 2 轮。
 */
export function roundOf(profile: Obj, plans: PlansData, index?: number): number {
  const ss: Obj[] = Array.isArray(profile?.segments) ? profile.segments : [];
  if (!ss.length) return 1;
  const i = index ?? ss.length - 1;
  const age = plans.products[ss[i].product]?.age;
  const lastOf = new Map<number, Obj>();
  for (let k = 0; k < i; k++) if (ss[k].n < ss[i].n) lastOf.set(ss[k].n, ss[k]);
  let rounds = 0;
  for (const e of lastOf.values()) {
    if (plans.products[e.product]?.age !== age) continue;
    rounds += e.phase === "稳定" ? Math.floor(e.week / ROUND_WEEKS) : e.week === 4 ? 1 : 0;
  }
  if (ss[i].phase === "稳定") rounds += Math.floor((ss[i].week - 1) / ROUND_WEEKS);
  return 1 + rounds;
}



/** 减量轮换按处方周次取当天字母。重练同一周不前移，缺周次不回落到全部训练日。 */
export function planDays(p: ProductPlan, type: string, week: number): string[] {
  const segment = p.segments[type];
  if (!segment) return [];
  return segment.daysByWeek ? (segment.daysByWeek[String(week)] ?? []).filter(d => segment.days.includes(d)) : segment.days;
}

/** 某一段、某一周、某一天的训练单行（条件按档案选好一边），按顺序。 */
export function dayRows(p: ProductPlan, rules: RulesData, profile: Obj, type: string, week: number, day: string): PlanRow[] {
  if (p.segments[type]?.daysByWeek && !planDays(p, type, week).includes(day)) return [];
  return p.rows
    .filter((r) => r.segments.includes(type) && r.weeks.includes(week) && r.day === day)
    .filter((r) => !r.condition || conditionValue(rules, profile, r.condition.name) === r.condition.value)
    .sort((a, b) => Number(a.block === "circuit") - Number(b.block === "circuit") || a.order - b.order);
}

/** 这个动作（或阶梯）在这一周的处方行（次数来源是"进度"的那一行），用来查次数区间、允许的级。 */
export function progressRow(p: ProductPlan, rules: RulesData, profile: Obj, type: string, week: number, move: string, addOns?: string[]): PlanRow | null {
  const rows = p.rows.filter((r) => r.segments.includes(type) && r.weeks.includes(week) && r.moves.includes(move)
    && (!r.condition || conditionValue(rules, profile, r.condition.name) === r.condition.value));
  const row = rows.find((r) => r.reps_from === "progress" && r.reps) ?? rows.find((r) => r.reps) ?? null;
  // 65 岁以上稳定期：加项的次数上限（addOns 不传的按"加过就放行"，个人进度里留着的次数不算错，导出时再截）
  const defs = type === "稳定" ? addOnDefs(rules, p.code) : [];
  if (!row || !defs.length) return row;
  const on = addOns ?? (Array.isArray(profile.addOnLog) ? profile.addOnLog.filter((e: Obj) => e?.action === "加").map((e: Obj) => e.item) : []);
  return withAddOns(row, defs, on);
}

/** 起始级：阶梯表里这份成品标了"起始"的那一级。 */
/**
 * 练完页哪几个动作（按展开后的 itemIndex）能标"升了级做不到，当场退回上一级"：这个动作在难度阶梯上，
 * 而且档案现在用的不是最低一级（退回是降回上一级，最低一级没有可退的）。课程里不写难度级，由这里按训练单和档案算。
 */
export function revertibleItems(plans: PlansData, profile: Obj, course: Course): number[] {
  const ladders = plans.products[course.source.product]?.ladders ?? {};
  const progress = (profile?.progress ?? {}) as Record<string, { level?: number }>;
  const out: number[] = [];
  course.blocks.flatMap((b) => b.items).forEach((it, i) => {
    for (const [move, ladder] of Object.entries(ladders)) {
      if (!ladder.some((l) => l.exercise === it.exercise)) continue;
      const level = Number.isInteger(progress[move]?.level) ? progress[move].level! : startLevel(ladder);
      if (level > Math.min(...ladder.map((l) => l.level))) out.push(i);
      break;
    }
  });
  return out;
}

export function startLevel(ladder: LadderLevel[]): number {
  return ladder.find((l) => l.start && l.usable)?.level ?? 1;
}

/** 规则层的某条进度规则对这份成品的取值（找级周、升级周……）；没写返回 undefined，写了"无"返回 null。 */
export function ruleValue(rules: RulesData, code: string, rule: string): { min: number; max: number } | null | undefined {
  const r = rules.progress.find((x) => x.rule === rule && x.products.includes(code));
  if (!r) return undefined;
  return typeof r.value === "object" ? r.value : null;
}

const plain = (s: string) => s.replace(/\*\*/g, "").replace(/\s+/g, " ").trim();
const DOWN = /放下|下放|下沉|下蹲|蹲下|往回|放回|送回|伸回|降回|坐下|往下|慢慢放|靠近|弯曲|屈肘|屈膝/;

/**
 * 从"呼吸节奏"原文读出平时的节奏：发力时呼气（up）、还原时吸气（down），"停 N 秒"是停顿（发力后是 top，下放后是 bottom）。
 * 读不出发力和下放各几秒就返回 null（课程不写节奏，编排器用默认节奏）。
 */
export function baseTempo(breathing: string): Tempo | null {
  // 括号里写着周次、"那一级"、"进阶"的是有条件的写法，不算平时的节奏；"（约 2 秒）"这类照常读
  const first = plain(breathing).replace(/（[^（）]*）|\([^()]*\)/g, (s) => (/周|级|进阶/.test(s) ? "" : s)).split(/[。；;]/)[0] ?? "";
  const segs = first.split("→").map((seg, i) => {
    const m = seg.match(/(\d+(?:\.\d+)?)(?:\s*[–-]\s*\d+(?:\.\d+)?)?\s*秒/);
    const sec = m ? Number(m[1]) : /半秒/.test(seg) ? 0.5 : null;
    return { i, seg, sec, hold: /停/.test(seg.replace(/不停|别把气停住/g, "")) };
  });
  // 发力：第一个"呼气"且写了秒数的一段；还原：第一个"吸气"、写了秒数、说的是往下 / 往回的一段（没有就取第一个吸气的一段）
  const up = segs.find((x) => !x.hold && x.sec !== null && /呼气/.test(x.seg));
  const inhale = segs.filter((x) => !x.hold && x.sec !== null && /吸气/.test(x.seg));
  const down = inhale.find((x) => DOWN.test(x.seg)) ?? inhale[0];
  if (!up || !down) return null;
  const t: Tempo = { start: up.i < down.i ? "up" : "down", up: up.sec!, down: down.sec! };
  for (const h of segs.filter((x) => x.hold && x.sec !== null)) {
    // 停顿跟在哪一段后面：发力之后是顶点停，还原之后是底部停
    const prev: { i: number } | undefined = [up, down].filter((x) => x.i < h.i).sort((a, b) => b.i - a.i)[0];
    if (prev === up && t.top === undefined) t.top = h.sec!;
    else if (prev === down && t.bottom === undefined) t.bottom = h.sec!;
  }
  const ok = (v: number | undefined) => v === undefined || (v >= 0.5 && v <= 10 && Number.isInteger(v * 2));
  return ok(t.up) && ok(t.down) && ok(t.top) && ok(t.bottom) ? t : null;
}

/** "进跟练"的动作：训练单标了可导出，并且读得出呼吸节奏（或者是计时动作）。标了可导出却落到这条原因，算模板的错（全量测试会拦）。 */
export const NO_TEMPO_REASON = "呼吸节奏原文没写发力、下放各几秒，课程格式要写节奏，照成品做";

export interface ExportInput {
  cardioAdvice?: string;
  variant?: string;
  plans: PlansData;
  rules: RulesData;
  manifest: Manifest;
  profile: Obj;
  week: number;
  day: string;
  /** 轮换组这一次做哪一个：{组名: 动作}。不写按规则算（每周轮换按周次，每次轮换按 sessionsDone）。 */
  picks?: Record<string, string>;
  /** 这一段里这一天已经练过几次（每次轮换用）。 */
  sessionsDone?: number;
  /** 真实档案按轮换组最后实际完成的动作取下一项。第一周两项都做，不参与轮换。 */
  lastRotation?: Record<string, string>;
  /** 课程 id（不写按成品、周、日生成）。 */
  id?: string;
  /** 半量（中断、生病回来的第一次，设计值 HALF）：每个动作组数、循环轮数减半向上取整，次数、秒数、休息不变。 */
  half?: boolean;
  /** 65 岁以上稳定期这一周有效的加项（命令按档案和评估算好传进来；不传的只按 addOnLog 重放）。 */
  addOns?: string[];
  /**
   * 阶段 9 培训期（命令按档案和评估算好传进来，见 training.ts 的 trainingExportFor）：keep 是这一周带培训期的内容
   * （培训期那一周，或者用完次数以后保留提示的周）；group 是播放设置照模板 breathCue 的哪一组。不传按没有培训期。
   */
  training?: TrainingExport;
}

export interface TrainingExport {
  keep: boolean;
  group: "training" | "after" | "untrained";
}

export interface ExportResult {
  /** 这一天的整节课（拆成几部分时是拆之前的那一份，只给核对用）。 */
  course: Course | null;
  /** 估算超过模板上限、拆成几部分时的每一部分（要当天练完，只算一次训练）；不拆为 null。 */
  parts?: Course[] | null;
  /** 这一天照成品做、不在课程里的项（缺节奏、有氧、原文有歧义……）。 */
  follow: { name: string; reason: string; at?: number; cardio?: true }[];
  /** 本周不做、有时间可以加、时间不够先砍。 */
  notes: string[];
  /** 每次练之前要确认的条件（规则层 per_session）；notes 里同时有一句给命令行看的话（checkNote）。 */
  checks?: ConditionCheck[];
  support?: { ask: string; hint: string };
  /** 交付时按整课动作下标分到各部分，不改变语音时间轴。 */
  levelCards?: { at: number; key: string; title: string; text: string }[];
  issues: Issue[];
}

/** 每次练之前确认的一个条件：问句（规则层原话）、档案记的是什么、当天不一样时换哪一项的做法。 */
export interface ConditionCheck {
  condition: string;
  ask: string;
  /** 档案记的：true 是、false 否、null 没确认（按保守版本导出）。 */
  recorded: boolean | null;
  /** 没确认时按哪一边导出（规则层的"没确认时"，保守的那一边）。 */
  conservative: boolean;
  move: string;
}

/** 命令行导出时这一条确认写进 notes 的那句话。 */
export function checkNote(c: ConditionCheck): string {
  return `每次练之前确认：${c.ask}？档案记的是${c.recorded === null ? "没确认（按保守版本）" : c.recorded ? "是" : "否"}；当天不一样就照成品原文换做法（${c.move}）`;
}

/**
 * 这一项用哪段动作示意动图；没有合适的返回 null（课程不写 figure，画面不显示）。
 * 不是正文那一边的条件行、多级共用一张图的级，都要在模板 rules/动作示意.md 登记过才显示。
 */
export function figureFor(rules: RulesData, code: string, ex: ManifestExercise, move: string, lv: LadderLevel | null, ladder: LadderLevel[] | null, row: Pick<PlanRow, "condition">): string | null {
  const m = rules.motion;
  if (!m || m.hide?.some((h) => h.family === code && h.exercise === ex.id)) return null;
  const c = row.condition;
  if (c && c.value !== rules.conditions[c.name]?.text &&
      !m.variants.some((v) => v.family === code && v.exercise === ex.id && v.condition === c.name && v.value === c.value)) return null;
  const hit = lv && ladder ? m.levels.find((x) => x.family === code && x.ladder === move && x.level === lv.level && x.name === lv.name) : null;
  if (hit) return hit.clip;
  if (m.skip.includes(ex.id)) return null;
  return lv && ladder && ladder.filter((l) => l.exercise === lv.exercise).length >= 2 ? null : ex.figure;
}

function exName(ex: ManifestExercise, lv: LadderLevel | null, ladder: LadderLevel[] | null): string {
  if (!lv || !ladder || lv.level === startLevel(ladder) || ladder.filter((l) => l.exercise === lv.exercise).length <= 1) return ex.short;
  const full = `${ex.short}·${lv.name}`;
  return full.length <= 24 ? full : ex.short;
}

/** 成人划船没有适用支撑时允许略过，不能把其他器材任选行也变成可跳过。 */
export function mayOmitRow(p: ProductPlan, r: PlanRow): boolean {
  return ["a18", "a40"].includes(p.age) && r.trim.kind === "choose" && r.moves.includes("table-row")
    && (r.moves.includes("door-row") || r.moves.includes("（门框划船）"));
}

/** 器材按档案里的优先次序选。无支撑也是一个明确选择，不能越过它去找第二项。 */
function rowChoice(p: ProductPlan, row: PlanRow, profile: Obj): string | undefined {
  const choices: string[] = Array.isArray(profile.choices) ? profile.choices : [];
  return choices.find(c => row.moves.includes(c) || (c === "no-row-support" && mayOmitRow(p, row)));
}

/** 复盘和调进度只列普通课实际选用的动作。低杠独立核对，不能从旧档选择推定。 */
export function ordinaryChoice(p: ProductPlan, row: PlanRow, profile: Obj, rules: RulesData): string | undefined {
  if (row.condition && conditionValue(rules, profile, row.condition.name) !== row.condition.value) return;
  if (row.trim.kind !== "choose") return row.moves[0];
  const chosen = rowChoice(p, row, profile);
  return chosen === "a13-bar-row" || chosen === "no-row-support" ? undefined : chosen;
}

/** 这两项没有可借用的 D 日处方。只替换已排定的原位，按它的当周下限独立核对。 */
function gymSlotRows(v: VariantRule, rows: PlanRow[], p: ProductPlan, type: string, input: ExportInput): PlanRow[] | null {
  const slot = gymSlotSwap(v.id);
  const { day, week, manifest, rules, profile } = input;
  const product = currentSegment(profile)!.product;
  const spec = rules.readiness?.byProduct[product];
  const prod = manifest.products.find(x => x.name === product);
  if (!["a18", "a40"].includes(p.age) || p.venue !== "gym" || p.code !== p.age + "·gym" ||
      prod?.age !== p.age || prod.venue !== p.venue || spec?.age !== p.age || spec.venue !== p.venue ||
      !spec.questions?.length || spec.variants.filter(x => x.id === v.id).length !== 1) return null;
  if (p.phase === "稳定" ? type !== "稳定" : type !== "标准" && type !== "减量") return null;
  if (!slot || day !== slot.day || v.day !== day || v.order !== slot.order || v.kind !== "swap" ||
      v.from !== slot.from || v.to !== slot.to || v.toDay !== undefined || v.toOrder !== undefined ||
      v.levelsDown !== undefined || v.setsLess !== undefined || v.take !== undefined ||
      input.training?.group === "training" || Object.keys(input.picks ?? {}).length) return null;

  const source = rows.find(r => r.order === slot.order);
  const dose = v.byWeek?.[week];
  if (!source || rows.some(r => r.moves.includes(slot.to) || (r !== source && (r.order === slot.order || r.moves.includes(slot.from)))) ||
      source.moves.length !== 1 || source.moves[0] !== slot.from || !source.export.ok || source.block !== "sets" ||
      source.trim.kind !== "keep" || source.levels || source.condition || !source.breathing || !baseTempo(source.breathing) ||
      !dose || !source.sets || !source.rest || !source.reps?.min || source.reps.unit !== "reps" ||
      dose.sets !== source.sets || dose.rest !== source.rest || dose.reps !== source.reps.min) return null;

  const ex = manifest.exercises.find(e => e.id === slot.to);
  const use = ex?.used_in.find(u => u.product === product);
  const { prescription, breathing, checks } = v;
  if (!ex || !ex.used.includes(p.code) || ex.mode !== "reps" || ex.per_side || ex.figure !== slot.to ||
      p.cues?.[slot.to]?.name !== ex.name || !v.label?.includes(ex.name) ||
      !prescription || prescription.length > 200 || use?.prescription !== prescription ||
      !breathing || breathing.length > 200 || use.breathing !== breathing ||
      !Array.isArray(checks) || checks.length !== 4 || new Set(checks).size !== checks.length ||
      !Array.isArray(v.evidence) || ![prescription, breathing, ...checks].every(q => typeof q === "string" && q.trim() && v.evidence.includes(q))) return null;
  const tempo = baseTempo(breathing);
  if (!tempo || tempo.start !== "up" || tempo.up !== 1 || tempo.down !== 2 || tempo.top || tempo.bottom) return null;

  return rows.map(r => r === source ? {
    ...r, moves: [slot.to], reps: { min: dose.reps, max: dose.reps, unit: "reps" }, reps_from: "week", double: false,
    breathing, evidence: { [week]: [prescription, breathing] }, quotes: [],
  } : r);
}

/** 派生只改模板有明确依据的行。计入前几项时保留纯文字位置，不能自动用后面的动作凑数。 */
function variantRows(v: VariantRule, rows: PlanRow[], p: ProductPlan, type: string, input: ExportInput): PlanRow[] | null {
  const { profile, rules, week, day } = input;
  if (!COURSE_VARIANTS.some(id => id === v.id) || !v.evidence?.length || input.half || input.training?.keep || (v.day && v.day !== day)) return null;
  const active = rows.filter(r => r.trim.kind !== "skip" && r.trim.kind !== "add-if-time");
  if (v.id === "hot") {
    // 先保留本周原行。条件筛选、轮换和器材选择完成后再减少实际动作的组数。
    const spec = rules.readiness?.byProduct[currentSegment(profile)!.product];
    if (p.age !== "a13" || p.venue !== "bw" || input.training?.group === "training" || !isTeenSafetyReady(spec)) return null;
    return active;
  }
  if (v.id === "low-bar") {
    const spec = rules.readiness?.byProduct[currentSegment(profile)!.product];
    const bar = spec?.bars?.find(b => b.move === v.move && b.kind === "low");
    if (v.kind !== "bar" || !bar?.source || !bar.checks.length || bar.checks.some(q => !q.trim())) return null;
    if (p.age === "a13" && v.move === "a13-bar-row") {
      const row = active.find(r => r.trim.kind === "choose" && r.moves.includes("a13-bar-row"));
      if (!row?.export.ok) return null;
      return rows.map(r => r === row ? { ...r, moves: ["a13-bar-row"], condition: null, trim: { kind: "keep" } } : r);
    }
    if (!["a18", "a40"].includes(p.age) || v.move !== "low-bar-row" || day !== "C" || type === "减量") return null;
    const row = active.find(r => r.order === 1 && r.block === "sets" && r.moves.includes("table-row"));
    const dose = v.byWeek?.[String(week)];
    if (!row?.export.ok || !dose || !v.prescription || !v.evidence.includes(v.prescription) ||
        !v.breathing || !v.evidence.includes(v.breathing) || !baseTempo(v.breathing) ||
        dose.sets !== row.sets || dose.reps !== row.reps?.min || dose.rest !== row.rest) return null;
    return rows.map(r => r === row ? { ...r, moves: ["low-bar-row"], levels: null, trim: { kind: "keep" },
      evidence: { [week]: [v.prescription!, v.breathing!] }, quotes: [],
      reps: { min: dose.reps, max: dose.reps, unit: "reps" }, reps_from: "week", breathing: v.breathing } : r);
  }
  if (gymSlotSwap(v.id)) return gymSlotRows(v, rows, p, type, input);
  if (v.id.startsWith("swap-")) {
    if (v.kind !== "swap" || !v.from || !v.to || !v.toDay || v.day !== day || !["a18","a40"].includes(p.age)) return null;
    const source = active.find(r => r.order === v.order && r.moves.length === 1 && r.moves[0] === v.from);
    const target = dayRows(p, rules, profile, type, week, v.toDay)
      .find(r => r.order === v.toOrder && r.moves.length === 1 && r.moves[0] === v.to);
    if (!source || !target || active.some(r => r.moves.includes(v.to!)) ||
        [source, target].some(r => !r.export.ok || r.block !== "sets" || r.trim.kind !== "keep" ||
          r.condition || r.levels || !r.reps || r.reps.unit !== "reps" || !r.breathing || !baseTempo(r.breathing)) ||
        source.sets !== target.sets || source.rest !== target.rest || source.reps!.min !== target.reps!.min) return null;
    // 用目标动作本周的做法和下限。不能把另一项或 D 日的个人重量、次数带过来。
    return rows.map(r => r === source ? { ...target, day, order: source.order, reps_from: "week", double: false } : r);
  }
  if (v.id === "grip") {
    if (!v.move || !v.reps || !v.breathing || !baseTempo(v.breathing)) return null;
    const target = active.find(r => r.block === "circuit" && r.order === v.order && r.moves.some(m => m === "table-row" || m === "door-row"));
    if (!target || !ordinaryChoice(p, target, profile, rules)) return null;
    const replacement: PlanRow = {
      ...target, moves: [v.move], levels: null, trim: { kind: "keep" }, reps: { min: v.reps, max: v.reps, unit: "reps" },
      reps_from: "week", breathing: v.breathing, export: { ok: true }
    };
    return rows.map(r => r === target ? replacement : r);
  }
  if (v.id.startsWith("minimum-")) {
    if (!v.move || !v.sets) return null;
    const row = progressRow(p, rules, profile, type, week, v.move);
    if (!row?.export.ok || !row.levels || row.block !== "sets" || row.moves.length !== 1 || !row.sets || row.sets < v.sets || row.trim.kind === "skip") return null;
    return [{ ...row, sets: v.sets }];
  }
  if (v.id === "lower") {
    if (v.setsLess !== 1 || v.levelsDown !== 1) return null;
    return active.map(r => r.sets && r.sets > v.setsLess! && r.levels && r.export.ok
      ? { ...r, sets: r.sets - v.setsLess! }
      : { ...r, export: { ok: false, reason: "这一项没有可以确定的降级或组数，先不跟练，按原文处理" } });
  }
  if (!v.sets) return null;
  // D 日有氧独列，循环按原来的动作次序和轮间休息。先处理条件，再取前几项。
  const main = active.some(r => r.block === "circuit") ? active.filter(r => r.block === "circuit") : active;
  const selected = v.id === "pe" ? main.filter(r => r.moves.some(m => v.moves?.includes(m))) : main.slice(0, v.take ?? 0);
  if (!selected.length || (v.id === "pe" && selected.length !== v.moves?.length)) return null;
  return selected.map(r => ({ ...r, sets: r.sets == null ? null : Math.min(r.sets, v.sets!) }));
}

/** 档案选的成品、最后一段的段型和周次，导出某一天。 */
export function exportCourse(input: ExportInput): ExportResult {
  const { plans, rules, manifest, profile, week, day } = input;
  const out: ExportResult = { course: null, follow: [], notes: [], checks: [], issues: [] };
  const err = (path: string, message: string) => out.issues.push({ level: "error", path, message });
  if (plans.format !== PLANS_FORMAT || rules.format !== RULES_FORMAT) {
    err("", `模板的训练单格式不对（要 ${PLANS_FORMAT}、${RULES_FORMAT}）：先更新模板仓库`);
    return out;
  }
  const seg = currentSegment(profile);
  if (!seg) {
    err("profile.segments", "档案没有 segments（每一段的成品、段型、第几段、第几周）");
    return out;
  }
  const productName = seg.product;
  const p = plans.products[productName];
  const prod = manifest.products.find((x) => x.name === productName);
  if (!p || !prod) {
    err("profile.product", `「${productName}」没有训练单（6–12 岁版、全家餐饮没有训练课程）`);
    return out;
  }
  if (Number.isInteger(week) && week >= 1 && week < seg.week && seg.phase === "稳定" && roundWeek(week) > roundWeek(seg.week)) {
    // 稳定期每一轮从第 1 周（2 组、常速）重新走：上一轮后面几周的处方比现在重，不能回头导出
    err("week", `档案现在是稳定期第 ${seg.week} 周（这一轮第 ${roundWeek(seg.week)} 周）：第 ${week} 周是一轮的第 ${roundWeek(week)} 周，比现在这一周重，不能导出（只能导出不超过这一轮第 ${roundWeek(seg.week)} 周的周）`);
    return out;
  }
  if (!Number.isInteger(week) || week < 1 || week > seg.week) {
    err("week", `档案现在是第 ${seg.n} 段第 ${seg.week} 周，只能导出第 1–${seg.week} 周（下一周要等周复盘放行）`);
    return out;
  }
  const ptype = planType(seg);
  if ((p.phase ?? "起始") !== seg.phase) {
    err("profile.segments", `「${productName}」是${p.phase ?? "起始"}期的成品，档案这一段写的是${seg.phase}期：phase 要和成品一致`);
    return out;
  }
  if (p.lessonCatalog !== undefined && !matchesLessonCatalog(productName, p.lessonCatalog)) {
    err("lessonCatalog", "课程目录与成品不一致，请先核对配套模板");
    return out;
  }
  const days = planDays(p, ptype, week);
  if (!days.includes(day)) {
    err("day", isLessonProduct(productName)
      ? `这节课不在本周训练单，请选择${days.map(d => lessonDayText(productName, d)).join("、")}`
      : `${productName}的${ptype}段没有 ${day} 日（有 ${days.join("、")}）`);
    return out;
  }
  // 65 岁以上稳定期的加项：按加项改次数上限、组数（设计值 A65_ADD_ONE、A65_ADD_REPS）
  const defs = seg.phase === "稳定" ? addOnDefs(rules, p.code) : [];
  const weekStart = ((profile.segments ?? []) as Obj[]).filter((s) => s.n === seg.n && s.week === week).pop()?.start;
  const active = defs.length ? input.addOns ?? addOnsFromLog(profile, typeof weekStart === "string" ? weekStart : "9999-12-31") : [];
  let rows = dayRows(p, rules, profile, ptype, week, day).map((r) => (defs.length ? withAddOns(r, defs, active) : r));
  const v = rules.readiness?.version === 1 ? rules.readiness.byProduct[productName]?.variants.find(x => x.id === input.variant) : undefined;
  const slot = gymSlotSwap(input.variant);
  if (input.variant) {
    const derived = v && variantRows(v, rows, p, ptype, input);
    if (!v || !derived) {
      err("variant", "这次训练没有可用的这个版本，请照成品原文核对");
      return out;
    }
    rows = derived;
    out.notes.push(v.label + "，本次不当加量依据。");
    // 专用替代的处方、要领和逐题核对已在手机单独展示，不把整张替代表和问题再贴一遍。
    if (!slot) out.notes.push(...v.evidence);
  }
  // 阶段 9：培训期的内容（模板有 training、breathCue 和这一家族的规则才出）
  // 老配套没有本项，保持原来的导出。新规则残缺时不能把培训或方向保护降为普通报数。
  const speechRule = (rules as Obj).breathCue?.repSpeech;
  if (speechRule !== undefined && !validRepSpeech(rules, p.code, prod.age)) {
    err("templates.breathCue.repSpeech", "这份成品的报数和换气规则不完整。请核对配套模板后再出课。");
    return out;
  }
  const tb = trainingBits(rules, plans, p.code);
  if (speechRule !== undefined && !tb?.breathCue) {
    err("templates.breathCue.repSpeech", "这份成品的报数和换气规则不完整。请核对配套模板后再出课。");
    return out;
  }
  const keep = !!(input.training?.keep && tb && seg.phase !== "稳定");
  const progress: Obj = profile.progress ?? {};
  const picks: Record<string, string> = {};
  const blocks: Block[] = [];
  let circuit: { rounds: number; rest: number; items: CourseItem[] } | null = null;
  const sets: CourseItem[] = [];
  const sourceWeek = seg.phase === "稳定" ? p.sourceWeeks?.[week - 1] : week;
  if (!sourceWeek || ![1, 2, 3, 4].includes(sourceWeek)) {
    err("templates", "缺少稳定期对应的来源周，更新配套模板后再出课");
    return out;
  }
  const balance: string[] = [];
  let stand: Coaching["manualStand"];
  let manual: Coaching["manualAlternate"];
  // 照成品做的项记下它在第几个动作之前（拆成几部分时照原顺序放进对应的那一部分，split.outside: inOrder）
  const follow = (f: ExportResult["follow"][number]) => out.follow.push({ ...f, at: sets.length + (circuit?.items.length ?? 0) });

  const lowBar = rules.readiness?.byProduct[productName]?.variants.find(x => x.id === "low-bar");
  const hot = v?.id === "hot";
  const unavailableHot = () => {
    err("variant", "这节课有项目无法确认减组后的做法，天热时请先跳过，不改练整量。");
    // 不把已处理的前几项当作可单独执行的部分课程交出去。
    out.notes.length = out.follow.length = 0;
    return out;
  };
  let towelInstead = false;
  for (let r of rows) {
    const label = r.moves.join(" / ");
    if (r.trim.kind === "skip") {
      if (!input.half && label === "a65-09-heel-toe-walk") balance.push("9 号脚跟脚尖走本周不做。");
      out.notes.push(`本周不做：${label}`);
      continue;
    }
    if (r.trim.kind === "add-if-time") {
      follow({ name: label, reason: "有时间可以加（成品写的是有富余才加），默认不在课程里" });
      continue;
    }
    let move = r.moves[0];
    if (r.trim.kind === "rotate") {
      const group = r.trim.group;
      const members = rows.filter((x) => x.trim.kind === "rotate" && (x.trim as { group: string }).group === group).map((x) => x.moves[0]);
      const want = input.picks?.[group];
      const turn = input.lastRotation ? members.indexOf(input.lastRotation[group]) + 1 : input.sessionsDone ?? 0;
      const auto = members[(r.trim.unit === "week" ? week - 1 : turn) % members.length];
      const pick = want ?? auto;
      if (want && !members.includes(want)) err(`source.picks.${group}`, `轮换组「${group}」只有 ${members.join("、")}`);
      picks[group] = pick;
      if (move !== pick) continue;
    }
    if (r.trim.kind === "choose") {
      const hit = rowChoice(p, r, profile);
      if (hit === "no-row-support") {
        follow({ name: "本次略过划船", reason: "没有适用的桌子或门框。只做其余允许的项目，不补量，不记作完成划船。只有本版提供低杠选项时，才能在手机上另选并核对。" });
        continue;
      }
      if (!hit) {
        err(`profile.choices`, `「${label}」要按器材选一个：档案的 choices 里还没有这几个里的任何一个，先问使用者能用哪个`);
        continue;
      }
      move = hit;
      // 家长压桌只约束桌下划船。门框和杠各自核对，不能继承压桌问题或因此隐藏示意。
      if (p.age === "a13" && r.condition?.name === "家长在旁边" && move === "door-row") {
        r = { ...r, condition: null };
      }
      // 低杠只在可逐次核对的独立版本中播放。旧档选过低杠也要有无杠路径。
      if (p.age === "a13" && r.moves.includes("a13-bar-row") && (hit === "a13-bar-row" || hit === "（毛巾划船）")) {
        if (hot) return unavailableHot();
        towelInstead = true;
        follow({ name: "毛巾划船", reason: (!input.half && !v && !keep && lowBar?.fallback) || "没有合适器材时按本次原文核对毛巾划船，不能直接套用全量。低杠须在新版手机单独选择并核对。" });
        continue;
      }
    }
    if (towelInstead && r.moves.includes("a13-towel-row-seated")) {
      follow({ name: "墙面天使", reason: (!input.half && !v && !keep && lowBar?.fallbackC5) || "前面已改毛巾划船，这里按 C 日第 5 项原文核对墙面天使，不重复毛巾划船。" });
      continue;
    }
    if (r.trim.kind === "cut-if-late") out.notes.push(`时间不够先砍：${move}（第 ${r.trim.n} 个砍）`);
    if (hot) {
      if (r.block !== "sets" || !Number.isSafeInteger(r.sets) || !r.sets || r.sets <= 1 ||
          !r.reps || !Number.isSafeInteger(r.reps.min) || r.reps.min < 1 || r.rest == null) return unavailableHot();
      r = { ...r, sets: r.sets - 1 };
    }
    const cond = r.condition ? rules.conditions[r.condition.name] : null;
    if (r.condition && cond?.per_session && !out.checks!.some(c => c.condition === r.condition!.name)) {
      const rec = profile?.conditions?.[r.condition.name];
      const c: ConditionCheck = { condition: r.condition.name, ask: cond.ask, recorded: typeof rec === "boolean" ? rec : null, conservative: cond.default, move };
      out.checks!.push(c);
      out.notes.push(checkNote(c));
    }
    // 仅给原表有完整数量的文字项补当次用量。分侧、扶法或减级不明确时沿用原文。
    const textDose = () => {
      if (!["ytw","towel-row","a13-towel-row-seated","a13-jump","（快速高抬膝踏步）","pushup"].includes(move) ||
          v?.id === "lower" || r.block !== "sets" || !r.sets || !r.reps || r.rest == null) return "";
      const n = input.half ? Math.ceil(r.sets / 2) : r.sets;
      return `本次 ${n} 组，${move === "ytw" ? "每个字母" : "每组"} ${r.reps.min} ${r.reps.unit === "seconds" ? "秒" : "次"}${n > 1 ? "，组间休息 " + r.rest + " 秒" : ""}。`;
    };
    if (p.age === "a65" && /^a65-0[6-9]-/.test(move)) {
      // 原文只规定组数和轮数减半。平衡行没有组数，不能把整量次数写成本次用量。
      if (input.half) {
        if (move === "a65-06-tandem-stand") follow({ name: "平衡练习", reason: "本次半量。平衡练习和上下台阶没有明确的减量做法，先跳过，不照整量补做。" });
        continue;
      }
      const hint = r.balance?.[week];
      const ex = manifest.exercises.find(e => e.id === move);
      if (!hint || !r.reps || !ex) {
        err("templates", "缺少当周平衡动作的扶法或次数，请更新配套模板");
        continue;
      }
      let dose = "";
      if (r.reps.unit === "seconds") {
        const amount = progress[move]?.reps ?? r.reps.min;
        if (!Number.isInteger(amount) || amount < r.reps.min || amount > r.reps.max) {
          err("profile.progress." + move, "站立时长不在本周范围内");
          continue;
        }
        const extra = defs.find(d => d.kind === "follow" && d.move === move && active.includes(d.id));
        dose = `每次 ${extra?.number ?? amount} 秒。`;
      }
      const reason = dose + hint;
      follow({ name: move, reason });
      balance.push(ex.name + " · " + reason);
      continue;
    }
    if (r.cardio) {
      follow({ name: move.slice(1, -1), reason: input.half
        ? "本次半量。成品没有给出有氧减量的具体做法，先跳过，不照整量补做。"
        : input.cardioAdvice ?? "按本周核定的有氧安排做，未核定前不练。", cardio: true });
      continue;
    }
    if (move.startsWith("（")) {
      if (hot && (r.export.ok || !textDose())) return unavailableHot();
      follow({ name: move.slice(1, -1), reason: r.export.ok ? "不在动作索引里" : textDose() + r.export.reason });
      continue;
    }
    if (move === "pike-pushup" && profile.conditions?.["高血压"] !== false) {
      err("templates", "这份训练单缺少高血压或没确认时的替换，请更新模板后重试");
      continue;
    }
    // 旧导出器继续跳过。仅放行带专用标记和对应依据的死虫式，不能覆盖其他不导出原因。
    const alternate = r.alternate;
    if (move === "a65-01-sit-to-stand" && !r.manualStand) {
      err("templates", "坐站起不能自动定拍，请更新模板");
      continue;
    }
    if (!r.export.ok && !(alternate && r.export.reason === "需交替报数") &&
        !r.manualStand && !(r.manualAlternate && r.export.reason === "碰肩停顿未写秒数，按原文左右交替")) {
      if (hot && !textDose()) return unavailableHot();
      follow({ name: move, reason: textDose() + r.export.reason });
      continue;
    }
    if (alternate && (move !== "dead-bug" || r.export.ok ||
        r.block !== "sets" || r.levels || !["a13", "a18", "a40"].includes(p.age) ||
        alternate.first !== (p.age === "a13" ? "leftLeg" : "rightLeg"))) {
      err(`plans.${move}`, "交替动作和适用成品或训练单不符，请核对模板");
      continue;
    }
    if (r.manualAlternate && (move !== "shoulder-tap" || r.export.ok ||
        r.block !== "sets" || !r.levels || !["a13", "a18", "a40"].includes(p.age))) {
      err(`plans.${move}`, "手动交替标记和训练单不符，请核对模板");
      continue;
    }
    if ((move === "dead-bug" && !alternate) || (move === "shoulder-tap" && !r.manualAlternate)) {
      err(`plans.${move}`, "交替动作缺少可跟练的明确节奏或换边标记，请核对模板");
      continue;
    }
    // 训练单这一行写了"级"才按个人进度的难度级做；没写的（如循环里的"徒手深蹲 × 15"）照写的那个动作做
    const ladder = r.levels ? p.ladders[move] ?? null : null;
    let lv: LadderLevel | null = null;
    let exerciseId = move;
    if (ladder) {
      const level = (Number.isInteger(progress[move]?.level) ? progress[move].level : startLevel(ladder)) - (v?.levelsDown ?? 0);
      lv = ladder.find((l) => l.level === level) ?? null;
      const ok = allowedLevels(p, { ...r, moves: [move] }, roundOf(profile, plans), rules);
      if (!lv || !ok.has(level)) {
        if (v?.id === "lower") { follow({ name: move, reason: "没有能用的更低一级，先不跟练，按原文处理" }); continue; }
        err(`profile.progress.${move}.level`, `「${move}」第 ${level} 级第 ${seg.n} 段第 ${week} 周不能用（这一周可以用第 ${[...ok].join("、")} 级）`);
        continue;
      }
      if (!lv.export.ok) {
        if (hot) return unavailableHot();
        follow({ name: `${move} 第 ${level} 级「${lv.name}」`, reason: lv.export.reason });
        continue;
      }
      exerciseId = lv.exercise;
    }
    const ex = manifest.exercises.find((e) => e.id === exerciseId);
    const ownSlot = slot?.to === exerciseId;
    if (!ownSlot && gymSlotForMove(exerciseId)) {
      err(`plans.${move}`, "此动作只能在对应的器材替代版本中逐次核对后使用");
      continue;
    }
    if (!ex || !r.reps) {
      err(`plans.${move}`, `动作索引里没有「${exerciseId}」，或训练单没写次数：先更新模板`);
      continue;
    }
    // 训练单的数字按这一行的单位写：计时动作放进"8–15 次"的行，不能把 8 次当成 8 秒
    if ((r.reps.unit === "seconds") !== (ex.mode === "timed")) {
      err(`plans.${move}`, `「${ex.name}」是${ex.mode === "timed" ? "计时" : "计次"}动作，训练单这一行的单位是${r.reps.unit === "seconds" ? "秒" : "次"}：先更新模板`);
      continue;
    }
    let amount = r.reps.min;
    if (v?.id !== "lower" && r.reps_from === "progress" && Number.isInteger(progress[move]?.reps)) amount = progress[move].reps;
    // 加项"加到 12 次"去掉以后：个人进度里留着的次数不改，导出按现在的上限截（设计值 A65_ADD_REPS）
    const addMax = Math.max(0, ...defs.filter((d) => d.kind === "repsMax" && d.move === move && typeof d.number === "number").map((d) => d.number as number));
    if (amount > r.reps.max && amount <= addMax) {
      out.notes.push(`「${move}」个人进度是 ${amount} 次，加项"加到 ${addMax} 次"现在没有：这一周按 ${r.reps.max} 次做`);
      amount = r.reps.max;
    }
    if (amount < r.reps.min || amount > r.reps.max) {
      err(`profile.progress.${move}.reps`, `「${move}」进度记的是 ${amount}，这一周的区间是 ${r.reps.min}–${r.reps.max}`);
      continue;
    }
    if (r.manualStand) {
      const cues = cueFor(p, ex.id, move, lv, r.breathing ?? "");
      if (p.age !== "a65" || ex.id !== "a65-01-sit-to-stand" || stand || sets.length || r.export.ok ||
          !r.sets || !r.rest || !cues?.breath?.includes("站直后照常换一口气")) {
        err("templates", "坐站起位置、呼吸或用量不完整");
        continue;
      }
      const down = Math.max(2, ...rules.slowdown.filter(s => s.products.includes(p.code) &&
        s.weeks.includes(sourceWeek) && (!s.moves || s.moves.includes(move))).map(s => s.down));
      const count = input.half ? Math.ceil(r.sets / 2) : r.sets;
      stand = { exercise: "a65-01-sit-to-stand", name: ex.short, sets: count, reps: amount, rest: r.rest,
        down, cues, quote: quotesFor(r, week) };
      if (keep && standEstimate(stand) === null) err("templates", "无法从坐站起原文核对培训拆分用时，请检查配套模板");
      follow({ name: move, reason: `先热身。${keep ? "先按卡上的提示做呼吸练习，再看坐站起讲解。" : ""}手动做 ${count} 组，每组 ${amount} 次。每组后坐下歇 ${r.rest} 秒，再接着练。本次坐下约 ${down} 秒。站直后自然换一口气，坐稳再操作。 ${cues.breath}` });
      continue;
    }
    if (r.manualAlternate) {
      const cues = cueFor(p, ex.id, move, lv, r.breathing ?? "");
      if (manual || !lv || !r.sets || !r.rest || !cues?.breath || ex.id !== "shoulder-tap" || !ex.per_side || ex.mode !== "reps") {
        err(`plans.${move}`, "手动交替动作重复或缺少剂量、难度级与要领依据");
        continue;
      }
      const n = input.half ? Math.ceil(r.sets / 2) : r.sets;
      manual = {
        exercise: "shoulder-tap", at: sets.length, name: `${ex.short}·${lv.name}`, level: lv.level,
        sets: n, reps: amount, rest: r.rest, cues,
        quote: hot ? [v.evidence[0], ...quotesFor(r, week)].slice(0, 4) : quotesFor(r, week),
      };
      follow({ name: move, reason: `${manual.name}，${n} 组，每侧 ${amount} 次，组间休息 ${r.rest} 秒。自行换手，播放中先暂停。${cues.breath}` });
      continue;
    }
    const item: CourseItem = {
      exercise: ex.id,
      name: exName(ex, lv, ladder),
      mode: alternate ? "alternating" : ex.mode,
      ...(alternate ? { alternate: { first: alternate.first } } : {}),
      ...(r.block === "sets" ? { sets: input.half ? Math.ceil((r.sets ?? 1) / 2) : r.sets ?? 1 } : {}),
      ...(ex.mode === "reps" ? { reps: amount } : { duration: amount }),
      ...(ex.per_side ? { perSide: true } : {}),
      rest: r.block === "circuit" ? 0 : r.rest ?? 0,
      quote: v && !slot && v.kind !== "bar" && (v.kind !== "swap" || move === v.to)
        ? [...v.evidence.slice(0, 2).map(x => x.slice(0, 200)), ...quotesFor(r, week)].slice(0, 4)
        : quotesFor(r, week),
    };
    const figure = figureFor(rules, p.code, ex, move, lv, ladder, r);
    if (figure && !alternate) item.figure = figure;
    // 呼吸节奏：训练单这一行在正文里那个位置的（循环用循环那里写的）；难度级换了动作的，用那个动作的；
    // "按器材选一个"的逐组训练用选中的那个动作自己的（循环行照旧用循环那里写的）
    const own = ex.used_in.filter((u) => u.product === productName).map((u) => u.breathing);
    const useOwn = (lv && lv.exercise !== move) || (r.trim.kind === "choose" && r.block === "sets");
    const breath = (useOwn ? own[0] : r.breathing) ?? r.breathing ?? own[0] ?? "";
    if (ownSlot) {
      const c = cueFor(p, ex.id, move, lv, breath);
      if (!c || ![c.how, c.points, c.errors, c.force, c.breath].every(s => typeof s === "string" && s.trim()) || item.figure !== ex.id) {
        err(`plans.${move}`, "器材替代缺少完整要领、呼吸或对应图号");
        continue;
      }
      item.cues = c;
    } else if (keep) {
      const c = cueFor(p, ex.id, move, lv, breath);
      if (c) item.cues = c;
      else out.issues.push({ level: "warning", path: `plans.${move}`, message: `「${ex.name}」没有要领卡（plans.json 的 cues）：这一项不讲解，照成品原文做` });
    }
    if (ex.mode === "reps") {
      const base = baseTempo(breath);
      if (!base) {
        if (hot) return unavailableHot();
        follow({ name: move, reason: NO_TEMPO_REASON });
        continue;
      }
      {
        const t: Tempo = { ...base, ...(lv?.tempo ?? {}) };
        // 死虫式按伸、收原句。收回不属于递进表里的下放，选做的停顿也不自动加上。
        for (const s of alternate || ownSlot ? [] : rules.slowdown) {
          if (!s.products.includes(p.code) || !s.weeks.includes(sourceWeek)) continue;
          if (r.block === "circuit" && !s.circuits) continue;
          if (s.moves ? !s.moves.includes(ex.id) && !s.moves.includes(move) : !base.down) continue;
          t.down = Math.max(t.down, s.down);
        }
        item.tempo = t;
      }
    }
    if (move === "table-row" || move === "door-row") {
      const ask = `本次有适合做${ex.short}的${move === "table-row" ? "桌子" : "门框"}，并已按成品核对安全条件吗`;
      const ordinary = !input.half && !v && !keep;
      const alternative = p.age === "a13" && !ordinary
        ? "这次是调整课。请按本次原文核对毛巾划船，不能直接用普通课组次。C1 改用毛巾时，C5 改墙面天使。"
        : [lowBar?.fallback, day === "C" && lowBar?.fallbackC5].filter(Boolean).join(" ");
      const hint = "不确定或不合适就不要播放这节课。可另选符合条件的版本，或改器材选择后重新发课。" + alternative;
      out.support = { ask, hint };
      out.notes.push(ask + "？" + hint);
    }
    if (lv && !keep) {
      const cue = cueFor(p, ex.id, move, lv, breath);
      if (cue) (out.levelCards ??= []).push({
        at: sets.length + (circuit?.items.length ?? 0),
        key: JSON.stringify([productName, move, lv.level]),
        title: ex.short + " · 第 " + lv.level + " 级 · " + lv.name,
        text: [cue.how, cue.points, cue.errors && "注意避免" + cue.errors, cue.force,
          cue.breath && "呼吸原文 · " + cue.breath,
          item.tempo && "本次实际节奏 · " + tempoText(item.tempo)].filter(Boolean).join("\n"),
      });
    }
    if (r.block === "circuit") {
      circuit ??= { rounds: input.half ? Math.ceil((r.sets ?? 1) / 2) : r.sets ?? 1, rest: r.rest ?? 0, items: [] };
      circuit.items.push(item);
    } else sets.push(item);
  }
  if (sets.length) blocks.push({ kind: "sets", items: sets });
  if (circuit) blocks.push({ kind: "circuit", rounds: circuit.rounds, restBetweenRounds: circuit.rest, items: circuit.items });
  if (slot && (sets[slot.order - 1]?.exercise !== slot.to ||
      blocks.flatMap(b => b.items).filter(i => i.exercise === slot.to || i.exercise === slot.from).length !== 1)) {
    err("variant", "替代位置或动作不符，请核对当周训练单");
  }
  if (out.issues.some((i) => i.level === "error")) return out;
  if (!blocks.length) {
    out.issues.push({ level: "warning", path: "", message: `第 ${week} 周 ${lessonDayText(productName, day)}没有能导出的动作：这一天照成品做（见下面的清单）` });
    return out;
  }
  const short = productName.replace(/岁-/, " ").replace(/版.*$/, "");
  out.course = {
    schema: "yangxia.course/1",
    id: input.id ?? courseIdFor(productName, seg.n, seg.type, week, day, !!input.half, undefined, input.variant),
    name: `${short} · 第 ${week} 周 · ${day} 日${input.half ? " · 半量" : v ? " · " + v.label : ""}`.slice(0, 60),
    age: prod.age as Course["age"],
    source: {
      product: productName, templates: plans.version, week, day,
      plan: PLANS_FORMAT, segment: seg.n, type: seg.type, phase: seg.phase,
      ...(Object.keys(picks).length ? { picks } : {}),
      ...(input.half ? { half: true } : {}),
      ...(input.variant ? { variant: input.variant } : {}),
    } as Course["source"],
    blocks,
  };
  if (isLessonProduct(productName)) {
    if (!courseLabel(out.course)) {
      err("lessonCatalog", "未能核对本次实际课程，请检查成品、课次和本次调整");
      out.course = null;
      return out;
    }
    out.course.name = !v && !input.half && p.lessonCatalog ? p.lessonCatalog[day].title : recordedTitle(out.course);
  }
  // 呼吸提示的下限（方案第十节第 9 条）：65 岁以上；有高血压或没确认的（这份成品用得到"高血压"这个条件时）。
  // 模板的呼吸提示规则（阶段 9 的 T6）发布前先按这一条；课程里只写下限，不写病情
  const htn = rules.conditions["高血压"];
  const floor = prod.age === "a65" || (htn?.products.includes(p.code) && input.profile.conditions?.["高血压"] !== false);
  // 档案里本人的播放偏好（只记选择）；不低于下限
  const raw = input.profile.playback;
  const pb = typeof raw === "object" && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const prefs = Object.fromEntries(Object.entries(pb).filter(([k]) => ["breathLead", "breathAfter", "countTiming"].includes(k))) as NonNullable<Coaching["prefs"]>;
  if (floor && prefs.breathAfter === "quiet" && prefs.breathLead !== "all") {
    prefs.breathAfter = "pluck";
    out.issues.push({ level: "warning", path: "playback.breathAfter", message: "这节课领完以后至少要响提示音（用力时容易不自觉憋气）：档案写的\"安静\"按提示音导出，照实告诉使用者" });
  }
  // 阶段 9：播放设置照模板 breathCue——培训期整组照 training（不受档案偏好影响，报数时机照本人的）；
  // 有过有结论的培训期，照 after 起步、本人改过的照本人的；从来没有过的照现在（默认就是 untrained）
  const cue = tb?.breathCue;
  const group = input.training?.group ?? "untrained";
  if (cue && keep) {
    Object.assign(prefs, cue.training);
  } else if (cue && group === "after") {
    for (const [k, v] of Object.entries(cue.after)) if ((prefs as Obj)[k] === undefined) (prefs as Obj)[k] = v;
    if (floor && prefs.breathAfter === "quiet" && prefs.breathLead !== "all") prefs.breathAfter = "pluck";
  }
  const hasTimed = blocks.some((b) => b.items.some((it) => it.mode === "timed"));
  const timedFloor = !!tb?.timedFloor && hasTimed;
  if (timedFloor && prefs.breathAfter === "quiet" && prefs.breathLead !== "all") {
    out.notes.push("按秒数做的动作领完以后照样响提示音（撑住时容易憋气，模板规定每个人都保留）");
  }
  const question = rules.readiness?.byProduct[productName]?.companionQuestion;
  const soloAllowed = !requiresFamily(profile.screening?.answers, question) &&
    conditionValue(rules, profile, "家里没有别人");
  if (p.age === "a65" && !input.half && active.includes("step")) balance.push("10 号上下台阶须家人在旁，没人陪或不确定时跳过。");
  const coaching: Coaching = {
    // 只看本人原始选择。after 也会写入 2，那是课程默认，不能推断本人要求领读。
    ...(speechRule ? { speech: keep || pb.breathLead !== undefined ? "separate" as const : "digits" as const } : {}),
    ...(p.age === "a65" ? { seniorGuide: { soloAllowed, balance } } : {}),
    ...(stand ? { manualStand: stand } : {}),
    ...(manual ? { manualAlternate: manual } : {}),
    ...(floor ? { floor: "pluck" as const } : {}),
    ...(Object.keys(prefs).length ? { prefs } : {}),
    ...(timedFloor ? { timedFloor: "pluck" as const } : {}),
    ...(keep && tb ? { training: true as const, breathing: tb.breathing, explain: { charsPerSecond: tb.charsPerSecond, ...(tb.reminders.length ? { reminders: tb.reminders } : {}) } } : {}),
  };
  if (Object.keys(coaching).length) out.course.coaching = coaching;
  // 拆分（决定 5 A：培训期那一周和用完次数以后保留讲解的周都拆）：估算超过上限，在动作之间拆，循环整块不拆
  if (keep && tb?.maxMinutes) {
    if (stand) out.notes.push(`按 ${tb.maxMinutes} 分钟估算拆分，含热身后的呼吸练习、讲解、坐站起已知动作时间和休息。自然换气和本人操作没有固定时长，实际可能更长，不要赶时间。`);
    const pieces = splitUnits(out.course, tb.maxMinutes * 60);
    if (pieces) {
      const whole = out.course;
      let from = 0;
      out.parts = pieces.map((c, i) => {
        const part = { n: i + 1, of: pieces.length };
        const partCoaching: Coaching = { ...c.coaching, part };
        if (partCoaching.seniorGuide && i < pieces.length - 1) partCoaching.seniorGuide = { soloAllowed };
        delete partCoaching.manualAlternate;
        const to = from + c.blocks.reduce((n, b) => n + b.items.length, 0);
        if (manual && followOfPart([manual], pieces, i).length) {
          partCoaching.manualAlternate = { ...manual, at: manual.at - from };
        }
        from = to;
        return {
          ...c,
          id: input.id ? `${input.id}${part.n}` : courseIdFor(productName, seg.n, seg.type, week, day, !!input.half, part, input.variant),
          name: `${whole.name} · 第 ${part.n} 部分`.slice(0, 60),
          coaching: partCoaching,
        };
      });
      out.notes.push(`这一天拆成 ${pieces.length} 部分（估算超过 ${tb.maxMinutes} 分钟）：每部分都做热身、呼吸练习和拉伸，要当天练完，算一次训练`);
    }
  }
  return out;
}

function validRepSpeech(rules: RulesData, code: string, age: string): boolean {
  const cue = (rules as Obj).breathCue;
  const rule = cue.repSpeech, defaults = cue.byProduct?.[code];
  const pair = (p: Obj | undefined, lead: number | "all", after: string) =>
    p?.breathLead === lead && p.breathAfter === after && Object.keys(p).length === 2;
  if (!pair(defaults?.training, "all", "pluck") || !pair(defaults?.after, 2, "quiet") ||
      !pair(defaults?.untrained, 2, "pluck") || !Array.isArray(cue.floor)) return false;
  const floors = cue.floor.filter((f: Obj) => f?.floor === "pluck" && Array.isArray(f.products) && f.products.includes(code));
  if (!floors.some((f: Obj) => f.scope === "item" && f.who === "mode" && f.mode === "timed")) return false;
  if (age === "a65" && !floors.some((f: Obj) => f.scope === "course" && f.who === "age" && f.age === age)) return false;
  if (age === "a18" || age === "a40") {
    const htn = rules.conditions?.["高血压"];
    if (!Array.isArray(htn?.products) || !htn.products.includes(code) || !floors.some((f: Obj) =>
      f.scope === "course" && f.who === "condition" && f.condition === "高血压" && f.when === "notFalse")) return false;
  }
  return !!rule && Array.isArray(rule.products) && rule.products.includes(code) &&
    Array.isArray(rule.modes) && rule.modes.length === 2 && rule.modes.includes("reps") && rule.modes.includes("alternating") &&
    rule.ordinary === "numbersOnly" && rule.directionReps === 2 && rule.lead === "breathOnly" &&
    rule.countWhileLeading === "displayOnly" && !("noRoom" in rule) && rule.timedCountdown === "numberWithPluck" &&
    Array.isArray(rule.quotes) && rule.quotes.length > 0 &&
    rule.quotes.every((q: Obj) => typeof q?.section === "string" && q.section.trim() && typeof q.text === "string" && q.text.trim());
}

/** 模板这一家族的培训期数据（training、breathCue、plans 的 cues 都有才出）。 */
function trainingBits(rules: RulesData, plans: PlansData, code: string): {
  breathing: NonNullable<Coaching["breathing"]>;
  charsPerSecond: number;
  reminders: NonNullable<NonNullable<Coaching["explain"]>["reminders"]>;
  maxMinutes: number | null;
  breathCue: { training: Obj; after: Obj; untrained: Obj } | null;
  timedFloor: boolean;
} | null {
  const r = rules as Obj;
  const bp = r.training?.byProduct?.[code];
  if (!r.training?.products?.includes(code) || !bp?.breathing || !r.breathCue || !r.assess?.mastery) return null;
  if (!Object.values(plans.products).some((x) => x.cues)) return null;
  const b = bp.breathing;
  const floors = (r.breathCue.floor ?? []) as Obj[];
  // 课程上的提醒（模板 r4 起才有：头晕就停、65 岁以上坐着听讲解）：照原话带上，没有就不显示（方案 2.3）
  const pick = (xs: unknown, withAt: boolean) => (Array.isArray(xs) ? xs : []).filter((x: Obj) => typeof x?.id === "string" && typeof x?.text === "string")
    .map((x: Obj) => ({ id: x.id, ...(withAt ? { at: x.at === "start" ? "start" as const : "end" as const } : {}), text: x.text }));
  const bRem = pick(b.reminders, false) as { id: string; text: string }[];
  return {
    breathing: { text: b.text, inhale: b.inhale, exhale: b.exhale, count: b.count, posture: b.posture, ...(bRem.length ? { reminders: bRem } : {}) },
    charsPerSecond: bp.explain?.charsPerSecond ?? 4,
    reminders: pick(bp.explain?.reminders, true) as { id: string; at: "start" | "end"; text: string }[],
    maxMinutes: typeof bp.split?.maxMinutes === "number" ? bp.split.maxMinutes : null,
    breathCue: r.breathCue.byProduct?.[code] ?? null,
    timedFloor: floors.some((f) => f?.scope === "item" && f.mode === "timed" && f.floor === "pluck" && Array.isArray(f.products) && f.products.includes(code)),
  };
}

/** 一个动作的要领卡：按导出的动作 ID 找卡；阶梯里两级以上共用一个动作 ID 的，按阶梯和级换做法。 */
function cueFor(p: ProductPlan, exerciseId: string, move: string, lv: LadderLevel | null, breath: string): CourseCues | null {
  const card = p.cues?.[exerciseId];
  if (!card) return null;
  const level = lv ? card.levels?.find((l) => l.ladder === move && l.level === lv.level) : undefined;
  return { how: level?.how ?? card.how, points: card.points, errors: card.errors, force: card.force, ...(breath ? { breath } : {}) };
}

const tempoText = (t: Tempo | undefined) =>
  t ? `${t.start === "up" ? "发力" : "下放"}起：发力 ${t.up}、顶停 ${t.top ?? 0}、下放 ${t.down}、底停 ${t.bottom ?? 0} 秒` : "（不写）";

function quotesFor(r: PlanRow, week: number): string[] {
  const quotes = r.quotes.map(q => q.text);
  // 四段摘录有限。周表之后先保留每侧次数和换边做法，再放轮换等补充说明。
  if (r.alternate || r.manualAlternate) {
    const priority = (q: string) => /左右各|换边|换左手右腿|换另一只手/.test(q) ? 0 : 1;
    quotes.sort((a, b) => priority(a) - priority(b));
  }
  const xs = [...(r.evidence?.[String(week)] ?? []), ...quotes];
  const uniq = [...new Set(xs.map((x) => x.slice(0, 200)).filter((x) => x.length >= 2))];
  return (uniq.length ? uniq : [`训练单：${r.moves.join(" / ")} 第 ${week} 周 ${r.day} 日`]).slice(0, 4);
}

/**
 * 导出课程的 id：成品、段、段型、周、日、半量算出来（轮换、模板版本、进度不进 id，同一天重新导出 id 不变）。
 * profile import 用同一个算法从练习记录的 source 重算，核对记录没被手改。
 */
export function courseIdFor(product: string, segment: number, type: string, week: number, day: string, half: boolean, part?: { n: number; of: number }, variant?: string): string {
  return `c_${hash(`${product}|${segment}|${type}|${week}|${day}${half ? "|half" : ""}${variant ? `|variant:${variant}` : ""}${part ? `|part${part.n}of${part.of}` : ""}`)}`;
}

/**
 * 几部分只算一次（模板 split.count: sameDayOnce）：练习记录的课程 id 认得出是一节课的第几部分的，
 * 返回"哪天、哪一节课"的键（同一个键只算一次训练）；不拆的课返回 null（每份记录照旧各算一次）。
 */
export function partLessonKey(raw: Obj, date: string): string | null {
  const c = raw?.course;
  const src = c?.source;
  if (typeof c?.id !== "string" || !src || typeof src.product !== "string" || !Number.isInteger(src.segment) || !Number.isInteger(src.week)) return null;
  const part = coursePartOf(c.id, src);
  return part ? `${date}|${src.product}|${src.segment}|${src.type ?? "标准"}|${src.week}|${src.day ?? ""}|${src.half === true ? "half" : ""}|${src.variant ?? ""}` : null;
}

/** 只排除明确没练的记录。早期记录缺少动作或组数字段时沿用原口径。不适和当天占用另查。 */
export function hasTraining(raw: Obj): boolean {
  return !Array.isArray(raw?.items) || raw.items.some((it: Obj) => it && it.skipped !== true && it.setsDone !== 0);
}

/** 一批练习记录算几次训练：同一天同一节课的几部分算一次。 */
export function trainingCount(items: { raw: Obj; date: string }[]): number {
  const seen = new Set<string>();
  let n = 0;
  for (const it of items) {
    if (!hasTraining(it.raw)) continue;
    const k = partLessonKey(it.raw, it.date);
    if (k && seen.has(k)) continue;
    if (k) seen.add(k);
    n++;
  }
  return n;
}

/** 拆成几部分最多几部分（课程格式 coaching.part 的上限）。 */
export const MAX_PARTS = 9;

/**
 * 从课程 id 认出是第几部分（练习记录只带 id 和 source，不信记录自报的）：按 source 重算，不拆的对得上返回 null，
 * 几部分的按 1 到 of 逐个试算；都对不上返回 undefined（id 被改过）。
 */
export function coursePartOf(id: string, src: { product: string; segment: number; type?: string; week: number; day?: string; half?: boolean; variant?: string }): { n: number; of: number } | null | undefined {
  const args = [src.product, src.segment, src.type ?? "标准", src.week, src.day ?? "", src.half === true] as const;
  if (courseIdFor(...args, undefined, src.variant) === id) return null;
  for (let of = 2; of <= MAX_PARTS; of++) for (let n = 1; n <= of; n++) if (courseIdFor(...args, { n, of }, src.variant) === id) return { n, of };
  return undefined;
}

/** 练习记录没有完整动作和分段。只按已核对的原课或课程编号回读，不解析自报的名字。 */
export function sessionLessonTitle(raw: Obj, snapshot?: Course): string {
  const c = raw.course;
  const src = c?.source;
  if (raw.edited || !isLessonProduct(src?.product) || src?.plan !== PLANS_FORMAT) return String(c?.name ?? "");
  if (!src.segment) return "待核对的课程";
  const part = coursePartOf(c.id, src);
  if (part === undefined) return "待核对的课程";
  if (snapshot && snapshot.id === c.id && snapshot.source.product === src.product &&
      snapshot.source.variant === src.variant && snapshot.source.day === src.day &&
      snapshot.source.segment === src.segment && snapshot.source.week === src.week) return recordedTitle(snapshot);
  return recordedTitle({ name: "", source: src, ...(part ? { coaching: { part } } : {}) });
}

/** 32 位 FNV-1a 哈希（base36）：课程 id、确认版本里的内容哈希都用它（纯 JS，网页也能用）。 */
export function hash(s: string): string {
  let h = 2166136261;
  for (const ch of s) h = Math.imul(h ^ ch.codePointAt(0)!, 16777619) >>> 0;
  return h.toString(36).padStart(7, "0").slice(0, 12);
}

/** 起点课程：标准段、不带条件变体、每个动作都是起始级、次数取区间下限。只有这样的课程才再跑一遍原文核对。 */
export function isStartCourse(plans: PlansData, rules: RulesData, profile: Obj, course: Course): boolean {
  const seg = currentSegment(profile);
  const p = plans.products[course.source.product];
  // 稳定期的课程不做原文核对（成品里的 4 周表是按轮写的，周次对不上；稳定段由标准段派生，按训练单核对）
  if (!seg || !p || (course.source as Obj).type !== "标准" || (course.source as Obj).half === true || seg.phase === "稳定") return false;
  const rows = dayRows(p, rules, profile, "标准", course.source.week, course.source.day ?? "");
  if (rows.some((r) => r.condition && conditionValue(rules, profile, r.condition.name) !== rules.conditions[r.condition.name]?.text)) return false;
  for (const r of rows) {
    for (const m of r.moves) {
      const pr = profile.progress?.[m];
      if (p.ladders[m] && pr?.level !== undefined && pr.level !== startLevel(p.ladders[m])) return false;
      if (r.reps_from === "progress" && r.reps && pr?.reps !== undefined && pr.reps !== r.reps.min) return false;
    }
  }
  return true;
}

/** 服务端还要用同一次重算的结果核对交付文字。partIndex 从 0 起。 */
export type CheckDelivery = (full: ExportResult, courses: Course[], partIndex: number) => Issue[];

/** 用同一份档案重新导出一遍，和课程逐项比对：动作、组数、次数或秒数、休息、节奏、轮数。 */
export function checkPlanCourse(course: Course, plans: PlansData, rules: RulesData, manifest: Manifest, profile: Obj, addOns?: string[], training?: TrainingExport, checkDelivery?: CheckDelivery): Issue[] {
  const issues: Issue[] = [];
  const err = (path: string, message: string) => issues.push({ level: "error", path, message });
  const src = course.source as Obj;
  const seg = currentSegment(profile);
  if (seg && src.segment !== undefined && src.segment !== seg.n) err("source.segment", `课程是第 ${src.segment} 段的，档案现在是第 ${seg.n} 段：重新导出`);
  if (seg && src.type !== undefined && src.type !== seg.type) err("source.type", `课程是${src.type}段的，档案现在是${seg.type}段：重新导出`);
  if (seg && (src.phase ?? "起始") !== seg.phase) err("source.phase", `课程是${src.phase ?? "起始"}期的，档案现在是${seg.phase}期：重新导出`);
  const full = exportCourse({ plans, rules, manifest, profile, week: course.source.week, day: course.source.day ?? "", picks: src.picks, variant: src.variant, half: src.half === true, addOns, training });
  for (const i of full.issues) issues.push({ ...i, path: `训练单 ${i.path}` });
  if (!full.course) {
    if (!issues.some(i => i.level === "error")) err("source.day", "按当前训练单这一天只有文字安排，不能沿用旧课");
    return issues;
  }
  // 拆成几部分的：照部分重新拆分再比对（第几部分从 coaching.part 认，id 由部分重算）
  const part = course.coaching?.part;
  let target: Course = full.course;
  if (full.parts) {
    if (!part) { err("coaching.part", `这一天要拆成 ${full.parts.length} 部分（培训期的课估算超过上限）：重新导出`); return issues; }
    if (part.of !== full.parts.length || !full.parts[part.n - 1]) { err("coaching.part", `这一天按规则拆成 ${full.parts.length} 部分，课程写的是 ${part.of} 部分里的第 ${part.n} 部分：重新导出`); return issues; }
    target = full.parts[part.n - 1];
  } else if (part) {
    err("coaching.part", "这一天按规则不用拆：重新导出");
    return issues;
  }
  if (src.variant && target.id !== course.id) err("id", "版本编号和原课不符");
  const want = { ...full, course: target };
  // 培训期的内容：有没有、呼吸练习原文、讲解的字速都要和模板、档案对得上
  const wc = target.coaching ?? {};
  const cc = course.coaching ?? {};
  if (cc.speech !== undefined) {
    if (!wc.speech || (wc.training && cc.speech !== "separate"))
      err("coaching.speech", "课程播报方式与配套规则不符，请重新导出");
    else if (cc.speech !== wc.speech)
      issues.push({ level: "warning", path: "coaching.speech", message: "本课生成后领读选择有变化，原课保留当时的播报方式。" });
  }
  for (const key of ["manualStand", "seniorGuide"] as const) {
    if (JSON.stringify(cc[key] ?? null) !== JSON.stringify(wc[key] ?? null))
      err("coaching." + key, "坐站起或陪护条件与当前安排不符，请重新导出");
  }
  if (JSON.stringify(cc.manualAlternate ?? null) !== JSON.stringify(wc.manualAlternate ?? null)) {
    err("coaching.manualAlternate", "手动交替的顺序、处方或要领与训练单和档案不符，请重新导出");
  }
  if ((cc.training === true) !== (wc.training === true)) err("coaching.training", wc.training ? "这一周是培训期（或用完次数以后保留提示的周），课程里没有培训期的内容：重新导出" : "这一周不是培训期，课程却带了培训期的内容：重新导出");
  if (JSON.stringify(cc.breathing ?? null) !== JSON.stringify(wc.breathing ?? null)) err("coaching.breathing", "呼吸练习和模板原文对不上：重新导出");
  if (JSON.stringify(cc.explain ?? null) !== JSON.stringify(wc.explain ?? null)) err("coaching.explain", "讲解的字速和模板对不上：重新导出");
  if (wc.timedFloor && cc.timedFloor !== wc.timedFloor) err("coaching.timedFloor", "按秒数的动作领完以后至少要响提示音（coaching.timedFloor），课程里没有：重新导出");
  // 呼吸提示的下限少了、不对是错误（关系到会不会憋气）；档案里的播放偏好后来改了只提醒
  const wf = want.course.coaching?.floor;
  if (wf && course.coaching?.floor !== wf && breathFloor(course) !== wf) err("coaching.floor", "这节课领完以后至少要响提示音（coaching.floor），课程里没有：重新导出");
  const cp = (course.coaching?.prefs ?? {}) as Record<string, unknown>;
  const wp = (want.course.coaching?.prefs ?? {}) as Record<string, unknown>;
  if (wc.training === true && (cp.breathLead !== wp.breathLead || cp.breathAfter !== wp.breathAfter)) {
    // 培训期的课呼吸提示照模板锁定（播放时照课程的 prefs 锁），手改了就锁错了
    err("coaching.prefs", "培训期的课呼吸提示照模板（全程领、领完响提示音），课程里改了：重新导出");
  } else if (JSON.stringify(cp) !== JSON.stringify(wp)) {
    issues.push({ level: "warning", path: "coaching.prefs", message: "课程里的播放偏好和档案现在写的不一样：重新导出才按档案的设置播" });
  }
  const a = course.blocks;
  const b = want.course.blocks;
  if (a.length !== b.length) {
    err("blocks", `课程有 ${a.length} 块，按训练单和档案应该是 ${b.length} 块（重新用 course export 导出）`);
    return issues;
  }
  a.forEach((blk, bi) => {
    const wb = b[bi];
    if (blk.kind !== wb.kind) return err(`blocks[${bi}]`, `应该是${wb.kind === "circuit" ? "循环" : "逐个动作"}`);
    if (blk.kind === "circuit" && wb.kind === "circuit") {
      if (blk.rounds !== wb.rounds) err(`blocks[${bi}].rounds`, `训练单这一周是 ${wb.rounds} 轮，课程写 ${blk.rounds} 轮`);
      if ((blk.restBetweenRounds ?? 0) !== (wb.restBetweenRounds ?? 0)) err(`blocks[${bi}].restBetweenRounds`, `轮间休息应该是 ${wb.restBetweenRounds} 秒`);
    }
    const wantIds = wb.items.map((x) => x.exercise).join("、");
    if (blk.items.length !== wb.items.length || blk.items.some((x, i) => x.exercise !== wb.items[i].exercise)) {
      return err(`blocks[${bi}].items`, `动作和顺序应该是：${wantIds}；课程是：${blk.items.map((x) => x.exercise).join("、")}`);
    }
    blk.items.forEach((it, ii) => {
      const w = wb.items[ii];
      const p = `blocks[${bi}].items[${ii}]`;
      if (src.variant && JSON.stringify(it.quote) !== JSON.stringify(w.quote)) err(`${p}.quote`, "版本的处方依据不符");
      if (it.alternate?.first !== w.alternate?.first) err(`${p}.alternate`, "交替动作的起始侧与训练单不符");
      if (w.alternate && !src.variant && JSON.stringify(it.quote) !== JSON.stringify(w.quote)) err(`${p}.quote`, "交替动作的原文依据不符");
      if (it.name !== w.name) err(`${p}.name`, `名称应该是「${w.name}」（难度级），课程写「${it.name}」`);
      for (const k of ["sets", "reps", "duration", "rest", "mode", "perSide"] as const) {
        const x = it[k] ?? (k === "sets" ? 1 : k === "perSide" ? false : undefined);
        const y = w[k] ?? (k === "sets" ? 1 : k === "perSide" ? false : undefined);
        if (x !== y) err(`${p}.${k}`, `按训练单和档案进度应该是 ${y ?? "（不写）"}，课程写 ${x ?? "（不写）"}`);
      }
      const ta = tempoText(it.tempo);
      const tb = tempoText(w.tempo);
      if (ta !== tb) err(`${p}.tempo`, `节奏应该是 ${tb}，课程写 ${ta}`);
      if (JSON.stringify(it.cues ?? null) !== JSON.stringify(w.cues ?? null)) err(`${p}.cues`, w.cues ? "要领卡和模板原文对不上（或者少了）：重新导出" : "这一项不该有要领卡：重新导出");
      const slot = gymSlotForMove(w.exercise);
      if (slot && it.name !== w.name) err(`${p}.name`, `替代动作名称应为「${w.name}」`);
      if ((it.figure !== undefined || slot) && it.figure !== w.figure) err(`${p}.figure`, `动作示意应该是 ${w.figure ?? "（不写）"}，课程写 ${it.figure ?? "（未填）"}`);
      else if (it.figure === undefined && w.figure !== undefined) {
        // 少了动图只提醒：模板后来给这一级补了图（动作库扩充补图批次），旧课程照常能用，只是这一项不显示；
        // 写错图号仍然报错（上面那一条），不会显示错图
        issues.push({ level: "warning", path: `${p}.figure`, message: `这一项现在有动作示意 ${w.figure}，课程没写：重新导出才会显示` });
      }
    });
  });
  if (checkDelivery && !issues.some(i => i.level === "error")) {
    issues.push(...checkDelivery(full, full.parts ?? [full.course], (part?.n ?? 1) - 1));
  }
  return issues;
}
