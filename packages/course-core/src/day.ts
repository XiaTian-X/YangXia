// 当天自查原始答案只在本机内存。跨端传结论和放行所需最少字段。
import type { Issue } from "./types.ts";
import type { Symptoms } from "./session.ts";
import { stoppedNotices } from "./safety-notices.ts";

export const DAY_FORMAT = "yangxia.day/1" as const;
export const ACTIVITY_FORMAT = "yangxia.activity/1" as const;
export const DAY_DECISIONS = ["今天不练", "生病停练", "按非训练日过", "最低可行", "精简版", "照常"] as const;
export type DayDecision = typeof DAY_DECISIONS[number];
/** 只在指定位置替换，不借用其他训练日。用量、适用周和现场问题由同版模板给出。 */
export const GYM_SLOT_SWAPS = {
  "swap-flat": { day: "B", order: 2, from: "gym-incline-press", to: "gym-flat-press" },
  "swap-cable": { day: "C", order: 2, from: "gym-seated-row", to: "gym-low-cable-row" },
} as const;

export function gymSlotSwap(id?: string) {
  return id && Object.prototype.hasOwnProperty.call(GYM_SLOT_SWAPS, id) ? GYM_SLOT_SWAPS[id as keyof typeof GYM_SLOT_SWAPS] : undefined;
}

const slots = Object.values(GYM_SLOT_SWAPS);
export function gymSlotForMove(exercise: string) {
  return slots.find(s => s.to === exercise);
}

/** 打包和单文件播放共用。旧文件可能没有版本标记，仍按动作识别。 */
export function requiresEquipmentCheck(raw: unknown): boolean {
  const c = raw as { source?: { variant?: string }; blocks?: { items?: { exercise?: string }[] }[] } | null;
  const variant = c?.source?.variant;
  return variant === "low-bar" || (typeof variant === "string" && variant.startsWith("swap-")) ||
    (Array.isArray(c?.blocks) && c.blocks.some(b => Array.isArray(b?.items) &&
      b.items.some(i => i?.exercise === "a13-bar-row" || i?.exercise === "low-bar-row" || gymSlotForMove(i?.exercise ?? ""))));
}

const slotIds = Object.keys(GYM_SLOT_SWAPS) as (keyof typeof GYM_SLOT_SWAPS)[];
export const EQUIPMENT_VARIANTS = ["low-bar", "swap-smith", "swap-leg", "swap-press", "swap-row", ...slotIds] as const;
export const COURSE_VARIANTS = ["short", "pe", "lower", "hot", "minimum-push", "minimum-squat", "grip", ...EQUIPMENT_VARIANTS] as const;
export type CourseVariant = typeof COURSE_VARIANTS[number];
export type Recovery = "adult" | "teen" | "senior";
export const ACTIVITY_KINDS = ["球类", "跑步", "游泳", "骑车", "跳绳", "太极和广场舞", "徒步", "散步", "其他"] as const;
export type ActivityKind = typeof ACTIVITY_KINDS[number];
export const RELAX_KINDS = ["walk", "stretch", "breathe", "ride", "warmup"] as const;
export type RelaxKind = typeof RELAX_KINDS[number];

