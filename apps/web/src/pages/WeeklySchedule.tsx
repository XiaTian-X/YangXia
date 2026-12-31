// 周视图按档案当地日期显示。只保存本次编辑过的意向，草稿和已发布内容始终分开。
import { clockMinutes, recordedTitle, weekday as weekdayIndex } from "@yangxia/course-core";
import { useEffect, useRef, useState } from "preact/hooks";
import { ScheduleStatus } from "../components/ScheduleStatus.tsx";
import { apiRequest, formatApiError } from "../lib/api.ts";
import type { CalendarEntry, ScheduleCalendar, ScheduleCheckItem, ScheduleCheckResponse, ScheduleResponse } from "../types.ts";
import { FinishTime, MorningNotice, WeekComposer, weekSuggestion } from "./WeekComposer.tsx";
import { DailyActivities, NextWeekActivities } from "./DailyActivities.tsx";
import { MoveLesson } from "./MoveLesson.tsx";
import { ModelSchedule } from "./ModelSchedule.tsx";
import { DateSubset, monthDay, ReturnPublication, usePublicationCheck } from "./ReturnPublication.tsx";
import {
  activityReplacement, adjacentNotice, byDate, cardioNotice, conflictsWithRecord, copy, editableDrafts, empty, electiveTitle, isElective, focusWeekTarget, formalConflict, formalOf, group, halfOnly, inPrescription, lockedReason, missingFollow, normalize, on, overlaps, plannedLesson,
  needsDateReview, preserveActivities, protectedActivity, protectedOn, publicationKey, recoveryOf, requestedDay, sameEntries, savedDraft, skipMainToday, sortTime, timeIssues, withdrawalOnly,
  type CalendarEdits, type CalendarReceipt, type Hold, type Schedule,
} from "./week-planning.ts";
import type { ReviewHandoff } from "./review-handoff.ts";
import { WeekActivityPicker, type ActivityTime } from "./WeekActivityPicker.tsx";
import { activityBlock, allCalendarDays, gapReason, publicationDays, publishedDay, weekCounts } from "./week-planning-view.ts";
import { hasOriginalMain, ordinaryStretchId, StretchChapters, StretchDetails, stretchPreview } from "./StretchPreview.tsx";
import { fridayOption, FridayRecovery } from "./FridayRecovery.tsx";
import { lessonFigures, LessonGuide, matchedGuide, PracticeExample } from "./ScheduleFigures.tsx";
import "./weekly-schedule.css";

export interface CalendarWrite {
  action: "save" | "publish" | "pause" | "resume";
  entries?: CalendarEntry[];
  confirmReplace?: boolean;
  next?: "repeat" | "advance";
}
export type { CalendarEdits } from "./week-planning.ts";
type Preview = ScheduleResponse["dayPreview"][string];
type Proposal = {
  title: string;
  action: CalendarWrite["action"] | "local";
  entries: CalendarEntry[];
  scope: string;
  fill?: string;
  moving?: boolean;
};
interface Props {
  data: ScheduleResponse;
  grantId: string;
  returnToWeek?: () => void;
  halfNotice?: string;
  firstLesson?: boolean;
  awaiting?: CalendarReceipt & { withdrawing: boolean };
  checkAgain?: () => void;
  markMoveDirty: (dirty: boolean) => void;
  reviewReturn?: ReviewHandoff;
  edits: CalendarEdits;
  holds: Hold[];
  setHolds: (holds: Hold[]) => void;
  keep: Record<string, string>;
  setKeep: (keep: Record<string, string>) => void;
  setEdits: (edits: CalendarEdits) => void;
  disabled: boolean;
  blocked: boolean;
  confirmedNoFall: boolean;
  setNoFall: (value: boolean) => void;
  submit: (write: CalendarWrite) => Promise<void>;
  openTask: (item: ScheduleCheckItem) => void;
  go: (tab: "profiles" | "assess") => void;
  showDayOverview: () => void;
  refresh: () => void;
}

const shortDate = (date: string) => date.slice(5).replace("-", "/");
function reviewDates(cal: ScheduleCalendar) {
  return [...new Set([...(cal.staleDates ?? []), ...(cal.outdatedDraftDates ?? [])])].sort();
}
const weekday = (date: string) => "周" + "一二三四五六日"[weekdayIndex(date) - 1];
// 未放行的日期可以明确撤回已有安排。空白日留空与新排课一样，只能保存意向。
function draftOnly(cal: ScheduleCalendar, entry: CalendarEntry) {
  return !inPrescription(cal, entry.date) && !(entry.kind === "empty" && cal.withdrawableDates?.includes(entry.date));
}

const weekUnverified = "暂时无法核对训练周。请先点周课表上方的“核对档案与成品”。";

// 还没选、草稿留空、已发布留空都用 empty 表示。只有发布留空才会撤回旧安排。
function emptyPreview(cal: ScheduleCalendar, entry: CalendarEntry, unplanned: boolean) {
  const { date } = entry;
  if (cal.locked.includes(date)) return "当天已锁定，请按上方提示核对。";
  if (cal.clearedDates?.includes(date)) return "当天已发布留空，不发课，也不提醒缺课。计划照常进行。";
  if (!cal.weekStart || !cal.weekEnd) return weekUnverified;
  if (date < cal.weekStart && !cal.withdrawableDates?.includes(date))
    return `这天早于训练周起日，不能发布新安排。请从 ${cal.weekStart} 起选择日期。`;
  if (unplanned) return "这天还没安排。可选课程或活动，想明确休息请点“当天留空”。";
  if (draftOnly(cal, entry)) return "当天留空可先存草稿，不会暂停计划。放行后再核对和发布。";
  if (cal.withdrawableDates?.includes(date) || cal.staleDates?.includes(date) ||
      cal.published.some(e => e.date === date && e.kind !== "empty")) {
    return "只存草稿不会撤回原安排。发布留空后才撤回，当天不提醒缺课，计划照常进行。";
  }
  return "发布留空后，当天不发课，也不提醒缺课。计划照常进行。";
}
function duration(seconds: number) {
  return (seconds >= 60 ? Math.floor(seconds / 60) + " 分钟" : "") + (seconds % 60 ? seconds % 60 + " 秒" : "");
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

function protectedLabel(item: ScheduleCalendar["published"][number]) {
  if (item.completed) return "已完成";
  if (item.activityState === "skipped") return "已结束，未记完成";
  return item.activityState === "started" ? "已开始，待核对结果" : "已保留";
}
const timing = (row: CalendarEntry) => row.kind === "empty" ? "" : row.start && row.end ? row.start + "–" + row.end + " " : "时间待填 ";

// 日期仅代表安排意向。当前周以外及已失效的日型不能借用本周的动作和时长。
function PhonePreview({ data, grantId, entry, inWeek, trainingDay, unplanned, blocked, stretchLink, electiveNotice, disabled }: {
  data: Schedule; grantId: string; entry: CalendarEntry; inWeek: boolean; trainingDay: boolean; unplanned: boolean;
  blocked: boolean; stretchLink?: string; electiveNotice?: string; disabled: boolean;
}) {
  const [stage, setStage] = useState(0);
  const [result, setResult] = useState<{ preview?: Preview | null; error?: string }>();
  const [retry, setRetry] = useState(0);
  const { day, picks, half } = entry;
  const formal = entry.kind === "formal";
  const lesson = formal && plannedLesson(data, entry);
  const custom = inWeek && day && (half || Object.keys(picks ?? {}).length > 0);
  const choice = custom && JSON.stringify({ day, half: !!half, picks });
  useEffect(() => {
    if (!choice) return;
    const request = new AbortController();
    setResult(undefined);
    apiRequest<{ version: number; preview: Preview | null }>(`/api/profiles/${data.profileId}/schedule/preview`, {
      method: "POST", grantId, body: JSON.parse(choice), signal: AbortSignal.any([request.signal, AbortSignal.timeout(15000)]),
    }).then(response => {
      if (request.signal.aborted) return;
      if (response.version !== data.version) throw Error("档案已变化，请刷新后重新核对。");
      setResult({ preview: response.preview });
    }).catch(error => {
      if (!request.signal.aborted) setResult({ error: formatApiError(error) });
    });
    return () => request.abort();
  }, [choice, retry]);
  const preview = custom ? result?.preview : day ? data.dayPreview[day] : undefined;
  const figures = lessonFigures(data, entry, blocked || disabled, preview);
  const warmup = matchedGuide(figures, "warmup", preview?.warmup);
  const cooldown = matchedGuide(figures, "cooldown", preview?.stretch);
  const existing = protectedActivity(data.calendar, entry);
  const recovery = (trainingDay ? data.calendar.trainingOptions : data.calendar.recoveryOptions).find(r => r.id === entry.relaxId);
  const after = formal && day === "A" && stretchPreview(data, entry.date, blocked, "A", preview?.stretch);
  const needsMainCheck = entry.relaxId === "stretch" && data.currentSegment?.product === "18-39岁-居家版" &&
    (trainingDay || hasOriginalMain(data.calendar, entry.date));
  const tooShort = !!(preview && preview.budgetMinutes && entry.end && entry.start &&
    clockMinutes(entry.end) - clockMinutes(entry.start) < preview.budgetMinutes);
  const elective = isElective(entry);
  const stages = formal ? ["热身", "正式训练", "练后整理"] : ["当天核对", elective ? "恢复选修" : "独立恢复", "完成记录"];
  return <section class="week-phone stack" aria-label="手机跟练预览">
    <div class="row-between">
      <h3 class="h3">手机跟练预览</h3>
      {formal && inWeek && preview && preview.minutes != null && <span class="tag ok">跟练约 {preview.minutes} 分钟</span>}
    </div>
    {lesson && <div>
      <strong>{lesson.title}</strong>
      {lesson.label && <div class="muted">主课 · {lesson.subtitle}{inWeek && preview?.training && (data.currentSegment?.week === 1 ? " · 培训期" : " · 保留讲解")}</div>}
    </div>}
    {elective && <strong>{electiveTitle}{entry.start && entry.end && " · 预留 " + entry.start + "–" + entry.end}</strong>}
    {existing ? <p>这次活动{protectedLabel(existing)}。{existing.activityState === "started"
      ? "请回原手机「今天」核对这次活动，不用重做。" : "按原来的预留时段和记录核对。无需重新安排。"}</p> :
    entry.kind === "empty" ? <p>{emptyPreview(data.calendar, entry, unplanned)}</p> :
    !data.calendar.weekStart || !data.calendar.weekEnd ? <p>{weekUnverified}</p> :
    entry.date < data.calendar.weekStart ? <p>这天早于训练周起日。请从 {data.calendar.weekStart} 起选择日期，不用重复复盘。</p> :
    !inWeek ? <p>这一天所在的训练周尚未放行。可先存草稿，复盘后再核对训练日类型、动作和时长。</p> :
    needsMainCheck ? <p>当天选择或原安排中有主课。请先核对当天安排，不能跟主课同日排全身拉伸。</p> :
    formal && !day ? <p>原安排来自其他成品，请重新选择正式课后核对动作。</p> :
    formal && !preview ? result?.error ? <div class="banner warn">{result.error}
      <button class="btn small" onClick={() => setRetry(n => n + 1)}>重试本日预览</button>
    </div> : <p>{custom && !result ? "正在核对所选用量和动作…" : "暂时没有这一天的动作预览，请核对当前周及成品。"}</p> : <>
      {lesson && preview && lesson.label?.category === "综合" && <div>{cardioNotice(lesson, preview, half)}</div>}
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
            {warmup && <LessonGuide scope="warmup" sequence={warmup}/>}
            <div>只做热身不计正式训练。{preview.training && "培训呼吸另做。"}{preview.parts && "拆课时每部分都要热身。"}</div>
          </>}
          {stage === 1 && <>
            {preview.parts ? <>
              <strong>当天按顺序完成 {preview.parts.length} 部分，合计一次训练</strong>
              {preview.parts.map(part => <div key={part.n}>
                <b>第 {part.n} 部分 · 约 {part.minutes} 分钟</b>
                <div>{part.moves.join("、")}</div>
                {part.follow?.map((text, i) => <p key={i}>手动环节 · {text}</p>) ?? missingFollow}
                <PracticeExample figures={figures} section={part} part={part.n}/>
              </div>)}
            </> : <>
              <strong>{preview.moves.join("、")}</strong>
              {preview.follow?.map((text, i) => <div key={i}>手动环节 · {text}</div>) ?? missingFollow}
              <PracticeExample figures={figures} section={preview} part={1}/>
            </>}
            {!!preview.variants?.length && <div>同批可选版本有{preview.variants.join("、")}，在手机上按实际条件核对。</div>}
          </>}
          {stage === 2 && <>
            <strong>安全后再保存完成量和不适</strong>
            {after ? <StretchChapters sequence={after} recovery={false} illustrated={!!cooldown && JSON.stringify(cooldown) === JSON.stringify(after)}/> :
              preview.stretch?.length ? <Guide lines={preview.stretch}/> :
              <div>按实际版本核对成品整理。未写明的组合不自动拼接。</div>}
            {day !== "A" && cooldown && <LessonGuide scope="cooldown" sequence={cooldown}/>}
            {preview.parts && <div>每部分结束分别整理，成品要求只做一次的项目照原顺序完成。</div>}
          </>}
          <small>时长仅供估算，手动项目另计。有不适先停下，按安全须知处理，安全后再记录。</small>
        </> : elective && electiveNotice ? <div>{electiveNotice}</div> :
        !recovery ? <div>该恢复项目需重新核对，请重选。</div> :
        elective ? stage === 0 ? <div>用支持恢复选修的手机端联网刷新，在「今天」核对本次状态。不能开练时保留其他安排。</div> :
          stage === 1 ? <div>动作计时约 12 分钟，最后两项共用 4 分钟。点「查看选修动作和示意图」先看说明。</div> :
          <div>做完整套后由本人确认。提前结束不计整套，不抵主课。不适先停下，按安全须知处理，安全后再记录。</div> :
        stage === 0 ? <div>在手机上核对当天状态。需要停练时不能开始恢复课。</div> :
        stage === 1 && recovery.id === "stretch" && stretchLink ? <>
          <strong>全身拉伸 · 主动恢复</strong>
          <div>下肢灵活性 → 背部与手臂 → 放松整理</div>
          <div>动作计时约 12 分钟，换姿和休息另留时间。点独立活动里的「{stretchLink}」先看动作。</div>
        </> :
        stage === 1 ? <><strong>{recovery.label}{recovery.seconds ? " · " + duration(recovery.seconds) : ""}</strong>
          <div>{recovery.text}</div></> : <div>恢复课单独记录，不计正式训练次数，不重置中断。有不适先停下，按安全须知处理，安全后再记录。</div>}
      </div>
    </>}
  </section>;
}

