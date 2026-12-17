// 周视图按档案当地日期显示。只保存本次编辑过的意向，草稿和已发布内容始终分开。
import { addDays, clockMinutes, timelineIssue, weekday as weekdayIndex } from "@yangxia/course-core";
import { useEffect, useRef, useState } from "preact/hooks";
import { ScheduleStatus } from "../components/ScheduleStatus.tsx";
import { apiRequest, formatApiError } from "../lib/api.ts";
import type { CalendarEntry, ScheduleCalendar, ScheduleCheckItem, ScheduleCheckResponse, ScheduleResponse } from "../types.ts";
import "./weekly-schedule.css";

export interface CalendarWrite {
  action: "save" | "publish" | "pause" | "resume";
  entries?: CalendarEntry[];
  confirmReplace?: boolean;
  next?: "repeat" | "advance";
}
export type CalendarEdits = Record<string, CalendarEntry[]>;
type Schedule = ScheduleResponse & { calendar: ScheduleCalendar; date: string };
type Preview = ScheduleResponse["dayPreview"][string];
type Proposal = {
  title: string;
  action: CalendarWrite["action"] | "local";
  entries: CalendarEntry[];
  scope: string;
  fill?: string;
};
interface Props {
  data: ScheduleResponse;
  edits: CalendarEdits;
  setEdits: (edits: CalendarEdits) => void;
  disabled: boolean;
  blocked: boolean;
  confirmedNoFall: boolean;
  setNoFall: (value: boolean) => void;
  submit: (write: CalendarWrite) => Promise<void>;
  openTask: (item: ScheduleCheckItem) => void;
  go: (tab: "profiles" | "assess") => void;
  refresh: () => void;
}

const shortDate = (date: string) => date.slice(5).replace("-", "/");
const weekday = (date: string) => "周" + "一二三四五六日"[weekdayIndex(date) - 1];
const empty = (date: string): CalendarEntry => ({ date, kind: "empty" });
const sortTime = (a: CalendarEntry, b: CalendarEntry) => (a.start || "99:99").localeCompare(b.start || "99:99");
function copy(entry: CalendarEntry, date = entry.date): CalendarEntry {
  const { kind, day, half, picks, relaxId, start, end } = entry;
  if (kind === "formal") return { date, kind, day, half, picks, start, end };
  if (kind === "recovery") return { date, kind, relaxId, start, end };
  return empty(date);
}
const formalOf = (rows: CalendarEntry[]) => rows.find(row => row.kind === "formal");
const recoveryOf = (rows: CalendarEntry[]) => rows.filter(row => row.kind === "recovery");
const byDate = (entries: CalendarEntry[]) => [...new Set(entries.map(e => e.date))];
const on = <T extends CalendarEntry>(entries: T[], date: string) => entries.filter(e => e.date === date);
function normalize(date: string, entries: CalendarEntry[]) {
  const selected = entries.filter(e => e.kind !== "empty");
  return selected.length ? selected.map(e => copy(e, date)).sort(sortTime) : [empty(date)];
}
function group(entries: CalendarEntry[]) {
  return Object.fromEntries(byDate(entries).map(d => [d, normalize(d, on(entries, d))]));
}

/** 断线后仅清掉已回读、且与服务器记录逐项相符的修改，不自动重发。 */
export function verifiedDates(write: CalendarWrite, cal: ScheduleCalendar) {
  const saved = group(write.action === "save" ? cal.drafts : cal.published);
  const sent = group(write.entries ?? []);
  return new Set(Object.keys(sent).filter(d => JSON.stringify(sent[d]) === JSON.stringify(saved[d])));
}

function duration(seconds: number) {
  return (seconds >= 60 ? Math.floor(seconds / 60) + " 分钟" : "") + (seconds % 60 ? seconds % 60 + " 秒" : "");
}

function timeIssues(rows: CalendarEntry[], cal: ScheduleCalendar) {
  const issue = timelineIssue(rows, formalOf(rows) ? cal.trainingOptions : cal.recoveryOptions, cal.exclusiveGroups);
  return issue ? [issue] : [];
}

// 原文中的短步骤按顺序紧凑展示，完整说明仍逐段保留。
function Guide({ lines }: { lines: string[] }) {
  const rows: string[] = [];
  let short = false;
  for (const line of lines) {
    const small = line.length <= 15;
    if (small && short) rows[rows.length - 1] += "、" + line;
    else rows.push(line);
    short = small;
  }
  return <>{rows.map((line, i) => <div key={i}>{line}</div>)}</>;
}

const timing = (row: CalendarEntry) => row.kind === "empty" ? "" : row.start && row.end ? row.start + "–" + row.end + " " : "时间待填 ";

