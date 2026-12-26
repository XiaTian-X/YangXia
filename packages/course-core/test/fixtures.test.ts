// 离线样例和模板发布物一致：模板仓库在的时候核对（模板更新后忘了重新生成样例，这里会报）。
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { templatesDir } from "../src/node.ts";
import { consentIssues, riskVersion, safetySection } from "../src/consent.ts";
import { fixtureManifest, fixtureReadProduct, fixturePlans, fixtureRules, readJson, fixtureMotions } from "./helpers.ts";

const dir = await templatesDir();
const dist = dir ? join(dir, "dist", "data") : "";
const has = !!dir && existsSync(join(dist, "plans.json"));

it("成人十二份成品及离线提示立即呼救，旧风险确认不沿用，同场地换阶段无需重复确认", () => {
  const old:Record<string,string> = {
    "18-39岁-居家版":"R1-0v9ybyn","18-39岁-纯徒手版":"R1-0v9ybyn","18-39岁-健身房版":"R1-0zxyqby",
    "40-64岁-居家版":"R1-1qhixhx","40-64岁-纯徒手版":"R1-1io401o","40-64岁-健身房版":"R1-1conx4i",
  };
  const rules=fixtureRules().readiness!.byProduct;
  for(const [base,prior] of Object.entries(old)){
    const versions = [base,base+"（稳定期）"].map(name=>{
      const section=safetySection(fixtureReadProduct(name)!)!;
      expect(section,name).toContain("立即拨打 120");
      expect(section,name).toContain("不等症状缓解");
      expect(section,name).not.toMatch(/几分钟仍不缓解/);
      const spec=rules[name];
      for (const id of ["chest","illChest"]) {
        const q=spec.questions.find(q=>q.id===id)!;
        expect(q.notice).toContain("立即拨打 120");
        expect(q.notice).not.toContain("几分钟");
        expect(q.medical).toBe(true);
      }
      expect(spec.recovery).toContain("立即拨打 120");
      const version=riskVersion(section);
      const ctx={age:spec.age,managed:false,scope:"训练" as const,healthVersion:"H3-本机",riskVersion:version};
      const r={by:"本人" as const,via:"命令行" as const,date:"2026-12-01"};
      const issues=consentIssues([{...r,kind:"健康信息",version:ctx.healthVersion},{...r,kind:"风险告知",version:prior}],ctx,"出课");
      expect(issues.map(i=>i.code)).toEqual(["CONSENT_OUTDATED"]);
      return version;
    });
    expect(versions[0]).toEqual(versions[1]);
  }
});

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