function Confirmation({ data, proposal, describe, current, locked, props, cancel, editHalf }: {
  data: Schedule; proposal: Proposal; describe: (entry?: CalendarEntry) => string;
  current: (date: string) => CalendarEntry[]; locked: (date: string) => boolean;
  props: Props; cancel: () => void; editHalf: (date: string) => void;
}) {
  const { calendar: cal, templateHash, date, version, profileId } = data;
  const { action, fill } = proposal;
  const [start, setStart] = useState("");
  const [end, setEnd] = useState("");
  const entries = fill ? proposal.entries.map(e =>
    (fill === "formal" ? e.kind === "formal" : e.relaxId === fill) ? { ...e, start, end } : e) : proposal.entries;
  const [discardDraft, setDiscardDraft] = useState(false);
  const [checkedChanges, setCheckedChanges] = useState(false);
  const local = action === "local";
  const saving = action === "save";
  const publishing = action === "publish";
  const withdrawing = publishing && withdrawalOnly(data);
  const pausing = action === "pause";
  const resuming = action === "resume";
  const [next, setNext] = useState<CalendarWrite["next"]>();
  const requiresNext = resuming && !!cal.resumeChoices?.length;
  const legacy = (publishing || pausing) && !cal.managed && data.activeCourses.length > 0;
  const dates = byDate(entries);
  const drafts = editableDrafts(cal);
  const affectedWeek = publicationDays(date, cal, entries);
  const retained = affectedWeek.filter(d => !dates.includes(d) && publishedDay(cal, d).length);
  const untouched = affectedWeek.filter(d => !dates.includes(d) && !publishedDay(cal, d).length);
  const total = weekCounts(affectedWeek, d => dates.includes(d) ? on(entries, d) : publishedDay(cal, d));
  const changedBefore = !local && !withdrawing ? dates.filter(d => {
    const initial = editBasis.get(props.edits[d]);
    return initial && publicationKey(initial, d) !== publicationKey(cal, d);
  }) : [];
  const singleHalf = publishing && !proposal.moving && !changedBefore.length && halfOnly(data, entries);
  const changedDraft = !local && !withdrawing && !singleHalf ? dates.filter(d => {
    const draft = savedDraft(cal, d);
    return draft.length && !sameEntries(on(drafts, d), on(entries, d));
  }) : [];
  const withdraw = publishing ? dates.filter(d => cal.staleDates?.includes(d) || on(cal.published, d).some(e => e.kind !== "empty")) : [];
  const prior = pausing && cal.managed ? data.activeCourses.filter(c => !cal.published.some(e => e.batchId === c.batchId)) : [];
  const formal = publishing ? entries.filter(entry => entry.kind === "formal") : [];
  const noFall = data.age === "a65" && formal.length > 0;
  const before = (d: string) => local ? current(d) : publishedDay(cal, d);
  const describeAll = (rows: CalendarEntry[]) => [...rows].sort(sortTime).map(row => timing(row) + describe(row)).join("、") || "未安排";
  const future = publishing ? byDate(entries.filter(e => draftOnly(cal, e))) : [];
  const problems = local && !(fill && (start || end)) ? [] :
    dates.flatMap(d => timeIssues(on(entries, d), cal, props.holds).map(issue => shortDate(d) + " · " + issue));
  if (publishing && !future.length) {
    const issue = formalConflict(cal, entries);
    if (issue) problems.push(issue);
  }
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (box.current) focusWeekTarget(box.current);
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
        const checked = await apiRequest<ScheduleCheckResponse>(`/api/profiles/${profileId}/schedule/check`, { method: "POST", body, signal, grantId:props.grantId });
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
  const preflight = publishing && !!cal.returnStart && !future.length && !problems.length && !props.blocked &&
    !waiting && !result?.failed && !result?.error && entries.some(e => e.kind !== "empty");
  const verified = usePublicationCheck(data,props.grantId,preflight ? entries : undefined,legacy || withdraw.length > 0);
  const invalid = future.length || problems.length || changedBefore.length && !checkedChanges || changedDraft.length && !discardDraft || noFall && !props.confirmedNoFall || waiting || result?.error || result?.failed ||
    preflight && (!verified || verified.error) ||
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
      <div>仅暂停这份档案的训练。冻结草稿，停止发课、开练和相关提醒，保留进度、记录及安全限制。正在跟练请安全结束，保存实际完成量和不适记录。</div>
      <div>请让所有能访问这份档案的设备联网同步。离线的手机无法立即收到暂停通知。</div>
      {cal.published.filter(e => e.date >= date && e.kind !== "empty").map(e =>
        <div key={e.id}>{e.date} · {timing(e)}{describe(e)} · {locked(e.date) ? "保留已发生的记录" : "停止安排"}</div>)}
      {!!prior.length && <div>同时停止其余未撤回的课程，保留实际记录。{prior.map(c => recordedTitle(c.envelope.course)).join("、")}</div>}
      {!!cal.staleDates?.length && <div>以下日期需重新核对，原课程一并停止。{cal.staleDates.join("、")}</div>}
    </>}
    {(publishing || pausing) && !cal.managed &&
      <div class="banner warn">确认后将按日期排课，不能再直接发布无日期的课程。请将手机端更新到支持周课表的版本。
        {legacy && <><strong>下列无日期旧课及同批版本将撤回，已有记录仍保留。</strong>
          {data.activeCourses.map(c => recordedTitle(c.envelope.course)).join("、")}</>}
      </div>}
    {withdrawing ? <div>只撤回这一天的原发布，其他日期不变。同日已保存的草稿会保留，不发到手机。</div> :
      publishing && <div>仅发布下列安排，其他日期不变。任一项未通过，本次全部不发布。</div>}
    {singleHalf && <strong>{dates[0]} · 常规草稿改为半量，其他日期的草稿保留。</strong>}
    {publishing && cal.pilot && !proposal.moving && <div class="stack">
      <strong>本次发布 {dates.length} 个日期 · 发布后预计 {total.days} 天有安排，{total.formal} 节主课，{total.electives && <>{total.electives} 节恢复选修，</>}{total.activities} 项独立活动</strong>
      {retained.length > 0 && <small>保留原发布 · {retained.map(d =>
        shortDate(d) + " " + describeAll(publishedDay(cal, d))).join("，")}</small>}
      {untouched.length > 0 && <small>暂不处理 · {untouched.map(d => shortDate(d) + " " +
        (locked(d) ? "已锁定" : cal.staleDates?.includes(d) ? "原安排待核对" :
          current(d).length ? "本次未选" : !inPrescription(cal, d) ? "未放行" : "未安排")).join("，")}</small>}
    </div>}
    {publishing && (props.firstLesson || props.reviewReturn) && <strong>{data.code} · 正式课 {formal.length} 节 · 独立活动 {recoveryOf(entries).filter(e => !isElective(e)).length} 项
      {entries.some(row => row.kind === "empty") && " · 留空 " + entries.filter(row => row.kind === "empty").length + " 天"}</strong>}
    {publishing && entries.some(isElective) && <small>恢复选修单独记录，不补主课。请先更新手机端，再联网刷新。</small>}
    {publishing && !formal.length && !entries.some(isElective) && recoveryOf(entries).length > 0 &&
      <strong>这次发布的安排里没有正式课。</strong>}
    {proposal.moving && <div>两天合计仍为 1 节正式课。原有独立活动 {recoveryOf(dates.flatMap(d => on(cal.published, d))).length} 项，本次保留 {recoveryOf(entries).length} 项。</div>}
    {publishing && (legacy || !!withdraw.length) && <div class="banner warn">
      请让所有能访问这份档案的设备联网同步。离线设备无法立即收到撤回通知。
    </div>}
    {saving && <div>只保存草稿，不会发布到手机。{dates.some(d => cal.staleDates?.includes(d)) &&
      (dates.some(d => !inPrescription(cal, d)) ? "失效的安排不会恢复。需要重发时，等对应日期放行后再逐日核对。" :
        "失效的安排不会恢复。需要重发时，请逐日核对后点「按日发布」。")}</div>}
    {local && <div>先更新本页选择，不自动保存或发布。</div>}
    {fill && <>
      <div>可统一预留新增项目的时间，也可先留空，之后逐日填写。</div>
      {fill === "formal" && <MorningNotice cal={cal}/>}
      <div class="row week-fill-time">
        <label class="field">统一开始时间<input type="time" value={start} onChange={e => setStart(e.currentTarget.value)}/></label>
        <label class="field">统一结束时间<input type="time" value={end} onChange={e => setEnd(e.currentTarget.value)}/></label>
      </div>
    </>}
    {dates.map(d => <div key={d} class="week-change">
      <strong>{shortDate(d)} {weekday(d)}</strong>
      {saving && publishedDay(cal, d).length > 0 &&
        <small>已发布安排不变 · {describeAll(publishedDay(cal, d))}</small>}
      {(saving || publishing) && cal.staleDates?.includes(d) && !withdrawing &&
        <span>原发布已失效 · {on(cal.stalePublished ?? [], d).map(e =>
          timing(e) + (e.product === data.currentSegment?.product ? describe(e) : "旧成品 · 请重选")).join("、") || "旧安排待重核"}</span>}
      {saving || (publishing && cal.staleDates?.includes(d) && !withdrawing) ? <>
        <span>{saving ? "本次草稿" : "本次发布"} · {describeAll(on(entries, d))}</span>
        {publishing && !!savedDraft(cal, d).length && !changedDraft.includes(d) && <small>这份草稿发布后不再另存。</small>}
      </> : <span>{publishing && cal.staleDates?.includes(d) ? "旧安排待重核" : describeAll(before(d))} → {describeAll(on(entries, d))}</span>}
      {withdrawing && !!savedDraft(cal, d).length && <small>保留草稿 · {describeAll(on(drafts, d))}</small>}
      {publishing && !withdrawing && !cal.pilot && on(entries, d).some(e => e.kind === "empty") &&
        <small>发布留空会替换整天的安排，如有同日草稿，也会一并清除。</small>}
      {cal.pilot && publishing && !cal.staleDates?.includes(d) && !proposal.moving && publishedDay(cal,d).length > 0 && (() => {
        const prior = publishedDay(cal,d).filter(e => e.kind !== "empty");
        const next = on(entries,d).filter(e => e.kind !== "empty");
        const keep = prior.filter(a => next.some(b => sameEntries([a],[b])));
        const drop = prior.filter(a => !keep.includes(a));
        const add = next.filter(b => !keep.some(a => sameEntries([a],[b])));
        return <>
          {!!keep.length && <small>原样保留 · {describeAll(keep)}</small>}
          {!!drop.length && <b>撤下原时段 · {describeAll(drop)}</b>}
          {!!add.length && <span>本次新增 · {describeAll(add)}</span>}
        </>;
      })()}
      {withdraw.includes(d) && <b>{cal.pilot && !cal.staleDates?.includes(d) && on(entries, d).some(e => e.kind !== "empty") ?
        "只更新变更的项目，保留其余安排和完成记录" : "撤回原安排及同批版本"}</b>}
    </div>)}
    {changedBefore.length > 0 && <div class="banner warn">
      <strong>编辑后原安排有变化，请逐日核对</strong>
      {changedBefore.map(d => {
        const prev = editBasis.get(props.edits[d])!;
        return <div key={d}>{shortDate(d)}
          <div>编辑前发布 · {describeAll(publishedDay(prev, d))}</div>
          <div>最新发布 · {describeAll(publishedDay(cal, d))}</div>
          <div>编辑前草稿 · {describeAll(savedDraft(prev,d))}</div>
          <div>最新草稿 · {describeAll(savedDraft(cal,d))}</div>
          <div>本次修改 · {describeAll(on(entries, d))}</div>
        </div>;
      })}
      <label class="check"><input type="checkbox" checked={checkedChanges} disabled={props.disabled}
        onChange={e => setCheckedChanges(e.currentTarget.checked)}/>已核对最新安排，按本次修改继续</label>
      <small>不想改这一天可取消核对，点其他日期按日发布。</small>
    </div>}
    {changedDraft.length > 0 && <div class="banner warn">
      <strong>这些日期另有不同的草稿</strong>
      {changedDraft.map(d => <div key={d}>{shortDate(d)} · {describeAll(on(drafts, d))}</div>)}
      <label class="check">
        <input type="checkbox" disabled={props.disabled} checked={discardDraft}
          onChange={e => setDiscardDraft(e.currentTarget.checked)}/>
        已核对差异，放弃以上旧草稿，按本次内容处理
      </label>
      <small>要保留原草稿中的项目，请先取消，点日期合并后再核对。</small>
    </div>}
    {problems.length > 0 && <div class="banner warn">{problems.map(issue => <span key={issue}>{issue}</span>)}</div>}
    {future.length > 0 && <div class="banner warn">
      {future.map(shortDate).join("、")} 尚未放行。请先保存草稿，再核对训练周和日期。
    </div>}
    {publishing && entries.some(e => e.kind !== "empty") && props.blocked &&
      <div class="banner warn">请先处理排课中心上方的待办，完成后再发布。</div>}
    {noFall && <label class="check">
      <input type="checkbox" id={cal.managed ? "option-noFall" : undefined} checked={props.confirmedNoFall} disabled={props.disabled}
        onChange={e => props.setNoFall(e.currentTarget.checked)} />
      本人或家人确认最近未发生摔倒、差点摔倒或头晕
    </label>}
    {waiting && <div role="status">正在逐日核对发布条件…</div>}
    {preflight && !verified && <div role="status">正在核对时段和同日安排…</div>}
    {verified?.error && <div class="banner warn" role="alert">{verified.error}
      <div><button class="btn small" onClick={cancel}>返回核对日期和时段</button></div>
    </div>}
    {result?.error && <div class="banner warn">{result.error}</div>}
    {result?.failed && <>
      <strong>{result.at} 的发布条件未通过，请重新核对。</strong>
      <ScheduleStatus code={data.code} check={result.failed} action="publish"
        open={item => item.target === "half" && result.at ? editHalf(result.at) : props.openTask(item)}/>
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
        }}>{local ? "应用到草稿" : withdrawing ? "确认撤回" : publishing ? proposal.moving ? "确认改这两天并发布" :
          singleHalf ? "改为半量并只发布 " + monthDay(dates[0]) :
          props.reviewReturn && dates.length === 1 ? "确认发布 " + shortDate(dates[0]) : "确认发布" : pausing ? "确认暂停" : resuming ? "确认恢复" : "确认保存草稿"}</button>
    </div>
  </div>;
}