export interface ReadinessQuestion {
  id: string;
  text: string;
  outcome: DayDecision;
  symptom?: keyof Symptoms;
  medical?: boolean;
  recovery?: Recovery;
  variants?: string[];
  relax?: string[];
  notice: string;
  optionalRest?: boolean;
}
export interface ExternalMove {
  name: string;
  aliases: string[];
  status: "已入库" | "候选" | "不收";
  products: string[];
  source: string;
  reason: string;
  moveId?: string;
  locations?: { product: string; day: string; lesson?: string; order: number; kind?: string; requirement?: string; minRound?: number }[];
  hint?: string;
}
export interface VariantRule {
  id: string;
  label: string;
  evidence: string[];
  kind?: "bar" | "swap";
  fallback?: string;
  fallbackC5?: string;
  prescription?: string;
  from?: string;
  to?: string;
  toDay?: string;
  toOrder?: number;
  checks?: string[];
  byWeek?: Record<string, { sets: number; reps: number; rest: number }>;
  take?: number;
  sets?: number;
  day?: string;
  moves?: string[];
  levelsDown?: number;
  setsLess?: number;
  move?: string;
  order?: number;
  reps?: number;
  breathing?: string;
}
export interface GuideSequence {
  source: string;
  notes: string[];
  steps: { name:string; text:string; sideLabel?:string; breathing?:string; perSide?:boolean; seconds?:number }[];
}
export interface ReadinessSpec {
  schedule?: {
    fridayRecovery?: import("./friday-recovery.ts").FridayRecoverySpec;
    trainingOptions: ReadinessSpec["relax"];
    exclusiveGroups: string[][];
    balanceMinutes?: number;
    warmupMinutes?:number; morningMinutes?:number; winterMinutes?:number; cooldownMinutes?:number;
    recoveries: string[]; source: string; standard: number[]; reduced: number[];
    adjacent: string[][]; fixed: boolean; manualBefore: Record<string,string>; manualAfter: Record<string,string>;
    specific?: string; guideVariants: string[];
  };
  warmups?: Record<string,GuideSequence>;
  stretches?: Record<string,GuideSequence>;
  companionQuestion?: string;
  bars?: { move: string; kind: "low" | "high"; checks: string[]; source: string }[];
  age: string;
  venue: string;
  questions: ReadinessQuestion[];
  variants: VariantRule[];
  moveDay: string;
  school?: { exam: string; highSchool: string; beforeTest: string; movePE: string };
  recovery: string;
  relax: { id: string; label: string; seconds?: number; week3Seconds?: number; text: string }[];
}
export interface ReadinessResult {
  medical?: boolean;
  decision: DayDecision;
  symptoms: Symptoms;
  recovery?: Recovery;
  variants: string[]; // 空字符串表示照常版；空数组不开练
  relax: string[];
  notices: string[];
  optionalRest: boolean;
}
interface EventBase {
  id: string;
  date: string;
  symptoms: Symptoms;
}
export interface ActivityEvent extends EventBase {
  schema: typeof ACTIVITY_FORMAT;
  category: ActivityKind;
  minutes: number;
}
export interface ReadinessEvent extends EventBase {
  schema: typeof DAY_FORMAT;
  decision: DayDecision;
  recoveryAssignmentId?: string;
  guide?: "warmup" | "stretch";
  guideCourseRecordId?: string;
  relax?: RelaxKind[];
  relaxIds?: string[];
  allowedRelax?: string[];
  priorId?: string;
  priorDate?: string;
  recovery?: Recovery;
  fall?: "fall" | "near";
  medical?: boolean;
  pending?: boolean; // 已命中停止项，安全问题还没答完
  allowedVariants?: string[];
  checkedIds?: string[]; // 补完的待核事件
  teenSafetyChecked?: true; // 本次补答含新版青少年题，不记题目或答案
  recoveredIds?: string[]; // 本次半量开练前满足恢复问题的限制编号，完成证明另查
  supervision?: "family" | "accompanied" | "solo";
  equipmentChecked?: true;
  courseRecordId?: string; // 开练时必填
  batchId?: string;
  variant?: string;
  half?: boolean;
  part?: number;
  parts?: number;
}
export type DayEvent = ActivityEvent | ReadinessEvent;
export interface DayState {
  date: string;
  decision: DayDecision;
  symptoms: Symptoms;
  pendingIds: string[];
  pendingDates?: Record<string, string>;
  allowedRelax?: string[];
  recheckOn?: string;
  familyRequired?: boolean;
  fallIds: string[];
  medicalIds: string[];
  completedStartIds: string[];
  closedStartIds: string[];
  conflict?: boolean;
  allowedVariants?: string[];
  recoveries: { id: string; date: string; kind: Recovery }[];
  starts: { id: string; courseRecordId: string; batchId: string; variant: string; half: boolean; part: number; parts: number; supervision?: ReadinessEvent["supervision"] }[];
  blocked: boolean;
}

