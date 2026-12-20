// 跟练页每一刻显示什么：核心实现已迁入 @yangxia/course-core（live-view.ts），这里按名重导出以兼容现有引用。
import { courseItems, type Course, type LiveFrame } from "@yangxia/course-core";

/** 只取本部分会自动带练的原文。坐站起的手动卡有自己的呼吸说明。 */
export function automaticBreathing(course: Course) {
  const b = course.coaching?.breathing;
  return !course.coaching?.manualStand && b?.text?.trim() ? b : null;
}

interface Reading {
  title: string;
  rows: { label: string; text: string; warning?: boolean }[];
  reminders: string[];
}

/** 按当前讲解段取原文。循环首轮前会连讲多个动作，不能按下一组或动作名查找。 */
export function lessonReading(course: Course, frame: Pick<LiveFrame, "mode" | "itemIndex">): Reading | null {
  if (frame.mode === "breathing") {
    const b = automaticBreathing(course);
    if (!b) return null;
    return {
      title: "呼吸练习说明",
      rows: [{ label: "姿势", text: b.posture }, { label: "呼吸练习", text: b.text }],
      reminders: (b.reminders ?? []).map(r => r.text),
    };
  }
  if (frame.mode !== "explain" || !course.coaching?.explain) return null;
  const item = courseItems(course)[frame.itemIndex];
  const c = item?.cues;
  if (!c) return null;
  const reminders = course.coaching.explain.reminders ?? [];
  const at = (where: "start" | "end") => reminders.filter(r => r.at === where).map(r => r.text);
  return {
    title: `${item.name}要领`,
    rows: [
      ...(c.breath?.trim() ? [{ label: "呼吸", text: c.breath }] : []),
      { label: "做法", text: c.how },
      { label: "要点", text: c.points },
      { label: "常见错误，请避免", text: c.errors, warning: true },
      { label: "发力", text: c.force },
    ],
    reminders: [...at("start"), ...at("end")],
  };
}

export function restPreviewLabel(frame: LiveFrame): string {
  return frame.nextItem && frame.nextItem.itemIndex !== frame.itemIndex ? "下一个动作" : "下一组";
}

export {
  breathOf,
  fmtClock,
  itemSpec,
  liveFrame,
  parseStage,
  segTitle,
  stageSpan,
  unitsOf,
  type LiveBreath as Breath,
  type LiveFrame,
  type LiveSeg,
  type StageInfo,
} from "@yangxia/course-core";
