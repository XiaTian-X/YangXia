import { addDays, isCalendarDate, type NextChoice } from "@yangxia/course-core";
import type { ReviewFormResponse, ScheduleResponse } from "../types.ts";
import { inPrescription, savedDraft } from "./week-planning.ts";
import { weekSuggestion } from "./WeekComposer.tsx";

/** 保留提交时的原周与去向。网络中断后，不能用当前表单或仅凭“已有复盘”当回执。 */
export interface ReviewSubmission {
  expectedVersion: number;
  startDate: string;
  week: number;
  reviewJson: Record<string, unknown>;
  reviewMd: string;
  next?: NextChoice;
  repeatInstead: boolean;
}

function canonical(value: unknown) {
  return JSON.stringify(value, (_, obj) => obj && typeof obj === "object" && !Array.isArray(obj)
    ? Object.fromEntries(Object.keys(obj).sort().map(k => [k, obj[k]])) : obj);
}

export function reviewMatch(before: ReviewFormResponse, sent: ReviewSubmission, read: ReviewFormResponse) {
  const old = before.form;
  const row = read.weeks.find(w => w.start === old.start);
  if (read.form.start !== old.start || read.form.product !== old.product || read.form.week !== old.week ||
      read.form.segment !== old.segment || row?.n !== old.segment || row.week !== old.week) return "different";
  if (read.version === sent.expectedVersion && canonical(read.saved) === canonical(before.saved) &&
      read.historical === before.historical) return "unchanged";
  if (read.version !== sent.expectedVersion + 1 || !row.saved || read.saved?.md !== sent.reviewMd ||
      canonical(read.saved.record) !== canonical(sent.reviewJson)) return "different";
  // 更正原周时不允许悄悄推周，改为重练也只能替换最后那一周。
  const expected = before.weeks.map(({ n, start, week }) => ({ n, start, week }));
  if (sent.repeatInstead) {
    if (!before.historical || expected.at(-2)?.start !== old.start) return "different";
    expected.at(-1)!.week = old.week;
  } else if (sent.next === "advance" || sent.next === "repeat") {
    if (before.historical || old.nextStart !== addDays(old.start, 7)) return "different";
    expected.push({ n: old.segment, start: old.nextStart, week: old.week + Number(sent.next === "advance") });
  }
  const historical = expected.at(-1)?.start !== old.start;
  if (historical !== read.historical || expected.length !== read.weeks.length) return "different";
  return expected.every(({ n, start, week }, i) =>
    n === read.weeks[i].n && start === read.weeks[i].start && week === read.weeks[i].week) ? "matched" : "different";
}

/** 页面内的一次定位，不缓存表单答案、正文或课程。 */
export interface ReviewHandoff {
  version: number;
  segment: number;
  week: number;
  start: string;
  templateHash: string;
  today: string;
  draft?: string;
  suggestion?: string;
}

export function reviewDestination(data: ScheduleResponse, profileId: string, code: string, version: number,
  target: Pick<ReviewHandoff, "segment" | "week" | "start">): ReviewHandoff | undefined {
  const { calendar: cal, currentSegment: active, date, templateHash } = data;
  if (!cal?.pilot || !templateHash || !isCalendarDate(date) || !isCalendarDate(cal.through) ||
      data.profileId !== profileId || data.code !== code || data.version !== version || data.hasConflict ||
      active?.n !== target.segment || active.week !== target.week || cal.weekStart !== target.start ||
      cal.weekEnd !== addDays(target.start, 6) || cal.paused || cal.entryRequired) return;
  const days: string[] = [];
  for (let d = date; d <= cal.through && days.length < 14; d = addDays(d, 1)) days.push(d);
  const eligible = days.filter(d => inPrescription(cal, d) && !cal.locked.includes(d));
  const draft = eligible.find(d => savedDraft(cal, d).length && !cal.staleDates?.includes(d));
  const suggestion = !draft && weekSuggestion(cal, eligible, cal.drafts.filter(e => eligible.includes(e.date)), date)
    .formal.find(e => e.day && data.days.includes(e.day) && !cal.published.some(p => p.date === e.date));
  return { segment: active.n, week: active.week, start: cal.weekStart, today: date, templateHash, version,
    draft, suggestion: suggestion ? suggestion.date : undefined };
}

export function matchesDestination(a: ReviewHandoff, b?: ReviewHandoff) {
  return !!b && a.today === b.today && a.templateHash === b.templateHash && a.version === b.version &&
    a.start === b.start && a.segment === b.segment && a.week === b.week && a.draft === b.draft && a.suggestion === b.suggestion;
}