const SYM = ["pain", "dizzy", "chest"] as const;
const blank = (): Symptoms => ({ pain: false, dizzy: false, chest: false });
export const hasSymptoms = (s?: Partial<Symptoms>) => SYM.some(k => s?.[k] === true);
const union = (into: Symptoms, other?: Symptoms) => { for (const k of SYM) if (other?.[k]) into[k] = true; };
const stopped = (d: DayDecision) => DAY_DECISIONS.indexOf(d) < 3;
const stricter = (a: DayDecision, b: DayDecision): DayDecision =>
  DAY_DECISIONS.indexOf(a) <= DAY_DECISIONS.indexOf(b) ? a : b;
const unique = <T>(items: T[]) => [...new Set(items)];
const id = (s: unknown): s is string => typeof s === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(s);
const list = (x: unknown, test: (v: any) => boolean) => Array.isArray(x) && x.every(test) && unique(x).length === x.length;
export const variantDecision = (v: string): DayDecision =>
  v.startsWith("minimum-") ? "最低可行" : ["short", "pe", "lower", "hot"].includes(v) ? "精简版" : "照常";

const WALK_IDS = ["walk30","stroll","slow","mindful"];
const relaxId = (x: unknown) => typeof x === "string" && (WALK_IDS.includes(x) || RELAX_KINDS.some(k => k === x));
function sameKinds(ids: string[], kinds: string[]) {
  const actual = unique(ids.map(x => WALK_IDS.includes(x) ? "walk" : x));
  return actual.length === kinds.length && actual.every(k => kinds.includes(k));
}

export function priorProblem(e: DayEvent, events: DayEvent[]): string | null {
  if (e.schema === DAY_FORMAT && e.priorId &&
      !events.some(old => old.id === e.priorId && old.date === e.priorDate && old.schema === DAY_FORMAT && old.pending))
    return "补答须与原来的待核记录和日期一致";
  return null;
}

