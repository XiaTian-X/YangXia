import { addDays, recordedTitle } from "@yangxia/course-core";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { Task } from "../components/ScheduleStatus.tsx";
import { Pills } from "../components/Pills.tsx";
import { ApiError, apiRequest, formatApiError } from "../lib/api.ts";
import { newDocumentDraft, savedDocument } from "../lib/document-draft.ts";
import { emergencyFor } from "../lib/emergency.ts";
import type { ProfileSummary, ReviewFormResponse, ScheduleCheckItem, ScheduleResponse } from "../types.ts";
import { OriginalSummary, ReturnReview } from "./ReturnReview.tsx";
import { editedReview, needsReviewCorrection, originalReview, resumeReview, reviewFields, type ReviewEdits } from "./review-draft.ts";
import { reviewMatch, type ReviewSubmission } from "./review-handoff.ts";
import {
  checkOption, matchesReturnReceipt, matchesReturnSchedule, matchesReturnWeek,
  needsGap, operationId, originalSubmission, type Choice, type Option, type Preview, type Receipt,
  type Request,
} from "./return-training.ts";
import { focusWeekTarget, plannedLesson, savedDraft, type Schedule } from "./week-planning.ts";
import { allCalendarDays } from "./week-planning-view.ts";
import "./return-training.css";

type Work = { before: Schedule; data: ReviewFormResponse; edits: ReviewEdits };
type Pending = { work: Work; review: ReviewSubmission } | { work: Work; option: Option };
export type ReturnState = "checking" | "unsaved" | undefined;
type Props = {
  profile: ProfileSummary;
  schedule: ScheduleResponse | null;
  disabled: boolean;
  mark: (value: ReturnState) => void;
  refresh: () => Promise<ScheduleResponse | undefined>;
  changed: () => void;
  open: (item: ScheduleCheckItem) => void;
  reach: (id: string) => void;
};

export function ReturnPath({ step }: { step: number }) {
  return <ol class="return-path" aria-label="恢复进度">
    {["核对原周", "恢复进度", "重新排课", "手机取课"].map((name, i) =>
      <li key={name} aria-current={step === i ? "step" : undefined}><b>{step > i ? "✓" : i + 1}</b>{name}</li>)}
  </ol>;
}

function Intro({ schedule, begin, disabled }: {schedule: Schedule; begin: () => void; disabled: boolean}) {
  const { calendar: cal } = schedule;
  const first = allCalendarDays(schedule.date, cal)[0] ?? [];
  const count = first.flatMap(d => savedDraft(cal,d)).filter(row => row.kind === "formal").length;
  return <div class="return-hero stack">
    <svg aria-hidden="true" viewBox="0 0 300 200">
      <circle fill="#ffce75" cx="230" cy="64" r="35"/>
      <path fill="#327661" d="M12 200Q73 157 117 147C215 122 211 85 300 78V200Z"/>
      <path fill="#4c8c73" d="M25 200Q75 156 175 157C207 157 260 130 300 115V200Z"/>
      <path fill="#a8dbc1" d="M156 201C164 161 280 168 210 148Q193 143 232 135Q207 143 221 147C303 166 194 174 196 201Z"/>
    </svg>
    <small>{schedule.date} · 排课中心</small>
    <h2 class="h1">上次训练周已结束</h2>
    <span>{count > 0 && <>本周 {count} 节课已存为草稿。</>}核对上次记录，查看从今天接着练的安排。</span>
    <button type="button" class="btn" disabled={disabled} onClick={begin}>恢复训练</button>
  </div>;
}

function Intentions({ data, inspect }: { data: Schedule; inspect: () => void }) {
  const {calendar: cal, date} = data;
  const days = allCalendarDays(date, cal)[0] ?? [];
  const rows = days.flatMap(d => savedDraft(cal, d));
  return <aside class="card">
    <h3 class="h2">本周草稿 · {days[0]} 至 {days.at(-1)}</h3>
    {rows.map((row,i) => <div class="return-slot" key={i}>
      <b>{row.date.slice(5).replace("-", "/")}</b>
      <span>{row.kind === "formal" ? plannedLesson(data,row).title : row.kind === "empty" ? "留空" :
        [...cal.recoveryOptions, ...cal.trainingOptions].find(o => o.id === row.relaxId)?.label ?? "恢复项目"}
        <small>{row.start && row.end ? row.start + "–" + row.end : ""}</small>
      </span>
      <span class="tag warn">{cal.outdatedDraftDates?.includes(row.date) ? "待核对" : "草稿"}</span>
    </div>)}
    <small>{rows.length ? "草稿保留原日期和时段。修改后未保存的内容请看周课表。" : "本周还没有保存的草稿。恢复后可以只排首节。"}恢复不会自动发课。</small>
    <div><button type="button" class="btn small" onClick={inspect}>先看本周课表</button></div>
  </aside>;
}

