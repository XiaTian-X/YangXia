import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  buildAssessContext, doctorNeed, fridayRecoveryWindow, preExportErrors, profileDayState, trainingHistory,
  PLANS_FORMAT, positionedFollow, type Course, type DayState, type ExportResult, type ProductPlan, type ReadinessSpec,
} from "@yangxia/course-core";
import type { CalendarEntry, DayPreview, ScheduleCalendar } from "../api/contracts.ts";
import type { AuthActor } from "../auth/permissions.ts";
import type { LoadedProfileState } from "../db/bundle.ts";
import { options } from "../db/calendar.ts";
import type { TemplatesSnapshot } from "../templates/manager.ts";

// 只为已核过的原件标章节及开放周五恢复选修。摘要覆盖发布物的完整 JSON（安卓校验其解码后的表示）。
// 即便总时长相同，动作、回位或保护说明变了也不能套旧章节。不同用途独立回退。
const guideDigests = {
  rest: "1e3ef831d03575cf38d95628495eb71f00af0d9354b91b7e0cf008ef547bd562",
  A: "5987cfefd66918d96c2b57d634fe4f1bd73557726af2a2f6606f14307a738ac6",
};

const digest = (source: unknown) => createHash("sha256").update(JSON.stringify(source)).digest("hex");

export function verifiedStretchGuides(original: ScheduleCalendar["stretchGuides"], recovery: boolean) {
  const result: NonNullable<ScheduleCalendar["stretchGuides"]> = {};
  for (const key of ["rest", "A"] as const) {
    const guide = original?.[key];
    if (!guide || (key === "rest" && !recovery)) continue;
    if (digest(guide) === guideDigests[key]) result[key] = guide;
  }
  return result.rest || result.A ? result : undefined;
}

// 随课图按用途和整套原件分别核对。不能以活动表的同名项覆盖实际整理，也不以合练名拼两份表。
const warmupDigests: Record<string, string> = {
  A: "022490cdb514f59ab24e9c4343540d0323e01565b9c27aaf70849480a5264bd8",
  B: "a2a43f7507cc1ca7ca9081520dacffdc90e59ea0de1502c3e0852316cfe1d279",
  C: "98d58a2bfd9eb876bdaf64620e3816dffecbec85d2febed6ef598b661d3b01bd",
};
const cooldownDigests: Record<string, string> = {
  A: guideDigests.A,
  B: "1f296029072774bf93ad853e1511f53899f4dbba929e4937c2c02990c366a0f0",
  C: "7d7d8d8ea01fc83c5bc5880ae603ba2d2217cbecaa27f3876661a3a9902ab177",
  D: "af0dfe877abbd47b169384007de8f601b3d66f3ca289a59010aac254fc78a787",
};
// 练前预览只认本成品对应的训练单行、阶梯和讲解。核过原件仍需有本次的实际动作或另做项。
const exampleDigests = {
  "dead-bug": "9ffcf3f2332b913c04cee2532762f094f63ea6cc0b18904e682dce9416402fb7",
  "shoulder-tap": "63456d4521c95d88471558859566589583a800f7d9e3cc6a804b019421633a01",
  ytw: "e4c018dbc84057e8fc450a3801bf4a4d1c0bcc4249ddc84d1d693e4518fd5c92",
};

