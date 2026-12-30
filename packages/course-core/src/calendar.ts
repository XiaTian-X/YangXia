import { hasFridayRecovery } from "./friday-recovery.ts";
import { addDays, dateInZone, dayNumber, hhmmInZone, isCalendarDate } from "./date.ts";
import { isLessonProduct, lessonDayText } from "./lesson-label.ts";
import type { ReadinessSpec } from "./day.ts";

export interface TimedEntry {
  templateHash?: string;
  date: string;
  kind: "formal" | "recovery" | "empty";
  start?: string;
  end?: string;
  day?: string;
  relaxId?: string;
  elective?: "full-stretch";
}

export function weekday(date: string) {
  return ((dayNumber(date) + 3) % 7 + 7) % 7 + 1;
}

/** 只返回成品允许比较的当地日。身份、培训、当天限制、原发布和同日冲突另核。 */
export function fridayRecoveryWindow(
  spec: ReadinessSpec, product: string, week: number, reduced: boolean, weekStart: string,
) {
  if (product !== "18-39岁-居家版" || reduced !== false || !isCalendarDate(weekStart) ||
      !hasFridayRecovery(spec, week)) return;
  const { isoDay, start, end } = spec.schedule!.fridayRecovery!;
  const date = addDays(weekStart, (isoDay - weekday(weekStart) + 7) % 7);
  return { date, start, end };
}

/** 日历窗口从档案的今天开始。求下次边界用当地钟面，不能假设每天恰好 24 小时。 */
export function scheduleWindow(now: Date, zone: string) {
  const today = dateInZone(now, zone);
  const n = weekday(today);
  const sunday = addDays(today, 7 - n);
  const open = n === 7 || (n === 6 && hhmmInZone(now, zone) >= "1800");
  let lo = 0, hi = 48 * 3600 * 1000;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    const probe = new Date(now.getTime() + mid);
    if (dateInZone(probe, zone) !== today || (n === 6 && !open && hhmmInZone(probe, zone) >= "1800")) hi = mid;
    else lo = mid;
  }
  return { today, through: open ? addDays(sunday, 7) : sunday, nextStart: open ? addDays(sunday, 1) : undefined, millisecondsUntilRefresh: hi };
}

const clock = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
export function clockMinutes(value: string) {
  return Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
}

/** 从当前处方周及适用规则取出活动时长。 */
export function timelineProblem(items: TimedEntry[], spec: ReadinessSpec, week: number, protectedIds?: ReadonlySet<string>) {
  const schedule = spec.schedule;
  if (items.some(e => e.elective !== undefined) && !hasFridayRecovery(spec, week))
    return "当前成品或本周未开放全身拉伸选修，请保留原安排。";
  const options = schedule && (items.some(e => e.kind === "formal") ? schedule.trainingOptions :
    spec.relax.filter(o => schedule.recoveries.includes(o.id)));
  return timelineIssue(items, options?.map(option => ({
    id: option.id, label: option.label,
    seconds: week >= 3 && option.week3Seconds ? option.week3Seconds : option.seconds,
  })), schedule?.exclusiveGroups ?? [], protectedIds);
}

