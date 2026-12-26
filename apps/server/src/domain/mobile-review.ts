import type { DatabaseSync } from "node:sqlite";
import {
  assessRules, buildAssessContext, isCalendarDate, maxWeek, preExportErrors, productInfo, type DayState,
} from "@yangxia/course-core";
import { canPerformOnProfile, isTeenMemberAccount, type AuthActor } from "../auth/permissions.ts";
import type { LoadedProfileState } from "../db/bundle.ts";
import { pilotProduct } from "../db/calendar.ts";
import type { TemplatesSnapshot } from "../templates/manager.ts";
import { currentReview } from "./review-history.ts";

/** 仅在完整取回今天时给本人定位原周。提示不能代替网页的授权、复盘或放行核对。 */
export function mobileReviewGuide(
  db: DatabaseSync, actor: AuthActor, state: LoadedProfileState, t: TemplatesSnapshot, now: Date, day: DayState,
) {
  const { meta, bundle } = state;
  if (actor.sessionKind !== "mobile_account" || actor.boundProfileId !== null ||
      meta.is_managed !== 0 || meta.owner_user_id !== actor.userId || meta.member_user_id !== null ||
      meta.identity_state !== "active" || meta.adult_pending || meta.review_incomplete || meta.withdraw_requested_at ||
      !canPerformOnProfile(actor, meta, "manage") || isTeenMemberAccount(db, actor)) return;
  if (day.blocked || day.conflict || day.pendingIds.length || day.medicalIds.length || day.fallIds.length ||
      day.recoveries.length || bundle.calendar?.paused) return;

  // 独立提示缺少依据时省略。不要让旧档的复盘问题阻止本次取课或补传。
  try {
    const date = day.date;
    const review = currentReview(buildAssessContext(bundle, t, { now }), date);
    if (!review?.due) return;
    const { current, saved, mastery } = review;
    const { start, week, product } = current;
    const info = productInfo(t.manifest, product);
    if (!info || !pilotProduct(info) || info.age !== meta.age || info.phase !== "起始" ||
        (current.phase ?? "起始") !== info.phase || !t.plans?.products[product] || !assessRules(t.rules) ||
        !isCalendarDate(start) || !Number.isInteger(week) || week < 1 || week > maxWeek(info.phase, t.rules)) return;
    // 历史缺项、冲突及段末只指向排课中心，不能把它们当成本周可直接推进的依据。
    const check = meta.has_conflict || !day.recheckOn || day.recheckOn <= date ||
      (saved && week === maxWeek(info.phase, t.rules)) || preExportErrors(bundle, t, { now }).length > 0;
    const kind = check ? "check" : saved ? "decide" : "review";
    return { kind, start, week, date, ...(mastery ? { attempt: mastery.attempt } : {}) };
  } catch {
    return;
  }
}
