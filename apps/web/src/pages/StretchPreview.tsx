import { timelineIssue } from "@yangxia/course-core";
import { useState } from "preact/hooks";
import { GuideFigure } from "./RecoveryFigure.tsx";
import { hasGuideFigure } from "./recovery-figure.ts";
import type { CalendarEntry, ScheduleCalendar } from "../types.ts";
import { protectedActivity, publicationKey, sameEntries, type Schedule } from "./week-planning.ts";
import { activityBlock } from "./week-planning-view.ts";

type Sequence = NonNullable<NonNullable<ScheduleCalendar["stretchGuides"]>["rest"]>;
type Step = Sequence["steps"][number] & { sideLabel?: string };
const lower = ["股四头肌", "腘绳肌", "臀肌 · 仰卧 4 字", "髋屈肌 · 跪姿弓步", "小腿 · 弓步压墙"];
const rest = [...lower, "背阔肌", "二头 · 墙面", "胸椎旋转 · 穿针", "婴儿式", "猫牛式和婴儿式"];
const after = [...lower, "收尾深呼吸"];
const filled = (text?: string) => typeof text === "string" && !!text.trim();

// 临时挪走主课不会立即变更原发布，也不能把已有开练事实改成非训练日。
export function hasOriginalMain(cal: ScheduleCalendar, date: string) {
  return cal.knownFormal?.some(([d]) => d === date) || cal.published.some(row => row.date === date && row.kind === "formal");
}

// 只给已核对的原组合加章节。不能从活动名称、预留时段或另一种日型的同名动作还原剂量。
export function stretchPreview(data: Schedule, date: string, blocked: boolean, kind: "rest" | "A", lines?: string[]) {
  const { calendar: cal, currentSegment: seg } = data;
  const sequence = cal.stretchGuides?.[kind];
  if (!sequence || seg?.product !== "18-39岁-居家版" || seg.phase !== "起始" ||
      !Number.isInteger(seg.week) || seg.week < 1 || seg.week > 4 || !["标准", "减量"].includes(seg.type) ||
      !cal.pilot || cal.policy?.product !== seg.product || cal.policy.reduced !== (seg.type === "减量") ||
      activityBlock(data, date, blocked)) return;
  const { source, steps, notes } = sequence;
  const recovery = kind === "rest";
  const names = recovery ? rest : after;
  if (!filled(source) || !Array.isArray(steps) || steps.length !== names.length ||
      !Array.isArray(notes) || !notes.every(filled) || !notes.some(n => n.includes("跪") && n.includes("换站姿版")) ||
      !notes.some(n => n.includes("不憋气")) || !notes.some(n => n.includes("不疼"))) return;
  if (!names.every((name, i) => {
    const s: Step = steps[i];
    return s?.name === name && filled(s.text) && filled(s.breathing) &&
      s.perSide === (i < 5 || i === 6 || i === 7) &&
      s.seconds === (recovery ? (i === 9 ? 240 : 30) : (i === 5 ? 50 : 20)) &&
      (i !== 2 && i !== 7 || filled(s.sideLabel));
  })) return;
  if (recovery) {
    if (hasOriginalMain(cal, date) || !cal.policy.schedule?.recoveries?.includes("stretch") ||
        cal.trainingOptions.some(o => o.id === "stretch") || !steps[9].text.includes("自行换项") ||
        !cal.recoveryOptions.some(o => o.id === "stretch" && o.seconds === 720) ||
        protectedActivity(cal, { date, kind: "recovery", relaxId: "stretch" })) return;
  } else {
    // 半量、轮换和拆课取实际请求回来的整理，不以默认整量覆盖缺失或另有手动说明的部分。
    const original = [source, ...names, ...notes];
    if (!data.days.includes(kind) || lines?.length !== original.length || !original.every((text, i) => lines[i] === text)) return;
  }
  return sequence;
}

// 课表编辑行本身不带编号。只有当前选择仍与唯一的已发布普通时段一致时，才在原说明内展示图示。
// 改时、改选和别处重新发布后尚未核对的旧编辑不能借同名项目取图。
export function ordinaryStretchId(cal: ScheduleCalendar, row?: CalendarEntry, original?: ScheduleCalendar) {
  if (!cal.managed || !row || row.kind !== "recovery" || row.relaxId !== "stretch" || row.elective !== undefined ||
      !row.start || !row.end || protectedActivity(cal, row) || timelineIssue([row], cal.recoveryOptions, cal.exclusiveGroups) ||
      (original && publicationKey(original, row.date, false) !== publicationKey(cal, row.date, false))) return;
  const published = cal.published.filter(e => e.date === row.date && e.kind === "recovery" && e.relaxId === row.relaxId);
  if (published.length === 1 && filled(published[0].id) && sameEntries(published, [row])) return published[0].id;
}

