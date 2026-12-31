import { addDays, buildReviewRecord, isCalendarDate } from "@yangxia/course-core";
import { newDocumentDraft } from "../lib/document-draft.ts";
import type { ReviewFormResponse, ScheduleCalendar, ScheduleResponse } from "../types.ts";
import type { ReviewEdits } from "./review-draft.ts";
import type { ReviewSubmission } from "./review-handoff.ts";
import { byDate, sameEntries, savedDraft } from "./week-planning.ts";

export type Returning = NonNullable<ScheduleCalendar["returning"]>;
export type Choice = "advance" | "repeat";
export type Preview = {
  ok: true; confirmation: string; start: string; end: string; week: number; attempt?: number;
  half: boolean; retired: number; gapRecorded: boolean; goalReverted?: string; goal:string; keepTraining:boolean;
};
export type Request = Pick<ReviewSubmission, "expectedVersion" | "startDate" | "week"> &
  Partial<Pick<ReviewSubmission, "reviewJson" | "reviewMd">> & {
    date: string; next: Choice; templateHash: string; operationId: string; intervalChecked: true; gapClear?: true;
  };
export type Option = { request: Request; preview: Preview };
export type Receipt = { ok: true; found: boolean; version: number; currentVersion: number; start?: string;
  week?: number; attempt?: number; gapRecorded?: boolean };

// 家庭站点不一定有安全上下文。操作编号只作本次办理的标识，授权和确认内容仍由服务端核对。
export function operationId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = bytes[6] & 15 | 64;
  bytes[8] = bytes[8] & 63 | 128;
  return Array.from(bytes, (n,i) => ([4,6,8,10].includes(i) ? "-" : "") + n.toString(16).padStart(2, "0")).join("");
}

export function needsGap(entry: Returning, trainings: unknown) {
  return !entry.saved && typeof trainings === "number" && trainings > 0
    ? entry.gapIfTrained ?? entry.gapRequired : entry.gapRequired;
}

export function matchesReturnWeek(schedule: ScheduleResponse, read: ReviewFormResponse) {
  const entry = schedule.calendar?.returning;
  const form = read?.form;
  return !!entry && !!read?.returnDue && !read.historical && !read.calendar?.paused && read.version === schedule.version &&
    !!schedule.templateHash && read.templateHash === schedule.templateHash && isCalendarDate(schedule.date) && read.today === schedule.date &&
    form?.start === entry.start && form.end === entry.end && form.week === entry.week && form.week === schedule.currentSegment?.week &&
    form.product === schedule.currentSegment.product && form.segment === schedule.currentSegment.n &&
    read.weeks.at(-1)?.start === form.start && !!read.saved === entry.saved &&
    (!entry.attempt || form.training?.attempt === entry.attempt);
}

export function originalSubmission(data: ReviewFormResponse, edits: ReviewEdits): ReviewSubmission {
  const { form } = data;
  return { expectedVersion: data.version, startDate: form.start, week: form.week, repeatInstead: false,
    reviewMd: newDocumentDraft(edits.md).content,
    reviewJson: buildReviewRecord(form, { ...edits.values, symptoms: form.symptomsLocked === true || edits.symptoms === "有" }) };
}

export function checkOption(request: Request, preview: Preview) {
  return preview?.ok === true && typeof preview.confirmation === "string" && !!preview.confirmation.trim() &&
    preview.start === request.date && preview.end === addDays(request.date, 6) &&
    preview.week === request.week + Number(request.next === "advance") &&
    (preview.attempt === undefined || Number.isSafeInteger(preview.attempt) && preview.attempt > 0) &&
    typeof preview.half === "boolean" && preview.gapRecorded === !!request.gapClear &&
    typeof preview.keepTraining === "boolean" && typeof preview.goal === "string" && preview.goal.length > 0 &&
    Number.isSafeInteger(preview.retired) && preview.retired >= 0;
}

// 回查接口已按同档、本人、操作号和预演确认核实原件。日期或办理内容不同，不能认领另一笔操作。
export function matchesReturnReceipt({ request, preview }: Option, receipt: Receipt) {
  return receipt?.ok === true && receipt.found === true && receipt.version === request.expectedVersion + 1 &&
    receipt.currentVersion >= receipt.version && receipt.start === preview.start && receipt.week === preview.week &&
    receipt.attempt === preview.attempt && receipt.gapRecorded === preview.gapRecorded;
}

export function matchesReturnSchedule(before: ScheduleResponse, { preview, request }: Option, latest?: ScheduleResponse) {
  const cal = latest?.calendar;
  if (!latest || !cal || latest.profileId !== before.profileId || latest.code !== before.code ||
      latest.version !== request.expectedVersion + 1 || latest.templateHash !== request.templateHash ||
      latest.date !== request.date || cal.weekStart !== preview.start || cal.weekEnd !== preview.end ||
      latest.currentSegment?.week !== preview.week || latest.currentSegment.n !== before.currentSegment?.n ||
      latest.currentSegment.product !== before.currentSegment?.product || cal.paused || cal.entryRequired || !before.calendar) return false;
  return byDate(before.calendar.drafts).every(d => sameEntries(savedDraft(before.calendar!, d), savedDraft(cal, d)));
}
