// 沿用真实导出的合成输入（含不同条件和培训拆分）。正式课程检查允许旧课漏图，
// 这里对新生成的每个位置另按受控训练单核图，包括同一动作的不同级和临时器材替代。
import { courseItems, motionAt, usableClip } from "../packages/course-core/src/figure-motion.ts";
import { checkPlanCourse, exportCourse } from "../packages/course-core/src/plan.ts";
import { buildTimeline } from "../packages/course-core/src/timeline.ts";
import type { Course } from "../packages/course-core/src/types.ts";
import { expectedSlotSwaps, outputErrors, sweepCases, type SweepCase } from "../packages/course-core/test/sweep.ts";
import type { Source } from "./motion-coverage-source.ts";

export function checkNewCourse(src: Source, byItem: Map<string, string>, c: SweepCase, course: Course) {
  const { plans, rules, manifest, profile, addOns, training } = c.input;
  const errors = checkPlanCourse(course, plans, rules, manifest, profile, addOns, training)
    .filter(i => i.level === "error" || i.path.endsWith(".figure"))
    .map(i => i.path + " " + i.message);
  const { clips } = src.motions;
  const { variant } = course.source;
  const expected = new Map<number, string>();
  if (course.source.product !== c.product) errors.push("成品不符");
  for (const manual of [course.coaching?.manualStand, course.coaching?.manualAlternate]) {
    if (manual && "figure" in manual) errors.push(manual.exercise + " 手动项误配随拍图");
  }
  courseItems(course).forEach((item, i) => {
    const { exercise, name, figure } = item;
    const position = [course.coaching?.part?.n ?? 1, i + 1, exercise].join("/");
    if ((exercise === "table-row" && plans.products[c.product].code === "a13·bw") || exercise === "dead-bug") {
      if (figure !== undefined || usableClip(course, item, clips)) errors.push(position + " 禁显却带图 " + figure);
      return;
    }
    const wanted = byItem.get([c.product, variant, exercise].join("/")) ??
      byItem.get([c.product, exercise, name].join("/"));
    if (!wanted || wanted !== figure || !usableClip(course, item, clips))
      errors.push(position + " 应为 " + (wanted ?? "未登记") + " 实为 " + (figure ?? "缺图"));
    else expected.set(i, figure);
  });
  return { errors, expected };
}

// 同一动作、节奏和侧别的时序只抽一次实际课程。所有课（包括所有部分）的字段逐项核对。
function sampleTimeline(src: Source, course: Course, expected: Map<number, string>, sampled: Set<string>) {
  const entries = courseItems(course).map(i => JSON.stringify([i.exercise, i.figure, i.mode, i.tempo, i.perSide]));
  if (entries.every(k => sampled.has(k))) return [];
  const timeline = buildTimeline(course);
  const errors: string[] = [];
  const visited = new Set<number>();
  for (const s of timeline.motion) {
    if (s.kind !== "phase" && s.kind !== "timed") continue;
    const id = expected.get(s.itemIndex);
    const sample = motionAt(timeline, course, src.motions.clips, (s.start + s.end) / 2);
    if (id !== sample?.clip || (sample && sample.itemIndex !== s.itemIndex))
      errors.push("时间轴位置 " + (s.itemIndex + 1) + " 应为 " + (id ?? "隐藏") + " 实为 " + (sample?.clip ?? "未显示"));
    visited.add(s.itemIndex);
  }
  for (const [i, id] of expected) if (!visited.has(i)) errors.push(id + " 缺随课片段");
  entries.forEach(k => sampled.add(k));
  return errors;
}

export function sweep(src: Source, byItem: Map<string, string>) {
  const counts = { inputs: 0, parts: 0, split: 0, text: 0, variants: 0, variantText: 0, unavailable: 0, items: 0 };
  const sampled = new Set<string>();
  const seen = new Set<string>();
  const errors: string[] = [];
  const inputs = new Set<string>();
  function check(c: SweepCase, r: ReturnType<typeof exportCourse>, variant?: string) {
    const key = variant ? c.key + "/" + variant : c.key;
    const parts = r.parts ?? (r.course ? [r.course] : []);
    if (variant) counts.variants += parts.length;
    else if (!parts.length) counts.text++;
    else if (parts.length > 1) counts.split++;
    counts.parts += parts.length;
    for (const part of parts) {
      const { errors: faults, expected } = checkNewCourse(src, byItem, c, part);
      if (!faults.length) faults.push(...sampleTimeline(src, part, expected, sampled));
      for (const fault of faults) errors.push(key + " " + fault);
      for (const id of expected.values()) seen.add(id);
      counts.items += expected.size;
    }
  }
  for (const c of sweepCases(src)) {
    counts.inputs++;
    if (inputs.has(c.key)) errors.push(c.key + " 重复输入");
    inputs.add(c.key);
    const result = exportCourse(c.input);
    for (const err of outputErrors(c, result)) errors.push(c.key + " " + err);
    check(c, result);
    if (c.variant !== "默认") continue;
    const required = new Set(expectedSlotSwaps(c));
    for (const v of src.rules.readiness!.byProduct[c.product].variants ?? []) {
      if (v.day && v.day !== c.input.day) continue;
      const r = exportCourse({ ...c.input, variant: v.id });
      const faults = r.issues.filter(i => i.level === "error");
      if (!r.course && faults.length && faults.every(i => i.path === "variant")) { counts.unavailable++; continue; }
      if (!r.course && r.follow.length && !faults.length) { counts.variantText++; continue; }
      if (!r.course || r.course.source.variant !== v.id || r.course.id === result.course?.id || faults.length) {
        errors.push(c.key + "/" + v.id + " 调整版未正确生成");
        continue;
      }
      required.delete(v.id);
      check(c, r, v.id);
    }
    for (const id of required) errors.push(c.key + " 缺少原位替代 " + id);
  }
  if (!counts.inputs || !counts.parts || !counts.split || !counts.variants) errors.push("导出、拆课或变体枚举为空");
  for (const id of Object.keys(src.motions.clips)) if (!seen.has(id)) errors.push("实际导出未取到 " + id);
  return { ...counts, clips: seen.size, sampled: sampled.size, errors };
}