function chapterTime(steps: Step[]) {
  const seconds = steps.reduce((sum, s) => sum + s.seconds! * (s.perSide ? 2 : 1), 0);
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  if (!remainder) return minutes + " 分钟";
  return (minutes ? minutes + " 分 " : "") + remainder + " 秒";
}

// 仅切换预览内容，不能生成新训练单或把背阔肌原段的 30 秒带进共用收尾。
type PreviewStep = Step & { alternative?: "standing" | "lat" | "ending" };

const support = "双手扶长凳或桌沿、站着弯腰做";

// 姿势从本套对应项取，呼吸只取收尾自己的两句。上一项及背阔肌单项的时长、倒数和分侧不随姿势带入。
export function closingPreview(sequence: Sequence, alternative: boolean) {
  const ending = sequence.steps.at(-1);
  const second = sequence.steps.find(s => s.name === (alternative ? "背阔肌" : "婴儿式"));
  const tail = "婴儿式的姿势照上一项。两项合计 4 分钟，自行换项。";
  if (ending?.name !== "猫牛式和婴儿式" || ending.seconds !== 240 || !ending.text.endsWith(tail) ||
      !second || !filled(second.text) || !ending.breathing) return;
  const cat = ending.text.slice(0, -tail.length);
  const movement = cat.indexOf("先塌腰抬头、再弓背低头");
  const [relax, breath, other] = ending.breathing.split("；");
  if (movement < 0 || !relax || !breath?.startsWith("猫牛式按热身表") || !breath.endsWith("，不憋气。") ||
      other !== undefined) return;
  if (alternative && !sequence.notes.some(t => t.includes("猫牛式和穿针改成" + support) &&
      t.includes("婴儿式跳过，换成背阔肌拉伸"))) return;
  return [
    { label: alternative ? "站姿猫牛式" : "猫牛式", text: alternative ? support + "，" + cat.slice(movement) : cat, breathing: breath },
    { label: alternative ? "背阔肌拉伸" : "婴儿式", text: second.text, breathing: relax + "，不憋气。" },
  ] as const;
}

export function alternativePreview(sequence: Sequence): PreviewStep[] | undefined {
  const { steps, notes } = sequence;
  const source = notes.find(text => text.includes("换站姿版"));
  const lat = steps.find(s => s.name === "背阔肌");
  if (!source || !lat || !filled(lat.text) || !source.includes("婴儿式跳过，换成背阔肌拉伸")) return;
  const lunge = "后腿伸直、后侧屁股夹紧、髋往前送";
  const closing = closingPreview(sequence, true);
  if (!closing || !source.includes("髋屈肌改成站姿弓步（" + lunge + "）")) return;
  return steps.map((s): PreviewStep => {
    const { perSide, seconds } = s;
    switch (s.name) {
      case "髋屈肌 · 跪姿弓步":
        return { name: "髋屈肌 · 站姿弓步", text: lunge, perSide, seconds, alternative: "standing" };
      case "胸椎旋转 · 穿针":
        return { name: "站姿穿针", text: support, perSide, seconds, alternative: "standing" };
      case "婴儿式":
        return { name: "背阔肌拉伸（替代）", text: lat.text, perSide, seconds, alternative: "lat" };
      case "猫牛式和婴儿式":
        return { name: "站姿猫牛式和背阔肌拉伸", text: closing[0].text, perSide, seconds, alternative: "ending" };
      default: return s;
    }
  });
}

function Standing({ name }: { name: string }) {
  return hasGuideFigure("standing", name) ? <GuideFigure scope="standing" name={name}/> :
    <small>{name}暂无对应图，请看本项原文。</small>;
}

type ClosingPair = NonNullable<ReturnType<typeof closingPreview>>;

// 选择先于图示。即使缺图仍能切换原文；换项或换替代时卸下原播放器。
function Closing({ pair, alternative }: { pair: ClosingPair; alternative: boolean }) {
  const [index, choose] = useState<0 | 1>(0);
  const current = pair[index];
  const scope = alternative && !index ? "standing" : "rest";
  const name = alternative ? (index ? "背阔肌" : "站姿猫牛式") : "猫牛式和婴儿式";
  return <>
    <div>{alternative ? "两项共用" : "两项合计"} 4 分钟，自行换项。</div>
    <div role="group" class="row" aria-label={alternative ? "切换替代收尾动作" : "切换收尾动作"}>
      {pair.map((item, i) => <button key={item.label} type="button" class="btn small"
        aria-pressed={index === i} onClick={() => choose(i === 0 ? 0 : 1)}>{item.label}</button>)}
    </div>
    <div aria-live="polite">
      <strong>{current.label}</strong>
      <div>{current.text}</div>
      <div class="muted">{current.breathing}</div>
    </div>
    {hasGuideFigure(scope, name) ? <GuideFigure key={current.label} scope={scope} name={name}
      closingPanel={alternative ? undefined : index}/> : <small>{current.label}暂无对应图，请看本项原文。</small>}
  </>;
}

