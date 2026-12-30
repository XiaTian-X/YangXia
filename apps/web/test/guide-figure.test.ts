import { describe, expect, it } from "vitest";
import { guideDrawing, hasGuideFigure, letterFrames, uniqueDrawing, validDrawing, type RecoveryDrawing } from "../src/pages/recovery-figure.ts";

import { readFileSync } from "node:fs";
import routes from "../../android/app/src/main/resources/guide-figures-index.json" with { type: "json" };

const spec = JSON.parse(readFileSync(new URL("../../../contracts/fixtures/data/rules.json", import.meta.url), "utf8"))
  .readiness.byProduct["18-39岁-居家版"];
type Step = { name: string; perSide?: boolean };
const items = (which: string, day: string): Step[] => spec[which][day].steps;
const preview = (scope: string, name: string) => guideDrawing(scope, name)!.panels[0];
const values = (art: RecoveryDrawing, shape: RecoveryDrawing["shapes"][number], frame: number) =>
  shape.coords.map(i => art.tracks[i][frame] ?? art.tracks[i][0]);

describe("原表位置与预览分开", () => {
  it("首例不默认镜像或计时，共用收尾没有固定图", () => {
    for (const name of ["臀肌 · 仰卧 4 字", "胸椎旋转 · 穿针", "股四头肌"]) {
      expect(hasGuideFigure("rest", name, 1)).toBe(true);
      expect(hasGuideFigure("rest", name, 2)).toBe(false);
      expect(hasGuideFigure("rest", name, 1, true)).toBe(false);
    }
    for (const name of ["背阔肌", "婴儿式"]) {
      expect(guideDrawing("rest", name, 0, true)?.hold).toBe(0);
      expect(hasGuideFigure("cooldown", name, 0, true)).toBe(true);
      expect(hasGuideFigure("rest", name, 1, true)).toBe(false);
    }
    expect(hasGuideFigure("rest", "猫牛式和婴儿式", 0, true)).toBe(false);
    expect(hasGuideFigure("rest", "猫牛式")).toBe(false);
    expect(hasGuideFigure("warmup", "猫牛式")).toBe(true);
  });
});

it("同一成品按原日、范围和每侧区分，不借用总时长", () => {
  const rest = items("stretches", "rest");
  const steps = rest.flatMap(s => s.perSide ? [1, 2].map(side => [s.name, side] as const) : [[s.name, 0] as const]);
  expect(steps.length).toBe(17);
  expect(steps.map(([n, side], i) => hasGuideFigure("rest", n, side, true) ? i + 1 : 0).filter(Boolean)).toEqual([11, 16]);
  expect(steps.filter(([n, side]) => !hasGuideFigure("rest", n, side)).map(([, s]) => s)).toEqual(Array(7).fill(2));
  expect(guideDrawing("rest", "猫牛式和婴儿式")?.panels[1]).toBe(preview("rest", "婴儿式"));
  expect(preview("warmup", "猫牛式")).toBe(guideDrawing("rest", "猫牛式和婴儿式")?.panels[0]);
  for (const day of "ABCD") {
    const warm = items("warmups", day);
    expect(warm.filter(s => hasGuideFigure("warmup", s.name)).length).toBe(day === "D" ? 0 : 7);
    for (const s of items("stretches", day)) {
      expect(hasGuideFigure("cooldown", s.name)).toBe(s.name !== "收尾深呼吸");
      expect(hasGuideFigure("cooldown", s.name, 1)).toBe(!!s.perSide);
      expect(hasGuideFigure("cooldown", s.name, 2)).toBe(false);
    }
  }
  expect(hasGuideFigure("warmup", "侧向摆腿")).toBe(true);
  expect(hasGuideFigure("warmup", "空手肩外旋")).toBe(true);
  expect(hasGuideFigure("rest", "手腕")).toBe(false);
  expect(hasGuideFigure("cooldown", "猫牛式和婴儿式")).toBe(false);
  for (const side of [-1, 0.5, NaN, 2, 3]) expect(hasGuideFigure("rest", "股四头肌", side)).toBe(false);
  for (const name of ["", "站姿弓步", "站姿穿针", "猫牛式", "背阔肌", "__proto__"]) {
    expect(hasGuideFigure("standing", name)).toBe(false);
  }
});

it("分区与实际姿势唯一匹配，未知图、双份或损坏图绝不取首项", () => {
  expect(new Set(routes.map(r => r.scope + "/" + r.name)).size).toBe(routes.length);
  const unique = new Set<RecoveryDrawing>();
  for (const r of routes) {
    const guide = guideDrawing(r.scope, r.name)!;
    expect(guide.panels.map(p => p.name)).toEqual(r.panels);
    expect(hasGuideFigure(r.scope, r.name, 0, true)).toBe(r.hold === 0);
    for (const art of guide.panels) {
      unique.add(art);
      expect(validDrawing(art)).toBe(true);
      expect(uniqueDrawing([art, art], art.name)).toBeUndefined();
      expect(uniqueDrawing([], art.name)).toBeUndefined();
      expect(uniqueDrawing([{ ...art, tracks: [[NaN]] }], art.name)).toBeUndefined();
      expect(validDrawing({ ...art, views: ["侧面"] })).toBe(false);
      expect(validDrawing({ ...art, shapes: [{ kind: "line", coords: [0, -1, 0, 0] }] })).toBe(false);
      expect(validDrawing({ ...art, shapes: [{ kind: "script", coords: [] }] })).toBe(false);
    }
  }
  expect(unique.size).toBe(27);
});

