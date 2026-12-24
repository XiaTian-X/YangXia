import { useEffect, useState } from "preact/hooks";
import { apiRequest, formatApiError } from "../lib/api.ts";
import type { AssessmentListItem } from "../types.ts";
import { DayPanel } from "./DayPanel.tsx";

type History = {
  reviews: { id: string; startDate: string; reviewMd: string }[];
  sessions: { id: string; startedAt: string; displayTitle?: string; hasSymptoms: boolean; staleCourse: boolean }[];
};

export function HistoryPanel({ id, only, onBack }: { id: string; only?: "reviews" | "assessments"; onBack?: () => void }) {
  const [retry, setRetry] = useState(0);
  const [data, setData] = useState<(History & { assessments: AssessmentListItem[] }) | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let current = true;
    setError("");
    void Promise.all([
      only === "assessments" ? { reviews: [], sessions: [] } : apiRequest<History>("/api/profiles/" + id + "/reviews"),
      only === "reviews"
        ? { assessments: [] }
        : apiRequest<{ assessments: AssessmentListItem[] }>("/api/profiles/" + id + "/assessments"),
    ])
      .then(([history, assessments]) => {
        if (current) setData({ ...history, ...assessments });
      })
      .catch((err) => {
        if (current) setError(formatApiError(err));
      });
    return () => {
      current = false;
    };
  }, [id, only, retry]);
  // 补办被既有记录挡住时，只读对应资料，不加载新复盘或评估的填写表单。
  if (only)
    return (
      <section class="card stack">
        <div class="row-between">
          <h2>{only === "reviews" ? "已保存的周复盘" : "做过的评估"}</h2>
          <button type="button" class="btn small" onClick={onBack}>
            返回排课中心
          </button>
        </div>
        <p>这里只供核对原记录。请保留原档，不要重复补办。</p>
        {error ? (
          <div class="notice warn" role="alert">
            {error}
            <button class="btn small" onClick={() => setRetry((n) => n + 1)}>
              重新读取
            </button>
          </div>
        ) : !data ? (
          <p role="status">正在读取原记录…</p>
        ) : !data[only].length ? (
          <p role="alert">没有读到对应的原记录，请核对所选档案。</p>
        ) : only === "reviews" ? (
          data.reviews.map((r, i) => (
            <details key={r.id} open={i === 0}>
              <summary>{r.startDate}</summary>
              <p style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{r.reviewMd}</p>
            </details>
          ))
        ) : (
          data.assessments.map((a) => (
            <p key={a.id}>
              {a.date} · {a.kind} · {a.conclusionText.join(" ")}
            </p>
          ))
        )}
      </section>
    );
  return (
    <>
      <DayPanel id={id} readOnly />
      {error && <p role="alert">{error}</p>}
      {data && (
        <details>
          <summary>查看原复盘、评估和最近练习</summary>
          <h3>周复盘（{data.reviews.length}）</h3>
          {data.reviews.map((r) => (
            <details key={r.id}>
              <summary>{r.startDate}</summary>
              <p style={{ whiteSpace: "pre-wrap" }}>{r.reviewMd}</p>
            </details>
          ))}
          <h3>评估（{data.assessments.length}）</h3>
          {data.assessments.map((a) => (
            <p key={a.id}>
              {a.date} · {a.kind} · {a.conclusionText.join(" ")}
            </p>
          ))}
          <h3>最近练习（最多 60 条）</h3>
          {data.sessions.map((s) => (
            <p key={s.id}>
              {s.startedAt} · {s.displayTitle || "待核对的课程"}
              {s.hasSymptoms && " · 有不适"}
              {s.staleCourse && " · 旧课"}
            </p>
          ))}
        </details>
      )}
    </>
  );
}
