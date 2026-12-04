// 计划单、排课预览和发布采用同一份档案、时区、轮换及加项依据。
import { severeObese } from "./goals.ts";
import { type AssessContext, cardioMode, cardioText, productInfo } from "./assess.ts";
import { dateInZone, resolveTimeZone } from "./date.ts";
import { coursePartOf, currentSegment, trainingCount } from "./plan.ts";
import { currentAddOns } from "./senior.ts";
import { trainingExportFor } from "./training.ts";

export function weeklyCardio(ctx: AssessContext, week: number, offline = false): string | undefined {
  const seg = currentSegment(ctx.profile);
  if (!seg) return;
  const info = productInfo(ctx.manifest, seg.product);
  const start = ctx.profile.segments.filter((s: { n: number; week: number }) => s.n === seg.n && s.week === week).at(-1)?.start;
  if (!info || typeof start !== "string") return;
  const mode = cardioMode(ctx.rules, ctx.profile, info, seg.n, week, ctx.reviewData, {
    severe: severeObese(ctx, start, info.code),
  });
  // 离线包只交付当周安排，不携带推导时用到的个人条件。
  if (mode) return cardioText(offline ? { ...mode, why: "照当周核定安排" } : mode) + (mode.duration ? "" : mode.interval && mode.mode === "稳态"
    ? "。只看成品的稳态安排，不套用间歇轮数。时长拿不准先核对" : "。时长照成品这一周的写法");
}

export function dayContext(ctx: AssessContext, week: number, day: string) {
  const seg = currentSegment(ctx.profile)!;
  const now = ctx.now ?? new Date();
  const tz = resolveTimeZone(ctx.timeZone, ctx.profile);
  // 每次轮换按练过几次算：同一天同一节课的几部分只算一次；
  // 今天拆成几部分只练了一部分的不算（重新发布这一天时，后面几部分照样用同一个选择）
  const todayLocal = dateInZone(now, tz);
  const dated = ctx.sessions
    .filter((s) => s.raw.course?.source?.day === day && s.raw.course?.source?.segment === seg.n)
    .map((s) => ({ raw: s.raw, date: typeof s.raw?.startedAt === "string" ? dateInZone(new Date(s.raw.startedAt), tz) : "" }));
  // 练习记录只带课程 id 和 source：第几部分从 id 认（id 由 source 和第几部分算出来）
  const partOf = (x: { raw: any }) => {
    const c = x.raw?.course;
    return typeof c?.id === "string" && c.source ? coursePartOf(c.id, c.source) ?? undefined : undefined;
  };
  const todayParts = dated.filter((x) => x.date === todayLocal && (partOf(x)?.of ?? 1) > 1);
  const halfDone = todayParts.length > 0 && new Set(todayParts.map((x) => partOf(x)!.n)).size < Math.max(...todayParts.map((x) => partOf(x)!.of));
  const previous = halfDone ? dated.filter((x) => !todayParts.includes(x)) : dated;
  const sessionsDone = trainingCount(previous);
  const lastRotation: Record<string, string> = {};
  // 首周两项都做，不带轮换选择。跳过这项、只练了其他动作或今天拆课还没练完，都不推进。
  for (const { raw } of [...previous].sort((a,b) => Date.parse(a.raw.startedAt) - Date.parse(b.raw.startedAt))) {
    if (raw.edited || !Array.isArray(raw.items)) continue;
    for (const [group,move] of Object.entries(raw.course?.source?.picks ?? {})) {
      if (typeof move === "string" && raw.items.some((i: any) => i.exercise === move && !i.skipped && i.setsDone > 0))
        lastRotation[group] = move;
    }
  }
  const wkStart = ctx.profile.segments.filter((s: { n: number; week: number }) => s.n === seg.n && s.week === week).at(-1)?.start;
  const addOns = typeof wkStart === "string" ? currentAddOns(ctx, wkStart) : undefined;
  return { sessionsDone, lastRotation, addOns, cardioAdvice: weeklyCardio(ctx, week), training: trainingExportFor(ctx, week) };
}
