import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  buildAssessContext, doctorNeed, fridayRecoveryWindow, preExportErrors, profileDayState, trainingHistory,
  type DayState,
} from "@yangxia/course-core";
import type { CalendarEntry, ScheduleCalendar } from "../api/contracts.ts";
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

export function verifiedStretchGuides(original: ScheduleCalendar["stretchGuides"], recovery: boolean) {
  const result: NonNullable<ScheduleCalendar["stretchGuides"]> = {};
  for (const key of ["rest", "A"] as const) {
    const guide = original?.[key];
    if (!guide || (key === "rest" && !recovery)) continue;
    if (createHash("sha256").update(JSON.stringify(guide)).digest("hex") === guideDigests[key]) result[key] = guide;
  }
  return result.rest || result.A ? result : undefined;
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
