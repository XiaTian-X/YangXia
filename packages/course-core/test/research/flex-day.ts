/**
 * 居家起始标准段第 2 周的只读核定。只接收原周的排课事实，没有新课或修改日历的入口。
 * 20:00–20:20 来自成品「非训练日」的恢复时段，只用于查冲突，不代表新课需要 20 分钟。
 * node packages/course-core/test/research/flex-day.ts
 */
import { isDeepStrictEqual } from "node:util";
import { addDays, clockMinutes, formalProblem, isCalendarDate, timelineProblem, weekday,
  type TemplateBundle, type TimedEntry } from "../../src/index.ts";
import { loadTemplates } from "../../src/node.ts";
import { baseline, product, start, wednesday } from "../elective-week.ts";
import { stretchComparison, rolling, researchScope } from "./load.ts";
import { fixtureReadProduct, fixtureRules } from "../helpers.ts";

type Activity = TimedEntry & { activityState?: "skipped" | "started"; completed?: boolean };

interface OriginalDay {
  weekStart: string;
  formal: ReadonlyMap<string, string>;
  date: string;
  activities: readonly Activity[];
  drafts: readonly TimedEntry[];
}

const recoveryWindow = { start: "20:00", end: "20:20" };
const meals = ["lunch", "walk", "mindful"];

export function checkFlexPlacement(t: TemplateBundle, current: OriginalDay) {
  const { policy, spec } = baseline(t);
  if (policy.days.join() !== "A,B,C,D" || policy.schedule.standard.join() !== "1,2,4,6")
    throw Error("原主课顺序已变，重新核对组合");
  const { weekStart, formal, activities, drafts, date } = current;
  if (!isCalendarDate(weekStart) || !isCalendarDate(date) ||
      [...formal.keys()].some(day => !isCalendarDate(day))) throw Error("请先核对原周和档案当地日期");
  const matchesDate = weekday(weekStart) === 1 && addDays(weekStart, 2) === date;
  const required = new Map(policy.schedule.standard.map((n, i) => [addDays(weekStart, n - 1), policy.days[i]]));
  const mainIssue = formalProblem({ ...policy, start: weekStart }, formal);
  const different = [...required].filter(([day, key]) => formal.get(day) !== key).map(([day]) => day);
  const calendarMatches = matchesDate && !different.length && !mainIssue && !formal.has(date);
  // 两个方向不翻转。三天里还要包含从周一开始的组合，四天须单列。
  const [a, b, c] = policy.days;
  const x = "flexibility";
  const runs = [[b, x], [x, c], [a, b, x], [b, x, c], [a, b, x, c]];

  const checkItems = (rows: readonly TimedEntry[]) => {
    if (rows.some(r => r.date !== date || r.kind !== "recovery" || r.day !== undefined ||
        (r.templateHash !== undefined && r.templateHash !== t.templateHash))) return "原活动日期、类型或版本不符";
    if (!rows.length) return null;
    const problem = timelineProblem([...rows], spec, 2);
    if (problem) return problem;
    if (rows.some(r => !meals.includes(r.relaxId!))) return "保留原恢复，不自动替换或叠加";
    if (rows.some(r => r.end! > recoveryWindow.start)) return "原时段与候选窗口重叠或次序变化";
    const noon = rows.find(r => r.relaxId === "lunch");
    if (noon && rows.some(r => r !== noon && r.start! < noon.end!)) return "请核对午餐和晚餐后散步的顺序";
    return null;
  };
  const activityIssue = checkItems(activities);
  const draftIssue = checkItems(drafts);
  // 仅核这条已有午间安排的路径，不能靠新增一项、借用草稿或补勾散步取得资格。
  const hasLunch = activities.some(r => r.relaxId === "lunch");
  // dayMatches 仅验证活动时段，不能充当当天状态或开练资格。
  const dayMatches = matchesDate && !formal.has(date) && hasLunch && !activityIssue;
  const reviewHolds: string[] = [];
  if (!calendarMatches) reviewHolds.push("原周或主课位置变化");
  if (!hasLunch) reviewHolds.push("不属于午间散步已排的样例，不要求本人加排");
  if (activityIssue) reviewHolds.push(activityIssue);
  if (activities.some(a => a.relaxId === "walk" || a.relaxId === "mindful"))
    reviewHolds.push("原晚间散步照旧，须另核与选修共存");
  // 这里固定合成对照的初始现场，不给其他使用者设置午餐时刻或要求补做活动。
  const noon = activities.find(r => r.relaxId === "lunch");
  if (noon && (noon.start !== "12:40" || noon.end !== "12:55"))
    reviewHolds.push("午间安排与对照时段不同，保留实际时段");
  if (activities.some(a => a.activityState === "started")) reviewHolds.push("原活动尚在进行");
  if (activities.some(a => a.completed || a.activityState === "skipped")) reviewHolds.push("原活动已有结果，按实际核对");
  if (drafts.length) reviewHolds.push("另有原日草稿，保留并单独比较");
  return {
    reviewOnly: true, publishable: false as const, calendarMatches, dayMatches, mainIssue, different,
    firstChoiceForReview: !reviewHolds.length, reviewHolds,
    runsToReview: calendarMatches ? runs : [], activityIssue, draftIssue, hasLunch, draftCount: drafts.length,
    projection: {
      main: [...formal].filter(([d]) => d >= weekStart && d <= addDays(weekStart, 6)).length,
      independent: activities.map(r => ({ id: r.relaxId, start: r.start, end: r.end })),
      proposedWindow: { ...recoveryWindow }, changedAssignments: 0,
    },
  };
}

