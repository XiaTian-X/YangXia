// v4 阶段 9（9c）：培训期课程的讲解时长和拆分。估算和时间轴用同一套算法（方案 4.4、4.5，决定 5–7）：
// - 讲解：每个动作第一组前（循环在循环前）一段，念呼吸节奏原文和要领卡四格，时长 = 字数 ÷ 每秒几个字 × 余量，向上取整；
//   接在换项休息后面，休息照处方、一秒不少（决定 6 A）；
// - 呼吸练习：每部分开头一段，按模板写的秒数；
// - 拆分：估算超过模板 split.maxMinutes 就在动作之间拆，循环整块不拆；几部分尽量一样长（先求最少几部分，再让最长的一部分最短）。
import { buildTimeline } from "./timeline.ts";
import type { Block, Course, CourseCues, CourseItem, CourseReminder } from "./types.ts";

/** 讲解时长的余量（主仓库设计值 EXPLAIN_MARGIN，决定 7 A）：系统语音比每秒 4 字慢时不被下一句打断。 */
export const EXPLAIN_MARGIN = 1.15;

/**
 * 讲解念的文字，照模板 explain.order：呼吸 → 做法 → 要点 → 常见错误 → 发力；
 * 模板发布了提醒的，开头的提醒（start）放最前、末尾的（end）放最后。
 */
export function explainText(c: CourseCues, reminders: CourseReminder[] = []): string {
  const at = (w: "start" | "end") => reminders.filter((r) => r.at === w).map((r) => r.text);
  return [...at("start"), c.breath, c.how, c.points, c.errors, c.force, ...at("end")].filter((x): x is string => typeof x === "string" && x.length > 0).join("。");
}

/** 一段讲解留几秒：字数（不算空白，标点照算：念的时候要停顿）÷ 每秒几个字 × 余量，向上取整。 */
export function explainSeconds(c: CourseCues, charsPerSecond: number, reminders: CourseReminder[] = []): number {
  const chars = [...explainText(c, reminders).replace(/\s/g, "")].length;
  return Math.ceil((chars / charsPerSecond) * EXPLAIN_MARGIN);
}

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

/** 培训期多出来的时长：呼吸练习加讲解（9d 之前时间轴还不排这两段，估算另加；9d 起时间轴自己排）。 */
export function trainingExtraSeconds(course: Course): number {
  const ex = course.coaching?.explain;
  const explain = ex ? explainedItems(course).reduce((s, it) => s + explainSeconds(it.cues!, ex.charsPerSecond, ex.reminders), 0) : 0;
  return breathingSeconds(course) + explain;
}

/** 一节课估算多长（秒）：时间轴总长加培训期多出来的。 */
export function estimateCourseSeconds(course: Course): number {
  return buildTimeline(course).totalDuration + trainingExtraSeconds(course);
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
