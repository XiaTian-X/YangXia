import { buildTimeline, type Course, type CourseItem } from "@yangxia/course-core";
import { describe, expect, it } from "vitest";
import { automaticBreathing, lessonReading, liveFrame } from "../src/live/view.ts";

const item: CourseItem = {
  name: "样例动作", exercise: "squat", mode: "reps", reps: 2, rest: 10,
  tempo: { start: "down", down: 2, up: 1 }, quote: ["样例原文"],
  cues: { breath: "呼吸原文。", how: "第一项做法", points: "第一条；第二条", errors: "错误一；错误二", force: "发力原文" },
};
const practice = {
  text: "完整教学原文。", posture: "姿势原文", inhale: 4, exhale: 6, count: 6,
  reminders: [{ id: "one", text: "练习提醒一" }, { id: "two", text: "练习提醒二" }],
};
const course: Course = {
  schema: "yangxia.course/1", id: "c_lesson01", age: "a18", name: "讲解样例",
  source: { week: 1, product: "18-39岁-居家版" },
  coaching: {
    training: true, breathing: practice,
    explain: { charsPerSecond: 4, reminders: [
      { id: "after", at: "end", text: "结束提醒" }, { id: "before", at: "start", text: "开头提醒" },
    ] },
  },
  blocks: [{ kind: "circuit", rounds: 2, items: [
    item, { ...item, cues: { ...item.cues!, breath: undefined, how: "同名第二项做法" } },
  ] }],
};

describe("按本部分原文阅读", () => {
  it("手动坐站起不重复展示，后续部分按实际内容显示", () => {
    const manual: Course = { ...course, age: "a65", coaching: {
      ...course.coaching, part: { n: 1, of: 2 }, seniorGuide: { soloAllowed: false },
      manualStand: { exercise: "a65-01-sit-to-stand", name: "坐站起", sets: 1, reps: 2, rest: 10, down: 2, quote: ["原文"], cues: item.cues! },
    } };
    expect(automaticBreathing(manual)).toBeNull();
    expect(lessonReading(manual, { mode: "breathing", itemIndex: 0 })).toBeNull();
    expect(automaticBreathing({ ...manual, coaching: { ...manual.coaching, manualStand: undefined, part: { n: 2, of: 2 } } })).toEqual(practice);
    expect(automaticBreathing({ ...course, coaching: { breathing: { ...practice, text: "  " } } })).toBeNull();
    expect(automaticBreathing({ ...course, coaching: undefined })).toBeNull();
  });

  it("不依赖首拍旁白，连续两段同名讲解分别读自己的五栏和原提醒", () => {
    const tl = buildTimeline(course);
    const snapshot = structuredClone(tl);
    const read = (index: number) => lessonReading(course, liveFrame(course, tl, index, tl.events[index].time));
    const breathing = read(1);
    expect(tl.events[1].narration).toBeUndefined();
    expect(breathing?.rows.map(r => r.text)).toEqual([practice.posture, practice.text]);
    expect(breathing?.reminders).toEqual(["练习提醒一", "练习提醒二"]);
    const explanations = tl.stages.filter(s => s.id.endsWith("-explain"));
    expect(explanations).toHaveLength(2);
    const first = read(explanations[0].firstEventIdx + 1);
    expect(first?.rows.map(r => r.text)).toEqual(["呼吸原文。", "第一项做法", "第一条；第二条", "错误一；错误二", "发力原文"]);
    expect(first?.rows[3]).toMatchObject({ warning: true, label: "常见错误，请避免" });
    expect(first?.reminders).toEqual(["开头提醒", "结束提醒"]);
    const second = read(explanations[1].firstEventIdx);
    expect(second?.rows.map(r => r.text)).toEqual(["同名第二项做法", "第一条；第二条", "错误一；错误二", "发力原文"]);
    for (const mode of ["prep", "action", "rest"] as const) {
      expect(lessonReading(course, { mode, itemIndex: 0 })).toBeNull();
    }
    expect(lessonReading(course, { mode: "explain", itemIndex: 99 })).toBeNull();
    expect(tl).toEqual(snapshot);
  });
});
