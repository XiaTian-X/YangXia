// 评估（设计稿"网页 · 评估"）：四种评估要问、要测什么由核心 assessmentForm 给，网页照着渲染；
// 记录由核心 buildAssessmentRecord 组装，结论由服务端重算、照 conclusionLines 翻成人话。
import { dateInZone, buildAssessmentRecord, conclusionLines, missingFields, type AssessmentForm } from "@yangxia/course-core";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { FormRenderer, type FormValues } from "../components/FormRenderer.tsx";
import { taskFocus, type ScheduleTask } from "../components/ScheduleTask.tsx";
import { ApiError, apiRequest, formatApiError } from "../lib/api.ts";
import { savedDocument } from "../lib/document-draft.ts";
import { findMastery, masteryLockChanged, matchesMastery, noNewMastery, type MasterySubmission } from "./mastery-receipt.ts";
import { reviewStatus, type ReviewTransfer } from "./review-draft.ts";
import { focusWeekTarget } from "./week-planning.ts";
import type { AssessmentFormResponse, AssessmentListItem, ProfileSummary, ScheduleCheckItem } from "../types.ts";
import { isAdult } from "../lib/preparation.ts";
import { useEntryRepair } from "./PreparationList.tsx";
import { EntryAssessment } from "./EntryAssessment.tsx";
import { EndAssessment, type EndTransfer } from "./EndAssessment.tsx";
import { clearDatedAnswers, datedEndForm } from "./end-receipt.ts";
import { MasteryPanel } from "./MasteryPanel.tsx";

type Kind = "入门" | "段末" | "周期末" | "触发" | "培训";
/** 阶段 9："培训"是掌握评估（培训期那一周的周末做）。 */
const KINDS: Kind[] = ["入门", "段末", "周期末", "触发", "培训"];

