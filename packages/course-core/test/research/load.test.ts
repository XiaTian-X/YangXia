import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import { loadTemplates } from "../../src/node.ts";
import { addDays, type TemplateBundle } from "../../src/index.ts";
import { fixtureManifest, fixtureMotions, fixturePlans, fixtureReadProduct, fixtureRules } from "../helpers.ts";
import { auditWeek, baseline, wednesday } from "../elective-week.ts";
import { rolling, stretchComparison, type Observation } from "./load.ts";

const t: TemplateBundle = { manifest: fixtureManifest(), plans: fixturePlans(), rules: fixtureRules(), motions: fixtureMotions(),
  templateHash: "fixture", motionHashes: {}, readProduct: fixtureReadProduct };

describe("居家第 2 周的隔离核对", () => {
  it("同名下肢动作只算原表保持，不拿另一部分填补换位，也不把漏项当零", () => {
    const { policy, spec } = baseline(t);
    const compare = () => stretchComparison(copy, policy.days);
    const copy = structuredClone(spec);
    const c = compare();
    expect([c.lower, c.remaining, c.rest, c.afterTotal]).toEqual([300, 420, 720, 320]);
    expect(c.after.map(a => a.byMove.reduce((n, s) => n + s, 0))).toEqual([200, 0, 0, 120]);
    copy.stretches!.A.steps[0].name += "待核";
    expect(compare).toThrow(/重新核对/);
    copy.stretches!.rest.steps[0].perSide = false;
    expect(compare).toThrow(/另一侧/);
    copy.stretches!.rest.steps[0].seconds = NaN;
    expect(compare).toThrow(/不明/);
  });

  it("七个窗口从原日期分别计算。预留、补传、未知、分侧与走路分开，迟传重试不重复", () => {
    const record: Observation = { id: "actual", date: wednesday, status: "partial", seconds: { right: 9, left: 1 } };
    const planned: Observation = { id: "actual", date: wednesday, status: "planned" };
    const first = addDays(wednesday, -6), last = addDays(wednesday, 6);
    const windows = rolling(wednesday, new Set([wednesday]), [
      planned, record, { ...record, seconds: { left: 1, right: 9 } }, planned,
      { id: "before", date: first, status: "complete", seconds: { left: 7 } },
      { id: "future", date: last, status: "planned" },
      { id: "other", date: wednesday, status: "unknown", seconds: { walk: 6 } },
    ]);
    expect(windows).toHaveLength(7);
    expect(windows[0]).toMatchObject({ from: "2026-10-29", to: wednesday, known: { right: 9, left: 8, walk: 6 } });
    expect(windows[6]).toMatchObject({ from: wednesday, to: "2026-11-10", planned: ["future"] });
    for (const [i, w] of windows.entries()) {
      expect(w.known).toEqual({ right: 9, left: i ? 1 : 8, walk: 6 });
      expect(w.pending).toEqual(["actual", "other"]);
      expect(w.unverifiedDates).toHaveLength(6);
      if (i < 6) expect(w.planned).toEqual([]);
    }
  });

  it("同号冲突、错日、无效实际量和写成已做的预留要核对", () => {
    const a: Observation = { id: "a", date: wednesday, status: "complete", seconds: { left: 8 } };
    const check = (patch: Partial<Observation>) => rolling(wednesday, new Set(), [a, { ...a, ...patch }]);
    expect(() => check({ date: "2026-11-05" })).toThrow(/不同日期/);
    expect(() => check({ status: "partial" })).toThrow(/冲突/);
    expect(() => check({ seconds: { left: 2 } })).toThrow(/冲突/);
    expect(() => check({ id: "b", seconds: { walk: 0 } })).toThrow(/实际量/);
    expect(() => check({ status: "planned" })).toThrow(/分开/);
    expect(() => check({ date: "2026-11-31" })).toThrow(/原日期/);
  });

  it("独立研究文件不能改旧课或开启选修，将相同内容混入原规则会改变旧摘要", async () => {
    const root = mkdtempSync(join(tmpdir(), "yangxia-isolated-"));
    try {
      const dist = join(root, "dist"), data = join(dist, "data");
      mkdirSync(data, { recursive: true });
      writeFileSync(join(dist, "manifest.json"), JSON.stringify(t.manifest));
      for (const k of ["plans", "rules", "motions"] as const)
        writeFileSync(join(data, k + ".json"), JSON.stringify(t[k]));
      const before = auditWeek(await loadTemplates(root));
      const sidecar = join(data, "trial-only.json");
      for (const raw of ["{", JSON.stringify({ approved: true, name: "下肢灵活性" })]) {
        writeFileSync(sidecar, raw);
        expect(auditWeek(await loadTemplates(root))).toEqual(before);
      }
      writeFileSync(join(data, "rules.json"), JSON.stringify({ ...t.rules, trialOnly: true }));
      expect((await loadTemplates(root)).templateHash).not.toBe(before.templateHash);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
