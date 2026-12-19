// 只采用服务端给出的建议日，合并已有选择后再按同一处方周核对。
// 预排只是意向，不能提前借用本周的时长、可发次数或动作预览。
import { clockMinutes, formalProblem, weekday } from "@yangxia/course-core";
import { useState, type Dispatch, type StateUpdater } from "preact/hooks";
import type { CalendarEntry, ScheduleCalendar, ScheduleResponse } from "../types.ts";

import { inPrescription, skipMainToday, timeIssues, withChanges, type Hold } from "./week-planning.ts";

export function weekSuggestion(cal: ScheduleCalendar, week: string[], changes: CalendarEntry[], today: string) {
  const existing = new Set(changes.map(e => e.date));
  const skip = (d: string) => d === today && skipMainToday(cal);
  const available = week.filter(d => !skip(d) && !cal.locked.includes(d) && !existing.has(d) &&
    !cal.published.some(e => e.date === d) && !cal.clearedDates?.includes(d));
  const known = withChanges(cal, changes.filter(e => inPrescription(cal, e.date)));
  const formal: CalendarEntry[] = [];
  const alongside = new Map<string, CalendarEntry[]>();
  if (cal.pilot) for (const d of week) {
    if (skip(d) || cal.locked.includes(d) || cal.clearedDates?.includes(d) || cal.staleDates?.includes(d)) continue;
    const day = (existing.has(d) ? changes : cal.published).filter(e => e.date === d);
    if (day.length && day.every(e => e.kind === "recovery" && cal.trainingOptions.some(o => o.id === e.relaxId))) {
      alongside.set(d, day);
    }
  }
  const skipped = new Map<string, string>();
  if (week.includes(today) && skip(today)) skipped.set(today, "今天有记录或限制，暂不自动安排。请在原手机“今天”核对。");
  for (const e of cal.suggestions) {
    if ((!available.includes(e.date) && !alongside.has(e.date)) || e.kind !== "formal" || !e.day) continue;
    if (cal.policy && inPrescription(cal, e.date)) {
      const issue = formalProblem(cal.policy, new Map(known).set(e.date, e.day));
      if (issue) {
        skipped.set(e.date, issue);
        continue;
      }
      known.set(e.date, e.day);
    }
    formal.push(e);
  }
  const other = available.filter(d => !formal.some(e => e.date === d));
  const policy = cal.policy;
  const recommended = policy && (policy.reduced ? policy.schedule.reduced : policy.schedule.standard);
  const manual = !!policy && !policy.schedule.fixed && recommended?.length === 0 && policy.days.length > 0;
  if (recommended) {
    for (const d of other) {
      if (skipped.has(d)) continue;
      if (manual) skipped.set(d, "可手选正式课");
      else if (!recommended.includes(weekday(d))) skipped.set(d, "成品未建议这天练正式课");
      else skipped.set(d, "已有训练或间隔限制");
    }
  }
  return { formal, other, skipped, manual, alongside };
}

export function MorningNotice({ cal }: { cal: ScheduleCalendar }) {
  return cal.policy?.schedule.fixed && !cal.policy.reduced
    ? <strong class="week-issue">请按成品在指定日上午训练。时段仅用于预留。</strong> : null;
}

export type Slot = { start: string; end: string };
export function Times({ label, slot, set, disabled }: {
  label: string; slot: Slot; set: Dispatch<StateUpdater<Slot>>; disabled: boolean;
}) {
  return <div class="week-times">
    {(["start", "end"] as const).map(field => {
      const name = field === "start" ? "开始" : "结束";
      return <label key={field} class="field">{name}
        <input type="time" required aria-label={label + name + "时间"} disabled={disabled}
          value={slot[field]} onChange={e => {
            const value = e.currentTarget.value;
            set(previous => ({ ...previous, [field]: value }));
          }}/>
      </label>;
    })}
  </div>;
}

