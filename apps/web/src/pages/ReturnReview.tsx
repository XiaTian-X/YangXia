import { useState } from "preact/hooks";
import { FormRenderer } from "../components/FormRenderer.tsx";
import { DocumentPreview } from "../components/DocumentPreview.tsx";
import { Pills } from "../components/Pills.tsx";
import { newDocumentDraft } from "../lib/document-draft.ts";
import { emergencyFor } from "../lib/emergency.ts";
import type { ReviewFormResponse } from "../types.ts";
import { reviewActivities } from "./review-activities.ts";
import { reviewFields, type ReviewEdits } from "./review-draft.ts";

export function OriginalSummary({ data, edits }: { data: ReviewFormResponse; edits: ReviewEdits }) {
  const { form, saved } = data;
  const { values } = edits;
  const extra = form.sections.filter(s => s.id !== "week" && s.id !== "moves" && s.id !== "habits")
    .flatMap(s => s.fields).filter(f => values[f.key] !== undefined);
  return <div class="stack">
    <strong>{form.start} 至 {form.end} · {saved ? "原周复盘已保存" : "原周复盘待保存"}</strong>
    <span>正式训练 {String(values.trainings ?? "未填")} 次
      {!!values.minimumTrainings && <>，其中最低可行 {String(values.minimumTrainings)} 次</>}
      {form.half && " · 练过半量"} · {edits.symptoms === "有" ? "有不适" : "无不适"}</span>
    <div class="row">{form.sections.find(s => s.id === "habits")?.fields.map(f =>
      <span class="tag" key={f.key}>{f.key.slice(7)} {String(values[f.key] ?? "未填")} 天</span>)}</div>
    {extra.map(f => <small key={f.key}>{f.label} · {values[f.key] === true ? "是" : values[f.key] === false ? "否" : String(values[f.key])}</small>)}
    {saved && <small>本次不重复保存。如有遗漏，请回原周核对更正。</small>}
  </div>;
}

export function ReturnReview({ data, edits, edit, sync }: {
  data: ReviewFormResponse; edits: ReviewEdits; edit: (patch: Partial<ReviewEdits>) => void; sync: () => void;
}) {
  const { form, calendar } = data;
  const { symptoms, values, md } = edits;
  const [some, setSome] = useState(false);
  const count = typeof values.trainings === "number" ? values.trainings : undefined;
  const trained = count === 0 ? "none" : some || count !== undefined ? "some" : "";
  const { floor } = reviewFields(form, values, symptoms, data.evidence.minimumTrainings);
  const activities = reviewActivities(form, calendar, data.today);
  const change = (k: string, v: unknown) => edit({ values: { ...values, [k]: v } });
  const optional = form.sections.filter(s => s.id === "moves");
  const draft = newDocumentDraft(md);
  return <section class="card">
    <div class="muted">{data.declaration.replace(/^> /, "")}</div>
    <div class="row-between">
      <h3 class="h2">{form.start} 至 {form.end}</h3>
      <span class="tag">第 {form.segment} 段第 {form.week} 周{form.training && !("afterMax" in form.training) && " · 第 " + form.training.attempt + " 遍"}</span>
    </div>
    <span>收到 {form.sessions.length} 条主课记录，核得 {form.minTrainings} 次。拆课同日合计一次，全部跳过不计。独立活动不抵主课。</span>
    {(!!form.sessions.length || !!activities?.length) && <details>
      <summary>查看原周记录和独立活动</summary>
      {form.sessions.map((s,i) => <p key={i}>{s.date} · {s.course}{s.half && " · 半量"} {s.symptoms.join("、")}</p>)}
      {activities?.map(a => <p key={a.key}>{a.when} · {a.name} · {a.state}</p>)}
    </details>}
    <div class="stack" data-review-field="trainings">
      <strong>这一周实际练了几次？</strong>
      <Pills label="这一周实际练了几次" value={trained}
        options={[{ value: "none", label: "没练", disabled: form.minTrainings > 0 },
          { value: "some", label: "练过" }, { value: "sync", label: "有记录待传" }]}
        onChange={v => {
          if (v === "sync") return sync();
          setSome(v === "some");
          if (v === "none") edit({ values: { ...values, trainings: 0, minimumTrainings: 0 } });
          else if (count === 0) change("trainings", undefined);
        }} />
      {trained === "some" && <>
        <div class="return-pair">
          <label class="field2">正式训练次数
            <select value={count ?? ""} onChange={e => change("trainings", e.currentTarget.value ? Number(e.currentTarget.value) : undefined)}>
              <option value="">请选择</option>
              {Array.from({length:14}, (_,i) => i+1).map(n =>
                <option key={n} value={n} disabled={n < form.minTrainings}>{n} 次</option>)}
            </select>
          </label>
          <label class="field2" data-review-field="minimumTrainings">其中最低可行（选填）
            <select value={String(values.minimumTrainings ?? "")} onChange={e => change("minimumTrainings", Number(e.currentTarget.value))}>
              {Array.from({length:15}, (_,i) =>
                <option key={i} value={i} disabled={i < data.evidence.minimumTrainings}>{i} 次</option>)}
            </select>
          </label>
        </div>
        {floor > form.minTrainings && (!count || count < floor) &&
          <span class="notice warn">最低可行不能抵掉已有的其他记录。合计至少 {floor} 次，请核对两项。</span>}
      </>}
    </div>
    <div class="stack" data-review-field="symptoms">
      <strong>这一周有没有疼痛、头晕、胸闷？</strong>
      {form.symptomsLocked ? <span class="tag danger">有 · 记录里写了，不能取消</span> :
        <Pills label="原周有没有疼痛、头晕、胸闷" value={symptoms} tone={{有:"danger"}}
          options={[{value:"没有", label:"没有"}, {value:"有", label:"有"}]} onChange={v => edit({ symptoms: v === "有" ? "有" : "没有" })}/>}
      {symptoms === "有" && <div class="notice danger" role="alert">{emergencyFor(form.age)} 先按《安全须知》处理，安全后再保存原周复盘。</div>}
    </div>
    {form.sections.filter(s => s.id === "habits").map(s => <div class="stack" key={s.id}>
      <div class="return-pair">
        {s.fields.map(f => <label class="field2" key={f.key} data-review-field={f.key}>
          {f.key.slice(7)}达标天数
          <select aria-label={f.key.slice(7) + "达标天数"} value={String(values[f.key] ?? "")}
            onChange={e => change(f.key, e.currentTarget.value ? Number(e.currentTarget.value) : undefined)}>
            <option value="">请选择</option>
            {Array.from({length:8}, (_,i) => <option key={i} value={i}>{i} 天</option>)}
          </select>
          <span class="hint">{f.label}</span>
        </label>)}
      </div>
      <span class="muted">{s.notes.join(" ")}</span>
    </div>)}
    <FormRenderer sections={form.sections} skip={["week", "habits", "moves"]} values={values} onChange={change} markFields/>
    <details>
      <summary>动作表现和复盘正文 · 选填</summary>
      <FormRenderer sections={optional} values={values} onChange={change} markFields/>
      <label class="field2" data-review-field="md">写给自己看的几句
        <textarea rows={3} value={md} onInput={e => edit({md:e.currentTarget.value})}/>
        <span class="hint">可不填。保存时自动添加完整声明。</span>
      </label>
      <DocumentPreview draft={draft} />
    </details>
  </section>;
}
