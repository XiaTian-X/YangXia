import { useLayoutEffect, useRef, useState } from "preact/hooks";
import {
  closingName, figureSide, figureTitle, guideDrawing, letterFrames, recoveryDrawing,
  type GuideFigureProps, type RecoveryDrawing, type RecoveryFigureProps,
} from "./recovery-figure.ts";
import "./RecoveryFigure.css";

// 旧图包以数值保存原 SVG 的 #fff 简写。保持原件不动，按原白色显示。
const color = (value?: number) => value == null ? "none" : value === 0xfff ? "#ffffff" :
  "#" + value.toString(16).padStart(6, "0");

// 两个视角共用同一帧。单幅查看只裁去另一幅，不变换左右或改动动作。
function Drawing({ art, view, frame }: { art: RecoveryDrawing; view: number; frame: number }) {
  const label = view ? art.views[view - 1] : art.views.join("、");
  const windows = art.large ? ["0 32 840 234", "0 32 420 234", "420 32 420 234"] :
    ["0 30 420 186", "6 30 203 186", "211 30 203 186"];
  return <svg viewBox={windows[view]} data-frame={frame}
    aria-label={figureTitle(art.name) + " · " + label} role="img">
    {art.shapes.map(({ coords, kind, fill, stroke, width, dash, rx }, i) => {
      const values = coords.map(id => art.tracks[id][frame] ?? art.tracks[id][0]);
      const [x, y, a, b] = values;
      const style = { fill: color(fill), stroke: color(stroke), "stroke-width": width };
      switch (kind) {
        case "line": return <line key={i} {...style} x1={x} y1={y} x2={a} y2={b} stroke-linecap="round" stroke-dasharray={dash ? "4 4" : undefined} />;
        case "rect": return <rect key={i} {...style} rx={rx} x={x} y={y} width={a} height={b} />;
        case "ellipse": return <ellipse key={i} {...style} cx={x} cy={y} rx={a} ry={b} />;
        case "circle": return <circle key={i} {...style} cx={x} cy={y} r={a} />;
        case "polygon": return <polygon key={i} {...style} points={values.join(" ")} />;
        case "polyline": return <polyline key={i} {...style} points={values.join(" ")} stroke-linecap="round" stroke-linejoin="round" />;
      }
    })}
  </svg>;
}

// 页面同一时刻只播放一幅。只保留当前的暂停函数，关闭和卸载后不占用下一幅。
let stopActiveGuide: (() => void) | undefined;

