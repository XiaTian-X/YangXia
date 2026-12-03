// 评估（设计稿"网页 · 评估"）：四种评估要问、要测什么由核心 assessmentForm 给，网页照着渲染；
// 记录由核心 buildAssessmentRecord 组装，结论由服务端重算、照 conclusionLines 翻成人话。
import { buildAssessmentRecord, conclusionLines, missingFields, type AssessmentForm } from "@yangxia/course-core";
import { useEffect, useRef, useState } from "preact/hooks";
import { FormRenderer, type FormValues } from "../components/FormRenderer.tsx";
import { apiRequest, formatApiError } from "../lib/api.ts";
import type { AssessmentFormResponse, AssessmentListItem, ProfileSummary } from "../types.ts";
import { MasteryPanel } from "./MasteryPanel.tsx";

type Kind = "入门" | "段末" | "周期末" | "触发" | "培训";
/** 阶段 9："培训"是掌握评估（培训期那一周的周末做）。 */
const KINDS: Kind[] = ["入门", "段末", "周期末", "触发", "培训"];

function todayIso(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function AssessPanel({ profile, isAdmin, initialKind, onChanged, onGoReview }: {
  profile: ProfileSummary;
  isAdmin: boolean;
  initialKind?: Kind;
  onChanged: () => void;
  /** 掌握评估存好以后回复盘页定下一周。 */
  onGoReview?: () => void;
}) {
  const [kind, setKind] = useState<Kind>(initialKind ?? "入门");
  const [product, setProduct] = useState<string>("");
  // 能换成的成品：按没换之前的那份表单记住（换了以后新表单的列表不含它自己，选择框不能跟着变）
  const [switchList, setSwitchList] = useState<string[]>([]);
  const [form, setForm] = useState<Omit<AssessmentForm, "lines"> | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [values, setValues] = useState<FormValues>({});
  const [date, setDate] = useState(todayIso());
  const [list, setList] = useState<AssessmentListItem[]>([]);
  const [version, setVersion] = useState<number | undefined>(undefined);
  const [result, setResult] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const pending = useRef(0);
  const [reports, setReports] = useState<NonNullable<AssessmentFormResponse["reports"]>>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [existing, setExisting] = useState("");
  const [rawJson, setRawJson] = useState("");

  useEffect(() => { if (initialKind) setKind(initialKind); }, [initialKind]);

  const load = async () => {
    const request = ++pending.current;
    setSelected([]); setExisting(""); setReports([]);
    setFormError(null);
    setForm(null);
    try {
      const q = `kind=${encodeURIComponent(kind)}${product ? `&product=${encodeURIComponent(product)}` : ""}`;
      const [f, l, d] = await Promise.all([
        apiRequest<AssessmentFormResponse>(`/api/profiles/${profile.id}/assessments/form?${q}`).catch((e) => { setFormError(formatApiError(e)); return null; }),
        apiRequest<{ assessments: AssessmentListItem[] }>(`/api/profiles/${profile.id}/assessments`),
        apiRequest<{ version: number }>(`/api/profiles/${profile.id}`),
      ]);
      if (pending.current !== request) return;
      setReports(f?.reports ?? []);
      if (f) {
        setForm(f.form);
        if (!product) setSwitchList(f.form.switchProducts);
      }
      setList(l.assessments ?? []);
      setVersion(f?.version ?? d.version);
    } catch (e) {
      setError(formatApiError(e));
    }
  };

  // 换档案、换评估种类才清空已填的；触发评估里换了成品，已选的原因、日期这些照留
  useEffect(() => {
    setValues({});
    setResult(null);
  }, [profile.id, kind]);
  // 换了档案：上一份档案选的新成品不带过来
  useEffect(() => {
    setProduct("");
    setSwitchList([]);
  }, [profile.id]);
  useEffect(() => {
    void load();
  }, [profile.id, kind, product]);

  const missing = form ? missingFields({ ...form, lines: [] }, values) : [];
  const switching = kind === "触发" && Array.isArray(values.reasons) && (values.reasons as string[]).some((r) => r === "跨段" || r === "换场地");

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      if (kind === "触发" && existing) {
        await apiRequest("/api/profiles/" + profile.id + "/assessments/link", {
          method: "POST", body: { expectedVersion: version, assessmentId: existing, dayEventIds: selected },
        });
        setResult(["已关联原评估。请核对其他恢复要求。"]);
        onChanged(); await load(); return;
      }
      const record = advanced ? JSON.parse(rawJson) : buildAssessmentRecord({ ...form!, lines: [] }, values, date, { switched: !!product });
      const res = await apiRequest<{ assessment: { conclusion: Record<string, any> } }>(`/api/profiles/${profile.id}/assessments`, {
        method: "POST",
        body: { expectedVersion: version, record: { ...record, dayEventIds: kind === "触发" && selected.length ? selected : undefined } },
      });
      setResult(conclusionLines(res.assessment?.conclusion));
      setValues({});
      onChanged();
      await load();
    } catch (e) {
      setError(e instanceof SyntaxError ? "高级填写里的内容不是合法的记录" : formatApiError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div class="stack" style={{ gap: "18px" }}>
      <div class="page-head">
        <div>
          <div class="crumb">评估与复盘 · {profile.code} · {product || form?.product || profile.product}</div>
          <h1>{kind}评估</h1>
        </div>
        <div class="pills" role="tablist" aria-label="评估种类" style={{ background: "var(--surface-2)", padding: "4px", borderRadius: "14px" }}>
          {KINDS.map((k) => (
            <button key={k} type="button" role="tab" aria-selected={k === kind} class="pill" aria-pressed={k === kind}
              style={{ minHeight: "40px", border: 0 }} onClick={() => { setKind(k); setProduct(""); }}>{k}</button>
          ))}
        </div>
      </div>

      {error && <div class="banner danger" role="alert" style={{ whiteSpace: "pre-wrap" }}>{error}</div>}
      {formError && <div class="notice plain">{formError}</div>}

      {form && kind === "培训" && form.mastery && (
        <MasteryPanel m={form.mastery} segment={form.segment} age={form.age} values={values}
          onChange={(k, v) => setValues((cur) => ({ ...cur, [k]: v }))} date={date} onDate={setDate}
          busy={busy} onSubmit={() => void submit()} result={result} onGoReview={onGoReview} />
      )}
      {form && !(kind === "培训" && form.mastery) && (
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
            <section class="section" hidden={!!existing}>
              <h2>评估日期</h2>
              <label class="field2" for="as-date" style={{ maxWidth: "240px" }}>
                哪天做的
                <input id="as-date" type="date" value={date} onInput={(e) => setDate((e.target as HTMLInputElement).value)} />
              </label>
              {switching && switchList.length > 0 && (
                <label class="field2" for="as-prod" style={{ maxWidth: "360px" }}>
                  换成哪份成品<span class="hint">跨段、换场地：选了以后列出新成品要问、要测的项</span>
                  <select id="as-prod" value={product} onChange={(e) => setProduct((e.target as HTMLSelectElement).value)}>
                    <option value="">请选择</option>
                    {switchList.map((p) => <option key={p} value={p}>{p}</option>)}
                  </select>
                </label>
              )}
            </section>
            {!advanced && (
              <FormRenderer sections={form.sections} values={values} onChange={(k, v) => setValues((cur) => ({ ...cur, [k]: v }))} />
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
              <div class="num" style={{ fontSize: "40px", fontWeight: 700, lineHeight: 1 }}>{advanced ? "—" : missing.length}</div>
              <div class="muted">项（只算现在要问的）</div>
              {!advanced && missing.length > 0 && (
                <ul style={{ margin: 0, paddingLeft: "18px", fontSize: "13px", color: "var(--ink-2)" }}>
                  {missing.slice(0, 6).map((f) => <li key={f.key}>{f.label}</li>)}
                </ul>
              )}
              <button class="btn primary big" disabled={busy || (existing ? !selected.length : !date || (!advanced && missing.length > 0))} onClick={() => void submit()}>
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
    </div>
  );
}