export function validateDayEvent(raw: unknown): Issue[] {
  const issues: Issue[] = [];
  const err = (path: string, message: string) => { issues.push({ level: "error", path, message }); };
  const r = raw as Record<string, any>;
  if (!r || typeof r !== "object" || ![DAY_FORMAT, ACTIVITY_FORMAT].includes(r.schema)) {
    err("schema", "不是当天状态或其他运动记录");
    return issues;
  }
  const keys = ["schema", "date", "id", "symptoms"];
  if (!id(r.id)) err("id", "记录编号格式不对");
  if (typeof r.date !== "string" || !/^\d{4}-\d\d-\d\d$/.test(r.date) ||
    !Number.isFinite(Date.parse(r.date)) || new Date(r.date).toISOString().slice(0, 10) !== r.date) err("date", "日期要写成有效的年-月-日");
  if (!r.symptoms || Object.keys(r.symptoms).length !== 3 || !SYM.every(k => typeof r.symptoms[k] === "boolean")) err("symptoms", "只记疼痛、头晕、胸闷三项是或否");
  if (r.schema === ACTIVITY_FORMAT) {
    keys.push("category", "minutes");
    if (!ACTIVITY_KINDS.includes(r.category)) err("category", "请选择已有的运动类别");
    if (!Number.isInteger(r.minutes) || r.minutes < 1 || r.minutes > 1440) err("minutes", "请按当天实际分钟数填写正整数");
  } else {
    keys.push("priorDate", "priorId", "allowedRelax", "relaxIds", "decision", "medical", "allowedVariants", "relax", "recovery", "fall", "pending", "checkedIds", "teenSafetyChecked", "recoveredIds");
    if (r.guide !== undefined || r.guideCourseRecordId !== undefined || r.recoveryAssignmentId !== undefined) {
      keys.push("guide","guideCourseRecordId","recoveryAssignmentId");
      if (r.courseRecordId !== undefined || r.priorId !== undefined || r.relaxIds || r.relax ||
          r.checkedIds || r.recoveredIds || r.pending || r.medical || r.recovery || r.fall ||
          (r.recoveryAssignmentId !== undefined
            ? !id(r.recoveryAssignmentId) || r.guide !== undefined || r.guideCourseRecordId !== undefined ||
              !["照常","按非训练日过"].includes(r.decision)
            : !id(r.guideCourseRecordId) || !["warmup","stretch"].includes(r.guide) ||
              !["照常","精简版","最低可行"].includes(r.decision)))
        err("guide", "请单独记录已做的环节或独立恢复课，停止信号另行记录");
    }
    if (!DAY_DECISIONS.includes(r.decision)) err("decision", "当天结论不认识");
    if (r.relax !== undefined && (!list(r.relax, k => RELAX_KINDS.includes(k)) || (r.relax.length && r.decision !== "按非训练日过"))) err("relax", "只选按非训练日过时实际做了哪些");
    if (r.allowedRelax !== undefined && !list(r.allowedRelax, relaxId)) err("allowedRelax", "允许放松的项目编号不对");
    if (r.relaxIds !== undefined && (!list(r.relaxIds, relaxId) || !r.relaxIds?.length || !Array.isArray(r.relax) ||
      !list(r.relax, k => RELAX_KINDS.includes(k)) || !sameKinds(r.relaxIds, r.relax)))
      err("relaxIds", "请按实际完成的放松项目记对应类别");
    if (r.priorId !== undefined || r.priorDate !== undefined) {
      if (!id(r.priorId) || r.priorId === r.id || typeof r.priorDate !== "string" || !/^\d{4}-\d\d-\d\d$/.test(r.priorDate) ||
        !Number.isFinite(Date.parse(r.priorDate)) || new Date(r.priorDate).toISOString().slice(0,10) !== r.priorDate || r.priorDate > r.date ||
        r.pending || r.courseRecordId || !(r.checkedIds?.length === 1 && r.checkedIds[0] === r.priorId && r.decision === "照常" ||
          !r.checkedIds?.length && r.decision === "今天不练"))
        err("priorId", "补答须逐条对应原来的待核记录");
    }
    if (r.teenSafetyChecked !== undefined && (r.teenSafetyChecked !== true || !r.priorId || !r.priorDate ||
        r.decision !== "照常" || r.checkedIds?.length !== 1 || r.checkedIds[0] !== r.priorId))
      err("teenSafetyChecked", "新版青少年补答只能核对一条指定的待核记录");
    if (r.medical !== undefined && typeof r.medical !== "boolean") err("medical", "就医限制只能是是或否");
    if (r.pending !== undefined && typeof r.pending !== "boolean") err("pending", "待核标记只能是是或否");
    if (r.recovery !== undefined && !["adult", "teen", "senior"].includes(r.recovery)) err("recovery", "病后恢复条件不认识");
    if (r.decision === "生病停练" && !r.recovery) err("recovery", "请保留病后恢复条件");
    if (r.fall !== undefined && !["fall", "near"].includes(r.fall)) err("fall", "摔倒标记不认识");
    if ((r.medical || r.pending || r.recovery || r.fall || hasSymptoms(r.symptoms)) && !["今天不练", "生病停练"].includes(r.decision)) err("decision", "有停止信号，今天不能开练");
    for (const k of ["checkedIds", "recoveredIds"]) {
      if (r[k] !== undefined && (!list(r[k], id) || r[k].includes(r.id))) err(k, "只关联其他有效事件的编号");
    }
    if (r.pending && r.checkedIds?.length) err("checkedIds", "待核问题没答完，不能清除限制");
    const limited = r.decision === "最低可行" || r.decision === "精简版";
    if (r.allowedVariants !== undefined && !list(r.allowedVariants, v => COURSE_VARIANTS.includes(v) && variantDecision(v) === r.decision)) err("allowedVariants", "当天允许版本和结论不符");
    if ((r.variant === "hot" || (Array.isArray(r.allowedVariants) && r.allowedVariants.includes("hot"))) &&
        ((r.allowedVariants !== undefined && (!Array.isArray(r.allowedVariants) || r.allowedVariants.length !== 1 || r.allowedVariants[0] !== "hot")) ||
          r.allowedRelax?.length || r.relax?.length || r.recoveryAssignmentId || r.half || r.part > 1 || r.parts > 1))
      err("allowedVariants", "天热少一组不能叠加其他版本、半量、拆课或独立恢复项目");
    if (limited && r.courseRecordId === undefined && !Array.isArray(r.allowedVariants)) err("allowedVariants", "请保留本次允许的版本");
    if (r.courseRecordId !== undefined) {
      if (Array.isArray(r.allowedVariants) && !r.allowedVariants.includes(r.variant)) err("variant", "这次不允许所选版本");
      if (EQUIPMENT_VARIANTS.some(v => v === r.variant)) {
        keys.push("equipmentChecked");
        if (r.equipmentChecked !== true) err("equipmentChecked", "这次还没有核对场地和器材");
      }
      if (r.supervision !== undefined && !["family","accompanied","solo"].includes(r.supervision)) err("supervision", "陪护核对结果不认识");
      keys.push("supervision", "courseRecordId", "batchId", "variant", "half", "part", "parts");
      if (!id(r.courseRecordId) || !id(r.batchId)) err("courseRecordId", "开练须绑定课程和发布批次");
      if ((r.variant !== "" && !COURSE_VARIANTS.includes(r.variant)) || r.decision !== variantDecision(String(r.variant))) err("variant", "开练版本和结论不符");
      if (typeof r.half !== "boolean" || (r.half && r.variant)) err("half", "半量不可叠加其他版本");
      if (![r.part, r.parts].every(Number.isSafeInteger) || r.part < 1 || r.part > r.parts) err("part", "课程部分序号不对");
    }
    if (r.recoveredIds?.length && !r.half) err("recoveredIds", "病后首次只开半量");
  }
  if (Object.keys(r).some(k => !keys.includes(k))) err("", "有多余字段，不要保存逐题回答或备注");
  return issues;
}

