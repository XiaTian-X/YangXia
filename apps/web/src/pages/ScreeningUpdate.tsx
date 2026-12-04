import { useState } from "preact/hooks";
import { apiRequest, formatApiError } from "../lib/api.ts";

type Answer = "是" | "否";
type Screen = { answers: { item: string; answer: Answer }[]; date: string; doctorCleared: boolean };
type Form = { items: string[]; missing: string[]; version: number; date: string };

// 以题目原文匹配旧答案。新增题没有默认值，核对页面只在告知有效后打开。
export function ScreeningUpdate({ id, version, screening, onSaved, missing }: {
  id: string; version: number; screening: Screen; missing:boolean; onSaved: () => void;
}) {
  const [form, setForm] = useState<Form | null>(null);
  const [answers, setAnswers] = useState<Record<string, Answer>>({});
  const [reviewed, setReviewed] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const path = "/api/profiles/" + id;
  const old = new Map(screening.answers.map(a => [a.item, a.answer]));
  const value = (item: string) => answers[item] ?? old.get(item);
  const positive = form?.items.some(q => value(q) === "是" && old.get(q) !== "是");
  async function open() {
    setBusy(true); setError("");
    try {
      const r = await apiRequest<Form>(path + "/screening");
      if (r.version !== version) throw Error("档案已变化，请刷新后再补筛");
      setForm(r);
    } catch (e) { setError(formatApiError(e)); }
    finally { setBusy(false); }
  }
  async function save() {
    if (!form || !reviewed || form.items.some(q => !value(q))) return;
    setBusy(true); setError("");
    try {
      const next = { ...screening, answers: form.items.map(item => ({ item, answer: value(item) })), date: form.date };
      await apiRequest(path, { method: "PATCH", body: { expectedVersion: version, patch: { screening: next } } });
      onSaved();
    } catch (e) { setError(formatApiError(e)); }
    finally { setBusy(false); }
  }
  return <section class="section stack">
    <h2>{missing?"请补齐安全筛查":"重新核对安全筛查"}</h2>
    {!missing && <p>上次筛查在 {screening.date}。情况变化时请重新核对，超过一年还要在评估与复盘做满一年触发评估。</p>}
    <p>先按身份阅读并确认最新健康信息告知，再逐项核对。旧答案按原题显示。只记是或否，不填写病情细节。原医生同意日期仅作历史依据。仍需医生同意的，请在补筛后另填本次实际日期。</p>
    {!form ? <button type="button" class="btn" disabled={busy} onClick={open}>{missing?"打开筛查":"重新筛查"}</button> : <>
      {form.items.map((item, i) => <fieldset key={item}>
        <legend>{form.missing.includes(item) ? "需补答 · " : ""}{item}</legend>
        {(["是", "否"] as const).map(a => <label key={a} style={{ display: "inline-flex", padding: "10px", gap: "6px" }}>
          <input type="radio" name={"screen-" + i} checked={value(item) === a} disabled={busy}
            onChange={() => { setAnswers({ ...answers, [item]: a }); setReviewed(false); }} />{a}
        </label>)}
      </fieldset>)}
      {positive && <p class="banner warn">有新增的“是”。保存后原来的医生同意不再适用。请先问医生，并遵守成品的适用范围。</p>}
      <label class="row"><input type="checkbox" checked={reviewed} onChange={e => setReviewed(e.currentTarget.checked)} />
        已在 {form.date} 逐项重新核对全部答案</label>
      <button type="button" class="btn primary" disabled={busy || !reviewed || form.items.some(q => !value(q))} onClick={save}>保存本次筛查</button>
    </>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
