import { useEffect, useRef, useState, useLayoutEffect } from "preact/hooks";
import { taskFocus, type ScheduleTask } from "../components/ScheduleTask.tsx";
import { EntryDayNotice } from "../components/EntryDayNotice.tsx";
import { EquipmentChoices } from "../components/EquipmentChoices.tsx";
import { missingFields, uncoveredChoiceGroups, type ChoiceGroup, type AssessmentForm } from "@yangxia/course-core";
import type { ConsentNotice } from "../types.ts";
import { apiRequest, formatApiError } from "../lib/api.ts";
import { ConsentReader } from "../components/ConsentReader.tsx";
import { FormRenderer, type FormValues } from "../components/FormRenderer.tsx";

type Status = {
  version: number; products: string[]; product?: string; today: string; age?: string;
  need?: { kind: string; by: string; canConfirm: boolean; inPerson: boolean; why?: string; notice: ConsentNotice };
  questions?: { groups: ChoiceGroup[]; crossing: boolean; annual: boolean; preliminary: boolean; prereqs: { id: string; ask: string; note: string }[]; needsBirth: boolean; items: string[]; conditions: { name: string; ask: string; note: string }[] };
};
type Form = { form: AssessmentForm; stage: string; bedtime: string; note?: string; ticket?: string };
type DayCheck = { dayNotice: string; ticket: string };
type Preview = { product: string; start: string; type: string; tell: string[]; training: string; why: string; saved: boolean };

