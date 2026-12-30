/**
 * 只读核对下肢灵活性候选。原活动与新姿势不互相认领，枚举不输出动作编排。
 * node packages/course-core/test/research/flex-route.ts
 */
import { exportCourse, type TemplateBundle } from "../../src/index.ts";
import { researchScope } from "./load.ts";
import { loadTemplates } from "../../src/node.ts";
import { compareFlexWeek } from "./flex-day.ts";
import { product, start } from "../elective-week.ts";

type Base = "站" | "地坐" | "仰卧" | "跪" | "椅坐";
const original: Base[] = ["站", "地坐", "仰卧", "跪", "站"];
const chair: Base[] = ["站", "椅坐", "椅坐", "站", "站"];
const onFloor = (p: Base) => p === "地坐" || p === "仰卧" || p === "跪";

/** 默认连同开始、结束都在站姿。另核自愿坐稳结束，保留之后离椅这一步。 */
export function countChanges(sequence: readonly Base[], finish: "站" | "椅坐" = "站") {
  let from: Base = "站", down = 0, up = 0, changes = 0, sit = 0, rise = 0;
  for (const to of [...sequence, finish]) {
    if (from !== to) changes++;
    if (!onFloor(from) && onFloor(to)) down++;
    if (onFloor(from) && !onFloor(to)) up++;
    if (from !== "椅坐" && to === "椅坐") sit++;
    if (from === "椅坐" && to !== "椅坐") rise++;
    from = to;
  }
  return { down, up, changes, sit, rise };
}

function reorderings<T>(items: T[], count: (s: T[]) => number | null) {
  const counts = new Map<number, number>();
  function visit(prefix: T[], left: T[]) {
    if (!left.length) {
      const n = count(prefix);
      if (n !== null) counts.set(n, (counts.get(n) ?? 0) + 1);
      return;
    }
    // 以项目而非姿势枚举。站姿的第一、第五项是不同动作。
    left.forEach((next, i) => visit([...prefix, next], left.filter((_, j) => i !== j)));
  }
  visit([], items);
  return Object.fromEntries(counts);
}

// 仅比较稳定姿势中的主要支撑。换手、单侧移重、绕椅、扶稳和离椅不能从数量推定。
const supports = ["单手扶墙", "椅面", "椅面", "扶椅背", "双手扶墙"];
const grouped = [0, 3, 4, 2, 1];
const wallFirst = [0, 4, 3, 2, 1];
function fixtures(order: number[]) {
  const points = order.map(i => supports[i]);
  const objects = points.map(p => p.includes("墙") ? "墙" : "椅");
  const surfaces = points.map(p => p.includes("墙") ? "墙" : p === "扶椅背" ? "椅背" : "椅座");
  const changes = (list: string[]) => list.filter((p, i) => i > 0 && p !== list[i - 1]).length;
  return { points, objectChanges: changes(objects), surfaceChanges: changes(surfaces),
    supportChanges: changes(points), actualHandChanges: null,
    transitions: countChanges(order.map(i => chair[i]), "椅坐") };
}

/** 合成档案仅用于还原这一版本的计划，文字另做、轮换项和分侧不可折成一个总次数。 */
function neighboringSessions(t: TemplateBundle, week: ReturnType<typeof compareFlexWeek>) {
  const { rules, plans } = t;
  if (!plans || !rules) throw Error("配套训练单缺失");
  const profile = { product, age: "a18", progress: {}, progressLog: [], conditions: {}, choices: ["table-row"],
    segments: [{ n: 1, product, type: "标准", week: 2, start, training: true }] };
  return week.exposures.map(({ day, warmup, sameHoldSeconds }) => {
    const result = exportCourse({ ...t, rules, plans, profile, day, week: 2,
      training: { keep: false, group: "after" } });
    const c = result.course;
    if (!c || result.parts?.length || c.source.day !== day || c.source.variant || c.source.half ||
        result.issues.some(x => x.level === "error")) throw Error("原完整主课变化，须重核实际课件");
    const exercises = c.blocks.flatMap(b => b.items.map(i => ({
      id: i.exercise, name: i.name, sets: b.kind === "circuit" ? b.rounds : i.sets,
      perSide: !!i.perSide, ...(i.mode === "timed" ? { seconds: i.duration } : { reps: i.reps }),
    })));
    return { title: c.name, warmup, exercises, manual: result.follow.map(row => row.name),
      sameHoldSeconds, actualVolume: null };
  });
}

