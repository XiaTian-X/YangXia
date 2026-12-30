import type { Course } from "@yangxia/course-core";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { previewDrawings } from "virtual:yangxia-figures";
import type { PreviewDrawing, PreviewName } from "../figure/guide.ts";

const titles = { "dead-bug": "死虫式", "shoulder-tap": "平板肩点·标准", ytw: "俯卧 YTW" };
const positions = { Y: 14, T: 44, W: 74 };
// 图包保留了原图的 #fff 简写。SVG 属性按原名写，浏览器才能使用原线宽。
const color = (v?: number) => v == null ? "none" : v === 0xfff ? "#ffffff" : "#" + v.toString(16).padStart(6, "0");

// 仅取双视角示范区。切角度只裁剪画面，两个视角共用同一帧，不翻转。
function Drawing({ art, view, frame }: { art: PreviewDrawing; view: number; frame: number }) {
  const label = view ? art.views[view - 1] : art.views.join("、");
  return <svg viewBox={["0 32 840 234", "0 32 420 234", "420 32 420 234"][view]} data-frame={frame}
    aria-label={titles[art.name] + " · " + label} role="img">
    {art.shapes.map(({ coords, kind, fill, stroke, width, dash }, i) => {
      const values = coords.map(id => art.tracks[id][frame] ?? art.tracks[id][0]);
      const [x, y, a, b] = values;
      const style = { fill: color(fill), stroke: color(stroke), "stroke-width": width };
      switch (kind) {
        case "line": return <line key={i} {...style} x1={x} y1={y} x2={a} y2={b} stroke-linecap="round" stroke-dasharray={dash ? "4 4" : undefined} />;
        case "ellipse": return <ellipse key={i} {...style} cx={x} cy={y} rx={a} ry={b} />;
        case "circle": return <circle key={i} {...style} cx={x} cy={y} r={a} />;
        case "polyline": return <polyline key={i} {...style} points={values.join(" ")} stroke-linecap="round" stroke-linejoin="round" />;
      }
    })}
  </svg>;
}

function PreviewDialog({ art, onClose }: { art: PreviewDrawing; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [view, setView] = useState(0);
  const [frame, setFrame] = useState(0);
  const [playing, setPlaying] = useState(false);
  const last = art.frames - 1;
  const stop = () => setPlaying(false);
  const seek = (n: number) => { stop(); setFrame(n); };

  useLayoutEffect(() => { dialog.current?.showModal(); }, []);
  useLayoutEffect(() => {
    if (!playing || !dialog.current) return;
    const timer = window.setInterval(() => setFrame(f => Math.min(f + 1, last)), art.ms / last);
    const observer = typeof IntersectionObserver === "undefined" ? null :
      new IntersectionObserver(entries => { if (!entries[0].isIntersecting) stop(); });
    observer?.observe(dialog.current.querySelector("svg")!);
    window.addEventListener("blur", stop);
    window.addEventListener("pagehide", stop);
    document.addEventListener("visibilitychange", stop);
    return () => {
      window.clearInterval(timer);
      observer?.disconnect();
      window.removeEventListener("blur", stop);
      window.removeEventListener("pagehide", stop);
      document.removeEventListener("visibilitychange", stop);
    };
  }, [playing, art, last]);
  useLayoutEffect(() => { if (frame === last) stop(); }, [frame, last]);

  return <dialog ref={dialog} class="manual-card guide-preview" aria-label={titles[art.name] + "示意"}
    onKeyDown={e => e.stopPropagation()} onClose={onClose}>
    <div class="row">
      <h2 class="h2">{titles[art.name]}示意</h2>
      <button class="btn" onClick={() => dialog.current?.close()}>关闭</button>
    </div>
    <p>{art.hint}</p>
    <Drawing art={art} view={view} frame={frame} />
    {view === 0 && <div class="guide-labels">{art.views.map(v => <span key={v}>{v}</span>)}</div>}
    <div class="seg" role="group" aria-label="查看角度">
      {["双图", ...art.views].map((v, i) => <button key={i} aria-pressed={view === i}
        onClick={() => { stop(); setView(i); }}>{v.split("（")[0]}</button>)}
    </div>
    {art.name === "ytw" && <div class="seg" role="group" aria-label="分开看三个姿势">
      {Object.entries(positions).map(([letter, n]) => <button key={letter} aria-pressed={!playing && frame === n}
        onClick={() => seek(n)}>{letter}</button>)}
    </div>}
    <div class="row">
      <button class="btn primary" onClick={() => { if (frame === last) setFrame(0); setPlaying(!playing); }}>
        {playing ? "暂停图示" : "播放图示"}
      </button>
      <input aria-label="拖动查看动作图示" type="range" min={0} max={last} step={1} value={frame}
        onPointerDown={stop} onInput={e => seek(e.currentTarget.valueAsNumber)} />
      <button class="btn" onClick={() => seek(0)}>回首帧</button>
    </div>
    <p class="note">两幅图是同一动作的不同视角。按本课原文练习，示意不计时、不计次。请在身体稳妥、双手空闲时操作。</p>
  </dialog>;
}

/** 只能从练前页点开。关闭、切课或撤掉资格即卸载，没有开练、计组和播放回调。 */
export function GuidePreview({ name, accepted, course }: { name: PreviewName; accepted?: PreviewName; course: Course }) {
  const [opened, setOpened] = useState(false);
  useLayoutEffect(() => { setOpened(false); }, [course, accepted]);
  const matches = previewDrawings.filter(a => a.name === name);
  if (name !== accepted || matches.length !== 1) {
    return <p class="note">本项没有匹配的示意图，请按原文核对。</p>;
  }
  return <>
    <button class="btn" data-guide={name} onClick={() => setOpened(true)}>查看{titles[name]}示意</button>
    {opened && <PreviewDialog art={matches[0]} onClose={() => setOpened(false)} />}
  </>;
}