// 日期仅代表安排意向。当前周以外及已失效的日型不能借用本周的动作和时长。
function PhonePreview({ data, entry, inWeek, trainingDay }: { data: Schedule; entry: CalendarEntry; inWeek: boolean; trainingDay: boolean }) {
  const [stage, setStage] = useState(0);
  const [result, setResult] = useState<{ preview?: Preview | null; error?: string }>();
  const [retry, setRetry] = useState(0);
  const { day, picks, half } = entry;
  const formal = entry.kind === "formal";
  const custom = inWeek && day && (half || Object.keys(picks ?? {}).length > 0);
  const choice = custom && JSON.stringify({ day, half: !!half, picks });
  useEffect(() => {
    if (!choice) return;
    const request = new AbortController();
    setResult(undefined);
    apiRequest<{ version: number; preview: Preview | null }>(`/api/profiles/${data.profileId}/schedule/preview`, {
      method: "POST", body: JSON.parse(choice), signal: AbortSignal.any([request.signal, AbortSignal.timeout(15000)]),
    }).then(response => {
      if (request.signal.aborted) return;
      if (response.version !== data.version) throw Error("档案已变化，请刷新后重新核对。");
      setResult({ preview: response.preview });
    }).catch(error => {
      if (!request.signal.aborted) setResult({ error: formatApiError(error) });
    });
    return () => request.abort();
  }, [choice, retry]);
  const preview = custom ? result?.preview : day && data.dayPreview[day];
  const recovery = (trainingDay ? data.calendar.trainingOptions : data.calendar.recoveryOptions).find(r => r.id === entry.relaxId);
  const tooShort = !!(preview && preview.budgetMinutes && entry.end && entry.start &&
    clockMinutes(entry.end) - clockMinutes(entry.start) < preview.budgetMinutes);
  const stages = formal ? ["热身", "正式训练", "练后整理"] : ["当天核对", "独立恢复", "完成记录"];
  return <section class="week-phone stack" aria-label="手机跟练预览">
    <div class="row-between">
      <h3 class="h3">手机跟练预览</h3>
      {formal && inWeek && preview && preview.minutes != null && <span class="tag ok">跟练约 {preview.minutes} 分钟</span>}
    </div>
    {entry.kind === "empty" ? <p>当天不发课，也没有缺课提醒。留空不会暂停计划。</p> :
    !inWeek ? <p>尚未放行这一周。可先保存意向，复盘后重新核对日型、动作和时长。</p> :
    formal && !preview ? result?.error ? <div class="banner warn">{result.error}
      <button class="btn small" onClick={() => setRetry(n => n + 1)}>重试本日预览</button>
    </div> : <p>{custom && !result ? "正在核对所选用量和动作…" : "暂时没有这一天的动作预览，请核对当前周及成品。"}</p> : <>
      {preview && preview.budgetMinutes != null && <div class={tooShort ? "banner warn" : "muted"}>
        预计至少预留 {preview.budgetMinutes} 分钟。{preview.balanceMinutes ? `含最后一部分的平衡练习 ${preview.balanceMinutes} 分钟。` : ""}请为未计时的热身、整理和手动环节另留时间。{tooShort && "请加长预留时段。"}
      </div>}
      <div class="row" role="group" aria-label="预览各环节">
        {stages.map((label, index) => <button type="button" key={label} class="btn small"
          aria-pressed={stage === index} onClick={() => setStage(index)}>{label}</button>)}
      </div>
      <div aria-live="polite" class="stack">
        {formal && preview ? <>
          {stage === 0 && <>
            <strong>按当天状态、场地和版本核对</strong>
            {preview.warmup?.length ? <Guide lines={preview.warmup}/> :
              <div>热身照成品原文做。专项热身在对应动作前完成。</div>}
            <div>只做热身不计正式训练。{preview.training && "培训呼吸另做。"}{preview.parts && "拆课时每部分都要热身。"}</div>
          </>}
          {stage === 1 && <>
            {preview.parts ? <>
              <strong>当天按顺序完成 {preview.parts.length} 部分，合计一次训练</strong>
              {preview.parts.map(part => <div key={part.n}>
                <b>第 {part.n} 部分 · 约 {part.minutes} 分钟</b>
                <div>{part.moves.join("、")}</div>
                {part.follow.map((text, i) => <p key={i}>{text}</p>)}
              </div>)}
            </> : <>
              <strong>{preview.moves.join("、")}</strong>
              {preview.follow.map((text, i) => <div key={i}>{text}</div>)}
            </>}
            {!!preview.variants?.length && <div>同批可选版本有{preview.variants.join("、")}，在手机上按实际条件核对。</div>}
          </>}
          {stage === 2 && <>
            <strong>先保存完成量和不适</strong>
            {preview.stretch?.length ? <Guide lines={preview.stretch}/> :
              <div>按实际版本核对成品整理。未写明的组合不自动拼接。</div>}
            {preview.parts && <div>每部分结束分别整理，成品要求只做一次的项目照原顺序完成。</div>}
          </>}
          <small>时长仅供估算，手动项目另计。出现不适先停下并记录。</small>
        </> : !recovery ? <div>该恢复项目需重新核对，请重选。</div> :
        stage === 0 ? <div>在手机上核对当天状态。需要停练时不能开始恢复课。</div> :
        stage === 1 ? <><strong>{recovery.label}{recovery.seconds ? " · " + duration(recovery.seconds) : ""}</strong>
          <div>{recovery.text}</div></> : <div>恢复课完成后单独记录，不增加正式训练次数，不重置中断。出现不适先停下并记录。</div>}
      </div>
    </>}
  </section>;
}

