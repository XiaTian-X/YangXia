/**
 * 仅核对第 2 周的合成课表，绝不生成发布参数。运行时不导入此文件。
 * node packages/course-core/test/elective-week.ts
 */
import {
  addDays, adjacentFormalProblem, assessRules, formalProblem, isCalendarDate, lessonLabel,
  param, planDays, productInfo, readinessFor, suggestedDay, timelineProblem,
  type ReadinessSpec, type TemplateBundle, type TimedEntry, type WeekRules,
} from "../src/index.ts";
import { loadTemplates } from "../src/node.ts";

export const product = "18-39岁-居家版";
const names = { "steady-walk": "稳态步行", flexibility: "下肢灵活性" };
type Candidate = keyof typeof names;
export const start = "2026-11-02";
const week = 2;
const dates = (first: string, n: number) => Array.from({ length: n }, (_, i) => addDays(first, i));
const daysOfWeek = dates(start, 7);
export const wednesday = daysOfWeek[2];

export function baseline(t: TemplateBundle) {
  const info = productInfo(t.manifest, product);
  const plan = t.plans?.products[product];
  const spec = readinessFor(t, product);
  const rules = assessRules(t.rules);
  if (info?.age !== "a18" || info.venue !== "home" || info.phase !== "起始" || !plan || !spec?.schedule || !rules)
    throw Error("缺少居家版起始标准段的完整规则");
  const target = param(rules.assess, "每周排的训练", info.code)?.number;
  const days = planDays(plan, "标准", week);
  if (target !== 4 || days.length !== target || new Set(days).size !== target || spec.schedule.fixed ||
      days.some(key => !lessonLabel(product, key))) throw Error("本周主课目录已变，须重核试点");
  const policy: WeekRules = { product, days, target, schedule: spec.schedule, reduced: false, start };
  const original = new Map<string, string>();
  for (const date of daysOfWeek) {
    const day = suggestedDay(policy, date);
    if (day) original.set(date, day);
  }
  if (original.size !== target || formalProblem(policy, original)) throw Error("原周本身无法核对");
  // 文本仅用来确认这个成品的低强度窗口。缺原件时不能推断该时段可用。
  const lowOnly = t.readProduct(product)?.split("\n").some(line =>
    line.startsWith("| 20:00–20:20 | **主动恢复**") && line.includes("只做低强度")) ?? false;
  return { policy, spec, original, lowOnly, templateHash: t.templateHash };
}

/** 用同一批原活动对照两种现行日型。小时位置仅供枚举，不能用作推荐时段。 */
export function dayImpact(spec: ReadinessSpec) {
  const ids = spec.schedule?.recoveries;
  if (ids?.length !== 5 || new Set(ids).size !== ids.length) throw Error("原活动清单已变，须重新核对");
  const main: TimedEntry = { kind: "formal", date: wednesday, start: "10:00", end: "10:59" };
  const rows = ids.map((id, i) => {
    const slot: TimedEntry = { kind: "recovery", date: wednesday, start: (12 + i) + ":00", end: (12 + i) + ":59", relaxId: id };
    const minimum = (other: TimedEntry[]) => {
      for (let m = 1; m < 60; m++) {
        const end = (12 + i) + ":" + String(m).padStart(2, "0");
        if (!timelineProblem([...other, { ...slot, end }], spec, week)) return m;
      }
      return null;
    };
    const original = minimum([]);
    if (!original) throw Error("原活动的预留时长无法核对");
    return { id, slot, original, withMain: minimum([main]) };
  });
  const groups = { unchanged: 0, shortenedOnly: 0, optionLost: 0 };
  for (let mask = 0; mask < 2 ** ids.length; mask++) {
    const selected = rows.filter((_, i) => (mask & (1 << i)) !== 0);
    const items = selected.map(r => r.slot);
    // 原本留空也计作一组。互斥组不能入表。
    if (items.length && timelineProblem(items, spec, week)) continue;
    if (timelineProblem([main, ...items], spec, week)) groups.optionLost++;
    else if (selected.some(r => r.original !== r.withMain)) {
      if (selected.some(r => !r.withMain || r.withMain > r.original)) throw Error("时长改变，须重新核对");
      groups.shortenedOnly++;
    } else groups.unchanged++;
  }
  return { groups, minima: rows.map(({ id, original, withMain }) => ({ id, original, withMain })) };
}

