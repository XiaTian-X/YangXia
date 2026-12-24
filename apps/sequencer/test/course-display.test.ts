import { describe, expect, it } from "vitest";
import { buildTimeline, buildSrt, playbackText, type Course, type CourseSource } from "@yangxia/course-core";
import { courseDisplay, mediaScope } from "../src/live/course-display.ts";
import { exportName } from "../src/export/exporters.ts";

function old(source: Partial<CourseSource> = {}): Course {
  return {
    schema: "yangxia.course/1", id: "c_oldtest", age: "a18", name: "18-39 居家 · 第 1 周 · A 日",
    source: { plan: "yangxia.plans/1", templates: "v2026.12.13", product: "18-39岁-居家版",
      week: 1, segment: 1, type: "标准", phase: "起始", day: "A", ...source },
    blocks: [{ kind: "sets", items: [{ name: "徒手深蹲", exercise: "squat", mode: "reps", sets: 1,
      reps: 1, rest: 0, tempo: { start: "down", down: 2, up: 1 }, quote: ["样例"] }] }],
  };
}

describe("离线课名与交付范围", () => {
  it("八份成品共用主名，类别和减量合练分列，不回写旧课程", () => {
    for (const age of ["18-39", "40-64"]) for (const venue of ["居家", "纯徒手"]) for (const stable of [false, true]) {
      const product = `${age}岁-${venue}版${stable ? "（稳定期）" : ""}`;
      for (const [day, title] of Object.entries({ A: "腿臀训练", B: "胸肩与核心", C: "背部与手臂", D: "全身循环", "B+C": "上肢推拉合练" })) {
        if (stable && day === "B+C") continue;
        const course = old({ product, day, type: day === "B+C" ? "减量" : "标准", phase: stable ? "稳定" : "起始" });
        course.age = age === "40-64" ? "a40" : "a18";
        const bytes = playbackText(course);
        const view = courseDisplay(course);
        expect(view.title).toBe(title);
        expect(view.details).toContain(day === "D" ? "综合" : "力量");
        expect(view.details.includes("减量")).toBe(day === "B+C");
        expect(playbackText(course)).toBe(bytes);
      }
    }
  });

  it("模板缺少可核对的来源时不猜名字，保留手写、已编辑和非试点的原名", () => {
    const course = old({ day: "未知" });
    expect(courseDisplay(course).title).toBe("待核对的课程");
    expect(courseDisplay(old({ phase: "稳定" })).title).toBe("待核对的课程");
    expect(courseDisplay(old({ day: "B+C" })).title).toBe("待核对的课程");
    for (const base of [old({ plan: undefined }), { ...old(), edited: true as const }, old({ product: "18-39岁-健身房版" })]) {
      const self = { ...base, name: "我给自己取的名字" };
      expect(courseDisplay(self)).toMatchObject({ title: self.name, mapped: false });
      expect(exportName(self, "wav")).toBe(self.edited
        ? "养夏_我给自己取的名字_18-39岁-居家版_第1段_第1周_自动跟练.wav"
        : "养夏_我给自己取的名字.wav");
    }
  });

  it("最低可行只用实收的动作名，精简、半量保留主名", () => {
    const c = old({ variant: "minimum-squat" });
    c.blocks[0].items[0].name = "徒手深蹲·下放 3 秒";
    expect(courseDisplay(c)).toMatchObject({ title: c.blocks[0].items[0].name, details: "力量 · 最低可行" });
    expect(courseDisplay(old({ variant: "short" })).label).toBe("腿臀训练 · 力量 · 精简版");
    expect(courseDisplay(old({ half: true })).label).toBe("腿臀训练 · 力量 · 半量");
  });

  it("旧版稳定期不误标起始期，未识别的分段和同名不同成品也保留文件区别", () => {
    const stable = old({ phase: undefined, product: "40-64岁-纯徒手版（稳定期）" });
    stable.age = "a40";
    expect(courseDisplay(stable).phase).toBe("稳定期");
    expect(courseDisplay(old({ phase: undefined, day: "未知" })).phase).toBe("");
    const other = old({ product: "40-64岁-居家版" });
    other.age = "a40";
    expect(exportName(old(), "wav")).not.toEqual(exportName(other, "wav"));
    for (const src of [{ day: "未知" }, { plan: undefined }, { variant: "minimum-squat" }]) {
      const c = old(src);
      c.name = c.blocks[0].items[0].name = "原".repeat(60);
      c.coaching = { part: { n: 1, of: 2 } };
      const a = exportName(c, "webm");
      expect(a).toContain("第1部分");
      expect(a.slice(0, -5)).toBe(exportName(c, "srt").slice(0, -4));
      expect(new TextEncoder().encode(a).length).toBeLessThanOrEqual(240);
      c.coaching.part = { n: 2, of: 2 };
      expect(exportName(c, "webm")).not.toBe(a);
    }
  });

  it("按另做清单核对有氧，跳过、未知和没有当前另做项互不混用", () => {
    for (const [product, name] of [["18-39岁-居家版", "动感单车"], ["18-39岁-纯徒手版", "徒手有氧"]]) {
      const c = old({ day: "D", product });
      expect(mediaScope(c).join()).toContain("旧课可能缺少");
      c.offlineFollow = [];
      expect(mediaScope(c)).toEqual(["未能核对另做项目，请查看原安排。"]);
      c.coaching = { part: { n: 2, of: 2 } };
      expect(mediaScope(c)).toEqual([]);
      c.offlineFollow.push({ at: 0, name, reason: "播放开始前 · 核对当周安排" });
      expect(mediaScope(c).join()).not.toContain(`文件不含${name}`);
      delete c.coaching;
      c.offlineFollow[0].at = 1;
      expect(mediaScope(c).join()).not.toContain(`文件不含${name}`);
      c.offlineFollow[0].at = 0;
      expect(mediaScope(c).join()).toContain(`文件不含${name}`);
      c.source.half = true;
      c.offlineFollow[0].reason = "播放开始前 · 本次半量，先跳过";
      expect(mediaScope(c).join()).toContain("不照全量补做");
      expect(mediaScope(c).join()).not.toContain("先做有氧");
      c.edited = true;
      expect(mediaScope(c).join()).not.toContain("半量");
    }
  });

  it("三种媒体按同一部分命名，保留版本，课程 JSON、旧凭据和字幕正文不改写", () => {
    const c = old({ offlineId: "a".repeat(32), week: 3 });
    c.name = "原课".repeat(30);
    c.coaching = { training: true, part: { n: 1, of: 2 } };
    const before = playbackText(c);
    const first = exportName(c, "srt");
    expect(first).toMatch(/腿臀训练.*保留讲解.*第1部分.*自动跟练\.srt$/);
    expect(first).not.toContain(c.source.offlineId);
    for (const ext of ["wav", "webm"]) expect(exportName(c, ext)).toBe(first.replace(/srt$/, ext));
    expect(exportName(c, "json")).not.toContain("自动跟练");
    expect(playbackText(c)).toBe(before);
    c.coaching.part = { n: 2, of: 2 };
    expect(exportName(c, "srt")).not.toBe(first);
    const tl = buildTimeline(c);
    const renamed = buildTimeline({ ...c, name: courseDisplay(c).title });
    expect(renamed).toEqual(tl);
    expect(buildSrt(renamed.events, renamed.totalDuration)).toBe(buildSrt(tl.events, tl.totalDuration));
  });
});
