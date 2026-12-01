// v4 阶段 9（9c）：培训期课程的讲解时长和拆分。估算和时间轴用同一套算法（方案 4.4、4.5，决定 5–7）：
// - 讲解：每个动作第一组前（循环在循环前）一段，念呼吸节奏原文和要领卡四格，时长 = 字数 ÷ 每秒几个字 × 余量，向上取整；
//   接在换项休息后面，休息照处方、一秒不少（决定 6 A）；
// - 呼吸练习：每部分开头一段，按模板写的秒数；
// - 拆分：估算超过模板 split.maxMinutes 就在动作之间拆，循环整块不拆；几部分尽量一样长（先求最少几部分，再让最长的一部分最短）。
import { explainSeconds } from "./explain.ts";
import { buildTimeline } from "./timeline.ts";
import type { Block, Course, CourseItem } from "./types.ts";

export { EXPLAIN_MARGIN, explainSeconds, explainText } from "./explain.ts";

/** 呼吸练习留几秒。 */
export function breathingSeconds(course: Course): number {
  const b = course.coaching?.breathing;
  return b ? (b.inhale + b.exhale) * b.count : 0;
}

/** 讲解按出现顺序排的项：逐个动作的块每个动作一段；循环块在循环前把块里的动作依次讲一遍。 */
export function explainedItems(course: Course): CourseItem[] {
  if (!course.coaching?.explain) return [];
  return course.blocks.flatMap((b) => b.items).filter((it) => !!it.cues);
}

/** 培训期多出来的时长：呼吸练习加讲解（时间轴按同样的秒数排这两段）。 */
export function trainingExtraSeconds(course: Course): number {
  const ex = course.coaching?.explain;
  const explain = ex ? explainedItems(course).reduce((s, it) => s + explainSeconds(it.cues!, ex.charsPerSecond, ex.reminders), 0) : 0;
  return breathingSeconds(course) + explain;
}

/** 一节课估算多长（秒）：时间轴总长（培训期的课里时间轴已经排了呼吸练习和讲解）。 */
export function estimateCourseSeconds(course: Course): number {
  return buildTimeline(course).totalDuration;
}

/** 拆分的单位：逐个动作的块里每个动作一个，循环整块一个。 */
type Unit = { kind: "item"; item: CourseItem } | { kind: "circuit"; block: Extract<Block, { kind: "circuit" }> };

function unitsOf(course: Course): Unit[] {
  return course.blocks.flatMap((b): Unit[] => (b.kind === "sets" ? b.items.map((item) => ({ kind: "item" as const, item })) : [{ kind: "circuit" as const, block: b }]));
}

function blocksOf(units: Unit[]): Block[] {
  const out: Block[] = [];
  for (const u of units) {
    if (u.kind === "circuit") out.push(u.block);
    else {
      const last = out[out.length - 1];
      if (last?.kind === "sets") last.items.push(u.item);
      else out.push({ kind: "sets", items: [u.item] });
    }
  }
  return out;
}

/**
 * 按上限拆成几部分（不超过上限就返回 null）。每部分是同一节课的一份副本，只留这一部分的动作（呼吸练习每部分都有）；
 * id、名称、coaching.part 由调用方写（id 要按部分重算）。一个单位自己就超过上限的，单独成一部分。
 */
export function splitUnits(course: Course, maxSeconds: number): Course[] | null {
  if (estimateCourseSeconds(course) <= maxSeconds) return null;
  const units = unitsOf(course);
  const n = units.length;
  if (n < 2) return null;
  const partOf = (i: number, j: number): Course => ({ ...course, blocks: blocksOf(units.slice(i, j)) });
  const cost = new Map<string, number>();
  const est = (i: number, j: number) => {
    const k = `${i}-${j}`;
    if (!cost.has(k)) cost.set(k, estimateCourseSeconds(partOf(i, j)));
    return cost.get(k)!;
  };
  const ok = (i: number, j: number) => j - i === 1 || est(i, j) <= maxSeconds;
  // 最少几部分、再让最长的一部分最短：dp[k][j] = 前 j 个单位拆成 k 部分时最长那部分的最小值
  for (let parts = 2; parts <= n; parts++) {
    const dp: number[][] = Array.from({ length: parts + 1 }, () => Array(n + 1).fill(Infinity));
    const cut: number[][] = Array.from({ length: parts + 1 }, () => Array(n + 1).fill(-1));
    dp[0][0] = 0;
    for (let k = 1; k <= parts; k++) {
      for (let j = k; j <= n; j++) {
        for (let i = k - 1; i < j; i++) {
          if (dp[k - 1][i] === Infinity || !ok(i, j)) continue;
          const v = Math.max(dp[k - 1][i], est(i, j));
          if (v < dp[k][j]) { dp[k][j] = v; cut[k][j] = i; }
        }
      }
    }
    if (dp[parts][n] === Infinity) continue;
    const bounds: [number, number][] = [];
    for (let k = parts, j = n; k > 0; k--) { const i = cut[k][j]; bounds.unshift([i, j]); j = i; }
    return bounds.map(([i, j]) => partOf(i, j));
  }
  return null;
}

/**
 * 照成品做、不在跟练里的几项（`at`：放在第几项动作之前，0 是最前面）分到拆开的几部分：照原顺序，
 * `at` 落在哪一部分的动作范围里就放进哪一部分，最后一部分收尾（计划单和手机上每部分列的是同一份）。
 */
export function followOfPart<T extends { at?: number }>(follow: T[], parts: Course[], k: number): T[] {
  let from = 0;
  for (let i = 0; i < k; i++) from += parts[i].blocks.reduce((sum, b) => sum + b.items.length, 0);
  const n = parts[k].blocks.reduce((sum, b) => sum + b.items.length, 0);
  const last = k === parts.length - 1;
  return follow.filter((x) => (x.at ?? 0) >= from && ((x.at ?? 0) < from + n || last));
}
