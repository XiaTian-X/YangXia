import { describe, expect, it } from "vitest";
import { assessmentForm, buildAssessmentRecord, type TemplateBundle } from "../src/index.ts";
import { loadTemplates, templatesDir } from "../src/node.ts";
import { fixtureManifest, fixturePlans, fixtureReadProduct, fixtureRules } from "./helpers.ts";

const offline = { manifest: fixtureManifest(), plans: fixturePlans(), rules: fixtureRules(), readProduct: fixtureReadProduct };
const date = "2026-11-02";

function entry(t: TemplateBundle, product: string, opened = true) {
  const plan = t.plans!.products[product];
  const profile = {
    product, age: plan.age, venue: plan.venue, birth: plan.age === "a40" ? "1980-01" : "1996-01",
    body: "不记", startDate: date, segments: [{ n: 1, week: 1, product, start: date, phase: plan.phase }],
  };
  const bundle = { profile, timeZone: "Asia/Shanghai", reviewData: {}, assessments: [], docs: [], sessions: [], courses: [] };
  const form = assessmentForm(bundle, t, "入门", {
    now: new Date(date + "T08:00:00Z"), onboarding: true, entryTestMethods: opened,
  });
  if ("error" in form) throw new Error(form.error);
  return form;
}

describe("已开放的成人入门测试说明", () => {
  it("分项仅调整展示，未授权表单无做法，记录键、必填项和静蹲限制不变", () => {
    const product = "40-64岁-纯徒手版";
    const prior = entry(offline, product, false), opened = entry(offline, product);
    expect(prior.sections.some((s) => s.entryMethod)).toBe(false);
    const tests = opened.sections.filter((s) => s.entryMethod);
    expect(tests.map((s) => s.title)).toEqual(["俯卧撑测试", "靠墙静蹲测试"]);
    expect(tests.flatMap((s) => s.fields)).toEqual(prior.sections.find((s) => s.id === "tests")?.fields);
    expect(tests[1].fields[0].input).toMatchObject({ max: 30 });
    expect(tests[0].entryMethod).toMatchObject({ product, section: "开始前的一次性准备", excerpt: true });
    expect(tests[0].entryMethod!.text).toContain("做到还剩 1–2 次余力就停");
    const values = {
      base: 1, "tests.pushup-test.level": 2, "tests.pushup-test.value": 7,
      "tests.wallsit-test.value": 20, "tests.wallsit-test.depth": "同一深度",
    };
    expect(buildAssessmentRecord(opened, values, date)).toEqual(buildAssessmentRecord(prior, values, date));
  });

  it("缺少对应级别不借用其他级别，居家无静蹲，健身房无运动测试", () => {
    const name = "18-39岁-居家版";
    const plans = fixturePlans();
    const card = plans.products[name].cues!.pushup;
    card.levels = card.levels!.filter((v) => v.level !== 2);
    const sections = entry({ ...offline, plans }, name).sections.filter((s) => s.entryMethod);
    expect(sections).toHaveLength(1);
    const how = sections[0].entryMethod!.how;
    expect(how.some((v) => v.label.includes("第 2 级"))).toBe(false);
    expect(how.filter((v) => v.text === card.how)).toHaveLength(1);
    expect(entry(offline, "40-64岁-健身房版").sections.some((s) => s.entryMethod)).toBe(false);
  });

  it("当前发布物按同一成品逐项找到完整原文，不混入相邻条目、训练组数或另一年龄段的停止条件", async () => {
    if (!(await templatesDir())) return;
    const t = await loadTemplates();
    for (const [name, plan] of Object.entries(t.plans!.products)) {
      if (!["a18", "a40"].includes(plan.age) || !["home", "bw"].includes(plan.venue)) continue;
      const sections = entry(t, name).sections.filter((s) => s.entryMethod);
      expect(sections.map((s) => s.id)).toEqual(plan.venue === "bw" ? ["pushup-test", "wallsit-test"] : ["pushup-test"]);
      for (const { entryMethod: method } of sections) {
        expect(method, name).toMatchObject({ product: name, section: "开始前的一次性准备", excerpt: false });
        for (const text of method!.text.split("\n\n")) expect(t.readProduct(name)).toContain(text);
        expect(method!.text).not.toMatch(/照片|腰围|血压计|组 ×/);
      }
      const push = sections[0].entryMethod!;
      expect(push.how).toHaveLength(plan.ladders.pushup.length);
      expect(push.text.includes("还剩 1–2 次余力就停")).toBe(plan.age === "a40");
      expect(push.text.includes("再也做不出一个标准动作")).toBe(plan.age === "a18");
      if (plan.venue === "bw") {
        const wall = sections[1].entryMethod!.text;
        expect(wall).toMatch(/姿势快保持不住.*就停/);
        expect(wall).toContain("有高血压或没确认的，靠墙静蹲测试最多 30 秒");
        expect(wall).toContain("月末复测也一样");
      }
    }
  });
});
