import { addDays, isCalendarDate, type NextChoice } from "@yangxia/course-core";
import type { ReviewFormResponse, ScheduleResponse } from "../types.ts";
import { hasPublishedCourse, inPrescription, savedDraft, skipMainToday } from "./week-planning.ts";
import { weekSuggestion } from "./WeekComposer.tsx";
import { matchesEndRevision, validWithdrawal, type EndRevision } from "./end-revision.ts";

/** 保留提交时的原周与去向。网络中断后，不能用当前表单或仅凭“已有复盘”当回执。 */
export interface ReviewSubmission {
  expectedVersion: number;
  startDate: string;
  week: number;
  reviewJson: Record<string, unknown>;
  reviewMd: string;
  next?: NextChoice;
  repeatInstead: boolean;
  undoNextSegment?: true;
}

function canonical(value: unknown) {
  return JSON.stringify(value, (_, obj) => obj && typeof obj === "object" && !Array.isArray(obj)
    ? Object.fromEntries(Object.keys(obj).sort().map(k => [k, obj[k]])) : obj);
}

export function reviewMatch(before: ReviewFormResponse, sent: ReviewSubmission, read: ReviewFormResponse, revision?: EndRevision) {
  const old = before.form;
  if (sent.undoNextSegment && (sent.next || sent.repeatInstead ||
      !validWithdrawal(before, before.crossSegment, revision))) return "different";
  const row = read.weeks.find(w => w.start === old.start);
  if (sent.expectedVersion !== before.version || sent.startDate !== old.start || sent.week !== old.week ||
      !Number.isSafeInteger(read.version) || read.form.start !== old.start || read.form.product !== old.product || read.form.week !== old.week ||
      read.form.segment !== old.segment || row?.n !== old.segment || row.week !== old.week) return "different";
  const targetVersion = sent.expectedVersion + 1;
  const receiptMatches = matchesEndRevision(revision, read.endReceipt, targetVersion);
  // 后来又有写入时，原周内容可能已被再次更正。只核对这次保存的事实，不能沿用当时的结论。
  // 也可能本次请求未送达，只有另一台设备写了这一个版本。没有对应回执时只读对照。
  const laterWrite = read.version > targetVersion || read.version === targetVersion && !read.endReceipt;
  if (revision && laterWrite && row.saved && read.saved?.record.start === old.start &&
      read.saved.record.week === old.week && !sent.next && !sent.repeatInstead)
    return receiptMatches ? "savedEarlier" : "compareLatest";
  if (read.version === sent.expectedVersion && canonical(read.saved) === canonical(before.saved) &&
      read.historical === before.historical && (!sent.undoNextSegment ||
        !read.endReceipt && read.today === before.today && read.templateHash === before.templateHash &&
        canonical(read.weeks) === canonical(before.weeks) &&
        canonical(read.crossSegment) === canonical(before.crossSegment))) return "unchanged";
  if (read.version !== targetVersion || !receiptMatches ||
      !row.saved || read.saved?.md !== sent.reviewMd ||
      canonical(read.saved.record) !== canonical(sent.reviewJson)) return "different";
  // 更正原周时不允许悄悄推周，改为重练也只能替换最后那一周。
  const expected = before.weeks.map(({ n, start, week }) => ({ n, start, week }));
  if (sent.undoNextSegment) {
    // 同一笔办理必须同时读回原周内容、段末办理编号和只撤去最后一段的周列表。
    expected.pop();
  } else if (sent.repeatInstead) {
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
  product: string;
  draft?: string;
  published?: string;
  manual?: string;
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
  // 保留旧成品的意向供核对，不能把旧课号或失效日期当成本周第一练。
  const usable = eligible.filter(d => !cal.staleDates?.includes(d) && !cal.unknownFormalDates?.includes(d));
  const draft = usable.find(d => {
    const rows = savedDraft(cal, d);
    return rows.length > 0 && rows.every(e => e.kind !== "formal" || !!e.day && data.days.includes(e.day));
  });
  const published = usable.find(d => cal.published.some(e => e.date === d && e.kind === "formal" && hasPublishedCourse(data, e)));
  const free = usable.filter(d => !cal.clearedDates?.includes(d) && !cal.drafts.some(e => e.date === d) &&
    !cal.published.some(e => e.date === d) && (d !== date || !skipMainToday(cal)));
  const suggestion = weekSuggestion(cal, usable, cal.drafts.filter(e => eligible.includes(e.date)), date)
    .formal.find(e => e.day && data.days.includes(e.day) && free.includes(e.date));
  return { segment: active.n, week: active.week, start: cal.weekStart, today: date, templateHash, version,
    product: active.product, draft, published, suggestion: suggestion?.date, manual: free[0] };
}

export function matchesDestination(a: ReviewHandoff, b?: ReviewHandoff) {
  return !!b && a.today === b.today && a.templateHash === b.templateHash && a.version === b.version &&
    a.product === b.product && a.start === b.start && a.segment === b.segment && a.week === b.week &&
    a.draft === b.draft && a.published === b.published && a.suggestion === b.suggestion && a.manual === b.manual;
}
