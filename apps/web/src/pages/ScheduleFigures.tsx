// 仅在周课表已有的本次预览里读图。服务端核原件，网页核仍在看的周、版本、课次和实际部分。
import { useState } from "preact/hooks";
import type { CalendarEntry } from "../types.ts";
import { GuideFigure } from "./RecoveryFigure.tsx";
import { StretchRiseNote } from "./StretchPreview.tsx";
import { hasGuideFigure } from "./recovery-figure.ts";
import { activityBlock } from "./week-planning-view.ts";
import type { Schedule } from "./week-planning.ts";

type Preview = Schedule["dayPreview"][string];
type Figures = NonNullable<Preview["figures"]>;
type Sequence = NonNullable<Figures["warmup"]>;
type Part = Pick<Preview, "moves" | "follow">;
type Example = NonNullable<Figures["examples"]>[number];
const home = "18-39岁-居家版", bodyweight = "18-39岁-纯徒手版";

export function lessonFigures(data: Schedule, entry: CalendarEntry, blocked: boolean, preview?: Preview | null) {
  const { currentSegment: seg, calendar: cal } = data;
  const figures = preview?.figures;
  if (!figures || entry.kind !== "formal" || !entry.day || !data.days.includes(entry.day) ||
      !seg || ![home, bodyweight].includes(seg.product) || seg.phase !== "起始" ||
      !["标准", "减量"].includes(seg.type) || !Number.isInteger(seg.week) || seg.week < 1 || seg.week > 4 ||
      !cal.pilot || cal.policy?.product !== seg.product || cal.policy.reduced !== (seg.type === "减量") ||
      figures.product !== seg.product || !data.templateHash || figures.templateHash !== data.templateHash ||
      figures.segment !== seg.n || figures.week !== seg.week || figures.type !== seg.type ||
      figures.day !== entry.day || figures.half !== !!entry.half || activityBlock(data, entry.date, blocked)) return;
  return figures;
}

// 和同次返回的说明逐行对上。没有对应表或另有手动步骤时，保留原来的完整文字。
export function matchedGuide(figures: Figures | undefined, scope: "warmup" | "cooldown", lines?: string[]) {
  const guide = figures?.[scope];
  if (!guide || figures?.product !== home || !Array.isArray(lines) || !Array.isArray(guide.steps) ||
      !guide.steps.length || !Array.isArray(guide.notes) || !guide.source ||
      guide.steps.some(step => !step?.name || typeof step.text !== "string" || !step.text.trim())) return;
  const names = guide.steps.map(s => scope === "warmup" && s.name === "猫牛式" && s.text.includes("换站姿版")
    ? s.name + " · " + s.text : s.name);
  const expected = [guide.source, ...names, ...guide.notes];
  if (lines.length === expected.length && expected.every((s, i) => !!s && s === lines[i])) return guide;
}

export function exampleFor(figures: Figures | undefined, section: Part, part: number) {
  if (!figures || !Array.isArray(figures.examples)) return;
  const examples = figures.examples.filter(e => e?.part === part);
  if (examples.length !== 1) return;
  const e = examples[0];
  if (!Number.isInteger(e.index) || e.index < 0 || !e.text) return;
  if (figures.product === home && e.exercise === "dead-bug" && e.text === "死虫式" &&
      section.moves[e.index] === e.text) return e.exercise;
  if (section.follow?.[e.index] !== e.text) return;
  if (figures.product === home && e.exercise === "ytw" && e.text.startsWith("俯卧 YTW · ")) return e.exercise;
  if (figures.product === bodyweight && e.exercise === "shoulder-tap" && e.text.includes("平板肩点·标准，")) return e.exercise;
}

const labels: Record<Example["exercise"], string> = { "dead-bug": "死虫式", ytw: "俯卧 YTW", "shoulder-tap": "平板肩点 · 标准位" };