/** 一天按 [开始,结束) 占用。网页预览和服务端同样核对，预留时段不代替实际练习时长。 */
export function timelineIssue(
  items: TimedEntry[],
  options: { id: string; label: string; seconds?: number }[] | undefined,
  exclusiveGroups: string[][],
  // 调整只重算尚未发生的项目。调用方须先按原安排编号核实事实和预留时段。
  protectedIds?: ReadonlySet<string>,
) {
  const elective = items.find(x => x.elective !== undefined);
  if (elective && (elective.elective !== "full-stretch" || elective.kind !== "recovery" ||
      elective.relaxId !== "stretch" || !isCalendarDate(elective.date) || weekday(elective.date) !== 5 ||
      elective.start !== "20:00" || elective.end !== "20:20" ||
      items.some(x => x.date !== elective.date || x.kind === "formal" || x.relaxId === "ride" ||
        (x !== elective && x.elective !== undefined))))
    return "全身拉伸选修仅可安排在没有主课的周五 20:00–20:20，不能与慢骑同选。";
  if (!items.length || items.some(x => x.kind === "empty")) return items.length === 1 ? null : "留空不能与其他安排并存";
  if (items.filter(e => e.kind === "formal").length > 1) return "一天只能选一节正式课";
  if (!options) return "请先更新支持周课表的计划模板";
  const ids = new Set<string>();
  let end = "";
  for (const item of [...items].sort((a, b) => (a.start ?? "").localeCompare(b.start ?? ""))) {
    if (!item.start || !item.end || !clock.test(item.start) || !clock.test(item.end) || item.start >= item.end)
      return "请填写当天有效的开始和结束时间，不跨午夜";
    if (item.start < end) return "时间重叠，请为每个项目单独留出时段";
    end = item.end;
    if (item.kind === "formal") continue;
    const option = options.find(o => o.id === item.relaxId);
    if (!option) return "本人成品未开放该活动，或不能与正式训练同日安排";
    if (ids.has(option.id)) return "同一活动不重复安排";
    ids.add(option.id);
    if (protectedIds?.has(option.id)) continue;
    const seconds = option.seconds;
    if (seconds && (clockMinutes(end) - clockMinutes(item.start)) * 60 < seconds)
      return `${option.label}至少预留 ${Math.ceil(seconds / 60)} 分钟`;
  }
  if (exclusiveGroups.some(group => group.filter(x => ids.has(x)).length > 1)) return "这些活动是同一时段的替代选项，请只选一项";
  return null;
}

export interface WeekRules {
  product?: string;
  start: string;
  days: string[];
  target: number;
  schedule: NonNullable<ReadinessSpec["schedule"]>;
  reduced: boolean;
}

export function suggestedDay(rules: WeekRules, date: string) {
  const { schedule, reduced, days } = rules;
  const index = (reduced ? schedule.reduced : schedule.standard).indexOf(weekday(date));
  return index < 0 ? undefined : days[schedule.fixed ? 0 : index];
}

/** 预排也核对相邻两日，不能因此提前占用下一处方周的次数。 */
export function adjacentFormalProblem(rules: WeekRules, formal: ReadonlyMap<string, string>, date: string, day: string) {
  for (const delta of [-1, 1]) {
    const other = addDays(date, delta);
    if (!formal.has(other)) continue;
    const [earlier, later] = delta < 0 ? [formal.get(other), day] : [day, formal.get(other)];
    if (rules.schedule.adjacent.some(([a, b]) => a === earlier && b === later)) continue;
    const pair = delta < 0 ? [other, date] : [date, other];
    const next = isLessonProduct(rules.product) ? "请在周课表另选可用空日，挪不开就跳过这次" : "请按成品核对日期";
    return pair.join(" 与 ") + " 的正式训练需要间隔。" + next;
  }
  return null;
}

/** 合并前后实际记录、未撤发布和本次变更后核对。自然周换日不重置处方。 */
export function formalProblem(rules: WeekRules, formal: ReadonlyMap<string, string>) {
  const { start, target, schedule, days, reduced } = rules;
  const current = [...formal].filter(([date]) => date >= start && date <= addDays(start, 6));
  if (current.length > target) return `从 ${start} 起这一处方周最多 ${target} 次正式训练`;
  const used = new Set<string>();
  for (const [date, day] of current) {
    if (!days.includes(day)) return `${date} 的训练日不在本周训练单，请先核对实际记录`;
    if (schedule.fixed) {
      if (!(reduced ? schedule.reduced : schedule.standard).includes(weekday(date))) return `${date} 不在成品指定日期，不挪日或补课`;
    } else if (used.has(day)) return `${date} 的 ${lessonDayText(rules.product, day)}在同一处方周已安排或已练过`;
    used.add(day);
    const issue = adjacentFormalProblem(rules, formal, date, day);
    if (issue) return issue;
  }
  return null;
}