export function routeComparison(t: TemplateBundle) {
  const week = compareFlexWeek(t);
  if (week.positions.length !== original.length) throw Error("不能核对首版五项");
  // 密歇根大学背部自护指南里的三个独立示例。只比较差异，不移植处方、组合或用量。
  // https://hr.umich.edu/benefits-wellness/health-well-being/mhealthy/faculty-staff-well-being/health-conditions/back-pain-care/about-back-pain-self-care-practices/back-care-guide/stretching
  const alternatives = [
    { index: 1, example: "椅坐腿后侧", seconds: 30, minRepeats: 2 },
    { index: 2, example: "椅坐梨状肌", seconds: 30, minRepeats: 2 },
    { index: 3, example: "站姿髋屈肌", seconds: 20, minRepeats: 3 },
  ];
  const changes = alternatives.map(({ index: i, example, seconds, minRepeats }) => ({
    original: week.positions[i].name, example, from: original[i], to: chair[i],
    existingBothSides: 2 * week.positions[i].perSide, referenceBothSides: 2 * seconds * minRepeats,
  }));
  // 只比较姿势。改变原顺序后不能沿用原动作提示、身份、保持量、收尾或完成条件。
  const seatedFinish = grouped.map(i => chair[i]);
  return {
    reviewOnly: true, publishable: false, product, templateHash: t.templateHash,
    original: { transitions: countChanges(original),
      numberOfOrdersByFloorVisits: reorderings(original, s => countChanges(s).down),
      transferCount: original.length - 1, sideSwitches: week.positions.length, exits: week.rows.length,
      knownSubtotal: week.timing.knownSubtotal, fullDuration: null },
    chair: { transitions: countChanges(chair), changes, inheritDose: false, fullDuration: null,
      existingThree: changes.reduce((n, row) => n + row.existingBothSides, 0),
      referenceThree: changes.reduce((n, row) => n + row.referenceBothSides, 0) },
    grouped: { positions: seatedFinish, transitions: countChanges(seatedFinish, "椅坐"),
      withLaterStand: countChanges(seatedFinish),
      numberOfOrdersByChanges: reorderings(chair, s => countChanges(s, "椅坐").changes),
      objectsWhenSittingOnce: reorderings(grouped, order => {
        const row = fixtures(order);
        return row.transitions.changes === 1 ? row.objectChanges : null;
      }),
      alternating: fixtures(grouped), wallFirst: fixtures(wallFirst),
      inheritDose: false, fullDuration: null },
    neighbors: neighboringSessions(t, week),
  };
}

// 以下是对匿名、合成时钟的核对。所有数字统一用离预留开始的毫秒数，绝非转位时限。
// 各段串行；语音、读屏和停顿是覆盖区间，允许并行。录入与上传不参与计时。
export type Segment = "准备" | "进入" | "保持" | "回位" | "换侧" | "转位" | "收尾" | "退出";
type Span = { start: number; end: number };
type Measured = Span & { step: Segment };
export interface Visit {
  began: number;
  stableEnd: number | null;
  stopped: boolean;
  phases: readonly Measured[];
  narration: readonly Span[];
  pauses: readonly Span[];
}

function duration(intervals: readonly Span[]) {
  let total = 0, through = -Infinity;
  for (const s of [...intervals].sort((a, b) => a.start - b.start)) {
    total += Math.max(0, s.end - Math.max(through, s.start));
    through = Math.max(through, s.end);
  }
  return total;
}

export function auditVisit(record: Visit, reservedSeconds: number) {
  const { began, stableEnd, stopped, phases, narration, pauses } = record;
  const max = reservedSeconds * 1000;
  if (!Number.isSafeInteger(max) || max <= 0 || !Number.isSafeInteger(began) ||
      (stableEnd !== null && (!Number.isSafeInteger(stableEnd) || stableEnd <= began ||
        !Number.isSafeInteger(stableEnd - began)))) throw Error("核对原时段和开始、结束时间");
  for (const { start, end } of [...phases, ...narration, ...pauses]) {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < began || end <= start ||
        !Number.isSafeInteger(end - began) || (stableEnd !== null && end > stableEnd)) throw Error("记录区间超出实际经历");
  }
  const expected: Segment[] = ["准备"];
  for (let index = 0; index < original.length; index++) {
    if (index) expected.push("转位");
    expected.push("进入", "保持", "回位", "换侧", "进入", "保持", "回位");
  }
  expected.push("收尾");
  const ordered = phases.every((p, i) => (!i || p.start >= phases[i - 1].end) &&
    (p.step === expected[i] || (stopped && i === phases.length - 1 && p.step === "退出")));
  const elapsed = stableEnd === null ? null : stableEnd - began;
  const covered = duration([...phases, ...narration, ...pauses]);
  const extra = covered - duration(phases);
  const paused = duration(pauses);
  const interruptedDuring = (p: Span) => pauses.some(s => s.start < p.end && p.start < s.end);
  const interrupted = phases.some(interruptedDuring);
  const uncovered = elapsed === null ? null : elapsed - covered;
  // 完整的时间线只说明分解清楚。是否逐侧完成、个人条件、剂量、原件和收件必须另核。
  const comparable = !stopped && !interrupted && ordered && phases.length === expected.length && uncovered === 0 &&
    phases[0].start === began && phases.at(-1)?.end === stableEnd;
  // 停顿涉及的环节无法从总间隔推出实际保持量，不将两次片段相加，也不按零填。
  const measured = (step: Segment) => phases.filter(p => p.step === step)
    .map(p => interruptedDuring(p) ? null : p.end - p.start);
  return { elapsed, extra, paused, interrupted, uncovered, stopped, ordered, comparable,
    preparation: measured("准备"), holds: measured("保持"), exits: measured("回位"),
    switches: measured("换侧"), transfers: measured("转位"), closing: measured("收尾"), exitPath: measured("退出"),
    withinWindow: stableEnd === null ? null : began >= 0 && stableEnd <= max,
    overrun: stableEnd === null ? null : Math.max(0, stableEnd - max) };
}

