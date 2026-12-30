import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { closingName, figureSide, recoveryDrawing } from "../src/pages/recovery-figure.ts";

const root = new URL("../../../", import.meta.url);
const steps: { name: string; perSide: boolean; seconds: number }[] =
  JSON.parse(readFileSync(new URL("contracts/fixtures/data/rules.json", root), "utf8"))
    .readiness.byProduct["18-39岁-居家版"].stretches.rest.steps;
const positions = steps.flatMap(step => (step.perSide ? [1, 2] : [0]).map(side => ({ ...step, side })));

describe("恢复选修的离线图示", () => {
  it("17 个原位置共用 10 张图，收尾只切图，两处婴儿式用同一原件", () => {
    expect(positions).toHaveLength(17);
    expect(positions.reduce((n, p) => n + p.seconds, 0)).toBe(720);
    expect(positions.at(-1)).toMatchObject({ name: closingName, seconds: 240 });
    const drawings = positions.map(p => recoveryDrawing(p)!);
    expect(new Set(drawings).size).toBe(10);
    for (const [i, p] of positions.entries()) {
      expect(drawings[i].name).toBe(i === 16 ? "猫牛式" : p.name);
      expect(drawings[i].sided).toBe(p.perSide);
      expect(drawings[i].views[0]).toBe("侧面");
      expect(drawings[i].views[1]).toMatch(/^(正面|斜前方|背面|俯视（从上往下看）)$/);
      if (p.side === 2) expect(drawings[i]).toBe(drawings[i - 1]);
    }
    expect(recoveryDrawing(positions[16], true)).toBe(drawings[15]);
    expect(recoveryDrawing({ name: "婴儿式" })).toBe(drawings[15]);
  });

  it("替代、限制、未知名称或错误侧别均不借原图", () => {
    for (const p of positions) {
      expect(recoveryDrawing({ ...p, alternative: true })).toBeUndefined();
      expect(recoveryDrawing({ ...p, enabled: false })).toBeUndefined();
      for (const side of [-1, 0.5, 3, NaN, ...(p.perSide ? [] : [1, 2])]) {
        expect(recoveryDrawing({ name: p.name, side })).toBeUndefined();
      }
    }
    expect(recoveryDrawing({ name: closingName, alternative: true }, true)).toBeUndefined();
    for (const name of ["", "胸椎旋转", "站姿弓步", "椅坐四字", "收尾深呼吸", "猫牛式", "__proto__"]) {
      expect(recoveryDrawing({ name })).toBeUndefined();
    }
  });

  it("示例方向和本人侧别分开，俯视与正面准确", () => {
    const four = recoveryDrawing({ name: "臀肌 · 仰卧 4 字" })!;
    const thread = recoveryDrawing({ name: "胸椎旋转 · 穿针" })!;
    expect(four.hint).toMatch(/右踝搭左膝.*左大腿后侧/);
    expect(four.views[1]).toContain("俯视");
    expect(thread.hint).toMatch(/左手支撑.*右手.*右肩着地/);
    expect(thread.views[1]).toBe("正面");
    expect(figureSide(true, 1)).toContain("图仅示原例");
    expect(figureSide(true, 2)).toContain("图仅示原例，以本侧文字为准");
    expect(four.second).toMatch(/左踝搭右膝.*右大腿后侧/);
    expect(thread.second).toMatch(/右手支撑.*左手.*左肩着地/);
    expect(figureSide(false, 0)).toBe("不分侧");
  });

  it("逐点数据齐全，两个视角均含活动线段和静态支撑", () => {
    for (const step of steps) {
      const { tracks, frames, shapes } = recoveryDrawing(step)!;
      expect(tracks.every(row => [1, frames].includes(row.length) &&
        row.every(x => Number.isFinite(x) && x >= 0 && x <= 420))).toBe(true);
      expect(shapes.every(s => ["line", "circle", "ellipse", "polyline", "rect"].includes(s.kind)
        && s.coords.every(i => tracks[i] != null))).toBe(true);
      for (const right of [false, true]) {
        const lines = shapes.filter(s => s.kind === "polyline" && (tracks[s.coords[0]][0] > 210) === right);
        // 原侧面是五条折线，第二视角另有两条连接肩、髋的短线。
        expect(lines.length).toBe(right ? 7 : 5);
        expect(lines.some(line => line.coords.some(i => tracks[i].length === frames))).toBe(true);
      }
      expect(shapes.some(s => s.kind === "line" && !s.dash)).toBe(true);
    }
  });

  it("有模板时从已核三张 SVG 逐字节复验，两端不各自维护", ({ skip }) => {
    const cwd = fileURLToPath(root);
    const environment = process.env.YANGXIA_TEMPLATES;
    if (!environment) {
      try { execFileSync(process.execPath, ["scripts/templates-path.mjs"], { cwd, stdio: "ignore" }); }
      catch { skip(); return; }
    }
    const output = execFileSync("python3", ["-B", "scripts/recovery-figures.py"], { cwd, encoding: "utf8" });
    expect(output).toContain("10 张双视角示意图");
  });
});