export function PracticeExample({ figures, section, part }: { figures?: Figures; section: Part; part: number }) {
  const exercise = exampleFor(figures, section, part);
  if (!exercise || !hasGuideFigure("preview", exercise)) return null;
  return <details class="stretch-details">
    <summary>练前看示意 · {labels[exercise]}</summary>
    <div>{exercise === "shoulder-tap" ? "仅示标准位。手机换成跪姿或双脚并拢时，请按手机上的实际做法。" :
      exercise === "dead-bug" ? "右腿先伸。交替顺序和次数跟手机上的实际课程走。" : "按本次手动环节的说明做，示意不计次数。"}</div>
    <GuideFigure scope="preview" name={exercise}/>
  </details>;
}

// 只替换已核原文中的起始体位，保留本次热身次数、屈伸顺序和呼吸。另加次数仍单列原备注。
export function standingWarmupText(step: Sequence["steps"][number]) {
  if (step.name !== "猫牛式" || !step.breathing) return;
  const match = /^(6 次。)四足跪姿（手在肩膀正下方、膝盖在髋部正下方），(先塌腰抬头、再弓背低头。唤醒脊柱。)膝盖下面垫一块折起来的垫子。跪着膝盖还是疼，就换站姿版，(双手扶长凳或桌沿、站着弯腰做。)$/.exec(step.text);
  if (match) return match[1] + match[3] + match[2];
}

function WarmupCat({ step, notes }: { step: Sequence["steps"][number]; notes: string[] }) {
  const [standing, switchPose] = useState(false);
  const text = standingWarmupText(step);
  const extra = notes.flatMap(line => line.split("；")).find(t => t === "猫牛式加 5 次");
  return <>
    <div aria-live="polite">
      {standing && text ? <><strong>站姿猫牛式</strong><div>{text}</div></> : <div>{step.text}</div>}
      {extra && <div>本次热身备注 · {extra}</div>}
      {step.breathing && <div class="muted">{step.breathing}</div>}
    </div>
    {text && <button type="button" class="btn small" aria-pressed={standing}
      onClick={() => switchPose(!standing)}>{standing ? "返回原动作示意" : "查看站姿猫牛式"}</button>}
    {standing && text ? <GuideFigure key="standing" scope="standing" name="站姿猫牛式"/> :
      <GuideFigure key="floor" scope="warmup" name="猫牛式"/>}
  </>;
}

export function LessonGuide({ sequence, scope }: { sequence: Sequence; scope: "warmup" | "cooldown" }) {
  const warmup = scope === "warmup";
  // 备注仍属原来的热身说明，不编进通用步骤，尤其不能把俯卧 YTW 的正式组数带进热身。
  const extras = warmup ? [
    { label: "侧向摆腿", scope, name: "侧向摆腿" },
    { label: "空手肩外旋", scope, name: "空手肩外旋" },
    { label: "徒手 YTW", scope: "preview", name: "ytw" },
  ].filter(x => sequence.notes.some(note => note.includes(x.label)) && hasGuideFigure(x.scope, x.name)) : [];
  if (!extras.length && !sequence.steps.some(s => hasGuideFigure(scope, s.name))) return null;
  return <details class="stretch-details">
    <summary>{warmup ? "查看本次热身动作和示意图" : "查看本次整理动作和示意图"}</summary>
    <div class="stretch-chapters">
      <div>只看示意，不计次数和用时。{warmup ? "按本次热身原文安排。" : "只做随课整理，不另记一次训练。"}</div>
      {!warmup && <StretchRiseNote/>}
      {sequence.steps.map(step => <details key={step.name} class="stretch-chapter">
        <summary>{step.name}{step.seconds && " · " + (step.perSide ? "每侧 " : "") + step.seconds + " 秒"}</summary>
        {warmup && step.name === "猫牛式" ? <WarmupCat step={step} notes={sequence.notes}/> : <>
          <div>{step.text}</div>
          {step.sideLabel && <div>{step.sideLabel}</div>}
          {step.breathing && <div class="muted">{step.breathing}</div>}
          <GuideFigure scope={scope} name={step.name}/>
        </>}
      </details>)}
      {extras.map(extra => <details key={extra.name} class="stretch-chapter">
        <summary>热身备注 · {extra.label}</summary>
        <div>{sequence.notes.find(note => note.includes(extra.label))}</div>
        <GuideFigure scope={extra.scope} name={extra.name}/>
      </details>)}
    </div>
  </details>;
}
