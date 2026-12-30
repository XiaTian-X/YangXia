import { courseIdFor, courseLabel, type Course } from "@yangxia/course-core";

export type PreviewName = "dead-bug" | "shoulder-tap" | "ytw";
export interface PreviewDrawing {
  name: PreviewName;
  views: [string, string];
  hint: string;
  frames: number;
  ms: number;
  tracks: number[][];
  shapes: {
    kind: "line" | "ellipse" | "circle" | "polyline";
    coords: number[];
    stroke?: number;
    fill?: number;
    width?: number;
    dash?: boolean;
  }[];
}

// 开包、拖入都核当前编排器的完整打包标记。只限制新示意，不影响旧文件载入。
export function previewVersion(root: ParentNode, exported: string | null, expected: string): string | null {
  if (!exported) return null;
  const markers = root.querySelectorAll<HTMLMetaElement>("meta[name=yangxia-package]");
  if (markers.length !== 1 || markers[0].content !== expected) return null;
  return /^format=yangxia\.package\/1;motions=(v2026\.12\.13);motionsHash=[a-f0-9]{64};source=[a-f0-9]{64}$/.exec(expected)?.[1] ?? null;
}

const HOME = "18-39岁-居家版";
const BODY = "18-39岁-纯徒手版";

/** 仅用于已通过 validateCourse 的实收课程。只读本部分，不回填 figure 或推测缺失项目。 */
export function coursePreview(course: Course, version: string | null): PreviewName | undefined {
  const { source: src, coaching, offlineFollow } = course;
  const { week, day, type, segment, product, offlineId } = src;
  const part = coaching?.part;
  if (!version || version !== src.templates || course.edited || !offlineFollow || !offlineId || !/^[a-f0-9]{32}$/.test(offlineId) ||
      course.age !== "a18" || src.phase !== "起始" || week < 1 || week > 4 || !segment || !day ||
      (type !== "标准" && type !== "减量") || src.variant || !courseLabel(course) ||
      courseIdFor(product, segment, type, week, day, !!src.half, part) !== course.id) return;
  const items = course.blocks.flatMap(b => b.items);
  const bugs = items.filter(i => i.exercise === "dead-bug");
  const manual = coaching?.manualAlternate;
  const separate = offlineFollow.filter(row => row.name === "俯卧 YTW");
  if (items.some(i => i.exercise === "shoulder-tap" || i.exercise === "ytw")) return;
  // 另做和手动项在拆分边界归前一部分，不能让改过位置和说明的同名项冒充原项。
  const between = (at: number, before: string, after: string) =>
    items[at - 1]?.exercise === before && (items[at]?.exercise === after ||
      (!!part && part.n < part.of && at === items.length));
  if (product === HOME && day === "A" && !manual && !separate.length && bugs.length === 1) {
    const [bug] = bugs;
    const t = bug.tempo;
    if (bug !== items.at(-1) || (part && part.n !== part.of) ||
        (items.length > 1 ? items.at(-2)?.exercise !== "plank" : !part)) return;
    if (bug.name === "死虫式" && bug.mode === "alternating" && bug.alternate?.first === "rightLeg" &&
        !bug.perSide && !bug.figure && !bug.duration && t?.start === "up" && t.up === 2 && t.down === 2 && !t.top && !t.bottom &&
        bug.quote.at(-1) === "慢慢伸直右腿同时左手向头顶伸 → 收回 → 换边" &&
        (!bug.cues || bug.cues.how === "仰卧抬起屈膝的双腿，双手指天，慢慢伸出左手和右腿，收回后换边")) return "dead-bug";
  }
  if (product === BODY && day === "B" && manual && !bugs.length && !separate.length) {
    if (manual.exercise === "shoulder-tap" && manual.level === 2 && manual.name === "平板肩点·标准" &&
        between(manual.at, "wall-angel", "side-plank") &&
        manual.cues.how === "双手撑地做高位平板，双脚分开比肩宽，一手轻碰对侧肩膀，停一下，放回再换手" &&
        manual.cues.breath?.trim() && manual.quote.at(-1) === "碰到停一下，把气呼完 → 吸气，放回约 1 秒 → 换另一只手") return "shoulder-tap";
  }
  if (product === HOME && (day === "C" || day === "B+C") && !manual && !bugs.length && separate.length === 1) {
    // 另做项没有动作编号。须与原交付的本部分位置和整句相符，不能从热身或标题猜出。
    const [{ at, reason }] = separate;
    if (day === "C" ? !between(at, "rear-fly", "superman") : !between(at, "db-shoulder-press", "plank")) return;
    const where = at === items.length ? "本部分播放结束后" : `在「${items[at].name}」前暂停`;
    const wording = src.half ? "本次 1 组，每个字母 12 次。" : "本次 2 组，每个字母 12 次，组间休息 60 秒。";
    if (reason === `${where} · ${wording}一组是 Y、T、W 各 12 次`) return "ytw";
  }
}
