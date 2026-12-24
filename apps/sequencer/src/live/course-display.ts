import { courseLabel, courseTitle, isLessonProduct, recordedTitle, type Course } from "@yangxia/course-core";

/** 只读视图。旧课程的原名也参与开播摘要，不能为换标题改写原件。 */
export function courseDisplay(course: Course) {
  const lesson = courseLabel(course);
  const title = lesson?.title ?? courseTitle(course);
  const { source, coaching } = course;
  const part = coaching?.part;
  const state = [
    lesson && source.type === "减量" && "减量周",
    coaching?.training && (source.week === 1 ? "培训" : "保留讲解"),
  ].filter(Boolean);
  // 版本和分段与主仓记录共用相同的后缀。自建、已编辑的课程原名不拆解。
  const primary = lesson ? recordedTitle(course) : title;
  const suffix = lesson ? primary.slice(title.length).replace(/^ · /, "")
    : [source.half && "半量", part && `第 ${part.n} 部分，共 ${part.of} 部分`].filter(Boolean).join(" · ");
  const details = [lesson?.category, ...state, suffix].filter(Boolean).join(" · ");
  const label = [title, details].filter(Boolean).join(" · ");
  const pilot = source.plan === "yangxia.plans/1" && isLessonProduct(source.product);
  const needsReview = pilot && !lesson && !course.edited;
  const phase = source.phase ? source.phase + "期"
    : lesson ? source.product.endsWith("（稳定期）") ? "稳定期" : "起始期" : "";
  // 当天调整版不在离线导出范围。即使从旧库或文件打开也不应给出对应媒体按钮。
  const adjusted = pilot && (source.variant === "short" || source.variant === "grip" || source.variant?.startsWith("minimum-") === true);
  // 编辑后仍可辨认出处，但不得据此恢复主课名称或分类。
  return { title, details, label, mapped: !!lesson, hasOrigin: pilot, needsReview, adjusted, phase };
}

export const ADJUSTED_MEDIA = "当天调整版请在手机上核对，不提供对应的离线音频、视频和字幕。";

function circuitStart(course: Course) {
  return (course.coaching?.part?.n ?? 1) === 1 && courseLabel(course)?.category === "综合";
}

/** 缺字段的旧课须重新导出。后续分课只看本部分，不反推前一部分的内容。 */
export function followNotice(course: Course): string | undefined {
  if (!course.source.plan) return;
  if (!course.offlineFollow) return "旧课可能缺少另做项目和顺序，请重新导出。";
  if (!course.offlineFollow.length && course.source.variant !== "short" && circuitStart(course)) {
    return "未能核对另做项目，请查看原安排。";
  }
}

/** 另做项目属于本次交付，不能从主名、场地或相同动作推导。 */
export function mediaScope(course: Course): string[] {
  const { coaching, offlineFollow, source } = course;
  const notes: string[] = [];
  if (coaching?.manualAlternate) notes.push("平板肩点请到「今天」看手动卡和顺序。");
  const notice = followNotice(course);
  if (notice) notes.push(notice);
  if (offlineFollow?.length) {
    const cardio = offlineFollow.find(item => item.at === 0 && ["动感单车", "单车有氧", "徒手有氧"].includes(item.name));
    if (cardio && circuitStart(course)) {
      notes.push(source.half
        ? "按半量安排核对，文件不含有氧，不照全量补做。"
        : `文件不含${cardio.name}。请先核对本周另做安排。`);
    }
    notes.push("请保留原课，到「今天 → 照成品另做」核对顺序和本次用量。");
  }
  if (coaching?.explain) notes.push("跟练文件不含安卓授权的自录讲解。");
  return notes;
}