/** 四主课表内五项的保持量，与原非训练日五项作对照。绝不推算已做秒数。 */
export function compareFlexWeek(t: TemplateBundle) {
  const { policy, spec, original } = baseline(t);
  const comparison = stretchComparison(spec, policy.days);
  const { moves } = comparison;
  const rest = spec.stretches!.rest.steps;
  // 核对已审的整行。只对秒数或“吸气”两个字会漏掉换腿、憋气和错误的退出方向。
  const reference = fixtureRules().readiness!.byProduct[product].stretches!.rest.steps;
  if (!isDeepStrictEqual(rest.slice(0, moves.length), reference.slice(0, moves.length)))
    throw Error("原五项进入、保持与回位说明已变，须重新核定");
  // 原成品另有适用时的起身保护。只核资料完整，不据此判断个人情况或拼接新的转位方法。
  const protectedRows = (text: string | null) => text?.split(/\r?\n/)
    .filter(line => line.includes("先侧身坐起来，停两三口气再站起来"));
  const rowsToKeep = protectedRows(fixtureReadProduct(product));
  if (rowsToKeep?.length !== 1 || !isDeepStrictEqual(protectedRows(t.readProduct(product)), rowsToKeep))
    throw Error("原成品起身保护不完整或已变化，不能沿用原转位核对");
  const positions = moves.map((name, i) => {
    const step = rest[i];
    if (step.name !== name || !step.perSide || !step.seconds)
      throw Error("原五项侧别或顺序变化");
    const cues = step.breathing?.split("→").map(s => s.trim());
    const entry = cues?.[0].match(/（约 (\d+) 秒）$/);
    if (!entry || Number(entry[1]) <= 0 || cues?.length !== 3 || !cues[1].startsWith("停住 " + step.seconds + " 秒：") ||
        !cues[2].startsWith("吸气，")) throw Error("不能核实进入、保持与回位");
    return { name, perSide: step.seconds, approximateEntry: Number(entry[1]), exit: cues[2] };
  });
  // 左右分开核。相同名称的保持不包括热身、主课用力、换位承托或午间散步。
  const rows = positions.flatMap((p, i) => ["左", "右"].map(side => {
    const after = comparison.after.map(row => row.byMove[i] / 2);
    const base = after.reduce((s, n) => s + n, 0);
    return { name: p.name, side, after, base, added: p.perSide, withFive: base + p.perSide };
  }));
  const exposures = policy.days.slice(1, 3).map(day => {
    const train = t.plans!.products[product].rows.filter(r =>
      r.segments.includes("标准") && r.weeks.includes(2) && r.day === day);
    const warmup = spec.warmups?.[day]?.steps.map(s => s.name);
    if (!train.length || !warmup?.length) throw Error("前后主课或热身资料不全");
    const actions = new Set(train.flatMap(r => r.moves));
    return { day, warmup, actions: [...actions], sameHoldSeconds: rows.reduce((s, r) =>
      s + r.after[policy.days.indexOf(day)], 0) };
  });
  const windows = rolling(wednesday, new Set(), [...original].map(([date, id]) =>
    ({ date, id, status: date < wednesday ? "unknown" : "planned" }))).map(w => {
    const inside = new Set([...w.pending, ...w.planned]);
    const perSide = rows.map(row => row.after.reduce((s, n, i) => s + (inside.has(policy.days[i]) ? n : 0), 0));
    const before = perSide.reduce((s, n) => s + n, 0);
    return { from: w.from, to: w.to, originalTableOnly: before, withFive: before + comparison.lower,
      perSide, withoutActualEvidence: w.unverifiedDates };
  });
  // 桌面比较。Mayo Clinic 的独立准备参照范围取下限，非原散步、非新处方。
  // https://www.mayoclinic.org/healthy-lifestyle/fitness/in-depth/stretching/art-20047931
  const preparationReference = 5 * 60;
  const approximateEntrySeconds = positions.reduce((s, p) => s + 2 * p.approximateEntry, 0);
  const knownSubtotal = preparationReference + comparison.lower + approximateEntrySeconds;
  const reserved = (clockMinutes(recoveryWindow.end) - clockMinutes(recoveryWindow.start)) * 60;
  return { positions, rows, exposures, windows, holdSeconds: comparison.lower, approximateEntrySeconds,
    timing: { preparationReference, knownSubtotal, reserved, unallocated: reserved - knownSubtotal,
      unresolved: ["就位和退出", "换侧", "四次转位", "停顿和收尾"] },
    omittedFromFullRecovery: comparison.remaining, fullDurationSeconds: null };
}

if (import.meta.main) {
  const t = await loadTemplates();
  const lunch = { date: wednesday, kind: "recovery", relaxId: "lunch", start: "12:40", end: "12:55" } as const;
  const trial = checkFlexPlacement(t, { weekStart: start, date: wednesday, formal: baseline(t).original,
    activities: [lunch], drafts: [lunch, { ...lunch, relaxId: "walk", start: "20:00", end: "20:20" }] });
  console.log(JSON.stringify({ scope: researchScope, product, templateHash: t.templateHash, ...trial, comparison: compareFlexWeek(t) }, null, 2));
}
