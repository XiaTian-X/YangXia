// 与安卓共用一份已审的线段数据。网页端不接受来自档案或网络的 SVG。
import drawings from "../../../android/app/src/main/resources/recovery-figures.json" with { type: "json" };

import cooldown from "../../../android/app/src/main/resources/guide-figures-cooldown.json" with { type: "json" };
import warmup from "../../../android/app/src/main/resources/guide-figures-warmup.json" with { type: "json" };
import preview from "../../../android/app/src/main/resources/guide-figures-preview.json" with { type: "json" };
import standing from "../../../android/app/src/main/resources/guide-figures-standing.json" with { type: "json" };
import routes from "../../../android/app/src/main/resources/guide-figures-index.json" with { type: "json" };

export interface RecoveryDrawing {
  name: string;
  views: string[];
  sided: boolean;
  hint: string;
  second: string | null;
  frames: number;
  ms: number;
  large?: boolean;
  tracks: number[][];
  shapes: {
    kind: string; coords: number[]; fill?: number; stroke?: number; dash?: boolean; width?: number; rx?: number;
  }[];
}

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
  const drawing = uniqueDrawing(drawings, key);
  if (!drawing || (!drawing.sided && side !== 0)) return;
  return drawing;
}

export function figureSide(sided: boolean, side: number) {
  if (!sided) return "不分侧";
  if (side === 2) return "换另一侧 · 图仅示原例，以本侧文字为准";
  return (side === 1 ? "第一侧" : "两侧都做") + " · 图仅示原例，按原文辨侧";
}

const packs: Record<string, RecoveryDrawing[]> = { recovery: drawings, cooldown, warmup, standing, preview };
const labels = new Map([["dead-bug", "死虫式"], ["shoulder-tap", "平板肩点"], ["ytw", "俯卧 YTW"]]);
export const figureTitle = (name: string) => labels.get(name) ?? name;
export const letterFrames = [14, 44, 74];

export function validDrawing(art: RecoveryDrawing) {
  const bound = art.large ? 840 : 420;
  return Number.isInteger(art.frames) && art.frames > 1 && Number.isInteger(art.ms) && art.ms > 0 &&
    Array.isArray(art.views) && art.views.length === 2 && art.views.every(v => typeof v === "string" && v.length) &&
    Array.isArray(art.tracks) && art.tracks.every(t => Array.isArray(t) && (t.length === 1 || t.length === art.frames)
      && t.every(v => Number.isFinite(v) && v >= 0 && v <= bound)) &&
    Array.isArray(art.shapes) && art.shapes.length > 0 && art.shapes.every(s => {
      if (!s || !Array.isArray(s.coords) || !s.coords.every(i => Number.isInteger(i) && i >= 0 && i < art.tracks.length)) return false;
      const n = s.coords.length;
      switch (s.kind) {
        case "line": case "rect": case "ellipse": return n === 4;
        case "circle": return n === 3;
        case "polyline": case "polygon": return n >= (s.kind === "polygon" ? 6 : 4) && n % 2 === 0;
        default: return false;
      }
    });
}

// 重名先撤整项，不能过滤后碰巧留下第一张。
export function uniqueDrawing(pack: RecoveryDrawing[], name: string) {
  if (!Array.isArray(pack)) return;
  const matches = pack.filter(d => d?.name === name);
  if (matches.length === 1 && validDrawing(matches[0])) return matches[0];
}

export function guideDrawing(scope: string, name: string, side = 0, still = false) {
  // 现有双图均为同一示例的两个视角，没有另一侧的独立轨迹。
  if (side !== 0 && side !== 1) return;
  const entries = routes.filter(r => r.scope === scope && r.name === name);
  const route = entries[0];
  if (entries.length !== 1 || !Object.hasOwn(packs, route.pack) || (!route.sided && side !== 0)) return;
  const expected = name === closingName ? ["猫牛式", "婴儿式"] :
    name === "手腕" ? ["先让指尖朝前", "适应了：指尖朝向膝盖"] : [name];
  if (route.panels.length !== expected.length || route.panels.some((p, i) => p !== expected[i])) return;
  const panels: RecoveryDrawing[] = [];
  for (const key of route.panels) {
    const art = uniqueDrawing(packs[route.pack], key);
    if (!art || art.sided !== route.sided || (key === "ytw" && art.frames <= letterFrames[2])) return;
    panels.push(art);
  }
  // 仅核过两个独立姿势的首帧。相邻的同形帧也不能替代原审定位置。
  const hold = route.hold === 0 && !route.sided && panels.length === 1 && route.pack === "recovery" &&
    ["背阔肌", "婴儿式"].includes(name) && ["rest", "cooldown"].includes(scope) ? 0 : undefined;
  if (still && hold === undefined) return;
  return { panels, hold };
}

export function hasGuideFigure(scope: string, name: string, side = 0, still = false) {
  return guideDrawing(scope, name, side, still) !== undefined;
}

export interface GuideFigureProps {
  /** 仅整套收尾可交给宿主同步图文。0 为猫牛式，1 为婴儿式。 */
  closingPanel?: 0 | 1;
  scope: string;
  name: string;
  side?: number;
  still?: boolean;
  enabled?: boolean;
  beforePlay?: () => boolean;
  stopKey?: number | string | boolean;
}
