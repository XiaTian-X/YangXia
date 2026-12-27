import type { Course } from "@yangxia/course-core";
import { useRef, useState } from "preact/hooks";
import { SafetyNotice } from "./SafetyNotice.tsx";

export function ManualInstructions({ course }: { course: Course }) {
  const m = course.coaching?.manualAlternate;
  if (!m) return null;
  const next = course.blocks.flatMap(b => b.items)[m.at];
  return <>
    <strong>{m.name} · 第 {m.level} 级</strong>
    <p>{next ? `在第 ${m.at + 1} 项「${next.name}」前先暂停，打开“肩点卡”。` : "排在本部分最后。自动跟练结束后可以查看肩点卡。"}此项自行换手，播放时长不含这一项。</p>
    <p>{m.sets} 组，每侧 {m.reps} 次，组间休息 {m.rest} 秒。先用哪只手都可以，每次放回再换手。</p>
    <p>{m.cues.how}</p><p>{m.cues.breath}</p>
    <p>{m.cues.points}</p><p>注意避免{m.cues.errors}</p><p>{m.cues.force}</p>
  </>;
}

export function ManualCounter({ course, paused, finished = false }: { course: Course; paused: boolean; finished?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [done, setDone] = useState(0);
  const m = course.coaching?.manualAlternate;
  if ((!paused && !finished) || !m) return null;
  return <>
    <button class="manual-open" onClick={() => ref.current?.showModal()}>肩点卡</button>
    <dialog ref={ref} class="manual-card" aria-label="手动换侧" onKeyDown={e => e.stopPropagation()}>
      <SafetyNotice age={course.age} />
      <ManualInstructions course={course} />
      <p>支撑时不用碰设备。有不适就停。两侧都做完一组，回到安全姿势再点。这里只帮你记组数，不自动打卡或作为进阶依据。</p>
      <p role="status">本次已做 {done} / {m.sets} 组</p>
      <div class="row">
        <button class="btn primary" disabled={done >= m.sets} onClick={() => setDone(n => Math.min(n + 1, m.sets))}>这组做完了</button>
        {done > 0 && <button class="btn" onClick={() => setDone(n => Math.max(0, n - 1))}>撤销上一组</button>}
        <button class="btn" onClick={() => ref.current?.close()}>{finished ? "关闭" : "关闭，保持暂停"}</button>
      </div>
    </dialog>
  </>;
}
