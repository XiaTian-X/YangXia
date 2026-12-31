import { useEffect, useState } from "preact/hooks";
import { apiRequest, formatApiError } from "../lib/api.ts";
import type { CalendarEntry } from "../types.ts";
import { byDate, copy, formalConflict, halfOnly, on, plannedLesson, savedDraft, timeIssues, type Hold, type Schedule } from "./week-planning.ts";

export const monthDay = (date: string) => Number(date.slice(5, 7)) + " 月 " + Number(date.slice(8)) + " 日";

export function usePublicationCheck(data: Schedule, grantId: string, entries: CalendarEntry[] | undefined, replace = false) {
  const [status, setStatus] = useState<{key:string; error?:string}>();
  const body = entries && JSON.stringify({
    action:"publish", pilotRevision:1, date:data.date, expectedVersion:data.version, templateHash:data.templateHash,
    entries:entries.map(e => copy(e)), ...(replace && {confirmReplace:true}),
  });
  const key = JSON.stringify([data.profileId,grantId,body]);
  useEffect(() => {
    if (!body) { setStatus(undefined); return; }
    const request = new AbortController();
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(20000)]);
    apiRequest<{ok:true;version:number}>("/api/profiles/" + data.profileId + "/calendar/preview", {
      grantId, signal, method:"POST", body:JSON.parse(body),
    }).then(result => {
      if (result?.ok !== true || result.version !== data.version) throw Error("暂时无法核对当天安排。");
      if (!request.signal.aborted) setStatus({key});
    }).catch(e => { if (!request.signal.aborted) setStatus({key,error:formatApiError(e)}); });
    return () => request.abort();
  },[key]);
  return body && status?.key === key ? status : undefined;
}

/** 从本人已保存的原日意向起步。仅提供候选，不擅自修改预览或其他日期。 */
export function ReturnPublication({ data, grantId, day, rows, holds, week, edited, disabled, choose, publish, check, refresh }: {
  data: Schedule; grantId: string; day: string; rows: CalendarEntry[]; holds: Hold[]; week: string[];
  edited: string[]; disabled: boolean; choose: () => void; publish: (entries:CalendarEntry[]) => void;
  check: (entries:CalendarEntry[]) => void; refresh: () => void;
}) {
  const { calendar: cal } = data;
  const next = rows.map(row => row.kind === "formal" ? { ...copy(row), half:true } : copy(row));
  const main = next.find(row => row.kind === "formal")!;
  const old = savedDraft(cal,day);
  const local = edited.includes(day);
  const quick = !local && halfOnly(data,next);
  const issue = timeIssues(next,cal,holds)[0] || formalConflict(cal,next);
  const result = usePublicationCheck(data,grantId,quick && !disabled && !issue ? next : undefined);
  const left = week.filter(d => d !== day && !!savedDraft(cal,d).length);
  const otherEdits = edited.filter(d => d !== day);
  return <section class="card" aria-label="恢复后首节安排" id="week-first" tabIndex={-1}>
    <div class="row-between">
      <h3 class="h2">先核对首节半量课</h3>
      <span class="tag warn">{local ? "本页未保存" : "草稿 · 未发布"}</span>
    </div>
    <strong>{day} · {main.start && main.end ? main.start + "–" + main.end : "时段待填"} · {plannedLesson(data,main).title}</strong>
    <span>{rows.some(row => row.kind === "formal" && row.half) ? "本次已选半量。" : "常规 → 半量。"}
      恢复后的第一练需要半量，练后同步再核对其余日期。其他日期不会一起发布。</span>
    {left.length > 0 && <small>另 {left.length} 天保留草稿 · {left.map(monthDay).join("、")}</small>}
    {otherEdits.length > 0 && <small>另有 {otherEdits.length} 天的本页修改尚未保存。</small>}
    {rows.length > 1 && <span>同日另有活动，请核对当天全部 {rows.length} 项。</span>}
    {!cal.managed && <span>首次改为日期课表，须先核对发布方式和无日期旧课。</span>}
    {(issue || result?.error) && <div class="banner warn" role="status">{issue || result?.error}</div>}
    {quick && !issue && !disabled && !result && <small role="status">正在核对当天安排…</small>}
    <div class="row">
      {quick ? <button class="btn primary" disabled={disabled || !!issue || !result || !!result.error}
        onClick={() => publish(next)}>改为半量并只发布 {monthDay(day)}</button>
        : !local && !!old.length && !issue && <button class="btn primary" disabled={disabled}
          onClick={() => check(next)}>核对 {monthDay(day)} 的全部安排</button>}
      <button class="btn" disabled={disabled} onClick={choose}>{issue ? "补齐或修改时段" : local ? "核对本页修改和用量" : "改时或调整当天"}</button>
      {result?.error && <button class="btn" disabled={disabled} onClick={refresh}>重新核对最新安排</button>}
    </div>
  </section>;
}

/** 只把明确选中的日期交给原有整批核对，保留同一天的全部选择。 */
export function DateSubset({ entries, disabled, review }: {
  entries: CalendarEntry[]; disabled:boolean; review:(entries:CalendarEntry[]) => void;
}) {
  const [selected,setSelected] = useState<string[]>([]);
  const dates = byDate(entries);
  if (!dates.length) return null;
  return <details class="week-more">
    <summary>选择要发布的日期</summary>
    <p>每次核对当天所有时段。未选日期保留原状，未保存的修改仍需单独保存。</p>
    <div class="row">
      {dates.map(d => <label class="check" key={d}>
        <input type="checkbox" checked={selected.includes(d)} disabled={disabled} onChange={e =>
          setSelected(e.currentTarget.checked ? [...selected,d] : selected.filter(day => day !== d))}/>
        {monthDay(d)} · {on(entries,d).length} 项
      </label>)}
      <button class="btn" disabled={disabled || !selected.length} onClick={() =>
        review(entries.filter(e => selected.includes(e.date)))}>核对所选日期</button>
    </div>
  </details>;
}
