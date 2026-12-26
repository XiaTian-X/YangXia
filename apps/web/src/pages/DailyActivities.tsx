import { weekday } from "@yangxia/course-core";
import { useState } from "preact/hooks";
import type { CalendarEntry, ScheduleCalendar } from "../types.ts";
import { Times } from "./WeekComposer.tsx";
import { activityChange, addWalkPair, canPairWalks, reuseActivities, type DailyAction, type Hold, type Schedule } from "./week-planning.ts";

const actions = { add: "添加日常活动", change: "改时间 · 单次或多次", remove: "取消安排 · 单次或多次", reserve: "保留空闲时段" } as const;
const pairOption = "lunch+walk";
const shortDate = (date: string) => date.slice(5).replace("-", "/");

/** 每次都展开为当前周的明确日期。不凭同名活动推断将来应跟着改的项目。 */
export function DailyActivities({ cal, days, following, choices, disabled, holds, setHolds, apply }: {
  cal: ScheduleCalendar;
  days: string[];
  following?: string[];
  choices: (date: string) => CalendarEntry[];
  disabled: boolean;
  holds: Hold[];
  setHolds: (slots: Hold[]) => void;
  apply: (rows: CalendarEntry[], removing: boolean) => void;
}) {
  const [action, setAction] = useState<DailyAction>("add");
  const [id, setId] = useState("");
  const [slot, setSlot] = useState({ start: "", end: "" });
  const [lunch, setLunch] = useState({ start: "", end: "" });
  const [evening, setEvening] = useState({ start: "", end: "" });
  const [selected, setSelected] = useState<string[]>([]);
  const reserve = action === "reserve";
  const options = [...new Map([...cal.recoveryOptions, ...cal.trainingOptions].map(x => [x.id, x])).values()];
  const offerPair = action === "add" && canPairWalks(cal);
  const paired = offerPair && id === pairOption;
  const ready = paired ? !!lunch.start && !!lunch.end && !!evening.start && !!evening.end :
    (reserve || options.some(o => o.id === id)) && (action === "remove" || !!slot.start && !!slot.end);
  const adding = action === "add" || reserve;
  const plan = (adding ? days : [...days, ...(following ?? [])]).map(date => {
    const before = choices(date);
    const old = before.find(e => e.kind === "recovery" && e.relaxId === id);
    const change = paired ? addWalkPair(cal, date, before, holds, lunch, evening) :
      activityChange(cal, date, before, holds, action, id, slot);
    return { date, old, ...change };
  });
  // 只有自动添加活动需要排除起日前的意向。手选草稿、调整已存活动和预留时间仍可用。
  const intentOnly = (date: string) => action === "add" && !!cal.weekStart && date < cal.weekStart;
  const applicable = plan.filter(d => !d.reason && !intentOnly(d.date)).map(d => d.date);
  const chosen = plan.filter(d => selected.includes(d.date));
  const valid = ready && chosen.length > 0 && !chosen.some(d => d.reason);
  return <details class="week-daily">
    <summary>添加日常活动或保留时段</summary>
    <div class="stack">
      <label class="field">本次操作
        <select aria-label="日常活动操作" disabled={disabled} value={action} onChange={e => {
          setAction(e.currentTarget.value as DailyAction);
          if (id === pairOption) setId("");
          setSelected([]);
        }}>
          {Object.entries(actions).map(([value, text]) => <option value={value} key={value}>{text}</option>)}
        </select>
      </label>
      {reserve ? <small>仅用于本次编辑，不保存到课表。比较时由养夏服务端核对，模型看不到具体时段。</small> :
        <label class="field">独立活动
          <select aria-label="日常活动项目" disabled={disabled} value={id} onChange={e => {
            setId(e.currentTarget.value);
            setSelected([]);
          }}>
            <option value="">选择一项</option>
            {offerPair && <option value={pairOption}>午间和晚间散步（两次）</option>}
            {options.map(o => <option value={o.id} key={o.id}>{o.label}</option>)}
          </select>
        </label>}
      {paired ? <>
        <strong>午餐后散步</strong>
        <Times label="午间散步" slot={lunch} set={setLunch} disabled={disabled}/>
        <strong>晚餐后散步</strong>
        <Times label="晚间散步" slot={evening} set={setEvening} disabled={disabled}/>
        {lunch.start && evening.start && evening.start < lunch.start &&
          <small class="week-issue" role="status">晚间时段比午间早，请核对两次散步的时间。</small>}
        <small>填好两个时段后选日期。当天已排其中一项时，请单独添加另一项。</small>
      </> : action !== "remove" && <Times label={reserve ? "保留时段" : "日常活动"} slot={slot} set={setSlot} disabled={disabled}/>}
      {ready && <>
        {!adding && <small>可只改本次，也可勾选本次及以后的多次安排。逐日核对时段，未勾选的日期保持原样。
          {following?.length ? "本周、下周的修改请分别核对保存。" : ""}</small>}
        {adding && <div class="row">
          <button type="button" class="btn small" disabled={disabled || !applicable.length}
            onClick={() => setSelected(applicable)}>适用日期</button>
          <button type="button" class="btn small" disabled={disabled || !applicable.some(d => weekday(d) <= 5)}
            onClick={() => setSelected(applicable.filter(d => weekday(d) <= 5))}>适用工作日</button>
        </div>}
        <fieldset class="week-choices">
          <legend>{adding ? "选一天或多天" : "只更改勾选的日期"}</legend>
          {!adding && !plan.some(row => row.old) && <small>这段时间还没有选定的活动。</small>}
          {plan.filter(row => adding || row.old).map(({ date, reason, old }) => {
            const checked = selected.includes(date);
            return <label key={date} class="check">
              <input type="checkbox" checked={checked} disabled={disabled || !!reason && !checked}
                onChange={e => {
                  const on = e.currentTarget.checked;
                  setSelected(prior => on ? [...prior, date] : prior.filter(d => d !== date));
                }}/>
              <span>{shortDate(date)} 周{"一二三四五六日"[weekday(date) - 1]}
                {intentOnly(date) && " · 仅存意向，需手选"}
                {old && old.start && old.end && " · " + old.start + "–" + old.end}
                {following?.includes(date) && " · 下周"}
                {reason && <small> · {reason}</small>}
              </span>
            </label>;
          })}
        </fieldset>
        <button type="button" class="btn" disabled={disabled || !valid} onClick={() => {
          if (!valid) return;
          if (reserve) setHolds([...holds, ...chosen.map(({ date }) => ({ date, ...slot }))]);
          else apply(chosen.flatMap(d => d.items), action === "remove");
          setSelected([]);
        }}>{reserve ? "保留时段" : "填入预览"}（{chosen.length} 天）</button>
      </>}
      <small>单独调整请点日期，个人提醒可在手机“今天”页多次添加。</small>
    </div>
  </details>;
}

