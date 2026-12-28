import { clockMinutes, weekday } from "@yangxia/course-core";
import type { Ref } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { CalendarEntry } from "../types.ts";
import { ModelSchedule } from "./ModelSchedule.tsx";
import {
  byDate, focusWeekTarget, formalOf, moveBlock, moveOptions, normalize, on, protectedActivity, timeIssues,
  type CalendarEdits, type Hold, type Schedule,
} from "./week-planning.ts";

const label = (d: string) => d.slice(5).replace("-", "/") + " 周" + "一二三四五六日"[weekday(d) - 1];

/** 移动的是一节已发主课。两天的调整只留在此预览，返回或失效时不改任一天的草稿。 */
export function MoveLesson({ data, from, dates, edits, holds, disabled, describe, review, cancel, halfOption, markDirty }: {
  data: Schedule;
  from: string;
  dates: string[];
  edits: CalendarEdits;
  holds: Hold[];
  disabled: boolean;
  describe: (item: CalendarEntry) => string;
  review: (items: CalendarEntry[]) => void;
  cancel: () => void;
  halfOption: Ref<HTMLInputElement>;
  markDirty: (dirty: boolean) => void;
}) {
  const { calendar: cal } = data;
  const lesson = formalOf(on(cal.published, from));
  const box = useRef<HTMLDivElement>(null);
  const [choice, setChoice] = useState<{ to: string; items: CalendarEntry[] }>();
  useLayoutEffect(() => {
    markDirty(!!choice);
    return () => markDirty(false);
  }, [!!choice, markDirty]);
  useEffect(() => {
    if (box.current) focusWeekTarget(box.current);
  }, []);
  if (!lesson) return null;
  const blocked = moveBlock(data, from) || (edits[from] && "这一天有未保存的调整，请先处理后再改日期。");
  const options = moveOptions(data, from, dates, edits);
  const valid = options.filter(o => !o.conflict);
  const chosen = valid.find(o => o.date === choice?.to);
  const items = chosen && choice ? choice.items : [];
  const target = formalOf(items);
  const budget = !target?.half && !Object.keys(lesson.picks ?? {}).length && data.dayPreview[lesson.day!]?.budgetMinutes;
  const tooShort = target?.start && target.end && budget && clockMinutes(target.end) - clockMinutes(target.start) < budget;
  const problems = byDate(items).flatMap(d => timeIssues(on(items, d), cal, holds).map(issue => label(d) + " · " + issue));
  const apply = (rows: CalendarEntry[]) => {
    if (chosen) setChoice({ to: chosen.date, items: rows });
  };
  return <div class="week-confirm stack" role="region" aria-label="改正式课日期" ref={box} tabIndex={-1}>
    <div class="row-between">
      <h3 class="h3">{label(from)} · {describe(lesson)} 改日期</h3>
      <button class="btn small" type="button" onClick={cancel}>保留原课表</button>
    </div>
    {blocked ? <div class="banner info">{blocked}</div> : <>
      {!valid.length ? <div class="banner info">没有合适的日期。请保留原课表，今天按手机允许的版本训练或跳过。</div> :
        <small>已核对训练周和相邻日，选日期后再核对两天的活动与时段。其他已发项目不会跟着搬走。</small>}
      <div class="row">
        {valid.map(o => {
          const issue = byDate(o.rows).some(d => timeIssues(on(o.rows, d), cal, holds).length);
          return <button type="button" class="btn" key={o.date} aria-pressed={o.date === chosen?.date} disabled={disabled}
            onClick={() => setChoice({ to: o.date, items: o.rows })}>
            {label(o.date)}{issue ? " · 须调整时段或活动" : ""}
          </button>;
        })}
      </div>
      {!!options.length && options.some(o => o.conflict) && <details open={!valid.length}>
        <summary>哪些日期不能改？</summary>
        {options.filter(o => o.conflict).map(o => <div key={o.date} class="muted">{label(o.date)} · {o.conflict}</div>)}
      </details>}
      {chosen && <>
        {chosen.notice && <div class="banner info" role="status">{chosen.notice}。</div>}
        <div class="week-columns">
          {byDate(items).map(d => <div class="stack week-editor" key={d}>
            <strong>{label(d)} · {d === from ? "移走主课" : "移入主课"}</strong>
            {on(items, d).map(item => {
              if (item.kind === "empty") return <small key="empty">当天留空</small>;
              const fixed = protectedActivity(cal, item);
              const name = describe(item);
              return <div key={item.relaxId || item.day} class={"week-slot " + item.kind}>
                <strong>{name}</strong>
                {fixed ? <div>{item.start}–{item.end} · 保留原记录</div> : <>
                  {item.kind === "formal" && !lesson.half && <label class="check">
                    <input type="checkbox" ref={halfOption} data-date={d} checked={!!item.half} disabled={disabled}
                      onChange={e => {
                        const half = e.currentTarget.checked;
                        apply(items.map(row => row === item ? { ...row, half } : row));
                      }}/>
                    半量安排 · 按中断或病后恢复要求核对
                  </label>}
                  <div class="week-times">
                    {(["start", "end"] as const).map(field =>
                      <label class="field" key={field}>{field === "start" ? "开始" : "结束"}
                        <input type="time" value={item[field] ?? ""} disabled={disabled}
                          aria-label={label(d) + name + (field === "start" ? "开始时间" : "结束时间")}
                          onChange={event => {
                            const value = event.currentTarget.value;
                            setChoice(prev => prev && ({ ...prev, items: prev.items.map(row =>
                              row.date === d && row.kind === item.kind && row.relaxId === item.relaxId
                                ? { ...row, [field]: value } : row) }));
                          }}/>
                      </label>)}
                  </div>
                  {item.kind === "recovery" && <button class="btn small" type="button" disabled={disabled}
                    onClick={() => apply(byDate(items).flatMap(day =>
                      normalize(day, on(items, day).filter(row => row !== item))))}>本次不排{name}</button>}
                </>}
              </div>;
            })}
          </div>)}
        </div>
        {!!budget && <small>正式课至少预留约 {budget} 分钟，手动环节请另留时间。</small>}
        {!!tooShort && <span class="week-issue">正式课时段太短，请加长。</span>}
        {problems.map(problem => <span class="week-issue" key={problem}>{problem}</span>)}
        {!!problems.length && <small>请调整时段、取消不适用的活动，或保留原课表。</small>}
        {!problems.length && !tooShort && <ModelSchedule data={data} entries={items} disabled={disabled} apply={apply} holds={holds}/>}
        <div class="row">
          <button class="btn primary" disabled={disabled || !!problems.length || !!tooShort}
            onClick={() => review(items)}>核对两天的安排</button>
          <button class="btn small" disabled={disabled}
            onClick={() => setChoice({ to: chosen.date, items: chosen.rows })}>重置这次预览</button>
        </div>
      </>}
    </>}
  </div>;
}