/** 仅检查相邻方向，独立于次数和目录拒绝。允许换序的枚举也包含保序的情况。 */
export function placements(policy: WeekRules, candidate: Candidate) {
  const slots = new Map<string, string>();
  let tried = 0, compatible = 0, ordered = 0, orderedCompatible = 0;
  const afterTuesday = { tried: 0, compatible: 0 };
  let minConflicts = Infinity;
  function visit(remaining: string[]) {
    if (remaining.length) {
      for (const date of daysOfWeek) {
        if (slots.has(date)) continue;
        slots.set(date, remaining[0]);
        visit(remaining.slice(1));
        slots.delete(date);
      }
      return;
    }
    tried++;
    const order = daysOfWeek.map(d => slots.get(d)).filter(key => key && key !== candidate);
    const inOrder = policy.days.every((day, i) => day === order[i]);
    if (inOrder) ordered++;
    const fixedFirstTwo = inOrder && slots.get(daysOfWeek[0]) === policy.days[0] &&
      slots.get(daysOfWeek[1]) === policy.days[1];
    if (fixedFirstTwo) afterTuesday.tried++;
    // 逐日只与已排的前一日比，避免一对冲突从两个方向重复计数。
    const earlier = new Map<string, string>();
    let conflicts = 0;
    for (const date of daysOfWeek) {
      const day = slots.get(date);
      if (!day) continue;
      if (adjacentFormalProblem(policy, earlier, date, day)) conflicts++;
      earlier.set(date, day);
    }
    minConflicts = Math.min(minConflicts, conflicts);
    if (conflicts) return;
    compatible++;
    if (inOrder) orderedCompatible++;
    if (fixedFirstTwo) afterTuesday.compatible++;
  }
  visit([...policy.days, candidate]);
  return { tried, compatible, ordered, orderedCompatible, minConflicts, afterTuesday };
}

type Appointment = TimedEntry & {
  kind: "recovery"; id: string; relaxId: string;
  status: "planned" | "started" | "completed" | "skipped" | "unknown";
};

export const lunch: Appointment = {
  id: "noon", date: wednesday, kind: "recovery", relaxId: "lunch", status: "planned",
  start: "12:40", end: "12:55",
};

interface Example {
  date: string;
  candidate: Candidate;
  // 仅传已核对原编号与原时段的发布原件。草稿或试选不能借用原件的已结束状态。
  appointments: readonly Appointment[];
  draft?: readonly TimedEntry[];
  // 仅测试时段冲突。空档不能反推出课程时长或已完成的量。
  gap?: { start: string; end: string };
  // 未提供的前后周不能推断为休息。只查原安排，不等同于实际负荷。
  outside?: ReadonlyMap<string, string>;
}

