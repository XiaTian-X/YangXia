import { isCalendarDate } from "@yangxia/course-core";
import type { ReviewFormResponse } from "../types.ts";

export interface EndRevision {
  state: "update" | "unchanged" | "hold";
  operationId: string;
  message: string;
  changes: { date: string; from: string; to: string }[];
}

export type Withdrawal = { segment: number; start: string };

/** 只接受与原表单中最后一段逐项相符的联办预览。不得根据文案或周次减少猜测撤回对象。 */
export function validWithdrawal(data: ReviewFormResponse, target: Withdrawal | undefined, revision?: EndRevision) {
  const option = data.crossSegment, last = data.weeks.at(-1), prior = data.weeks.at(-2);
  return !!option && option.blocked === false && !!data.saved && data.historical && !!target &&
    Number.isSafeInteger(target.segment) && target.segment === data.form.segment + 1 &&
    typeof target.start === "string" && isCalendarDate(target.start) && !!data.today &&
    isCalendarDate(data.today) && target.start > data.today &&
    option.start === target.start && option.segment === target.segment &&
    last?.n === target.segment && last.start === target.start && last.week === 1 &&
    prior?.n === data.form.segment && prior.week === 4 &&
    revision?.state === "update" && validEndRevision(revision);
}

const text = (value: unknown) => typeof value === "string" && !!value.trim();

/** 不能把缺了段末影响的预览降为普通更正。同日多份也逐条显示，不按日期合并。 */
export function validEndRevision(r: EndRevision) {
  return !!r && ["update", "unchanged", "hold"].includes(r.state) && text(r.operationId) &&
    text(r.message) && Array.isArray(r.changes) && (r.state !== "update" || r.changes.length > 0) &&
    r.changes.every(c => !!c && typeof c.date === "string" && isCalendarDate(c.date) && text(c.from) && text(c.to));
}

// 保存请求可能没有收到回执。始终用确认前看到的办理编号核对原周，不能用返回的新编号替换。
export function matchesEndRevision(preview: EndRevision | undefined, receipt: ReviewFormResponse["endReceipt"], version: number) {
  if (!preview) return receipt === undefined;
  return validEndRevision(preview) && receipt?.operationId === preview.operationId &&
    receipt.profileVersion === version && receipt.state === preview.state && text(receipt.message);
}

export function confirmationLabel(revision: EndRevision | undefined, repair: boolean, withdrawal?: Withdrawal) {
  if (withdrawal) return (repair ? "更新结论" : "保存更正") + "并撤回第 " + withdrawal.segment + " 段";
  if (revision?.state === "hold") return "只保存更正，暂不开段";
  if (repair) return revision?.state === "update" ? "确认更新段末结论" : "确认核对段末结论";
  return revision?.state === "update" ? "确认更正并更新段末结论" : "确认更正并保存";
}
