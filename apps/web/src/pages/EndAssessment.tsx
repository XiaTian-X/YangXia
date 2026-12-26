import { addDays, ASSESS_FORMAT, buildAssessmentRecord, fieldVisible, isCalendarDate, missingFields } from "@yangxia/course-core";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { FormRenderer, type FormValues } from "../components/FormRenderer.tsx";
import { taskFocus, type ScheduleTask } from "../components/ScheduleTask.tsx";
import { ApiError, apiRequest, formatApiError } from "../lib/api.ts";
import { savedDocument } from "../lib/document-draft.ts";
import type { AssessmentFormResponse, AssessmentListItem, NextSegmentResponse, ProfileSummary, ReviewFormResponse } from "../types.ts";
import { checkEnd, clearDatedAnswers, datedEndForm, endWorkspace, sameEnd, type EndSource, type EndSubmission, type EndWorkspace } from "./end-receipt.ts";
import { focusWeekTarget } from "./week-planning.ts";

// 由评估与复盘页暂存，切档、退出、开新段时清除。不写入浏览器存储。
export interface EndDraft extends EndSource {
  values: FormValues;
  date: string;
  advanced?: boolean;
  raw?: string;
  sent?: EndSubmission;
}

export interface EndTransfer {
  draft?: EndDraft;
  edit: (draft?: EndDraft) => void;
  checkNext: () => void;
  reviewDirty: boolean;
}

/** 评估日期和复盘修订时间分别展示。原训练测量在各版间共用，不重填。 */
function AssessmentHistory({ row, timezone, current, held }: { row: AssessmentListItem; timezone: string; current: boolean; held: boolean }) {
  const { record, revisions, originalConclusionText } = row;
  const date = String(row.date);
  if (!held && !revisions?.length && !originalConclusionText?.length) return <div>{date} · {row.conclusionText.join("。")}</div>;
  return <details class="notice plain">
    <summary>{date} · {held ? "仅供查阅，不能用于开段" : current ? "当前开段依据" : "已存段末评估"} · 查看原件{revisions?.length ? "与 " + revisions.length + " 次修订" : ""}</summary>
    <h3>原始评估 · {date}</h3>
    <p>{(originalConclusionText ?? row.conclusionText).join("。") || "尚未核实原始结论"}</p>
    {Array.isArray(record.tests) && record.tests.map(t => <div key={t.id}>
      {t.id === "pushup-test" ? `俯卧撑 · 第 ${t.level} 级 · ${t.value} 次` :
       t.id === "wallsit-test" ? `靠墙静蹲 · ${t.value} 秒${t.depth ? " · " + t.depth : ""}` :
       t.id === "bike-test" && t.mode === "稳态分钟" ? `单车 · 稳态 · ${t.value} 分钟` :
       t.id === "bike-test" && t.mode === "间歇轮数" ? `单车 · 间歇 · ${t.value} 轮` : null}
    </div>)}
    {!!revisions?.length && <h3>按更正后的复盘核对</h3>}
    {revisions?.map((r, i) => <p key={i}>
      第 {i + 1} 次修订 · {new Date(r.at).toLocaleString("zh-CN", { timeZone: timezone })}（档案当地时间）
      {r.start && isCalendarDate(r.start) && <><br/>原复盘周 · {r.start} 至 {addDays(r.start, 6)}</>}
      <br/>{r.from} → {r.to}
    </p>)}
    {!!originalConclusionText && <><strong>{current ? "当前采用" : revisions?.length ? "最近一次核定" : "待核对"}</strong>
      <p>{row.conclusionText.join("。")}</p></>}
  </details>;
}

