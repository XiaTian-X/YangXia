import { describe, expect, it } from "vitest";
import { courseLabel, courseTitle, lessonDay, lessonLabel, matchesLessonCatalog, recordedTitle, type LessonCatalog } from "../src/lesson-label.ts";
import { courseIdFor, exportCourse, sessionLessonTitle } from "../src/plan.ts";
import { playbackText } from "../src/offline.ts";
import { formalProblem, type WeekRules } from "../src/calendar.ts";
import { fixtureManifest, fixturePlans, fixtureRules } from "./helpers.ts";
import catalog from "../../../contracts/lesson-catalog.json" with { type: "json" };

const product = "18-39岁-纯徒手版";
const plans = fixturePlans(), rules = fixtureRules(), manifest = fixtureManifest();
function example(day: string, variant?: string, type = "标准", half = false) {
  const profile = { product, age: "a18", choices: ["table-row"], segments: [{ n: 1, week: 1, product, type }] };
  return exportCourse({ plans, manifest, rules, profile, week: 1, day, variant, half });
}

describe("只给已核对的成人居家与纯徒手课命名", () => {
  it("八份成品的展示目录与实际训练日完全一致，稳定期不推断合练", () => {
    expect(Object.keys(catalog)).toHaveLength(8);
    for (const [name, table] of Object.entries(catalog)) {
      const plan = plans.products[name];
      const days = new Set(Object.values(plan.segments).flatMap(s => s.days));
      expect(new Set(Object.keys(table))).toEqual(days);
      expect(plan.lessonCatalog).toEqual(table);
      expect(matchesLessonCatalog(name, table as LessonCatalog)).toBe(true);
      for (const day of days) {
        const label = lessonLabel(name, day)!;
        expect(label.category).toBe(day === "D" ? "综合" : "力量");
        expect(lessonDay(name, label.title)).toBe(day);
        expect(label.title).not.toMatch(/[A-Z\d]/);
      }
    }
    for (const name of ["18-39岁-健身房版", "13-17岁-纯徒手版", "65岁以上-椅子辅助版", "成人居家", "__proto__"])
      expect(lessonLabel(name, "A")).toBeUndefined();
    expect(lessonLabel(product + "（稳定期）", "B+C")).toBeUndefined();
    expect(lessonLabel(product, "toString")).toBeUndefined();
    expect(lessonLabel(product, "A", "grip")).toBeUndefined();
  });

  it("不接受错名、缺项、扩容或跨成品目录", () => {
    const table = catalog[product] as LessonCatalog;
    expect(matchesLessonCatalog(product, { ...table, A: table.B })).toBe(false);
    expect(matchesLessonCatalog(product, {})).toBe(false);
    expect(matchesLessonCatalog(product, { ...table, E: table.A })).toBe(false);
    expect(matchesLessonCatalog("18-39岁-健身房版", table)).toBe(false);
    const broken = { ...plans, products: { [product]: { ...plans.products[product], lessonCatalog: {} } } };
    const result = exportCourse({ plans: broken, rules, manifest, profile: { product, segments: [{ product, week: 1 }] }, week: 1, day: "A" });
    expect(result.course).toBeNull();
    expect(result.issues).toContainEqual(expect.objectContaining({ path: "lessonCatalog", level: "error" }));
  });

  it("减量只出一节合练，最低可行按实收动作命名，全身循环只展示本次另做项", () => {
    const reduced = example("B+C", undefined, "减量").course!;
    expect(reduced.name).toBe("上肢推拉合练");
    expect(reduced.id).toBe(courseIdFor(product, 1, "减量", 1, "B+C", false));
    expect(example("B+C").issues[0].message).not.toMatch(/[A-D]/);
    for (const id of ["minimum-push", "minimum-squat"]) {
      const c = example("D", id).course!;
      expect(courseLabel(c)).toEqual({ title: c.blocks[0].items[0].name, category: "力量" });
      expect(c.name).toBe(c.blocks[0].items[0].name + " · 最低可行");
      expect(courseTitle({ ...c, blocks: [] })).toBe("待核对的课程");
    }
    const full = example("D"), half = example("D", undefined, "标准", true), short = example("D", "short");
    expect(full.follow).toContainEqual(expect.objectContaining({ at: 0, cardio: true, name: "徒手有氧" }));
    expect(half.follow.find(f => f.cardio)?.reason).toMatch(/跳过/);
    expect(half.course!.name).toBe("全身循环 · 半量");
    expect(short.follow.some(f => f.cardio)).toBe(false);
    expect(short.course!.name).toBe("全身循环 · 精简版");
    expect(example("D", "grip").course!.name).toBe("全身循环 · 握力累了换超人式");
  });

  it("显示旧记录保留原开播字节、自建名、分段和未匹配状态", () => {
    const c = { ...example("B").course!, name: "18-39 纯徒手 · 第 1 周 · B 日 · 第 2 部分" };
    const bytes = playbackText(c);
    expect(courseTitle(c)).toBe("胸肩与核心");
    expect(recordedTitle(c)).toBe("胸肩与核心");
    expect(sessionLessonTitle({ course: c })).toBe("胸肩与核心");
    const id = courseIdFor(product, 1, "标准", 1, "B", false, { n: 1, of: 3 });
    expect(sessionLessonTitle({ course: { ...c, id } })).toBe("胸肩与核心 · 第 1 部分，共 3 部分");
    const min = example("A", "minimum-push").course!;
    min.blocks[0].items[0].name = "俯卧撑·上斜俯卧撑";
    const record = { course: { id: min.id, name: "原名", source: min.source } };
    expect(sessionLessonTitle(record, min)).toBe("俯卧撑·上斜俯卧撑 · 最低可行");
    expect(sessionLessonTitle(record)).toBe("最低可行 · 待核对具体动作");
    expect(recordedTitle({ ...c, source: { ...c.source, phase: "稳定" } })).toBe("待核对的课程");
    for (const fields of [{ type: "未知" }, { variant: "short", half: true as const }, { type: undefined, day: "B+C" }])
      expect(courseTitle({ ...c, source: { ...c.source, ...fields } })).toBe("待核对的课程");
    expect(courseTitle({ ...c, name: "我的训练", edited: true })).toBe("我的训练");
    expect(courseTitle({ ...c, source: { ...c.source, plan: undefined } })).toBe(c.name);
    expect(playbackText(c)).toBe(bytes);
    expect(playbackText({ ...c, name: courseTitle(c) })).not.toBe(bytes);
  });

  it("重复排课提示说出课名，判断仍按机器键和训练周", () => {
    const policy: WeekRules = { product, target: 4, start: "2026-12-21", reduced: false, days: ["A","B","C","D"], schedule: rules.readiness!.byProduct[product].schedule! };
    expect(formalProblem(policy, new Map([["2026-12-21","A"],["2026-12-24","A"]]))).toContain("腿臀训练");
  });
});
