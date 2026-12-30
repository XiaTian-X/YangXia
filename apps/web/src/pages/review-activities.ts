import { weekday, isCalendarDate, isLessonProduct, type ReviewForm } from "@yangxia/course-core";
import { electiveTitle } from "./week-planning.ts";
import type { ReviewFormResponse } from "../types.ts";

const names: Record<string, string> = {
  lunch: "午餐后散步", walk: "晚餐后散步", mindful: "晚餐后正念散步",
  stretch: "全身拉伸", ride: "慢骑", slow: "慢走",
};
const statuses = {
  completed: "已收到完成记录", started: "已开始，结果待核对",
  skipped: "已结束，未记完成", scheduled: "这次尚未核实完成",
};
const clock = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

/** 只读当前复盘周的发布明细。旧端只有合计时，不按总数、散步类别或提醒猜测做过哪一项。 */
export function reviewActivities(
  form: Pick<ReviewForm, "start" | "end" | "product" | "age" | "seniorSwitch">,
  calendar: ReviewFormResponse["calendar"] | undefined,
  today?: string,
) {
  if (!calendar?.managed || form.seniorSwitch || !isLessonProduct(form.product) ||
    form.age !== (form.product.startsWith("18-39岁-") ? "a18" : "a40")) return null;
  const rows = calendar.activities;
  if (!Array.isArray(rows) || !rows.length || rows.length !== calendar.recovery) return [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (!row || !isCalendarDate(row.date) || row.date < form.start || row.date > form.end ||
      typeof row.relaxId !== "string" || !Object.hasOwn(names, row.relaxId) ||
      typeof row.status !== "string" || !Object.hasOwn(statuses, row.status) ||
      ((row.start !== undefined || row.end !== undefined) &&
        (typeof row.start !== "string" || typeof row.end !== "string" ||
         !clock.test(row.start) || !clock.test(row.end) || row.start >= row.end))) return [];
    if (row.elective !== undefined && (row.elective !== "full-stretch" || row.relaxId !== "stretch" ||
        form.product !== "18-39岁-居家版" || weekday(row.date) !== 5 || row.start !== "20:00" || row.end !== "20:20")) return [];
    const key = row.date + "/" + row.relaxId;
    if (seen.has(key)) return [];
    seen.add(key);
  }
  const electives = rows.filter(row => row.elective);
  if (electives.length !== (calendar.electiveCount ?? 0) ||
      electives.filter(row => row.status === "completed").length !== (calendar.electiveCompleted ?? 0)) return [];
  // 按服务端给出的档案当地日期判断。缺日期时不借用浏览器的今天引导办结。
  const localDay = today && isCalendarDate(today) ? today : undefined;
  return rows.slice().sort((a, b) => a.date.localeCompare(b.date) || (a.start ?? "").localeCompare(b.start ?? ""))
    .map(row => ({
      key: row.date + "/" + row.relaxId,
      when: row.date.slice(5).replace("-", "/") + (row.start ? " " + row.start + "–" + row.end : ""),
      name: row.elective ? electiveTitle : names[row.relaxId], status: row.status, elective: row.elective,
      state: row.status === "scheduled" && localDay && row.date > localDay ? "已安排" : statuses[row.status],
      today: row.date === localDay,
      past: !!localDay && row.date < localDay,
    }));
}