function Chapter({ title, steps, illustrated, recovery, closing }: {
  title: string; steps: PreviewStep[]; illustrated: boolean; recovery: boolean; closing?: ClosingPair;
}) {
  return <details class="stretch-chapter">
    <summary>{title} · {chapterTime(steps)}
      {(steps.length > 1 || steps[0].name !== title) && <small>{steps.map(s => s.name).join("、")}</small>}
    </summary>
    {steps.map(s => closing ? <div key={s.name}><Closing pair={closing} alternative={s.alternative === "ending"}/></div> :
      <div key={s.name}>
      <strong>{s.name}{s.seconds != null && (s.perSide || s.alternative === "lat") &&
        ` · ${s.perSide ? "每侧 " : ""}${s.seconds} 秒`}</strong>
      {s.sideLabel && <div>{s.sideLabel}</div>}
      {illustrated && (s.alternative === "standing" ?
        <Standing name={s.name === "站姿穿针" ? s.name : "站姿弓步"}/> :
        <GuideFigure scope={recovery ? "rest" : "cooldown"} name={s.alternative ? "背阔肌" : s.name}/>)}
      <div>{s.text}</div>
      {s.breathing && <div class="muted">{s.breathing}</div>}
    </div>)}
  </details>;
}

// 已核对的居家起始整套和随课整理都保留成品第七章的原条件提醒。
export function StretchRiseNote() {
  return <div>有高血压（包括吃药控制住的）时，做完趴着、躺着的动作，先侧身坐起来，停两三口气再站起来。</div>;
}

export function StretchChapters({ sequence, recovery, elective = false, illustrated = elective }: {
  sequence: Sequence; recovery: boolean; elective?: boolean; illustrated?: boolean;
}) {
  const [showAlternative, toggle] = useState(false);
  const alternatives = illustrated && recovery ? alternativePreview(sequence) : undefined;
  const alternative = !!alternatives && showAlternative;
  const steps = showAlternative && alternatives ? alternatives : sequence.steps;
  const closing = illustrated && recovery ? closingPreview(sequence, alternative) : undefined;
  return <div class="stretch-chapters">
    <strong>{elective ? "全身拉伸 · 恢复选修" : recovery ? "全身拉伸 · 主动恢复" : "腿臀训练 · 随课整理"}</strong>
    <div>动作计时约 {chapterTime(steps)}，换姿和休息另留时间。{alternative ? "仍需上下地面。" : "需要上下地面和跪姿。"}</div>
    <div>{recovery ? "在手机上核对当天状态，做完整套后再确认。只做一部分不记整套，不抵主课。" :
      "按手机上实际完成的部分整理，不另记一次训练。原文写 20–30 秒，跟练按每侧 20 秒计时。"}</div>
    <div class="week-issue">不适就停，按安全须知处理。回到安全姿势后再操作手机。</div>
    <StretchRiseNote/>
    {alternatives && <div>
      <button type="button" class="btn small" aria-pressed={alternative} onClick={() => toggle(!alternative)}>
        {alternative ? "返回原动作示意" : "查看原文的替代做法"}
      </button>
      {alternative && <p>这里只对照四处跪姿替代说明，不改课表。出现不适请先停下，不勉强继续。</p>}
    </div>}
    <Chapter illustrated={illustrated} recovery={recovery} title={recovery ? "下肢灵活性" : "腿臀拉伸"} steps={steps.slice(0, 5)}/>
    {recovery && <Chapter illustrated={illustrated} recovery={recovery} title="背部与手臂" steps={steps.slice(5, 9)}/>}
    <Chapter illustrated={false} closing={closing} recovery={recovery} title={recovery ? "放松整理 · 两项共用" : "收尾深呼吸"} steps={steps.slice(-1)}/>
    <strong>{alternative && "成品原文 · "}{sequence.source}</strong>
    {sequence.notes.map((text, n) => <div key={n}>{text}</div>)}
  </div>;
}

export function StretchDetails({ sequence, illustrated = false }: { sequence: Sequence; illustrated?: boolean }) {
  return <details class="stretch-details">
    <summary>{illustrated ? "查看动作和示意图" : "查看全身拉伸说明"}</summary>
    <StretchChapters sequence={sequence} recovery illustrated={illustrated}/>
  </details>;
}
