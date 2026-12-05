import { useEffect, useState } from "preact/hooks";
import { apiRequest, formatApiError } from "../lib/api.ts";
import type { AssessmentListItem } from "../types.ts";
import { DayPanel } from "./DayPanel.tsx";

type History = {
  reviews: {id: string; startDate: string; reviewMd: string}[];
  sessions: {id: string; startedAt: string; hasSymptoms: boolean; staleCourse: boolean}[];
};

export function HistoryPanel({ id }: { id: string }) {
  const [data, setData] = useState<(History & { assessments: AssessmentListItem[] }) | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let current = true;
    void Promise.all([
      apiRequest<History>("/api/profiles/" + id + "/reviews"),
      apiRequest<{assessments: AssessmentListItem[]}>("/api/profiles/" + id + "/assessments"),
    ]).then(([history, assessments]) => {
      if (current) setData({ ...history, ...assessments });
    }).catch(err => { if (current) setError(formatApiError(err)); });
    return () => { current = false; };
  }, [id]);
  return <>
    <DayPanel id={id} readOnly />
    {error && <p role="alert">{error}</p>}
    {data && <details>
      <summary>查看原复盘、评估和最近练习</summary>
      <h3>周复盘（{data.reviews.length}）</h3>
      {data.reviews.map(r => <details key={r.id}><summary>{r.startDate}</summary><p style={{whiteSpace:"pre-wrap"}}>{r.reviewMd}</p></details>)}
      <h3>评估（{data.assessments.length}）</h3>
      {data.assessments.map(a => <p key={a.id}>{a.date} · {a.kind} · {a.conclusionText.join(" ")}</p>)}
      <h3>最近练习（最多 60 条）</h3>
      {data.sessions.map(s => <p key={s.id}>{s.startedAt}{s.hasSymptoms && " · 有不适"}{s.staleCourse && " · 旧课"}</p>)}
    </details>}
  </>;
}