function description({ request, preview }: Option) {
  return (request.next === "repeat" ? "重练" : "进入") + "第 " + preview.week + " 周" +
    (preview.attempt ? " · 第 " + preview.attempt + " 遍" : "");
}

function changedWork(work: Work) {
  const { data, edits } = work;
  return !data.saved && editedReview(data,edits);
}

/** 排课中心内办理。换档或权限变化随页面卸载，回答和待核编号均不持久化。 */
export function ReturnTraining({ profile, schedule, disabled, mark, refresh, changed, open, reach }: Props) {
  const live = schedule?.calendar?.returning && !schedule.calendar.paused && schedule.date && schedule.templateHash
    ? schedule as Schedule : undefined;
  const [work, setWork] = useState<Work>();
  const [options, setOptions] = useState<Option[]>([]);
  const [pending, setPending] = useState<Pending>();
  const acknowledged = useRef(false);
  const [done, setDone] = useState<{ option: Option; changed: boolean }>();
  const [interval, setIntervalAnswer] = useState("");
  const [change, setChange] = useState("");
  const [sync, setSync] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [obsolete, setObsolete] = useState(false);
  const working = useRef(false);
  const mounted = useRef(true);
  const root = useRef<HTMLElement>(null);
  const feedback = useRef<HTMLDivElement>(null);
  const state = pending || busy ? "checking" : work && (changedWork(work) || interval || change || options.length) ? "unsaved" : undefined;
  useLayoutEffect(() => { mark(state); return () => mark(undefined); }, [state]);
  useLayoutEffect(() => () => { mounted.current = false; }, []);
  useEffect(() => {
    if (busy) return;
    const node = feedback.current ?? (work || pending || done || sync ? root.current : null);
    if (node) focusWeekTarget(node);
  }, [busy, sync, !!error]);
  const path = "/api/profiles/" + profile.id;
  const post = <T,>(suffix: string, body: unknown) => apiRequest<T>(path + suffix, {
    method:"POST", grantId: profile.grantId, signal: AbortSignal.timeout(25000), body,
  });
  const readForm = (startDate: string) => post<ReviewFormResponse>("/reviews/form", { startDate });
  const clearAnswers = () => {
    setOptions([]);
    setIntervalAnswer("");
    // 仅清掉过时的否定。单存原周或训练次数变更，均不能解除本页本人已报告的变化。
    setChange(old => old === "no" ? "" : old);
    setSync(false);
  };
  const run = async (fn: () => Promise<void>) => {
    if (working.current || disabled) return;
    working.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try { await fn(); }
    catch (e) {
      if (e instanceof ApiError && (e.status === 409 || e.code === "DAY_CHANGED")) {
        setObsolete(true);
        setOptions([]);
      }
      setError(formatApiError(e));
    } finally { setBusy(false); working.current = false; }
  };
  const begin = async (reload: boolean) => {
    const current = reload ? await refresh() : live;
    const entry = current?.calendar?.returning;
    if (!current || !entry || !current.date || current.version < profile.version) {
      setObsolete(true);
      throw Error("未能核实原周，请先按当前档案核对待办。");
    }
    if (entry.blockers.length || entry.unmatched.length) return;
    const data = await readForm(entry.start);
    if (!matchesReturnWeek(current, data)) {
      setObsolete(true);
      throw Error("原周、日期或档案已变化。请重新核对。");
    }
    let edits = originalReview(data);
    if (work && changedWork(work)) {
      const restored = resumeReview({ ...work.edits, dirty: true, data: work.data }, data);
      if (!restored || restored.conflicts.length || data.saved) {
        setObsolete(true);
        throw Error("原周或已存复盘有变化。本页填写保留供对照，未套用到新记录。请核对原件。");
      }
      edits = restored.edits;
      setNotice("已保留仍适用的原周填写。请核对同步记录、间隔和今天的情况。");
    }
    setObsolete(false);
    clearAnswers();
    setWork({ before: current as Schedule, data, edits });
  };
  const checkStarts = async (s: Schedule) => {
    const r = await post<{ok:boolean; version:number; dates:string[]}>("/return-training/check-starts", {
      expectedVersion:s.version, date:s.date, templateHash:s.templateHash,
    });
    if (!r?.ok || !Array.isArray(r.dates)) throw Error("开练结果还未核实。请重新核对。");
    const latest = await refresh();
    if (!mounted.current) return;
    changed();
    if (!latest || latest.version !== r.version) throw Error("档案记录已有变化，请重新核对当天记录。");
    if (r.dates.length) reach("day-conflict-" + r.dates[0]);
    else setNotice("已重新核对开练记录，请查看当前待办。");
  };
  const verify = async (sent: Pending) => {
    const { data, before } = sent.work;
    if ("review" in sent) {
      const read = await readForm(data.form.start);
      // 只存复盘按原件回读。保存后才出现的换版不会撤销已经写入的原周，也不能沿用换版前的预演。
      const match = reviewMatch(data, sent.review, read);
      if (match === "unchanged" && !acknowledged.current) {
        setPending(undefined);
        throw Error("原周内容和版本未变，没有查到这次保存。请核对本页填写后再决定。");
      }
      const later = acknowledged.current && read.version > sent.review.expectedVersion + 1 &&
        read.form.start === sent.review.startDate && read.form.segment === data.form.segment &&
        read.form.product === data.form.product && !!read.saved;
      if (match !== "matched" && !later) throw Error("原周内容与本次提交不符。请查看原周记录，不要重复保存。");
      const latest = await refresh();
      if (!mounted.current) return;
      changed();
      setPending(undefined);
      setWork(latest && matchesReturnWeek(latest, read) ? { data:read, before:latest as Schedule, edits:originalReview(read) } : undefined);
      clearAnswers();
      setNotice(data.form.start + " 起的原周复盘已保存。本次未开新周、未提交中断评估，也未发课。" +
        (later || read.templateHash !== data.templateHash ? "随后档案或成品有变化，请重新核对最新记录。" : ""));
      return;
    }
    const { request, preview } = sent.option;
    const receipt = await post<Receipt>("/return-training/receipt", { operationId:request.operationId, confirmation:preview.confirmation });
    if (!acknowledged.current && receipt?.ok && receipt.found === false &&
        receipt.version === request.expectedVersion && receipt.currentVersion === receipt.version) {
      setPending(undefined); setOptions([]);
      throw Error("服务端未查到本次办理，原档案版本未变。请核对本页回答，重新预览。");
    }
    if (!matchesReturnReceipt(sent.option, receipt)) throw Error("暂时未核实同一次办理。请核对原周和当前进度，不要重复提交。");
    const latest = await refresh();
    if (!mounted.current) return;
    changed();
    setPending(undefined); setWork(undefined); clearAnswers();
    setDone({ option:sent.option, changed:receipt.currentVersion !== receipt.version || !matchesReturnSchedule(before, sent.option, latest) });
  };
  const save = async (sent: Pending) => {
    acknowledged.current = false;
    setPending(sent);
    try {
      if ("review" in sent) {
        const r = await post<unknown>("/reviews", { ...sent.review, templateHash:sent.work.data.templateHash, expectedDate:sent.work.data.today });
        if (!savedDocument(r, sent.review.expectedVersion)) throw Error("未收到完整复盘回执。");
      } else {
        const { request, preview } = sent.option;
        const result = await post<Preview & {version:number}>("/return-training", {
          ...request, preview:false, confirmation:preview.confirmation,
        });
        if (!checkOption(request,result) || result.confirmation !== preview.confirmation ||
            result.version !== request.expectedVersion + 1) throw Error("未收到完整恢复回执。");
      }
      acknowledged.current = true;
    } catch (e) {
      if (e instanceof ApiError && e.status < 500 && e.status !== 408 && e.code !== "RETURN_RECORDED") {
        setPending(undefined); setOptions([]);
        throw e;
      }
      // 请求可能已写入。回执丢失和正常保存走同一只读核实。
    }
    await verify(sent);
  };
  const showPreview = async (current: Work, gap: boolean) => {
    const { data, before, edits } = current;
    const review = !data.saved && originalSubmission(data, edits);
    const result: Option[] = [];
    const denied: string[] = [];
    for (const choice of data.form.next) {
      if (!choice.allowed || choice.value === "end") continue;
      const next: Choice = choice.value;
      const request: Request = {
        expectedVersion:data.version, startDate:data.form.start, week:data.form.week, date:before.date,
        templateHash:before.templateHash!, operationId:operationId(), next, intervalChecked:true,
        ...(gap && {gapClear:true}), ...(review && {reviewJson:review.reviewJson, reviewMd:review.reviewMd}),
      };
      try {
        const preview = await post<Preview>("/return-training", { ...request, preview:true });
        if (!checkOption(request,preview) || preview.retired !== before.activeCourses.length)
          throw Error("预览的日期、旧课或保存项目未能核实，请重新核对。");
        result.push({ request, preview });
      } catch (e) {
        if (!(e instanceof ApiError) || e.status !== 422) throw e;
        denied.push(formatApiError(e));
      }
    }
    if (!result.length) throw Error([...new Set(denied)].join(" ") || "目前没有可用的恢复安排，请核对原周记录。");
    setOptions(result);
  };

  if (!live && !work && !pending && (!done || schedule?.calendar?.published.length || schedule?.calendar?.paused)) return null;
  const view = live ?? work?.before;
  const entry = view?.calendar.returning;
  const stale = !!work && (obsolete || !live || profile.version > work.data.version || !matchesReturnWeek(live, work.data));
  const blocked = !!entry?.blockers.length || !!entry?.unmatched.length;
  const original = () => open({ target:"review", code:"WEEK_REVIEW", level:"notice", role:"本人", affects:[],
    start:work?.data.form.start ?? entry?.start, message:"核对原训练周" });
  const syncButton = <button class="btn small" onClick={() => setSync(!sync)}>{sync ? "返回核对" : "手机还有记录没传"}</button>;
  const pause = () => {
    if (work && state && !window.confirm("离开核对会丢失本页未提交的回答。已保存的原件和课表草稿保留。确定退出？")) return;
    clearAnswers(); setWork(undefined); setError(""); setNotice(""); setObsolete(false);
  };
  const correction = !!work?.data.saved && (needsReviewCorrection(work.data) || work.data.saved.record.trainings < work.data.form.minTrainings);
  const fields = work && !work.data.saved && reviewFields(work.data.form, work.edits.values, work.edits.symptoms, work.data.evidence.minimumTrainings);
  const missing = fields ? fields.missing : [];
  if (work && !work.data.saved && newDocumentDraft(work.edits.md).error) missing.push({ key:"md", label:"复盘正文" });
  const gap = !!entry && !!work && typeof work.edits.values.trainings === "number" && needsGap(entry,work.edits.values.trainings);
  const firstMissing = () => {
    const field = [...root.current?.querySelectorAll<HTMLElement>("[data-review-field]") ?? []]
      .find(f => f.dataset.reviewField === missing[0]?.key);
    const details = field?.closest("details");
    if (details) details.open = true;
    const input = field?.querySelector<HTMLElement>("select, textarea, input, button:not(:disabled)");
    if (input) focusWeekTarget(input);
  };
  const changedBody = !!change && change !== "no";
  const newPain = !!work && !work.data.saved && work.edits.symptoms === "有";
  const valid = !blocked && !stale && !missing.length && !correction && !newPain && !changedBody && interval === "clear" && (!gap || change === "no");
  const saveOnly = work && !work.data.saved && !pending && !stale && !blocked &&
    <button class="btn" disabled={!!missing.length} onClick={() => void run(() => save({ work, review:originalSubmission(work.data,work.edits) }))}>只保存原周复盘</button>;
  const refreshCurrent = () => void run(() => work ? begin(true) : refresh().then(() => { setSync(false); setObsolete(false); }));
  const result = !live && done?.option.preview;
  const retired = work && !work.before.calendar.managed && work.before.invalidatedCourses.filter(record =>
    record.segment === work.data.form.segment && record.week === work.data.form.week);
  return <section class="return-training stack" id="week-return" aria-label="恢复训练核对" tabIndex={-1} ref={root}>
    <ReturnPath step={result ? 2 : pending || options.length ? 1 : 0}/>
    {(error || notice) && <div class={error ? "banner warn" : "banner ok"} tabIndex={-1} role={error ? "alert" : "status"} ref={feedback}>
      {error || notice}
      {error && !pending && <div class="row"><button class="btn" disabled={busy || disabled} onClick={refreshCurrent}>重新核对</button>
        <button class="btn" onClick={original}>查看原周记录</button></div>}
    </div>}
    <fieldset disabled={busy || disabled} class="stack return-inner">
      {changedBody && <div class="banner danger" role="alert">
        <strong>先核对身体变化，暂停训练、出课和推进。</strong>
        <span>请本人办理身体变化触发评估，再到「家庭与档案」完整重筛，按要求核对医生意见。无需在这里填写病情。</span>
        <span>这项回答只在本页提示，不会随原周复盘保存。</span>
        <div><button class="btn" onClick={() => open({ code:"BODY_CHANGE", target:"assess", kind:"触发", reason:"身体变化",
          role:"本人", level:"stop", affects:["plan","publish"], message:"请本人核对身体变化" })}>去做身体变化评估</button></div>
      </div>}
      {work?.data.saved?.record.symptoms && <div class="banner danger" role="alert">
        <strong>原周已记录不适。请先按《安全须知》处理。</strong>
        <span>{emergencyFor(work.data.form.age)} 安全后再核对原周和当前限制，重练不会解除限制。</span>
      </div>}
      {pending ? <div class="banner warn" role="status">
        <strong>{"review" in pending ? "原周复盘保存结果待核对" : "恢复结果待核对"}</strong>
        <span>{pending.work.data.form.start} 起的复盘{"option" in pending &&
          (pending.option.preview.gapRecorded ? "、中断评估和新周" : "和新周")}正在核对。不要重复提交。</span>
        {!busy && <div class="row"><button class="btn" onClick={() => void run(() => verify(pending))}>联网核对保存结果</button>
          <button class="btn" onClick={original}>查看原周记录</button></div>}
      </div> : done && result ? <div class="banner ok" role="status">
        <strong>已从 {result.start} 恢复 · {description(done.option)}</strong>
        <span>{done.option.request.startDate} 起的原周复盘已保存。{result.gapRecorded && result.start + " 中断触发评估已保存。"}本次未发课。</span>
        <span>新训练周 {result.start} 至 {result.end}。{result.retired > 0 && "已停用旧课，请让原手机联网核对。"}
          {done.changed || schedule?.version !== done.option.request.expectedVersion + 1 ?
            "后续记录或日期可能已变，请先按最新课表核对。" : result.half ?
              "已读回新课表。第一练需要半量，其他日期可以先存草稿。" : "已读回新课表，请核对各日期的安排。"}</span>
        <div class="row"><button class="btn primary" onClick={() => { setDone(undefined); reach("week-center"); }}>继续排课</button></div>
      </div> : view && entry && <>
        {blocked && <div class={entry.blockers.some(item => item.level === "stop") ? "banner danger" : "banner warn"} role="alert">
          <strong>恢复前请先核对</strong>
          {entry.blockers.some(item => item.code === "DAY_MEDICAL") && <span>{emergencyFor(profile.age ?? undefined)}</span>}
          {entry.blockers.map((item,i) => <Task key={i} item={item} code={profile.code} open={open} weekly/>)}
          {!!entry.unmatched.length && <>
            <span>{entry.unmatched.join("、")} 有开练回执，尚未收到练习结果。请回原手机「今天 → 立即同步」。练过但无法核实，请保留待核，不要填成没练。</span>
            {entry.unmatched.some(d => !entry.blockers.some(item => item.code === "DAY_CONFLICT" && item.start === d)) &&
              <div><button class="btn" onClick={() => void run(() => checkStarts(view))}>登记并核对未结束的开练</button></div>}
          </>}
          <div class="row"><button class="btn" onClick={refreshCurrent}>重新核对恢复条件</button></div>
        </div>}
        {sync && <div class="banner info">
          <strong>先在原手机同步</strong>
          <span>打开养夏，选择同一账号和档案，在「今天」点「立即同步」。检查收件结果后回到这里。没有待传记录可以直接返回。</span>
          <div class="row"><button class="btn" onClick={refreshCurrent}>已同步，重新核对</button>{syncButton}</div>
        </div>}
        {stale && <div class="banner warn" role="alert">
          <strong>{view.date !== work?.before.date ? "已跨日，请按 " + view.date + " 重新核对" : "档案、日期或记录有变化"}</strong>
          <span>原周填写只供对照，不会套用到新的一周。{view.date !== work?.before.date && "昨天的回答不能用于今天的评估。"}</span>
          <div class="row">{!blocked && <button class="btn" onClick={refreshCurrent}>核对最新记录并保留填写</button>}
          <button class="btn" onClick={pause}>查看当前进度</button></div>
        </div>}
        <div class="return-layout">
          <div class="stack">
            {!work ? <>
              {!blocked && <Intro schedule={view} begin={() => void run(() => begin(false))} disabled={sync || !live}/>}
              <section class="card">
                <h3 class="h2">上次练到哪里</h3>
                <span>{entry.start} 至 {entry.end} · 第 {view.currentSegment?.n} 段第 {entry.week} 周{entry.attempt ? " · 第 " + entry.attempt + " 遍" : ""}</span>
                <span>原周复盘 · {entry.saved ? "已保存" : "待核对"}。中间没有安排训练周的日子，无需逐周补填。</span>
                {entry.masteryDate && <span>已找到 {entry.masteryDate} 的{entry.lateMastery ? "补评" : "掌握评估"}。保留原件和实际日期，不用重复办理。</span>}
                <div class="row">{!sync && syncButton}<button class="btn small" onClick={original}>查看原周记录</button></div>
              </section>
            </> : options.length && !stale && !blocked ? <section class="card">
              <h2 class="h1">{options.length === 1 ? "从今天" + description(options[0]) : "选择恢复安排"}</h2>
              <span>{options[0].preview.start} 至 {options[0].preview.end} · 第 {work.data.form.segment} 段</span>
              <OriginalSummary data={work.data} edits={work.edits}/>
              {gap ? <strong>{view.date} · 将保存中断触发评估，身体情况没有变化。</strong> :
                entry.gapDate && <span>{entry.gapDate} 中断评估已保存，本次沿用。</span>}
              <span>保存接续依据和新训练周，保留历史与原草稿。本次不发布。</span>
              {work.before.activeCourses.length > 0 && <div class="banner warn">
                <strong>以下旧课和同批版本将停用。请让用过的手机联网同步。</strong>
                {work.before.activeCourses.map(c => <span key={c.id}>
                  第 {c.segment} 段第 {c.week} 周 · {recordedTitle(c.envelope.course)}
                  {c.parts > 1 && " · 第 " + c.part + " / " + c.parts + " 部分"}
                </span>)}
              </div>}
              {retired && retired.length > 0 && <details>
                <summary>已经作废的无日期旧课不会恢复</summary>
                {retired.map(c => <p key={c.id}>{c.displayTitle || "原课程"} · {c.invalidatedReason || "已作废"}</p>)}
              </details>}
              {entry.masteryDate && <span>已核对 {entry.masteryDate} 的原周评估，原日期和结论不变。</span>}
              {work.data.form.training && !("afterMax" in work.data.form.training) && work.data.form.training.mastery === "没做" &&
                <span>没有掌握评估，按未掌握处理。重练不要求补做评估。</span>}
              {options.map(o => <div key={o.request.next} class="card-soft">
                <strong>{description(o)} · 目标{ o.preview.goal }</strong>
                {o.preview.goalReverted && <span>{o.preview.goalReverted}</span>}
                {o.preview.half && <span>恢复后的第一练需要半量。</span>}
                {!!o.preview.retired && <span>将停用 {o.preview.retired} 份旧课，已练记录保留。</span>}
                {o.preview.keepTraining ? <span>本段保留开头呼吸练习、全程领呼吸和动作讲解。</span> :
                  o.preview.attempt ? <span>仍按培训期跟练。</span> : <span>按普通课跟练。</span>}
                <div><button class="btn primary" disabled={!valid} onClick={() => void run(() => save({work,option:o}))}>
                  {o.request.next === "repeat" ? "保存并从今天重练" : "保存并进入第 " + o.preview.week + " 周"}
                </button></div>
              </div>)}
              <div class="row"><button class="btn" onClick={() => setOptions([])}>返回修改</button>{saveOnly}</div>
            </section> : <fieldset disabled={blocked || stale || sync} class="stack return-inner">
              <header class="stack"><h2 class="h1">核对上次训练周</h2>
                <span>先同步用过的手机。未提交的回答只留在本页。</span>
                {!sync && <div>{syncButton}</div>}
              </header>
              {work.data.saved ? <section class="card">
                <OriginalSummary data={work.data} edits={work.edits}/>
                {correction && <strong>最新记录与原复盘不同，请先核对更正。</strong>}
                <div><button class="btn small" onClick={original}>查看或更正原周</button></div>
              </section> : <ReturnReview data={work.data} edits={work.edits} sync={() => setSync(true)}
                edit={patch => { setWork({...work,edits:{...work.edits,...patch}}); setError("");
                  if (change === "no" && patch.values && patch.values.trainings !== work.edits.values.trainings) setChange("");
                }}/>}
              <section class="card">
                <h3 class="h2">{addDays(entry.end,1)} 至 {addDays(view.date,-1)}</h3>
                <span>间隔内已核得 {entry.intervalTrainings} 次训练。{entry.intervalSymptoms && "另有不适记录。"}按发生日单列，不计入原周或新周。</span>
                {entry.intervalSymptoms && <div class="notice danger">{emergencyFor(profile.age ?? undefined)} 请按成品处理不适，核对剩余限制。</div>}
                <strong>这段时间还有没记的训练或不适吗？</strong>
                <Pills label="间隔还有没记的训练或不适吗" value={interval}
                  options={[{value:"clear", label:"没有遗漏"}, {value:"check", label:"有或不确定"}]} onChange={setIntervalAnswer}/>
                {interval === "check" && <div class="banner warn" role="status">
                  <span>{emergencyFor(profile.age ?? undefined)}</span>
                  <strong>{entry.intervalDates?.length ? "已收到记录的日期 · " + entry.intervalDates.join("、") : "这段时间还没有核实到记录。"}</strong>
                  <span>请在原手机按实际发生日核对，待传记录请到「今天 → 立即同步」。仍有遗漏或无法确认时保留待核，不要把次数补进原周。</span>
                  <div><button class="btn" onClick={refreshCurrent}>已同步，重新核对</button></div>
                </div>}
                <span>{view.date} · 今天{entry.todayRecorded ? "已有记录，请先核对。" : "的记录单独核对。"}开练前还要在手机上核对当天状态。</span>
                {gap || changedBody ? <>
                  <strong>上次筛查后，身体情况有变化吗？</strong>
                  <Pills label="上次筛查后身体情况有变化吗" value={change}
                    options={[{value:"no",label:"没有变化"},{value:"yes",label:"有变化"},{value:"unsure",label:"说不清"}]} onChange={setChange}/>
                  {changedBody && <span class="notice danger">先暂停训练。请从上方「去做身体变化评估」继续。</span>}
                </> : entry.gapDate && <span>{entry.gapDate} 中断评估已保存，不重复填写。</span>}
                {!!missing.length && <div class="row">
                  <span>请核对{missing[0].label}</span><button class="btn small" onClick={firstMissing}>去第一项未填</button>
                </div>}
                {!missing.length && !interval && <small>请选择间隔内是否还有遗漏。</small>}
                {!missing.length && interval === "clear" && gap && !change && <small>请核对上次筛查后的身体变化。</small>}
                <div class="row">
                  <button class="btn primary" disabled={!valid} onClick={() => void run(() => showPreview(work, gap))}>查看恢复安排</button>
                  {saveOnly}
                  <button class="btn" onClick={pause}>稍后再办</button>
                </div>
              </section>
            </fieldset>}
          </div>
          <Intentions data={view} inspect={() => reach("week-center")}/>
        </div>
      </>}
    </fieldset>
    {busy && <span role="status">正在核对，请稍候…</span>}
  </section>;
}
