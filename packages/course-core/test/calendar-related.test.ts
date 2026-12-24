import { describe, expect, it } from "vitest";
import { formalProblem, type WeekRules } from "../src/calendar.ts";

const rules: WeekRules = {
  product: "18-39岁-居家版", start: "2026-12-14", days: ["A", "B", "C", "D"], target: 4, reduced: false,
  schedule: {
    fixed: false, standard: [1, 2, 4, 6], reduced: [], adjacent: [["A", "B"]], source: "合成测试",
    recoveries: [], manualBefore: {}, manualAfter: {}, trainingOptions: [], guideVariants: [], exclusiveGroups: [],
  },
};
const sunday = "2026-12-20", monday = "2026-12-21";

describe("改期按相邻两日的先后核对", () => {
  it.each([rules.start, "2026-12-16", monday])("训练周从 %s 起，周日全身循环和周一腿臀不能连排", start => {
    const entries = [[sunday, "D"], [monday, "A"]] as [string, string][];
    for (const rows of [entries, [...entries].reverse()]) {
      expect(formalProblem({ ...rules, start }, new Map(rows)))
        .toMatch(/2026-12-20.*2026-12-21.*需要间隔.*空日.*跳过/);
    }
  });
  it("允许的顺序按成品取，反向不放行，隔开一天可排", () => {
    const pair = (a: string, b: string) => new Map([[sunday, a], [monday, b]]);
    expect(formalProblem(rules, pair("A", "B"))).toBeNull();
    expect(formalProblem(rules, pair("B", "A"))).toContain("需要间隔");
    expect(formalProblem(rules, new Map([["2026-12-19", "D"], [monday, "A"]]))).toBeNull();
    expect(formalProblem({ ...rules, schedule: { ...rules.schedule, adjacent: [["D", "A"]] } }, pair("D", "A"))).toBeNull();
  });
});
