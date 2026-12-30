import type { ReadinessSpec } from "./day.ts";

/** 同一份非训练日主动恢复。选修只改变选择及归属，不单独生成处方。 */
export interface FridayRecoverySpec {
  id: "full-stretch";
  relaxId: "stretch";
  week: 2;
  isoDay: 5;
  start: "20:00";
  end: "20:20";
  seconds: 720;
}

const steps = [
  "股四头肌", "腘绳肌", "臀肌 · 仰卧 4 字", "髋屈肌 · 跪姿弓步", "小腿 · 弓步压墙",
  "背阔肌", "二头 · 墙面", "胸椎旋转 · 穿针", "婴儿式", "猫牛式和婴儿式",
];
const present = (s: unknown) => typeof s === "string" && s.trim().length > 0;

/** 旧规则、只有活动名、同名课后整理或替代项不完整时都不出选修。 */
export function hasFridayRecovery(spec: ReadinessSpec, week: number) {
  const plan = spec.schedule;
  const rule = plan?.fridayRecovery;
  if (!plan || !rule || spec.age !== "a18" || spec.venue !== "home" || week !== 2 ||
      rule.id !== "full-stretch" || rule.relaxId !== "stretch" || rule.week !== week || rule.isoDay !== 5 ||
      rule.start !== "20:00" || rule.end !== "20:20" || rule.seconds !== 720 ||
      !plan.recoveries?.includes("stretch") || plan.trainingOptions?.some(o => o.id === "stretch") ||
      !plan.exclusiveGroups?.some(g => g.includes("stretch") && g.includes("ride"))) return false;
  const original = spec.relax?.filter(r => r.id === rule.relaxId);
  const rest = spec.stretches?.rest;
  if (original?.length !== 1 || original[0].seconds !== rule.seconds || !present(rest?.source) ||
      !rest || !Array.isArray(rest.notes) || !rest.notes.every(present) ||
      !rest.notes.some(t => t.includes("不憋气")) || !rest.notes.some(t => t.includes("不疼")) ||
      !rest.notes.some(t => t.includes("换站姿版")) ||
      !Array.isArray(rest.steps) || rest.steps.length !== steps.length) return false;
  return steps.every((name, i) => {
    const step = rest.steps[i];
    return step?.name === name && present(step.text) && present(step.breathing) &&
      step.perSide === (i < 5 || i === 6 || i === 7) &&
      step.seconds === (i === 9 ? 240 : 30) &&
      (i !== 2 && i !== 7 || present(step.sideLabel)) &&
      (i !== 9 || step.text.includes("自行换项"));
  });
}