export function ChangePlanPanel({ id, onSaved, onReady, task }: { id: string; onSaved: (preliminary: boolean) => void; onReady?: (ready: boolean) => void; task?: ScheduleTask }) {
  const base = "/api/profiles/" + id + "/change-plan";
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<Status | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [checked, setChecked] = useState(false);
  const [present, setPresent] = useState(false);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [choices, setChoices] = useState<string[]>([]);
  const [conditions, setConditions] = useState<Record<string, boolean>>({});
  const [prereqs, setPrereqs] = useState<Record<string, boolean>>({});
  const [birth, setBirth] = useState("");
  const [wake, setWake] = useState("");
  const [walk, setWalk] = useState("");
  const [screenDate, setScreenDate] = useState("");
  const [doctorDate, setDoctorDate] = useState("");
  const [form, setForm] = useState<Form | null>(null);
  const [day, setDay] = useState<DayCheck | null>(null);
  const [values, setValues] = useState<FormValues>({});
  const [preview, setPreview] = useState<Preview | null>(null);
  const [training, setTraining] = useState<boolean | undefined>();
  const [exam, setExam] = useState(false);
  const seq = useRef(0);
  useLayoutEffect(() => () => { seq.current++; }, []);
  const need = status?.need;
  const q = status?.questions;
  const target = { product: status?.product, expectedVersion: status?.version };
  const draft = {
    ...target, choices, asOf: status?.today, wake: q?.preliminary ? undefined : wake, prereqs, answers, conditions, birth: birth || undefined, walk: walk ? Number(walk) : undefined,
    screenDate: screenDate || undefined, doctorDate: doctorDate || undefined
  };
  const post = <T,>(path: string, body: object) => apiRequest<T>(base + path, { method: "POST", body });
  const run = async <T,>(work: () => Promise<T>, apply: (result: T) => void) => {
    const token = ++seq.current;
    setBusy(true); setError("");
    try {
      const result = await work();
      if (token === seq.current) apply(result);
    } catch (e) {
      if (token === seq.current) {
        setError(formatApiError(e)); setChecked(false); setPresent(false); setPreview(null);
      }
    } finally { if (token === seq.current) setBusy(false); }
  };
  const reset = () => {
    onReady?.(false); setPrereqs({}); setStatus(null); setChecked(false); setPresent(false); setAnswers({}); setConditions({}); setChoices([]);
    setBirth(""); setWake(""); setWalk(""); setScreenDate(""); setDoctorDate("");
    setDay(null); setForm(null); setValues({}); setPreview(null); setTraining(undefined); setExam(false);
  };
  const load = (product = "") => {
    reset();
    void run(() => apiRequest<Status>(base + (product ? "?product=" + encodeURIComponent(product) : "")), s => { setStatus(s); onReady?.(!!s.questions); });
  };
  useEffect(() => {
    if (task?.pending()) { setOpen(true); load(); }
  }, [task]);
  const confirm = () => {
    if (!need || !checked || (need.inPerson && !present)) return;
    void run(() => post("/confirm", { ...target, confirmation: { kind: need.kind, by: need.by, seenVersion: need.notice.version, inPerson: present } }),
      () => load(status?.product));
  };
  const openForm = () => void run(() => post<Form | DayCheck>("/form", {
    ...draft, ...(day ? { ticket: day.ticket, dayChecked: true } : {})
  }), r => {
    if ("dayNotice" in r) setDay(r);
    else { setDay(null); setForm(r); }
  });
  const submit = (commit: boolean) => void run(() => post<Preview>("", { ...draft, values, commit, ticket: form?.ticket, trainingChoice: training, outsideExamWeek: exam }), r => {
    if (r.saved) onSaved(!!q?.preliminary);
    else { setPreview(r); setTraining(undefined); setExam(false); }
  });
  return <section class={open || task ? "section stack" : "change-plan-shortcut"}>
    <button class="btn" aria-expanded={open} disabled={busy} onClick={() => {
      if (!open) load(); else reset();
      setOpen(!open);
    }}>换场地或年龄段</button>
    {open && <>
      {error && <div {...taskFocus(status ? undefined : task, "banner danger")} role="alert">{error}</div>}
      {status && <label {...taskFocus(task, "field2")}>准备换到哪份起始期成品
        <select disabled={busy} value={status.product ?? ""} onChange={e => load(e.currentTarget.value)}>
          <option value="">请选择</option>
          {status.products.map(p => <option key={p} value={p}>{p}</option>)}
        </select>
      </label>}
      {status && !status.products.length && <p>今天没有适用的其他成品。同年龄段的学段变化随新段或稳定期新一轮更新。</p>}
      {need && (need.canConfirm ? <>
        <h3>请{need.by}自己阅读并确认</h3>
        <ConsentReader key={status!.product + need.kind + need.by + need.notice.version} notice={need.notice}
          checked={checked} onChange={setChecked} label={"我是" + need.by + "，已看完并同意"}
          hint={"记为" + need.by + (need.inPerson ? "当面确认" : "网页确认")} big={status?.age === "a65"} disabled={busy} />
        {need.inPerson && <label class="row"><input type="checkbox" checked={present} disabled={busy}
          onChange={e => setPresent(e.currentTarget.checked)} />本人在场，自己看完并操作</label>}
        <button class="btn primary" disabled={busy || !checked || (need.inPerson && !present)} onClick={confirm}>确认这一条</button>
      </> : <>
        <p>{need.why}。若需本人确认，请本人用绑定该档案的手机，进入设置里的“换场地或年龄段的告知”。升入初中后可从家庭与档案为本人手机生成绑定码。</p>
        <button class="btn" disabled={busy} onClick={() => load(status?.product)}>重新核对告知</button>
      </>)}
      {q && !form && !day && <fieldset disabled={busy} class="stack">
        <legend>核对新成品条件</legend>
        {q.annual && <p>原筛查已超过一年。本次跨段评估也会记为满一年复评。</p>}
        {q.prereqs.map(x => <label class="field2" key={x.id}>{x.ask}<span class="hint">{x.note}</span>
          <select value={prereqs[x.id] === undefined ? "" : String(prereqs[x.id])} onChange={e => {
            const next = { ...prereqs }, value = e.currentTarget.value;
            if (value) next[x.id] = value === "true"; else delete next[x.id];
            setPrereqs(next);
          }}><option value="">请回答</option><option value="true">是</option><option value="false">否</option></select>
        </label>)}
        {q.preliminary ? <p>满四十岁后先补开工前提和跨段评估。若有新情况或需问医生，先在家庭与档案核对原筛查、训练条件和医生同意。本次不换版，等这一轮结束后再重新筛查并正式换版。</p> : <>
          <p>在实际换版日办理。先完成上一周的复盘，到了段末或周期末还要做对应评估。换版从起始期开始，原有减量和停练限制仍要核对。</p>
          {q.needsBirth && <label class="field2">出生年月<input type="month" value={birth} onInput={e => setBirth(e.currentTarget.value)} /></label>}
          <label class="field2">平时起床时间<input type="time" value={wake} onInput={e => setWake(e.currentTarget.value)} /></label>
          {q.crossing && <>
            <label class="field2">重新筛查的日期<input type="date" max={status?.today} value={screenDate} onChange={e => setScreenDate(e.currentTarget.value)} /></label>
            {q.items.map(item => <label class="field2" key={item}>{item}
              <select value={answers[item] ?? ""} onChange={e => setAnswers({ ...answers, [item]: e.currentTarget.value })}>
                <option value="">请逐项回答</option><option>是</option><option>否</option>
              </select>
            </label>)}
            <label class="field2">新筛查后医生同意的日期（无同意不填）
              <input type="date" max={status?.today} value={doctorDate} onChange={e => setDoctorDate(e.currentTarget.value)} />
            </label>
            {status?.age === "a65" && <label class="field2">按成品已定的散步分钟<input type="number" min="1" value={walk} onInput={e => setWalk(e.currentTarget.value)} /></label>}
          </>}
          <p>按新场地重新核对，旧器材选择不带入。没确认按保守做法，已有风险不会因留空解除。</p>
          <EquipmentChoices groups={q.groups} choices={choices} onChange={setChoices} />
          {q.conditions.map(c => <label class="field2" key={c.name}>{c.ask}<span class="hint">{c.note}</span>
            <select value={conditions[c.name] === undefined ? "" : String(conditions[c.name])} onChange={e => {
              const next = { ...conditions }; const value = e.currentTarget.value;
              if (value) next[c.name] = value === "true"; else delete next[c.name];
              setConditions(next);
            }}><option value="">没确认</option><option value="true">是</option><option value="false">否</option></select>
          </label>)}
        </>}
        <button class="btn primary" disabled={uncoveredChoiceGroups(q.groups, choices).length > 0} onClick={openForm}>核对条件并查看评估项</button>
      </fieldset>}
      {day && <fieldset class="stack" disabled={busy}>
        <legend>运动测试前由本人核对 · {status?.today}</legend>
        <p>按新成品核对今天的停止和恢复要求。如有不适或拿不准，请暂不测试，无需填写原因。</p>
        <EntryDayNotice text={day.dayNotice} />
        <button class="btn primary" onClick={openForm}>已核对今天的要求，继续</button>
        <button class="btn" onClick={() => setDay(null)}>暂不测试，返回条件</button>
      </fieldset>}
      {form && <fieldset class="stack" disabled={busy}>
        <legend>{q?.preliminary ? "补开工前提" : form.stage + " · 按公式 " + form.bedtime + " 上床"}</legend>
        {!q?.preliminary && form.note && <p class="hint">{form.note}</p>}
        {!preview ? <>
          {q?.preliminary ? <p>本次仅补体检和血压前提，无需做运动测试。轮末换版时再核对新成品要求。</p> :
            <p>请在 {status?.today} 按新成品完成{q?.crossing ? "跨年龄段" : "换场地"}触发评估。只填真实完成的项目。</p>}
          <FormRenderer sections={form.form.sections} values={values} onChange={(k, v) => setValues({ ...values, [k]: v })} />
          <button class="btn primary" disabled={missingFields(form.form, values).length > 0} onClick={() => submit(false)}>{q?.preliminary ? "预览评估" : "预览换版"}</button>
          <button class="btn" onClick={() => { setForm(null); setValues({}); }}>返回修改条件</button>
        </> : <>
          <h3>{preview.product} · {preview.start} {q?.preliminary ? "补评估" : "开始" + preview.type + "段"}</h3>
          {preview.tell.map(t => <p key={t}>{t}</p>)}
          {preview.training === "choose" && <label class="field2">本人要培训期吗
            <select value={String(training)} onChange={e => setTraining(e.currentTarget.value === "undefined" ? undefined : e.currentTarget.value === "true")}>
              <option value="undefined">请本人选择</option><option value="true">要</option><option value="false">不要</option>
            </select>
          </label>}
          {status?.age === "a13" && <label class="row"><input type="checkbox" checked={exam} onChange={e => setExam(e.currentTarget.checked)} />已与本人核对，今天开始避开考试周</label>}
          {!q?.preliminary && <p>确认后会一起保存评估并开段，重新核对已发课程。当天开始不能撤回。</p>}
          <button class="btn primary" disabled={(preview.training === "choose" && training === undefined) || (status?.age === "a13" && !exam)} onClick={() => submit(true)}>{q?.preliminary ? "只保存本次评估" : "确认换版并开段"}</button>
          <button class="btn" onClick={() => setPreview(null)}>返回核对评估</button>
        </>}
      </fieldset>}
    </>}
  </section>;
}
