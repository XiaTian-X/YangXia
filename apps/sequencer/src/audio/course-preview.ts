import { buildTimeline, type Course } from "@yangxia/course-core";
import type { RenderInput } from "./render.ts";

/** 取本次实际自动动作。仅对比读法，不生成记录、设置或第二套课程。 */
export function coursePreview(course: Course, input: RenderInput, original: boolean) {
  if (!input.speech) return null;
  const timeline = original ? buildTimeline({ ...course, coaching: { ...course.coaching, speech: undefined } } as Course,
    { settings: input.settings, voiceDuration: input.bank.seconds }) : input.timeline;
  const first = timeline.events.findIndex(e => e.state === "action" && !e.view.done);
  if (first < 0) return null;
  const start = timeline.events[first];
  const item = course.blocks.flatMap(b => b.items)[start.itemIndex];
  const events = [];
  let repetitions = 0;
  let end = start.time;
  for (let i = first; i < timeline.events.length; i++) {
    const e = timeline.events[i];
    if (e.phaseGroup !== start.phaseGroup || e.view.sideSwitch || e.view.done || e.state !== "action") break;
    if (start.isTimedMode ? events.length >= 5 : e.dotIdx === 0 && ++repetitions > 4) break;
    events.push({ ...e, time: e.time - start.time + .04 });
    end = timeline.events[i + 1]?.time ?? timeline.totalDuration;
  }
  // 先留出原人声的起播偏移，再保留完整末拍。试听不用导出末拍替换规则。
  const short = { ...timeline, events, totalDuration: end - start.time + .04 };
  return { item: item.name, input: { ...input, speech: original ? undefined : input.speech, timeline: short } };
}