export function inspectDay(base: ReturnType<typeof baseline>, example: Example) {
  const { policy, original, spec, lowOnly } = base;
  const { date, candidate, appointments, draft, gap } = example;
  if (!isCalendarDate(date) || !daysOfWeek.includes(date) || !Object.hasOwn(names, candidate))
    throw Error("不属于本次核对的训练周或候选");
  const plan = new Map(original);
  for (const [d, key] of example.outside ?? []) {
    if (!isCalendarDate(d) || daysOfWeek.includes(d) || !policy.days.includes(key)) throw Error("请核对前后周原安排");
    plan.set(d, key);
  }
  const title = names[candidate];
  const originalIssue = formalProblem(policy, plan);
  const reasons: string[] = [];
  if (originalIssue) reasons.push("原周有冲突，先回到周课表核对原安排。");
  if (plan.has(date)) reasons.push("当天已有主课，保留原课。");
  if (draft?.length) reasons.push("另有草稿，请先到周课表核对。");
  const occupied = new Set<string>();
  const frozen = new Set<string>();
  for (const row of appointments) {
    if (!row.id.trim() || occupied.has(row.id) || row.date !== date || row.kind !== "recovery")
      throw Error("请核对原日期与原安排编号");
    occupied.add(row.id);
    if (row.status === "completed" || row.status === "skipped") frozen.add(row.relaxId);
    if (row.status === "completed") reasons.push("原活动已完成，不用再做。");
    else if (row.status === "skipped") reasons.push("原活动已结束，未记完成，不用补做。");
    else if (row.status === "started") reasons.push("原活动已开始，回原手机「今天」核对结果，不要重做。");
    else if (row.status !== "planned") reasons.push("原活动的结果还没核实，请回原手机联网刷新，不要重做。");
  }
  // 仅选修日另核新课，原活动仍按非主课日检查，不能缩短、撤下或代为打卡。
  const activityIssue = appointments.length && !plan.has(date) ? timelineProblem([...appointments], spec, week, frozen) : null;
  if (activityIssue) reasons.push(activityIssue);
  if (appointments.some(a => a.relaxId === "lunch")) reasons.push("午餐后散步和新课的合计负荷未核定，保留午间原安排。");
  if (appointments.some(a => a.relaxId !== "lunch")) reasons.push("其他活动与新课能否同日进行还未核定，保留原活动。");
  reasons.push("尚未核定新课时长，不预占时段。");
  if (gap) {
    if (!validTime(gap.start) || !validTime(gap.end) || gap.start >= gap.end) throw Error("核对时段不能跨日或倒置");
    if (appointments.some(a => a.start && a.end && gap.start < a.end && gap.end > a.start))
      reasons.push("与原活动时间重叠，保留原时段。");
    if (candidate === "steady-walk" && !plan.has(date)) {
      if (!lowOnly) reasons.push("尚未核实原恢复时段，请先核对成品。");
      else if (gap.start < "20:20" && gap.end > "20:00")
        reasons.push("20:00–20:20 只做低强度恢复，不能用稳态步行替换。");
    }
  }

  const pairs = plan.has(date) ? [] : [-1, 1].map(offset => {
    const d = addDays(date, offset);
    const other = plan.get(d);
    if (!other) return null;
    const otherTitle = lessonLabel(product, other)!.title;
    const pair = offset < 0 ? [otherTitle, title] : [title, otherTitle];
    // 单独问每个方向，前一天冲突不能遮住次日冲突。
    const issue = adjacentFormalProblem(policy, new Map([[d, other]]), date, candidate);
    if (issue) reasons.push(pair.join(" → ") + " 未核准连续安排。");
    return { pair, adjacent: !issue };
  });
  const trial = new Map(plan);
  if (!plan.has(date)) {
    trial.set(date, candidate);
    // 只列有依据的连排。周一已知但周二未知，不能把周二当作已确认的休息日。
    for (const step of [-1, 1]) {
      let d = addDays(date, step);
      while (trial.has(d)) d = addDays(d, step);
      if (!daysOfWeek.includes(d)) reasons.push(d + " 的前后周安排未核，不能当成休息日。");
    }
  }
  const runs = plan.has(date) ? [] : [3, 4].flatMap(n => dates(addDays(date, 1 - n), n)
    .map(d => dates(d, n)).filter(group => group.every(d => trial.has(d))));
  const asMain = !plan.has(date) ? formalProblem(policy, trial) : null;
  if (!policy.days.includes(candidate)) reasons.push("当前成品未提供这节独立选修，原周照旧，无需补课。");
  // 不生成选修项目、课号或开练权限。即使某个方向或时段单独不冲突，也不代表通过整课核定。
  return {
    title, date, day: plan.has(date) ? "已有主课" : "仅选修日对照",
    originalIssue, activityIssue, asMain, pairs, runs,
    kept: structuredClone(appointments), draft: structuredClone(draft),
    reasons: [...new Set(reasons)], publishable: false,
  };
}

const validTime = (time: string) => /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time);

export function auditWeek(t: TemplateBundle) {
  const base = baseline(t);
  const compare = (candidate: Candidate) => ({
    ...inspectDay(base, { candidate, date: wednesday, appointments: [lunch] }),
    asActivity: timelineProblem([{ ...lunch, relaxId: candidate }], base.spec, week),
    placements: placements(base.policy, candidate),
  });
  return {
    product, week, templateHash: t.templateHash, reviewOnly: true, publishable: false, dayImpact: dayImpact(base.spec),
    main: [...base.original].map(([date, key]) => ({ date, title: lessonLabel(product, key)!.title })),
    walk: compare("steady-walk"), flexibility: compare("flexibility"),
    recoveryWindow: inspectDay(base, { candidate: "steady-walk", date: wednesday, appointments: [lunch],
      gap: { start: "20:00", end: "20:20" } }).reasons,
  };
}

if (import.meta.main) console.log(JSON.stringify(auditWeek(await loadTemplates()), null, 2));
