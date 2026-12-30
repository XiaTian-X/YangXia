import { describe, expect, it } from "vitest";
import { addDays, DAY_FORMAT, formalProblem, type ReadinessEvent, type TemplateBundle } from "../../src/index.ts";
import { loadTemplates, templatesDir } from "../../src/node.ts";
import { baseline, product } from "../elective-week.ts";
import { auditFriday, friday, fridayExample, previewFriday, reviewEvening } from "./friday.ts";
import { fixtureManifest, fixturePlans, fixtureReadProduct, fixtureRules } from "../helpers.ts";

const fixture: TemplateBundle = {
  manifest: fixtureManifest(), plans: fixturePlans(), rules: fixtureRules(), readProduct: fixtureReadProduct,
};
const release = (await templatesDir()) ? await loadTemplates() : null;
const base = baseline(fixture);
const flex = fridayExample("flexibility");
const walk = fridayExample("steady-walk");

describe("周五保留原周，先比较各自的影响", () => {
  it("午晚原号和相邻方向分别核对，两个候选互不占位", () => {
    const source = { ...base, lowOnly: true };
    const first = previewFriday(source, flex);
    for (const result of [first, previewFriday(source, walk)]) {
      expect(result.sameMorning).toBe(true);
      expect(result.publishable).toBe(false);
      expect(result.originalSeconds).toBe(35 * 60);
      expect(result.kept).toEqual(flex.appointments);
      expect(result.runs).toEqual([["2026-11-05", friday, "2026-11-07"]]);
      expect(result.pairs).toEqual([
        { pair: ["背部与手臂", result.title], adjacent: false },
        { pair: [result.title, "全身循环"], adjacent: false },
      ]);
      expect(result.asMain).toContain("最多 4 次");
    }
    first.kept[0].status = "completed";
    expect(previewFriday(source, flex).sameMorning).toBe(true);
    expect(base.original.size).toBe(4);
  });

  it("只挪四练，周五留空，次周一仍练腿臀。所有符合原规则的位置均夹住周五", () => {
    const { policy } = base;
    const slots = new Map([[addDays(policy.start, 7), policy.days[0]]]);
    const dates = Array.from({ length: 7 }, (_, i) => addDays(policy.start, i)).filter(d => d !== friday);
    const counts = { all: 0, ordered: 0, valid: 0, orderedValid: 0 };
    function place(i: number) {
      if (i < policy.days.length) {
        for (const d of dates) {
          if (slots.has(d)) continue;
          slots.set(d, policy.days[i]);
          place(i + 1);
          slots.delete(d);
        }
        return;
      }
      counts.all++;
      const ordered = dates.map(d => slots.get(d)).filter(Boolean).join() === policy.days.join();
      if (ordered) counts.ordered++;
      if (formalProblem(policy, slots)) return;
      counts.valid++;
      if (ordered) counts.orderedValid++;
      for (const delta of [-1, 1]) expect(slots.has(addDays(friday, delta))).toBe(true);
    }
    place(0);
    expect(counts).toEqual({ all: 360, ordered: 15, valid: 4, orderedValid: 1 });
  });

  it("未读到的原周五不能补零。留空和未安排的下一步不同", () => {
    const empty = { ...walk, appointments: [] };
    expect(previewFriday(base, empty).originalSeconds).toBeNull();
    expect(previewFriday(base, empty).stops).toEqual(["未核实原安排，请先刷新。"]);
    for (const kind of ["留空", "未安排"] as const) {
      const result = previewFriday(base, empty, kind);
      expect(result.originalSeconds).toBe(0);
      expect(result.stops[0]).toContain(kind);
      expect(result.sameMorning).toBe(false);
    }
  });

  it("午间结束不能再加，已有恢复或另存草稿不互相覆盖", () => {
    const [noon, evening] = walk.appointments;
    for (const status of ["completed", "skipped", "started", "unknown"] as const) {
      for (const rest of [[], [evening]]) {
        const items = [{ ...noon, status }, ...rest];
        const result = previewFriday(base, { ...walk, appointments: items });
        expect(result.stops.join()).toContain("不追加");
        expect(result.kept).toEqual(items);
      }
    }
    for (const relaxId of ["stretch", "ride"]) {
      const other = { ...evening, relaxId, id: "rest", start: "20:00", end: "20:20" };
      const existing = previewFriday(base, { ...walk, appointments: [noon, evening, other] });
      expect(existing.stops.join()).toContain("不替换");
      const draft = previewFriday(base, { ...walk, draft: [other] });
      expect(draft.kept).toEqual(walk.appointments);
      expect(draft.draft).toEqual([other]);
      expect(draft.sameMorning).toBe(false);
    }
  });

  it("晚间正念仍为原项。改期、换版、缩短晚间或错误借用恢复时段都须重核", () => {
    const [noon, evening] = walk.appointments;
    expect(previewFriday(base, walk, "留空").sameMorning).toBe(false);
    for (const change of [{ id: "reissued" }, { relaxId: "mindful" }, { templateHash: "old" }, { end: "19:25" }]) {
      const row = { ...evening, ...change };
      const day = previewFriday(base, { ...walk, appointments: [noon, row] });
      expect(day.kept[1]).toEqual(row);
      expect(day.sameMorning).toBe(false);
    }
    const original = new Map(base.original);
    original.delete("2026-11-07");
    original.set(friday, "D");
    const changed = previewFriday({ ...base, original }, walk);
    expect(changed.stops.join()).toContain("主课安排有变");
    expect(changed.pairs).toEqual([]);
    expect(previewFriday(base, { ...walk, gap: { start: "20:00", end: "20:20" } }).sameMorning).toBe(false);
    expect(() => previewFriday(base, { ...flex, date: "2026-11-04" })).toThrow(/日期/);
  });

  it("不能把上次核对、空白或照常当成选修许可，十八道原题逐条演练", () => {
    const original: ReadinessEvent = {
      schema: DAY_FORMAT, date: friday, id: "lunch", decision: "照常",
      symptoms: { pain: false, chest: false, dizzy: false },
    };
    expect(reviewEvening(base, null, [original]).next).toContain("当次原题");
    expect(reviewEvening(base, [], [original])).toEqual({ startable: false, next: "保留原周", notices: [] });
    expect(reviewEvening(base, [], [{ ...original, pending: true }]).next).toContain("待核");
    expect(reviewEvening(base, [], [{ ...original, allowedVariants: [] }]).next).toContain("待核");
    const stops = [];
    for (const q of base.spec.questions) {
      const result = reviewEvening(base, [q.id], [original]);
      expect(result.startable).toBe(false);
      if (result.next === "按原停练要求处理") {
        stops.push(q.id);
        expect(result.notices).toContain(q.notice);
      } else expect(result.next).toContain("不加选修");
    }
    expect(base.spec.questions).toHaveLength(18);
    expect(stops).toHaveLength(11);
    expect(stops).toContain("overtime");
    expect(reviewEvening(base, ["chest", "late", "tired", "overtime"], []).notices).toEqual(
      [base.spec.questions.find(q => q.id === "chest")!.notice]);
    expect(reviewEvening(base, ["calf"], []).notices.join()).toContain("尽快去医院");
    expect(() => reviewEvening(base, ["unknown"], [])).toThrow();
  });

  it.skipIf(!release)("读真实成品按四练规则重建邻课，保留手动项、已含热身和未重复计数的原表保持", () => {
    const result = auditFriday(release!);
    const { before, after, repeatedSeconds, bike, otherPostures } = result.neighbors;
    expect(before.warmup).toEqual(expect.arrayContaining(["前后摆腿", "空蹲", "臀桥"]));
    expect(before.manual).toEqual(["ytw"]);
    expect(after.manual).toEqual(["动感单车"]);
    expect(after.warmup).toEqual(["关节绕环"]);
    expect(bike).toEqual({ mode: "稳态", includesWarmup: true });
    expect(after.training.filter(s => s.name === "徒手深蹲" || s.name === "臀桥").map(s => s.sets)).toEqual([3, 3]);
    expect(repeatedSeconds).toEqual({ rest: 360, lower: 180, seated: 60 });
    expect(otherPostures).toEqual(["腘绳肌", "髋屈肌 · 跪姿弓步"]);
    expect(result).toMatchObject({ reviewOnly: true, publishable: false });
    expect(result.flex.publishable || result.walk.publishable).toBe(false);
    const t = { ...release!, rules: structuredClone(release!.rules) };
    t.rules!.readiness!.byProduct[product].warmups!.D.notes = [];
    expect(() => auditFriday(t)).toThrow("热身");
  });
});
