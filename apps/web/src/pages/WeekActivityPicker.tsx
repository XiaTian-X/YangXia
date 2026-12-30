import { weekday } from "@yangxia/course-core";
import { useEffect, useRef, useState } from "preact/hooks";
import { StretchDetails, stretchPreview } from "./StretchPreview.tsx";
import type { CalendarEntry } from "../types.ts";
import { Times, type Slot } from "./WeekComposer.tsx";
import { activityChange, activityReplacement, focusWeekTarget, formalOf, isElective, electiveTitle, plannedLesson, protectedActivity, type Hold, type Schedule } from "./week-planning.ts";
import { activityBlock, gapReason, repeatedDraftTimes } from "./week-planning-view.ts";

export type ActivityTime = { id: string; slot: Slot };
const label = (d: string) => d.slice(5).replace("-", "/") + " 周" + "一二三四五六日"[weekday(d) - 1];

/** 单日也能继续加第二项。多日模式每次进入都从零项开始，仅提交逐日核对后的本人选择。 */
export function WeekActivityPicker({ data, days, day, choices, holds, disabled, blocked, prior, apply, cancel, leave }: {
  data: Schedule; days: string[]; day?: string; choices: (d: string) => CalendarEntry[];
  holds: Hold[]; disabled: boolean; blocked: boolean; prior?: ActivityTime;
  apply: (rows: CalendarEntry[], setting: ActivityTime) => void; cancel: () => void; leave: (date: string) => void;
}) {
  const cal = data.calendar;
  const current = day ? choices(day) : [];
  const allowed = formalOf(current) ? cal.trainingOptions : cal.recoveryOptions;
  const reserved = day && [...current, ...cal.drafts, ...cal.published].some(r => r.date === day && isElective(r));
  const options = allowed.filter(o => !reserved || o.id !== "ride" && o.id !== "stretch").filter(o => !current.some(e => e.relaxId === o.id))
    .filter(o => {
      const old = activityReplacement(cal, current, o.id);
      return !old || !isElective(old) && !protectedActivity(cal, old);
    });
  const repeated = repeatedDraftTimes(data, days, choices, holds, blocked);
  const [id, choose] = useState(() => options.find(o => o.id === prior?.id)?.id ??
    options.find(o => repeated.has(o.id) && !activityReplacement(cal,current,o.id))?.id ??
    options.find(o => !activityReplacement(cal,current,o.id))?.id ?? options[0]?.id ?? "");
  const [selected, select] = useState<string[]>([]);
  // 本人刚填的时段按活动分别保留。切换项目时不能带走另一项的时间。
  const [edited, setEdited] = useState<Record<string, Slot>>({});
  const recent = prior?.id === id && prior.slot.start && prior.slot.end ? prior.slot : undefined;
  const draft = repeated.get(id);
  const targets = day ? [day] : selected.length ? selected : days.filter(d => !gapReason(data, d, choices(d), blocked));
  const reusable = draft && targets.length && targets.every(d => !activityBlock(data, d, blocked) &&
    !activityChange(cal, d, choices(d), holds, "add", id, draft).reason) ? draft : undefined;
  const replace = day ? activityReplacement(cal, current, id) : undefined;
  const oldTime = replace && { start: replace.start ?? "", end: replace.end ?? "" };
  const slot = edited[id] ?? oldTime ?? recent ?? reusable ?? { start: "", end: "" };
  const describe = (entry: CalendarEntry) => entry.kind === "formal" ? plannedLesson(data,entry).title :
    isElective(entry) ? electiveTitle : allowed.find(o => o.id === entry.relaxId)?.label ?? "待核对的活动";
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => { if (panel.current) focusWeekTarget(panel.current); }, []);
  const option = options.find(o => o.id === id);
  const stretch = day && option?.id === "stretch" && !formalOf(current) && stretchPreview(data, day, blocked, "rest");
  const candidates = (day ? [day] : days).map(date => {
    const rows = choices(date);
    const skip = day ? activityBlock(data,date,blocked) : gapReason(data,date,rows,blocked);
    const result = !skip && option && activityChange(cal, date, rows, holds, replace ? "replace" : "add", id, slot);
    const problem = skip || (!result ? "请重新选择活动" : result.reason);
    return { date, skip, rows: result ? result.items : [], problem, chosen: !!day || selected.includes(date) };
  });
  const chosen = candidates.filter(c => c.chosen);
  const first = chosen.find(c => c.problem);
  const skipList = candidates.filter(c => c.skip);
  const title = day ? label(day) + " · 选活动" : "只给选中的空日加活动";
  return <div class="week-setup stack" ref={panel} tabIndex={-1} role="group" aria-label={title}>
    <div class="row-between"><h3 class="h3">{title}</h3>
      <button class="btn small" onClick={cancel}>取消选择</button></div>
    {day && !!current.length && <div class="activity-kept">
      <strong>当天已有</strong>
      {current.map(item => <span key={item.day ?? item.relaxId}>
        {item.start || "待填"}–{item.end || "待填"}　{describe(item)}
        <b>{item === replace ? "将换下" : "保留"}</b>
      </span>)}
    </div>}
    {options.length > 0 ? <>
      <label class="field">独立活动
        <select value={id} aria-label="要加入的活动" disabled={disabled} onChange={e => choose(e.currentTarget.value)}>
          {options.map(o => <option key={o.id} value={o.id}>{o.label}{activityReplacement(cal,current,o.id) ? " · 换选" : ""}</option>)}
        </select>
      </label>
      {stretch && <StretchDetails sequence={stretch}/>}
      {replace && option && <div class="banner warn" role="status">
        「{describe(replace)}」和「{option.label}」只能选一个。确认换选后只改这项，取消则保留原选择。
      </div>}
      <Times label="补活动" slot={slot} disabled={disabled} set={update => setEdited(old => ({
        ...old, [id]: typeof update === "function" ? update(old[id] ?? slot) : update,
      }))}/>
      <small>{slot === recent && "沿用本次预留时段，可单独修改。"}
        {slot === reusable && "沿用本周草稿的时段，可调整。"}
        {option?.seconds && "至少预留 " + Math.ceil(option.seconds / 60) + " 分钟。"}加入预览不会自动发布。</small>
      {!day && <>
        <fieldset class="week-choices">
          <legend>请选择日期</legend>
          {candidates.filter(c => !c.skip).map(c => <label class="check" key={c.date}>
            <input type="checkbox" checked={c.chosen} disabled={disabled} onChange={e => select(e.currentTarget.checked ?
              [...selected, c.date] : selected.filter(d => d !== c.date))}/>{label(c.date)}
          </label>)}
        </fieldset>
        {!!skipList.length && <small>保持不动 · {skipList.map(c => label(c.date) + " " + c.skip).join("，")}</small>}
      </>}
      {first && <div class="week-issue" role="status">{label(first.date)} · {first.problem}</div>}
      <div class="row">
        <button class="btn primary" disabled={disabled || !chosen.length || !!first} onClick={() => {
          if (!disabled && chosen.length && !first) apply(chosen.flatMap(c => c.rows), { id, slot });
        }}>{replace ? "确认换选，加入预览" : "加入预览"}{!day && chosen.length > 0 && "（" + chosen.length + " 天）"}</button>
        {day && !current.length && !first?.skip && <button class="btn" disabled={disabled} onClick={() => leave(day)}>当天留空</button>}
      </div>
    </> : <span>没有可再添加的活动。</span>}
  </div>;
}