/** 旧成人成品曾把周日视为固定空日，无法据此判断跨周相邻关系。 */
export function moveDayNotice(text: string): string {
  if (text.includes("这一练挪到周日") || text.includes("周末集中") && !text.includes("跨周也要看")) {
    return "改期前请在周课表核对前后两练，跨周也要看。只选符合间隔要求的空日，挪不开就跳过。请更新配套模板查看最新说明。";
  }
  return text;
}

/** 同时核对题意对应的结论和可交付版本。不能把旧缓存里的缺题当成本人已答“否”。 */
export function isTeenSafetyReady(spec?: ReadinessSpec | null): boolean {
  if (spec?.age !== "a13" || spec.venue !== "bw" || !Array.isArray(spec.questions) || !Array.isArray(spec.variants)) return false;
  const question = (id: string) => {
    const matches = spec.questions.filter(q => q?.id === id);
    const q = matches[0];
    return matches.length === 1 && typeof q.text === "string" && q.text.trim() && typeof q.notice === "string" && q.notice.trim() ? q : undefined;
  };
  const hit = question("hit-head"), medical = question("head-medical"), hot = question("hot");
  const stop = (q: ReadinessQuestion | undefined, requiresMedical: boolean) =>
    q?.outcome === "今天不练" && (q.medical ?? false) === requiresMedical && q.recovery == null && q.symptom == null &&
    q.variants == null && q.relax == null && q.optionalRest == null;
  const versions = spec.variants.filter(v => v?.id === "hot");
  const v = versions[0];
  return stop(hit, false) && stop(medical, true) &&
    hot?.outcome === "精简版" && hot.recovery == null && hot.symptom == null && !(hot.medical ?? false) && hot.optionalRest == null &&
    hot.relax == null && Array.isArray(hot.variants) && hot.variants.length === 1 && hot.variants[0] === "hot" &&
    versions.length === 1 && v.setsLess === 1 && Object.keys(v).every(k => ["id", "setsLess", "label", "evidence"].includes(k)) &&
    v.label === "天热少一组" && Array.isArray(v.evidence) && v.evidence.length === 1 && v.evidence[0] === "这天每个动作少做一组" &&
    Array.isArray(spec.schedule?.guideVariants) && spec.schedule.guideVariants.includes("hot");
}

