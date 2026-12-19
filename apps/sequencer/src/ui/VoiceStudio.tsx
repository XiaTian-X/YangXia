import { useState } from "preact/hooks";
import { previewCues, renderPreview, type Scene } from "../audio/preview.ts";
import { Check, Chevron, Leaf, Pause, Play, Wind } from "./icons.tsx";
import { TrialRecorder, type TrialProps } from "./TrialRecorder.tsx";
import { useAudition } from "./useAudition.ts";
import "./studio.css";

const options = {
  rest: [
    ["开头领一轮", "一吸一呼后，只留提示音。", true],
    ["全程领呼吸", "每次换气都有人声提示。", false],
  ],
  rep: [
    ["每次都报数", "每次动作开始时都报数。", false],
    ["只报关键次数", "试听整组 15 次中的前 8 次。开头两次和第 8 次报数，节拍照旧。", true],
  ],
} as const;

export function VoiceStudio({ parts, onChange }: TrialProps) {
  const [trial, setTrial] = useState(false);
  const [scene, setScene] = useState<Scene>("rest");
  const [choices, setChoices] = useState({ rest: true, rep: false });
  const player = useAudition();
  const sparse = choices[scene];
  const cues = previewCues(scene, sparse);
  const count = cues.filter(cue => cue.voice).length;
  const switchView = (value: boolean) => {
    player.reset();
    setTrial(value);
    window.scrollTo({ top: 0 });
  };
  if (trial) return <TrialRecorder parts={parts} onChange={onChange} onBack={() => switchView(false)} />;

  return (
    <div class="studio">
      <div class="seg" role="group" aria-label="试听场景">
        {(["rest", "rep"] as const).map(s => (
          <button key={s} aria-pressed={scene === s} onClick={() => {
            if (s !== scene) { player.reset(); setScene(s); }
          }}>{s === "rest" ? "组间休息" : "动作报数"}</button>
        ))}
      </div>
      <div class="studio-cover">
        <span>{scene === "rest" ? "90 秒休息" : "徒手深蹲"} · 前 {cues.length} 秒</span>
        <div aria-live="polite"><b class="num">{count}</b> 句口令</div>
        <div class="studio-control">
          <button type="button" aria-label={player.playing ? "暂停口令" : player.position ? "继续试听" : "试听口令"}
            onClick={() => void player.toggle("sample", () => renderPreview(scene, sparse))}>
            {player.playing ? <Pause size={24} /> : <Play size={24} />}
          </button>
          <div class="studio-position">
            <div class="studio-bars" aria-hidden="true">
              {cues.map(cue => <span key={cue.time} class={player.position > cue.time ? "heard" : ""}>
                {(cue.voice ? [45, 82, 58, 94, 36] : [18, 22, 13, 11, 10]).map((height, i) =>
                  <i key={i} style={{ height: height + "%" }} />)}
              </span>)}
            </div>
            <div class="studio-line num"><span>0:{String(Math.floor(player.position)).padStart(2, "0")}</span><span>0:{cues.length}</span></div>
          </div>
        </div>
      </div>
      {player.error && <p role="alert" class="issue warning">{player.error}</p>}
      <div class="studio-options" role="group" aria-label="选择播报方式">
        {options[scene].map(([name, desc, value]) =>
          <button key={name} aria-pressed={value === sparse} onClick={() => {
            if (sparse !== value) { player.reset(); setChoices({ ...choices, [scene]: value }); }
          }}>
            {value ? <Leaf size={23} /> : <Wind size={23} />}
            <span><b>{name}</b><small>{desc}</small></span>
            <span class="studio-choice">{value === sparse && <Check size={16} />}</span>
          </button>
        )}
      </div>
      <p class="note">用同一种内置声音对比节奏，不会改变跟练设置。</p>
      <button class="btn primary" onClick={() => switchView(true)}>
        {parts.some(p => p.saved || p.take || p.pending || p.failure) ? "继续录讲解" : "自己录讲解"} <Chevron size={18} />
      </button>
    </div>
  );
}