type Figures = NonNullable<DayPreview["figures"]>;
export function verifiedDayFigures(templateHash: string, plan: ProductPlan, spec: ReadinessSpec,
  course: Course, parts: Course[] | null, follow: ExportResult["follow"], preview: DayPreview) {
  const { product, segment, week, type, day, phase, half } = course.source;
  const home = product === "18-39岁-居家版";
  if (!templateHash || (!home && product !== "18-39岁-纯徒手版") || spec.age !== "a18" ||
      spec.venue !== (home ? "home" : "bw") || plan.venue !== spec.venue || plan.age !== spec.age ||
      course.age !== spec.age || course.source.plan !== PLANS_FORMAT || course.source.variant || course.edited ||
      !segment || !day || phase !== "起始" || !Number.isInteger(week) || week < 1 || week > 4 ||
      (type !== "标准" && type !== "减量")) return;
  const figures: Figures = { templateHash, product, segment, week, type, day, half: !!half };
  const warmup = spec.warmups?.[day], cooldown = spec.stretches?.[day];
  if (home && !(half && (day === "D" || spec.schedule?.manualBefore[day]))) {
    if (warmup && digest(warmup) === warmupDigests[day]) figures.warmup = warmup;
    if (cooldown && digest(cooldown) === cooldownDigests[day]) figures.cooldown = cooldown;
  }
  const exercise = !home ? "shoulder-tap" : day === "A" ? "dead-bug" : "ytw";
  const rows = plan.rows.filter(r => r.moves.includes(exercise));
  if (digest([rows, plan.ladders[exercise], plan.cues?.[exercise]]) === exampleDigests[exercise]) {
    const courses = parts ?? [course];
    courses.forEach((part, i) => {
      const visible = parts ? preview.parts?.[i] : preview;
      if (!visible || part.edited || part.age !== course.age ||
          JSON.stringify(part.source) !== JSON.stringify(course.source)) return;
      if (exercise === "dead-bug") {
        const items = part.blocks.flatMap(b => b.items);
        const index = items.findIndex(item => item.exercise === exercise && item.mode === "alternating" &&
          item.alternate?.first === "rightLeg" && item.name === "死虫式");
        if (index >= 0 && visible.moves[index] === items[index].name)
          (figures.examples ??= []).push({ exercise, part: i + 1, index, text: visible.moves[index] });
        return;
      }
      const manual = part.coaching?.manualAlternate;
      if (exercise === "shoulder-tap" && (manual?.exercise !== exercise || manual.level !== 2 || manual.name !== "平板肩点·标准")) return;
      const index = positionedFollow(follow, courses, i).findIndex(f => f.name === exercise);
      const text = visible.follow[index];
      if (text?.startsWith(exercise === "ytw" ? "俯卧 YTW · " : "平板肩点 · "))
        (figures.examples ??= []).push({ exercise, part: i + 1, index, text });
    });
  }
  return figures.warmup || figures.cooldown || figures.examples ? figures : undefined;
}

// 暂停会撤销原安排，换版后仍可能保留为旧发布。两者都要按原日期核实已有事实。
// 普通活动之间沿用既有规则，只有本次或原件是选修时才检查该边界。
export function priorRecovery(db: DatabaseSync, id: string, date: string, selecting: "elective" | "ordinary", templateHash: string) {
  return !!db.prepare(`SELECT 1 FROM calendar_entries
    WHERE profile_id=? AND local_day=? AND (status='retired' OR (status='published' AND template_hash IS NOT ?))
      AND week_start IS NOT NULL AND slot IN ('stretch','ride')
      AND (json_extract(intent,'$.activityState')='started' OR completed_event_id IS NOT NULL
        OR (json_extract(intent,'$.elective')='full-stretch' AND json_extract(intent,'$.activityState')='skipped'))
      AND (?='elective' OR json_extract(intent,'$.elective')='full-stretch') LIMIT 1`).get(id, date, templateHash, selecting);
}

/** 仅开放给本人自管的当前一段。用同一段最后一遍的掌握结论，不能从已进第二周反推。 */
export function eligibleRecovery(db: DatabaseSync, state: Pick<LoadedProfileState, "bundle" | "meta">,
  t: TemplatesSnapshot, actor: AuthActor, now: Date) {
  const { meta, bundle } = state;
  if (actor.sessionKind === "mobile_bound" || actor.boundProfileId !== null || actor.userId !== meta.owner_user_id ||
      meta.is_managed !== 0 || meta.member_user_id !== null || meta.identity_state !== "active" ||
      meta.age !== "a18" || meta.has_conflict || meta.review_incomplete || meta.adult_pending ||
      meta.withdraw_requested_at || bundle.dayConflict || bundle.extraIssues?.length) return;
  const current = options(state, t);
  if (!current || current.seg.phase !== "起始" || current.seg.type !== "标准") return;
  const { spec, seg, policy } = current;
  const window = fridayRecoveryWindow(spec, seg.product, seg.week, policy.reduced, policy.start);
  if (!window || priorRecovery(db, meta.id, window.date, "elective", t.templateHash) || !verifiedStretchGuides(spec.stretches, true)?.rest) return;
  const ctx = buildAssessContext(bundle, t, { now });
  if (!doctorNeed(ctx).ok || !trainingHistory(ctx).some(h => h.n === seg.n && h.outcome === "mastered") ||
      preExportErrors(bundle, t, { now }).length || !normalRecoveryDay(profileDayState(bundle, t, window.date))) return;
  return window;
}

export function normalRecoveryDay(s: DayState) {
  return s.decision === "照常" && !s.conflict && !s.blocked && !s.starts.length &&
    !s.pendingIds.length && !s.medicalIds.length && !s.recoveries.length && !s.fallIds.length &&
    !Object.values(s.symptoms).some(Boolean) && (!s.allowedRelax || s.allowedRelax.includes("stretch"));
}

// 原留空、主课、普通拉伸或慢骑只能先明确处理，不能在选修操作中一起换掉。
export function keepsRecoveryWindow(e: CalendarEntry) {
  return e.kind === "recovery" && (e.elective === "full-stretch" || e.relaxId !== "ride" && e.relaxId !== "stretch");
}
