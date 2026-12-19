// 排课模型只比较本人明确允许的候选。日历、原题、日期、时间和原始偏好均留在服务端。
import { dateInZone, weekday } from "@yangxia/course-core";
import { z } from "zod";
import type { AuthActor } from "../auth/permissions.ts";
import type { ServerContext } from "../context.ts";
import { loadProfileState } from "../db/bundle.ts";
import { actualAssignments } from "../db/calendar.ts";
import { AppError } from "../db/lock.ts";
import { newId } from "../crypto/tokens.ts";
import { CalendarSchema, scheduleCalendar, validatePilotEntries } from "./calendar.ts";
import { currentDay } from "./day-ops.ts";

const clock = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
const period = z.object({ date: z.iso.date(), start: clock, end: clock }).strict().refine(p => p.start < p.end);
const preference = z.enum(["周日少外出", "活动换着来", "主课早点结束"]);
export const ScheduleComparison = CalendarSchema.pick({
  expectedVersion: true, templateHash: true, date: true, entries: true,
}).required().extend({
  // 只比较两个明确选择的活动，或一节主课的另一可用时段。选择顺序本身无意义。
  swap: z.tuple([z.iso.date(), z.iso.date()]).optional(),
  alternate: period.optional(),
  holds: z.array(period).max(56),
  preferences: z.array(preference).min(1).max(3).refine(p => new Set(p).size === p.length),
}).strict();

type Comparison = z.infer<typeof ScheduleComparison>;
type Slots = Comparison["entries"];
type Preference = Comparison["preferences"][number];
type Option = { entries: Slots; reasons: (Preference | "保留原方案")[]; changes: number };
const conflict = () => new AppError(409, "SCHEDULE_STALE", "安排或当天条件已经变化，请刷新后重新核对。");

function overlap(entries: Slots, holds: Comparison["holds"]) {
  return entries.some(r => r.kind !== "empty" && holds.some(h =>
    h.date === r.date && r.start < h.end && h.start < r.end));
}

const outside = new Set(["walk", "mindful", "slow"]);
function scores(entries: Slots, alternate?: Comparison["alternate"]) {
  const activities = entries.flatMap(e => e.kind === "recovery" && e.relaxId !== "lunch" ? [e] : [])
    .sort((a,b) => (a.date + a.start).localeCompare(b.date + b.start));
  const group = (id: string) => outside.has(id) ? "散步" : id;
  const main = entries.find(e => e.kind === "formal" && e.date === alternate?.date);
  return {
    "周日少外出": activities.filter(e => weekday(e.date) === 7 && outside.has(e.relaxId)).length,
    "活动换着来": activities.filter((e,i) => i > 0 && group(e.relaxId) === group(activities[i-1].relaxId)).length,
    "主课早点结束": main?.kind === "formal" ? Number(main.end.replace(":", "")) : 0,
  };
}