export function WeekComposer({ data, suggestion, disabled, apply, holds }: {
  holds: Hold[];
  data: ScheduleResponse & { calendar: ScheduleCalendar };
  suggestion: ReturnType<typeof weekSuggestion>;
  disabled: boolean;
  apply: (rows: CalendarEntry[]) => void;
}) {
  const { calendar: cal } = data;
  const { other, manual, alongside } = suggestion;
  const [also, setAlso] = useState(false);
  const canCombine = suggestion.formal.some(e => alongside.has(e.date));
  const formal = suggestion.formal.filter(e => also || !alongside.has(e.date));
  const [training, setTraining] = useState<Slot>({ start: "", end: "" });
  const [weekend, setWeekend] = useState<Slot>({ start: "", end: "" });
  const [useWeekend, setUseWeekend] = useState(false);
  const [recovery, setRecovery] = useState<Slot>({ start: "", end: "" });
  const [activity, setActivity] = useState("");
  const [withTraining, includeTraining] = useState(true);
  const [omit, setOmit] = useState<string[]>([]);
  const include = !cal.pilot || withTraining;
  const planned = include ? formal.filter(e => !omit.includes(e.date)) : [];
  const remaining = include ? other : [...other, ...formal.filter(e => !alongside.has(e.date)).map(e => e.date)].sort();
  const customWeekend = useWeekend && planned.some(e => weekday(e.date) >= 6);
  const options = cal.recoveryOptions;
  const option = options.find(o => o.id === activity);
  // 两个场地只按各自已开放的成品活动轮换，不给主课或固定活动追加额外运动。
  const rotating = ["stretch", "ride", "slow", "mindful"].filter(id => options.some(o => o.id === id));
  const vary = cal.pilot && activity === "rotate" && rotating.length > 1;
  const budgetFor = (e: CalendarEntry) => inPrescription(cal, e.date) && e.day ? data.dayPreview[e.day]?.budgetMinutes ?? 0 : 0;
  const budget = Math.max(0, ...planned.map(budgetFor));
  const rows: CalendarEntry[] = planned.map(e => ({ ...e, ...(customWeekend && weekday(e.date) >= 6 ? weekend : training) }));
  for (const e of planned) rows.push(...(alongside.get(e.date) ?? []));
  if (option || vary) remaining.forEach((date, i) =>
    rows.push({ date, kind: "recovery", relaxId: vary ? rotating[i % rotating.length] : option?.id, ...recovery }));
  const ready = rows.every(e => e.start && e.end);
  const issue = ready && rows.map(row => {
    const problem = timeIssues(rows.filter(e => e.date === row.date), cal, holds)[0] ||
      row.kind === "formal" && clockMinutes(row.end!) - clockMinutes(row.start!) < budgetFor(row) && "正式课时段太短，请加长或逐日调整。";
    return problem && row.date + " · " + problem;
  }).find(Boolean);
  const canFill = canCombine || !!formal.length || !!other.length && !!options.length;
  return <section class="week-setup stack" id="week-settings" tabIndex={-1} aria-label="按建议安排">
    <h3 class="h3">{manual ? "逐日选择正式课" : canFill ? "填写时段，预览整周" : "核对整周安排"}</h3>
    {manual && <p>本周未指定建议日。请点日期，在“正式课”中按本周训练单逐日选择。</p>}
    {canCombine && <label class="check">
      <input type="checkbox" checked={also} disabled={disabled} onChange={e => setAlso(e.currentTarget.checked)}/>
      建议日已有日常活动时，也可加正式课，保留原活动
    </label>}
    {formal.length > 0 && <>
      {cal.pilot ? <label class="check formal">
        <input type="checkbox" checked={include} disabled={disabled} onChange={e => includeTraining(e.currentTarget.checked)}/>
        安排正式课 · 建议 {formal.length} 节
      </label> : <strong class="formal">正式课 · 建议安排 {formal.length} 节</strong>}
      {canCombine && also && !include && <small>要加正式课，请勾选“安排正式课”。</small>}
      {include && <>
        <MorningNotice cal={cal}/>
        {!!planned.length && <>
          <Times label="正式课统一" slot={training} set={setTraining} disabled={disabled}/>
          <small>{budget ? `当前处方周统一预留至少 ${budget} 分钟，手动环节另计。` : "放行后再核对每节课的时长和动作。"}</small>
        </>}
        {cal.pilot && <details class="week-custom">
          <summary>调整建议日或周末时间</summary>
          <div class="stack">
            {formal.map(e => <label class="check" key={e.date}>
              <input type="checkbox" checked={!omit.includes(e.date)} disabled={disabled} onChange={event => {
                const active = event.currentTarget.checked;
                setOmit(old => active ? old.filter(d => d !== e.date) : [...old, e.date]);
              }}/>{e.date.slice(5).replace("-", "/")} · {e.day} 日
            </label>)}
            {planned.some(e => weekday(e.date) >= 6) && <label class="check">
              <input type="checkbox" checked={useWeekend} disabled={disabled} onChange={e => setUseWeekend(e.currentTarget.checked)}/>
              周末用不同时间
            </label>}
            {customWeekend && <Times label="周末正式课" slot={weekend} set={setWeekend} disabled={disabled}/>}
          </div>
        </details>}
        {planned.length < formal.length && <small>未选的建议日暂不排正式课，原活动和训练目标不变。可点日期单独调整。</small>}
      </>}
    </>}
    {remaining.length > 0 && (options.length ? <>
      <label class="field">{include ? "其余" : "可安排的"} {remaining.length} 天 · 可选独立恢复活动
        <select aria-label="其余日期的独立恢复活动" value={vary ? "rotate" : option?.id ?? ""} disabled={disabled}
          onChange={e => setActivity(e.currentTarget.value)}>
          <option value="">留空休息</option>
          {cal.pilot && rotating.length > 1 && <option value="rotate">不同日期搭配不同活动</option>}
          {options.map(o => <option value={o.id} key={o.id}>{o.label}</option>)}
        </select>
      </label>
      {vary && <small>{remaining.map((date, i) => date.slice(5).replace("-", "/") + " " +
        options.find(o => o.id === rotating[i % rotating.length])!.label).join(" · ")}</small>}
      {(option || vary) && <Times label="独立恢复统一" slot={recovery} set={setRecovery} disabled={disabled}/>}
      <small>独立恢复单独记录，不计入正式训练次数。</small>
    </> : <small>这份成品没有可单独安排的恢复活动。其余日期可留空休息。</small>)}
    {issue && <span class="week-issue" role="alert">{issue}</span>}
    {rows.length > 0 && <button class="btn primary" disabled={disabled || !ready || !!issue}
      onClick={() => apply(rows)}>{manual || !include ? "填入独立恢复活动" : "按建议安排"}</button>}
    <small>{canFill ? "按档案当地时间安排。保留已选和明确留空的日期，预览后再发布。" :
      "点日期可逐日调整，已锁定的日期只能查看。"}</small>
  </section>;
}
