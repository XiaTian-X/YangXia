// 周复盘与个人进度（设计稿"网页 · 周复盘与个人进度"）：要填什么、下一周能怎么走由核心 reviewForm 给；
// 训练次数、不适从这一周的练习记录带入，有不适锁定、不能推周；下一周由服务端排。
// 个人进度照核心 progressForm 选动作、规则、依据，写入后服务端重放核对，不合规则的拒。
import type { ComponentChildren } from "preact";
import "./review-handoff.css";
import { ReviewReceipt, type SavedWeek } from "./ReviewReceipt.tsx";
import { reviewMatch, type ReviewHandoff, type ReviewSubmission } from "./review-handoff.ts";
import { focusWeekTarget } from "./week-planning.ts";
import { ReviewHistory } from "./ReviewHistory.tsx";
import { DayPanel } from "./DayPanel.tsx";
import { addDays, fieldVisible, dateInZone, advanceBlockedBy, buildReviewRecord, reviewValues, partialMoveFields, type NextChoice, type ProgressForm, type ReviewForm } from "@yangxia/course-core";
import { useEffect, useRef, useState } from "preact/hooks";
import { FormRenderer, type FormValues } from "../components/FormRenderer.tsx";
import { DocumentPreview } from "../components/DocumentPreview.tsx";
import { Pills } from "../components/Pills.tsx";
import { taskFocus, type ScheduleTask } from "../components/ScheduleTask.tsx";
import { ApiError, apiRequest, formatApiError } from "../lib/api.ts";
import { newDocumentDraft, savedDocument } from "../lib/document-draft.ts";
import type { ProfileSummary, ProgressFormResponse, ReviewFormResponse } from "../types.ts";

const FIELD_NAME: Record<string, string> = { level: "难度级", reps: "次数", weight: "重量（公斤）" };

type Preview = { changes: string[]; unresolved: { path: string; message: string }[]; confirmation: string; requiresConfirmation: boolean; retired: number };
function validPreview(p: Preview | undefined): p is Preview {
  return !!p && Array.isArray(p.changes) && p.changes.every(c => typeof c === "string") &&
    Array.isArray(p.unresolved) && p.unresolved.every(i => typeof i?.path === "string" && typeof i?.message === "string") &&
    typeof p.confirmation === "string" && !!p.confirmation.trim() && typeof p.requiresConfirmation === "boolean" && Number.isInteger(p.retired);
}

function OptionalSection({ label, children }: { label?: string; children: ComponentChildren }) {
  return label ? <details class="section review-extra">
    <summary>{label}</summary>
    <div class="stack">{children}</div>
  </details> : <>{children}</>;
}

