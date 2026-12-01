// v4 阶段 9（9d）：时间轴的呼吸练习、讲解、按秒数的动作逐项下限、培训期锁定呼吸提示（方案 4.5，决定 3、6）。
import { describe, expect, it } from "vitest";
import {
  breathingSeconds,
  buildTimeline,
  canSpeak,
  estimateCourseSeconds,
  explainSeconds,
  liveFrame,
  setsDoneFromPlayed,
  settingsOf,
  trainingExtraSeconds,
  type Course,
} from "../src/index.ts";

const cues = (how: string) => ({ how, points: "膝盖和脚尖同向", errors: "膝盖内扣", force: "脚跟发力", breath: "下蹲吸气，起身呼气" });

function course(training: boolean, extra: Partial<NonNullable<Course["coaching"]>> = {}): Course {
  const c: Course = {
    schema: "yangxia.course/1",
    id: "c_trainingtl",
    name: "培训期时间轴",
    age: "a18",
    source: { product: "18-39岁-居家版", week: 1, day: "A", plan: "yangxia.plans/1" },
    blocks: [
      { kind: "sets", items: [
        { exercise: "squat", name: "徒手深蹲", mode: "reps", sets: 2, reps: 3, rest: 30, tempo: { start: "down", down: 2, up: 1 }, quote: ["2 组 × 3 次"], cues: cues("屁股向后坐") },
        { exercise: "plank", name: "平板支撑", mode: "timed", sets: 1, duration: 20, rest: 20, quote: ["1 组 × 20 秒"], cues: cues("手肘在肩膀正下方") },
      ] },
      { kind: "circuit", rounds: 2, restBetweenRounds: 15, items: [
        { exercise: "squat", name: "深蹲", mode: "reps", reps: 2, rest: 0, tempo: { start: "down", down: 1, up: 1 }, quote: ["循环 2 轮"], cues: cues("蹲到大腿平") },
        { exercise: "plank", name: "平板", mode: "timed", duration: 10, rest: 0, quote: ["循环 2 轮"], cues: cues("身体成一条线") },
      ] },
    ],
  };
  if (!training) {
    c.blocks = c.blocks.map((b) => ({ ...b, items: b.items.map(({ cues: _c, ...it }) => it) })) as Course["blocks"];
    return { ...c, ...(Object.keys(extra).length ? { coaching: extra } : {}) };
  }
  return {
    ...c,
    coaching: {
      prefs: { breathLead: "all", breathAfter: "pluck" },
      training: true,
      breathing: { text: "用鼻子慢慢吸气，再慢慢呼气，中间不停住。", inhale: 4, exhale: 6, count: 6, posture: "坐着或站着都行" },
      explain: { charsPerSecond: 4 },
      ...extra,
    },
  };
}

