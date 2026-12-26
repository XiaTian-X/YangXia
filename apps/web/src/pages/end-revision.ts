import { isCalendarDate } from "@yangxia/course-core";
import type { ReviewFormResponse } from "../types.ts";

export interface EndRevision {
  state: "update" | "unchanged" | "hold";
  operationId: string;
  message: string;
  changes: { date: string; from: string; to: string }[];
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

export function confirmationLabel(revision: EndRevision | undefined, repair: boolean) {
  if (revision?.state === "hold") return "只保存更正，暂不开段";
  if (repair) return revision?.state === "update" ? "确认更新段末结论" : "确认核对段末结论";
  return revision?.state === "update" ? "确认更正并更新段末结论" : "确认更正并保存";
}