// 按临时编辑的数组引用保留“明确留空”这个起点。撤销会还原原数组，保存、放弃和换档不会把标记带到新选择。
const editedFromEmpty = new WeakSet<CalendarEntry[]>();
// 不写入档案。保留未保存编辑开始时的日历，即使重新读取后父页面重挂仍可核对差异。
const editBasis = new WeakMap<CalendarEntry[], ScheduleCalendar>();

/** 只编辑指定日期。父组件持有未保存内容，刷新、换日时也按原日期回填。 */
export function WeeklySchedule(props: Props) {
  const { data, edits, disabled, holds } = props;
  const cal = data.calendar!;
  const today = data.date!;
  const schedule = data as Schedule;
  const scope = JSON.stringify([data.profileId, data.version, data.templateHash, data.currentSegment?.product, today, cal.through, cal.weekStart, cal.weekEnd, cal.paused, cal.locked, cal.protectedActivities, cal.movingTodayBlocked, cal.allowInitialHalfToday, cal.fridayRecovery, holds]);
  // 原周末办理下一周后，默认停在新训练周的起日。仍允许手动回看前一天的旧发布。
  const [choice, select] = useState(cal.weekStart && cal.weekStart > today && cal.weekStart <= cal.through
    ? cal.weekStart : today);
  const [moveTo, setMoveTo] = useState("");
  const [timeSource, setTimeSource] = useState<{ date: string; scope: string }>();
  const [move, setMove] = useState<{ from: string; scope: string }>();
  const moving = move?.scope === scope && !cal.paused && cal.pilot ? move.from : undefined;
  useEffect(() => {
    if (disabled) setReview(undefined);
  }, [disabled]);
  const [fillId, setFillId] = useState("");
  const [undo, setUndo] = useState<{ edits: CalendarEdits; keep: Props["keep"]; scope: string }>();
  const [review, setReview] = useState<Proposal>();
  const [previewId, setPreviewId] = useState<string>();
  const [onlyEmpty, setOnlyEmpty] = useState(false);
  const [picker, setPicker] = useState<{ key: string; day?: string; id?: string }>();
  const [remove, setRemove] = useState<{ date: string; scope: string }>();
  const [lastActivity, setLastActivity] = useState<{ key: string; setting: ActivityTime }>();
  const [removedLessons, setRemovedLessons] = useState<{ scope: string; lessons: CalendarEdits }>();
  const details = useRef<HTMLDetailsElement>(null);
  const halfOption = useRef<HTMLInputElement>(null);
  const overview = useRef<HTMLDivElement>(null);
  const weeks = allCalendarDays(today, cal);
  const dates = weeks.flat();
  const selected = dates.includes(choice) ? choice : today;
  const fromSettings = timeSource?.scope === scope && timeSource.date === selected;
  const week = weeks.find(w => w.includes(selected))!;
  const weekKey = scope + week[0];
  const picking = picker?.key === weekKey ? picker : undefined;
  const previousActivity = lastActivity?.key === weekKey ? lastActivity.setting : undefined;
  const next = !!cal.nextStart && selected >= cal.nextStart;
  const weekLabel = next ? "下周" : "本周";
  const weekKnown = !!cal.weekStart && !!cal.weekEnd;
  const canOnlyWithdraw = withdrawalOnly(data);
  const within = (d: string) => inPrescription(cal, d);
  const beforeStart = (d: string) => !!cal.weekStart && d < cal.weekStart;
  const awaitingStart = !!cal.weekStart && today < cal.weekStart;
  const firstTab = cal.nextStart && cal.weekStart && cal.weekStart >= cal.nextStart ? "下周预排" : "本周";
  const options = (rows: CalendarEntry[]) => formalOf(rows) ? cal.trainingOptions : cal.recoveryOptions;
  const allOptions = [...cal.recoveryOptions, ...cal.trainingOptions];
  const describe = (row?: CalendarEntry) => row?.kind === "formal"
    ? plannedLesson(data, row).text
    : row && isElective(row) ? electiveTitle : row?.kind === "recovery" ? allOptions.find(r => r.id === row.relaxId)?.label ?? "恢复项目待重选" : "留空";
  const published = group(cal.published);
  const allDrafts = group(editableDrafts(cal));
  const kept = (d: string) => cal.pilot && !!published[d] && props.keep[d] === publicationKey(cal, d);
  const drafts = Object.fromEntries(Object.entries(allDrafts).filter(([d]) => !kept(d)));
  // 先核对未经合并的选择。旧草稿可能还想删掉或挪动刚从原手机同步的活动。
  // 单日编辑、整周、跨周预填和移动主课都不能把这种意向默默改成另一份再提交。
  const conflictDates = dates.filter(d => cal.pilot && (edits[d] || drafts[d]) &&
    conflictsWithRecord(cal, d, edits[d] ?? drafts[d]));
  const locked = (d: string) => cal.locked.includes(d) || conflictDates.includes(d);
  const editable = week.filter(d => !locked(d));
  const choices = (d: string) => (!locked(d) && (edits[d] || drafts[d])) || published[d] ||
    (cal.clearedDates?.includes(d) ? [empty(d)] : []);
  const entries = (d: string) => {
    const picked = choices(d);
    return preserveActivities(cal, d, picked.length ? picked : [empty(d)]);
  };
  // 编辑器的 empty 占位不代表本人选了留空。没有安排的锁定日也不能当成可填的空位。
  const unplanned = (d: string) => !locked(d) && !choices(d).length;
  const summary = (d: string, timed = false) => !choices(d).length ? locked(d) ? "已有记录" : "未安排" :
    entries(d).map(row => {
      const before = row.kind === "formal" && plannedLesson(data, row).before;
      const kept = cal.pilot ? protectedActivity(cal, row) : undefined;
      return (timed ? timing(row) : "") + describe(row) + (before ? " · " + before : "") +
        (kept?.activityState === "started" ? " · " + protectedLabel(kept) : "");
    }).join("、");
  const activityChoices = (d: string) => choices(d).length ? entries(d) : [];
  const rows = entries(selected);
  const onlyDraft = rows.some(e => draftOnly(cal, e));
  const formal = formalOf(rows);
  const recoveries = recoveryOf(rows);
  const chosenElective = recoveries.find(isElective);
  const reserved = !!chosenElective || [...on(cal.published, selected), ...on(cal.drafts, selected)].some(isElective);
  const permitted = options(rows).filter(o => !reserved || o.id !== "stretch" && o.id !== "ride");
  const friday = cal.fridayRecovery && week.includes(cal.fridayRecovery.date) ?
    fridayOption(schedule, cal.fridayRecovery.date, activityChoices(cal.fridayRecovery.date), props.blocked, holds) : undefined;
  // 手机预览只指向这个日期实际可见的入口。别日可选、旧草稿或同名普通活动都不能替代。
  const selectedFriday = friday?.item.date === selected ? friday : undefined;
  const stretch = !formal && permitted.some(o => o.id === "stretch") && stretchPreview(schedule, selected, props.blocked, "rest");
  const stretchId = stretch && !disabled && !locked(selected) && !reserved &&
    ordinaryStretchId(cal, recoveries.find(e => e.relaxId === "stretch"), editBasis.get(edits[selected]));
  const preview = rows.find(r => (r.day ?? r.relaxId) === previewId) ?? formal ?? rows[0];
  const completed = on(cal.published, selected).filter(row => row.completed).map(describe);
  const conflicts = (id: string, day: CalendarEntry[]) => cal.exclusiveGroups.some(set =>
    set.includes(id) && day.some(e => e.relaxId && e.relaxId !== id && set.includes(e.relaxId)));
  const readOnly = disabled || locked(selected) || cal.paused;
  const formalReadOnly = readOnly || reserved || selected === today && skipMainToday(cal);
  // 旧课和旧草稿先在对应日明确选择。发布回读仍保留原始日历与批次。
  const affected = reviewDates(cal);
  const pendingDate = (d: string) => affected.includes(d) && !edits[d] && !kept(d);
  const bulkDays = editable.filter(d => !pendingDate(d));
  const bulkCalendar = {
    ...cal, locked: [...new Set([...cal.locked,...conflictDates])], staleDates: cal.staleDates?.filter(pendingDate),
    outdatedDraftDates: cal.outdatedDraftDates?.filter(pendingDate),
    clearedDates: cal.clearedDates?.filter(d => !edits[d]),
  };
  const bulkSchedule = { ...schedule, calendar: bulkCalendar };
  const moveTargets = pendingDate(selected) ? [] : bulkDays.filter(d =>
    d !== selected && !formalOf(entries(d)) && choices(d)[0]?.kind !== "empty" && !bulkCalendar.clearedDates?.includes(d));
  const target = moveTargets.find(d => d === moveTo);
  function invalid(row: CalendarEntry, day: CalendarEntry[]) {
    return !protectedActivity(cal, row) && (row.kind === "formal" && (!row.day || !data.days.includes(row.day)) ||
      row.kind === "recovery" && !options(day).some(o => o.id === row.relaxId));
  }
  const error = rows.some(row => invalid(row, rows));
  function changeDate(d: string, target: "week" | "day" | "half" | "time" = "day", missing?: CalendarEntry) {
    setReview(undefined);
    setPicker(undefined);
    setRemove(undefined);
    setTimeSource(missing && target !== "time" ? { date: d, scope } : undefined);
    if (target === "half" && moving) {
      requestAnimationFrame(() => {
        if (halfOption.current?.dataset.date !== d) return;
        halfOption.current.focus({ preventScroll: true });
        halfOption.current.scrollIntoView({ block: "center" });
      });
      return;
    }
    setMoveTo("");
    setPreviewId(missing?.relaxId);
    select(d);
    if (details.current) details.current.open = target !== "week";
    if (target !== "week") requestAnimationFrame(() => {
      // 周历按被拒的日期定位，不能复用旧版无日期发布卡片的半量选项。
      if (target === "half" && halfOption.current?.dataset.date === d) {
        halfOption.current.focus({ preventScroll: true });
        halfOption.current.scrollIntoView({ block: "center" });
        return;
      }
      if (missing) {
        const inputs = details.current?.querySelectorAll<HTMLInputElement>(".week-timeline input:not(:disabled)");
        const matching = Array.from(inputs ?? []).filter(input => input.dataset.date === d &&
          input.dataset.activity === missing.relaxId);
        const field = matching.find(input => !input.value) ?? matching[0];
        if (field) {
          field.focus({ preventScroll: true });
          field.scrollIntoView({ block: "center" });
          return;
        }
      }
      const summary = details.current?.querySelector("summary");
      if (summary) focusWeekTarget(summary);
    });
  }
  function propose(title: string, action: Proposal["action"], items: CalendarEntry[] = [], fill?: string) {
    if (!weekKnown && (action === "save" || action === "publish")) return;
    if (disabled || items.some(e => locked(e.date))) return;
    setReview({ title, action, entries: items.map(e => copy(e)), scope, fill });
  }
  const edit = (updated: CalendarEdits, keep = props.keep) => {
    setReview(undefined);
    setPicker(undefined);
    setRemove(undefined);
    // 保留原发布或重新查看草稿都可能没有本地编辑，两种选择也要一起撤销。
    setUndo({ edits, keep: props.keep, scope });
    if (keep !== props.keep) props.setKeep(keep);
    for (const [d, rows] of Object.entries(updated)) {
      const old = edits[d];
      if (!editBasis.has(rows)) editBasis.set(rows, editBasis.get(old) ?? cal);
      if (old && old !== rows && (old[0]?.kind === "empty" || editedFromEmpty.has(old))) editedFromEmpty.add(rows);
    }
    props.setEdits(updated);
  };
  // 撤回临时试选与明确留空分开。已有安排删至最后一项时仍须在发布前核对撤回。
  function applyEdits(items: CalendarEdits, removing = false) {
    const updated = { ...edits, ...items };
    if (removing) for (const [d, rows] of Object.entries(items)) {
      if (rows[0]?.kind === "empty" && !drafts[d] && !published[d] && !editedFromEmpty.has(edits[d])) delete updated[d];
    }
    edit(updated);
  }
  const change = (items: CalendarEntry[]) => {
    if (!readOnly) applyEdits({ [selected]: normalize(selected, items) }, !items.length);
  };
  function preservePublished(d: string) {
    const updated = { ...edits };
    delete updated[d];
    edit(updated, allDrafts[d] ? { ...props.keep, [d]: publicationKey(cal, d) } : props.keep);
  }
  function rememberLessons(items: CalendarEntry[]) {
    if (items.length) setRemovedLessons({ scope, lessons: {
      ...(removedLessons?.scope === scope ? removedLessons.lessons : {}), ...group(items),
    } });
  }
  const keepOriginal = !!cal.pilot && !!published[selected] && !locked(selected);
  const previous = removedLessons?.scope === scope ? removedLessons.lessons[selected]?.[0] : undefined;
  function selectFormal(day: string) {
    if (!day && formal && cal.pilot) {
      rememberLessons([formal]);
      if (!recoveries.length && formalOf(published[selected] ?? [])) {
        setRemove({ date: selected, scope });
        return;
      }
    }
    setPreviewId(day);
    const next = previous?.day === day ? previous : { date: selected, kind: "formal" as const, day, start: formal?.start, end: formal?.end };
    change(day ? [next, ...recoveries] : recoveries);
  }
  const fillDays = bulkDays.filter(d => ((fillId !== "ride" && fillId !== "stretch") ||
    ![...on(cal.drafts, d), ...on(cal.published, d)].some(isElective)) && !beforeStart(d) && choices(d)[0]?.kind !== "empty" && !bulkCalendar.clearedDates?.includes(d) &&
    (!onlyEmpty || entries(d)[0].kind === "empty") &&
    !conflicts(fillId, entries(d)) && !recoveryOf(entries(d)).some(r => r.relaxId === fillId) &&
    options(entries(d)).some(option => option.id === fillId));
  const buildRecovery = (id: string, date: string): CalendarEntry => ({ date, kind: "recovery", relaxId: id });
  const original = on(cal.stalePublished ?? [], selected);
  const pendingRows = props.awaiting && requestedDay(props.awaiting, selected);
  const saved = savedDraft(cal, selected);
  const electiveNotice = chosenElective && !selectedFriday?.selected ? (
    props.awaiting ? "结果待核对，请先回当天安排查看原请求。" :
    locked(selected) ? "这一天已锁定。请回原手机核对已记录的安排。" :
    "暂时无法核对这节恢复选修。请点排课中心顶部「刷新」，再回周课表 " + selected + " 核对" +
      (saved.some(isElective) ? "原安排和已存草稿。" : "原安排。")
  ) : undefined;
  const needsChoice = pendingDate(selected) && !!saved.length && cal.staleDates?.includes(selected) &&
    (!original.length || !sameEntries(saved, original));
  const preparedDays = editable.filter(d => edits[d] || drafts[d]);
  const forWeek = preparedDays.filter(d => !pendingDate(d)).flatMap(entries);
  const adjacent = formal && !locked(selected) && adjacentNotice(cal, formal, edits, forWeek);
  const suggestion = weekSuggestion(bulkCalendar, week, forWeek, today, edits);
  const suggestions = suggestion.formal.filter(e => !suggestion.alongside.has(e.date));
  // 只显示服务端实际给出的建议，且不覆盖草稿或明确留空。用户选择后才在本页填入。
  const back = props.reviewReturn;
  const returning = !!back && !back.draft && !back.published && !Object.keys(edits).length;
  const resumed = !!cal.returnStart && weekKnown && !!cal.weekEnd && today <= cal.weekEnd;
  const issued = cal.published.some(row => row.kind === "formal" && within(row.date));
  const starting = returning || (props.firstLesson || resumed && !issued) && weekKnown && !next && !forWeek.length;
  const first = starting && suggestions.find(e => within(e.date) && e.day && data.days.includes(e.day) && unplanned(e.date) &&
    (!back || e.date === back.suggestion));
  const manualDate = starting && bulkDays.find(d => within(d) && (d !== today || !skipMainToday(cal)) && unplanned(d));
  const conflict = formalConflict(cal, forWeek.filter(e => within(e.date)));
  const notReleased = byDate(forWeek.filter(e => draftOnly(cal, e)));
  const regular = resumed && cal.returnHalf ? byDate(forWeek.filter(e => within(e.date) && e.kind === "formal" && !e.half &&
    !cal.published.some(prior => sameEntries([prior],[e])))) : [];
  const permittedDays = forWeek.filter(e => !notReleased.includes(e.date) && !regular.includes(e.date));
  const released = !props.blocked && permittedDays.some(e => e.kind !== "empty" &&
    !timeIssues(on(permittedDays,e.date),cal,holds).length && !formalConflict(cal,on(permittedDays,e.date)));
  // 已明确选择半量的首日不能被后一天的常规草稿抢走。其他日期仍可按日核对。
  const firstMain = forWeek.find(e => e.kind === "formal" && within(e.date));
  const firstRegular = firstMain && !firstMain.half ? regular[0] : undefined;
  const firstHalf = firstRegular && !issued && !needsDateReview(cal, firstRegular) && !kept(firstRegular) &&
    (firstRegular !== today || !skipMainToday(cal)) ? firstRegular : undefined;
  const outsideWeek = editable.filter(d => !within(d));
  const withdrawable = outsideWeek.filter(d => cal.withdrawableDates?.includes(d));
  const ready = weekKnown && !notReleased.length && !regular.length && !!forWeek.length;
  // 模型不能变更选修日，包括预览中刚移除、仍在发布或另存草稿里的选修。
  const electiveDates = new Set([...forWeek, ...cal.published, ...cal.drafts].filter(isElective).map(e => e.date));
  const counts = weekCounts(week, d => pendingDate(d) ? publishedDay(cal,d) : activityChoices(d));
  const unavailable = (d: string) => activityBlock(bulkSchedule, d, props.blocked);
  const gap = (d: string) => !gapReason(bulkSchedule, d, activityChoices(d), props.blocked);
  const free = week.filter(gap);
  const unresolved = week.filter(d => !choices(d).length && (locked(d) || cal.pilot && unavailable(d)));
  const unfilled = week.filter(d => unplanned(d) && !unresolved.includes(d));
  function issueOn(d: string) {
    const items = entries(d);
    const [issue] = timeIssues(items, cal, holds);
    if (issue) return issue;
    const main = formalOf(items);
    const budget = main?.day && !main.half && !Object.keys(main.picks ?? {}).length && within(d) && data.dayPreview[main.day]?.budgetMinutes;
    if (budget && main?.start && main.end && clockMinutes(main.end) - clockMinutes(main.start) < budget)
      return "正式课至少预留 " + budget + " 分钟，手动项另计。";
  }
  function openIssue(d: string) {
    const items = entries(d).filter(e => e.kind !== "empty" && !protectedActivity(cal, e));
    const issue = issueOn(d);
    const ordered = entries(d).filter(e => !!e.start && !!e.end).sort(sortTime);
    const overlap = ordered.findIndex((e,i) => i > 0 && e.start! < ordered[i - 1].end!);
    const missing = items.find(e => !e.start || !e.end || e.start >= e.end) ??
      (overlap > 0 ? [ordered[overlap],ordered[overlap-1]].find(e => !protectedActivity(cal,e)) : undefined) ??
      items.find(e => e.kind === "recovery" && issue?.startsWith(
        (options(items).find(o => o.id === e.relaxId)?.label ?? describe(e)) + "至少")) ??
      items.find(e => e.kind === "formal" && issue?.startsWith("正式课至少")) ??
      items.find(e => holds.some(h => overlaps(e,h))) ??
      items.at(-1);
    changeDate(d, "day", missing);
  }
  const dayIssues = cal.pilot ? bulkDays.filter(d => !!issueOn(d)) : [];
  const canAdd = (d: string) => !unavailable(d) && choices(d).some(e => e.kind !== "empty") &&
    options(entries(d)).some(o => {
      const current = entries(d);
      const replace = activityReplacement(cal, current, o.id);
      return !current.some(e => e.relaxId === o.id) && (!replace || !isElective(replace) && !protectedActivity(cal, replace));
    });
  function openPicker(day?: string, id?: string) {
    setReview(undefined);
    setRemove(undefined);
    setPicker({ key: weekKey, day, id });
    if (details.current) details.current.open = false;
  }
  function returnToDay(d: string) {
    changeDate(d, "week");
    requestAnimationFrame(() => {
      const card = overview.current?.querySelector<HTMLButtonElement>('[aria-pressed="true"].week-cell');
      if (card) focusWeekTarget(card);
    });
  }
  const occupied = cal.knownFormal?.filter(([d]) => within(d)).length;
  const reached = useRef(false);
  const prompt = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!back || reached.current || disabled || props.blocked) return;
    reached.current = true;
    // 同一页面只定位一次。普通刷新不能把使用者从另一日的修改或确认框拉走。
    if (Object.keys(edits).length || moving || review) return;
    if (back.draft || back.published) changeDate((back.draft ?? back.published)!);
    else {
      const target = back.suggestion ?? back.manual ?? (dates.includes(back.start) ? back.start : undefined);
      if (target) changeDate(target, "week");
      if (prompt.current) focusWeekTarget(prompt.current);
    }
  }, [back, disabled, props.blocked]);

  function showSettings() {
    setTimeSource(undefined);
    if (details.current) details.current.open = false;
    const settings = document.getElementById("week-settings");
    if (settings) focusWeekTarget(settings);
  }
  function showOverview() {
    setTimeSource(undefined);
    if (details.current) details.current.open = false;
    requestAnimationFrame(() => {
      if (overview.current) focusWeekTarget(overview.current);
    });
  }
  function applySuggestion(items: CalendarEntry[], removing = false) {
    if (disabled || items.some(e => locked(e.date) || pendingDate(e.date))) return;
    applyEdits(group(items), removing);
    showOverview();
  }
  const proposal = review?.scope === scope && (!review.moving || moving) &&
    !review.entries.some(e => locked(e.date)) ? review : undefined;
  const openMove = (from: string) => {
    setReview(undefined);
    setMove({ from, scope });
  };
  const canMove = (date: string) => cal.pilot && !conflictDates.includes(date) && !!formalOf(published[date] ?? []);
  const protectedToday = protectedOn(cal, selected);
  const onHold = (slots: Hold[]) => {
    setReview(undefined);
    props.setHolds(slots);
  };
  const confirm = proposal && <Confirmation key={JSON.stringify(proposal)} data={schedule} proposal={proposal} describe={describe} props={{ ...props, setEdits: edit }}
    locked={locked} current={activityChoices} cancel={() => setReview(undefined)} editHalf={d => changeDate(d, "half")}/>;
  return <section id="week-center" tabIndex={-1} class="card weekly" aria-label="按日期安排课程">
    <div class="row-between">
      <div>
        <h2 class="h2">{cal.paused ? "计划已暂停" : `安排${weekLabel} · ${shortDate(week[0])} 至 ${shortDate(week.at(-1)!)}`}</h2>
        <div class="muted">档案当地日期 {today} · {weekday(today)}{cal.paused ? ` · 自 ${cal.pauseDate ?? "上次暂停"} 起保留进度` : ""}</div>
      </div>
      {!cal.paused && !moving && <div class="row">
        {weeks.length > 1 && weeks.map((w, i) => <button class="btn small" key={w[0]} aria-pressed={week === w}
          onClick={() => changeDate(w[0], "week")}>{i ? "下周预排" : "本周"}</button>)}
        {canMove(today) && <button class="btn small" disabled={disabled} onClick={() => openMove(today)}>今天的课改日期</button>}
        <button class="btn small" disabled={disabled} onClick={() => propose("暂停这份训练计划", "pause")}>暂停计划</button>
      </div>}
    </div>
    {resumed && !cal.paused && !moving && <div class="banner info">
      <strong>已恢复训练 · 当前训练周 {cal.weekStart} 至 {cal.weekEnd}</strong>
      {cal.weekEnd! > week.at(-1)! && <span>本页只排到 {week.at(-1)}。下周的日期开放预排后再核对。</span>}
      <span>请按原日期核对时段。已过日期不会移到今天，请勿重复发布已发课程。</span>
      {cal.returnHalf && <span>{issued
        ? "本周已有主课发布，无需重复发布。练后同步，再核对其余日期的用量。"
        : "第一练须核对半量。常规主课可以先存草稿，独立活动按各自的条件核对。"}</span>}
      {props.halfNotice && <details><summary>为什么首练要半量？</summary>{props.halfNotice}</details>}
    </div>}
    {firstHalf && !moving && !cal.paused && !proposal && !props.awaiting && !props.blocked &&
      <ReturnPublication data={schedule} grantId={props.grantId} day={firstHalf} week={week} rows={entries(firstHalf)}
        holds={holds} edited={Object.keys(edits)} disabled={disabled || !!picking} choose={() => changeDate(firstHalf)}
        publish={items => {
          // 若提交时另一端刚改过草稿，保留本人刚确认的量和原时段，按原编辑基准逐日比较。
          applyEdits(group(items));
          void props.submit({action:"publish",entries:items});
        }}
        check={items => propose("核对首节和当天全部安排","publish",items)} refresh={props.refresh}/>}
    {!!affected.length && !cal.paused && !moving && !canOnlyWithdraw && weekKnown &&
      <section class="banner warn stack" aria-label="换版后核对日期">
        <strong>有 {affected.length} 天安排需要核对</strong>
        <span>未核对的旧安排不会随其他日期发布。请先同步原手机，已练过的不用补练。</span>
        {affected.map(d => <div key={d} class="row">
          <button type="button" class="btn small" disabled={disabled} onClick={() => changeDate(d)}>
            {locked(d) ? "查看" : "核对"} {monthDay(d)}
          </button>
          <span>{d} · {cal.staleDates?.includes(d) ? "原发布已失效" : "旧草稿待核对"}
            {cal.staleDates?.includes(d) && !!savedDraft(cal, d).length && " · 另有草稿"}
            {locked(d) ? " · 已锁定，不能重发" : edits[d] ? " · 修改未保存" :
              !within(d) ? " · 训练周尚未放行" : ""}</span>
        </div>)}
      </section>}
    {starting && !cal.paused && !moving && !props.blocked && <section class="banner ok" ref={prompt} tabIndex={-1}
      aria-label={back ? "安排下一练" : "安排第一练"}>
      <h3 class="h2">{back ? "安排下一练" : "安排第一练"}</h3>
      {back && <span>第 {back.week} 周 · 先按当前训练周核对。建议只在你选择后填入，发布前仍可调整。</span>}
      {awaitingStart && cal.weekStart && week.at(-1)! < cal.weekStart ? <>
        <span>这个训练周从 {cal.weekStart} 开始。</span>
        {dates.includes(cal.weekStart) ? <div><button class="btn" disabled={disabled} onClick={() => changeDate(cal.weekStart!)}>
          查看{firstTab} · {shortDate(cal.weekStart)}</button></div> : <span>请在预排开放后再来安排。</span>}
      </> : first ? <>
        {!back && first.date !== today && <span>今天没有建议的正式课。{suggestion.skipped.get(today)}</span>}
        <strong>建议 {first.date} · {weekday(first.date)} · {describe(first)}</strong>
        <div class="row">
          <button class="btn primary" type="button" disabled={disabled} onClick={() => {
            applyEdits(group([first]));
            changeDate(first.date);
          }}>{back ? "将建议加入预览" : first.date === today ? "只排今天" : "只排 " + shortDate(first.date)}</button>
          <button class="btn" type="button" disabled={disabled} onClick={showSettings}>按建议安排整周</button>
        </div>
        <small>填好时段再核对发布。只排一天时，其他日期仍可单独安排。</small>
      </> : manualDate ? <>
        <span>这周剩余日期没有建议的正式课。点日期，在“正式课”里手选，或只排活动。</span>
        <div><button class="btn" disabled={disabled} onClick={() => changeDate(manualDate)}>查看 {shortDate(manualDate)} 的选项</button></div>
      </> : <>
        <span>本周没有可新排正式课的日期。{locked(today) ? lockedReason(schedule, today) :
          suggestion.skipped.get(today) ?? "请先查看本周预览中的日期和限制。"}</span>
        <div><button class="btn" onClick={showOverview}>核对本周预览</button></div>
      </>}
    </section>}
    {weekKnown && !canOnlyWithdraw && <div class="row week-counts">
      <span>训练周 {cal.weekStart} 至 {cal.weekEnd}</span>
      <span>正式训练最多 <b>{cal.target}</b> 次{occupied != null && `，已占 ${occupied} 次`}</span>
      <span>已练（含未完整结束）<b>{cal.completed}</b> 次</span>
      {!!cal.electiveCount && <span>已完成恢复选修 <b>{cal.electiveCompleted}</b> / {cal.electiveCount} 节</span>}
      <span>已完成独立恢复 <b>{cal.recoveryCompleted - (cal.electiveCompleted ?? 0)}</b> 次</span>
    </div>}
    {cal.notes.length > 0 && <div class="muted">{cal.notes.map((note, i) => <div key={i}>{note}</div>)}</div>}
    {resumed && week.map(d => {
      const basis = editBasis.get(edits[d]);
      if (!basis || publicationKey(basis,d) === publicationKey(cal,d) || props.awaiting) return null;
      const show = (rows:CalendarEntry[]) => rows.map(item => timing(item) + describe(item)).join("、") || "未安排";
      return <section class="banner warn" role="region" aria-label={d + " 的最新安排"} key={d}>
        <strong>{d} · 本页修改后，服务器上的安排有变化</strong>
        <span>编辑前草稿 · {show(savedDraft(basis,d))}</span>
        <span>最新草稿 · {show(savedDraft(cal,d))}</span>
        <span>本页未保存 · {show(edits[d])}</span>
        <span>最新发布 · {show(publishedDay(cal,d))}</span>
        <div class="row">
          <button class="btn" disabled={disabled} onClick={() => {
            const remaining = { ...edits };
            delete remaining[d];
            edit(remaining);
            changeDate(d);
          }}>放弃当天修改，查看最新安排</button>
          <button class="btn" disabled={disabled} onClick={() => changeDate(d)}>核对本页时段和用量</button>
        </div>
      </section>;
    })}
    {moving && <div hidden={!!props.awaiting}>
      {props.blocked && <div class="banner warn">请先处理排课中心上方的待办，完成后再核对日期。</div>}
      <MoveLesson key={moving} data={schedule} from={moving} dates={dates.filter(d => !conflictDates.includes(d))} edits={edits} holds={holds} halfOption={halfOption}
        disabled={disabled || !!proposal || props.blocked} markDirty={props.markMoveDirty}
        describe={describe} cancel={() => { setMove(undefined); setReview(undefined); }}
        review={items => setReview({ title: "核对两天的安排", action: "publish", entries: items.map(e => copy(e)), moving: true, scope })}/>
      {confirm}
    </div>}
    {moving && !props.awaiting ? null : cal.paused ? <>
      <div>暂停期间保留原进度和实际记录。不会安排补课。恢复前请先让手机联网，补传所有练习和不适。</div>
      {cal.resumeIssues.length ? <div class="banner warn" role="status">
        <strong>恢复前还有事项要核对</strong>
        {cal.resumeIssues.map(issue => <div key={issue}>{issue}</div>)}
        <div class="row">
          <button class="btn small" onClick={props.showDayOverview}>核对当天记录</button>
          <button class="btn small" onClick={() => props.go("assess")}>办理复盘或评估</button>
          <button class="btn small" onClick={() => props.go("profiles")}>核对档案与告知</button>
        </div>
      </div> : <div class="banner ok">当前核对没有发现阻碍，确认恢复时会再次检查。</div>}
      <div class="row">
        <button class="btn" disabled={disabled} onClick={props.refresh}>重新核对恢复条件</button>
        <button class="btn primary" disabled={disabled || !!cal.resumeIssues.length} onClick={() => propose("核对恢复计划", "resume")}>恢复计划</button>
      </div>
      {confirm}
    </> : canOnlyWithdraw ? <>
      {week.filter(d => cal.withdrawableDates?.includes(d) || savedDraft(cal, d).length || edits[d]).map(d =>
        <div class="row" key={d}>
          <strong>{d}</strong>
          {published[d] && <span>原发布 · {published[d].map(row => timing(row) + describe(row)).join("、")}</span>}
          {!!savedDraft(cal, d).length && <span>已存草稿 · {drafts[d].map(row => timing(row) + describe(row)).join("、")} · 未发布</span>}
          {edits[d] && <span>本页还有未保存的修改，离开后会丢失。</span>}
          {cal.withdrawableDates?.includes(d) && <button class="btn" disabled={disabled || locked(d)} onClick={() => propose("撤回原安排", "publish", [empty(d)])}>
            撤回 {shortDate(d)} 的安排
          </button>}
          {cal.withdrawableDates?.includes(d) && locked(d) && <small>当天已有记录，已锁定，无法撤回。请用原手机联网同步后核对。</small>}
        </div>)}
      {confirm}
    </> : <>
      {!cal.nextStart && <small>从今天排到周日。周六 18:00 起到周日结束，可同时预排下周。</small>}
      {!weekKnown ? <div class="banner warn">
        暂时无法核对处方周。请先核对档案所选成品，或请部署者检查配套训练单和排课规则。
        <div><button class="btn small" onClick={() => props.go("profiles")}>核对档案与成品</button></div>
      </div> : week.some(d => !within(d)) && <div class="banner info">
        {outsideWeek.length > 0 && <strong>{outsideWeek.map(shortDate).join("、")} 新安排仅可保存意向</strong>}
        {withdrawable.length > 0 && <span>{withdrawable.map(shortDate).join("、")} 仍有旧安排。可点日期，选“当天留空”后按日发布以撤回。</span>}
        {awaitingStart && cal.weekStart && week.some(beforeStart) && <span>这个训练周从 {cal.weekStart} 开始。
          {dates.includes(cal.weekStart) ? `可在「${firstTab}」选 ${shortDate(cal.weekStart)} 提前安排。到当天再回手机刷新。` : "请在预排开放后再来安排。"}
        </span>}
        {week.some(d => !!cal.weekEnd && d > cal.weekEnd) && <>
        <span>第 {data.currentSegment?.week} 训练周为 {cal.weekStart} 至 {cal.weekEnd}。{props.returnToWeek
          ? "下一周也已结束。核对上次记录后，可查看从今天恢复的安排。"
          : "请按提醒核对这一周的记录。复盘后还需回来发布。"}</span>
        {props.returnToWeek ? <div><button class="btn small" onClick={props.returnToWeek}>核对恢复条件</button></div> :
        <div><button class="btn small" disabled={disabled} onClick={() => props.openTask({
          target: "review", start: cal.weekStart, code: "WEEK_REVIEW", role: "有管理权限的人", level: "notice", affects: [],
          message: "核对训练周的记录",
        })}>查看复盘条件</button></div>}
        </>}
      </div>}
      <div class="week-layout" onInput={() => setReview(undefined)}>
        <div class="week-sidebar stack">
          <WeekComposer key={week[0]} openTime={entry => changeDate(entry.date, "day", entry)} data={schedule} suggestion={suggestion} disabled={disabled} apply={(items, activity, omitted) => {
              setLastActivity(activity ? { key: weekKey, setting: activity } : undefined);
              rememberLessons(omitted ?? []);
              applySuggestion(items);
            }} holds={holds}/>
          {cal.pilot && <DailyActivities key={JSON.stringify([data.profileId, data.version, week[0]])} cal={bulkCalendar} days={week}
            choices={activityChoices} following={next ? undefined : weeks[1]}
            disabled={disabled} holds={holds} setHolds={onHold} apply={applySuggestion}/>}
          {cal.pilot && !next && cal.nextStart && <NextWeekActivities key={data.version} data={bulkSchedule} days={week}
            choices={activityChoices} disabled={disabled} holds={holds}
            apply={items => {
              changeDate(cal.nextStart!, "week");
              applySuggestion(items);
            }}/>}
          {holds.filter(h => week.includes(h.date)).map(h => <div class="row-between week-hold" key={h.date + h.start}>
            <small>{shortDate(h.date)} · {h.start}–{h.end} 保留</small>
            <button class="btn small" disabled={disabled} onClick={() => onHold(holds.filter(block => block !== h))}>取消占位</button>
          </div>)}
        </div>
        <div id="week-preview" ref={overview} class="week-overview stack" tabIndex={-1} role="group" aria-label={weekLabel + "预览"}>
          <div class="row-between">
            <h3 class="h3">{weekLabel}预览</h3>
            <div class="row week-totals" aria-live="polite">
              {cal.pilot && <strong>{counts.days} 天有安排{unfilled.length === 1 && "，" + weekday(unfilled[0]) + "还没安排"}</strong>}
              <span class="formal">{counts.electives ? "主课" : "正式课"} {counts.formal} 节</span>
              {counts.electives && <span class="recovery">恢复选修 {counts.electives} 节</span>}
              <span class="recovery">独立恢复 {counts.activities} 项</span>
              <span>{cal.pilot && "主动"}留空 {counts.blank} 天</span>
              <span>未安排 {unfilled.length} 天</span>
              {!!unresolved.length && <span>仅有记录或暂不能安排 {unresolved.length} 天</span>}
            </div>
          </div>
          {cal.pilot && picking && <WeekActivityPicker key={JSON.stringify(picking)} day={picking.day} data={bulkSchedule}
            days={week} choices={activityChoices} holds={holds} disabled={disabled} blocked={props.blocked}
            prior={picking.id && picking.id !== previousActivity?.id ? { id: picking.id, slot: { start: "", end: "" } } : previousActivity}
            apply={(items, setting) => {
              setLastActivity({ key: weekKey, setting });
              applyEdits(group(items));
              returnToDay(items[0].date);
            }} cancel={() => returnToDay(picking.day ?? selected)}
            leave={d => { applyEdits({ [d]: [empty(d)] }); returnToDay(d); }}/> }
          {cal.pilot && !picking && !!free.length && <div class="row">
            {free.length === 1 && <button class="btn small" disabled={disabled} onClick={() => openPicker(free[0])}>{weekday(free[0])}选活动</button>}
            {free.length > 1 && <button class="btn small" disabled={disabled} onClick={() => openPicker()}>给未安排的日期选活动</button>}
            <small>可以暂不安排。想休息可点日期选“当天留空”。</small>
          </div>}
          {cal.pilot && !counts.formal && !counts.electives && suggestion.formal.some(e => suggestion.alongside.has(e.date)) &&
            <div class="banner info">
              <span>预览里只有活动。想加正式课，请在整周设置勾选“建议日已有日常活动时，也可加正式课”，再按建议安排。</span>
              <button type="button" class="btn small" onClick={showSettings}>回到整周设置</button>
            </div>}
          {weekKnown && forWeek.length > 0 && !conflict && <small>{notReleased.length ? "含未放行日期，请先保存草稿。" :
            regular.length ? "请先核对恢复后的半量课，常规安排可存为草稿。" :
            "点日期可调整。核对后可直接发布，无需先保存草稿。"}</small>}
          {cal.pilot && <small>{cal.policy?.reduced && "本周减量，上肢推拉合练算一节主课。"}独立活动另计，不补主课次数。可同时安排午间和晚间散步。</small>}
          <div class="week-grid">
            {week.map(d => {
              const items = entries(d);
              const state = props.awaiting?.entries.some(e=>e.date===d) ? "待核对" :
                conflictDates.includes(d) ? "需核对" : locked(d) ? "已锁定" : edits[d] ? "未保存" : pendingDate(d) ? "待重核" : !kept(d) && savedDraft(cal, d).length ? "已存草稿" :
                drafts[d] ? "待重核" :
                published[d] ? "已发布" : cal.clearedDates?.includes(d) ? "已发留空" :
                !weekKnown ? "待核对" : !within(d) ? "仅草稿" : "未安排";
              const offer = !locked(d) && friday?.item.date === d && !friday.selected && !friday.reason;
              const suggested = suggestions.find(e => e.date === d);
              const issue = cal.pilot ? issueOn(d) : timeIssues(items, cal, holds)[0];
              const was = publishedDay(cal, d);
              const changed = !!was.length && !sameEntries(was, items);
              const basis = editBasis.get(edits[d]);
              const skipped = suggestion.skipped.get(d);
              return <button key={d} class="week-cell" aria-pressed={selected === d} aria-current={d === today ? "date" : undefined}
                aria-label={`${d} ${weekday(d)} ${summary(d, true)} ${offer ? "可选全身拉伸 " : ""}${state === "未安排" ? "" : state} ${suggested ? "建议 " + describe(suggested) : skipped ?? ""} ${locked(d) ? "查看" : "调整"}`}
                onClick={() => changeDate(d)}>
                <span class="week-date"><strong>{weekday(d)}</strong> {shortDate(d)}{d === today && <b>今天</b>}</span>
                <span class="week-content">{items.map((entry, index) => {
                  const lesson = entry.kind === "formal" ? plannedLesson(data, entry) : undefined;
                  const kept = cal.pilot && protectedActivity(cal, entry);
                  return <span key={index} class={entry.kind}>
                    {entry.kind === "empty" ? locked(d) ? "已有记录" : suggested ? "建议正式课 " + describe(suggested) : unplanned(d) ? "可选课程或活动" : "留空" :
                      lesson?.label ? <strong>{lesson.title}</strong> : lesson ? "正式课 " + lesson.text : describe(entry)}
                    {entry.kind !== "empty" && <span class="num">{timing(entry)}</span>}
                    {lesson?.label && <small>主课 · {lesson.subtitle}{lesson.before && " · " + lesson.before}</small>}
                    {cal.pilot && entry.kind === "formal" && entry.day && within(d) && !entry.half && !Object.keys(entry.picks ?? {}).length &&
                      data.dayPreview[entry.day]?.budgetMinutes && <small>至少预留 {data.dayPreview[entry.day].budgetMinutes} 分钟，手动项另计</small>}
                    {entry.relaxId === "stretch" && !formalOf(items) && stretchPreview(schedule, d, props.blocked, "rest") &&
                      <small>主动恢复 · 动作计时约 12 分钟，换姿和休息另计</small>}
                    {kept && <small>{protectedLabel(kept)}</small>}
                  </span>;
                })}
                  {offer && <small>可选 · 全身拉伸　20:00–20:20</small>}
                  {basis && publicationKey(basis, d) !== publicationKey(cal, d) &&
                    <small class="week-issue">编辑后原安排有变化，提交前请核对。</small>}
                  {locked(d) && !!edits[d] && <small>本页修改未保存，按原发布核对。</small>}
                  {conflictDates.includes(d) && <small class="week-issue">原时段已有记录，旧选择未采用。请点这一天核对。</small>}
                  {cal.pilot && changed && <small>手机当前发布 · {was.map(e => timing(e) + describe(e)).join("、")}。同步情况请在手机核对。</small>}
                  {!edits[d] && kept(d) && <small>本次保留原发布，另有草稿未采用。</small>}
                  {cal.pilot && unresolved.includes(d) ? <small>{unavailable(d)}</small> : skipped && <small>{skipped}</small>}
                  {issue && <small class="week-issue">待核对 · {issue}</small>}
                </span>
                <span class="week-state"><small>{state}</small><b>{locked(d) ? "查看" : "调整"}</b></span>
              </button>;
            })}
          </div>
        </div>
      </div>
      {dayIssues.length > 0 && <div class="row">
        <small class="week-issue">预览中有时段或项目待核对。</small>
        {dayIssues.map(d => <button key={d} class="btn small" onClick={() => openIssue(d)}>核对 {shortDate(d)} 的安排</button>)}
      </div>}
      {weekKnown && cal.allowInitialHalfToday && forWeek.some(e => e.date === today && e.kind === "formal" && !e.half) &&
        <div class="banner info">今天的时段可先存为草稿。病后首次训练须由本人核对半量安排。
          <button type="button" class="btn small" disabled={disabled} onClick={() => changeDate(today, "half")}>核对今天的半量安排</button>
        </div>}
      {cal.pilot && ready && !conflict && !forWeek.some(r => timeIssues(on(forWeek, r.date), cal, holds).length) &&
        <ModelSchedule data={schedule} entries={forWeek.filter(e => !electiveDates.has(e.date))} disabled={disabled || props.blocked || !!proposal} apply={items => {
          if (!items.some(e => e.elective || electiveDates.has(e.date))) applySuggestion(items);
        }} holds={holds}/>}
      {weekKnown && conflict && <div class="banner warn" role="alert">{conflict}。请点日期调整，或先保存草稿。</div>}
      {weekKnown && !!notReleased.length && <div class="week-issue">{notReleased.map(shortDate).join("、")} 尚未放行。
        {released ? "请先保存草稿，或改为按日发布已放行的课。" :
          "这些安排只能存为草稿。请先核对训练周和发布条件。"}
      </div>}
      {props.returnToWeek && <div class="row">
        <span>本页日期还不能发布新课。可以先保存修改，恢复后再核对。</span>
        <button class="btn" onClick={props.returnToWeek}>回到恢复训练</button>
      </div>}
      {!!regular.length && <div class="row">
        <span>{regular.map(shortDate).join("、")} 的常规主课暂不能发布。{firstHalf ? "请先核对首节半量安排。" : "请按日期核对半量与时段。"}</span>
        {regular.map(d => <button class="btn small" key={d} disabled={disabled} onClick={() => changeDate(d,"half")}>核对 {shortDate(d)} 用量</button>)}
      </div>}
      {cal.pilot && (resumed || !!notReleased.length) && !!permittedDays.length && !props.blocked &&
        <DateSubset key={JSON.stringify([weekKey,permittedDays])} entries={permittedDays} disabled={disabled || !!picking}
          review={items => propose("核对所选日期", "publish", items)}/>}
      <div class="row-between week-actions">
        <div class="row">
          <button class="btn primary" disabled={disabled || !!picking || !ready || !!conflict}
            onClick={() => propose(`发布${weekLabel}调整`, "publish", forWeek)}>发布{weekLabel}安排</button>
          <button class={"btn" + (weekKnown && notReleased.length ? " primary" : "")} disabled={disabled || !!picking || !weekKnown || !editable.some(d => edits[d])}
            onClick={() => propose(`保存${weekLabel}修改`, "save", editable.filter(d => edits[d]).flatMap(entries))}>保存{weekLabel}草稿</button>
          <button class="btn small" disabled={disabled || undo?.scope !== scope} onClick={() => {
            if (undo?.scope === scope) {
              props.setKeep(undo.keep);
              props.setEdits(undo.edits);
              setRemove(undefined);
            }
            setUndo(undefined);
            setReview(undefined);
          }}>撤销上次调整</button>
        </div>
        <small>{!weekKnown ? "当前无法保存或发布，离开会丢失未保存的修改。" :
          Object.keys(edits).length ? "尚有 " + Object.keys(edits).length + " 天未保存，切档或离开前请先保存。" : "保存草稿不会发到手机。"}</small>
      </div>
      {weeks.filter(w => w !== week).map(w => <div class="row week-other" key={w[0]}>
        <strong>{next ? "本周" : "下周预排"}</strong>
        {w.map(d => <button key={d} class="btn small week-cell" aria-label={`${d} ${weekday(d)} ${summary(d)} 调整`}
          onClick={() => changeDate(d)}>{weekday(d)} {shortDate(d)}{edits[d] ? " · 未保存" : ""}</button>)}
      </div>)}
      <details class="week-more">
        <summary>更多操作 · 批量添加或留空</summary>
        {week.some(pendingDate) && <small>批量操作会跳过待重核日期。要安排这些日期，请先点上方对应的「核对」按钮。</small>}
        <div class="row">
          <button class="btn small" disabled={disabled || !suggestions.length}
            onClick={() => propose("按模板补充正式课", "local", suggestions, "formal")}>按模板填入正式课</button>
          <button class="btn small" disabled={disabled || !bulkDays.length}
            onClick={() => propose(`${weekLabel}可编辑日期留空`, "local", bulkDays.flatMap(d => preserveActivities(cal, d, [empty(d)])))}>{weekLabel}留空</button>
        </div>
      {allOptions.length > 0 && <div class="row week-fill">
        <select aria-label="批量选择恢复项目" value={fillId} disabled={disabled} onChange={e => { setFillId(e.currentTarget.value); setReview(undefined); }}>
          <option value="">选择恢复项目</option>
          {[...new Map(allOptions.map(r => [r.id, r])).values()].map(r => <option value={r.id} key={r.id}>{r.label}</option>)}
        </select>
        <label class="check"><input type="checkbox" checked={onlyEmpty} disabled={disabled}
          onChange={e => { setOnlyEmpty(e.currentTarget.checked); setReview(undefined); }}/>仅填未安排的日期</label>
        {cal.pilot && onlyEmpty ? <button class="btn small" disabled={disabled || !free.length}
          onClick={() => openPicker(undefined, fillId)}>选择要补的日期（{free.length} 天）</button> :
        <button class="btn small" disabled={disabled || !fillDays.length}
          onClick={() => propose("核对新增的恢复项目", "local", fillDays.flatMap(d => normalize(d, [...entries(d), buildRecovery(fillId, d)])), fillId)}>
          补到适用日期{fillId && `（${fillDays.length} 天）`}
        </button>}
      </div>}
      </details>
      <details class="week-more" ref={details}>
        <summary>{shortDate(selected)} {weekday(selected)} · 调整当天、按日发布与跟练预览</summary>
      <div class="week-columns">
        <section class="week-editor stack" aria-label="当天安排">
          {back && (back.draft ?? back.published ?? back.suggestion ?? back.manual) === selected && <div class="banner info">
            <strong>{data.code} · {shortDate(selected)} {weekday(selected)} · {edits[selected] ? "修改未保存" : back.draft ? "已存草稿" : back.published ? "已发布，回手机「今天」刷新" : "尚未安排"}</strong>
            <span>第 {back.week} 周 · {cal.weekStart} 至 {cal.weekEnd}。请核对当天所有时段，下方可只发布这一天。</span>
          </div>}
          <div class="row-between">
            <h3 class="h3">{selected} · {weekday(selected)}</h3>
            <span class="tag">{locked(selected) ? "已锁定，不能撤回" :
              !weekKnown ? "训练周待核对" : within(selected) ? "按当前处方周核对" :
              beforeStart(selected) ? (withdrawable.includes(selected) ? "训练周开始前，可撤回旧安排" : "训练周开始前，仅存草稿") :
              withdrawable.includes(selected) ? "待放行，可留空撤回旧安排" : "待放行，仅存草稿"}</span>
          </div>
          {props.awaiting && <div class="banner warn" role="group" aria-label="核对原请求">
            {pendingRows ? <>
              <strong>{selected} · {props.awaiting.action === "save" ? "草稿" : props.awaiting.withdrawing ? "撤回" : "发布"}结果待核对</strong>
              <span>原请求 · {pendingRows}</span>
            </> : <strong>还有其他日期待核对 · {byDate(props.awaiting.entries).join("、")}</strong>}
            <span>这里只读查看。不会重复提交。要结束核对，请到排课中心上方操作。</span>
            <button class="btn small" disabled={!props.checkAgain} onClick={props.checkAgain}>只核对原请求</button>
          </div>}
          {affected.includes(selected) && <section class="banner warn stack" aria-label="原安排与本次选择">
            <strong>{selected} · 请按当前训练周核对</strong>
            {cal.staleDates?.includes(selected) && <span>原发布已失效 · {original.map(row =>
              timing(row) + (row.product === data.currentSegment?.product ? describe(row) : "旧成品 · 请重选")).join("、") || "旧版服务未提供完整时段"}</span>}
            {!!saved.length && <span>另存草稿 · {allDrafts[selected].map(row => timing(row) + describe(row)).join("、")}</span>}
            {!locked(selected) && <>
              <span>本次选择 · {needsChoice ? "请先选择或在下方修改" : summary(selected, true)}</span>
              {needsChoice && <div class="row">
                <button type="button" class="btn small" disabled={readOnly}
                  onClick={() => change(allDrafts[selected])}>使用已存草稿</button>
                {!!original.length && original.every(row => row.product === data.currentSegment?.product) &&
                  <button type="button" class="btn small" disabled={readOnly}
                    onClick={() => change(original)}>按原安排重新核对</button>}
              </div>}
              <small>{!weekKnown ? weekUnverified : onlyDraft
                ? <>这一天尚未放行。调整后可点「保存{weekLabel}草稿」，放行后再核对发布。</>
                : <>在下方调整或合并时段，点「按日发布」再核对。确认后会替换这一天的安排{saved.length ? "，同日草稿不再另存" : ""}。</>}</small>
            </>}
          </section>}
          {conflictDates.includes(selected) && <div class="banner warn stack" role="group" aria-label="已处理项目与旧选择冲突">
            <strong>原时段已有记录，旧选择未采用</strong>
            <span>需保留 · {protectedOn(cal, selected).map(e => timing(e) + describe(e)).join("、")}</span>
            <span>{edits[selected] ? "本页未保存" : "已存草稿"} · {(edits[selected] ?? drafts[selected]).map(e => timing(e) + describe(e)).join("、")}</span>
            <small>这份选择移除或改动了已处理的时段。该日不参加整周操作。{saved.length > 0 && "服务器上的草稿仍在。"}</small>
            {!cal.locked.includes(selected) && <button class="btn small" disabled={disabled} onClick={() => {
              if (!edits[selected] || window.confirm("放弃这一天未保存的修改，回到原发布再改剩余项？其他日期和已保存草稿不变。"))
                preservePublished(selected);
            }}>保留原发布，重新核对剩余项</button>}
          </div>}
          {cal.locked.includes(selected) && <div class="banner info">
            <strong>{completed.length ? completed.join("、") + "已记录" : cal.pilot ? "当天安排已锁定" : "当天已有开练或完成记录"}</strong>
            <span>{cal.pilot ? lockedReason(schedule, selected) :
              "这一天已锁定。改排会替换整天的安排，其余已发布项目仍须在手机上逐项核对。"}</span>
          </div>}
          {cal.pilot && cal.locked.includes(selected) && edits[selected] && <div class="banner warn">
            <span>这一天已锁定，以下修改没有保存 · {edits[selected].map(e => timing(e) + describe(e)).join("、")}</span>
            <button class="btn small" disabled={disabled} onClick={() => {
              const remaining = { ...edits };
              delete remaining[selected];
              edit(remaining);
            }}>放弃本页这一天的修改</button>
          </div>}
          {!readOnly && !reserved && formalReadOnly && <div class="banner info">今天有记录或限制，不能新增或更换主课。请在原手机“今天”核对。</div>}
          {!locked(selected) && !!protectedToday.length && <div class="banner info">
            {protectedToday.map(item => <div key={item.id}>{describe(item)} · {protectedLabel(item)}</div>)}
            以上活动和原时段将保留，只能调整未开始的项目。原手机同步后未满 10 分钟、身份和版本仍有效时可办理。
          </div>}
          {published[selected] && <div class="muted">已发布 · {on(cal.published, selected).map(x =>
            timing(x) + describe(x) + (x.completed ? "（已完成）" : "")).join("、")}</div>}
          {cal.pilot && !locked(selected) && !pendingDate(selected) && <div class="activity-day">
            <strong>{edits[selected] ? "本次预览 · 未保存" : drafts[selected] ? "已存草稿 · 尚未发布" :
              kept(selected) ? "本次保留原发布" : formal ? "主课日" : rows[0].kind === "empty" && !unplanned(selected) ? "已选留空" : "这天没有主课"}</strong>
            {activityChoices(selected).length > 0 && <span>{summary(selected,true)}</span>}
            <small>{formal ? "主课含练后整理。可按需要另排餐后活动。" :
              "可只安排活动，也可以留空。不加活动不会替你撤下原发布。"}</small>
          </div>}
          {canMove(selected) && !readOnly && <div class="row">
            <button type="button" class="btn" onClick={() => openMove(selected)}>改日期</button>
            <small>只移动已发布的主课，其他项目各留原日。</small>
          </div>}
          {cal.pilot && !readOnly && <div class="row">
            {remove?.date === selected && remove.scope === scope ? <>
              <strong>这节主课已发布。选留空后，确认发布才会撤回原课。</strong>
              <button class="btn" onClick={() => preservePublished(selected)}>保留原课，只改其他天</button>
              <button class="btn" onClick={() => change([empty(selected)])}>改为留空</button>
            </> : <>
              {keepOriginal && !!allDrafts[selected] && !edits[selected] && (kept(selected) ?
                <button class="btn small" onClick={() => {
                  const next = { ...props.keep };
                  delete next[selected];
                  edit(edits, next);
                }}>重新查看草稿</button> :
                <button class="btn small" onClick={() => preservePublished(selected)}>
                  {rows[0].kind === "empty" ? "本次撤销草稿留空，保留原发布" : "保留原发布，本次不处理草稿"}</button>)}
              {!edits[selected] && kept(selected) && <small>已存草稿仍在，本次不发布这一天。</small>}
              {formal && <button class="btn small" disabled={formalReadOnly} onClick={() => selectFormal("")}>取消这节主课</button>}
              {!formal && previous?.day && !formalReadOnly && <button class="btn small" onClick={() => selectFormal(previous.day!)}>恢复建议主课</button>}
              {(gap(selected) || canAdd(selected)) && <button class="btn small" onClick={() => openPicker(selected)}>{gap(selected) ? "选活动" : "再选活动"}</button>}
              {edits[selected]?.[0].kind === "empty" && <button class="btn small" onClick={() => {
                const next = { ...edits };
                if (undo?.scope === scope && undo.edits[selected] && undo.edits[selected][0].kind !== "empty") next[selected] = undo.edits[selected];
                else delete next[selected];
                edit(next);
              }}>撤销本次留空</button>}
            </>}
          </div>}
          {chosenElective && rows.length === 1 && !readOnly && !protectedActivity(cal, chosenElective) &&
            (published[selected]?.some(isElective) || drafts[selected]?.some(isElective)) &&
            <small>当天只有这一项。移除后保存或发布，周五将留空。只想看看其他安排，可先保留选修。</small>}
          {selectedFriday ? <FridayRecovery key={scope + selected} option={selectedFriday} data={schedule} disabled={readOnly} change={add => {
            setPreviewId(add ? "stretch" : undefined);
            change(add ? [...activityChoices(selected), selectedFriday.item] : rows.filter(e => !isElective(e)));
          }}/> : chosenElective && !readOnly && !protectedActivity(cal, chosenElective) ?
            <div class="banner warn">这节恢复选修待核对，移除只改本次预览。
              {published[selected]?.some(isElective) ? "要撤下已发布的选修，移除后请按日发布。" :
                saved.some(isElective) ? "只想更新草稿，移除后点「只保存当天草稿」。" : ""}
              <button class="btn small" onClick={() => change(rows.filter(e => !isElective(e)))}>移除这节选修</button>
            </div> : null}
          {reserved && !readOnly && <small>{chosenElective ? "选修时段固定，当天不再排主课、独立拉伸或慢骑。" :
            "要换成主课、独立拉伸或慢骑，请先按日发布撤下选修。只有草稿时只需保存修改。"}</small>}
          <label class="field">{reserved ? "主课" : "正式课"}
            <select value={formal ? formal.day ?? "unknown" : ""} disabled={formalReadOnly} onChange={e => selectFormal(e.currentTarget.value)}>
              <option value="">{reserved ? "不排主课" : "不排正式课"}</option>
              {formal && (!formal.day || !data.days.includes(formal.day)) &&
                <option value={formal.day ?? "unknown"} disabled>待核对的课程 · 待重选</option>}
              {data.days.map(d => <option key={d} value={d}>{describe({ date: selected, kind: "formal", day: d })}</option>)}
            </select>
          </label>
          {adjacent && <small class="week-issue" role="status">{adjacent}。</small>}
          {formal?.day && <>
            {Object.entries(data.pickGroupsByDay[formal.day] ?? {}).map(([name, items]) =>
              <label key={name} class="field">轮换动作（{name}）
                <select disabled={formalReadOnly} value={formal.picks?.[name] ?? ""} onChange={e => {
                  const picks = { ...formal.picks, [name]: e.currentTarget.value };
                  if (!picks[name]) delete picks[name];
                  change([{ ...formal, picks }, ...recoveries]);
                }}>
                  <option value="">按规则自动轮换</option>
                  {items.map(item => <option key={item} value={item}>{item}</option>)}
                </select>
              </label>)}
            <label class="check">
              <input type="checkbox" ref={halfOption} data-date={selected} checked={!!formal.half} disabled={formalReadOnly} id={cal.managed ? "option-half" : undefined}
                onChange={e => change([{ ...formal, half: e.currentTarget.checked }, ...recoveries])}/>
              半量安排 · 按中断或病后恢复要求核对
            </label>
          </>}
          <div class="stack" role="group" aria-label="独立恢复">
            <strong>{cal.pilot ? "独立活动" : "独立恢复"}</strong>
            {!permitted.length && <span class="muted">成品未提供当天可排的独立恢复项目。</span>}
            {permitted.map(o => {
              const chosen = recoveries.find(r => r.relaxId === o.id);
              const alt = activityReplacement(cal,rows,o.id);
              const fixed = protectedToday.some(e => e.relaxId === o.id);
              const canPick = cal.pilot && !readOnly && !unavailable(selected) && (gap(selected) || canAdd(selected));
              return <div key={o.id} class={cal.pilot ? "activity-choice" : undefined}>
                <label class="check">
                  <input type="checkbox" disabled={readOnly || fixed || conflicts(o.id, rows) && !chosen}
                    checked={!!chosen}
                    onChange={e => {
                      setPreviewId(e.currentTarget.checked ? o.id : undefined);
                      change(e.currentTarget.checked ? [...rows, buildRecovery(o.id, selected)] : rows.filter(r => r.relaxId !== o.id));
                    }}/>
                  {o.label}{conflicts(o.id, rows) && "（与已选项目二选一）"}
                </label>
                {cal.pilot && <>
                  <small>{chosen?.start && chosen.end ? chosen.start + "–" + chosen.end :
                    o.seconds ? "至少 " + duration(o.seconds) : "自行预留时段"}</small>
                  {chosen && !fixed && !readOnly ? <button type="button" class="btn small"
                    aria-label={o.label + "改时"} onClick={() => changeDate(selected,"time",chosen)}>改时</button> :
                    !chosen && canPick && (!alt || !protectedActivity(cal,alt)) ?
                      <button type="button" class="btn small" aria-label={(alt ? "换选" : "添加") + o.label}
                        onClick={() => openPicker(selected,o.id)}>{alt ? "换选" : "添加"}</button> : null}
                  {o.id === "stretch" && stretch && <StretchDetails key={scope + selected + (stretchId || "")} sequence={stretch} illustrated={!!stretchId}/>}
                </>}
              </div>;
            })}
            {cal.pilot && !!recoveries.length && <small>同一项只排一次。如需再提醒一次，原手机「今天 → 添加个人活动或习惯 → 再加时段」可设本机提醒。提醒不算记录。</small>}
          </div>
          {error && <div class="banner warn">
            <strong>原意向有不适用的项目，请调整后再保存。</strong>
            {recoveries.filter(r => invalid(r, rows)).map((r, i) => <button class="btn small" key={i} disabled={readOnly}
              onClick={() => change(rows.filter(entry => entry !== r))}>移除{describe(r)}</button>)}
          </div>}
          {rows[0].kind !== "empty" && <section class="week-timeline" aria-label="当天时间线">
            <strong>当天时间线</strong>
            <div class="muted">按档案当地时间预留，时段不可重叠。到点不自动播放。</div>
            {rows.map(row => {
              const name = describe(row);
              const accessibleName = row.kind === "formal" ? plannedLesson(data, row).title : name;
              const fixed = protectedActivity(cal, row);
              const activity = permitted.find(o => o.id === row.relaxId);
              return <div key={row.day || row.relaxId} class={"week-slot " + row.kind}>
                <button type="button" class="week-link" aria-pressed={row === preview} onClick={() => setPreviewId(row.day ?? row.relaxId)}>{name}</button>
                {row.kind === "formal" ? <><div class="muted">含热身、正式训练和练后整理，请为手动环节另留时间。
                  {plannedLesson(data, row).before && <strong>自动填入的结束时间不含另做的有氧，请相应延长时段。</strong>}</div>
                  <MorningNotice cal={cal}/></>
                  : fixed ? <div class="muted">{protectedLabel(fixed)} · 保留原时段</div> :
                    activity?.seconds ? <div class="muted">{duration(activity.seconds)}</div> : null}
                <div class="row">
                  {(["start", "end"] as const).map(field => <label class="field" key={field}>
                    {field === "start" ? "开始" : "结束"}
                    <input type="time" required value={row[field] ?? ""} disabled={readOnly || !!fixed || isElective(row) || row.kind === "formal" && formalReadOnly}
                      data-date={row.date} data-activity={row.relaxId}
                      aria-label={accessibleName + (field === "start" ? "开始时间" : "结束时间")}
                      onChange={e => {
                        setPreviewId(row.day ?? row.relaxId);
                        change(rows.map(x => row === x ? { ...x, [field]: e.currentTarget.value } : x));
                      }}/>
                  </label>)}
                </div>
                {(props.firstLesson || back) && row.kind === "formal" && row.day && within(selected) && !row.half && !Object.keys(row.picks ?? {}).length &&
                  <FinishTime start={row.start} end={row.end} minutes={data.dayPreview[row.day]?.budgetMinutes} disabled={formalReadOnly}
                    fill={end => change(rows.map(x => row === x ? { ...x, end } : x))}/>}
              </div>;
            })}
            {timeIssues(rows, cal, holds).map(issue => <span class="week-issue" key={issue}>{issue}</span>)}
          </section>}
          {fromSettings && <button type="button" class="btn" onClick={showSettings}>返回整周设置，继续排课</button>}
          <div class="row">
            <button class="btn small" disabled={readOnly || !!protectedToday.length} onClick={() => change([empty(selected)])}>当天留空</button>
            {edits[selected] && !locked(selected) && <button class="btn small" disabled={readOnly} onClick={() => {
              const remaining = { ...edits };
              delete remaining[selected];
              edit(remaining);
            }}>放弃当天修改</button>}
          </div>
          {!cal.pilot && rows[0].kind !== "empty" && !readOnly && <div class="row week-fill">
            <select aria-label="改排到" value={target ?? ""} onChange={e => { setMoveTo(e.currentTarget.value); setReview(undefined); }}>
              <option value="">改排整天到…</option>
              {moveTargets.map(d =>
                <option value={d} key={d}>{shortDate(d)} {weekday(d)} · {summary(d)}</option>)}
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
          <PhonePreview data={schedule} grantId={props.grantId} disabled={disabled || locked(selected)} electiveNotice={electiveNotice}
            stretchLink={stretch ? (stretchId ? "查看动作和示意图" : "查看全身拉伸说明") : undefined}
            blocked={props.blocked} key={JSON.stringify([scope, !!formal, preview])} trainingDay={!!formal}
            entry={preview} inWeek={within(selected)} unplanned={unplanned(selected)}/>
        </div>
      </div>
        <div class="row">
          {!fromSettings && <button class="btn" onClick={showOverview}>返回整周预览</button>}
          {(back || cal.pilot) && edits[selected] && <button class="btn" disabled={!weekKnown || readOnly || error}
            onClick={() => propose("保存当天修改", "save", rows)}>只保存当天草稿</button>}
          {onlyDraft && props.returnToWeek && <button class="btn" onClick={props.returnToWeek}>核对原周和恢复日期</button>}
          {regular.includes(selected) && <button class="btn" disabled={readOnly} onClick={() => changeDate(selected,"half")}>先核对半量安排</button>}
          <button class={back ? "btn primary" : "btn"} disabled={!weekKnown || readOnly || error || !!needsChoice || onlyDraft || regular.includes(selected) || (!edits[selected] && !drafts[selected])}
            onClick={() => propose("发布当天安排", "publish", rows)}>按日发布</button>
        </div>
      </details>
      {confirm}
    </>}
  </section>;
}
