// 来自配套训练单的离线副本。旧记录、离线包只按完整成品与原键匹配，绝不改写开播内容。
import catalog from "../../../contracts/lesson-catalog.json" with { type: "json" };
import type { Course, CourseSource } from "./types.ts";

export interface LessonLabel { title: string; category: "力量" | "综合" }
export type LessonCatalog = Record<string, LessonLabel & { kind: "主课" }>;
type LessonCourse = Pick<Course, "name" | "source" | "blocks" | "edited">;

export const lessonProducts = () => Object.keys(catalog);

function offlineTable(product?: string | null): LessonCatalog | undefined {
  if (!product || !Object.hasOwn(catalog, product)) return;
  return catalog[product as keyof typeof catalog] as LessonCatalog;
}

export function isLessonProduct(product?: string | null): boolean {
  return !!offlineTable(product);
}

/** 目录只能描述该成品已经有的课。旧发布物整体没有目录时才允许走离线副本。 */
export function matchesLessonCatalog(product: string, table: LessonCatalog | undefined): boolean {
  const expected = offlineTable(product);
  if (!expected) return table === undefined;
  return !!table && Object.keys(expected).length === Object.keys(table).length &&
    Object.entries(expected).every(([day, ref]) => {
      const entry = table[day];
      return entry?.title === ref.title && entry.category === ref.category && entry.kind === ref.kind;
    });
}

export function lessonLabel(product?: string | null, day?: string | null, variant?: string | null): LessonLabel | undefined {
  const table = offlineTable(product);
  if (!table || !day || !Object.hasOwn(table, day)) return;
  if (variant === "minimum-push" || variant === "minimum-squat") {
    return { title: variant === "minimum-push" ? "俯卧撑" : "徒手深蹲", category: "力量" };
  }
  if (variant && variant !== "short" &&
      !(product?.includes("纯徒手版") && ((variant === "grip" && day === "D") || (variant === "low-bar" && day === "C")))) return;
  const { title, category } = table[day];
  return { title, category };
}

/** 只核本成品和段型的日键。旧记录可能没有阶段和段型，原编号仍由导入端单独核对。 */
export function isLessonDay(product: string, day?: string, type?: string, phase?: string): boolean {
  const table = offlineTable(product);
  if (!table || !day || !Object.hasOwn(table, day)) return false;
  const stable = product.endsWith("（稳定期）");
  if (phase && phase !== (stable ? "稳定" : "起始")) return false;
  if (type === "减量") return !stable && ["A", "B+C", "D"].includes(day);
  return (!type || type === "标准") && day !== "B+C";
}

/** 只转换本成品的显示层。版本、来源周、分段仍各有独立字段。 */
function sourceLabel(src?: CourseSource): LessonLabel | undefined {
  if (!src || src.plan !== "yangxia.plans/1" || !isLessonDay(src.product, src.day, src.type, src.phase)) return;
  if (src.half && src.variant) return;
  return lessonLabel(src.product, src.day, src.variant);
}

export function courseLabel(course: LessonCourse): LessonLabel | undefined {
  if (course.edited) return;
  const label = sourceLabel(course.source);
  if (label && course.source.variant?.startsWith("minimum-")) {
    const items = course.blocks?.flatMap(b => b.items) ?? [];
    if (items.length !== 1 || !items[0]?.name) return;
    return { ...label, title: items[0].name };
  }
  return label;
}

function fallback(course: Pick<Course, "name" | "source" | "edited">) {
  return !course.edited && course.source?.plan === "yangxia.plans/1" && offlineTable(course.source.product)
    ? "待核对的课程" : course.name;
}

export function courseTitle(course: LessonCourse): string {
  return courseLabel(course)?.title ?? fallback(course);
}

/** 历史记录只有来源和原名时，仍保留可核实的半量、调整和分段信息。 */
export function recordedTitle(course: Pick<Course, "name" | "source" | "edited"> & Partial<Pick<Course, "blocks" | "coaching">>): string {
  const label = course.edited ? undefined : course.blocks ? courseLabel(course as LessonCourse) : sourceLabel(course.source);
  if (!label) return fallback(course);
  const { variant, half } = course.source;
  if (!course.blocks && variant?.startsWith("minimum-")) return "最低可行 · 待核对具体动作";
  const part = course.coaching?.part;
  const suffix = part ? `第 ${part.n} 部分，共 ${part.of} 部分` : undefined;
  const state = half ? "半量" : variant === "short" ? "精简版" : variant?.startsWith("minimum-") ? "最低可行"
    : variant === "grip" ? "握力累了换超人式" : variant === "low-bar" ? "固定低杠反向划船" : undefined;
  return [label.title, state, suffix].filter(Boolean).join(" · ");
}

/** 原始机器键仍可用于旧命令，中文参数只能命中本成品的唯一条目。 */
export function lessonDay(product: string, input: string): string {
  return Object.entries(offlineTable(product) ?? {}).find(([, label]) => label.title === input)?.[0] ?? input;
}

export function lessonDayText(product: string | undefined, day: string): string {
  return lessonLabel(product, day)?.title ?? (offlineTable(product) ? "待核对的课程" : `${day} 日`);
}
