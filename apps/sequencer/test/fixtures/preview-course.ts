// 只用仓内合成材料，从训练单生成当前部分，避免手写一份做法和节奏。
import { exportCourse, positionedFollow, validateCourse } from "@yangxia/course-core";
import { readFileSync } from "node:fs";

const read = (name: string) => JSON.parse(readFileSync(new URL("../../../../contracts/fixtures/" + name, import.meta.url), "utf8"));
const { manifest, plans, rules }: Pick<Parameters<typeof exportCourse>[0], "manifest" | "plans" | "rules"> = {
  manifest: read("manifest.json"), plans: read("data/plans.json"), rules: read("data/rules.json"),
};

export function previewCourses(day: "A" | "B" | "C" | "B+C", opts: { half?: boolean; training?: boolean; level?: number } = {}) {
  const product = day === "B" ? "18-39岁-纯徒手版" : "18-39岁-居家版";
  const profile = {
    ...read("profiles/ok-a18-home.json"), product, venue: manifest.products.find(p => p.name === product)!.venue,
    conditions: Object.fromEntries(Object.entries(rules.conditions).map(([k, v]) => [k, v.text])),
    choices: ["table-row", "door-row"],
    progress: day === "B" ? { "shoulder-tap": { level: opts.level ?? 2 } } : {},
    segments: ["2026-10-12", "2026-10-19"].map((start, i) => ({
      n: 1, type: day === "B+C" ? "减量" : "标准", week: i + 1, start, product,
    })),
  };
  const result = exportCourse({ plans, rules, manifest, profile, week: 2, day, half: opts.half,
    training: opts.training ? { keep: true, group: "training" } : undefined });
  if (!result.course) throw new Error(JSON.stringify(result.issues));
  const parts = result.parts ?? [result.course];
  return parts.map((c, i) => {
    c.source.offlineId = (i + 1).toString().padStart(32, "0");
    c.offlineFollow = positionedFollow(result.follow, parts, i)
      .filter(f => f.name !== "shoulder-tap")
      .map(({ at, name, reason }) => ({ at, name: manifest.exercises.find(e => e.id === name)?.short ?? name, reason }));
    const v = validateCourse(c);
    if (!v.course) throw new Error(JSON.stringify(v.issues));
    return v.course;
  });
}
