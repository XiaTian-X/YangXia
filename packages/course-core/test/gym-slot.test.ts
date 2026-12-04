import { describe, expect, it } from "vitest";
import {
  checkCourse, DAY_FORMAT, decideReadiness, exportCourse, queryExternalMoves, readinessFor, validateDayEvent,
  type Course, type ExportInput, type VariantRule,
} from "../src/index.ts";
import { fixtureManifest, fixturePlans, fixtureReadProduct, fixtureRules } from "./helpers.ts";
import { makeProfile } from "./sweep.ts";

const t = { manifest: fixtureManifest(), plans: fixturePlans(), rules: fixtureRules(), readProduct: fixtureReadProduct };
const gym = "18-39岁-健身房版";
const cases = [
  { variant: "swap-flat", day: "B", from: "gym-incline-press", to: "gym-flat-press", name: "哑铃平板卧推", missing: 3 },
  { variant: "swap-cable", day: "C", from: "gym-seated-row", to: "gym-low-cable-row", name: "龙门架低位划船", missing: 2 },
];

function input(product: string, type: string, week: number, day: string, variant: string) {
  const profile = makeProfile(t, product, t.plans.products[product], type, 2, week, true);
  return { ...t, profile, week, day, variant };
}
function rule(product: string, variant: string) {
  return readinessFor(t, product)!.variants.find(v => v.id === variant)!;
}
function errors(course: Course, i: ReturnType<typeof input>) {
  return checkCourse(course, i).filter(x => x.level === "error").map(x => x.path);
}

