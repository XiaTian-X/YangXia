import { weekday } from "@yangxia/course-core";
import type { CalendarEntry } from "../types.ts";
import { StretchChapters, stretchPreview } from "./StretchPreview.tsx";
import { activityBlock } from "./week-planning-view.ts";
import {
  electiveTitle, isElective, on, protectedActivity, sameEntries, savedDraft, timeIssues, type Hold, type Schedule,
} from "./week-planning.ts";

/** 只有服务端核过本人、培训和当前处方周才有这个入口。不能从星期或同名活动猜测可选修。 */
export function fridayOption(data: Schedule, date: string, current: CalendarEntry[], blocked: boolean, holds: Hold[]) {
  const { calendar: cal, currentSegment: segment } = data;
  const slot = cal.fridayRecovery;
  if (!slot || slot.date !== date || date < data.date || date > cal.through || weekday(date) !== 5 ||
      slot.start !== "20:00" || slot.end !== "20:20" || segment?.type !== "标准" || segment.week !== 2 ||
      activityBlock(data, date, blocked)) return;
  const sequence = stretchPreview(data, date, blocked, "rest");
  if (!sequence) return;
  const item: CalendarEntry = {
    date, start: slot.start, end: slot.end, kind: "recovery", relaxId: "stretch", elective: "full-stretch",
  };
  const published = on(cal.published, date);
  const saved = savedDraft(cal, date);
  const selected = current.filter(isElective);
  if (selected.length) {
    if (!sameEntries([item], selected)) return;
    return { item, sequence, selected: selected[0] };
  }
  const conflicts = (e: CalendarEntry) => e.kind !== "recovery" || e.relaxId === "ride" || e.relaxId === "stretch";
  // 发布、另存草稿和当前预览分开看。临时撤掉原项不能变成空位。
  if (cal.clearedDates?.includes(date) || [...published, ...saved, ...current].some(conflicts)) return;
  const reason = timeIssues([...current, item], cal, holds)[0];
  return { item, sequence, reason };
}

export function FridayRecovery({ option, data, disabled, change }: {
  option: ReturnType<typeof fridayOption>;
  data: Schedule;
  disabled: boolean;
  change: (add: boolean) => void;
}) {
  if (!option) return null;
  const { item, selected, sequence, reason } = option;
  const posted = on(data.calendar.published, item.date).some(isElective);
  const kept = protectedActivity(data.calendar, item);
  return <section class="activity-day" aria-label="周五恢复选修">
    <strong>{electiveTitle} · {item.start}–{item.end}</strong>
    <span>动作计时约 12 分钟，换姿和休息另留时间。选修单独记录，不补主课。</span>
    <span>与独立活动里的全身拉伸是同一套动作。想自定时间可选独立拉伸。两种拉伸和慢骑只选一项。</span>
    <details class="stretch-details">
      <summary>查看选修动作和示意图</summary>
      <StretchChapters sequence={sequence} recovery elective/>
    </details>
    {reason ? <span class="week-issue">{reason}</span> : !kept && <div class="row">
      <button class="btn small" type="button" disabled={disabled}
        onClick={() => change(!selected)}>{selected ? "移除这节选修" : "加入周五预览"}</button>
      <small>{selected ? posted ? "移除后须按日发布才会撤下选修。其他时段保留。" :
        "按日发布后再到原手机「今天」刷新。" : "只改预览，已排的散步保留。"}</small>
    </div>}
  </section>;
}
