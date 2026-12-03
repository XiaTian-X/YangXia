// 离线样例和模板发布物一致：模板仓库在的时候核对（模板更新后忘了重新生成样例，这里会报）。
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { templatesDir } from "../src/node.ts";
import { safetySection } from "../src/consent.ts";
import { fixtureManifest, fixtureReadProduct, fixturePlans, fixtureRules, readJson, fixtureMotions } from "./helpers.ts";

const dir = await templatesDir();
const dist = dir ? join(dir, "dist", "data") : "";
const has = !!dir && existsSync(join(dist, "plans.json"));

describe.skipIf(!has)("离线样例和模板 dist/data 一致（不一致就运行 node packages/course-core/test/make-fixtures.ts）", () => {
  it("规则参数一样", () => expect(fixtureRules()).toEqual(readJson(join(dist, "rules.json"))));
  it("逐份保留安全须知原文，节选标记不影响告知版本", () => {
    const root = join(dist, "..");
    const manifest = readJson<{ products: { name: string; phase?: string }[] }>(join(root, "manifest.json"));
    expect(fixtureManifest().products.map(p => p.name)).toEqual(manifest.products.map(p => p.name));
    for (const p of manifest.products) {
      const original = safetySection(readFileSync(join(root, p.name + ".md"), "utf8"));
      if (p.phase !== "附册") expect(original, p.name).not.toBeNull();
      const sample = fixtureReadProduct(p.name);
      expect(sample, p.name).not.toBeNull();
      expect(safetySection(sample!), p.name).toEqual(original);
    }
  });
  it("样例里的训练单和模板的一样", () => {
    const full = readJson<{ version: string; products: Record<string, unknown> }>(join(dist, "plans.json"));
    const fix = fixturePlans();
    expect(fix).toEqual(full);
  });
  it("样例里的动图片段和模板的一样", () => {
    const full = readJson<MotionsData>(join(dist, "motions.json"));
    const fix = fixtureMotions();
    expect(fix.version).toBe(full.version);
    for (const [id, clip] of Object.entries(fix.clips)) expect(clip, id).toEqual(full.clips[id]);
  });
});

import { MOTIONS_FORMAT, type MotionsData } from "../src/figure-motion.ts";
import { MANIFEST_FORMAT } from "../src/manifest.ts";
import { PLANS_FORMAT, RULES_FORMAT } from "../src/plan.ts";
import { CONTRACTS } from "./helpers.ts";

describe("contracts/templates.json 写的格式号和代码一致", () => {
  const c = readJson<{ manifestFormat: string; data: { file: string; format: string; optional?: boolean }[] }>(join(CONTRACTS, "templates.json"));
  it("manifest", () => expect(c.manifestFormat).toBe(MANIFEST_FORMAT));
  it("必需的：训练单、规则参数", () => expect(c.data.filter((d) => !d.optional).map((d) => d.format).sort()).toEqual([PLANS_FORMAT, RULES_FORMAT].sort()));
  it("可选的：动作示意动图", () => expect(c.data.filter((d) => d.optional).map((d) => d.format)).toEqual([MOTIONS_FORMAT]));
});