export function AssessPanel({ profile, isAdmin, initialKind, onChanged, onGoReview, onGoProfiles, onEntryTask, task, transfer, hold, end, onKind }: {
  onKind?: (kind: Kind) => void;
  end?: EndTransfer;
  transfer?: ReviewTransfer;
  hold?: (value: boolean) => void;
  profile: ProfileSummary;
  task?: ScheduleTask;
  isAdmin: boolean;
  initialKind?: Kind;
  onChanged: () => void;
  /** 掌握评估存好以后回复盘页定下一周。 */
  onGoProfiles?: () => void;
  onEntryTask?:(item:ScheduleCheckItem)=>void;
  onGoReview?: () => void;
}) {
  const [kind, setKind] = useState<Kind>(transfer?.pending ? "培训" : initialKind ?? "入门");
  const pilotEnd = kind === "段末" && end && (end.draft || (profile.currentSegment?.week === 4 &&
    isAdult(profile.age) && /-(居家|纯徒手)版$/.test(profile.product ?? "")));
  const [endBusy,setEndBusy] = useState(false);
  const adultEntry = kind === "入门" && isAdult(profile.age);
  const inspectEntry=isAdult(profile.age) && !profile.adultPending && !profile.withdrawRequestedAt && (kind==="入门" || kind==="触发");
  const entry=useEntryRepair(profile,inspectEntry);
  // 未完成入门时，满一年不能从普通触发页单交。其他触发和手机报告仍按原有流程。
  const joint=kind==="触发" && inspectEntry && !entry.repair?.complete &&
    (entry.repair?.annual || entry.loading || entry.error || entry.needsConsent);
  const [sourceForm, setForm] = useState<Omit<AssessmentForm, "lines"> | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [values, setValues] = useState<FormValues>({});
  const [date, setDate] = useState(() => dateInZone(new Date(), profile.timezone));
  const dated = sourceForm && datedEndForm(sourceForm, date);
  const form = dated?.form;
  useEffect(() => setDate(dateInZone(new Date(), profile.timezone)), [profile.id, profile.timezone]);
  const [list, setList] = useState<AssessmentListItem[]>([]);
  const [version, setVersion] = useState<number | undefined>(undefined);
  const [result, setResult] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState(transfer?.pending);
  const [noAddition, setNoAddition] = useState(false);
  const [changedLock, setChangedLock] = useState(false);
  const [templateHash, setTemplateHash] = useState<string>();
  const access = () => ({ grantId: profile.grantId, signal: AbortSignal.timeout(20000) });
  const writing = useRef(false);
  const waiting = busy || !!uncertain;
  const notice = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!busy && notice.current) focusWeekTarget(notice.current);
  }, [uncertain, busy, error, formError]);
  useLayoutEffect(() => {
    hold?.(busy);
    return () => hold?.(false);
  }, [busy]);
  const [advanced, setAdvanced] = useState(false);
  const pending = useRef(0);
  const [reports, setReports] = useState<NonNullable<AssessmentFormResponse["reports"]>>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [existing, setExisting] = useState("");
  const [rawJson, setRawJson] = useState("");

  useEffect(() => { if (initialKind && !transfer?.pending) setKind(initialKind); }, [initialKind]);

  const load = async () => {
    const request = ++pending.current;
    setSelected([]); setExisting(""); setReports([]);
    setFormError(null);
    setForm(null);
    setVersion(undefined);
    try {
      const q = `kind=${encodeURIComponent(kind)}`;
      const [f, l, d] = await Promise.all([
        adultEntry ? null : apiRequest<AssessmentFormResponse>(`/api/profiles/${profile.id}/assessments/form?${q}`, access()).catch((e) => { if (request === pending.current) setFormError(formatApiError(e)); return null; }),
        apiRequest<{ assessments: AssessmentListItem[]; version?: number }>(`/api/profiles/${profile.id}/assessments`, access()),
        apiRequest<{ version: number }>(`/api/profiles/${profile.id}`),
      ]);
      if (pending.current !== request) return;
      setReports(f?.reports ?? []);
      if (f) {
        if (kind === "培训") {
          const original = transfer?.draft?.data.form;
          if (!original && task?.kind === "培训" && task.start && task.start !== f.form.start ||
              original && (!original.training || "afterMax" in original.training ||
               f.form.start !== original.start || f.form.segment !== original.segment ||
               f.form.product !== original.product || f.form.mastery?.attempt !== original.training.attempt))
            throw Error("这份复盘和当前培训周不一致。请回「周复盘与个人进度」选择本次培训的起日，再做评估。");
          if (!f.form.mastery || f.version !== d.version || l.version !== undefined && f.version !== l.version)
            throw Error("评估记录有更新，请重新读取后核对。");
          if (f.today) setDate(f.today);
          setTemplateHash(f.templateHash);
        }
        if (f.today && (kind === "段末" || kind === "周期末")) setDate(f.today);
        setForm(f.form);
      }
      setList(l.assessments ?? []);
      setVersion(f?.version ?? d.version);
    } catch (e) {
      if (request === pending.current) setError(formatApiError(e));
    }
  };

  // 切换档案或评估种类后清空原输入
  useEffect(() => {
    setValues({});
    setResult(null);
    setChangedLock(false);
    setError(null);
  }, [profile.id, kind]);
  useEffect(() => {
    // 从只读复盘回来时只走核对请求，避免旧表单覆盖已核实的日期和答案。
    if (!transfer?.pending && !pilotEnd) void load();
    return () => { ++pending.current; };
  }, [profile.id, kind, !!pilotEnd]);

  const missing = form ? missingFields({ ...form, lines: [] }, values) : [];
  const target = task?.kind === kind ? task : undefined;
  const reason = kind === "触发" && target?.reason && form?.sections.some(s => s.fields.some(f =>
    f.key === "reasons" && f.input.type === "multi" && f.input.options.some(o => o.value === target.reason))) ? target : undefined;
  const switching = kind === "触发" && Array.isArray(values.reasons) && (values.reasons as string[]).some((r) => r === "跨段" || r === "换场地");

  const masterySaved = (sent: MasterySubmission, lines: string[], verifiedVersion = sent.version + 1) => {
    setUncertain(undefined);
    // 只展示掌握结论和动作锁定，暂停及尚未保存的不适由复盘再核对。
    setResult([...lines.slice(0, -1), "掌握评估已保存。请回原周核对实际记录和允许的下一步。"]);
    if (transfer) {
      delete transfer.pending;
      delete transfer.returnStart;
      delete transfer.assessmentEdited;
      transfer.assessed = { version: verifiedVersion, start: String(sent.record.start) };
    }
    onChanged();
  };
  const recheck = async () => {
    if (!uncertain || writing.current) return;
    setNoAddition(false);
    const ticket = pending.current;
    writing.current = true;
    setBusy(true);
    setError(null);
    try {
      const path = `/api/profiles/${profile.id}/assessments`;
      const [f, l] = await Promise.all([
        apiRequest<AssessmentFormResponse>(path + "/form?kind=" + encodeURIComponent("培训"), access()),
        apiRequest<{ assessments: AssessmentListItem[]; version?: number }>(path, access()),
      ]);
      if (ticket !== pending.current) return;
      const found = findMastery(uncertain, f, l);
      if (found) {
        setForm(f.form);
        setDate(String(found.date));
        setChangedLock(masteryLockChanged(found.record.conclusion.blocked, f.form.mastery?.locked?.id));
        setList(l.assessments);
        const answers: FormValues = {};
        for (const item of f.form.mastery!.items) {
          const raw = found.record.tests.find((test: { id: string }) => test.id === item.id);
          if (raw?.value === 0 || raw?.value === 1) answers[item.key] = raw.value === 1;
        }
        if (f.form.mastery!.companion) answers.companion = found.record.companion;
        setValues(answers);
        setFormError(null);
        masterySaved(uncertain, conclusionLines(found.record.conclusion), f.version);
      } else if (noNewMastery(uncertain, f, l)) {
        setNoAddition(true);
        setError("未能唯一核实这次提交。原周还没有新增评估。可以稍后再查，也可以保留复盘填写，按最新记录继续。");
      } else setError("未能唯一核实这次提交。可先回原周核对记录，稍后联网再查。离开此页会丢失未存的填写，重新进入后请先核对原周已存的评估，暂勿重复提交。");
    } catch (e) {
      if (ticket === pending.current) setError(formatApiError(e));
    } finally {
      writing.current = false;
      setBusy(false);
    }
  };
  const submit = async () => {
    if (writing.current || uncertain || (!advanced && dated?.blocked) || kind === "培训" && (result || !form?.mastery || !version)) return;
    const ticket = pending.current;
    writing.current = true;
    setBusy(true);
    setError(null);
    let sent: MasterySubmission | undefined;
    try {
      if (kind === "触发" && existing) {
        const linked = await apiRequest("/api/profiles/" + profile.id + "/assessments/link", {
          method: "POST", body: { expectedVersion: version, assessmentId: existing, dayEventIds: selected },
        });
        setResult([linked.reviewRequired ? "已关联原评估。请在周复盘按实际发生日期更正次数。核对后续安排前暂停发课。" : "已关联原评估。请核对其他恢复要求。"]);
        onChanged(); await load(); return;
      }
      const record = advanced && kind !== "培训" ? JSON.parse(rawJson) : buildAssessmentRecord({ ...form!, lines: [] }, values, date, { switched: false });
      if (kind === "培训" && form?.mastery && version) sent = {
        version, ids: list.map(a => a.id), product: form.product, attempt: form.mastery.attempt, record, templateHash,
      };
      const res = await apiRequest<{ assessment: { conclusion: Record<string, any> }; reviewRequired?: boolean }>(`/api/profiles/${profile.id}/assessments`, {
        ...(sent ? access() : {}),
        method: "POST",
        body: { expectedVersion: version, record: { ...record, dayEventIds: kind === "触发" && selected.length ? selected : undefined } },
      });
      if (ticket !== pending.current) return;
      if (sent) {
        if (!savedDocument(res, sent.version) || !matchesMastery(sent, res.assessment)) throw Error("缺少有效的评估回执");
        masterySaved(sent, conclusionLines(res.assessment.conclusion));
        return;
      }
      setResult([...conclusionLines(res.assessment?.conclusion), ...(res.reviewRequired ? ["请按摔倒实际日期更正周复盘。核对后续安排前暂停发课。"] : [])]);
      setValues({});
      onChanged();
      await load();
    } catch (e) {
      if (ticket !== pending.current) return;
      if (sent && (!(e instanceof ApiError) || e.status === 408 || e.status >= 500)) {
        if (transfer) transfer.pending = sent;
        setUncertain(sent);
      }
      else if (sent && e instanceof ApiError && e.status === 409 && e.code === "VERSION_CONFLICT") {
        if (transfer) {
          transfer.returnStart = String(sent.record.start);
          transfer.assessmentEdited = true;
        }
        setVersion(undefined);
        setForm(null);
        setValues({});
        setError("档案已有更新，本次评估未保存。请先回原周核对变化，再按最新记录重新评估。");
      } else setError(e instanceof SyntaxError ? "高级填写里的内容不是合法的记录" : formatApiError(e));
    } finally {
      writing.current = false;
      setBusy(false);
    }
  };

  return (
    <div class="stack" style={{ gap: "18px" }}>
      <div class="page-head">
        <div>
          <div class="crumb">评估与复盘 · {profile.code} · {form?.product || profile.product}</div>
          <h1>{kind}评估</h1>
        </div>
        <div class="pills" role="tablist" aria-label="评估种类" style={{ background: "var(--surface-2)", padding: "4px", borderRadius: "14px" }}>
          {KINDS.map((k) => (
            <button key={k} type="button" role="tab" disabled={waiting || endBusy} aria-selected={k === kind} class="pill" aria-pressed={k === kind}
              style={{ minHeight: "40px", border: 0 }} onClick={() => { setKind(k); onKind?.(k); }}>{k}</button>
          ))}
        </div>
      </div>

      {transfer?.draft && <div class="notice plain" role="status">
        {transfer.draft.data.form.start} 起的原周 · {reviewStatus(transfer.draft)}
        {transfer.draft.dirty && "填写暂留在当前页，关闭或刷新页面会丢失。"}
      </div>}
      {pilotEnd ? <EndAssessment profile={profile} task={target} transfer={end} isAdmin={isAdmin}
        reviewStart={transfer?.draft?.data.form.start} hold={v=>{setEndBusy(v);hold?.(v);}} onChanged={onChanged} onReview={onGoReview}/> : <>
      {end?.draft && <div class="notice warn row-between">
        <span>{end.draft.sent ? "段末评估保存结果待核对。" : "段末评估尚未保存，填写暂留在本页。"}</span>
        <button type="button" class="btn" disabled={waiting} onClick={()=>{setKind("段末");onKind?.("段末");}}>回到段末评估</button>
      </div>}
      {uncertain && <div class="notice warn stack" role="alert" ref={notice} tabIndex={-1}>
        <strong>还不能确认掌握评估是否保存</strong>
        <span>请联网核对 {String(uncertain.record.start)} 起的第 {uncertain.attempt} 遍。核对只读取记录，不重新提交。</span>
        <div class="row"><button type="button" class="btn primary" disabled={busy} onClick={() => void recheck()}>重新核对评估</button>
          {onGoReview && <button type="button" class="btn" disabled={busy} onClick={onGoReview}>先回原周核对</button>}
        </div>
        {noAddition && transfer && onGoReview && <div>
          <p>按最新记录继续会结束本次核对，不会重交这次评估。请先查看原周是否已有评估，再决定是否重新填写。</p>
          <button type="button" class="btn" disabled={busy} onClick={() => {
            transfer.unconfirmedStart = String(uncertain.record.start);
            delete transfer.pending;
            delete transfer.assessmentEdited;
            onGoReview();
          }}>保留复盘，按最新记录继续</button>
        </div>}
      </div>}
      {error && <div {...taskFocus(!form ? target : undefined, "banner danger")} role="alert" style={{ whiteSpace: "pre-wrap" }}
        {...(!uncertain && kind === "培训" ? {ref: notice, tabIndex: -1} : {})}>{error}</div>}
      {formError && !joint && <div {...taskFocus(target, "notice plain")}>{formError}</div>}

      {(joint || (adultEntry && inspectEntry)) && <EntryAssessment profile={profile} task={target} state={entry}
        list={list} listReady={version!==undefined} onOpen={onEntryTask && (item=>onEntryTask({...item,code:"ENTRY_FROM_ASSESS",kind}))}
        onRetry={()=>{setError(null); entry.reload(); void load();}} />}
      {!uncertain && !form && (error || kind === "培训" && formError) && <div class="row">
        {kind === "培训" && onGoReview && <button type="button" class="btn" onClick={onGoReview}>回原周核对变化</button>}
        <button type="button" class="btn small" onClick={()=>{setError(null);entry.reload();void load();}}>重新读取评估记录</button>
      </div>}
      {adultEntry && !inspectEntry && onGoProfiles &&
        <button type="button" class="btn" onClick={onGoProfiles}>去家庭与档案核对身份</button>}
      {form && kind === "培训" && form.mastery && !uncertain && (
        <MasteryPanel task={target} m={form.mastery} segment={form.segment} age={form.age} values={values}
          onChange={(k, v) => {
            if (transfer && !result && k !== form.mastery?.locked?.key) transfer.assessmentEdited = true;
            setValues((cur) => ({ ...cur, [k]: v }));
          }} date={date} onDate={setDate} review={transfer?.draft}
          busy={busy} onSubmit={() => void submit()} result={result} changedLock={changedLock} onGoReview={onGoReview} />
      )}
      {!adultEntry && !joint && form && !(kind === "培训" && form.mastery) && (
        <div class="two-col">
          <div class="main">
            {form.summary.length > 0 && (
              <section class="section">
                <h2>{kind === "周期末" ? "这个周期" : "这一段"}的汇总</h2>
                <div class="stack" style={{ gap: "4px", fontSize: "15px" }}>
                  {form.summary.map((l, i) => <div key={i}>{l.trim()}</div>)}
                </div>
              </section>
            )}
            {kind === "触发" && reports.length > 0 && <section class="section stack">
              <h2>核对手机报告</h2>
              <p>请与本人逐条核对手机上的编号。只选这次评估和医生同意确实覆盖的情况。填写实际发生日期，晚几天才在手机上报告也不用改日期。</p>
              {reports.map(r => <label key={r.id} class="row">
                <input type="checkbox" checked={selected.includes(r.id)}
                  onChange={e => setSelected(e.currentTarget.checked ? [...selected, r.id] : selected.filter(id => id !== r.id))} />
                {r.reason} · 编号末尾 {r.id.slice(-8)}
              </label>)}
              <label class="field2">对应评估
                <select value={existing} onChange={e => setExisting(e.currentTarget.value)}>
                  <option value="">填写新评估</option>
                  {list.filter(a => a.kind === "触发" && !a.archivedSegment && a.record.doctorCleared).map(a =>
                    <option key={String(a.id)} value={String(a.id)}>关联 {String(a.date)} 的{a.record.reasons?.join("、")}评估（实际发生于 {a.record.eventDate}）</option>)}
                </select>
              </label>
              {existing && <p>只关联已有评估，不重复登记。下方新评估表单不会提交。</p>}
            </section>}
            <section {...taskFocus(reason ? undefined : target, "section")} hidden={!!existing}>
              <h2>评估日期</h2>
              <label class="field2" for="as-date" style={{ maxWidth: "240px" }}>
                哪天做的
                <input id="as-date" type="date" value={date} onInput={e => {
                  if (form.bodyDates && e.currentTarget.value !== date) setValues(clearDatedAnswers);
                  setDate(e.currentTarget.value);
                }} />
              </label>
              {switching && <p class="notice plain">跨年龄段或换场地请用本页上方的“换场地或年龄段”，先核对新成品告知。其他触发原因仍可在这里单独登记。</p>}
            </section>
            {!advanced && (dated?.blocked ? <div class="notice warn" role="alert">{dated.blocked}</div> :
              <FormRenderer task={reason} sections={form.sections} values={values} onChange={(k, v) => setValues((cur) => ({ ...cur, [k]: v }))} />
            )}
            {isAdmin && (
              <details class="section" style={{ gap: "10px" }} onToggle={(e) => setAdvanced((e.target as HTMLDetailsElement).open)}>
                <summary class="h3" style={{ cursor: "pointer" }}>高级：直接填完整的评估记录（管理员）</summary>
                <label class="field2" for="as-raw">评估记录<span class="hint">结论照样由服务端重算</span>
                  <textarea id="as-raw" value={rawJson} onInput={(e) => setRawJson((e.target as HTMLTextAreaElement).value)} />
                </label>
              </details>
            )}
          </div>

          <aside class="side">
            <section class="section">
              <h2>还要填</h2>
              <div class="num" style={{ fontSize: "40px", fontWeight: 700, lineHeight: 1 }}>{advanced || dated?.blocked ? "—" : missing.length}</div>
              <div class="muted">项（只算现在要问的）</div>
              {!advanced && !dated?.blocked && missing.length > 0 && (
                <ul style={{ margin: 0, paddingLeft: "18px", fontSize: "13px", color: "var(--ink-2)" }}>
                  {missing.slice(0, 6).map((f) => <li key={f.key}>{f.label}</li>)}
                </ul>
              )}
              <button class="btn primary big" disabled={busy || switching || (existing ? !selected.length : !date || (!advanced && (!!dated?.blocked || missing.length > 0)))} onClick={() => void submit()}>
                {busy ? "正在提交…" : existing ? "核对后关联已有评估" : "提交，由服务端重算结论"}
              </button>
            </section>
            {result && (
              <section class="section" aria-live="polite">
                <h2>结论</h2>
                <ul style={{ margin: 0, paddingLeft: "18px", display: "flex", flexDirection: "column", gap: "6px" }}>
                  {result.map((l, i) => <li key={i}>{l}</li>)}
                </ul>
              </section>
            )}
            {list.length > 0 && (
              <section class="section">
                <h2>做过的评估</h2>
                {list.slice(0, 8).map((a) => (
                  <div key={String(a.id)} class="notice plain">
                    <strong style={{ color: "var(--ink)" }}>{String(a.date)} · {String(a.kind)}</strong>
                    <div>{a.conclusionText.join("；")}</div>
                  </div>
                ))}
              </section>
            )}
          </aside>
        </div>
      )}
      </>}
    </div>
  );
}
