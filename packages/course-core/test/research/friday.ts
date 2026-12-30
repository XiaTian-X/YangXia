/**
 * 周五选修准入复核。只在隔离区读已发行规则和合成档案，不生成排课参数、处方或开始凭证。
 * node packages/course-core/test/research/friday.ts
 */
import {
  addDays, cardioMode, checkPlanCourse, decideReadiness, exportCourse, foldDay,
  type DayEvent, type TemplateBundle,
} from "../../src/index.ts";
import { loadTemplates } from "../../src/node.ts";
import { researchScope } from "./load.ts";
import { baseline, inspectDay, product } from "../elective-week.ts";
import { FIX, readJson } from "../helpers.ts";

type Example = Parameters<typeof inspectDay>[1];
type Source = ReturnType<typeof baseline>;
export const friday = "2026-11-06";
const week = 2;
const meals = [
  { id: "noon", relaxId: "lunch", start: "12:30", end: "12:45" },
  { id: "evening", relaxId: "walk", start: "19:10", end: "19:30" },
].map(slot => ({ ...slot, date: friday, kind: "recovery" as const, status: "planned" as const }));

export function fridayExample(candidate: Example["candidate"]): Example {
  return { date: friday, candidate, appointments: structuredClone(meals) };
}

// 仅为成品第 2 周做交叉核对，不能把候选挂到别的周次、换场地或改期后套用。
export function previewFriday(base: Source, original: Example, empty?: "留空" | "未安排") {
  const { policy, spec } = base;
  if (original.date !== friday || policy.start !== addDays(friday, -4) || policy.reduced ||
      policy.product !== product || policy.days.join() !== "A,B,C,D")
    throw Error("周次、段型、日期或主课目录不属于本次核对");
  const day = inspectDay(base, original);
  const { kept } = day;
  const stops: string[] = [];
  const expected = [0, 1, 3, 5].map(n => addDays(policy.start, n));
  if (day.originalIssue || expected.some((d, i) => base.original.get(d) !== policy.days[i]))
    stops.push("主课安排有变，回周课表核对前后主课。");
  if (kept.some(x => x.templateHash !== undefined && x.templateHash !== base.templateHash))
    stops.push("原活动版本变化，先核对原件。");
  if (original.draft !== undefined) stops.push("另有原日草稿，回周课表对照，不替换原件。");
  if (kept.length && empty) stops.push("留空与原活动同时出现，先核对原安排。");
  if (!kept.length) stops.push(empty === "留空" ? "本人选择了留空。" : empty === "未安排" ?
    "当天未安排活动，不能据此推断有空。" : "未核实原安排，请先刷新。");
  if (kept.some(x => x.status !== "planned"))
    stops.push("原时段已有进度或结果待核，回原手机查看，不追加。");
  if (kept.some(x => x.relaxId === "stretch" || x.relaxId === "ride"))
    stops.push("已选择原恢复项目，不替换、不叠加。");
  if (day.activityIssue) stops.push(day.activityIssue);
  if (kept.length && (kept.length !== meals.length || !meals.every(m =>
    kept.some(x => x.id === m.id && x.relaxId === m.relaxId && x.start === m.start && x.end === m.end && x.day === undefined))))
    stops.push("原活动与双散步样例不同，保留实际时段，不要求补排。");

  // 取原成品的预留下限，不能从安排推定实做、习惯达标或达到了某种强度。
  const listedSeconds = kept.map(x => spec.relax.find(r => r.id === x.relaxId)?.seconds);
  const { gap } = original;
  const isFlex = original.candidate === "flexibility";
  if (isFlex && !base.lowOnly) stops.push("不能核实原低强度时段。");
  if (gap && (isFlex ? gap.start !== "20:00" || gap.end !== "20:20" :
    gap.end > "18:30")) stops.push("只比较原恢复窗口或另核的餐前连续空档。");
  if (gap && kept.some(x => x.start && x.end && x.start < gap.end && x.end > gap.start))
    stops.push("时段重叠。");

  const pending = [
    ...(isFlex ? ["三站两坐整套用量", "四处转位、提前退出和独立离座", "完整实耗及低强度时段适用性"]
      : ["独立用途和周频次", "晚餐前可用净空与安全路线", "不看屏辨认两次换段和实际结束"]),
    "同日原活动、连续三日及跨周负荷",
  ];
  return {
    ...day, stops, pending,
    originalSeconds: (kept.length || empty) && listedSeconds.every(t => t !== undefined) ? listedSeconds.reduce((sum, t) => sum + t, 0) : null,
    // 仅说明原件是否复现上午的首次预选条件，和时段是否足够、是否可以发布无关。
    sameMorning: !stops.length,
  };
}

// 同日已答和正在查看说明都不能代替此次自答。临时选项不进入输出、日志或课程。
export function reviewEvening(base: Source, answers: string[] | null, facts: DayEvent[]) {
  const state = foldDay(friday, facts);
  const decision = answers === null ? null : decideReadiness(base.spec, answers);
  const held = state.starts.length || (state.allowedVariants && !state.allowedVariants.includes("")) ||
    state.blocked || state.decision !== "照常" || state.conflict ||
    state.pendingIds.length || state.medicalIds.length || state.recoveries.length || state.fallIds.length ||
    Object.values(state.symptoms).some(Boolean);
  const stopped = decision?.decision === "今天不练" || decision?.decision === "生病停练";
  const next = stopped ? "按原停练要求处理" : held ? "先处理已有的限制或待核记录"
    : !decision ? "核对当次原题" : decision.decision !== "照常" ? "按原调整，不加选修" : "保留原周";
  // 命中停练时只展示对应原题的处理，不能同时提示改做其他运动。
  const safety = base.spec.questions.filter(q => answers?.includes(q.id) &&
    (q.medical || q.symptom || q.recovery || q.outcome === "今天不练" || q.outcome === "生病停练"));
  const notices = safety.filter(q => q.id !== "overtime" || (safety.length === 1 && !held)).map(q => q.notice);
  return { next, notices, startable: false as const };
}