describe("培训期的时间轴", () => {
  it("呼吸练习按模板秒数走，不受领几次、下限影响；讲解接在休息后面，休息一秒不少；时间轴总长和拆分估算是同一个数", () => {
    const tr = course(true);
    const plain = course(false);
    for (const override of [{}, { breathLead: 0, breathAfter: "quiet" }, { voiceBake: false }]) {
      const tl = buildTimeline(tr, { settings: settingsOf(tr, override) });
      const practice = tl.events.filter((e) => e.state === "breathing");
      expect(practice.length).toBe(60);
      // 原文后面接着念模板发布的呼吸练习提醒（没发布就只有原文）
      expect(practice[0].narration).toBe([tr.coaching!.breathing!.text, ...(tr.coaching!.breathing!.reminders ?? []).map((r) => r.text)].join(""));
      expect(practice.filter((e) => e.voice || e.breathPluck).length).toBe(12); // 每口开头一次：6 次 × 吸、呼
    }
    // 模板发布了呼吸练习的提醒：接在原文后面一起念，呼吸练习的时长不变
    const withRem = course(true, { breathing: { ...tr.coaching!.breathing!, reminders: [{ id: "dizzy", text: "觉得头晕、手麻，就停下来正常呼吸。" }] } });
    const remTl = buildTimeline(withRem);
    const remPractice = remTl.events.filter((e) => e.state === "breathing");
    expect(remPractice[0].narration).toBe("用鼻子慢慢吸气，再慢慢呼气，中间不停住。觉得头晕、手麻，就停下来正常呼吸。");
    expect(remPractice.length).toBe(60);
    const tl = buildTimeline(tr);
    const base = buildTimeline(plain);
    // 多出来的正好是呼吸练习加每个动作一段讲解（循环在循环前把整块讲一遍）
    expect(tl.totalDuration - base.totalDuration).toBeCloseTo(trainingExtraSeconds(tr), 6);
    expect(trainingExtraSeconds(tr)).toBe(breathingSeconds(tr) + tr.blocks.flatMap((b) => b.items).reduce((s, it) => s + explainSeconds(it.cues!, 4), 0));
    expect(estimateCourseSeconds(tr)).toBe(tl.totalDuration);
    // 休息照处方：每段休息的秒数（休息 + 挪到讲解后面的倒数）和没有讲解时一样
    const restTicks = (x: typeof tl) => x.events.filter((e) => e.cueType === "rest-tick" || e.cueType === "count-321").length;
    expect(restTicks(tl)).toBe(restTicks(base));
    // 讲解的顺序：深蹲在开头，平板在第一段休息后，循环两个动作在平板之后连着讲
    const order = tl.stages.filter((s) => s.id.endsWith("-explain")).map((s) => s.id);
    expect(order).toEqual(["ex-0-explain", "ex-1-explain", "ex-2-explain", "ex-3-explain"]);
    // 讲解后面是下一组的准备（倒数 3、2、1 在讲解之后）
    const i = tl.stages.findIndex((s) => s.id === "ex-1-explain");
    expect(tl.stages[i + 1].id).toBe("ex-1-prep-1");
    expect(tl.events.filter((e) => e.voice).every((e) => canSpeak(e.voice!))).toBe(true);
  });

  it("呼吸练习、讲解不进练习记录：放完整节课，完成组数和没有培训期的一样", () => {
    const tr = buildTimeline(course(true));
    const base = buildTimeline(course(false));
    const all = (n: number) => Array.from({ length: n }, (_, k) => k);
    expect(setsDoneFromPlayed(tr.events, all(tr.events.length))).toEqual(setsDoneFromPlayed(base.events, all(base.events.length)));
  });

  it("按秒数的动作逐项下限：领完以后安静的设置下，计时动作照样响提示音；没有下限的不响", () => {
    const quiet = { breathLead: 1, breathAfter: "quiet" as const };
    const plucks = (c: Course) => buildTimeline(c, { settings: settingsOf(c, quiet) }).events.filter((e) => e.isTimedMode && e.breathPluck).length;
    expect(plucks(course(false, { timedFloor: "pluck" }))).toBeGreaterThan(0);
    expect(plucks(course(false))).toBe(0);
  });

  it("培训期锁定呼吸提示：本机、这次的设置改成安静、领 1 次，也照课程写的全程领；报数时机照本人的", () => {
    const st = settingsOf(course(true), { breathLead: 1, breathAfter: "quiet", countTiming: "on-rep" });
    expect(st).toMatchObject({ breathLead: "all", breathAfter: "pluck", countTiming: "on-rep" });
    expect(settingsOf(course(false), { breathLead: 1, breathAfter: "quiet" })).toMatchObject({ breathLead: 1, breathAfter: "quiet" });
  });

  it("跟练画面：呼吸练习显示吸呼、第几次、这一口还剩几秒；讲解显示动作名、还剩几秒；接下来写对", () => {
    const c = course(true);
    const tl = buildTimeline(c);
    const b = tl.events.findIndex((e) => e.state === "breathing" && e.view.practice?.phase === "exhale");
    const f = liveFrame(c, tl, b, tl.events[b].time + 0.5);
    expect(f).toMatchObject({ mode: "breathing", title: "呼吸练习", sub: "第 1 / 6 次", over: "呼气", big: "6", phase: "坐着或站着都行" });
    const x = tl.events.findIndex((e) => e.state === "explain" && e.view.explain?.itemIndex === 1);
    const g = liveFrame(c, tl, x, tl.events[x].time + 0.5);
    expect(g).toMatchObject({ mode: "explain", title: "平板支撑", sub: "2 / 4 · 讲解", over: "讲解", next: "平板支撑 · 第 1 组" });
    const r = tl.events.findIndex((e) => e.state === "rest" && e.phaseGroup === "ex-0-rest-2");
    expect(liveFrame(c, tl, r, tl.events[r].time + 0.5).nextItem).toMatchObject({ name: "平板支撑", set: "第 1 / 1 组" });
  });
});
