import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { courseItems, usableClip, type MotionClip } from "../../packages/course-core/src/figure-motion.ts";
import { loadTemplates, templatesDir } from "../../packages/course-core/src/node.ts";
import { checkPlanCourse, exportCourse } from "../../packages/course-core/src/plan.ts";
import { sweepCases } from "../../packages/course-core/test/sweep.ts";
import { compareRoutes, guideExpectations, type Route } from "../motion-coverage-guides.ts";
import { complete, differences, frameErrors, pilot, previousEdition, scanSource, type Source } from "../motion-coverage-source.ts";
import { scanPreviews } from "../motion-coverage-preview.ts";
import { checkNewCourse } from "../motion-coverage-sweep.ts";
import approved from "../motion-coverage-approved.json" with { type: "json" };

it("无配套模板的完整检查退出待验，不能将零项枚举算成功", () => {
  const result = spawnSync(process.execPath, ["scripts/motion-coverage.ts", "--sweep", "--json"], {
    cwd: new URL("../../", import.meta.url),
    env: { ...process.env, YANGXIA_TEMPLATES: "scripts/test" }, encoding: "utf8",
  });
  expect(result.status, result.stderr).toBe(2);
  expect(JSON.parse(result.stdout)).toMatchObject({ status: "待验", sweep: "未运行", pending: [expect.stringContaining("模板")] });
}, 30_000);

it("摘要按键而非总数对比，互换、漏旧和新增都定位", () => {
  expect(differences({ a: "1", b: "2", c: "3" }, { a: "2", b: "1", d: "3" }))
    .toEqual(["a 应为 1 实为 2", "b 应为 2 实为 1", "c 应为 3 实为 缺失", "d 应为 未登记 实为 3"]);
});

it("实际取帧接受环接和末帧闭环，拒绝空段、越界起点及错出点", () => {
  const clip: MotionClip = {
    exercises: ["a"], frames: 20, w: 10, h: 15, dur: 3,
    phases: { up: [15, 10], down: [5, 10] }, lottie: { ip: 0, op: 21, w: 10, h: 15 },
  };
  expect(frameErrors("a", clip)).toEqual([]);
  for (const up of [[20, 1], [0, 0], [NaN, 6]] as [number, number][]) {
    expect(frameErrors("a", { ...clip, phases: { ...clip.phases, up } })).not.toEqual([]);
  }
  expect(frameErrors("a", { ...clip, lottie: { ip: 0, op: 20, w: 10, h: 15 } })).not.toEqual([]);
  expect(frameErrors("a", { ...clip, phases: undefined, hold: 20 })).not.toEqual([]);
  expect(frameErrors("a", { ...clip, phases: undefined, hold: 1, loop: true })).not.toEqual([]);
});

it("只读替代不借原图，保持姿势、分侧和分栏顺序不得变，重复映射也失败", () => {
  const row: Route = { scope: "rest", name: "猫牛式和婴儿式", panels: ["猫牛式", "婴儿式"], pack: "recovery", sided: false };
  const routes = new Map([["rest/" + row.name, row]]);
  expect(compareRoutes(routes, [row])).toEqual([]);
  for (const altered of [{ panels: [...row.panels].reverse() }, { hold: 0 }, { sided: true }, { name: "站姿猫牛式", scope: "standing" }]) {
    expect(compareRoutes(routes, [{ ...row, ...altered }])).not.toEqual([]);
  }
  expect(compareRoutes(routes, [row, row])).toEqual([expect.stringContaining("重复")]);
});

const src = await templatesDir() ? await loadTemplates() : null;
const source = src && complete(src) ? src : null;