function Confirmation({ data, proposal, describe, current, locked, props, cancel }: {
  data: Schedule; proposal: Proposal; describe: (entry?: CalendarEntry) => string;
  current: (date: string) => CalendarEntry[]; locked: (date: string) => boolean;
  props: Props; cancel: () => void;
}) {
  const { calendar: cal, templateHash, date, version, profileId } = data;
  const { action, fill } = proposal;
  const [start, setStart] = useState("");
  const [end, setEnd] = useState("");
  const entries = fill ? proposal.entries.map(e =>
    (fill === "formal" ? e.kind === "formal" : e.relaxId === fill) ? { ...e, start, end } : e) : proposal.entries;
  const local = action === "local";
  const publishing = action === "publish";
  const pausing = action === "pause";
  const resuming = action === "resume";
  const [next, setNext] = useState<CalendarWrite["next"]>();
  const requiresNext = resuming && !!cal.resumeChoices?.length;
  const legacy = (publishing || pausing) && !cal.managed && data.activeCourses.length > 0;
  const dates = byDate(entries);
  const withdraw = publishing ? dates.filter(d => cal.staleDates?.includes(d) || on(cal.published, d).some(e => e.kind !== "empty")) : [];
  const prior = pausing && cal.managed ? data.activeCourses.filter(c => !cal.published.some(e => e.batchId === c.batchId)) : [];
  const formal = publishing ? entries.filter(entry => entry.kind === "formal") : [];
  const noFall = data.age === "a65" && formal.length > 0;
  const before = (d: string) => local ? current(d) : !publishing && on(cal.drafts, d).length ? on(cal.drafts, d) : on(cal.published, d);
  const describeAll = (rows: CalendarEntry[]) => [...rows].sort(sortTime).map(row => timing(row) + describe(row)).join("、") || "未安排";
  const future = publishing ? dates.filter(d => on(entries, d).some(e => e.kind !== "empty") &&
    (!cal.weekStart || !cal.weekEnd || d < cal.weekStart || d > cal.weekEnd)) : [];
  const problems = local && !(fill && (start || end)) ? [] :
    dates.flatMap(d => timeIssues(on(entries, d), cal).map(issue => shortDate(d) + " · " + issue));
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    box.current?.focus({ preventScroll: true });
    box.current?.scrollIntoView({ block: "center" });
  }, [proposal]);

  // 每个正式选项都在提交前核对。单日未通过时不把同批其他日期悄悄发出。
  const checks = JSON.stringify(formal.map(e => ({
    day: e.day, picks: e.picks, half: !!e.half, week: data.currentSegment?.week, expectedVersion: version, date,
    templateHash, confirmedNoFall: props.confirmedNoFall,
  })));
  const [verification, setVerification] = useState<{ key: string; failed?: ScheduleCheckResponse; at?: string; error?: string }>();
  const needsVerification = formal.length > 0 && !future.length && !problems.length && (!noFall || props.confirmedNoFall);
  const waiting = needsVerification && verification?.key !== checks;
  useEffect(() => {
    if (!needsVerification) return;
    const request = new AbortController();
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(20000)]);
    void (async () => {
      for (const [i, body] of JSON.parse(checks).entries()) {
        const checked = await apiRequest<ScheduleCheckResponse>(`/api/profiles/${profileId}/schedule/check`, { method: "POST", body, signal });
        if (checked.profileId !== profileId || checked.version !== version || checked.date !== date || checked.templateHash !== templateHash)
          throw Error("档案、日期或成品已变，请刷新后重试。");
        if (checked.publish !== "checked") {
          if (!request.signal.aborted) setVerification({ key: checks, failed: checked, at: formal[i].date });
          return;
        }
      }
      if (!request.signal.aborted) setVerification({ key: checks });
    })().catch(error => {
      if (!request.signal.aborted) setVerification({ key: checks, error: formatApiError(error) });
    });
    return () => request.abort();
  }, [checks, needsVerification]);
  const result = needsVerification && !waiting ? verification : undefined;
  const invalid = future.length || problems.length || noFall && !props.confirmedNoFall || waiting || result?.error || result?.failed ||
    resuming && cal.resumeIssues.length || requiresNext && !next || publishing && entries.some(e => e.kind !== "empty") && props.blocked;
  return <div class="week-confirm stack" ref={box} tabIndex={-1} role="region" aria-label="核对调整">
    <h3 class="h2">{proposal.title}</h3>
    {resuming && <div>确认各设备已联网补传。恢复后按今天重新核对可排日期，原安排不会自动重新发布。</div>}
    {requiresNext && <fieldset class="stack">
      <legend>按已保存的复盘选择下一步</legend>
      {cal.resumeChoices?.map(option => <label key={option.value} class="check">
        <input type="radio" name="resume-next" checked={option.value === next} onChange={() => setNext(option.value)}/>
        {option.label}
      </label>)}
    </fieldset>}
    {pausing && <>
      <div>仅暂停这份档案的训练。保留进度、练习记录和安全限制，冻结草稿，停止发课、开练和相关提醒。正在跟练时请安全结束并保存实际完成量及不适。</div>
      <div>请让所有能访问这份档案的设备联网同步。离线的手机无法立即收到暂停通知。</div>
      {cal.published.filter(e => e.date >= date && e.kind !== "empty").map(e =>
        <div key={e.id}>{e.date} · {timing(e)}{describe(e)} · {locked(e.date) ? "保留已发生的记录" : "停止安排"}</div>)}
      {!!prior.length && <div>同时停止其余未撤回的课程，保留实际记录。{[...new Set(prior.map(c => c.envelope.course.name))].join("、")}</div>}
      {!!cal.staleDates?.length && <div>以下日期需重新核对，原课程一并停止。{cal.staleDates.join("、")}</div>}
    </>}
    {(publishing || pausing) && !cal.managed &&
      <div class="banner warn">确认后改为按日期排课。手机需要更新到支持周课表的版本，之后不再直接发布无日期的训练日。
        {legacy && <><strong>下列无日期旧课及同批版本将撤回，已有记录仍保留。</strong>
          {[...new Set(data.activeCourses.map(c => c.envelope.course.name))].join("、")}</>}
      </div>}
    {publishing && <div>以下安排将发到手机，其他日期不变。若有一项未通过，本次全部不发布。</div>}
    {publishing && (legacy || !!withdraw.length) && <div class="banner warn">
      请让所有能访问这份档案的设备联网同步。离线设备无法立即收到撤回通知。
    </div>}
    {action === "save" && <div>只保存意向，手机仍按原来的已发布安排执行。</div>}
    {local && <div>先更新本页选择，不自动保存或发布。</div>}
    {fill && <>
      <div>可统一预留新增项目的时间，也可先留空，之后逐日填写。</div>
      <div class="row week-fill-time">
        <label class="field">统一开始时间<input type="time" value={start} onChange={e => setStart(e.currentTarget.value)}/></label>
        <label class="field">统一结束时间<input type="time" value={end} onChange={e => setEnd(e.currentTarget.value)}/></label>
      </div>
    </>}
    {dates.map(d => <div key={d} class="week-change">
      <strong>{shortDate(d)} {weekday(d)}</strong>
      <span>{publishing && cal.staleDates?.includes(d) ? "旧安排待重核" : describeAll(before(d))} → {describeAll(on(entries, d))}</span>
      {withdraw.includes(d) && <b>撤回原安排及同批版本</b>}
    </div>)}
    {problems.length > 0 && <div class="banner warn">{problems.map(issue => <span key={issue}>{issue}</span>)}</div>}
    {future.length > 0 && <div class="banner warn">
      {future.map(shortDate).join("、")} 尚未放行。请先保存草稿，或改为按日发布已放行的课。
    </div>}
    {publishing && entries.some(e => e.kind !== "empty") && props.blocked &&
      <div class="banner warn">请先处理排课中心上方的待办，完成后再发布。</div>}
    {noFall && <label class="check">
      <input type="checkbox" id={cal.managed ? "option-noFall" : undefined} checked={props.confirmedNoFall} disabled={props.disabled}
        onChange={e => props.setNoFall(e.currentTarget.checked)} />
      本人或家人确认最近未发生摔倒、差点摔倒或头晕
    </label>}
    {waiting && <div role="status">正在逐日核对发布条件…</div>}
    {result?.error && <div class="banner warn">{result.error}</div>}
    {result?.failed && <>
      <strong>{result.at} 的发布条件未通过，请重新核对。</strong>
      <ScheduleStatus code={data.code} check={result.failed} open={props.openTask} action="publish"/>
    </>}
    <div class="row">
      <button class="btn" disabled={props.disabled} onClick={cancel}>取消</button>
      <button class="btn primary" disabled={props.disabled || !!invalid}
        onClick={() => {
          if (invalid || props.disabled) return;
          cancel();
          if (local) props.setEdits({ ...props.edits, ...group(entries) });
          else void props.submit({ action, ...(entries.length ? { entries } : {}), ...(requiresNext ? { next } : {}),
            ...((pausing || publishing) && (legacy || withdraw.length || pausing) ? { confirmReplace: true } : {}) });
        }}>{local ? "应用到草稿" : publishing ? "确认发布" : pausing ? "确认暂停" : resuming ? "确认恢复" : "确认保存草稿"}</button>
    </div>
  </div>;
}

