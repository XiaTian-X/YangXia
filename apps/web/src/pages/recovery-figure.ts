// 与安卓共用一份已审的线段数据。网页端不接受来自档案或网络的 SVG。
import drawings from "../../../android/app/src/main/resources/recovery-figures.json" with { type: "json" };

export type RecoveryDrawing = typeof drawings[number];
export const closingName = "猫牛式和婴儿式";

export interface RecoveryFigureProps {
  name: string;
  side?: number;
  alternative?: boolean;
  enabled?: boolean;
}

// 0 是不分侧或纯预览。第几侧不表示左、右，不能据此翻转原图。
export function recoveryDrawing({ name, side = 0, alternative = false, enabled = true }: RecoveryFigureProps, child = false) {
  if (!enabled || alternative || ![0, 1, 2].includes(side)) return;
  const closing = name === closingName;
  const key = closing ? (child ? "婴儿式" : "猫牛式") : name;
  if (!closing && key === "猫牛式") return;
  const drawing = drawings.find(entry => entry.name === key);
  if (!drawing || (!drawing.sided && side !== 0)) return;
  return drawing;
}

export function figureSide(sided: boolean, side: number) {
  if (!sided) return "不分侧";
  if (side === 2) return "换另一侧 · 图仅示原例，以本侧文字为准";
  return (side === 1 ? "第一侧" : "两侧都做") + " · 图仅示原例，按原文辨侧";
}
