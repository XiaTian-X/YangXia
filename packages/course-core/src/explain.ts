// v4 阶段 9：讲解的文字和时长（拆分估算和时间轴同一个算法，方案 4.4、4.5，决定 6、7）。不依赖别的模块。
import type { CourseCues, CourseReminder } from "./types.ts";

/** 讲解时长的余量（主仓库设计值 EXPLAIN_MARGIN，决定 7 A）：系统语音比每秒 4 字慢时不被下一句打断。 */
export const EXPLAIN_MARGIN = 1.15;

/**
 * 讲解念的文字，照模板 explain.order：呼吸 → 做法 → 要点 → 常见错误 → 发力；
 * 模板发布了提醒的，开头的提醒（start）放最前、末尾的（end）放最后。
 */
export function explainText(c: CourseCues, reminders: CourseReminder[] = []): string {
  const at = (w: "start" | "end") => reminders.filter((r) => r.at === w).map((r) => r.text);
  // 一句本身已经用句末标点收尾的（呼吸节奏原文多以"。"结尾），不再补一个"。"，免得念出"。。"、多算一个字
  const parts = [...at("start"), c.breath, c.how, c.points, c.errors, c.force, ...at("end")].filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim());
  return parts.map((x, i) => (i === parts.length - 1 || /[。！？!?]$/.test(x) ? x : `${x}。`)).join("");
}

/** 一段讲解留几秒：字数（不算空白，标点照算：念的时候要停顿）÷ 每秒几个字 × 余量，向上取整。 */
export function explainSeconds(c: CourseCues, charsPerSecond: number, reminders: CourseReminder[] = []): number {
  const chars = [...explainText(c, reminders).replace(/\s/g, "")].length;
  return Math.ceil((chars / charsPerSecond) * EXPLAIN_MARGIN);
}
