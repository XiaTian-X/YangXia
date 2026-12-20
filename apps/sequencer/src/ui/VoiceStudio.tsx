import { useMemo, useState } from "preact/hooks";
import { previewCues, previewDuration, renderPreview, type RestPreview, type Scene } from "../audio/preview.ts";
import { Check, Chevron, Leaf, Pause, Play, Wind } from "./icons.tsx";
import { TrialRecorder, type TrialProps } from "./TrialRecorder.tsx";
import { useAudition } from "./useAudition.ts";
import "./studio.css";

const options = {
  rest: [
    ["开头领一轮", "一吸一呼后，换气只响提示音。", true],
    ["全程领呼吸", "每次换气都有人声提示。", false],
  ],
  rep: [
    ["每次都报数", "每次动作开始时都报数。", false],
    ["只报关键次数", "试听整组 15 次中的前 8 次。开头两次和第 8 次报数，节拍照旧。", true],
  ],
} as const;

function clock(seconds: number, precise = false) {
  const value = precise ? Math.round(seconds * 100) / 100 : Math.floor(seconds);
  return Math.floor(value / 60) + ":" + (value % 60).toFixed(precise ? 2 : 0).padStart(precise ? 5 : 2, "0");
}

export function VoiceStudio({ parts, onChange }: TrialProps) {
  const [trial, setTrial] = useState(false);
  const [scene, setScene] = useState<Scene>("rest");
  const [rest, setRest] = useState<RestPreview>(18);
  const [choices, setChoices] = useState({ rest: true, rep: false });
  const player = useAudition();
  const sparse = choices[scene];
  const full = scene === "rest" && rest !== 18;
  const cues = useMemo(() => previewCues(scene, sparse, rest), [scene, sparse, rest]);
  const duration = previewDuration(scene, rest);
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
      {scene === "rest" && <div class="seg studio-length" role="group" aria-label="休息试听时长">
        {([18, 60, 90] as const).map(length => (
          <button type="button" key={length} aria-pressed={rest === length} onClick={() => {
            if (rest !== length) { player.reset(); setRest(length); }
          }}>{length === 18 ? "前 18 秒" : `完整 ${length} 秒`}</button>
        ))}
      </div>}
      <div class="studio-cover">
        <span>{full ? `${rest} 秒休息 · 含换项转场` : scene === "rest" ? "90 秒休息 · 前 18 秒" : "徒手深蹲 · 前 24 秒"}</span>
        <div aria-live="polite"><b class="num">{count}</b> 句口令</div>
        <div class="studio-control">
          <button type="button" aria-label={player.playing ? "暂停口令" : player.position ? "继续试听" : "试听口令"}
            onClick={() => void player.toggle("sample", () => renderPreview(scene, sparse, rest))}>
            {player.playing ? <Pause size={24} /> : <Play size={24} />}
          </button>
          <div class="studio-position">
            <div class={full ? "studio-bars long" : "studio-bars"} aria-hidden="true">
              {cues.map(cue => <span key={cue.time} class={player.position > cue.time ? "heard" : ""}>
                {full ? <i style={{ height: cue.voice ? "90%" : "20%" }} /> :
                  (cue.voice ? [45, 82, 58, 94, 36] : [18, 22, 13, 11, 10]).map((height, i) =>
                  <i key={i} style={{ height: height + "%" }} />)}
              </span>)}
            </div>
            <div class="studio-line num"><span>{clock(player.position)}</span><span>{clock(duration, full)}</span></div>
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
      <p class="note">{full && "两版都保留准备、倒数和“开始”。"}用同一种内置声音对比节奏，不会改变跟练设置。</p>
      <button class="btn primary" onClick={() => switchView(true)}>
        {parts.some(p => p.saved || p.take || p.pending || p.failure) ? "继续录讲解" : "自己录讲解"} <Chevron size={18} />
      </button>
    </div>
  );
}
