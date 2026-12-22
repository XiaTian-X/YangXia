import type { Course } from "@yangxia/course-core";

/** 只用于换气回归。无倒数和伴奏，便于对齐动作第一拍。 */
export function timedCourse({ duration = 30, lead = 2, required = true } = {}): Course {
  return {
    schema: "yangxia.course/1", id: "c_timed" + duration, name: "计时样例" + duration, age: "a18",
    source: { product: "18-39岁-居家版", week: 1 },
    coaching: { ...(required ? { timedFloor: "pluck" } : {}), prefs: { breathLead: lead, breathAfter: "quiet" } },
    presentation: { sequencer: { voiceEngine: "embedded", music: "none", preCountdown: false } },
    blocks: [{ kind: "sets", items: [
      { exercise: "plank", name: "平板支撑", mode: "timed", sets: 1, duration, rest: 0, quote: ["样例"] },
    ] }],
  };
}