/** 只编辑指定日期。父组件持有未保存内容，刷新、换日时也按原日期回填。 */
export function WeeklySchedule(props: Props) {
  const { data, edits, disabled } = props;
  const cal = data.calendar!;
  const today = data.date!;
  const schedule = data as Schedule;
  const scope = JSON.stringify([data.profileId, data.version, data.templateHash, today, cal.through, cal.paused, cal.locked]);
  const [choice, select] = useState(today);
  const [moveTo, setMoveTo] = useState("");
  const [fillId, setFillId] = useState("");
  const [undo, setUndo] = useState<{ edits: CalendarEdits; scope: string }>();
  const [review, setReview] = useState<Proposal>();
  const [previewId, setPreviewId] = useState<string>();
  const [onlyEmpty, setOnlyEmpty] = useState(false);
  const dates: string[] = [];
  for (let d = today; d <= cal.through && dates.length < 14; d = addDays(d, 1)) dates.push(d);
  const weeks = [
    dates.filter(d => !cal.nextStart || d < cal.nextStart),
    dates.filter(d => cal.nextStart && d >= cal.nextStart),
  ].filter(week => week.length);
  const selected = dates.includes(choice) ? choice : today;
  const week = weeks.find(w => w.includes(selected))!;
  const next = !!cal.nextStart && selected >= cal.nextStart;
  const weekLabel = next ? "下周" : "本周";
  const locked = (d: string) => cal.locked.includes(d);
  const editable = week.filter(d => !locked(d));
  const within = (d: string) => !!cal.weekStart && !!cal.weekEnd && d >= cal.weekStart && d <= cal.weekEnd;
  const options = (rows: CalendarEntry[]) => formalOf(rows) ? cal.trainingOptions : cal.recoveryOptions;
  const allOptions = [...cal.recoveryOptions, ...cal.trainingOptions];
  const describe = (row?: CalendarEntry) => row?.kind === "formal"
    ? `${row.day} 日${row.half ? " · 半量" : ""}${Object.keys(row.picks ?? {}).length ? " · " + Object.values(row.picks!).join("、") : ""}`
    : row?.kind === "recovery" ? allOptions.find(r => r.id === row.relaxId)?.label ?? "恢复项目待重选" : "留空";
  const published = group(cal.published);
  const drafts = group(cal.drafts);
  const entries = (d: string) => (!locked(d) && (edits[d] || drafts[d])) || published[d] || [empty(d)];
  const rows = entries(selected);
  const formal = formalOf(rows);
  const recoveries = recoveryOf(rows);
  const permitted = options(rows);
  const preview = rows.find(r => (r.day ?? r.relaxId) === previewId) ?? formal ?? rows[0];
  const completed = on(cal.published, selected).filter(row => row.completed).map(describe);
  const conflicts = (id: string, day: CalendarEntry[]) => cal.exclusiveGroups.some(set =>
    set.includes(id) && day.some(e => e.relaxId && e.relaxId !== id && set.includes(e.relaxId)));
  const readOnly = disabled || locked(selected) || cal.paused;
  const target = editable.find(d => d === moveTo && d !== selected && !formalOf(entries(d)));
  function invalid(row: CalendarEntry, day: CalendarEntry[]) {
    return row.kind === "formal" && (!row.day || !data.days.includes(row.day)) ||
      row.kind === "recovery" && !options(day).some(o => o.id === row.relaxId);
  }
  const error = rows.some(row => invalid(row, rows));
  function changeDate(d: string) {
    setReview(undefined);
    setMoveTo("");
    setPreviewId(undefined);
    select(d);
  }
  function propose(title: string, action: Proposal["action"], items: CalendarEntry[] = [], fill?: string) {
    if (disabled || items.some(e => locked(e.date))) return;
    setReview({ title, action, entries: items.map(e => copy(e)), scope, fill });
  }
  const edit = (updated: CalendarEdits) => {
    setReview(undefined);
    setUndo({ edits, scope });
    props.setEdits(updated);
  };
  const change = (items: CalendarEntry[]) => {
    if (!readOnly) edit({ ...edits, [selected]: normalize(selected, items) });
  };
  // 保留原来有安排的日期。正式课只采用服务端核过的建议，不按剩余天数补量。
  const suggestions = cal.suggestions.filter(e => e.kind === "formal" && editable.includes(e.date) &&
    !formalOf(entries(e.date)) && !recoveryOf(entries(e.date)).length);
  const fillDays = editable.filter(d => (!onlyEmpty || entries(d)[0].kind === "empty") &&
    !conflicts(fillId, entries(d)) && !recoveryOf(entries(d)).some(r => r.relaxId === fillId) &&
    options(entries(d)).some(option => option.id === fillId));
  const buildRecovery = (id: string, date: string): CalendarEntry => ({ date, kind: "recovery", relaxId: id });
  const forWeek = editable.filter(d => edits[d] || drafts[d]).flatMap(entries);
  const proposal = review?.scope === scope ? review : undefined;
  const confirm = proposal && <Confirmation key={JSON.stringify(proposal)} data={schedule} proposal={proposal} describe={describe} props={{ ...props, setEdits: edit }}
    locked={locked} current={entries} cancel={() => setReview(undefined)}/>;
  return <section id="week-center" tabIndex={-1} class="card weekly" aria-label="按日期安排课程">
    <div class="row-between">
      <div>
        <h2 class="h2">{cal.paused ? "计划已暂停" : "安排课程"}</h2>
        <div class="muted">档案当地日期 {today} · {weekday(today)}{cal.paused ? ` · 自 ${cal.pauseDate ?? "上次暂停"} 起保留进度` : ""}</div>
      </div>
      {!cal.paused && <button class="btn" disabled={disabled} onClick={() => propose("暂停这份训练计划", "pause")}>暂停计划</button>}
    </div>
    {cal.weekStart && cal.weekEnd && <div class="row week-counts">
      <span>处方周 {cal.weekStart} 至 {cal.weekEnd}</span>
      <span>正式训练目标 <b>{cal.target}</b> 次</span>
      <span>已完成正式训练 <b>{cal.completed}</b> 次</span>
      <span>已完成独立恢复 <b>{cal.recoveryCompleted}</b> 次</span>
    </div>}
    {cal.notes.length > 0 && <div class="muted">{cal.notes.map((note, i) => <div key={i}>{note}</div>)}</div>}
    {cal.paused ? <>
      <div>暂停期间保留原进度和实际记录。不会安排补课。恢复前请先让手机联网，补传所有练习和不适。</div>
      {cal.resumeIssues.length ? <div class="banner warn" role="status">
        <strong>恢复前还有事项要核对</strong>
        {cal.resumeIssues.map(issue => <div key={issue}>{issue}</div>)}
        <div class="row">
          <button class="btn small" onClick={() => props.go("assess")}>办理复盘或评估</button>
          <button class="btn small" onClick={() => props.go("profiles")}>核对档案与告知</button>
        </div>
      </div> : <div class="banner ok">当前核对没有发现阻碍，确认恢复时会再次检查。</div>}
      <div class="row">
        <button class="btn" disabled={disabled} onClick={props.refresh}>重新核对恢复条件</button>
        <button class="btn primary" disabled={disabled || !!cal.resumeIssues.length} onClick={() => propose("核对恢复计划", "resume")}>恢复计划</button>
      </div>
      {confirm}
    </> : <>
      {weeks.map((w, i) => {
        const chosen = w.flatMap(entries);
        const label = i ? "下周预排" : "本周";
        return <div class="stack" role="group" aria-label={label} key={w[0]}>
          <div class="row-between">
            <strong>{label} · {shortDate(w[0])} 至 {shortDate(w.at(-1)!)}</strong>
            <div class="row week-totals" aria-live="polite">
              <span>正式课 {chosen.filter(x => x.kind === "formal").length} 节</span>
              <span>独立恢复 {recoveryOf(chosen).length} 项</span>
              <span>留空 {chosen.filter(x => x.kind === "empty").length} 天</span>
            </div>
          </div>
          <div class="week-grid" style={{ "--n": w.length }}>
            {w.map(d => {
              const items = entries(d);
              const state = locked(d) ? "已锁定" : edits[d] ? "未保存" : drafts[d] ? "已存草稿" :
                published[d] ? "已发布" : !within(d) ? "仅草稿" : "未安排";
              return <button key={d} class="week-cell" aria-pressed={selected === d} aria-current={d === today ? "date" : undefined}
                aria-label={`${d} ${weekday(d)} ${items.map(row => timing(row) + describe(row)).join("、")} ${state}`} onClick={() => changeDate(d)}>
                <div class="row-between"><strong>{weekday(d)} {shortDate(d)}</strong>{d === today && <b>今天</b>}</div>
                <div>{items.map((entry, index) => <span key={index} class={entry.kind}>
                  {entry.start && <span class="num">{entry.start} </span>}
                  {entry.kind === "formal" ? entry.day + " 日" + (entry.half ? " · 半量" : "") :
                    locked(d) && entry.kind === "empty" ? "已有记录" : describe(entry)}
                </span>)}</div>
                <small>{state}</small>
              </button>;
            })}
          </div>
        </div>;
      })}
      {!cal.nextStart && <small>周六 18:00 起到周日结束，可同时预排下周。</small>}
      <div class="row-between">
        <strong>快速安排 · {weekLabel}</strong>
        <div class="row">
          <button class="btn small" disabled={disabled || !suggestions.length}
            onClick={() => propose("按模板补充正式课", "local", suggestions, "formal")}>按模板填入正式课</button>
          <button class="btn small" disabled={disabled || !editable.length}
            onClick={() => propose(`${weekLabel}可编辑日期留空`, "local", editable.map(empty))}>{weekLabel}留空</button>
          <button class="btn small" disabled={disabled || undo?.scope !== scope} onClick={() => {
            if (undo?.scope === scope) props.setEdits(undo.edits);
            setUndo(undefined);
            setReview(undefined);
          }}>撤销上次调整</button>
        </div>
      </div>
      {allOptions.length > 0 && <div class="row week-fill">
        <select aria-label="批量选择恢复项目" value={fillId} disabled={disabled} onChange={e => { setFillId(e.currentTarget.value); setReview(undefined); }}>
          <option value="">选择恢复项目</option>
          {[...new Map(allOptions.map(r => [r.id, r])).values()].map(r => <option value={r.id} key={r.id}>{r.label}</option>)}
        </select>
        <label class="check"><input type="checkbox" checked={onlyEmpty} disabled={disabled}
          onChange={e => { setOnlyEmpty(e.currentTarget.checked); setReview(undefined); }}/>仅填空日</label>
        <button class="btn small" disabled={disabled || !fillDays.length}
          onClick={() => propose("核对新增的恢复项目", "local", fillDays.flatMap(d => normalize(d, [...entries(d), buildRecovery(fillId, d)])), fillId)}>
          补到适用日期{fillId && `（${fillDays.length} 天）`}
        </button>
      </div>}
      <div class="week-columns">
        <section class="week-editor stack" aria-label="当天安排">
          <div class="row-between">
            <h3 class="h3">{selected} · {weekday(selected)}</h3>
            <span class="tag">{!within(selected) ? "待放行，仅存草稿" : "按当前处方周核对"}</span>
          </div>
          {locked(selected) && <div class="banner info">
            <strong>{completed.length ? completed.join("、") + "已记录" : "当天已有开练或完成记录"}</strong>
            <span>改排会替换整天的安排，因此这一天已锁定。其余已发布项目仍须在手机上逐项核对。</span>
          </div>}
          {published[selected] && <div class="muted">已发布 · {on(cal.published, selected).map(x =>
            timing(x) + describe(x) + (x.completed ? "（已完成）" : "")).join("、")}</div>}
          <label class="field">正式课
            <select value={formal?.day ?? ""} disabled={readOnly} onChange={e => {
              const day = e.currentTarget.value;
              setPreviewId(day);
              change(day ? [{ date: selected, kind: "formal", day, start: formal?.start, end: formal?.end }, ...recoveries] : recoveries);
            }}>
              <option value="">不排正式课</option>
              {formal?.day && !data.days.includes(formal.day) && <option value={formal.day}>{formal.day} 日 · 待重选</option>}
              {data.days.map(d => <option key={d} value={d}>{d} 日</option>)}
            </select>
          </label>
          {formal?.day && <>
            {Object.entries(data.pickGroupsByDay[formal.day] ?? {}).map(([name, items]) =>
              <label key={name} class="field">轮换动作（{name}）
                <select disabled={readOnly} value={formal.picks?.[name] ?? ""} onChange={e => {
                  const picks = { ...formal.picks, [name]: e.currentTarget.value };
                  if (!picks[name]) delete picks[name];
                  change([{ ...formal, picks }, ...recoveries]);
                }}>
                  <option value="">按规则自动轮换</option>
                  {items.map(item => <option key={item} value={item}>{item}</option>)}
                </select>
              </label>)}
            <label class="check">
              <input type="checkbox" checked={!!formal.half} disabled={readOnly} id={cal.managed ? "option-half" : undefined}
                onChange={e => change([{ ...formal, half: e.currentTarget.checked }, ...recoveries])}/>
              半量安排 · 按中断或病后恢复要求核对
            </label>
          </>}
          <div class="stack" role="group" aria-label="独立恢复">
            <strong>独立恢复</strong>
            {!permitted.length && <span class="muted">成品未提供当天可排的独立恢复项目。</span>}
            {permitted.map(o => <label class="check" key={o.id}>
              <input type="checkbox" disabled={readOnly || conflicts(o.id, rows) && !recoveries.some(r => r.relaxId === o.id)}
                checked={recoveries.some(r => r.relaxId === o.id)}
                onChange={e => {
                  setPreviewId(e.currentTarget.checked ? o.id : undefined);
                  change(e.currentTarget.checked ? [...rows, buildRecovery(o.id, selected)] : rows.filter(r => r.relaxId !== o.id));
                }}/>
              {o.label}{conflicts(o.id, rows) && "（与已选项目二选一）"}
            </label>)}
          </div>
          {error && <div class="banner warn">
            <strong>原意向有不适用的项目，请调整后再保存。</strong>
            {recoveries.filter(r => invalid(r, rows)).map((r, i) => <button class="btn small" key={i} disabled={readOnly}
              onClick={() => change(rows.filter(entry => entry !== r))}>移除{describe(r)}</button>)}
          </div>}
          {rows[0].kind !== "empty" && <section class="week-timeline" aria-label="当天时间线">
            <strong>当天时间线</strong>
            <div class="muted">按档案当地时间预留，互不重叠。不会到点自动播放。</div>
            {rows.map(row => {
              const name = describe(row);
              const activity = permitted.find(o => o.id === row.relaxId);
              return <div key={row.day || row.relaxId} class={"week-slot " + row.kind}>
                <button type="button" class="week-link" aria-pressed={row === preview} onClick={() => setPreviewId(row.day ?? row.relaxId)}>{name}</button>
                {row.kind === "formal" ? <div class="muted">含热身、正式训练和练后整理，请为手动环节另留时间。</div>
                  : activity?.seconds ? <div class="muted">{duration(activity.seconds)}</div> : null}
                <div class="row">
                  {(["start", "end"] as const).map(field => <label class="field" key={field}>
                    {field === "start" ? "开始" : "结束"}
                    <input type="time" required value={row[field] ?? ""} disabled={readOnly}
                      aria-label={name + (field === "start" ? "开始时间" : "结束时间")}
                      onChange={e => {
                        setPreviewId(row.day ?? row.relaxId);
                        change(rows.map(x => row === x ? { ...x, [field]: e.currentTarget.value } : x));
                      }}/>
                  </label>)}
                </div>
              </div>;
            })}
            {timeIssues(rows, cal).map(issue => <span class="week-issue" key={issue}>{issue}</span>)}
          </section>}
          <div class="row">
            <button class="btn small" disabled={readOnly} onClick={() => change([])}>当天留空</button>
            {edits[selected] && !locked(selected) && <button class="btn small" disabled={readOnly} onClick={() => {
              const remaining = { ...edits };
              delete remaining[selected];
              edit(remaining);
            }}>放弃当天修改</button>}
          </div>
          {rows[0].kind !== "empty" && !readOnly && <div class="row week-fill">
            <select aria-label="改排到" value={target ?? ""} onChange={e => { setMoveTo(e.currentTarget.value); setReview(undefined); }}>
              <option value="">改排整天到…</option>
              {editable.filter(d => d !== selected && !formalOf(entries(d))).map(d =>
                <option value={d} key={d}>{shortDate(d)} {weekday(d)} · {entries(d).map(describe).join("、")}</option>)}
            </select>
            <button class="btn small" disabled={!target || error} onClick={() => {
              if (target) propose("核对两天的安排", "local", [...normalize(selected, entries(target)), ...normalize(target, rows)]);
            }}>预览改排</button>
          </div>}
        </section>
        <div class="week-guide stack">
          {rows.length > 1 && <div class="row" role="group" aria-label="预览哪一项">
            {rows.map((entry, i) => <button class="btn small" key={i} aria-pressed={entry === preview}
              onClick={() => setPreviewId(entry.day ?? entry.relaxId)}>{describe(entry)}</button>)}
          </div>}
          <PhonePreview data={schedule} key={JSON.stringify([scope, !!formal, preview])} trainingDay={!!formal}
            entry={preview} inWeek={within(selected)}/>
        </div>
      </div>
      <div class="row-between week-actions">
        <div class="row">
          <button class="btn" disabled={disabled || !editable.some(d => edits[d])}
            onClick={() => propose(`保存${weekLabel}修改`, "save", editable.filter(d => edits[d]).flatMap(entries))}>保存{weekLabel}草稿</button>
          <button class="btn" disabled={readOnly || error || (!edits[selected] && !drafts[selected] && !!published[selected])}
            onClick={() => propose("发布当天安排", "publish", rows)}>按日发布</button>
          <button class="btn primary" disabled={disabled || !forWeek.length}
            onClick={() => propose(`发布${weekLabel}调整`, "publish", forWeek)}>发布{weekLabel}安排</button>
        </div>
        <small>{Object.keys(edits).length ? "尚有 " + Object.keys(edits).length + " 天未保存，切档或离开前请先保存。" : "保存草稿不会发到手机。"}</small>
      </div>
      {confirm}
    </>}
  </section>;
}
