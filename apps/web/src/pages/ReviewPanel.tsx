// 周复盘与个人进度（设计稿"网页 · 周复盘与个人进度"）：要填什么、下一周能怎么走由核心 reviewForm 给；
// 训练次数、不适从这一周的练习记录带入，有不适锁定、不能推周；下一周由服务端排。
// 个人进度照核心 progressForm 选动作、规则、依据，写入后服务端重放核对，不合规则的拒。
import type { ComponentChildren } from "preact";
import "./review-handoff.css";
import { ReviewReceipt, type SavedWeek } from "./ReviewReceipt.tsx";
import { reviewActivities } from "./review-activities.ts";
import { reviewMatch, type ReviewHandoff, type ReviewSubmission } from "./review-handoff.ts";
import { confirmationLabel, validEndRevision, validWithdrawal, type EndRevision, type Withdrawal } from "./end-revision.ts";
import { CrossSegmentReview } from "./CrossSegmentReview.tsx";
import { emergencyFor } from "../lib/emergency.ts";
import { focusWeekTarget } from "./week-planning.ts";
import { masteryMismatch, reviewIssue, ReviewHistory } from "./ReviewHistory.tsx";
import { DayPanel } from "./DayPanel.tsx";
import { addDays, dateInZone, advanceBlockedBy, buildReviewRecord, isCalendarDate, scheduleWindow, type NextChoice, type ProgressForm, type ReviewForm } from "@yangxia/course-core";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { editedReview, needsReviewCorrection, originalReview, resumeReview, returnOriginal, reviewFields, type ReviewDraft, type ReviewTransfer } from "./review-draft.ts";
import { FormRenderer, type FormValues } from "../components/FormRenderer.tsx";
import { DocumentPreview } from "../components/DocumentPreview.tsx";
import { Pills } from "../components/Pills.tsx";
import { taskFocus, type ScheduleTask } from "../components/ScheduleTask.tsx";
import { ApiError, apiRequest, formatApiError } from "../lib/api.ts";
import { newDocumentDraft, savedDocument } from "../lib/document-draft.ts";
import type { ProfileSummary, ProgressFormResponse, ReviewFormResponse } from "../types.ts";

const FIELD_NAME: Record<string, string> = { level: "难度级", reps: "次数", weight: "重量（公斤）" };

type Preview = { changes: string[]; unresolved: { path: string; message: string }[]; confirmation: string; requiresConfirmation: boolean; retired: number; endRevision?: EndRevision; withdrawal?: Withdrawal };
function validPreview(p: Preview | undefined): p is Preview {
  return !!p && Array.isArray(p.changes) && p.changes.every(c => typeof c === "string") &&
    Array.isArray(p.unresolved) && p.unresolved.every(i => typeof i?.path === "string" && typeof i?.message === "string") &&
    typeof p.confirmation === "string" && !!p.confirmation.trim() && typeof p.requiresConfirmation === "boolean" && Number.isInteger(p.retired) &&
    (p.endRevision === undefined || p.requiresConfirmation && validEndRevision(p.endRevision));
}

function OptionalSection({ label, children, expanded }: { label?: string; children: ComponentChildren; expanded?: boolean }) {
  return label ? <details class="section review-extra" open={expanded}>
    <summary>{label}</summary>
    <div class="stack">{children}</div>
  </details> : <>{children}</>;
}

/** 只显示原草稿里动过的内容。后续周和新遍次均不能接受这里的旧答案。 */
function PreviousEdits({ draft, discard }: { draft: ReviewDraft; discard: () => void }) {
  const { form } = draft.data;
  const before = originalReview(draft.data);
  const fields = form.sections.flatMap(s => s.fields).filter(f => f.key !== "symptoms" &&
    !f.readonly && draft.values[f.key] !== before.values[f.key]);
  const show = (value: unknown) => value === true ? "是" : value === false ? "否" :
    value === undefined || value === "" ? "未填" : String(value);
  return <section class="notice warn stack" role="alert" aria-label="原周未保存的填写">
    <strong>{form.start} 起的第 {form.segment} 段第 {form.week} 周 · 未保存，仅供对照</strong>
    <span>原周已推进或有变化，旧填写不会套到其他周。下方是重新读取的记录。请先对照，关闭或刷新页面会丢失草稿。</span>
    {draft.symptoms !== before.symptoms && <p>原周不适 · {show(draft.symptoms)}</p>}
    {fields.map(f => <p key={f.key}>{f.label} · {show(draft.values[f.key])}</p>)}
    {draft.md !== before.md && <p style={{whiteSpace:"pre-wrap",overflowWrap:"anywhere"}}>原周正文 · {show(draft.md)}</p>}
    {draft.next && draft.next !== before.next && <p>原选择 · {draft.next === "save" ? "只保存原周" :
      form.next.find(n => n.value === draft.next)?.label}（未应用）</p>}
    <div><button type="button" class="btn" onClick={discard}>放弃原周草稿</button></div>
  </section>;
}

