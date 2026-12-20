import type { Course } from "@yangxia/course-core";
import { automaticBreathing } from "../live/view.ts";
import { Chevron } from "./icons.tsx";
import "./lesson.css";

/** 只在本页阅读。折叠正文时，姿势和提醒也留在外面。 */
export function BreathingLesson({ course }: { course: Course }) {
  const b = automaticBreathing(course);
  if (!b) return null;
  return (
    <section class="card breathing-lesson" data-breathing-lesson>
      <details class="fold" key={course.id}>
        <summary><span class="h2">呼吸练习说明</span><span class="chev"><Chevron size={20} /></span></summary>
        <p>{b.text}</p>
      </details>
      <p>{b.posture}</p>
      {b.reminders?.map((r) => <p key={r.id} class="issue warning">{r.text}</p>)}
    </section>
  );
}