// 用已发布的原课重建两个邻日。只输出组件与对照，不向调用者交付课程。
function neighbors(t: TemplateBundle, base: Source) {
  const { plans, rules, manifest } = t;
  const { spec, policy } = base;
  if (!plans || !rules || !spec.warmups || !spec.stretches) throw Error("缺少原训练单、热身或整理");
  const fixture = readJson<Record<string, unknown>>(FIX + "profiles/ok-a18-home.json");
  const profile = {
    ...fixture, startDate: addDays(policy.start, -7),
    segments: [1, 2].map(n => ({ n: 1, type: "标准", week: n, start: addDays(policy.start, (n - 2) * 7), product })),
  };
  const training = { group: "after", keep: false } as const;
  const plan = plans.products[product];
  if (plan.phase !== "起始") throw Error("主课阶段与对照不符");
  const mode = cardioMode(rules, profile, { code: plan.code, phase: plan.phase }, 1, week, {});
  const bike = rules.cardio?.find(r => r.products.includes(plan.code) && r.weeks.includes(week) &&
    r.when === "always" && r.mode === mode?.mode);
  if (mode?.mode !== "稳态" || !bike?.quotes.some(q => q.text === "稳态 20 分钟") ||
      !spec.warmups.D?.notes.some(n => n.includes("单车自带 5 分钟热身段")))
    throw Error("周六单车与已含热身的依据变化，不能重复或省略");
  const rest = spec.stretches.rest?.steps;
  if (!rest || rest.length !== 10 || rest.some(s => !s.seconds || s.seconds <= 0) ||
      rest.reduce((sum, s) => sum + s.seconds! * (s.perSide ? 2 : 1), 0) !==
      spec.relax.find(r => r.id === "stretch")?.seconds) throw Error("原整轮分侧或共用段时长待核");
  // 仅前两项沿用同做法。其余三项的姿势不同，既不能套原量，也不能认定没有相同部位的负担。
  const sameForm = ["股四头肌", "小腿 · 弓步压墙"];
  const distinctForm = ["髋屈肌 · 跪姿弓步", "臀肌 · 仰卧 4 字", "腘绳肌"];
  const lower = rest.filter(s => sameForm.includes(s.name) || distinctForm.includes(s.name));
  if (lower.length !== 5 || new Set(lower.map(s => s.name)).size !== 5 || lower.some(s => !s.perSide || s.seconds !== 30))
    throw Error("五项原对照变化，不能沿用旧稿");
  const match = (key: string, name: string, text: string, both?: boolean) => {
    const step = spec.stretches![key].steps.find(s => s.name === name);
    return step && step.text === text && step.perSide === both;
  };
  const report = (key: "C" | "D") => {
    const result = exportCourse({ plans, rules, manifest, profile, week, day: key, training });
    const course = result.course;
    if (!course || result.issues.length || checkPlanCourse(course, plans, rules, manifest, profile, [], training).length)
      throw Error("原主课与训练单不一致");
    const warmup = spec.warmups![key]?.steps;
    const cooldown = spec.stretches![key]?.steps;
    if (!warmup?.length || !cooldown?.length) throw Error("邻课缺热身或收尾");
    return {
      title: course.name, warmup: warmup.map(s => s.name), manual: result.follow.map(s => s.name),
      training: course.blocks.flatMap(b => b.items.map(i => ({
        name: i.name, sets: b.kind === "circuit" ? b.rounds : i.sets, perSide: i.perSide ?? false,
        reps: i.reps, seconds: i.duration,
      }))),
      cooldown: cooldown.map(s => s.name),
    };
  };
  const repeated = rest.filter(s => ["C","D"].some(key => match(key, s.name, s.text, s.perSide)));
  const shared = (test: (n: string) => boolean) => repeated.filter(s => test(s.name))
    .reduce((sum, s) => sum + s.seconds! * (s.perSide ? 2 : 1), 0);
  return {
    before: report("C"), after: report("D"),
    bike: { mode: mode.mode, includesWarmup: true },
    // 统计原恢复表相同做法的保持时长，同一行即使两天命中也只加一次。绝非真实负荷的换算。
    repeatedSeconds: { rest: shared(() => true), lower: shared(n => lower.some(s => s.name === n)),
      seated: shared(n => sameForm.includes(n)) },
    otherPostures: repeated.filter(s => distinctForm.includes(s.name)).map(s => s.name),
  };
}

export function auditFriday(t: TemplateBundle) {
  const base = baseline(t);
  const flex = previewFriday(base, fridayExample("flexibility"));
  const walk = previewFriday(base, fridayExample("steady-walk"));
  if (!flex.sameMorning || !walk.sameMorning) throw Error("原周未复现，请核对原成品和日期");
  return {
    scope: researchScope, reviewOnly: true, publishable: false,
    product, week, date: friday, templateHash: t.templateHash,
    neighbors: neighbors(t, base), flex, walk,
  };
}

if (import.meta.main) console.log(JSON.stringify(auditFriday(await loadTemplates()), null, 2));