export function ReviewPanel({ profile, onChanged, onGoAssess, onOpenPlan, onSchedule, onCheckNextSegment, onKeepReceipt, nextStatus, task, transfer, hold, markDirty }: {
  transfer?: ReviewTransfer;
  hold?: (value: boolean) => void;
  markDirty?: (value: boolean) => void;
  profile: ProfileSummary;
  task?: ScheduleTask;
  onChanged: () => void;
  onGoAssess: (kind: "段末" | "周期末" | "培训") => void;
  onOpenPlan?: () => void;
  onSchedule?: (handoff?: ReviewHandoff) => void;
  onCheckNextSegment?: () => void;
  onKeepReceipt?: (value: boolean) => void;
  nextStatus?: string | null;
}) {
  const [form, setForm] = useState<ReviewForm | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [values, setValues] = useState<FormValues>({});
  const [selfSymptoms, setSelfSymptoms] = useState<"" | "有" | "没有">("");
  const [md, setMd] = useState("");
  const [newText, setNewText] = useState(false);
  const [next, setNext] = useState<NextChoice | "save" | "">("");
  const [version, setVersion] = useState<number | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [checkLimits, setCheckLimits] = useState(false);
  const savedNotice = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState(false);

  // 个人进度
  const [pf, setPf] = useState<ProgressForm | null>(null);
  const [move, setMove] = useState("");
  const [rule, setRule] = useState("");
  const [field, setField] = useState<"level" | "reps" | "weight" | "">("");
  const [to, setTo] = useState("");
  const [evidence, setEvidence] = useState("");
  const [pDate, setPDate] = useState(() => dateInZone(new Date(), profile.timezone));
  useEffect(() => setPDate(dateInZone(new Date(), profile.timezone)), [profile.id, profile.timezone]);
  const [pError, setPError] = useState<string | null>(null);
  const [pNotice, setPNotice] = useState<string | null>(null);

  // 65 岁以上填了头晕、摔倒、差点摔倒（成品"不适优先"）：这一周不能往上推
  const eventBlock = advanceBlockedBy({ falls: values.falls, nearFalls: values.nearFalls, dizzy: values.dizzy });
  const eventSym = eventBlock !== null;
  const symptoms = !!form?.symptomsLocked || selfSymptoms === "有";
  const awaitingAssessment = transfer?.pending;
  const [data, setData] = useState<ReviewFormResponse | null>(null);
  // 上报身体变化不代表本周有疼痛等不适。先单独保存事实，已核实的原记录和历史更正仍按原规则处理。
  const newChange = form?.age === "a65" && values.sickOrMeds === true && data?.saved?.record.sickOrMeds !== true;
  const changeHold = !data?.historical && (newChange || !!data?.changeRequired);
  const noAdvance = symptoms || eventSym || changeHold || !!data?.doctorRequired;
  useLayoutEffect(() => {
    if ((changeHold && next && next !== "save") || (data?.doctorRequired && next === "advance")) setNext("");
  }, [changeHold, next, data?.doctorRequired]);
  // undefined 表示尚未核实日期，null 表示最近一次核对失败，仍显示上次的汇总。
  const [activityDay, setActivityDay] = useState<string | null>();
  const [activityVersion, setActivityVersion] = useState(0);
  const activityCheck = useRef(0);
  const [crossedAtLoad, setCrossedAtLoad] = useState(0);
  const previous = useRef(transfer?.draft);
  const [comparison, setComparison] = useState<ReviewDraft>();
  const sourceWeek = useRef(previous.current?.data.form.start ??
    (awaitingAssessment ? String(awaitingAssessment.record.start) : undefined) ??
    transfer?.unconfirmedStart ?? transfer?.assessed?.start ?? transfer?.returnStart ??
    (task?.pending() ? task.start : undefined) ?? "");
  const [differences, setDifferences] = useState<NonNullable<ReturnType<typeof resumeReview>>["conflicts"]>([]);
  const [returnNote, setReturnNote] = useState("");
  const restored = useRef<HTMLDivElement>(null);
  const lastField = useRef(previous.current?.focus);
  const [resumeAt, setResumeAt] = useState<string>();
  const dirty = !!data && editedReview(data, { values, symptoms: selfSymptoms, md, next });
  const calendar = data?.calendar;
  const paused = !!calendar?.paused;
  // 暂停中第八天以后的记录单列。保留原周真实回答，只处理仍未开始的后续安排。
  const gapEvidence = !!(form?.pauseGap?.restricted || form?.pauseGap?.trained);
  const [repeatInstead, setRepeatInstead] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [receipt, setReceipt] = useState<SavedWeek>();
  const [submitted, setSubmitted] = useState<{ draft: ReviewSubmission; revision?: EndRevision }>();
  const [latestRead, setLatestRead] = useState<ReviewFormResponse>();
  const inspected = useRef<string>();
  const feedback = useRef<HTMLDivElement>(null);
  const previewBox = useRef<HTMLDivElement>(null);
  // 只定位本次提交或重读的结果。填表时的后台刷新不移动焦点。
  useEffect(() => {
    const node = feedback.current ?? previewBox.current ?? savedNotice.current;
    if (!busy && node?.isConnected && !node.closest("[hidden]")) focusWeekTarget(node);
  }, [busy]);
  const acknowledged = useRef(false);
  const saving = useRef(false);
  // 保留教学只影响跟练。后续周沿用普通周的填写、原周回读和排课交接。
  const pilotReview = !!onSchedule && !!form && !data?.historical && !form.seniorSwitch &&
    form.phase === "起始" && (form.age === "a18" || form.age === "a40") && /-(居家|纯徒手)版$/.test(form.product);
  const retainedHints = pilotReview && !!form.training && "afterMax" in form.training;
  const simple = pilotReview && (!form.training || retainedHints);
  const segmentEnd = simple && form.next.some(o => o.value === "end");
  const checkBeforeEnd = nextStatus === "doctor" || nextStatus === "blocked";
  const endRepair = data?.endRepair?.start === form?.start ? data?.endRepair : undefined;
  const cross = data?.historical && data.saved ? data.crossSegment : undefined;
  const endOnly = !!data?.saved && (!!data.hasEndAssessment || !!endRepair || !!cross);
  const trainingReceipt = pilotReview && !paused && !!form.training && !("afterMax" in form.training);
  const inputRef = useRef<HTMLFieldSetElement>(null);
  const hasInput = !!comparison || dirty || !!next && !(segmentEnd && data?.saved && next === "end") &&
    next !== (data && originalReview(data).next) || repeatInstead;
  useLayoutEffect(() => {
    if (data) markDirty?.(!receipt && (hasInput || uncertain || !!awaitingAssessment || !!differences.length));
    hold?.(busy || uncertain || !!receipt?.changedAfterSave || !!receipt?.endRevision && profile.version > receipt.version ||
      !!differences.length && !awaitingAssessment);
    return () => hold?.(false);
  }, [data, receipt, profile.version, hasInput, busy, uncertain, differences.length]);
  const captureDraft = (): ReviewDraft | undefined => {
    if (!data || saving.current || uncertain || awaitingAssessment) return;
    const panels = Array.from(inputRef.current?.querySelectorAll("details.review-extra") ?? []);
    return { data, values, symptoms: selfSymptoms, md, newText, next, dirty, focus: lastField.current,
      expanded: panels.flatMap((d,i) => d.hasAttribute("open") ? [i] : []) };
  };
  useLayoutEffect(() => {
    if (!transfer || !data || receipt) return;
    transfer.capture = () => {
      const draft = comparison ?? captureDraft();
      if (draft) transfer.draft = draft;
    };
    return () => { delete transfer.capture; };
  });
  useLayoutEffect(() => {
    const saved = previous.current;
    if (!form) return;
    previous.current = undefined;
    const root = inputRef.current;
    if (!root) return;
    const panels = root.querySelectorAll<HTMLDetailsElement>("details.review-extra");
    for (const i of saved?.expanded ?? []) if (panels[i]) panels[i].open = true;
    if (restored.current) focusWeekTarget(restored.current);
  }, [returnNote, !!form]);
  const [pending, setPending] = useState<{ key: string; preview: Preview; unaffected?: boolean } | null>(null);
  const [reviewVersion,setReviewVersion] = useState<number>();
  const request=useRef(0);
  // 跨龄与档案版本无关。保留本人填写，但不能让午夜前的同周重算恢复旧培训入口。
  const beforeSeniorSwitch = useRef(0);
  const loadForm = async (sym?: boolean, startDate = data?.form.start, reset = false, savedVersion?: number, keep?: ReviewDraft) => {
    const token = ++request.current;
    const checkAtStart = activityCheck.current;
    const localAtStart = dateInZone(new Date(), profile.timezone);
    setReviewVersion(undefined);
    setPending(null);
    try {
      const r = await apiRequest<ReviewFormResponse>(`/api/profiles/${profile.id}/reviews/form`, {
        method: "POST", grantId: profile.grantId, signal: AbortSignal.timeout(20000), body: { symptoms: sym, startDate: startDate || undefined, focusConflict: !startDate },
      });
      if (token !== request.current || !reset && token <= beforeSeniorSwitch.current) return;
      if (!r?.form || !Array.isArray(r.weeks) || !Array.isArray(r.form.sections) || !Array.isArray(r.form.next) ||
          !Array.isArray(r.form.sessions) || !Number.isInteger(r.version) || startDate && r.form.start !== startDate ||
          !r.weeks.some(w => w.start === r.form.start && w.week === r.form.week && w.n === r.form.segment))
        throw Error("未能核对原训练周，请重新读取。");
      if (!reset && data && (r.version !== (savedVersion ?? data.version) || r.form.start !== data.form.start)) {
        setFormError("档案、手机记录或复盘已更新，请先重新读取，再核对修改。");
        return;
      }
      if (reset) {
        const saved = keep ?? previous.current ?? comparison ?? (awaitingAssessment ? transfer?.draft : undefined);
        const assessed = transfer?.assessed;
        const resumed = saved && resumeReview(saved, r, assessed);
        const detached = saved && !resumed && (saved.dirty || saved.next && saved.next !== originalReview(saved.data).next)
          ? saved : undefined;
        setComparison(detached);
        setResumeAt(resumed && saved?.focus !== "next" ? saved?.focus : undefined);
        const edits = resumed?.edits ?? originalReview(r);
        setValues(edits.values);
        setSelfSymptoms(edits.symptoms);
        setMd(edits.md);
        setNewText(!!resumed?.newText);
        const unconfirmed = transfer?.unconfirmedStart === r.form.start;
        // 原周只能单独保存时，没有下一步选项。未核评估仍保留提示，不把它当作推进依据。
        setNext(r.returnDue ? "save" : unconfirmed ? "" : edits.next);
        setDifferences(resumed?.conflicts ?? []);
        const matched = assessed?.start === r.form.start && assessed.version <= r.version;
        setReturnNote(saved && !resumed ? "这周的成品、段次或遍次已有变化，未套用原来的填写。请重新核对。" :
          (matched ? "掌握评估已保存。" : unconfirmed ? "已按最新记录返回，未重新提交评估。请先核对原周的评估情况。" :
            transfer?.assessmentEdited && !awaitingAssessment ? "评估未保存。" : "") + (resumed?.factsChanged ?
            "原周记录有更新，已保留仍适用的填写。请先核对变化，再选下一步。" :
            resumed && saved.dirty ? "本页填写已带回。" : ""));
        if (transfer && !awaitingAssessment) {
          if (!detached) delete transfer.draft;
          delete transfer.assessed; delete transfer.assessmentEdited;
          delete transfer.unconfirmedStart; delete transfer.returnStart;
        }
        setRepeatInstead(false);
        setError(null);
      }
      if (reset) {
        setUncertain(false);
        setSubmitted(undefined);
        setLatestRead(undefined);
        setReceipt(undefined);
      } else {
        setNext(value => value && value !== "save" && !r.form.next.some(o => o.allowed && o.value === value) ? "" : value);
      }
      setReviewVersion(r.version);
      setData(r);
      // 答题重算可能先发后到。同一周的旧答卷不能把午夜核对结果改回昨天。
      if (checkAtStart === activityCheck.current || r.version !== data?.version ||
          r.templateHash !== data.templateHash || r.form.start !== data.form.start) {
        // 初次读取期间还没装上午夜定时器。跨日返回的首份表单先保留填写，再用原周核对日期。
        const crossed = localAtStart !== dateInZone(new Date(), profile.timezone);
        setActivityDay(crossed ? undefined : r.today);
        if (crossed) setCrossedAtLoad(token);
      }
      setForm(r.form);
      setFormError(null);
    } catch (e) {
      if (token !== request.current || !reset && token <= beforeSeniorSwitch.current) return;
      setFormError(formatApiError(e));
    }
  };
  const loadProgress = async () => {
    try {
      const r = await apiRequest<ProgressFormResponse>(`/api/profiles/${profile.id}/progress/form`);
      setPf(r.form);
      setVersion(r.version);
    } catch {
      setPf(null);
    }
  };

  useEffect(() => {
    void loadForm(undefined, sourceWeek.current, true);
    void loadProgress();
    return () => { ++request.current; };
  }, [profile.id]);

  // 前台跨日时档案摘要可能还没刷新。发现补传先停用旧汇总，直到原周表单读到同版或更新版本。
  const stale = !!data && Math.max(profile.version, activityVersion) > data.version;

  // 同周同版重算会替换 data 对象。按原周和版本订阅，避免取消已经发出的午夜核对。
  const masteryWeek = !!data?.form.training && !("afterMax" in data.form.training);
  const watchDate = (!!data?.calendar?.activities?.length || masteryWeek || pilotReview) && !stale && !formError && !receipt;
  const checkedLoad = useRef(0);
  useLayoutEffect(() => {
    if (!watchDate || !data) return;
    const { form: original, version: originalVersion, templateHash } = data;
    let timer: ReturnType<typeof setTimeout>;
    let retry: ReturnType<typeof setTimeout>;
    let retryDay = "";
    const checkSkew = (day?: string | null) => {
      const local = dateInZone(new Date(), profile.timezone);
      // 刚过零点，浏览器可能快几秒。首次进入和切回也检查，独立的一次补核不随重新获焦取消。
      if (day && isCalendarDate(day) && addDays(day, 1) === local && retryDay !== local) {
        retryDay = local;
        retry = setTimeout(refreshDay, 10000);
      }
    };
    // 浏览器仅用于唤醒。今天是哪一天仍以服务端核实的原周为准。
    const wake = () => {
      clearTimeout(timer);
      timer = setTimeout(refreshDay, scheduleWindow(new Date(), profile.timezone).millisecondsUntilRefresh + 150);
    };
    async function refreshDay() {
      const current = ++activityCheck.current;
      setActivityDay(day => day === null ? null : undefined);
      if (document.hidden || document.querySelector(".app-shell[hidden]")) return;
      wake();
      try {
        const read = await apiRequest<ReviewFormResponse>(`/api/profiles/${profile.id}/reviews/form`, {
          method: "POST", grantId: profile.grantId, signal: AbortSignal.timeout(15000), body: { startDate: original.start },
        });
        if (current !== activityCheck.current) return;
        if (Number.isSafeInteger(read?.version) && read.version > originalVersion) {
          setActivityVersion(read.version);
          return;
        }
        const matched = read?.version === originalVersion && read.templateHash === templateHash &&
            read.form?.start === original.start && read.form.segment === original.segment &&
            read.form.week === original.week && read.form.product === original.product &&
            typeof read.today === "string" && isCalendarDate(read.today);
        setActivityDay(matched ? read.today : null);
        if (!matched) return;
        checkSkew(read.today);
        if (read.form.seniorSwitch && !original.seniorSwitch || read.returnDue && !data?.returnDue) {
          beforeSeniorSwitch.current = request.current;
          setReviewVersion(read.version);
          setData(read);
          setForm(read.form);
          setNext(value => read.returnDue || value === "save" ? "save" : "");
          if (read.returnDue && !read.saved && !read.form.minTrainings)
            setValues(values => values.trainings === 0 ? { ...values, trainings: undefined } : values);
          setRepeatInstead(false);
          setPending(null);
        }
      } catch {
        if (current === activityCheck.current) setActivityDay(null);
      }
    }
    if (crossedAtLoad !== checkedLoad.current) {
      checkedLoad.current = crossedAtLoad;
      void refreshDay();
    } else {
      wake();
      checkSkew(activityDay);
    }
    window.addEventListener("yangxia-schedule-refresh", refreshDay);
    return () => {
      activityCheck.current++;
      clearTimeout(timer);
      clearTimeout(retry);
      window.removeEventListener("yangxia-schedule-refresh", refreshDay);
    };
  }, [profile.id, profile.grantId, profile.timezone, watchDate, crossedAtLoad, data?.version, data?.templateHash,
    data?.form.start, data?.form.segment, data?.form.week, data?.form.product, data?.form.seniorSwitch]);

  // 自己勾了有没有不适、65 岁以上填了摔倒头晕：下一周能怎么走跟着变（培训期第 1 周有不适一律能重来，表单照这个给）
  useEffect(() => {
    if (!form || form.symptomsLocked || receipt || uncertain || saving.current) return;
    void loadForm(selfSymptoms === "有" || eventSym);
    if ((selfSymptoms === "有" || eventSym) && next === "advance") setNext("");
  }, [selfSymptoms, eventSym]);

  const trainings = typeof values.trainings === "number" ? values.trainings : undefined;
  const returnDue = !!data?.returnDue && !data.historical && !paused && !segmentEnd;
  const { floor, missing } = reviewFields(form, values, selfSymptoms, data?.evidence.minimumTrainings ?? 0);
  const retained = form?.retainedAttempt && trainings === 0;
  const canRepeatInstead = !endOnly && !(paused && profile.adultPending) && data?.historical && !!data.saved && !data.repeatBlocked &&
    (noAdvance || (form?.retainedAttempt ? retained : gapEvidence));
  const newReview = data?.saved && !newText ? null : newDocumentDraft(md);
  if (form) {
    if (newReview?.error) missing.push({ key: "md", label: "复盘正文开头的声明" });
    if (!endOnly && (!next || next !== "save" && (paused || returnDue || changeHold || !form.next.some(o => o.value === next && o.allowed) ||
        next === "advance" && noAdvance))) missing.push({ key: "next", label: "下一步" });
  }
  const tooEarly = !!form?.training && !("afterMax" in form.training) && (!activityDay || activityDay < form.end);
  const countChanged = !!data?.saved && data.saved.record.trainings < data.form.minTrainings;
  const correctionDue = !!data && (needsReviewCorrection(data) || countChanged);
  const originalSaved = !!data?.saved && !dirty && !correctionDue;
  const returnRecord = returnDue && !endOnly && next === "save" ? returnOriginal(data, originalSaved) : undefined;
  // 补核只重放已保存的原件。若另有修改，先走事实更正的预览，不能把草稿当原件。
  const repairing = endOnly && originalSaved && (cross ? cross.corrected && !cross.blocked : endRepair?.canRepair === true);
  const crossActive = !!cross && (!originalSaved || cross.corrected || data?.focus === form?.start && !!data?.issues.length);
  // 更正或核实回执时不要在上方再给一个互相冲突的普通撤回入口。
  useLayoutEffect(() => {
    if (!receipt?.endRevision && !crossActive) return;
    onKeepReceipt?.(true);
    return () => onKeepReceipt?.(false);
  }, [receipt, crossActive]);
  const reassess = trainingReceipt && !!data?.issues.some(masteryMismatch);
  const awaitingReassessment = reassess && originalSaved;
  const ready = !comparison && !awaitingAssessment && !(tooEarly && next !== "save") && !uncertain && !stale && reviewVersion !== undefined && !!form && !differences.length &&
    (repairing || !!returnRecord || !missing.length && !(endOnly && originalSaved) &&
      !((trainingReceipt || simple) && originalSaved && next === "save") && !(reassess && next !== "save"));
  const locate = (key = missing[0]?.key) => {
    if (!key) return;
    const field = Array.from(inputRef.current?.querySelectorAll<HTMLElement>("[data-review-field]") ?? [])
      .find(node => node.dataset.reviewField === key);
    const control = field?.querySelector<HTMLElement>("input:not(:disabled), button:not(:disabled), textarea, select");
    if (!control) return;
    for (let parent = control.parentElement; parent; parent = parent.parentElement)
      if (parent instanceof HTMLDetailsElement) parent.open = true;
    focusWeekTarget(control);
  };

  const draft: ReviewSubmission | null = form && reviewVersion !== undefined && (next || endOnly) ? {
    expectedVersion: reviewVersion, startDate: form.start, week: form.week,
    ...(returnDue && { expectedDate:data?.today, templateHash:data?.templateHash }),
    reviewJson: repairing ? data!.saved!.record : returnRecord?.record ?? buildReviewRecord(form, { ...values, trainings, symptoms }, data?.saved?.record),
    reviewMd: repairing ? data!.saved!.md : returnRecord?.md ?? newReview?.content ?? md,
    next: endOnly || !next || next === "save" || paused || changeHold ? undefined : next, repeatInstead: !!canRepeatInstead && repeatInstead,
  } : null;
  const key = JSON.stringify(draft);
  const preview = pending?.key === key ? pending.preview : null;
  const verify = async (sent: ReviewSubmission, token: number, revision?: EndRevision, goalReverted?: string | null) => {
    if (!data || !form) return;
    const original = await apiRequest<ReviewFormResponse>(`/api/profiles/${profile.id}/reviews/form`, {
      method: "POST", grantId: profile.grantId,
      body: { startDate: sent.startDate, receiptOperationId: revision?.operationId }, signal: AbortSignal.timeout(20000),
    });
    if (token !== request.current) return;
    // 已保存的原件可按内容和当次版本核对；换版前的下一周、撤回或段末预演不能沿用。
    const changedAfterSave = data.templateHash !== original.templateHash && !!data.templateHash &&
      !!original.templateHash && data.returnDue && !data.historical && !original.historical &&
      !revision && !sent.next && !sent.repeatInstead && !sent.undoNextSegment &&
      original.version === sent.expectedVersion + 1;
    const match = changedAfterSave || data.templateHash === original.templateHash || revision && original.version > sent.expectedVersion + 1
      ? reviewMatch(data, sent, original, revision) : "different";
    setLatestRead(match === "compareLatest" ? original : undefined);
    if (match === "unchanged" && uncertain && !acknowledged.current) {
      setUncertain(false);
      setSubmitted(undefined);
      setPending(null);
      setError("原周记录和版本没有变化，未见本次保存。请核对本页填写后再决定是否提交。");
      return;
    }
    if (match !== "matched" && match !== "savedEarlier") {
      setUncertain(true);
      if (match === "compareLatest") setPending(null);
      setFormError(match === "compareLatest" ? "档案已有变化，未查到本次办理编号。请对照原周当前记录和本页填写，不要重复提交。" :
        revision ? "原周记录、档案版本或段末办理编号与本次更正不符。请核对保存结果，不能重复提交。" :
        "原周内容、版本或后续周次与本次提交不符。请先核对原周和新记录，不能重复保存。");
      return;
    }
    setUncertain(false);
    setSubmitted(undefined);
    setFormError(null);
    setError(null);
    if (revision && original.endReceipt) {
      setReceipt({ start: form.start, segment: form.segment, week: form.week, version: original.endReceipt.profileVersion,
        withdrawal: sent.undoNextSegment ? data.crossSegment : undefined,
        current: sent.undoNextSegment ? original.weeks.at(-1) : undefined,
        changedAfterSave: match === "savedEarlier",
        product: form.product, templateHash: data.templateHash, endRevision: original.endReceipt, repaired: repairing,
        restricted: !!original.changeRequired || !!original.saved?.record.symptoms || !!original.issues.length, paused: !!original.calendar?.paused });
      onChanged();
      return;
    }
    onChanged();
    if (changedAfterSave) {
      setNotice("已核实原周复盘。模板已有变化，尚未创建新周。请按最新记录重新核对。");
      await loadForm(undefined, sent.startDate, true);
      await loadProgress();
      return;
    }
    if (data.crossSegment) {
      setNotice(original.issues.length || original.crossSegment?.corrected
        ? `只保存了原周复盘更正。段末仍需核对，第 ${data.crossSegment.segment} 段未撤回。请先按成品处理不适和其他限制。`
        : `已保存原周复盘更正。第 ${data.crossSegment.segment} 段未撤回。请按最新记录核对安排。`);
      await loadForm(undefined, sent.startDate, true);
      return;
    }
    if (!original.changeRequired && sent.next === "end" && (!segmentEnd || !checkBeforeEnd && !original.issues.length && !original.saved?.record.symptoms)) {
      onGoAssess(form.phase === "稳定" ? "周期末" : "段末");
      return;
    }
    if (!simple && (!trainingReceipt || form.symptomsLocked)) {
      // 有不适报告时保留原有补报、核对和更正入口，不引导直接发课。
      const target = original.weeks.at(-1)!;
      const period = target.start + " 至 " + addDays(target.start, 6);
      setCheckLimits(trainingReceipt && form.symptomsLocked);
      setNotice(trainingReceipt && form.symptomsLocked ?
        (sent.next === "repeat" ? `${form.start} 开始的原周已保存第 ${form.week} 周复盘，第 ${form.week} 周重来一次。新一遍为 ${period}${original.currentAttempt ? " · 第 " + original.currentAttempt + " 遍" : ""}。`
          : "复盘已保存，周次未推进。") + "不适记录仍有效，请按成品要求处理，" +
          (original.issues.some(masteryMismatch) ? "再在本页重新做掌握评估。核对完成前继续停课。" : "再到排课中心核对限制。")
        : "原周复盘和后续安排已核对。");
      await loadForm(undefined, original.issues.length ? sent.startDate : "", true);
      await loadProgress();
      return;
    }
    const current = original.weeks.at(-1)!;
    setReceipt({ start: form.start, segment: form.segment, week: form.week, version: original.version,
      product: form.product, templateHash: data.templateHash, returnDue: original.returnDue,
      destination: original.historical ? { start: current.start, week: current.week,
        attempt: sent.next === "repeat" && form.training && !("afterMax" in form.training) ? original.currentAttempt : undefined } : undefined,
      keepTraining: retainedHints || sent.next === "advance" && !!form.training && !("afterMax" in form.training) && form.training.next === "afterMax",
      checkEnd: segmentEnd && (!original.calendar?.paused || original.pauseNeedsEnd === true),
      goalReverted, restricted: !!original.changeRequired || !!original.saved?.record.symptoms || !!original.issues.length, paused: !!original.calendar?.paused });
  };

  const recheck = async () => {
    if (!submitted || saving.current) return;
    saving.current = true;
    setBusy(true);
    const token = ++request.current;
    try { await verify(submitted.draft, token, submitted.revision); }
    catch (e) { if (token === request.current) setError(formatApiError(e)); }
    finally { saving.current = false; setBusy(false); }
  };
  const save = async (onlyReview = false) => {
    if (!form || !draft || !ready || busy || saving.current) return;
    if (!endOnly && segmentEnd && originalSaved && next === "end" && onCheckNextSegment) {
      // 原周没有更改，直接查看最新的评估或下一段，不生成重复的复盘版本。
      onCheckNextSegment();
      return;
    }
    saving.current = true;
    const token = ++request.current;
    setBusy(true);
    setError(null);
    setNotice(null);
    setCheckLimits(false);
    acknowledged.current = false;
    let writing = false;
    // 联办只有与对应预览匹配的确认按钮能提交。选择「只更正」另取只读预览。
    const submittedPreview = onlyReview ? null : preview;
    const sent: ReviewSubmission = submittedPreview?.withdrawal ? { ...draft, undoNextSegment: true } : draft;
    try {
      const url = `/api/profiles/${profile.id}/reviews`;
      if (data?.saved && !submittedPreview) {
        const readPreview = (joint: boolean) => apiRequest<{ ok: boolean; preview: Preview }>(url, {
          method: "POST", grantId: profile.grantId, signal: AbortSignal.timeout(20000),
          body: { ...draft, preview: true, ...(joint && { undoNextSegment: true }) },
        });
        const joint = !!cross && !cross.blocked && !onlyReview;
        let unaffected = false;
        const result = await readPreview(joint).catch(e => {
          if (!joint || repairing || !(e instanceof ApiError) || e.code !== "CROSS_SEGMENT_UNCHANGED") throw e;
          unaffected = true;
          return readPreview(false);
        });
        if (token !== request.current) return;
        if (result?.ok !== true || !validPreview(result.preview) ||
            (cross && !result.preview.requiresConfirmation) ||
            (joint && !unaffected ? !validWithdrawal(data, result.preview.withdrawal, result.preview.endRevision)
              : result.preview.withdrawal !== undefined || (endOnly && !cross && !result.preview.endRevision))) {
          setError(repairing ? "已保存的复盘仍在。无法核对段末变更，请重新预览。" :
            "无法核对更正预览，尚未保存。请重新预览。");
          return;
        }
        if (result.preview.requiresConfirmation) {
          setPending({ key, preview: result.preview, unaffected });
          return;
        }
      }
      writing = true;
      const res = await apiRequest<{ goalReverted?: string | null; preview: Preview }>(url, {
        method: "POST", grantId: profile.grantId, signal: AbortSignal.timeout(20000), body: { ...sent, confirmation: submittedPreview?.confirmation },
      });
      if (token !== request.current) return;
      if (!savedDocument(res, draft.expectedVersion) || !validPreview(res.preview) ||
          submittedPreview && (res.preview.confirmation !== submittedPreview.confirmation ||
            res.preview.endRevision?.operationId !== submittedPreview.endRevision?.operationId ||
            (sent.undoNextSegment ? !data || !validWithdrawal(data, res.preview.withdrawal, res.preview.endRevision)
              : res.preview.withdrawal !== undefined))) throw new Error("缺少有效保存回执");
      if (simple || trainingReceipt || cross || submittedPreview?.endRevision) {
        // 保存成功也要从原周取回事实。取回失败仅开放重读，不能重新生成一份复盘。
        acknowledged.current = true;
        setSubmitted({ draft: sent, revision: submittedPreview?.endRevision });
        try { await verify(sent, token, submittedPreview?.endRevision, res.goalReverted); }
        catch (e) {
          if (token === request.current) {
            setUncertain(true);
            setError(formatApiError(e));
          }
        }
        return;
      }
      writing = false;
      const done = changeHold ? "已保存复盘，未推进周次。请先暂停训练，回排课中心核对身体变化的待办。"
        : paused ? "已保存复盘，计划仍在暂停。完成必要的评估后到排课中心核对恢复条件。"
        : next === "save" ? "已保存复盘，未推进周次。请继续完成换版或重开所需的评估。" : next === "advance" ? `已保存第 ${form.week} 周复盘，推到第 ${form.week + 1} 周。到"排课中心"发布这一周的课程。`
        : next === "repeat" ? `已保存第 ${form.week} 周复盘，第 ${form.week} 周重来一次。到"排课中心"重新发布课程。`
        : `已保存第 ${form.week} 周复盘。接着做${form.phase === "稳定" ? "周期末" : "段末"}评估。`;
      setCheckLimits(changeHold);
      setNotice(!changeHold && res.preview.unresolved.length ? "已保存更正。仍有待核记录，继续停课。" :
        draft?.repeatInstead ? (paused ? "已保存更正并撤回未练的安排。计划仍暂停，请到排课中心核对恢复条件。" :
          "已保存更正并撤回未练的安排。请核对重练周，重新发课并同步手机。") : res.goalReverted ? `${done}\n${res.goalReverted}` : done);
      onChanged();
      if (next === "end") onGoAssess(form.phase === "稳定" ? "周期末" : "段末");
      await loadForm(undefined, res.preview.unresolved.length ? form.start : "", true);
      await loadProgress();
    } catch (e) {
      if (token !== request.current) return;
      setPending(null);
      if (writing && (!(e instanceof ApiError) || e.status >= 500 || e.status === 408)) {
        setSubmitted({ draft: sent, revision: submittedPreview?.endRevision });
        setUncertain(true);
        return;
      }
      // 跨日不一定改变档案版本。预览和写入都要停用已失效的联办入口。
      const reason = formatApiError(e);
      if (e instanceof ApiError && (e.status === 409 || e.code.startsWith("CROSS_SEGMENT"))) {
        setReviewVersion(undefined);
        setFormError(repairing && cross ?
          `原周复盘已保存。本次未撤回第 ${cross.segment} 段，请重新读取原周记录。` :
          "保存条件已变化，请重新读取后核对。");
        setError(reason);
        return;
      }
      setError(reason + (repairing ? "\n已保存的复盘仍在。请核对提示后再试。" :
        "\n尚未保存。请核对填写和提示后再试。"));
    } finally {
      saving.current = false;
      setBusy(false);
    }
  };

  const curMove = pf?.moves.find((m) => m.move === move);
  const curRule = pf?.rules.find((r) => r.rule === rule);
  const ruleFields = curRule && curMove ? curRule.fields.filter((f) => curMove.fields.includes(f)) : [];
  const evOptions = !curRule?.evidence ? [] : curRule.evidence === "session" ? pf!.evidence.sessions
    : curRule.evidence === "review" ? pf!.evidence.reviews : curRule.evidence === "assessment" ? pf!.evidence.assessments
    : [...pf!.evidence.sessions, ...pf!.evidence.reviews];
  const useField = ruleFields.length === 1 ? ruleFields[0] : field;

  // 暂停时，进度接口仅返回允许纠正的超限项。不能把另一版表单中的常规进度选项带进来。
  const correction = paused && version === data?.version && pf?.rules.length === 1 && pf.rules[0].rule === "减量";
  const writeProgress = async () => {
    if ((paused && !correction) || stale || !curMove || !curRule || !useField || !to) return;
    setPError(null);
    setPNotice(null);
    try {
      const saved = await apiRequest<{version:number}>(`/api/profiles/${profile.id}/progress-log`, {
        method: "POST",
        body: { expectedVersion: version, entries: [{ date: pDate, move: curMove.move, field: useField, to: Number(to), rule: curRule.rule, ...(evidence ? { evidence } : {}) }] },
      });
      setPNotice(`已照"${curRule.rule}"改了「${curMove.name}」的${FIELD_NAME[useField]}`);
      setRule("");
      setTo("");
      setEvidence("");
      onChanged();
      await loadForm(selfSymptoms === "有" || eventSym, data?.form.start, false, saved.version);
      await loadProgress();
    } catch (e) {
      setPError(formatApiError(e));
    }
  };

  if (formError && !form) return <div {...taskFocus(task, "notice warn")}>
    {formError}
    <button class="btn small" onClick={() => void loadForm(undefined, sourceWeek.current, true)}>重新读取复盘</button>
  </div>;
  if (!form) return <div class="muted">正在按规则算这一周要填什么…</div>;
  // 家庭代管可以查看自己的办理回执，但不能借用本人的自动排课定位。
  const receiptDestination = onSchedule ?? (receipt?.endRevision ? onOpenPlan : undefined);
  if (receipt && receiptDestination) return <>
    <ReviewReceipt profile={profile} saved={receipt} schedule={receiptDestination} onCheckNextSegment={onCheckNextSegment} nextStatus={nextStatus}
      inspect={start => {
        // 点击的那一周读回成功后才离开回执页。失败不能默认跳到别的训练周。
        inspected.current = start;
        setFormError(null);
        void loadForm(undefined, start, true);
        void loadProgress();
      }} />
    {formError && <div class="notice warn" role="alert">未能读取 {inspected.current} 起的复盘。{formError}
      第 {receipt.week} 周复盘已保存。请重试「{receipt.destination && inspected.current === receipt.destination.start
        ? `打开第 ${receipt.destination.week} 周复盘` : "查看原周记录"}」。</div>}
  </>;
  const target = !task?.start || task.start === form.start ? task : undefined;
  const cardio = target?.code === "STEADY_CHECK" && form.sections.some(s => s.id === "cardio");
  const hurt = form.sessions.filter((s) => s.symptoms.length);
  // 阶段 9：培训期那一周（第几遍、掌握评估、放行），和用完次数以后保留提示的周
  const tr = form.training && !("afterMax" in form.training) ? form.training : null;
  const afterMax = form.training && "afterMax" in form.training ? form.training : null;
  const gate = !comparison && tr && tr.mastery !== "掌握" && (!noAdvance || reassess && !correctionDue) && !form.seniorSwitch && !form.pauseGap?.restricted;

  // 代管人也能更正原周。是否可以直接跳转排课，不应决定是否要翻完整份动作选填表。
  const compact = !!cross || (simple || endOnly && !data?.historical) && !paused;
  const activities = reviewActivities(form, calendar, activityDay ?? undefined);
  const activityStarts = activities?.filter(a => a.status === "started") ?? [];
  const startedToday = activityStarts.filter(a => a.today).length;
  const startedEarlier = activityStarts.filter(a => a.past).length;
  const activityEnds = activities?.filter(a => !a.elective && a.status === "skipped").length ?? 0;
  const canKeepReview = (pilotReview || endOnly) && dirty && !uncertain && !awaitingAssessment && !comparison && !differences.length;
  const syncActivities = "请在原手机「今天 → 刷新」同步已有记录，再回到这个标签核对原周。" +
    (canKeepReview ? "如果提示档案有新记录，点「核对原周并保留填写」。" : "");
  const renderFields = (sections: typeof form.sections) =>
    <FormRenderer markFields task={cardio ? target : undefined} sections={sections}
      values={values} onChange={(k, v) => setValues((cur) => ({ ...cur, [k]: v }))} />;
  const extra = form.sections.filter(section => section.id === "moves");
  const foldMoves = trainingReceipt && extra.length > 0 && extra.every(s => s.fields.every(f => !f.required));
  const hasMoves = extra.some(s => s.fields.some(f => values[f.key] !== undefined && values[f.key] !== ""));
  const missingMoves = missing.filter(f => f.key.startsWith("moves.")).length;
  const counts = form.sections.filter(section => section.id === "week")
    .map(section => ({ ...section, title: "最低可行训练", fields: section.fields.filter(f => f.key === "minimumTrainings") }))
    .filter(section => section.fields.length);
  const countLabel = trainings === undefined ? "训练次数未填" : missing.some(field => field.key === "trainings")
    ? "请核对训练次数" : `本次复盘记 ${trainings} 次`;
  const direction = next === "advance" ? `进入第 ${form.week + 1} 周` :
    next === "repeat" ? `重练第 ${form.week} 周` : "";
  const actionText = !simple && !trainingReceipt ? "保存复盘"
    : next === "end" ? originalSaved ? "核对段末和下一段" : checkBeforeEnd || noAdvance ? "保存并核对限制" : "保存并做段末评估"
    : direction ? (originalSaved ? "确认" : "保存并") + direction : next === "save" ? "只保存本周复盘" : "保存复盘";
  const directionTitle = endOnly ? "核对本周复盘与段末结论" : segmentEnd ? "本周保存后做什么" : returnDue ? "核对原周复盘" : "下一周怎么走";
  const saveOnly = segmentEnd ? "只保存本周" : "暂不安排下一周";

  return (
    <div class="stack review-page" style={{ gap: "18px" }}>
      {notice && <div class="banner ok stack" role="status" ref={savedNotice} tabIndex={-1} style={{ whiteSpace: "pre-wrap" }}>
        <span>{notice}</span>
        {checkLimits && (onSchedule || onOpenPlan) && <div><button class="btn" disabled={busy} onClick={() => (onSchedule ?? onOpenPlan)?.()}>查看剩余限制</button></div>}
      </div>}
      {comparison && <PreviousEdits draft={comparison} discard={() => {
        if (!window.confirm("放弃原周未保存的填写？已保存的记录不会改变。")) return;
        if (transfer) delete transfer.draft;
        setComparison(undefined);
        setReturnNote("已放弃本页草稿。");
      }}/>}
      {data && crossActive && !uncertain && !comparison && !awaitingAssessment && !differences.length &&
        <CrossSegmentReview data={data} task={target} code={profile.code} preview={preview}
          ready={ready} repairing={repairing} reviewChanged={!originalSaved} unaffected={!!pending?.unaffected}
          symptoms={symptoms} missing={missing[0]?.label} busy={busy}
          locate={() => locate()} submit={onlyReview => void save(onlyReview)} cancel={() => setPending(null)} />}
      {data && !latestRead && <ReviewHistory task={cardio || crossActive ? undefined : target} data={data} compact={crossActive}
        canReassess={!!gate && tr?.mastery === "没掌握" && !tooEarly && !awaitingAssessment}
        busy={busy || uncertain || !!awaitingAssessment || !!comparison} select={start => {
        if ((hasInput || differences.length) && !window.confirm("换周会丢失本页未保存的修改。确定换周？")) return;
        setNotice(null); void loadForm(undefined, start, true);
      }} />}
      {(uncertain || formError || stale || error) && <div class="stack" ref={feedback} tabIndex={-1}>
        {uncertain && <div class="notice warn" role="alert">
          {submitted?.draft.undoNextSegment ? repairing
            ? "已保存的复盘更正仍在。段末结论和第 " + cross?.segment + " 段撤回结果待核对。"
            : "复盘更正、段末结论和撤回结果待核对。已经收到的记录保留。"
            : acknowledged.current ? "已收到保存回执，原周结果尚待核对。" : "还不能确认复盘是否已保存。"}
          草稿已保留，请先核对 {form.start} 起这一周，不要重复提交。
          <button class="btn" disabled={busy} onClick={() => void recheck()}>
            {submitted?.draft.undoNextSegment ? "核对办理结果" : submitted?.revision ? "核对保存结果" : "重新核对原周"}
          </button>
        </div>}
        {latestRead && submitted && <ReviewHistory data={latestRead} busy select={() => {}}
          compare={{ record: submitted.draft.reviewJson, md: submitted.draft.reviewMd }} />}
        {(formError || stale) && <div class="notice warn">{formError || "档案有新记录。请重新读取后核对本周内容。"}
          {awaitingAssessment ? <button class="btn" disabled={busy} onClick={() =>
            void loadForm(undefined, String(awaitingAssessment.record.start), true)}>重新读取原周记录</button> :
          comparison ? <span>请先对照原周草稿。</span> : <div class="row">
            {canKeepReview && <button class="btn" disabled={busy} onClick={async () => {
              const keep = captureDraft();
              if (!keep) return;
              setBusy(true);
              try { await loadForm(undefined, form.start, true, undefined, keep); }
              finally { setBusy(false); }
            }}>核对原周并保留填写</button>}
            <button class="btn" disabled={busy} onClick={() => {
              if ((uncertain || hasInput || differences.length) && !window.confirm("放弃本页未保存或未核实的填写，重新读取原周记录？")) return;
              void loadForm(undefined, form.start, true);
            }}>{repairing && !hasInput ? "重新读取原周记录" : "重新读取并放弃本地草稿"}</button>
          </div>}
        </div>}
        {error && <div class="banner danger" role="alert" style={{ whiteSpace: "pre-wrap" }}>{error}</div>}
      </div>}
      {form.seniorSwitch && <div class="notice warn">已满 65 岁，停止旧课。按实际完成情况保存本周复盘，然后在上方“换场地或年龄段”中办理跨龄。不要补测旧版项目。</div>}
      {!data?.historical && !compact && (!trainingReceipt || form.symptomsLocked) && <DayPanel key={profile.id + ":" + profile.version} id={profile.id} readOnly={!!awaitingAssessment || !!comparison} reloading={busy || uncertain} onChanged={() => { onChanged(); void loadForm(selfSymptoms === "有" || eventSym); void loadProgress(); }} />}
      <div class="page-head">
        <div>
          <div class="crumb">评估与复盘 · {profile.code} · {form.product}</div>
          <div class="row" style={{ gap: "12px" }}>
            <h1>第 {form.segment} 段第 {form.week} 周复盘</h1>
            {tr && <span class="chip solid" style={{ fontSize: "14px", padding: "4px 12px" }}>培训期 · 第 {tr.attempt} 遍</span>}
            {afterMax && <span class="chip info" style={{ fontSize: "14px", padding: "4px 12px" }}>保留培训期提示</span>}
          </div>
          <div class="muted num">{form.start} — {form.end}</div>
          {(simple || trainingReceipt) && <p class="muted">请先同步用过的设备。保存复盘不会发布课程。</p>}
        </div>
      </div>

      {returnNote && <div class="notice plain" ref={restored} role="status" tabIndex={-1}>
        {returnNote}{data?.saved ? dirty ? "原复盘已保存，另有修改未保存。" : "原复盘已保存。" : "复盘还没保存。"}
        {!differences.length && !awaitingAssessment && !form.symptomsLocked && resumeAt &&
          <div><button type="button" class="btn small" onClick={() => locate(resumeAt)}>接着填写</button></div>}
      </div>}
      {!returnNote && data?.saved && dirty && <span role="status">原复盘已保存，另有修改未保存。</span>}
      {!!differences.length && <section class="notice warn stack" role="alert">
        <strong>以下内容在别处也改过。{awaitingAssessment ? "请先核实掌握评估。" : "请逐项选要保留的内容。选好后仍需保存。"}</strong>
        {differences.map(d => <div key={d.key} style={{ overflowWrap:"anywhere", whiteSpace:"pre-wrap" }}>
          <strong>{d.label}</strong><p>本页填写 · {d.local}</p><p>最新记录 · {d.latest}</p>
          {!awaitingAssessment && <div class="row">
            <button type="button" class="btn small" aria-label={d.label + "，用最新记录"} onClick={() =>
              setDifferences(items => items.filter(x => x.key !== d.key))}>用最新记录</button>
            <button type="button" class="btn small" aria-label={d.label + "，使用本页填写"} onClick={() => {
              if (d.key === "md") { setMd(String(d.localValue)); setNewText(!!d.newText); }
              else setValues(v => ({ ...v, [d.key]: d.localValue }));
              setDifferences(items => items.filter(x => x.key !== d.key));
            }}>使用本页填写</button>
          </div>}
        </div>)}
      </section>}
      {awaitingAssessment && <div class="notice warn stack">
        <strong>掌握评估待核实，原周仅供核对</strong>
        <span>请保留当前页，联网后再查评估记录。已保存的内容不会重复提交。</span>
        <button type="button" class="btn" onClick={() => onGoAssess("培训")}>继续核对评估</button>
      </div>}
      {masteryWeek && activityDay === null && !stale && !formError && !activities?.length &&
        <div class="notice warn" role="status">未能核对档案日期，联网后切回这个标签页重试。已填写的内容仍在。</div>}
      {returnDue && onOpenPlan && !awaitingAssessment && <section class="notice plain stack" aria-label="原周已结束">
        <strong>上次训练周已结束</strong>
        <span>原训练周为 {form.start} 至 {form.end}，之后的七天也已过去。请到排课中心核对原周和恢复日期，无需补填中间的空白周。</span>
        {returnRecord ? <div class="stack">
          <span>原周结束后的练习另计。按已保存的原文和数字重新核对，不会推进或改变其他限制。</span>
          {!preview && <div><button class="btn primary" disabled={busy || !ready} onClick={() => void save()}>按原记录重新核对</button></div>}
        </div> : <div><button type="button" class="btn primary" disabled={busy || uncertain || stale} onClick={onOpenPlan}>去排课中心恢复训练</button></div>}
        <span>{originalSaved ? "已保存的复盘不用重填。" : "已在这里填写？先在下方只保存原周复盘，再继续恢复。"}</span>
      </section>}
      {gate && !awaitingAssessment && <section class="section stack">
        {tooEarly ? <span>{form.end} 起再核对能否评估。可先查看原周记录。</span> : <>
          <div class="row">
            <button type="button" class="btn primary" disabled={busy || uncertain || stale || !!differences.length}
              onClick={() => onGoAssess("培训")}>{tr.mastery === "没掌握" ? "重新做掌握评估" : "去做掌握评估"}</button>
            {!awaitingReassessment && !(returnDue && originalSaved) && <button type="button" class="btn" disabled={busy || uncertain || !!differences.length}
              onClick={() => locate(originalSaved ? "next" : "trainings")}>{originalSaved ? "去选下一步" : "先填本周复盘"}</button>}
          </div>
          <span>{reassess ? "请先核对补传的变化，再重新做掌握评估。" : tr.next === "afterMax" ? "这一遍仍未掌握时，按原规则保留培训提示。" :
            "掌握后才可进入第 2 周。暂时不做按未掌握处理。"}{originalSaved ? "本周复盘已保存，不用重填。" : "往返时保留本页填写。"}</span>
        </>}
      </section>}
      {paused && pNotice && <div class="banner ok">{pNotice}。计划仍暂停，请核对其余限制。</div>}
      {paused && <div class="banner info">
        <strong>训练计划已暂停</strong>
        <span>可按实际记录办理到期复盘和评估。暂停期间保留进度，恢复时再核对中断和下一周安排。</span>
        {endOnly ? <span>核对段末结论不会自动恢复训练。</span> :
        segmentEnd && !originalSaved && data?.today && data.today > form.end ? <span>请先按实际情况保存第 4 周复盘，保存后会提示下一步。</span>
        : data?.pauseNeedsEnd ? <>
          <span>第 4 周已保存。核对段末和下一段后，再到「排课 → 恢复计划」。</span>
          {onCheckNextSegment && <div><button class="btn small" disabled={busy || uncertain || stale} onClick={onCheckNextSegment}>核对段末和下一段</button></div>}
        </> : onOpenPlan && <div><button class="btn small" onClick={onOpenPlan}>到排课中心核对恢复条件</button></div>}
      </div>}
      {afterMax && (
        <div class="tr-refer" role="note">
          <strong>这一段第 1 周练了 {afterMax.attempt} 遍还没掌握，照规则进了后面几周{afterMax.refer ? `：建议${afterMax.refer.startsWith("告诉") ? "" : "找"}${afterMax.refer}` : ""}</strong>
          <span>这一段剩下的课保留开头的呼吸练习、全程领"呼、吸"、每个动作第一组之前讲解，不再做掌握评估。</span>
        </div>
      )}
      {form.symptomsLocked && (!crossActive || uncertain) && (
        <div class="notice danger" role="alert">
          {!hurt.length && "当天状态或其他运动写了不适"}{hurt.map((s) => `${s.date.slice(5)} 的练习记录写了${s.symptoms.join("、")}`).join("；")}：这一周按"有不适"复盘，不能推到下一周，个人进度只能往下调。
          {emergencyFor(form.age)} 安全后按成品要求核对原周，头晕站不稳要就医。
        </div>
      )}

      {repairing && !cross && !preview && !uncertain && <div class="section stack">
        <strong>本周复盘已保存，不用重填。</strong>
        <span>用已保存的记录核对原段末评估。预览后再决定是否确认。</span>
        <div><button class="btn primary big" disabled={busy || !ready} onClick={() => void save()}>核对段末结论</button></div>
      </div>}
      <fieldset disabled={busy || uncertain || !!awaitingAssessment || !!differences.length || !!comparison} class="review-fields" ref={inputRef} onFocusIn={e => {
        if (e.target instanceof HTMLElement) lastField.current = e.target.closest<HTMLElement>("[data-review-field]")?.dataset.reviewField;
      }}>
      <div class="two-col">
        <div class="main">
          <section class="section">
            <h2>{!activities && compact && form.sessions.length ? "按记录核得 " + form.minTrainings + " 次训练" : "这一周的练习记录"} <span class="muted">{activities ? "主课记录" : "手机回传"} {form.sessions.length} 条</span></h2>
            {compact && <div class="sub">{form.sessions.length
              ? "同日同课的拆分记录合计一次。部分练习也可能计入训练次数，全部跳过不计。"
              : activities && calendar?.recoveryCompleted ? "还没收到主课记录。独立活动单独核对，没带手机练的主课可补充实际次数。"
              : "尚未取到这周的练习记录。用过手机请先同步，没带手机练的可补充实际次数。"}</div>}
            {compact && <div class="review-days" aria-label={activities ? "这七天收到的主课记录" : "这七天收到的记录"}>
              {Array.from({length: 7}, (_, i) => {
                const d = addDays(form.start, i);
                const records = form.sessions.filter(session => session.date === d);
                return <span key={d} class={records.length ? "has-record" : ""}><b>{d.slice(5).replace("-", "/")}</b>
                  {records.some(row => row.symptoms.length) ? "有不适" : records.length ? records.length + " 条" : "—"}</span>;
              })}
            </div>}
            {calendar?.managed && activities && !stale && !formError && <div class="banner info" role="region" aria-label="主课与独立活动">
              {activityDay === null && <div class="notice warn" role="status">
                未能核对最新记录{masteryWeek ? "和档案日期" : ""}，以下是上次读取的结果。联网后切回这个标签页重试。
              </div>}
              <strong>主课安排 {calendar.formal} 节 · 按记录核得 {form.minTrainings} 次训练</strong>
              {!!calendar.electiveCount && <strong>恢复选修 {calendar.electiveCount} 节 · 已收到完成记录 {calendar.electiveCompleted} 节，不补主课，不重复计习惯。</strong>}
              <span>独立活动安排 {calendar.recovery - (calendar.electiveCount ?? 0)} 项 · 已收到完成记录 {calendar.recoveryCompleted - (calendar.electiveCompleted ?? 0)} 项
                {activityEnds > 0 && <> · 已结束未计 {activityEnds} 项</>}</span>
              {startedToday > 0 && <strong>今天有 {startedToday} 项已开始，结果待核对。请回原手机「今天」查看这次活动。</strong>}
              {startedEarlier > 0 && <strong>往日有 {startedEarlier} 项已开始，结果待核对。{syncActivities}仍无法核实的活动暂不记完成。不用重做，也不要记到今天。</strong>}
              {activityStarts.length > startedToday + startedEarlier &&
                <span>请按原日期核对已开始活动的结果。</span>}
              {!activities.length && calendar.recovery > 0 && <span>本次只核到合计，具体时段请在原手机核对。</span>}
              {!!activities.length &&
                <details class="review-activities" key={form.start}>
                  <summary>按日期核对已发布的活动</summary>
                  {activities.map(item => <div class="row-between" key={item.key}>
                    <span>{item.when}　{item.name}</span>
                    <span class={item.status === "started" ? "tag warn" : "tag"}>{item.state}</span>
                  </div>)}
                  <p>只列原周已发布的安排。{!startedEarlier && <>若已做过但尚未核实，{syncActivities}不用重做。</>}</p>
                </details>}
              <span>独立活动、热身和整理不算主课。只设提醒或试听不算完成。</span>
              <span>习惯按天填。只走午间不算晚餐后散步。晚餐后正念散步可兼顾散步和冥想，每项同日最多算一天。</span>
              {!paused && !data?.historical && trainings === 0 && <span>本周没有正式训练时，建议先保留当前进度，再按复盘结果选择下一步。</span>}
            </div>}
            {calendar?.managed && !activities && <div class="banner info">
              <strong>这个训练周的安排和记录</strong>
              <span>正式课安排 {calendar.formal} 次，有正式训练记录 {calendar.completed} 天</span>
              {!!calendar.electiveCount && <span>恢复选修 {calendar.electiveCount} 节，记录完成 {calendar.electiveCompleted} 节。</span>}
              <span>独立恢复安排 {calendar.recovery - (calendar.electiveCount ?? 0)} 次，记录完成 {calendar.recoveryCompleted - (calendar.electiveCompleted ?? 0)} 次。次数不能直接折算为习惯达标天数。</span>
              <span>下面只填实际正式训练。单做热身、拉伸或恢复不计训练，没有正式训练就填 0。</span>
              {!paused && !data?.historical && trainings === 0 && <span>本周没有正式训练时，建议先保留当前进度，再按复盘结果选择下一步。</span>}
            </div>}
            {!compact && form.sessions.length === 0 && <div class="notice plain">这一周手机没有传回{activities ? "主课" : "练习"}记录。没带手机练的，下面照实填次数。</div>}
            <OptionalSection label={compact ? countLabel + " · 看记录或补充实际次数" : undefined}>
            {form.sessions.map((s, i) => (
              <div key={i} class={`rec ${s.symptoms.length ? "hurt" : ""}`}>
                <div class="row-between">
                  <strong>{s.course || "待核对的课程"} · {s.date.slice(5)}</strong>
                  <span class="row">
                    {s.symptoms.length ? s.symptoms.map((x) => <span key={x} class="tag danger">{x}</span>) : <span class="tag ok">无不适</span>}
                    {s.feeling && <span class="tag">整体：{s.feeling}</span>}
                    {s.half && <span class="tag warn">半量课</span>}
                    {(s.edited || s.variant) && <span class="tag warn">已调整，不作加量依据</span>}
                  </span>
                </div>
                <div class="items">
                  {s.items.map((it) => (
                    <span key={it.exercise}>{it.name} {it.setsDone}/{it.setsPlanned} 组{it.feel ? ` · ${it.feel}` : ""}{it.spare !== undefined ? ` · 还能做 ${it.spare} 下` : ""}{it.reverted ? " · 当场退回" : ""}</span>
                  ))}
                </div>
              </div>
            ))}
              <label class="field2" data-review-field="trainings" for="rv-tr" style={{ width: "220px" }}>
                这一周练了几次
                <input id="rv-tr" type="number" min={floor} max={14} value={trainings ?? ""}
                  onInput={(e) => { const v = (e.target as HTMLInputElement).value; setValues((c) => ({ ...c, trainings: v === "" ? undefined : Number(v) })); }} />
                <span class="hint">按实际情况补充，不能低于记录核得的 {form.minTrainings} 次。热身、整理和独立恢复不计正式训练。</span>
              </label>
              {renderFields(counts)}
              {floor > form.minTrainings && (trainings === undefined || trainings < floor) &&
                <span role="alert">{floor > 14 ? "请核对补充的最低可行次数，合计超过了 14 次。" :
                  `补充的最低可行次数不能抵掉其他记录。总次数至少要填 ${floor} 次，请按实际情况核对两项。`}</span>}
            </OptionalSection>
          </section>

          <section class="section">
              <div class="field2" data-review-field="symptoms">
                有没有疼痛、头晕、胸闷
                {form.symptomsLocked ? (
                  <span class="row"><span class="tag danger" style={{ fontSize: "15px", padding: "8px 14px" }}>有 · 记录里写了，不能取消</span></span>
                ) : (
                  <Pills label="有没有疼痛、头晕、胸闷" value={selfSymptoms} tone={{ 有: "danger" }}
                    options={[{ value: "没有", label: "没有" }, { value: "有", label: "有" }]} onChange={(v) => {
                      if (v === "有" && next === "advance") setNext("");
                      setSelfSymptoms(v as "有" | "没有");
                    }} />
                )}
                {selfSymptoms === "有" && !form.symptomsLocked && !crossActive &&
                  <div class="notice danger" role="alert">{emergencyFor(form.age)} 安全后再记录。</div>}
              </div>
          </section>

          {renderFields(form.sections.filter(s => s.id !== "week" && s.id !== "moves"))}

          <OptionalSection label={compact || endOnly ? "动作表现和复盘正文 · 选填" : undefined}>
          <OptionalSection key={form.start} label={foldMoves ? "动作表现 · 选填" +
            (missingMoves ? "，还需核对 " + missingMoves + " 项" : hasMoves ? "，已填写" : "") : undefined}
            expanded={foldMoves && hasMoves}>
            {renderFields(extra)}
          </OptionalSection>
          <section class="section">
            <h2>复盘正文</h2>
            <label class="field2" data-review-field="md" for="rv-md">写给自己看的几句：这一周怎么样、下周注意什么
              <textarea id="rv-md" rows={4} value={md} disabled={busy} aria-describedby={newReview ? "rv-hint" : undefined} aria-invalid={!!newReview?.error} onInput={(e) => setMd((e.target as HTMLTextAreaElement).value)} />
            </label>
            {newReview && <>
              <div id="rv-hint" class="muted">可不填。保存时自动添加完整声明。</div>
              <DocumentPreview key={form.start} draft={newReview} />
            </>}
          </section>

          </OptionalSection>

          {crossActive ? <div class="section">
            {countChanged && <p class="notice warn">补传后这周至少练了 {form.minTrainings} 次，请核对实际次数。</p>}
            <button type="button" class="btn" onClick={() => {
              const node = inputRef.current?.closest(".review-page")?.querySelector<HTMLElement>(".cross-review");
              if (node) focusWeekTarget(node);
            }}>回到上方核对更正</button>
          </div> : <section class="section">
            <h2>{directionTitle} {!endOnly && !segmentEnd && !returnDue && <span class="muted">{tr ? "照培训期的放行规则排" : "由服务端照规则排"}</span>}</h2>
            {!changeHold && data?.doctorRequired && !data.historical && <p class="notice warn" role="status">
              请先核对所需的医生同意，再推进周次或增加训练量。可以先保存复盘。
            </p>}
            {changeHold && <p class="notice warn" role="status">
              {newChange && !endOnly && "本周有生病或换药，请先只保存本周复盘。"}
              请暂停训练。{data?.changeRequired === "changeScreen"
                ? "请重新回答全部安全筛查题，再按要求核对医生意见。"
                : "先核对医生意见，再做“身体变化”触发评估和跌倒风险自查，之后重新回答全部安全筛查题，按要求核对医生意见。"}
            </p>}
            {countChanged && <p class="notice warn">补传后这周至少练了 {form.minTrainings} 次。请核对原周实际次数，不要把第八天以后的练习加进来。</p>}
            {endOnly ? <>
              {!preview && (originalSaved ? <p>本段已有段末评估。{endRepair ? endRepair.message : "要更正这周的记录，请先修改上面的内容。"}</p> :
                <p class="notice warn">{correctionDue && "补传记录与原复盘不同。"}更正还没保存。请预览对原段末结论的影响。不会自动开段或解除限制。</p>)}
            </> : <>
            {correctionDue && (trainingReceipt || simple) && <p class="notice warn">补传记录与原复盘不同。{returnDue ?
              "请按实际情况更正原周，再到排课中心核对。" : "选「" + saveOnly + "」可先更正本周，核对后再决定下一步。"}</p>}
            {trainingReceipt && gate && !tooEarly && !awaitingAssessment && <div>
              <button type="button" class="btn small" disabled={stale} onClick={() => onGoAssess("培训")}>返回做掌握评估</button>
            </div>}
            {(trainingReceipt || simple && !paused) && originalSaved && <p>原周复盘已保存。{returnRecord ? "请在上方按原记录重新核对。" : changeHold || returnDue ? "请先到排课中心核对待办。" : reassess ? "请先重新做掌握评估。" : "选好后点下方确认按钮，也可以稍后回来决定。"}</p>}
            {!returnDue && !tooEarly && tr && tr.next === "week2" && !paused && !noAdvance && !form.pauseGap?.restricted &&
              form.next.some(o => o.value === "advance" && o.allowed) && <div class="notice ok">{tr.reason}</div>}
            {paused && !data?.historical && tr?.next === "afterMax" && !noAdvance && form.pauseGap?.trained &&
              !form.pauseGap.restricted && form.next.some(o => o.value === "advance" && o.allowed) && (
              <div class="notice info">
                {data?.saved ? "已保存前七天的复盘。" : "请先保存前七天的复盘。"}
                到“排课中心 → 恢复计划”核对之后的练习。确认后进入第 2 周，保留培训提示。
              </div>
            )}
            {!returnDue && !tooEarly && tr && tr.next === "afterMax" && !noAdvance && !form.pauseGap?.restricted && (
              <div class="tr-refer" role="note">
                <strong>{tr.reason}</strong>
                {tr.refer && <span>建议{tr.refer.startsWith("告诉") ? "" : "找"}{tr.refer}。计划单上也写这一句。</span>}
              </div>
            )}
            <div class="next-opts" data-review-field="next" role="group" aria-label={directionTitle}>
              {!returnDue && !((trainingReceipt || simple && !paused) && originalSaved) && <button type="button" class="next-opt" aria-pressed={next === "save"} onClick={() => setNext("save")}>
                <span class="t">{saveOnly}</span><span class="s">{changeHold ? "先记本周复盘，再核对身体变化" : segmentEnd ? paused ? "计划仍暂停，按保存后的提示继续" : "稍后再办段末评估" : "先记本周复盘，再决定换版、重开或下一周安排"}</span>
              </button>}
              {!paused && !returnDue && !profile.adultPending && !changeHold && form.next.map((o) => (
                <button key={o.value} type="button" class="next-opt" aria-pressed={next === o.value} disabled={tooEarly || reassess || !o.allowed || (o.value === "advance" && noAdvance)}
                  onClick={() => setNext(o.value)}>
                  <span class="t">{compact && o.value === "advance" ? `进入第 ${form.week + 1} 周` :
                    compact && o.value === "repeat" ? `重练第 ${form.week} 周` :
                    segmentEnd && o.value === "end" ? originalSaved ? "核对段末和下一段" :
                      checkBeforeEnd || noAdvance ? "保存并核对限制" : "保存并做段末评估" : o.label}</span>
                  <span class="s">{tooEarly ? form.end + " 起再核对" : o.value === "advance" && eventBlock && !symptoms ? eventBlock
                    : reassess ? correctionDue ? "先更正本周，再重评" : "请先重新做掌握评估"
                    : !o.allowed ? o.reason ?? "这一周有不适：不能往上走"
                    : o.value === "advance" && symptoms ? "这一周有不适：不能往上走"
                    : o.value === "advance" && eventBlock ? eventBlock
                    : o.value === "repeat" ? `从 ${form.nextStart.slice(5)} 开始，照第 ${form.week} 周的量练` : o.value === "advance" ? `从 ${form.nextStart.slice(5)} 开始` : "复盘存好以后接着做"}</span>
                </button>
              ))}
            </div>
            </>}
            {(simple || trainingReceipt) && (symptoms || eventSym) && <p class="muted">按成品要求处理不适。重练不会自动解除训练限制。</p>}
            {canRepeatInstead && retained && <div class="notice warn" role="status">
              原周内已暂停，正式训练为零次，应保留本次培训机会。请核对所有设备，确认后续尚未开练后，在下方预览撤回未练的安排。
            </div>}
            {canRepeatInstead && <label class="check">
              <input type="checkbox" checked={repeatInstead} onChange={e => setRepeatInstead(e.currentTarget.checked)} />
              已核对所有设备和未记录练习，后续尚未开练。预览撤回错误安排并重练
            </label>}
            {preview && <div class="notice warn" role="status" ref={previewBox} tabIndex={-1}>
              <strong>{repairing ? "本次只核对段末结论，不改已保存的复盘。" : "请单独核对这次更正。原文与原值会保留。"}</strong>
              {preview.endRevision && <p>第 {form.segment} 段第 {form.week} 周 · {form.start} 至 {form.end}</p>}
              {preview.changes.map(change => <p>{change}</p>)}
              {preview.endRevision && <>
                <strong>{preview.endRevision.message}</strong>
                {preview.endRevision.changes.some(c => c.from === "添装备" && c.to === "原样") &&
                  <p><strong>这次更正后，不能再按原段末结论进入稳定期。</strong></p>}
                {preview.endRevision.changes.some(c => c.to === "添装备") &&
                  <p>能否进入稳定期，仍需按开段时的条件核对。</p>}
                {preview.endRevision.changes.map((change, i) => <p key={i}>
                  {change.date} 的段末评估 · {change.from} → {change.to}
                </p>)}
                {preview.endRevision.state === "update" && <p>保留原评估和实际测量日期。可在「评估 → 段末」查看原件与修订。</p>}
              </>}
              <p>{!preview.endRevision || preview.retired ? `本次将作废 ${preview.retired} 条课程记录，保存后请同步手机。` : "保存后请回手机「今天」刷新。"}</p>
              {preview.unresolved.length > 0 && <strong>保存后仍需停课</strong>}
              {preview.unresolved.map(i => <p>{masteryMismatch(i) ? "更正原周后，还需重新做掌握评估。" : reviewIssue(i, !!preview.endRevision, data?.weeks)}</p>)}
              <button type="button" class="btn small" onClick={() => setPending(null)}>返回核对</button>
            </div>}
            {reviewVersion === undefined && !formError && !busy && <span role="status">正在核对这周可选的安排…</span>}
            {returnDue && !returnRecord && originalSaved && onOpenPlan && <button class="btn primary" onClick={onOpenPlan}>核对恢复日期</button>}
            {!ready && !((endOnly || returnDue) && originalSaved) && !busy && !uncertain && !formError && !stale && missing.length > 0 &&
              !(awaitingReassessment && missing[0].key === "next") && <div class="row">
              <span class="muted" role="status">{simple ? `还差 ${missing.length} 项，` : `还有 ${missing.length} 项没填：`}{missing.slice(0, 4).map(f => f.label).join("、")}{missing.length > 4 ? "等" : ""}</span>
              <button type="button" class="btn small" onClick={() => locate()}>去第一项未填</button>
            </div>}
            {(!(endOnly || returnDue) || !originalSaved || !!preview) && <div class="row">
              {preview && direction && !data?.historical && <strong>更正后将{direction}</strong>}
              <button class="btn primary big" disabled={busy || !ready} onClick={() => void save()}>{busy ? "正在核对…" : preview ? confirmationLabel(preview.endRevision, repairing) : data?.historical || endOnly ? "预览更正" : actionText}</button>
            </div>}
          </section>}

          {(!paused || correction) && !data?.historical && pf && pf.moves.length > 0 && (
            <OptionalSection label={compact || endOnly ? "查看或调整个人进度" : undefined}>
            <section class="section">
              <h2>个人进度</h2>
              <div class="sub">{paused ? "暂停期间仅列出超出当前范围的项目。请按成品逐项减量，处理后仍需核对恢复条件。" :
                "照成品规则修改难度级、次数、重量。保存时服务端会重放核对。"}</div>
              {pError && <div class="banner danger" role="alert" style={{ whiteSpace: "pre-wrap" }}>{pError}</div>}
              {!paused && pNotice && <div class="banner ok">{pNotice}</div>}
              <div style={{ overflowX: "auto" }}>
                <table class="tbl" style={{ fontSize: "15px" }}>
                  <thead><tr><th>动作</th><th>现在</th><th><span class="sr-only">操作</span></th></tr></thead>
                  <tbody>
                    {pf.moves.map((m) => (
                      <tr key={m.move}>
                        <td><strong>{m.name}</strong></td>
                        <td>{m.fields.map((f) => {
                          const v = m.current[f];
                          if (v === undefined) return `${FIELD_NAME[f]}还没记`;
                          return f === "level" ? `第 ${v} 级${m.levels.find((l) => l.level === v) ? ` · ${m.levels.find((l) => l.level === v)!.name}` : ""}` : `${FIELD_NAME[f]} ${v}`;
                        }).join("；")}</td>
                        <td style={{ textAlign: "right" }}>
                          <button type="button" class="pill" aria-pressed={move === m.move} onClick={() => { setMove(m.move); setRule(""); setTo(""); setEvidence(""); setField(""); }}>改</button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {curMove && (
                <div class="notice plain stack" style={{ gap: "12px" }}>
                  <strong style={{ color: "var(--ink)", fontSize: "16px" }}>改「{curMove.name}」</strong>
                  <div class="pills" role="group" aria-label="照哪条规则改">
                    {pf.rules.filter((r) => r.fields.some((f) => curMove.fields.includes(f))).map((r) => (
                      <button key={r.rule} type="button" class="pill" aria-pressed={rule === r.rule} disabled={symptoms && r.up && r.rule !== "找级"}
                        onClick={() => { setRule(r.rule); setEvidence(""); }}>{r.rule}</button>
                    ))}
                  </div>
                  {symptoms && !paused && <div class="muted">这一周有不适：只能往下调（减量、退回、找级降一级）</div>}
                  {curRule && <div style={{ color: "var(--ink)" }}>{curRule.when}</div>}
                  {curRule && (
                    <div class="row" style={{ gap: "16px", alignItems: "flex-end" }}>
                      {ruleFields.length > 1 && (
                        <div class="field2">改哪一项
                          <Pills label="改哪一项" value={field} options={ruleFields.map((f) => ({ value: f, label: FIELD_NAME[f] }))} onChange={(v) => setField(v as "level" | "reps" | "weight")} />
                        </div>
                      )}
                      {useField === "level" ? (
                        <label class="field2" for="pg-to" style={{ width: "260px" }}>改成
                          <select id="pg-to" value={to} onChange={(e) => setTo((e.target as HTMLSelectElement).value)}>
                            <option value="">请选择</option>
                            {curMove.levels.map((l) => <option key={l.level} value={String(l.level)}>第 {l.level} 级 · {l.name}</option>)}
                          </select>
                        </label>
                      ) : useField ? (
                        <label class="field2" for="pg-to" style={{ width: "200px" }}>改成（{FIELD_NAME[useField]}）
                          <input id="pg-to" type="number" min={0} step={useField === "weight" ? 0.5 : 1} value={to} onInput={(e) => setTo((e.target as HTMLInputElement).value)} />
                        </label>
                      ) : null}
                      <label class="field2" for="pg-date" style={{ width: "180px" }}>哪天改的
                        <input id="pg-date" type="date" value={pDate} onInput={(e) => setPDate((e.target as HTMLInputElement).value)} />
                      </label>
                      {evOptions.length > 0 && (
                        <label class="field2" for="pg-ev" style={{ flex: "1 1 260px" }}>依据
                          <select id="pg-ev" value={evidence} onChange={(e) => setEvidence((e.target as HTMLSelectElement).value)}>
                            <option value="">请选择</option>
                            {evOptions.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                          </select>
                        </label>
                      )}
                      {curRule.evidence && evOptions.length === 0 && <span class="muted">还没有能当依据的记录</span>}
                      <button type="button" class="btn primary" disabled={!useField || !to || !pDate || (!!curRule.evidence && !evidence)} onClick={() => void writeProgress()}>照规则核对后写入</button>
                    </div>
                  )}
                </div>
              )}
            </section>
            </OptionalSection>
          )}
        </div>

        <aside class="side">
          {tr && (
            <section class="section tr-side">
              <div class="row" style={{ gap: "10px", flexWrap: "nowrap" }}>
                <span class="tr-side-icon" aria-hidden="true">
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12h3l3-7 4 14 3-7h5"></path></svg>
                </span>
                <div>
                  <div style={{ fontSize: "16px", fontWeight: 700 }}>这一周是培训期（第 {tr.attempt} 遍）</div>
                  <div class="muted">通常最多练 {1 + tr.maxRepeats} 遍，有不适时按原规则重练。</div>
                </div>
              </div>
              <ol class="tr-passes" aria-label="第 1 周练了几遍">
                {tr.passes.map((p) => {
                  const now = p.attempt === tr.attempt;
                  return (
                    <li key={p.attempt}>
                      <span class={`dot ${now ? "now" : "done"}`}>{p.attempt}</span>
                      <span class="num" style={{ flex: 1, minWidth: 0 }}>{p.start.slice(5)} — {p.end.slice(5)}{now ? " · 这一周" : ""}</span>
                      <span class={`chip ${p.mastery === "掌握" ? "required" : now && p.mastery === "没做" ? "solid" : "choose"}`}>{p.mastery === "没做" ? (now ? "还没评估" : "没做评估") : p.mastery}</span>
                    </li>
                  );
                })}
                {Array.from({ length: Math.max(0, 1 + tr.maxRepeats - tr.passes.length) }, (_, k) => (
                  <li key={`left${k}`}>
                    <span class="dot left">{tr.passes.length + k + 1}</span>
                    <span class="muted" style={{ flex: 1 }}>{k === 0 ? `还剩 ${1 + tr.maxRepeats - tr.passes.length} 遍` : ""}</span>
                  </li>
                ))}
              </ol>
              <div class="tr-rules">
                <span>本周有不适时先按成品处理，即使已掌握也不能推进。</span>
                <span>没有不适且允许推进时，掌握后可选第 2 周。没有掌握或未做评估时按下方可选方向办理。</span>
              </div>
            </section>
          )}
          {/* 设计稿"网页 · 周复盘与个人进度"的侧栏：这一周的计划、有氧、计划单、保存以后从哪天开始 */}
          <section class="section">
            <h2>这一周的计划</h2>
            <div style={{ fontSize: "15px" }}>
              {form.phase === "稳定" ? "稳定期" : "起始期"}第 {form.segment} 段 · {form.type}段{form.perWeek ? ` · 每周 ${form.perWeek} 练` : ""}
            </div>
            {form.cardio.map((l, i) => <div key={i} class="muted" style={{ fontSize: "14px" }}>{l}</div>)}
            {!paused && !data?.historical && !form.seniorSwitch && onOpenPlan && <button type="button" class="btn small" style={{ alignSelf: "flex-start" }} onClick={onOpenPlan}>看这一周的计划单</button>}
            <div class="muted" style={{ fontSize: "14px" }}>
              {returnDue ? "这里只保存原周记录。到排课中心按实际日期核对恢复条件。" : paused ? "复盘保存后仍暂停。恢复时按实际情况重新核对。" : endOnly ? "本段已有段末评估，更正不会自动开下一段。" : next === "advance" ? `保存以后：第 ${form.week + 1} 周从 ${form.nextStart.slice(5)} 开始；到"排课中心"发布这一周的课程。`
                : next === "repeat" && noAdvance ? `重来的这一周从 ${form.nextStart.slice(5)} 开始。不适记录仍有效，请先按成品要求处理，再到排课中心核对限制。`
                : next === "repeat" ? `重来的这一周从 ${form.nextStart.slice(5)} 开始。保存后到排课中心核对第 ${form.week} 周的安排。`
                : next === "end" ? `复盘后核对${form.phase === "稳定" ? "周期末" : "段末"}评估。可选日期以开段时的核对结果为准。`
                : segmentEnd ? "第 4 周复盘保存后可核对段末。开下一段时再选开始日期。" : "选了下一周怎么走，这里写从哪天开始"}
            </div>
          </section>
        </aside>
      </div>
      </fieldset>
      {!data?.historical && (compact || trainingReceipt && !form.symptomsLocked) && <DayPanel key={profile.id + ":" + profile.version} id={profile.id} readOnly={!!awaitingAssessment || !!comparison} reloading={busy || uncertain}
        onChanged={() => { onChanged(); void loadForm(selfSymptoms === "有" || eventSym); void loadProgress(); }} />}
    </div>
  );
}