export function decideReadiness(spec: ReadinessSpec, selected: string[], day?: string): ReadinessResult {
  if (!Array.isArray(spec?.questions) || !spec.questions.length || !list(selected, x => spec.questions.some(q => q?.id === x))) throw Error("状态问题已变化，请刷新后重新核对");
  if (spec.age === "a13" && !isTeenSafetyReady(spec)) throw Error("青少年练前规则不完整，请联网刷新后再核对。");
  const hits = spec.questions.filter(q => selected.includes(q.id));
  let decision: DayDecision = "照常";
  const symptoms = blank();
  let recovery: Recovery | undefined;
  const notices: string[] = [];
  const caps = spec.variants.filter(v => !v.day || v.day === day).map(v => v.id);
  let variants = ["", ...caps], relax = spec.relax.map(r => r.id);
  let restricted = false, rest = false;
  const pe = day === "A" && selected.includes("pe");
  for (const q of hits) {
    if (!DAY_DECISIONS.includes(q.outcome)) throw Error("当天规则不完整，请刷新");
    decision = stricter(decision, q.outcome);
    if (q.symptom) symptoms[q.symptom] = true;
    recovery = q.recovery ?? recovery;
    if (q.notice) notices.push(q.notice);
    if (q.outcome === "照常" && !q.variants) continue;
    // 体育课后 A 日始终省掉跳跃。其他训练日照普通精简版。
    const allowed = (q.variants ?? []).map(v => v === "pe" || (q.id === "exam" && pe) ? (pe ? "pe" : "short") : v);
    variants = variants.filter(v => allowed.includes(v));
    relax = relax.filter(v => q.relax?.includes(v));
    rest ||= !!q.optionalRest;
    restricted = true;
  }
  if (spec.age === "a13" && selected.includes("hot")) {
    // 不把其他调整的组数、替代或挪日许可套到天热版。
    rest = false;
    relax = [];
    if (!variants.length && !stopped(decision)) {
      notices.length = 0;
      notices.push("今天没有同时符合这些条件的课程。先不开始，不用改选照常或补练。");
    }
  }
  const medical = hits.some(q => q.medical) || symptoms.chest;
  if (medical || hasSymptoms(symptoms)) decision = "今天不练";
  if (spec.age === "a13" && stopped(decision)) {
    // 停练、病后或仅非训练日的提示不能同时要求使用者减组或照常练。
    const relevant = hits.filter(q => q.notice && (q.medical || q.symptom || q.recovery ||
      q.outcome === "今天不练" || q.outcome === "生病停练" || q.outcome === decision));
    if (decision === "按非训练日过" && selected.includes("hot")) {
      notices.splice(0, notices.length, "今天按非训练日过，没有共同适用的放松项目。先休息，不补练。");
    } else {
      notices.splice(0, notices.length, ...stoppedNotices(spec.age, relevant));
    }
  }
  if (spec.age === "a65" && stopped(decision)) {
    notices.splice(0, notices.length, ...stoppedNotices(spec.age, hits));
  }
  if (stopped(decision)) variants = [];
  else if (!restricted) variants = variants.filter(v => v === "" || v === "grip" || EQUIPMENT_VARIANTS.some(id => id === v));
  if (!restricted || decision === "今天不练" || decision === "生病停练" || recovery) relax = [];
  return { decision, symptoms, ...(medical ? { medical: true } : {}), ...(recovery ? { recovery } : {}), variants, relax, notices, optionalRest: rest && !medical && !recovery && !stopped(decision) };
}