export function NextWeekActivities({ data, days, choices, disabled, holds, apply }: {
  data: Schedule;
  days: string[];
  choices: (date: string) => CalendarEntry[];
  disabled: boolean;
  holds: Hold[];
  apply: (rows: CalendarEntry[]) => void;
}) {
  const [selected, setSelected] = useState<string[]>([]);
  const { options, changes } = reuseActivities(data, days, choices, holds, selected);
  const chosen = options.filter(o => selected.includes(o.key));
  const valid = chosen.length && !chosen.some(o => o.reason);
  const labels = [...data.calendar.recoveryOptions, ...data.calendar.trainingOptions];
  if (!options.length) return null;
  return <details class="week-daily">
    <summary>用本周活动预填下周</summary>
    <div class="stack">
      <small>只带入勾选项目的时段，不复制主课或完成记录。下周先看预览，未放行的日期只能保存草稿。</small>
      <fieldset class="week-choices">
        <legend>本周 → 下周同一天</legend>
        {options.map(({ key, item, date, reason }) => {
          const checked = selected.includes(key);
          return <label class="check" key={key}>
            <input type="checkbox" checked={checked} disabled={disabled || !!reason && !checked}
              onChange={event => {
                const on = event.currentTarget.checked;
                setSelected(old => on ? [...old, key] : old.filter(k => k !== key));
              }}/>
            <span>{shortDate(item.date)} → {shortDate(date)} · {labels.find(o => o.id === item.relaxId)?.label ?? "待重核活动"}
              {" "}{item.start}–{item.end}{reason && <small> · {reason}</small>}</span>
          </label>;
        })}
      </fieldset>
      <button type="button" class="btn" disabled={disabled || !valid} onClick={() => {
        if (valid) apply(Object.values(changes).flat());
      }}>查看下周预览（{chosen.length} 项）</button>
    </div>
  </details>;
}