export function EndAssessment({ profile, task, transfer, isAdmin, hold, onChanged, onReview, reviewStart }: {
  profile: ProfileSummary;
  task?: ScheduleTask;
  transfer: EndTransfer;
  isAdmin: boolean;
  hold?: (value: boolean) => void;
  onChanged: () => void;
  onReview?: () => void;
  reviewStart?: string;
}) {
  const { draft, edit, checkNext } = transfer;
  const [data, setData] = useState<EndWorkspace>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<ReturnType<typeof checkEnd>>();
  const [earlier, setEarlier] = useState("");
  const [redo, setRedo] = useState(!!draft);
  const title = useRef<HTMLDivElement>(null);
  const inputs = useRef<HTMLFieldSetElement>(null);
  const ticket = useRef(0);
  const writing = useRef(false);
  const base = "/api/profiles/" + profile.id;
  const access = () => ({ grantId: profile.grantId, signal: AbortSignal.timeout(20000) });
  useLayoutEffect(() => {
    hold?.(busy);
    return () => hold?.(false);
  }, [busy]);

  // 四份读数必须是同一版。末周和本段、实际评估日和当前开段依据分别核对。
  const read = async (key: number, sent?: EndSubmission) => {
    const [f, l, r, n] = await Promise.all([
      apiRequest<AssessmentFormResponse>(base + "/assessments/form?kind=" + encodeURIComponent("段末"), access()),
      apiRequest<{ assessments: AssessmentListItem[]; version?: number }>(base + "/assessments", access()),
      apiRequest<ReviewFormResponse>(base + "/reviews/form", { ...access(), method: "POST", body: {} }),
      apiRequest<NextSegmentResponse>(base + "/next-segment", access()),
    ]);
    if (key !== ticket.current) return;
    const found = endWorkspace(f, l, r, n, profile);
    if (reviewStart && reviewStart !== found.start &&
        !(found.rows.length && r.weeks.some(w => w.start === reviewStart && w.n === found.segment)))
      throw Error("这份复盘与当前第 4 周不一致。请回原周，按开始日期核对。");
    setData(found);
    if (sent) {
      const result = checkEnd(sent, found);
      setOutcome(result);
      if (result === "verified") {
        setEarlier(typeof found.latest?.date === "string" && found.latest.date > String(sent.record.date) ? String(sent.record.date) : "");
        setRedo(false);
        edit(undefined);
        onChanged();
      }
    }
  };
  const retry = async (sent?: EndSubmission) => {
    if (writing.current) return;
    const key = ++ticket.current;
    setBusy(true);
    setError("");
    setOutcome(undefined);
    setData(undefined);
    try { await read(key, sent); }
    catch (e) { if (key === ticket.current) setError(formatApiError(e)); }
    finally { if (key === ticket.current) setBusy(false); }
  };
  useEffect(() => {
    void retry(draft?.sent);
    return () => { ++ticket.current; };
  }, [profile.id]);

  useEffect(() => {
    if (!busy && title.current) focusWeekTarget(title.current);
  }, [busy, outcome, error]);

  const stale = !!data && (profile.version > data.version ||
    !!draft && (!sameEnd(draft, data) || draft.version !== data.version));
  const checkResume = data?.next.current?.pauseNeedsEnd === false;
  const allowed = !!data && data.savedReview && !data.endRepair && !transfer.reviewDirty && !profile.hasConflict && !checkResume &&
    (data.next.pendingAssessment?.kind === "段末" || !!data.latest && ["ready","wait","unsupported"].includes(data.next.status));
  const source = data && { profileId:data.profileId, segment: data.segment, start: data.start, product: data.product,
    version: data.version, templateHash: data.templateHash };
  const date = draft?.date ?? data?.today ?? "";
  const values = draft?.values ?? {};
  const advanced = !!draft?.advanced && isAdmin;
  const update = (patch: Partial<EndDraft>) => {
    if (!source || stale || draft?.sent || writing.current) return;
    edit({ ...source, date, values, ...draft, ...patch });
    setError("");
  };
  const dated = data && datedEndForm(data.form, date);
  const form = dated && { ...dated.form, lines: [] };
  const goal = data?.latest && datedEndForm(data.form, String(data.latest.date)).form.sections.find(s => s.id === "goal");
  const missing = form ? missingFields(form, values) : [];
  const invalid = form?.sections.flatMap(s => s.fields).find(f => {
    const v = values[f.key], i = f.input;
    return !f.readonly && fieldVisible(f, values) && (i.type === "int" || i.type === "decimal") && typeof v === "number" &&
      (v < i.min || i.max !== undefined && v > i.max || i.type === "int" && !Number.isInteger(v));
  });
  const problem = !date || data && (date < data.start || date > data.today) ? "请核对评估日期" :
    invalid ? "请核对“" + invalid.label + "”的范围" : missing.length ? "还差 " + missing.length + " 项，先填“" + missing[0].label + "”" : "";
  const locate = () => {
    const field = Array.from(inputs.current?.querySelectorAll<HTMLElement>("[data-review-field]") ?? [])
      .find(n => n.dataset.reviewField === (invalid ?? missing[0])?.key);
    const node = !date || data && (date < data.start || date > data.today) ? document.getElementById("as-date") :
      field?.querySelector<HTMLElement>("input, select, button, textarea");
    if (node) focusWeekTarget(node);
  };

  const submit = async () => {
    if (writing.current || busy || stale || draft?.sent || !allowed || !data || !source || !form || !draft || (!advanced && (problem || dated?.blocked))) return;
    const key = ++ticket.current;
    setError("");
    let sent: EndSubmission | undefined;
    writing.current = true;
    setBusy(true);
    try {
      const record = advanced ? JSON.parse(draft.raw ?? "") : buildAssessmentRecord(form, values, date);
      if (record?.kind !== "段末" || record.segment !== data.segment) throw Error("请核对本段段号和评估种类。");
      record.schema = ASSESS_FORMAT;
      delete record.conclusion;
      sent = { ...source, ids: data.ids, record };
      const res = await apiRequest<{ logicalPath: string }>(base + "/assessments", { ...access(), method: "POST", body: { expectedVersion: data.version, templateHash: data.templateHash, record } });
      if (key !== ticket.current) return;
      if (typeof res?.logicalPath === "string" && savedDocument(res, data.version))
        sent.receipt = { id: res.id, logicalPath: res.logicalPath };
      edit({ ...draft, sent });
      await read(key, sent);
    } catch (e) {
      if (key !== ticket.current) return;
      if (sent && (!(e instanceof ApiError) || e.status === 408 || e.status >= 500 || sent.receipt)) {
        edit({ ...draft, sent });
        setData(undefined);
        setError("请先核对结果，再继续。");
      } else if (sent && e instanceof ApiError && e.status === 409) {
        setData(undefined);
        setError("记录已更新，这次评估未保存。请重新读取后核对原周。");
      } else setError(e instanceof SyntaxError ? "高级填写里的内容不是合法的记录。" : formatApiError(e));
    } finally {
      writing.current = false;
      if (key === ticket.current) setBusy(false);
    }
  };

  const back = onReview && <button type="button" class="btn" disabled={busy} onClick={onReview}>回原周核对</button>;
  const drop = () => {
    edit(undefined);
    setOutcome(undefined);
    setRedo(false);
    setError("");
    if (stale || !data || pending) {
      onChanged();
      void retry();
    }
  };
  const pending = draft?.sent;
  const showForm = !pending && !stale && allowed && (!data?.latest || redo);
  return <div class="stack end-assessment">
    <div {...taskFocus(task,"notice plain")}><div ref={title} tabIndex={-1} role="status">
      {data ? `第 ${data.segment} 段 · ${data.start} 起第 4 周。复盘${data.savedReview ? "已保存" : "尚未保存"}。` : null}
      {busy && (writing.current ? "正在保存并核对段末评估…" : "正在核对本段记录…")}
      {!busy && !pending && draft && "段末评估尚未保存，填写暂留在本页，关闭或刷新会丢失。"}
    </div></div>
    {error && <div class="notice warn" role="alert" style={{whiteSpace:"pre-wrap"}}>{error}</div>}
    {!busy && pending && <section class="section stack">
      <h2>段末评估保存结果待核对</h2>
      <span>{pending.start} 起的原周。只读回记录，不重复提交。</span>
      {outcome === "unchanged" && <div>暂未看到新增记录。请保留填写，确认后再决定是否重新提交。</div>}
      {outcome === "changed" && <div>档案或评估已更新，无法确认是否是这次提交。请比对本段记录，按最新情况继续。</div>}
      <button type="button" class="btn primary" onClick={() => void retry(pending)}>核对保存结果</button>
      {outcome === "unchanged" && <button class="btn" onClick={() => { edit({ ...draft, sent: undefined }); setOutcome(undefined); }}>保留填写，返回核对</button>}
    </section>}
    {!busy && !data && <div class="stack">
      <div class="row">{!pending && <button class="btn" onClick={() => void retry()}>重新读取评估记录</button>}{back}</div>
      {draft && <div><button class="btn" onClick={() => {
        if (!window.confirm("放弃本页未存的段末填写并返回原周？此前是否已保存仍需联网查看本段已存评估，请勿重复提交。")) return;
        edit(undefined);
        onReview?.();
      }}>放弃本页填写并回原周</button></div>}
    </div>}
    {data && !pending && !stale && !allowed && <div class="notice warn stack">
      {transfer.reviewDirty ? "原周另有修改未保存。请先回原周处理更正，再核对段末结论。" :
       data.endRepair ? `${data.endRepair.start} 起的原周 · ${data.endRepair.message}` :
       !data.savedReview ? "请先保存原周复盘，再做段末评估。" :
       profile.hasConflict ? "手机传回了新记录，请先核对原周和更正。" :
       checkResume ? "计划仍暂停。请回原周核对恢复条件，已保存的评估可在下方查看。" :
       data.next.message || "请先处理上方列出的事项，再核对段末。"}
      {back}
    </div>}
    {data && !busy && (stale || pending && outcome === "changed") && <div class="notice warn stack">
      当前记录与本页填写依据不同。旧填写没有套用到新记录，离开会丢失未保存内容。
      {draft && <details><summary>查看本页填写</summary>
        <div>{draft.date} · 第 {draft.segment} 段，{draft.start} 起的原周</div>
        {draft.advanced ? <pre style={{whiteSpace:"pre-wrap"}}>{draft.raw}</pre> :
          form?.sections.flatMap(s=>s.fields).filter(f=>draft.values[f.key]!==undefined).map(f=>
            <div key={f.key}>{f.label}　{String(draft.values[f.key])}</div>)}
      </details>}
      {back}
      <button class="btn" onClick={drop}>{draft ? "放弃本页填写，按最新记录继续" : "重新读取当前段"}</button>
    </div>}
    {showForm && data && form && <section class="section stack">
      <h2>按第 4 周的实际记录填写</h2>
      <div class="muted">俯卧撑按原难度级和成品要求复测。{data.product.includes("居家") ?
        "单车填这周实际骑过的方式和数值，无需另骑一次。" : "靠墙静蹲填实际秒数。照成品核对深度、时长上限和停止要求。"}</div>
      {data.form.summary[0] && <div class="notice plain">{data.form.summary[0]}</div>}
      <fieldset disabled={busy} ref={inputs} class="stack" style={{padding:0, margin:0, border:0, minWidth:0}}>
        {!advanced && <>
          <label class="field2" for="as-date">哪天做的
            <input type="date" id="as-date" value={date} min={data.start} max={data.today}
              onInput={e=>update({date:e.currentTarget.value,values:clearDatedAnswers(values)})}/>
          </label>
          {dated?.blocked ? <div class="notice warn" role="alert">{dated.blocked}</div> :
            <FormRenderer markFields sections={form.sections} values={values} onChange={(key,value)=>update({values:{...values,[key]:value}})}/>}
        </>}
        {isAdmin && <details open={advanced} onToggle={e=>{ if(e.currentTarget.open!==advanced)update({advanced:e.currentTarget.open}); }}>
          <summary>高级：直接填完整的评估记录（管理员）</summary>
          <label class="field2">评估记录<textarea value={draft?.raw ?? ""} onInput={e=>update({raw:e.currentTarget.value})}/></label>
        </details>}
      </fieldset>
      {draft && <details><summary>核对这次填写</summary>
        {advanced ? <pre style={{whiteSpace:"pre-wrap"}}>{draft.raw}</pre> :
          <><div>评估日期　{date}</div>
          {form.sections.flatMap(s=>s.fields).filter(f=>fieldVisible(f,values) && values[f.key]!==undefined).map(f=>
            <div key={f.key}>{f.label}　{String(values[f.key])}</div>)}</>}
      </details>}
      {!advanced && !dated?.blocked && problem && <div><button type="button" class="btn" onClick={locate}>{problem}</button></div>}
      <button type="button" class="btn primary big" disabled={busy || !draft || (advanced ? !draft.raw : !!problem || !!dated?.blocked)} onClick={() => void submit()}>
        保存段末评估
      </button>
      {back}
      {draft && <button type="button" class="btn" disabled={busy} onClick={drop}>放弃本次评估填写</button>}
    </section>}
    {data && !pending && !stale && allowed && !redo && data.latest && <section class="section stack" role="status">
      <h2>段末评估已保存</h2>
      {earlier && <div class="notice plain">{earlier} 的段末评估已保存。下一段仍按 {String(data.latest.date)} 的评估决定。</div>}
      <div>{String(data.latest.date)} · {data.latest.conclusionText.join("。")}</div>
      {goal && <div class="notice plain">
        <h3>进入稳定期时的目标</h3>
        <p>{data.latest.record.goal ? "本次记录为“" + data.latest.record.goal + "”。" : "没有另选目标，按保持核对。"}
          {goal.fields.length ? "开段时按实际日期重算可选项。要改意向，请重新填写段末评估。" : goal.notes.join(" ")}</p>
      </div>}
      <p>下一段还没开。请核对实际可选的方向和日期。</p>
      <button type="button" class="btn primary big" onClick={checkNext}>查看下一段安排</button>
      {back}
      <button type="button" class="btn small" onClick={()=>{setEarlier("");setRedo(true);}}>重新填写段末评估</button>
    </section>}
    {data && <details class="section" open={!!pending || !allowed || !!dated?.blocked}>
      <summary>查看本段已存评估与复盘汇总</summary>
      {data.rows.map(a => <AssessmentHistory key={String(a.id)} row={a} timezone={profile.timezone} held={!!data.endRepair || profile.hasConflict}
        current={!data.endRepair && !profile.hasConflict && !stale && a.id === data.latest?.id} />)}
      {form?.summary.map((line,i)=><div key={i}>{line}</div>)}
    </details>}
  </div>;
}
