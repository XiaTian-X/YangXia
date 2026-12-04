// 练前报告日只表示何时知道，不能据此推断发生日，也不能用一份早先的评估自动解除新的报告。
import { DAY_FORMAT, type DayEvent } from "./day.ts";

type RecordData = Record<string, any>;
type Reason = "摔倒" | "生病住院";

const calendarDate = (value: unknown): value is string =>
  typeof value === "string" && /^\d{4}-\d\d-\d\d$/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;

/** 不带关联的旧评估照旧校验，但不能关闭新报告。 */
export function triggerLinkShape(r: RecordData): string | null {
  if (r.dayEventIds === undefined) return null;
  const ids: unknown = r.dayEventIds;
  if (!Array.isArray(ids) || !ids.length || new Set(ids).size !== ids.length ||
    !ids.every(id => typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id))) return "请逐条选择核对过的报告编号，不能重复";
  if (r.kind !== "触发" || !Array.isArray(r.reasons) || !r.reasons.some((s: string) => s === "摔倒" || s === "生病住院"))
    return "只有摔倒或生病住院的触发评估可以关联报告";
  if (!calendarDate(r.eventDate) || !calendarDate(r.date) || !calendarDate(r.doctorDate) ||
    r.doctorCleared !== true || r.doctorDate < r.eventDate || r.doctorDate > r.date)
    return "请填写实际发生日和医生同意日期。医生同意不能早于最近一次事件或晚于评估";
  if (r.eventDates !== undefined && (!r.reasons.includes("摔倒") || !Array.isArray(r.eventDates) ||
    !r.eventDates.every(calendarDate) || new Set(r.eventDates).size !== r.eventDates.length ||
    [...r.eventDates].sort().pop() !== r.eventDate)) return "多次摔倒分别填实际日期，eventDate 写最近一次";
  return null;
}

function matches(r: RecordData, event: DayEvent, reason: Reason): boolean {
  if (event.schema !== DAY_FORMAT || !r.reasons.includes(reason)) return false;
  if (reason === "生病住院") return !!event.recovery && r.eventDate <= (event.priorDate ?? event.date);
  // 同一次摔倒可能在多台设备或隔天重报。一份评估也能按实际日期登记多次摔倒。
  const dates: string[] = r.eventDates ?? [r.eventDate];
  return event.fall === "fall" && dates.some(d => d <= (event.priorDate ?? event.date));
}

export function triggerLinkProblem(r: RecordData, events: DayEvent[] = []): string | null {
  const shape = triggerLinkShape(r);
  if (shape || r.dayEventIds === undefined) return shape;
  for (const id of r.dayEventIds) {
    const rows = events.filter(e => e?.id === id);
    if (rows.length !== 1) return "关联的当天报告不存在或编号重复";
    if (!matches(r, rows[0], "摔倒") && !matches(r, rows[0], "生病住院"))
      return "原因须与本人核对的报告一致。实际发生日不能晚于报告日";
  }
  return null;
}

export function linkedTrigger(r: RecordData, events: DayEvent[], id: string, reason: Reason, by: string): boolean {
  if (!r || !Array.isArray(r.dayEventIds) || !r.dayEventIds.includes(id) || r.date > by || triggerLinkProblem(r, events)) return false;
  return matches(r, events.find(e => e.id === id)!, reason);
}

/** 多条报告关联同一份评估时只按原评估中的实际发生次数计算。 */
export function linkedFallDates(assessments: { raw: RecordData }[], events: DayEvent[]): string[] {
  return assessments.flatMap(({ raw: r }) => {
    if (!r || !Array.isArray(r.dayEventIds) || triggerLinkProblem(r, events) ||
      !events.some(e => e && r.dayEventIds.includes(e.id) && matches(r, e, "摔倒"))) return [];
    return r.eventDates ?? [r.eventDate];
  });
}
