import { useState } from "preact/hooks";
import "./preparation-progress.css";

// 仅用于定位。原十步仍逐项核对，不能从进度条跳过要求。
const stages = [
  { label: "给谁用", last: 2 },
  { label: "选计划", last: 5 },
  { label: "核对条件", last: 8 },
  { label: "评估与开始", last: 10 },
];

export function PreparationProgress({ step }: { step: number }) {
  const [expanded, setExpanded] = useState(false);
  const current = stages.findIndex(({ last }) => step <= last);
  return (
    <section class="preparation-progress" aria-label="建档进度">
      <button class="btn" type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        <strong>第 {current + 1} 段 · {stages[current].label}</strong>
        <span>{expanded ? "收起进度" : "查看进度"}</span>
      </button>
      <ol>
        {stages.map(({ label }, i) => (
          <li key={label} aria-current={i === current ? "step" : undefined} class={i < current ? "completed" : ""}>
            {i < current ? "✓ " : (i + 1) + " "}{label}
          </li>
        ))}
      </ol>
    </section>
  );
}