// 普通无模板单测可核以上反例。交付必须另跑 check:motions，不能用这里的条件跳过代替。
describe.runIf(source)("配套模板技术核对", () => {
  const live = source as Source;
  const staticResult = live && scanSource(live);
  it("逐个成品、实际行、级、替代、说明、引用与片段字节对照核准表", () => {
    expect(staticResult.errors).toEqual([]);
    if (previousEdition(live.templateHash, staticResult.bindings)) {
      expect(staticResult.bindings["阅读图/wu-standing-cat"]).toBeUndefined();
      expect(previousEdition(live.templateHash, { ...staticResult.bindings, "阅读图/wu-standing-cat": "混入新件" })).toBe(false);
    } else expect(differences(approved, staticResult.bindings)).toEqual([]);
    expect(staticResult.positions.some(e => e.role === "主动禁显" && e.key.includes("table-row") && e.clip === null)).toBe(true);
    expect(staticResult.positions.some(e => e.role === "器材替代" && e.clip === "gym-flat-press")).toBe(true);
    expect(staticResult.positions.some(e => e.role === "不扩展试点" && e.key.includes("稳定期"))).toBe(true);
    expect(staticResult.positions.some(e => e.role === "第二侧仅文字" && e.key.includes("穿针"))).toBe(true);
    expect(staticResult.counts).toMatchObject({ autoLevels: 129, manualLevels: 8, wrapped: 63, holds: 3 });
    expect(complete({ ...live, motions: null })).toBe(false);
  });

  it("服务端和编排器对照相同原件，培训拆课、减量合练、半量与旧课分别定位", () => {
    const { checks, errors } = scanPreviews(live);
    expect(errors).toEqual([]);
    expect(checks.some(c => c.part === 2 && c.server === "dead-bug")).toBe(true);
    expect(checks.some(c => c.key.includes("B+C") && c.sequencer === "ytw")).toBe(true);
    expect(checks.some(c => c.key.endsWith("B/2/半量") && c.server === "shoulder-tap")).toBe(true);
    expect(checks.filter(c => c.key.includes("稳定期")).every(c => !c.server && !c.sequencer)).toBe(true);
  }, 30_000);

  it("练前示例只给指定成品原项，热身备注和随课项分开，稳定和另一侧不借原图", () => {
    const positions = staticResult.positions;
    const shoulders = positions.filter(r => r.preview === "preview/shoulder-tap");
    expect(shoulders).toHaveLength(2);
    expect(shoulders.every(r => r.role === "手动交替" && r.key.startsWith("18-39岁-纯徒手版/标准/") &&
      r.key.endsWith("/shoulder-tap/2/shoulder-tap") && r.clip === null)).toBe(true);
    const ytw = positions.filter(r => r.preview === "preview/ytw");
    expect(ytw.map(r => r.role).sort()).toEqual(["另做文字", "另做文字", "只读备注"].sort());
    expect(positions.filter(r => r.preview === "preview/dead-bug")).toHaveLength(2);
    expect(positions.some(r => (r.key.includes("稳定期") || r.role === "第二侧仅文字") && r.preview)).toBe(false);
    expect(positions.filter(r => r.still === 0).every(r => /\/(背阔肌|婴儿式)\/0$/.test(r.key))).toBe(true);
  });

  it("改级、条件禁显、仅改替代说明、同编号片段内容漂移仍会逐处报错", () => {
    const rules = structuredClone(live.rules);
    rules.motion!.levels[0].clip = rules.motion!.levels[0].clip + "#错";
    rules.motion!.hide = [];
    rules.readiness!.byProduct[pilot].stretches!.rest.notes.push("更改替代说明");
    const id = "squat";
    const clips = { ...live.motions.clips, [id]: { ...live.motions.clips[id], dur: 99 } };
    const changed = scanSource({ ...live, rules, motions: { ...live.motions, clips } });
    const diff = differences(approved, changed.bindings);
    expect(diff.some(x => x.startsWith("级别/"))).toBe(true);
    expect(diff.some(x => x.startsWith("引导/" + pilot + "/rest/rest"))).toBe(true);
    expect(diff.some(x => x.startsWith("片段/squat "))).toBe(true);
    expect(changed.errors.some(x => x.includes("禁显却映射"))).toBe(true);
    expect(changed.errors.some(x => x.includes("索引或字节不符"))).toBe(true);
  }, 30_000);

  it("真实动作按原训练单取图，旧课兼容警告仍不能放过新导出的漏图", () => {
    const c = sweepCases(live).next().value!;
    const course = exportCourse(c.input).course!;
    expect(checkNewCourse(live, staticResult.byItem, c, course).errors).toEqual([]);
    const item = courseItems(course).find(i => i.figure)!;
    const id = item.figure!;
    expect(usableClip(course, item, {})).toBeNull();
    expect(usableClip(course, item, { [id]: live.motions.clips["plank"] })).toBeNull();
    delete item.figure;
    const { plans, rules, manifest, profile, addOns, training } = c.input;
    const old = checkPlanCourse(course, plans, rules, manifest, profile, addOns, training);
    expect(old.some(i => i.level === "error")).toBe(false);
    expect(old.some(i => i.level === "warning" && i.path.endsWith(".figure"))).toBe(true);
    expect(checkNewCourse(live, staticResult.byItem, c, course).errors.join()).toContain("缺图");
    item.figure = id;
    const wronglyBound = new Map(staticResult.byItem);
    wronglyBound.set([c.product, item.exercise, item.name].join("/"), "同名另一级");
    expect(checkNewCourse(live, wronglyBound, c, course).errors.join()).toContain("同名另一级");
  });

  it("静姿仅单项原位，原表之外及未核站姿保留文字，肩点不变成自动片段", () => {
    const { routes, omitted } = guideExpectations(live);
    expect([...routes].filter(([, e]) => e.hold !== undefined).map(([k]) => k).sort())
      .toEqual(["cooldown/婴儿式", "cooldown/背阔肌", "rest/婴儿式", "rest/背阔肌"]);
    if (live.resolveImage("wu-standing-cat.svg")) expect(routes.get("standing/站姿猫牛式")?.panels).toEqual(["站姿猫牛式"]);
    else expect(omitted.get("standing/站姿猫牛式")).toBe("缺图待核");
    expect(routes.get("rest/猫牛式和婴儿式")?.panels).toEqual(["猫牛式", "婴儿式"]);
    expect(omitted.get("standing/站姿穿针")).toBe("缺图待核");
    expect(omitted.get("warmup/关节绕环")).toBe("按原卡仅文字");
    expect(staticResult.bindings["级别/a18·bw/shoulder-tap/2"]).toBe("手动/标准");
    expect(staticResult.bindings["片段归属/shoulder-tap"]).toBe("无自动片段");
  });
});