it("站姿猫牛式单独显示，双手双脚的支撑端点在两栏不漂移", () => {
  const cat = preview("standing", "站姿猫牛式");
  expect(cat.frames).toBe(59);
  expect(cat.views).toEqual(["侧面", "斜前方"]);
  expect(hasGuideFigure("standing", cat.name, 0, true)).toBe(false);
  expect(hasGuideFigure("warmup", cat.name)).toBe(false);
  expect(hasGuideFigure("rest", cat.name)).toBe(false);
  for (const half of [0, 1]) {
    const lines = cat.shapes.filter(s => s.kind === "polyline" &&
      Math.floor(cat.tracks[s.coords[0]][0] / 210) === half && s.coords.length >= 6);
    expect(lines.length).toBe(5);
    const limbs = [lines[0], lines[1], ...lines.slice(-2)];
    for (const limb of limbs) for (const c of limb.coords.slice(-2)) {
      expect(new Set(cat.tracks[c]).size).toBe(1);
    }
    expect(lines[2].coords.some(c => cat.tracks[c].length > 1)).toBe(true);
  }
});

it("手腕特写朝向相反且不拆时长，肩绕环和颈部不留脚注叉线", () => {
  const wrist = guideDrawing("cooldown", "手腕")!.panels;
  expect(wrist.map(a => a.name)).toEqual(["先让指尖朝前", "适应了：指尖朝向膝盖"]);
  expect(hasGuideFigure("cooldown", "手腕", 0, true)).toBe(false);
  for (const [i, art] of wrist.entries()) {
    const arrow = values(art, art.shapes.find(s => s.kind === "polygon")!, 0);
    expect(Math.sign(arrow[0] - arrow[2])).toBe(i ? -1 : 1);
    expect(art.shapes.filter(s => s.kind === "rect" && s.rx)).toHaveLength(2);
  }
  for (const key of ["颈部侧屈", "肩绕环"]) {
    expect(preview("warmup", key).shapes.some(s => s.stroke === 0xe11d48 || s.fill === 0xe11d48)).toBe(false);
  }
});

it("双栏只提取两个正确视角，逐帧核头与肢体在本栏，三个字母各自可定位", () => {
  for (const key of ["dead-bug", "shoulder-tap", "ytw", "世界最伟大的拉伸"]) {
    const art = preview(key === "世界最伟大的拉伸" ? "warmup" : "preview", key);
    expect(art.large).toBe(true);
    expect(hasGuideFigure("preview", key, 0, true)).toBe(false);
    const heads = art.shapes.filter(s => s.kind === "circle" && s.stroke);
    expect(heads).toHaveLength(2);
    for (let t = 0; t < art.frames; t++) {
      expect(heads.map(s => Math.floor(values(art, s, t)[0] / 420))).toEqual([0, 1]);
      const lines = art.shapes.filter(s => s.kind === "polyline");
      for (const [i, line] of lines.entries()) {
        const points = values(art, line, t);
        expect(points.every((v, j) => j % 2 ? v >= 32 && v <= 266 : Math.floor(v / 420) === (i < 5 ? 0 : 1))).toBe(true);
      }
    }
  }
  const ytw = preview("preview", "ytw");
  const arm = ytw.shapes.filter(s => s.kind === "polyline").at(-1)!;
  const [y, t, w] = letterFrames.map(f => values(ytw, arm, f));
  expect(y[5]).toBeLessThan(y[3]);
  expect(t[5]).toBe(t[3]);
  expect(w[3]).toBeGreaterThan(Math.max(w[1], w[5]));
});

it("保持图只接受已核第 0 帧，换成仍在帧轴内的第 23 帧时只撤静姿", () => {
  for (const route of routes.filter(r => r.hold === 0)) {
    const { scope, name } = route;
    const original = route.hold;
    try {
      for (const other of [1, 23, 40, -1, undefined]) {
        route.hold = other;
        expect(guideDrawing(scope, name, 0, true)).toBeUndefined();
        expect(hasGuideFigure(scope, name, 0)).toBe(true);
      }
    } finally {
      route.hold = original;
    }
    expect(guideDrawing(scope, name, 0, true)?.hold).toBe(0);
  }
});

it("收尾中任一原图失效时不借另一幅占位，独立背阔肌照旧", () => {
  const current = () => guideDrawing("rest", "猫牛式和婴儿式");
  const pair = current()!.panels;
  for (const panel of pair) {
    const original = panel.frames;
    try {
      panel.frames = 0;
      expect(current()).toBeUndefined();
      expect(hasGuideFigure("rest", "背阔肌")).toBe(true);
    } finally {
      panel.frames = original;
    }
  }
  expect(current()!.panels.map(p => p.name)).toEqual(["猫牛式", "婴儿式"]);
});
