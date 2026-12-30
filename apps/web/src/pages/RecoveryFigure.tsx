import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { closingName, figureSide, recoveryDrawing, type RecoveryDrawing, type RecoveryFigureProps } from "./recovery-figure.ts";
import "./RecoveryFigure.css";

const color = (value?: number) => value == null ? "none" : "#" + value.toString(16).padStart(6, "0");

// 两个视角共用同一帧。单幅查看只裁去另一幅，不变换左右或改动动作。
function Drawing({ art, view, frame }: { art: RecoveryDrawing; view: number; frame: number }) {
  const label = view ? art.views[view - 1] : art.views.join("、");
  return <svg viewBox={["0 30 420 186", "6 30 203 186", "211 30 203 186"][view]}
    aria-label={art.name + " · " + label} role="img">
    {art.shapes.map(({ coords, kind, fill, stroke, width, dash }, i) => {
      const values = coords.map(id => art.tracks[id][frame] ?? art.tracks[id][0]);
      const [x, y, a, b] = values;
      const style = { key: i, fill: color(fill), stroke: color(stroke), strokeWidth: width };
      switch (kind) {
        case "line": return <line {...style} x1={x} y1={y} x2={a} y2={b} strokeDasharray={dash ? "4 4" : undefined} />;
        case "rect": return <rect {...style} x={x} y={y} width={a} height={b} />;
        case "ellipse": return <ellipse {...style} cx={x} cy={y} rx={a} ry={b} />;
        case "circle": return <circle {...style} cx={x} cy={y} r={a} />;
        case "polyline": return <polyline {...style} points={values.join(" ")} strokeLinecap="round" strokeLinejoin="round" />;
      }
    })}
  </svg>;
}

function Illustration({ art, side }: { art: RecoveryDrawing; side: number }) {
  const [view, setView] = useState(0);
  const [frame, setFrame] = useState(0);
  const [playing, setPlaying] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  const last = art.frames - 1;

  // 只播放一遍。失焦、收起说明或离开视口时不在后台继续，更不补播。
  useLayoutEffect(() => {
    if (!playing || !panel.current) return;
    const stop = () => setPlaying(false);
    const panelNode = panel.current;
    const close = () => { if (panelNode.closest("details:not([open])")) stop(); };
    const observer = typeof IntersectionObserver === "undefined" ? null :
      new IntersectionObserver(entries => { if (!entries[0].isIntersecting) stop(); });
    observer?.observe(panelNode);
    window.addEventListener("blur", stop);
    window.addEventListener("pagehide", stop);
    document.addEventListener("visibilitychange", stop);
    document.addEventListener("toggle", close, true);
    const timer = window.setInterval(() => setFrame(f => Math.min(last, f + 1)), art.ms / last);
    return () => {
      window.clearInterval(timer);
      observer?.disconnect();
      window.removeEventListener("blur", stop);
      window.removeEventListener("pagehide", stop);
      document.removeEventListener("visibilitychange", stop);
      document.removeEventListener("toggle", close, true);
    };
  }, [art, last, playing]);
  useLayoutEffect(() => { if (frame === last) setPlaying(false); }, [frame, last]);

  function seek(next: number) {
    setPlaying(false);
    setFrame(next);
  }
  return <div ref={panel}>
    <div class="recovery-figure-caption">{figureSide(art.sided, side)}</div>
    <Drawing art={art} view={view} frame={frame} />
    {view === 0 && <div class="recovery-figure-labels">{art.views.map(v => <span key={v}>{v}</span>)}</div>}
    <div class="recovery-figure-actions" role="group" aria-label="查看角度">
      {["双图", ...art.views].map((v, i) => <button key={v} type="button" aria-pressed={view === i}
        onClick={() => { setPlaying(false); setView(i); }}>{v.split("（")[0]}</button>)}
    </div>
    <div class="recovery-figure-actions">
      <button type="button" onClick={() => { if (frame === last) setFrame(0); setPlaying(!playing); }}>
        {playing ? "暂停图示" : "播放图示"}
      </button>
      <input type="range" aria-label="拖动查看动作图示" min={0} max={last} step={1} value={frame}
        onInput={e => seek(e.currentTarget.valueAsNumber)} />
      <button type="button" onClick={() => seek(0)}>回首帧</button>
    </div>
    <div>{side === 2 && art.second ? art.second : art.hint}</div>
    <small>两幅图是同一动作的不同视角。首帧可能已在保持。图示不计时，手空且稳住后再操作。</small>
  </div>;
}

function Panel({ name, side = 0 }: RecoveryFigureProps) {
  const [child, setChild] = useState(false);
  const art = recoveryDrawing({ name, side }, child);
  if (!art) return null;
  return <figure class="recovery-figure" aria-label={art.name + "动作示意"}>
    {name === closingName && <>
      <div class="recovery-figure-actions" role="group" aria-label="只切换收尾示意图">
        {["猫牛式", "婴儿式"].map((label, i) => <button type="button" key={label}
          aria-pressed={art.name === label} onClick={() => setChild(i === 1)}>{label}</button>)}
      </div>
      <small>只切换示意图。两项共用原收尾时间，自行换项。</small>
    </>}
    <Illustration key={art.name} art={art} side={side} />
  </figure>;
}

/** 只供已核原 stretches.rest 的恢复选修使用。无开练、计时和完成回调。 */
export function RecoveryFigure(props: RecoveryFigureProps) {
  if (props.enabled === false) return null;
  if (props.alternative) return <small>替代姿势暂无对应图，请看本项原文。</small>;
  return <Panel key={props.name + "/" + (props.side ?? 0)} {...props} />;
}