export const wallSeat = "wall-first-seated-v2";

// 比较目标是辨侧和回位。30 秒是单项示范的口径，两个重复情形只用于反证，均不出课。
// 顺序固定为股四头肌、小腿、站髋、椅坐四字、椅坐腿后侧。一次与进一步重复不互认。
const scenarios = {
  teaching: [1, 1, 1, 1, 1],
  repeatFigureFour: [1, 1, 1, 2, 1],
  repeatAll: [2, 2, 2, 2, 2],
} as const;
export type DoseScenario = keyof typeof scenarios;

export function compareDose(week: ReturnType<typeof compareFlexWeek>, scenario: DoseScenario) {
  if (!Object.hasOwn(scenarios, scenario) || typeof scenario !== "string") throw Error("缺少用量对照版本");
  const perSide = scenarios[scenario].map(n => n * 30);
  const [quad, calf, hip, figure, hamstring] = perSide.map(n => n * 2);
  // 小腿同时扶墙、分腿，计算站立保持时只取一次。手臂实际支撑力和肌肉受力时长不明。
  const wall = quad + calf, splitStance = calf + hip;
  const standing = wall + splitStance - calf;
  const seated = figure + hamstring;
  const preparation = week.timing.preparationReference;
  if (preparation !== 300 || week.positions.length !== 5 || week.positions.some(p => p.perSide !== 30))
    throw Error("单项及准备对照已变化，请重核");
  return {
    route: wallSeat, scenario, comparisonOnly: scenario !== "teaching", perSide,
    wall, splitStance, overlap: calf, standing, seated,
    holdCount: scenarios[scenario].reduce<number>((sum, n) => sum + 2 * n, 0), holdSeconds: standing + seated,
    beforeSeat: preparation + standing, subtotal: preparation + standing + seated,
    fullDuration: null, load: null, publishable: false,
  };
}

/** 同步讲解留在原环节内。这里只算单独占用时段的说明，不给未测的姿势转换分配秒数。 */
export function compareReading(week: ReturnType<typeof compareFlexWeek>, separateSeconds: number,
    startOffsetMs = 0, route: "floor" | typeof wallSeat = "floor", scenario: DoseScenario = "teaching") {
  const { knownSubtotal, reserved } = week.timing;
  if (!Number.isSafeInteger(startOffsetMs) || startOffsetMs < 0 || typeof separateSeconds !== "number" ||
      !Number.isSafeInteger(separateSeconds * 1000) || separateSeconds < 0) throw Error("缺少可核的开始偏移或独占讲解时间");
  // 站椅版只按单项先例作等量比较，不挪用地面版进姿时间。上限外的等待不产生负时段。
  const basis = route === "floor" && scenario === "teaching" ? knownSubtotal
    : route === wallSeat ? compareDose(week, scenario).subtotal : NaN;
  const availableMs = Math.max(0, reserved * 1000 - startOffsetMs);
  const subtotalMs = basis * 1000 + separateSeconds * 1000;
  if (!Number.isSafeInteger(subtotalMs)) throw Error("路线或用时不符");
  const roomMs = availableMs - subtotalMs;
  return { route, scenario: route === wallSeat ? scenario : null,
    remaining: availableMs / 1000, subtotal: subtotalMs / 1000, room: roomMs / 1000,
    roomForManualSteps: roomMs > 0, fits: null, fullDuration: null };
}

if (import.meta.main) console.log(JSON.stringify({ scope: researchScope, ...routeComparison(await loadTemplates()) }, null, 2));