/** 只生成完整、相对规则版有真实偏好改进的候选。规则版或授权失效不能回退复用旧预览。 */
export function scheduleChoices(ctx: ServerContext, actor: AuthActor, id: string, input: Comparison) {
  const db = ctx.getDb(), t = ctx.templates.current(), now = ctx.now();
  const { meta, bundle } = loadProfileState(db, id);
  const cal = scheduleCalendar(db, t, id, now);
  const date = dateInZone(now, meta.timezone);
  if (!cal?.pilot || cal.entryRequired || cal.paused || !cal.weekStart || !cal.weekEnd ||
      input.expectedVersion !== meta.version || input.templateHash !== t.templateHash || date !== input.date ||
      input.entries.some(e => e.date < cal.weekStart! || e.date > cal.weekEnd! || cal.locked.includes(e.date)))
    throw conflict();
  const day = currentDay(db, id, bundle, t, date);
  if (day.blocked || day.conflict || day.pendingIds.length || day.medicalIds.length || day.fallIds.length ||
      day.recoveries.length || day.allowedVariants?.length === 0) throw conflict();
  const { entries, holds, swap, alternate, preferences } = input;
  function check(items: Slots) {
    if (overlap(items, holds)) throw new AppError(422, "HOLD", "与保留时段重叠，请调整后再试。");
    validatePilotEntries(db, t, actor, id, {
      expectedVersion: input.expectedVersion, date, templateHash: input.templateHash,
      action: "publish", pilotRevision: 1, entries: items,
    }, now);
  }
  check(entries);
  // 排序看整份处方周，改动和出站摘要仍只看本次候选。已过日的活动在网页可编辑范围之外。
  const published = actualAssignments(db, id, bundle, t.templateHash, cal.weekStart, cal.weekEnd);
  const edited = new Set(entries.map(e => e.date));
  const skipped = new Set(published.filter(e => e.activityState === "skipped").map(e => e.date + "/" + e.relaxId));
  const retained = published.flatMap<Slots[number]>(e =>
    e.kind === "recovery" && e.relaxId && e.start && e.end && !edited.has(e.date)
      ? [{ date: e.date, kind: "recovery", relaxId: e.relaxId, start: e.start, end: e.end }] : []);
  const scoreWeek = (items: Slots) => scores([...retained, ...items].filter(e =>
    e.kind !== "recovery" || !skipped.has(e.date + "/" + e.relaxId)), alternate);
  const original = scoreWeek(entries);
  const options: Option[] = [{ entries, reasons: ["保留原方案"], changes: 0 }];
  function offer(items: Slots) {
    const changed = new Set(items.flatMap((e,i) => e !== entries[i] ? [e.date] : []));
    if (!changed.size) return;
    const next = scoreWeek(items);
    const reasons = preferences.filter(key => next[key] < original[key]);
    if (!reasons.length || options.some(o => JSON.stringify(o.entries) === JSON.stringify(items))) return;
    try { check(items); }
    catch (e) {
      if (e instanceof AppError && e.status === 422) return;
      throw e;
    }
    options.push({ entries: items, reasons, changes: changed.size });
  }
  // 已发布、已保存的草稿、明确留空及当天受限的项目都不能当作模型自由选择的日期。
  const fixed = new Set([...cal.published, ...cal.drafts].map(e => e.date).concat(cal.clearedDates ?? []));
  if (day.decision !== "照常") fixed.add(date);
  if (swap) {
    const free = swap.map(d => entries.filter(e => e.date === d));
    const [a,b] = free.map(rows => rows[0]);
    if (!swap.some(d => fixed.has(d)) && swap[0] !== swap[1] && free.every(rows => rows.length === 1) &&
        a.kind === "recovery" && b.kind === "recovery" && a.relaxId !== b.relaxId &&
        a.relaxId !== "lunch" && b.relaxId !== "lunch") {
      offer(entries.map(e => e === a ? {...a, relaxId: b.relaxId} : e === b ? {...b, relaxId: a.relaxId} : e));
    }
  }
  if (alternate && !fixed.has(alternate.date)) {
    const main = entries.find(e => e.kind === "formal" && e.date === alternate.date);
    if (main?.kind === "formal" && alternate.end < main.end) {
      for (const option of [...options])
        offer(option.entries.map(e => e === main ? {...main, ...alternate} : e));
    }
  }
  return options;
}

export const scheduleInstruction = "只按给定偏好权衡匹配项和改动天数。匹配项越多越好，尽量减少改动。只输出 JSON 对象，order 是全部候选编号从优到次的无重复数组，reason 是首项匹配中的一个原值。不加其他字段、解释或代码围栏。";

export function scheduleSummary(options: Option[], preferences: Preference[]) {
  return {
    偏好: preferences,
    候选: options.map(o => ({ 编号: newId().slice(0, 8), 匹配: o.reasons, 改动天数: o.changes })),
  };
}

const ranking = z.object({ order: z.array(z.string()).max(4), reason: z.string() }).strict();

export function readRanking(raw: string, summary: ReturnType<typeof scheduleSummary>) {
  const { order, reason } = ranking.parse(JSON.parse(raw));
  const keys = summary.候选.map(c => c.编号);
  const first = keys.indexOf(order[0]);
  if (order.length !== keys.length || new Set(order).size !== keys.length || order.some(id => !keys.includes(id)) ||
      !summary.候选[first].匹配.some(r => r === reason)) throw new Error("模型排序无效");
  return { first, reason };
}