export function ReviewPanel({ profile, onChanged, onGoAssess, onOpenPlan, onSchedule, task }: {
  profile: ProfileSummary;
  task?: ScheduleTask;
  onChanged: () => void;
  onGoAssess: (kind: "段末" | "周期末" | "培训") => void;
  onOpenPlan?: () => void;
  onSchedule?: (handoff?: ReviewHandoff) => void;
}) {
  const [form, setForm] = useState<ReviewForm | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [values, setValues] = useState<FormValues>({});
  const [selfSymptoms, setSelfSymptoms] = useState<"" | "有" | "没有">("");
  const [md, setMd] = useState("");
  const [next, setNext] = useState<NextChoice | "save" | "">("");
  const [version, setVersion] = useState<number | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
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
  const noAdvance = symptoms || eventSym;

  const [data, setData] = useState<ReviewFormResponse | null>(null);
  const calendar = data?.calendar;
  const paused = !!calendar?.paused;
  // 暂停中第八天以后的记录单列。保留原周真实回答，只处理仍未开始的后续安排。
  const gapEvidence = !!(form?.pauseGap?.restricted || form?.pauseGap?.trained);
  const [repeatInstead, setRepeatInstead] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [receipt, setReceipt] = useState<SavedWeek>();
  const [submitted, setSubmitted] = useState<ReviewSubmission>();
  const inspected = useRef<string>();
  const feedback = useRef<HTMLDivElement>(null);
  // 只定位本次提交或重读的结果。填表时的后台刷新不移动焦点。
  useEffect(() => {
    if (!busy && feedback.current?.isConnected && !feedback.current.closest("[hidden]")) focusWeekTarget(feedback.current);
  }, [busy]);
  const acknowledged = useRef(false);
  const saving = useRef(false);
  // 首次试点只收拢普通本人表单，特殊表单和历史更正保留原有分组、放行判定和确认。
  const simple = !!onSchedule && !!form && !data?.historical && !form.training && !form.seniorSwitch &&
    form.phase === "起始" && (form.age === "a18" || form.age === "a40") && /-(居家|纯徒手)版$/.test(form.product);
  const inputRef = useRef<HTMLFieldSetElement>(null);
  const [pending, setPending] = useState<{ key: string; preview: Preview } | null>(null);
  const [reviewVersion,setReviewVersion] = useState<number>();
  const request=useRef(0);
  const loadForm = async (sym?: boolean, startDate = data?.form.start, reset = false, savedVersion?: number) => {
    const token = ++request.current;
    setReviewVersion(undefined);
    setPending(null);
    try {
      const r = await apiRequest<ReviewFormResponse>(`/api/profiles/${profile.id}/reviews/form`, {
        method: "POST", signal: AbortSignal.timeout(20000), body: { symptoms: sym, startDate: startDate || undefined, focusConflict: !startDate },
      });
      if (token !== request.current) return;
      if (!r?.form || !Array.isArray(r.weeks) || !Array.isArray(r.form.sections) || !Array.isArray(r.form.next) ||
          !Array.isArray(r.form.sessions) || !Number.isInteger(r.version) || startDate && r.form.start !== startDate ||
          !r.weeks.some(w => w.start === r.form.start && w.week === r.form.week && w.n === r.form.segment))
        throw Error("未能核对原训练周，请重新读取。");
      if (!reset && data && (r.version !== (savedVersion ?? data.version) || r.form.start !== data.form.start)) {
        setFormError("档案、手机记录或复盘已更新，请先重新读取，再核对修改。");
        return;
      }
      if (reset) {
        const saved = r.saved?.record;
        setValues(reviewValues(r.form, saved));
        setSelfSymptoms(saved ? saved.symptoms ? "有" : "没有" : "");
        setMd(r.saved?.md ?? "");
        setNext(r.historical || r.form.seniorSwitch || r.calendar?.paused ? "save" : "");
        setRepeatInstead(false);
        setError(null);
      }
      if (reset) {
        setUncertain(false);
        setSubmitted(undefined);
        setReceipt(undefined);
      } else {
        setNext(value => value && value !== "save" && !r.form.next.some(o => o.allowed && o.value === value) ? "" : value);
      }
      setReviewVersion(r.version);
      setData(r);
      setForm(r.form);
      setFormError(null);
    } catch (e) {
      if (token !== request.current) return;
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
    void loadForm(undefined, task?.pending() ? task.start ?? "" : "", true);
    void loadProgress();
    return () => { ++request.current; };
  }, [profile.id]);

  // 手机补传、其他页面变更都不能让旧草稿无声取得新版本。
  const stale = !!data && profile.version > data.version;

  // 自己勾了有没有不适、65 岁以上填了摔倒头晕：下一周能怎么走跟着变（培训期第 1 周有不适一律能重来，表单照这个给）
  useEffect(() => {
    if (!form || form.symptomsLocked || receipt || uncertain || saving.current) return;
    void loadForm(selfSymptoms === "有" || eventSym);
    if ((selfSymptoms === "有" || eventSym) && next === "advance") setNext("");
  }, [selfSymptoms, eventSym]);

  const trainings = typeof values.trainings === "number" ? values.trainings : undefined;
  // 已记录的普通训练不能被新补的最低可行次数抵掉。只核对下限，不代改实填总数。
  const minimum = values.minimumTrainings;
  const recorded = data?.evidence.minimumTrainings ?? 0;
  const floor = (form?.minTrainings ?? 0) + (typeof minimum === "number" && Number.isInteger(minimum) &&
    minimum <= 14 ? Math.max(0, minimum - recorded) : 0);
  const retained = form?.retainedAttempt && trainings === 0;
  const canRepeatInstead = !(paused && profile.adultPending) && data?.historical && !!data.saved && !data.repeatBlocked &&
    (noAdvance || (form?.retainedAttempt ? retained : gapEvidence));
  const newReview = data?.saved ? null : newDocumentDraft(md);
  const missing: { key: string; label: string }[] = [];
  if (form) {
    const partial = new Set(partialMoveFields(form, values).map(f => f.key));
    for (const f of form.sections.flatMap(s => s.fields)) {
      if (f.readonly || !fieldVisible(f, values)) continue;
      if (f.key === "symptoms") {
        if (!form.symptomsLocked && !selfSymptoms) missing.push({ key: "symptoms", label: "本周不适情况" });
        continue;
      }
      const v = values[f.key], spec = f.input;
      const blank = v === undefined || v === "";
      const invalid = !blank && (spec.type === "int" || spec.type === "decimal") &&
        (typeof v !== "number" || !Number.isFinite(v) || v < spec.min || (spec.max !== undefined && v > spec.max) ||
          spec.type === "int" && !Number.isInteger(v) || f.key === "trainings" && v < floor);
      const recordedMinimum = f.key === "minimumTrainings" && spec.type === "int" && spec.min > 0;
      if ((blank && (f.required || recordedMinimum || partial.has(f.key))) || invalid) missing.push({ key: f.key,
        label: f.key.startsWith("habits.") ? f.key.slice(7) + "天数" : f.label });
    }
    if (newReview?.error) missing.push({ key: "md", label: "复盘正文开头的声明" });
    if (!next || next !== "save" && (paused || !form.next.some(o => o.value === next && o.allowed) ||
        next === "advance" && noAdvance)) missing.push({ key: "next", label: "下一步" });
  }
  const ready = !uncertain && !stale && reviewVersion !== undefined && !!form && !missing.length;
  const locate = () => {
    const first = missing[0];
    if (!first) return;
    const field = Array.from(inputRef.current?.querySelectorAll<HTMLElement>("[data-review-field]") ?? [])
      .find(node => node.dataset.reviewField === first.key);
    const control = field?.querySelector<HTMLElement>("input:not(:disabled), button:not(:disabled), textarea, select");
    if (!control) return;
    for (let parent = control.parentElement; parent; parent = parent.parentElement)
      if (parent instanceof HTMLDetailsElement) parent.open = true;
    focusWeekTarget(control);
  };

  const draft: ReviewSubmission | null = form && reviewVersion !== undefined && next ? {
    expectedVersion: reviewVersion, startDate: form.start, week: form.week,
    reviewJson: buildReviewRecord(form, { ...values, trainings, symptoms }, data?.saved?.record), reviewMd: newReview?.content ?? md,
    next: next === "save" || paused ? undefined : next, repeatInstead: !!canRepeatInstead && repeatInstead,
  } : null;
  const key = JSON.stringify(draft);
  const preview = pending?.key === key ? pending.preview : null;
  const verify = async (sent: ReviewSubmission, token: number, goalReverted?: string | null) => {
    if (!data || !form) return;
    const original = await apiRequest<ReviewFormResponse>(`/api/profiles/${profile.id}/reviews/form`, {
      method: "POST", body: { startDate: sent.startDate }, signal: AbortSignal.timeout(20000),
    });
    if (token !== request.current) return;
    const match = reviewMatch(data, sent, original);
    if (match === "unchanged" && uncertain && !acknowledged.current) {
      setUncertain(false);
      setSubmitted(undefined);
      setError("原周记录和版本没有变化，未见本次保存。请核对本页填写后再决定是否提交。");
      return;
    }
    if (match !== "matched") {
      setUncertain(true);
      setFormError("原周内容、版本或后续周次与本次提交不符。请先核对原周和新记录，不能重复保存。");
      return;
    }
    setUncertain(false);
    setSubmitted(undefined);
    setFormError(null);
    setError(null);
    onChanged();
    if (sent.next === "end") {
      onGoAssess(form.phase === "稳定" ? "周期末" : "段末");
      return;
    }
    if (!simple) {
      setNotice("原周复盘和后续安排已核对。");
      await loadForm(undefined, original.issues.length ? sent.startDate : "", true);
      await loadProgress();
      return;
    }
    const current = original.weeks.at(-1)!;
    setReceipt({ start: form.start, segment: form.segment, week: form.week, version: original.version,
      destination: original.historical ? { start: current.start, week: current.week } : undefined,
      goalReverted, restricted: !!original.saved?.record.symptoms || !!original.issues.length, paused: !!original.calendar?.paused });
  };

  const recheck = async () => {
    if (!submitted || saving.current) return;
    saving.current = true;
    setBusy(true);
    const token = ++request.current;
    try { await verify(submitted, token); }
    catch (e) { if (token === request.current) setError(formatApiError(e)); }
    finally { saving.current = false; setBusy(false); }
  };
  const save = async () => {
    if (!form || !draft || !next || !ready || busy || saving.current) return;
    saving.current = true;
    const token = ++request.current;
    setBusy(true);
    setError(null);
    setNotice(null);
    acknowledged.current = false;
    let writing = false;
    try {
      const url = `/api/profiles/${profile.id}/reviews`;
      if (data?.saved && !preview) {
        const result = await apiRequest<{ ok: boolean; preview: Preview }>(url, { method: "POST", signal: AbortSignal.timeout(20000), body: { ...draft, preview: true } });
        if (token !== request.current) return;
        if (result?.ok !== true || !validPreview(result.preview)) {
          setError("无法核对更正预览，尚未保存。请重新预览。");
          return;
        }
        if (result.preview.requiresConfirmation) {
          setPending({ key, preview: result.preview });
          return;
        }
      }
      writing = true;
      const res = await apiRequest<{ goalReverted?: string | null; preview: Preview }>(url, {
        method: "POST", signal: AbortSignal.timeout(20000), body: { ...draft, confirmation: preview?.confirmation },
      });
      if (token !== request.current) return;
      if (!savedDocument(res, draft.expectedVersion) || !validPreview(res.preview)) throw new Error("缺少有效保存回执");
      if (simple) {
        // 保存成功也要从原周取回事实。取回失败仅开放重读，不能重新生成一份复盘。
        acknowledged.current = true;
        setSubmitted(draft);
        try { await verify(draft, token, res.goalReverted); }
        catch (e) {
          if (token === request.current) {
            setUncertain(true);
            setError(formatApiError(e));
          }
        }
        return;
      }
      writing = false;
      const done = paused ? "已保存复盘，计划仍在暂停。完成必要的评估后到排课中心核对恢复条件。"
        : next === "save" ? "已保存复盘，未推进周次。请继续完成换版或重开所需的评估。" : next === "advance" ? `已保存第 ${form.week} 周复盘，推到第 ${form.week + 1} 周。到"排课中心"发布这一周的课程。`
        : next === "repeat" ? `已保存第 ${form.week} 周复盘，第 ${form.week} 周重来一次。到"排课中心"重新发布课程。`
        : `已保存第 ${form.week} 周复盘。接着做${form.phase === "稳定" ? "周期末" : "段末"}评估。`;
      setNotice(res.preview.unresolved.length ? "已保存更正。仍有待核记录，继续停课。" :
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
        setSubmitted(draft);
        setUncertain(true);
        return;
      }
      if (e instanceof ApiError && e.status === 409) {
        setReviewVersion(undefined);
        setFormError("保存条件已变化，请重新读取后核对。");
      }
      const reason = formatApiError(e);
      setError(e instanceof ApiError && e.status === 409 ? reason :
        reason + "\n尚未保存。请核对填写和提示后再试。");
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
    <button class="btn small" onClick={() => void loadForm(undefined, task?.start ?? "", true)}>重新读取复盘</button>
  </div>;
  if (!form) return <div class="muted">正在按规则算这一周要填什么…</div>;
  if (receipt && onSchedule) return <>
    <ReviewReceipt profile={profile} saved={receipt} schedule={onSchedule}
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
  const gate = tr && tr.next === "repeat" && !form.symptomsLocked && !noAdvance;

  const compact = simple && !paused;
  const renderFields = (sections: typeof form.sections) =>
    <FormRenderer markFields task={cardio ? target : undefined} sections={sections}
      values={values} onChange={(k, v) => setValues((cur) => ({ ...cur, [k]: v }))} />;
  const extra = form.sections.filter(section => section.id === "moves");
  const counts = form.sections.filter(section => section.id === "week")
    .map(section => ({ ...section, title: "最低可行训练", fields: section.fields.filter(f => f.key === "minimumTrainings") }))
    .filter(section => section.fields.length);
  const countLabel = trainings === undefined ? "训练次数未填" : missing.some(field => field.key === "trainings")
    ? "请核对训练次数" : `本次复盘记 ${trainings} 次`;
  const actionText = !simple || data?.saved ? "保存复盘" : next === "advance"
    ? `保存并进入第 ${form.week + 1} 周` : next === "repeat" ? `保存并重练第 ${form.week} 周` :
      next === "save" ? "只保存本周复盘" : "保存复盘";

  return (
    <div class="stack review-page" style={{ gap: "18px" }}>
      {data && <ReviewHistory task={cardio ? undefined : target} data={data} busy={busy || uncertain} select={start => { setNotice(null); void loadForm(undefined, start, true); }} />}
      {(uncertain || formError || stale || error) && <div class="stack" ref={feedback} tabIndex={-1}>
        {uncertain && <div class="notice warn" role="alert">
          {acknowledged.current ? "已收到保存回执，原周结果尚待核对。" : "还不能确认复盘是否已保存。"}草稿已保留，请先核对 {form.start} 起这一周，不要重复提交。
          <button class="btn" disabled={busy} onClick={() => void recheck()}>重新核对原周</button>
        </div>}
        {(formError || stale) && <div class="notice warn">{formError || "档案有新记录。请重新读取后核对本周内容。"}
          <button class="btn" disabled={busy} onClick={() => {
            if (uncertain && !window.confirm("放弃本页未核实的填写内容，重新读取原周记录？")) return;
            void loadForm(undefined, uncertain ? form.start : "", true);
          }}>重新读取并放弃本地草稿</button>
        </div>}
        {error && <div class="banner danger" role="alert" style={{ whiteSpace: "pre-wrap" }}>{error}</div>}
      </div>}
      {form.seniorSwitch && <div class="notice warn">已满 65 岁，停止旧课。按实际完成情况保存本周复盘，然后在上方“换场地或年龄段”中办理跨龄。不要补测旧版项目。</div>}
      {!data?.historical && !compact && <DayPanel key={profile.id + ":" + profile.version} id={profile.id} reloading={busy || uncertain} onChanged={() => { onChanged(); void loadForm(selfSymptoms === "有" || eventSym); void loadProgress(); }} />}
      <div class="page-head">
        <div>
          <div class="crumb">评估与复盘 · {profile.code} · {form.product}</div>
          <div class="row" style={{ gap: "12px" }}>
            <h1>第 {form.segment} 段第 {form.week} 周复盘</h1>
            {tr && <span class="chip solid" style={{ fontSize: "14px", padding: "4px 12px" }}>培训期 · 第 {tr.attempt} 遍</span>}
            {afterMax && <span class="chip info" style={{ fontSize: "14px", padding: "4px 12px" }}>保留培训期提示</span>}
          </div>
          <div class="muted num">{form.start} — {form.end}</div>
          {simple && <p class="muted">请先同步用过的设备，再核对这一周的记录。只保存复盘不会向手机发布课程。</p>}
        </div>
      </div>

      {notice && <div class="banner ok" style={{ whiteSpace: "pre-wrap" }}>{notice}</div>}
      {paused && pNotice && <div class="banner ok">{pNotice}。计划仍暂停，请核对其余限制。</div>}
      {paused && <div class="banner info">
        <strong>训练计划已暂停</strong>
        <span>可按实际记录办理到期复盘和评估。暂停期间保留进度，恢复时再核对中断和下一周安排。</span>
        {onOpenPlan && <div><button class="btn small" onClick={onOpenPlan}>到排课中心核对恢复条件</button></div>}
      </div>}
      {afterMax && (
        <div class="tr-refer" role="note">
          <strong>这一段第 1 周练了 {afterMax.attempt} 遍还没掌握，照规则进了后面几周{afterMax.refer ? `：建议${afterMax.refer.startsWith("告诉") ? "" : "找"}${afterMax.refer}` : ""}</strong>
          <span>这一段剩下的课保留开头的呼吸练习、全程领"呼、吸"、每个动作第一组之前讲解，不再做掌握评估。</span>
        </div>
      )}
      {form.symptomsLocked && (
        <div class="notice danger" role="alert">
          {!hurt.length && "当天状态或其他运动写了不适"}{hurt.map((s) => `${s.date.slice(5)} 的练习记录写了${s.symptoms.join("、")}`).join("；")}：这一周按"有不适"复盘，不能推到下一周，个人进度只能往下调。
          照成品"疼了怎么办"处理；胸痛胸闷、头晕站不稳要去看医生。
        </div>
      )}

      <fieldset disabled={busy || uncertain} class="review-fields" ref={inputRef}>
      <div class="two-col">
        <div class="main">
          <section class="section">
            <h2>{compact && form.sessions.length ? "按记录核得 " + form.minTrainings + " 次训练" : "这一周的练习记录"} <span class="muted">手机回传 {form.sessions.length} 条</span></h2>
            {compact && <div class="sub">{form.sessions.length
              ? "同日同课的拆分记录合计一次。部分练习也可能计入训练次数，全部跳过不计。"
              : "尚未取到这周的练习记录。用过手机请先同步，没带手机练的可补充实际次数。"}</div>}
            {compact && <div class="review-days" aria-label="这七天收到的记录">
              {Array.from({length: 7}, (_, i) => {
                const d = addDays(form.start, i);
                const records = form.sessions.filter(session => session.date === d);
                return <span key={d} class={records.length ? "has-record" : ""}><b>{d.slice(5).replace("-", "/")}</b>
                  {records.some(row => row.symptoms.length) ? "有不适" : records.length ? records.length + " 条" : "—"}</span>;
              })}
            </div>}
            {calendar?.managed && <div class="banner info">
              <strong>这个训练周的安排和记录</strong>
              <span>正式课安排 {calendar.formal} 次，有正式训练记录 {calendar.completed} 天</span>
              <span>独立恢复安排 {calendar.recovery} 次，记录完成 {calendar.recoveryCompleted} 次。次数不能直接折算为习惯达标天数。</span>
              <span>下面只填实际正式训练。单做热身、拉伸或恢复不计训练，没有正式训练就填 0。</span>
              {!paused && !data?.historical && trainings === 0 && <span>本周没有正式训练时，建议先保留当前进度，再按复盘结果选择下一步。</span>}
            </div>}
            {!compact && form.sessions.length === 0 && <div class="notice plain">这一周手机没有传回练习记录。没带手机练的，下面照实填次数。</div>}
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
              </div>
          </section>

          {renderFields(form.sections.filter(s => s.id !== "week" && s.id !== "moves"))}

          <OptionalSection label={compact ? "动作表现和复盘正文 · 选填" : undefined}>
          {renderFields(extra)}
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

          <section class="section">
            <h2>下一周怎么走 <span class="muted">{tr ? "照培训期的放行规则排" : "由服务端照规则排"}</span></h2>
            {gate && (
              <div class="tr-gate">
                <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style={{ flex: "none" }} aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2"></rect><path d="M8 11V8a4 4 0 0 1 8 0v3"></path></svg>
                <span>{tr!.reason}</span>
                <button type="button" class="btn primary" onClick={() => onGoAssess("培训")}>{tr!.mastery === "没掌握" ? "重新做掌握评估" : "去做掌握评估"}</button>
              </div>
            )}
            {tr && tr.next === "week2" && <div class="notice ok">{tr.reason}</div>}
            {paused && !data?.historical && tr?.next === "afterMax" && !noAdvance && form.pauseGap?.trained &&
              !form.pauseGap.restricted && form.next.some(o => o.value === "advance" && o.allowed) && (
              <div class="notice info">
                {data?.saved ? "已保存前七天的复盘。" : "请先保存前七天的复盘。"}
                到“排课中心 → 恢复计划”核对之后的练习。确认后进入第 2 周，保留培训提示。
              </div>
            )}
            {tr && tr.next === "afterMax" && !noAdvance && !form.pauseGap?.restricted && (
              <div class="tr-refer" role="note">
                <strong>{tr.reason}</strong>
                {tr.refer && <span>建议{tr.refer.startsWith("告诉") ? "" : "找"}{tr.refer}。计划单上也写这一句。</span>}
              </div>
            )}
            <div class="next-opts" data-review-field="next" role="group" aria-label="下一周怎么走">
              <button type="button" class="next-opt" aria-pressed={next === "save"} onClick={() => setNext("save")}>
                <span class="t">暂不安排下一周</span><span class="s">先记本周复盘，再决定换版、重开或下一周安排</span>
              </button>
              {!paused && !profile.adultPending && form.next.map((o) => (
                <button key={o.value} type="button" class="next-opt" aria-pressed={next === o.value} disabled={!o.allowed || (o.value === "advance" && noAdvance)}
                  onClick={() => setNext(o.value)}>
                  <span class="t">{compact && o.value === "advance" ? `进入第 ${form.week + 1} 周` :
                    compact && o.value === "repeat" ? `重练第 ${form.week} 周` : o.label}</span>
                  <span class="s">{o.value === "advance" && eventBlock && !symptoms ? eventBlock
                    : !o.allowed ? o.reason ?? "这一周有不适：不能往上走"
                    : o.value === "advance" && symptoms ? "这一周有不适：不能往上走"
                    : o.value === "advance" && eventBlock ? eventBlock
                    : o.value === "repeat" ? `从 ${form.nextStart.slice(5)} 开始，照第 ${form.week} 周的量练` : o.value === "advance" ? `从 ${form.nextStart.slice(5)} 开始` : "复盘存好以后接着做"}</span>
                </button>
              ))}
            </div>
            {simple && noAdvance && <p class="muted">按成品要求处理不适。重练不会自动解除训练限制。</p>}
            {canRepeatInstead && retained && <div class="notice warn" role="status">
              原周内已暂停，正式训练为零次，应保留本次培训机会。请核对所有设备，确认后续尚未开练后，在下方预览撤回未练的安排。
            </div>}
            {canRepeatInstead && <label class="check">
              <input type="checkbox" checked={repeatInstead} onChange={e => setRepeatInstead(e.currentTarget.checked)} />
              已核对所有设备和未记录练习，后续尚未开练。预览撤回错误安排并重练
            </label>}
            {preview && <div class="notice warn" role="status">
              <strong>请单独核对这次更正。原文与原值会保留。</strong>
              {preview.changes.map(change => <p>{change}</p>)}
              <p>本次将作废 {preview.retired} 节课，保存后请同步手机。</p>
              {preview.unresolved.length > 0 && <strong>保存后仍需停课</strong>}
              {preview.unresolved.map(i => <p>{i.path} · {i.message}</p>)}
              <button type="button" class="btn small" onClick={() => setPending(null)}>返回核对</button>
            </div>}
            {reviewVersion === undefined && !formError && !busy && <span role="status">正在核对这周可选的安排…</span>}
            {!ready && !busy && !uncertain && !formError && !stale && missing.length > 0 && <div class="row">
              <span class="muted" role="status">{simple ? `还差 ${missing.length} 项，` : `还有 ${missing.length} 项没填：`}{missing.slice(0, 4).map(f => f.label).join("、")}{missing.length > 4 ? "等" : ""}</span>
              <button type="button" class="btn small" onClick={locate}>去第一项未填</button>
            </div>}
            <div class="row">
              <button class="btn primary big" disabled={busy || !ready} onClick={() => void save()}>{busy ? "正在核对…" : preview ? "确认更正并保存" : data?.historical ? "预览更正" : actionText}</button>
            </div>
          </section>

          {(!paused || correction) && !data?.historical && pf && pf.moves.length > 0 && (
            <OptionalSection label={compact ? "查看或调整个人进度" : undefined}>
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
                  <div class="muted">第 1 周最多练 {1 + tr.maxRepeats} 遍</div>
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
                <span>掌握了：进第 2 周（普通的第 2 周，不再讲解）</span>
                <span>没掌握、没做评估：只能重来第 1 周</span>
                <span>有疼痛、头晕、胸闷：只能重来，也算一遍</span>
                <span>第 {1 + tr.maxRepeats} 遍还没掌握：照常进第 2 周，保留培训期提示</span>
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
              {paused ? "复盘保存后仍暂停。恢复时按实际情况重新核对。" : next === "advance" ? `保存以后：第 ${form.week + 1} 周从 ${form.nextStart.slice(5)} 开始；到"排课中心"发布这一周的课程。`
                : next === "repeat" ? `保存以后：重来的这一周从 ${form.nextStart.slice(5)} 开始；到"排课中心"按原来的第 ${form.week} 周重新发布课程。`
                : next === "end" ? `保存以后：接着做${form.phase === "稳定" ? "周期末" : "段末"}评估，评估定下一段从哪天开始。`
                : `选了下一周怎么走，这里写从哪天开始`}
            </div>
          </section>
        </aside>
      </div>
      </fieldset>
      {compact && <DayPanel key={profile.id + ":" + profile.version} id={profile.id} reloading={busy || uncertain}
        onChanged={() => { onChanged(); void loadForm(selfSymptoms === "有" || eventSym); void loadProgress(); }} />}
    </div>
  );
}