/** 服务端快照只在同日沿用。跨日仍带未核、病后和摔倒限制，显式证据由服务端核对。 */
export function foldDay(date: string, events: DayEvent[], base?: DayState | null): DayState {
  const same = base?.date === date;
  const result: DayState = {
    date, decision: same ? base.decision : "照常", symptoms: same ? { ...base.symptoms } : blank(),
    medicalIds: [...(base?.medicalIds ?? [])],
    pendingIds: [...(base?.pendingIds ?? [])], fallIds: [...(base?.fallIds ?? [])],
    recoveries: [...(base?.recoveries ?? [])], starts: same ? [...base.starts] : [],
    completedStartIds: same ? [...base.completedStartIds] : [], closedStartIds: same ? [...base.closedStartIds] : [],
    blocked: same && base.blocked, ...(base?.conflict ? { conflict: true } : {}),
  };
  if (same && base.allowedVariants) result.allowedVariants = [...base.allowedVariants];
  if (same && base.allowedRelax) result.allowedRelax = [...base.allowedRelax];
  if (base?.familyRequired !== undefined) result.familyRequired = base.familyRequired;
  if (base?.recheckOn) result.recheckOn = base.recheckOn;
  const pending = new Map(Object.entries(base?.pendingDates ?? {}));
  for (const e of events) if (e.date <= date && e.schema === DAY_FORMAT && e.pending) pending.set(e.id, e.date);
  const checked = new Set<string>();
  for (const e of events) {
    if (e.date > date) continue;
    if (e.symptoms.chest || (e.schema === DAY_FORMAT && e.medical)) result.medicalIds.push(e.id);
    if (e.schema === DAY_FORMAT) {
      if (e.pending) result.pendingIds.push(e.id);
      else for (const id of e.checkedIds ?? []) {
        // 旧端合并补答没有逐条注明发生日，只认同日完成。跨日须重新分开核对。
        if (pending.get(id) === (e.priorDate ?? e.date)) checked.add(id);
      }
      if (e.fall === "fall") result.fallIds.push(e.id);
      if (e.recovery && !result.recoveries.some(x => x.id === e.id)) result.recoveries.push({ id: e.id, date: e.date, kind: e.recovery });
    }
    if (e.date !== date) continue;
    union(result.symptoms, e.symptoms);
    if (e.schema === ACTIVITY_FORMAT) continue;
    result.decision = stricter(result.decision, e.decision);
    // 旧限制没有留下具体项目，不能借重新答题放宽。仅记完成的事实不改变已有范围。
    const scope = e.allowedRelax ?? (e.decision !== "照常" && !e.courseRecordId && !e.guide && !e.recoveryAssignmentId && !e.relaxIds?.length ? [] : undefined);
    if (scope) result.allowedRelax = result.allowedRelax ? result.allowedRelax.filter(x => scope.includes(x)) : [...scope].sort();
    const allowed = e.courseRecordId ? [e.variant!] : e.allowedVariants;
    if (allowed) result.allowedVariants = result.allowedVariants ? result.allowedVariants.filter(v => allowed.includes(v)) : [...allowed];
    if (e.courseRecordId && !result.starts.some(s => s.id === e.id)) {
      const { id, courseRecordId, batchId, variant, half, part, parts } = e as Required<ReadinessEvent>;
      if (result.starts.some(s => s.batchId !== batchId || s.variant !== variant || s.half !== half || s.part === part)) result.conflict = true;
      result.starts.push({ id, courseRecordId, batchId, variant, half, part, parts, ...(e.supervision ? {supervision:e.supervision} : {}) });
    }
  }
  result.pendingIds = unique(result.pendingIds.filter(id => !checked.has(id))).sort();
  result.pendingDates = Object.fromEntries(result.pendingIds.filter(id => pending.has(id)).map(id => [id, pending.get(id)!]));
  result.medicalIds = unique(result.medicalIds).sort();
  result.fallIds = unique(result.fallIds).sort();
  result.recoveries.sort((a, b) => a.id.localeCompare(b.id));
  result.starts.sort((a, b) => a.part - b.part || a.id.localeCompare(b.id));
  if (hasSymptoms(result.symptoms)) result.decision = "今天不练";
  result.blocked ||= stopped(result.decision) || result.starts.some(s => result.allowedVariants && !result.allowedVariants.includes(s.variant));
  return result;
}