describe("成人健身房按原位替代", () => {
  it("两年龄段共 76 个适用位置，减量不补日，只有原位变化，每份均可照原文重算", () => {
    let count = 0;
    for (const base of [gym, "40-64岁-健身房版"]) for (const type of ["标准", "减量", "稳定"]) {
      const stable = type === "稳定", product = stable ? base + "（稳定期）" : base;
      for (let week = 1; week <= (stable ? 12 : 4); week++) for (const { day, variant, from, to, missing } of cases) {
        const i = input(product, type, week, day, variant);
        const r = exportCourse(i);
        if (type === "减量" && week === missing) {
          expect(r.course).toBeNull();
          continue;
        }
        expect(r.issues, product + type + week + day).toEqual([]);
        const ordinary = exportCourse({ ...i, variant: undefined }).course!;
        const c = r.course!;
        expect(c.id).not.toBe(ordinary.id);
        const old = ordinary.blocks.flatMap(b => b.items), next = c.blocks.flatMap(b => b.items);
        expect(old[1].exercise).toBe(from);
        expect(next.filter((_, j) => j !== 1)).toEqual(old.filter((_, j) => j !== 1));
        const v = rule(product, variant);
        expect(next[1]).toMatchObject({
          exercise: to, figure: to, mode: "reps", rest: 90,
          sets: !stable && week === 1 ? 2 : 3, reps: !stable && week <= 2 ? 12 : 10,
          cues: { breath: v.breathing },
        });
        expect(next[1].tempo).toEqual({ start: "up", up: 1, down: 2 });
        expect(next[1].quote).toEqual(expect.arrayContaining([v.prescription, v.breathing]));
        const issues = checkCourse(c, i);
        expect(issues.filter(x => x.level === "error" || x.path.startsWith("blocks[0].items[1]"))).toEqual([]);
        count++;
      }
    }
    expect(count).toBe(76);
  });

  it.each(cases)("$variant 不继承进度、放慢或顶停，不叠加半量、培训或其他版本", ({ variant, day, from, to }) => {
    const product = gym + "（稳定期）";
    const i = input(product, "稳定", 6, day, variant);
    i.profile.progress[from] = { reps: 12, weight: 15 };
    const rules = { ...i.rules, slowdown: [...i.rules.slowdown, { products: ["a18·gym"], weeks: [4], moves: [to], down: 3, circuits: false }] };
    const c = exportCourse({ ...i, rules }).course!;
    expect(c.blocks[0].items[1]).toMatchObject({ reps: 10, tempo: { down: 2 } });
    expect(exportCourse({ ...i, variant: undefined }).course!.blocks[0].items[1].reps).toBe(12);
    const start = input(gym, "标准", 2, day, variant);
    const patches: Partial<ExportInput>[] = [
      { day: "D" }, { day: day === "B" ? "C" : "B" }, { half: true },
      { training: { keep: true, group: "training" } }, { picks: { x: to } },
      { variant: variant + "+swap-row" },
    ];
    for (const patch of patches) expect(exportCourse({ ...start, ...patch }).course).toBeNull();
    const spec = readinessFor(t, gym)!;
    const allowed = decideReadiness(spec, [], day).variants;
    expect(allowed).toEqual(expect.arrayContaining([variant, day === "B" ? "swap-press" : "swap-row"]));
    expect(decideReadiness(spec, ["reluctant"], day).variants).not.toContain(variant);
    const event = { schema: DAY_FORMAT, id: "start", date: "2026-11-02", symptoms: { pain: false, dizzy: false, chest: false },
      decision: "照常", batchId: "batch", courseRecordId: "row", variant, half: false, part: 1, parts: 1 };
    expect(validateDayEvent(event)).not.toEqual([]);
    expect(validateDayEvent({ ...event, equipmentChecked: true })).toEqual([]);
  });

  it("缺题、错位、跨日借量、原句或用量不一致、缺卡缺图时不提供替代", () => {
    const i = input(gym, "标准", 2, "B", "swap-flat");
    const v = rule(gym, i.variant);
    const spec = readinessFor(t, gym)!;
    const patches: Partial<VariantRule>[] = [
      { order: 1 }, { from: "gym-chest-press" }, { to: "gym-low-cable-row" }, { toDay: "D", toOrder: 2 },
      { checks: undefined }, { checks: v.checks!.slice(1) }, { checks: [...v.checks!.slice(1), v.checks![1]] },
      { evidence: v.evidence.filter(q => q !== v.checks![0]) }, { prescription: "其他处方" },
      { breathing: "呼气，推起约 1 秒 → 吸气，下放约 3 秒。" },
      { byWeek: {} }, { byWeek: { 2: { ...v.byWeek![2], reps: 13 } } },
    ];
    for (const patch of patches) {
      const rules = { ...i.rules, readiness: { version: 1, byProduct: { [gym]: { ...spec, variants: [{ ...v, ...patch }] } } } };
      expect(exportCourse({ ...i, rules }).course).toBeNull();
    }
    const p = structuredClone(t.plans.products[gym]);
    const plans = { ...t.plans, products: { [gym]: p } };
    const rows = p.rows;
    const original = rows.find(r => r.day === "B" && r.order === 2 && r.weeks.includes(2) && r.segments.includes("标准"))!;
    p.rows = [...rows, { ...original, order: 6, moves: [v.to!] }];
    expect(exportCourse({ ...i, plans }).course).toBeNull();
    p.rows = rows;
    delete p.cues![v.to!];
    expect(exportCourse({ ...i, plans }).course).toBeNull();
    const manifest = structuredClone(t.manifest);
    manifest.exercises.find(e => e.id === v.to)!.figure = v.from!;
    expect(exportCourse({ ...i, manifest }).course).toBeNull();
  });

  it("删标记、改要领、改原文或缺示意的旧文件不能通过逐课核对", () => {
    const i = input(gym, "标准", 2, "C", "swap-cable");
    const c = exportCourse(i).course!;
    const paths = (change: (copy: Course) => void) => {
      const copy = structuredClone(c);
      change(copy);
      return errors(copy, i);
    };
    expect(paths(x => { delete x.source.variant; })).toContain("blocks[0].items[1].exercise");
    expect(paths(x => { x.blocks[0].items[1].name = "支撑划船"; })).toContain("blocks[0].items[1].name");
    expect(paths(x => { delete x.blocks[0].items[1].figure; })).toContain("blocks[0].items[1].figure");
    expect(paths(x => { x.blocks[0].items[1].cues!.how = "改变做法"; })).toContain("blocks[0].items[1].cues");
    expect(paths(x => { x.blocks[0].items[1].quote = ["其他原文"]; })).toContain("blocks[0].items[1].quote");
    const text = t.readProduct(gym)!.replaceAll(rule(gym, i.variant).checks![0], "");
    expect(checkCourse(c, { ...i, readProduct: () => text }).some(x => x.level === "error" && x.path === "source.variant")).toBe(true);
  });

  it.each(cases)("$name 和别名只查到对应成品的可用位置", ({ name, day, to }) => {
    const hit = queryExternalMoves(t, gym, name).find(r => r.moveId === to)!;
    expect(hit.status).toBe("已入库");
    expect(hit.locations).toMatchObject([{ product: gym, day, order: 2 }]);
    expect(queryExternalMoves(t, gym, hit.aliases[0]).some(r => r.moveId === to)).toBe(true);
    expect(queryExternalMoves(t, "18-39岁-居家版", name).some(r => r.moveId === to)).toBe(false);
  });
});
