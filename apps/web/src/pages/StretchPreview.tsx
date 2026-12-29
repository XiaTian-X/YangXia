import type { ScheduleCalendar } from "../types.ts";
import { protectedActivity, type Schedule } from "./week-planning.ts";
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

function chapterTime(steps: Step[]) {
  const seconds = steps.reduce((sum, s) => sum + s.seconds! * (s.perSide ? 2 : 1), 0);
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  if (!remainder) return minutes + " 分钟";
  return (minutes ? minutes + " 分 " : "") + remainder + " 秒";
}

function Chapter({ title, steps }: { title: string; steps: Step[] }) {
  return <details class="stretch-chapter">
    <summary>{title} · {chapterTime(steps)}
      {(steps.length > 1 || steps[0].name !== title) && <small>{steps.map(s => s.name).join("、")}</small>}
    </summary>
    {steps.map(s => <div key={s.name}>
      <strong>{s.name}{s.perSide && " · 每侧 " + s.seconds + " 秒"}</strong>
      {s.sideLabel && <div>{s.sideLabel}</div>}
      <div>{s.text}</div>
      <div class="muted">{s.breathing}</div>
    </div>)}
  </details>;
}

export function StretchChapters({ sequence, recovery }: { sequence: Sequence; recovery: boolean }) {
  const { steps, notes } = sequence;
  return <div class="stretch-chapters">
    <strong>{recovery ? "全身拉伸 · 主动恢复" : "腿臀训练 · 随课整理"}</strong>
    <div>动作计时约 {chapterTime(steps)}，换姿和休息另留时间。需要上下地面和跪姿。</div>
    <div>{recovery ? "在手机上核对当天状态，做完整套后再确认。只做一部分不记整套，不抵主课。" :
      "按手机上实际完成的部分整理，不另记一次训练。原文写 20–30 秒，跟练按每侧 20 秒计时。"}</div>
    <div class="week-issue">不适就停，按安全须知处理。回到安全姿势后再操作手机。</div>
    <div>有高血压（包括吃药控制住的）时，做完趴着、躺着的动作，先侧身坐起来，停两三口气再站起来。</div>
    <Chapter title={recovery ? "下肢灵活性" : "腿臀拉伸"} steps={steps.slice(0, 5)}/>
    {recovery && <Chapter title="背部与手臂" steps={steps.slice(5, 9)}/>}
    <Chapter title={recovery ? "放松整理 · 两项共用" : "收尾深呼吸"} steps={steps.slice(-1)}/>
    <strong>{sequence.source}</strong>
    {notes.map((text, n) => <div key={n}>{text}</div>)}
  </div>;
}

export function StretchDetails({ sequence }: { sequence: Sequence }) {
  return <details class="stretch-details">
    <summary>查看全身拉伸说明</summary>
    <StretchChapters sequence={sequence} recovery/>
  </details>;
}