/** 已停练时不能再记训练类活动，但不能因此丢掉不适。 */
export function safetyOnly(event: ActivityEvent): ReadinessEvent {
  return { schema: DAY_FORMAT, id: event.id, date: event.date, decision: "今天不练", symptoms: event.symptoms };
}

export function dayEventBlock(state: DayState, event: DayEvent): string | null {
  const errors = validateDayEvent(event);
  if (errors.length) return errors[0].message;
  if (event.date !== state.date) return "请按档案当地日期重新核对";
  if (event.schema === DAY_FORMAT && event.relaxIds?.length && (state.decision !== "按非训练日过" ||
    state.conflict || state.medicalIds.length || state.pendingIds.length || state.fallIds.length || state.recoveries.length ||
    event.relaxIds.some(id => !state.allowedRelax?.includes(id)))) return "今天不能再做这项放松";
  if (event.schema === DAY_FORMAT && (event.recoveryAssignmentId || event.guide)) {
    if (state.conflict || state.medicalIds.length || state.pendingIds.length || state.fallIds.length ||
        hasSymptoms(state.symptoms) || state.decision==="今天不练" || state.decision==="生病停练")
      return "当天限制未解除，请先核对";
    if (event.recoveryAssignmentId && (state.recoveries.length || state.starts.some(s=>!state.closedStartIds.includes(s.id))))
      return "先核对恢复条件或结束正在进行的正式课";
    if (state.blocked && !(event.recoveryAssignmentId && state.decision==="按非训练日过" && event.decision===state.decision))
      return "今天不能继续这项活动";
  }
  if (event.schema === DAY_FORMAT && !event.courseRecordId) return null; // 始终可以追加限制
  if (event.schema === ACTIVITY_FORMAT && ["散步", "太极和广场舞"].includes(event.category)) return null;
  if (state.conflict) return "有重复开练待复核";
  if (state.blocked || stopped(state.decision) || hasSymptoms(state.symptoms)) return "今天不再训练";
  if (state.medicalIds.length) return "先问医生并核对针对本次情况的同意";
  if (state.fallIds.length) return "摔倒后先做触发评估并问医生";
  if (state.pendingIds.length) return "先补完安全问题";
  if (event.schema === ACTIVITY_FORMAT) return state.recoveries.length ? "病后恢复要求尚未完成" : null;
  if (state.recoveries.some(r => r.kind === "senior")) return "生病后先问医生，完成复核并从起始期第一周重新开始";
  if (state.recoveries.some(r => r.date >= event.date || !event.half || !event.recoveredIds?.includes(r.id))) return "先核对病后恢复要求，回来第一次只用半量";
  if (state.allowedVariants && !state.allowedVariants.includes(event.variant!)) return "这次训练的版本和已保存的限制不符";
  if (stricter(state.decision, event.decision) !== event.decision) return "不能改成更强的版本";
  if (state.closedStartIds.includes(event.id) || state.completedStartIds.includes(event.id)) return "这一部分已经结束";
  if (state.starts.some(s => s.id === event.id && s.courseRecordId === event.courseRecordId && s.batchId === event.batchId && s.part === event.part && s.half === event.half && s.variant === event.variant && s.parts === event.parts)) return null;
  if (state.starts.some(s => s.id === event.id || s.courseRecordId === event.courseRecordId)) return "不能重新使用开练编号或重复开同一部分";
  if (state.starts.some(s => s.batchId !== event.batchId || s.half !== event.half || s.variant !== event.variant || s.parts !== event.parts)) return "今天已开过另一组课，不能换课或换版本";
  if (event.part !== state.starts.length + 1 || state.starts.some(s => !state.completedStartIds.includes(s.id))) return "请按顺序继续同一组课，每部分只练一次";
  return null;
}