function Illustration({ art, side, scope, beforePlay, stopKey }: {
  art: RecoveryDrawing; side: number;
} & Partial<Pick<GuideFigureProps, "scope" | "beforePlay" | "stopKey">>) {
  const [view, setView] = useState(0);
  const [frame, setFrame] = useState(0);
  const [playing, setPlaying] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  const last = art.frames - 1;
  useLayoutEffect(() => { setPlaying(false); }, [stopKey]);
  const caption = scope === "preview" || scope === "warmup" || scope === "standing"
    ? figureTitle(art.name) + " · 按原文查看" : figureSide(art.sided, side);

  // 只播放一遍。失焦、收起说明或离开视口时不在后台继续，更不补播。
  useLayoutEffect(() => {
    if (!playing || !panel.current) return;
    const stop = () => {
      window.clearInterval(timer);
      setPlaying(false);
    };
    if (scope) {
      stopActiveGuide?.();
      stopActiveGuide = stop;
    }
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
      if (stopActiveGuide === stop) stopActiveGuide = undefined;
      window.clearInterval(timer);
      observer?.disconnect();
      window.removeEventListener("blur", stop);
      window.removeEventListener("pagehide", stop);
      document.removeEventListener("visibilitychange", stop);
      document.removeEventListener("toggle", close, true);
    };
  }, [art, last, playing, scope]);
  useLayoutEffect(() => { if (frame === last) setPlaying(false); }, [frame, last]);

  function seek(next: number) {
    setPlaying(false);
    if (beforePlay?.() === false) return false;
    if (scope) stopActiveGuide?.();
    setFrame(next);
    return true;
  }
  return <div ref={panel}>
    <div class="recovery-figure-caption">{caption}</div>
    <Drawing art={art} view={view} frame={frame} />
    {view === 0 && <div class="recovery-figure-labels">{art.views.map(v => <span key={v}>{v}</span>)}</div>}
    <div class="recovery-figure-actions" role="group" aria-label="查看角度">
      {["双图", ...art.views].map((v, i) => <button key={v} type="button" aria-pressed={view === i}
        onClick={() => { if (scope) stopActiveGuide?.(); setPlaying(false); setView(i); }}>{v.split("（")[0]}</button>)}
    </div>
    <div class="recovery-figure-actions">
      <button type="button" onClick={() => {
        if (!playing && beforePlay?.() === false) return;
        if (frame === last) setFrame(0);
        setPlaying(!playing);
      }}>
        {playing ? "暂停图示" : scope ? "看示范" : "播放图示"}
      </button>
      <input type="range" aria-label="拖动查看动作图示" min={0} max={last} step={1} value={frame}
        onInput={e => {
          if (!seek(e.currentTarget.valueAsNumber)) e.currentTarget.valueAsNumber = frame;
        }} />
      <button type="button" onClick={() => seek(0)}>回首帧</button>
    </div>
    {art.name === "ytw" && <div class="recovery-figure-actions" role="group" aria-label="查看字母姿势">
      {["Y", "T", "W"].map((letter, i) => <button type="button" key={letter}
        aria-pressed={frame === letterFrames[i]} onClick={() => seek(letterFrames[i])}>看 {letter}</button>)}
    </div>}
    <div>{side === 2 && art.second ? art.second : art.hint}</div>
    {scope && art.name === "猫牛式" && <small>图示为往复示例。起始姿势和呼吸按原文，不跟首帧起拍。</small>}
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

function GuidePanel({ name, scope, side = 0, still, beforePlay, stopKey, closingPanel }: GuideFigureProps) {
  const [index, setIndex] = useState(0);
  const guide = guideDrawing(scope, name, side, still);
  const art = guide?.panels[closingPanel ?? index];
  if (!guide || !art) return null;
  if (still) {
    if (guide.hold == null) return null;
    return <figure class="recovery-figure" aria-label={art.name + "保持姿势"}>
      <Drawing art={art} frame={guide.hold} view={0} />
      <div class="recovery-figure-labels">{art.views.map(v => <span key={v}>{v}</span>)}</div>
      <small>保持姿势 · 静态示意</small>
    </figure>;
  }
  const closing = name === closingName;
  return <figure class="recovery-figure" aria-label={figureTitle(art.name) + "动作示意"}>
    {closingPanel === undefined && guide.panels.length > 1 && <>
      <div class="recovery-figure-actions" role="group" aria-label={closing ? "只切换收尾示意图" : "查看手腕姿势"}>
        {guide.panels.map((panel, i) => <button key={panel.name} type="button" aria-pressed={index === i}
          onClick={() => {
            if (beforePlay?.() === false) return;
            stopActiveGuide?.();
            setIndex(i);
          }}>{panel.name}</button>)}
      </div>
      <small>{closing ? "只切换示意图。两项共用原收尾时间，自行换项。" :
        "先看指尖朝前。适应后再按原文查看另一种姿势，不增加计时。"}</small>
    </>}
    <Illustration key={art.name} art={art} side={side} scope={scope} beforePlay={beforePlay} stopKey={stopKey} />
  </figure>;
}

/** 宿主校验原课、日期和当前项。图示不持有练习时钟、点读或记录。 */
export function GuideFigure(props: GuideFigureProps) {
  if (props.enabled === false) return null;
  const panel = props.scope === "rest" && props.name === closingName ? props.closingPanel : undefined;
  if (panel !== undefined && panel !== 0 && panel !== 1) return null;
  // 宿主切换收尾正文时卸载上一幅的定时器、帧号与视角。其他图保留原交互。
  const key = JSON.stringify([props.scope, props.name, props.side ?? 0, !!props.still, panel]);
  return <GuidePanel key={key} {...props} closingPanel={panel} />;
}
