// 预览按日期看本人选择，发布结果只看服务端。未安排的编辑占位不能传给计数。
import { addDays, clockMinutes } from "@yangxia/course-core";
import type { CalendarEntry, ScheduleCalendar } from "../types.ts";
import { byDate, empty, formalConflict, formalOf, inPrescription, isElective, needsDateReview, on, recoveryOf, sameEntries, savedDraft, timeIssues,
  type Hold, type Schedule } from "./week-planning.ts";

export function publishedDay(cal: ScheduleCalendar, date: string): CalendarEntry[] {
  const items = on(cal.published, date);
  return items.length ? items : cal.clearedDates?.includes(date) ? [empty(date)] : [];
}

export function weekCounts(dates: string[], choices: (d: string) => CalendarEntry[]) {
  const rows = dates.flatMap(choices);
  const selected = rows.filter(e => e.kind !== "empty");
  const electives = selected.filter(isElective).length;
  return {
    ...(electives ? { electives } : {}),
    days: byDate(selected).length, formal: selected.filter(e => e.kind === "formal").length,
    activities: recoveryOf(selected).length - electives, blank: byDate(rows.filter(e => e.kind === "empty")).length,
  };
}

// 同一自然周内，其他已经发布的日期不在本次写入中。改日跨周时只核对实际所选的两天。
export function publicationDays(today: string, cal: ScheduleCalendar, entries: CalendarEntry[]) {
  const dates = byDate(entries);
  if (!dates.length) return [];
  const days = allCalendarDays(today, cal);
  return days.find(week => dates.every(d => week.includes(d))) ?? dates.sort();
}

export function allCalendarDays(today: string, cal: ScheduleCalendar) {
  const dates: string[] = [];
  for (let d = today; d <= cal.through && dates.length < 14; d = addDays(d, 1)) dates.push(d);
  return [dates.filter(d => !cal.nextStart || d < cal.nextStart),
    dates.filter(d => cal.nextStart && d >= cal.nextStart)].filter(w => w.length);
}

export function activityBlock(data: Schedule, d: string, blocked: boolean) {
  const cal = data.calendar;
  if (cal.locked.includes(d)) return "已有记录，已锁定";
  if (needsDateReview(cal,d) || cal.unknownFormalDates?.includes(d)) return "原安排待重核";
  if (!cal.weekStart || !cal.weekEnd) return "训练周待核对";
  if (d < cal.weekStart) return "早于训练周起日";
  if (!inPrescription(cal, d)) return "尚未放行，只能预排";
  if (cal.paused || cal.entryRequired || data.hasConflict || blocked) return "请先核对排课中心的待办";
  if (d === data.date && cal.movingTodayBlocked) return "今天有记录或限制，请在原手机核对";
}

export function gapReason(data: Schedule, date: string, rows: CalendarEntry[], blocked: boolean) {
  const reason = activityBlock(data, date, blocked);
  if (reason) return reason;
  if (rows[0]?.kind === "empty" || data.calendar.clearedDates?.includes(date)) return "已主动留空";
  if (rows.length || on(data.calendar.published, date).length || savedDraft(data.calendar, date).length) return "已有安排";
  if (!data.calendar.recoveryOptions.length) return "本人成品没有可选活动";
}

/** 只参考当前预览仍采用的真实草稿。按活动编号、不同日期取样，不从多数时段推断例外。 */
export function repeatedDraftTimes(data: Schedule, days: string[], choices: (d: string) => CalendarEntry[],
  holds: Hold[], blocked: boolean) {
  const cal = data.calendar;
  const samples = new Map<string, { start: string; end: string }[]>();
  const result = new Map<string, { start: string; end: string }>();
  if (!cal.pilot || !cal.policy || blocked || !days.length) return result;
  const visible = allCalendarDays(data.date, cal).find(week => week.includes(days[0])) ?? [];
  const available = visible.filter(d => days.includes(d) && !activityBlock(data, d, blocked));
  const conflict = formalConflict(cal, available.flatMap(choices));
  for (const d of available) {
    if (publishedDay(cal, d).length || cal.withdrawableDates?.includes(d)) continue;
    const rows = savedDraft(cal, d);
    if (!rows.length || !sameEntries(rows, choices(d)) || timeIssues(rows, cal, holds).length) continue;
    const main = formalOf(rows);
    if (main) {
      if (conflict || !main.day || !data.days.includes(main.day) || !main.start || !main.end) continue;
      const budget = !main.half && !Object.keys(main.picks ?? {}).length && data.dayPreview[main.day]?.budgetMinutes;
      if (budget && clockMinutes(main.end) - clockMinutes(main.start) < budget) continue;
    }
    const options = main ? cal.trainingOptions : cal.recoveryOptions;
    for (const { relaxId, start, end } of recoveryOf(rows).filter(row => !isElective(row))) {
      if (!relaxId || !start || !end || !options.some(o => o.id === relaxId && o.seconds && o.seconds > 0)) continue;
      const times = samples.get(relaxId) ?? [];
      times.push({ start, end });
      samples.set(relaxId, times);
    }
  }
  for (const [id, times] of samples) {
    if (times.length >= 2 && times.every(t => t.start === times[0].start && t.end === times[0].end))
      result.set(id, times[0]);
  }
  return result;
}
