import type { Course } from "@yangxia/course-core";
import { useEffect, useRef, useState } from "preact/hooks";
import { ManualStand } from "./ManualStand.tsx";
import { SafetyNotice } from "./SafetyNotice.tsx";

export const SENIOR_MEDIA = "每次开始和暂停后继续都要现场核对陪护。音频、视频和字幕无法核对，请用新版编排器跟练。";
export const OLD_SENIOR = "这节课缺少新版陪护要求或仍在自动领做坐站起。请从最新档案重新导出，停用旧课和旧媒体。";

export function outdated(course: Course): boolean {
  return (course.age === "a65" && typeof course.coaching?.seniorGuide?.soloAllowed !== "boolean")
    || course.blocks.some(b => b.items.some(i => i.exercise === "a65-01-sit-to-stand"));
}

const soloChecks = [
  "医生已明确同意我按这份计划独练",
  "我已有这些动作所需的训练基础",
  "我今天状态稳定",
  "现在没有必须陪护的要求，已按成品执行独处时的降级和限制",
];

export type Supervision = "family" | "other" | "solo";
export const changedDay = (start: Date, now = new Date()) => now < start || now.toDateString() !== start.toDateString();

export function hasBalance(course: Course) {
  const part = course.coaching?.part;
  return course.age === "a65" && (!part || part.n === part.of) && !!course.coaching?.seniorGuide?.balance?.length;
}

type CheckProps = {
  course: Course;
  previous: Supervision | null;
  onReady: (mode: Supervision) => void;
  onCancel: (reason?: string) => void;
} & ({ stage: "start"; onStartManual: () => boolean } | { stage: "resume" | "balance" });

export function SeniorCheck(props: CheckProps) {
  const { course, stage, previous, onReady, onCancel } = props;
  const dialog = useRef<HTMLDialogElement>(null);
  const opened = useRef(new Date());
  const [safe, setSafe] = useState(false);
  const [mode, setMode] = useState<Supervision | null>(null);
  const [checks, setChecks] = useState<boolean[]>([]);
  const [stand, setStand] = useState(false);
  // 本次已确认过的陪护只能加强。缺少旧课要求或无法找回本次选择时，按须家人在旁处理。
  const familyOnly = course.offlineFamilyRequired !== false || previous === "family" || (stage !== "start" && !previous);
  const solo = !familyOnly && previous !== "other" && course.coaching?.seniorGuide?.soloAllowed === true && !course.edited;
  const ready = safe && (mode === "family" || (mode === "other" && !familyOnly) ||
    (solo && mode === "solo" && soloChecks.every((_, i) => checks[i])));
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    // 横屏时浏览器可能直接滚到首个勾选框，跳过前面的求助提示。
    el.scrollTop = 0;
    return () => el.close();
  }, []);
  useEffect(() => {
    const end = () => onCancel("手动练习时页面离开前台，本次已结束。已做过的不用重复，请如实记录不适。");
    const leave = () => { if (document.hidden) end(); };
    document.addEventListener("visibilitychange", leave);
    window.addEventListener("pagehide", end);
    return () => {
      document.removeEventListener("visibilitychange", leave);
      window.removeEventListener("pagehide", end);
    };
  }, [onCancel]);
  const proceed = () => {
    if (!ready || !mode || document.hidden || outdated(course)) return;
    if (changedDay(opened.current)) return onCancel("设备日期已变，请重新核对。");
    if (props.stage === "start" && course.coaching?.manualStand && !stand) setStand(props.onStartManual());
    else onReady(mode);
  };
  return (
    <dialog class="card senior-check" ref={dialog} aria-label="本次跟练核对" onCancel={() => onCancel()}>
      <SafetyNotice age={course.age} />
      {stand ? <ManualStand course={course} onContinue={proceed} onCancel={() => onCancel()} /> : <>
        <h2>{stage === "balance" ? "平衡练习前重新核对" : stage === "resume" ? "继续前重新核对" : "本次跟练核对"}</h2>
        <p>离线课程看不到后来的变化。以最新的停练、就医、陪护和降级要求为准。疼痛、头晕、胸闷时立即停练。拿不准就先不练。换地方或陪护人离开时先暂停，重新核对。</p>
        <p>记性明显变差、容易糊涂，或有家人陪同要求时，须由家人全程陪护。评估和上下台阶仍须家人在旁。请先看最新要求，不能确定是否需要家人时请家人陪同。</p>
        <label><input type="checkbox" checked={safe} onChange={e => {
          setSafe(e.currentTarget.checked); setMode(null); setChecks([]);
        }} />我已核对最新要求和今天的情况，已满足医生同意等开练条件，没有需要停练或先就医的情况</label>
        {safe && <fieldset>
          <legend>这次怎样练？</legend>
          <label><input type="radio" name="company" checked={mode === "family"}
            onChange={() => { setMode("family"); setChecks([]); }} />家人已在旁边，会全程陪护</label>
          {familyOnly ? <p>本次须家人全程陪护。旧课或要求不明时也按此处理。没有家人在旁请取消。</p> :
            <label><input type="radio" name="company" checked={mode === "other"}
              onChange={() => { setMode("other"); setChecks([]); }} />已确认无需家人，其他人会全程陪护。跳过上下台阶</label>}
          {solo ? <label><input type="radio" name="company" checked={mode === "solo"}
            onChange={() => setMode("solo")} />我选择本次独练</label>
            : <p>本次不能独练。无人陪护时请取消。</p>}
          {mode === "solo" && <p>独处时请对照本周训练单核对平衡动作的扶法、替换和省略要求。</p>}
          {mode === "solo" && soloChecks.map((label, i) => (
            <label key={label}><input type="checkbox" checked={!!checks[i]} onChange={e => {
              const next = [...checks]; next[i] = e.currentTarget.checked; setChecks(next);
            }} />{label}</label>
          ))}
        </fieldset>}
        {stage === "start" && course.coaching?.manualStand && <p>点开始后记录本次起始时间。有不适立即停，安全后再选“结束并记录”。切到后台或设备跨日会结束本次，返回后请保存记录。</p>}
        <div class="row">
          <button class="btn" onClick={() => onCancel()}>取消</button>
          <button class="btn primary" disabled={!ready} onClick={proceed}>
            {stage === "balance" ? "查看平衡练习" : stage === "resume" ? "继续跟练" : course.coaching?.manualStand ? (course.coaching.breathing ? "开始本次练习，先做呼吸练习" : "开始本次练习，查看坐站起") : "确认并开始"}
          </button>
        </div>
      </>}
    </dialog>
  );
}
