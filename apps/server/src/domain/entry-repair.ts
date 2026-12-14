// 旧档资格只读检查。网页、排课和最终写入都必须从真实档案推导，不接受调用方指定年度起算日。
import type { EntryHistoryTarget } from "../api/contracts.ts";
import type { DatabaseSync } from "node:sqlite";
import {
  addDays,
  ageAt,
  annualFrom,
  assessRules,
  buildAssessContext,
  checkRecord,
  dateInZone,
  intakeConditions,
  isCalendarDate,
  missingScreening,
  notCoveredItems,
  productInfo,
  screeningValidityDays,
  validateAssessment,
  type IntakeCondition,
} from "@yangxia/course-core";
import { loadProfileState } from "../db/bundle.ts";
import { AppError, type ProfileRowMeta } from "../db/lock.ts";
import type { TemplatesSnapshot } from "../templates/manager.ts";
import { assertRepairable, birthdayMonth, readRepairProgress, type RepairProgress } from "./prepare-store.ts";

type Block = "devices" | "history" | "assessment" | "identity" | "age" | "notStarted" | "screening" | "other";
export type RepairDecision = {
  historyTarget?: EntryHistoryTarget;
  complete: boolean;
  eligible: boolean;
  annual: boolean;
  annualFrom?: string;
  repair: boolean;
  existingEntry?: boolean;
  missingScreening?: boolean;
  needsScreening?: boolean;
  reason?: string;
  blockedReason?: Block;
  hasProgress?: boolean;
  needsProgressReview?: boolean;
  expiresOn?: string;
  annualCondition?: IntakeCondition;
  progress?: RepairProgress;
};

// 不把真实历史压成一条笼统错误。只向有权管理者提供可查的记录类别和日期，不带私人内容。
function historyInfo(db: DatabaseSync, meta: ProfileRowMeta): { reason: string; historyTarget?: EntryHistoryTarget } | null {
  const day = (v: unknown) => {
    if (typeof v !== "string") return "";
    if (isCalendarDate(v)) return v;
    const when = new Date(v);
    return Number.isFinite(when.valueOf()) ? dateInZone(when, meta.timezone) : "";
  };
  const detail = (historyTarget: EntryHistoryTarget, when: unknown, label: string, path: string) => ({
    historyTarget,
    reason: `原档已有${label}${day(when) ? "（" + day(when) + "）" : ""}。请到“${path}”核对，不能移动原来的首次开始日。`,
  });
  const last = (sql: string) => db.prepare(sql).get(meta.id);
  const course = last("SELECT status,updated_at FROM courses WHERE profile_id=? ORDER BY updated_at DESC LIMIT 1");
  if (course?.status === "invalidated") return detail("invalidated", course.updated_at, "作废课程", "排课中心 → 作废了的课");
  if (course?.status === "active") return detail("courses", course.updated_at, "已发布课程", "排课中心 → 已发布课程");
  const session = last("SELECT started_at FROM workout_sessions WHERE profile_id=? ORDER BY started_at DESC LIMIT 1");
  if (session) return detail("sessions", session.started_at, "练习记录", "排课中心 → 近期练习记录");
  const assessment = last("SELECT assess_date FROM assessments WHERE profile_id=? ORDER BY assess_date DESC LIMIT 1");
  if (assessment) return detail("assessments", assessment.assess_date, "评估记录", "评估与复盘 → 评估 → 做过的评估");
  const review = last("SELECT start_date FROM reviews WHERE profile_id=? ORDER BY start_date DESC LIMIT 1");
  if (review) return detail("reviews", review.start_date, "周复盘", "评估与复盘 → 周复盘");
  const doc = last("SELECT created_at,doc_type FROM documents WHERE profile_id=? ORDER BY created_at DESC LIMIT 1");
  if (doc)
    return detail(
      "docs",
      doc.created_at,
      doc.doc_type === "plan" ? "个人计划单" : doc.doc_type === "menu" ? "菜单" : "月度总结",
      "饮食与模板 → 已保存资料",
    );
  const event = last("SELECT local_day FROM day_events WHERE profile_id=? ORDER BY local_day DESC LIMIT 1");
  if (event) {
    const local = day(event.local_day);
    const segments = JSON.parse(meta.profile_json).segments;
    const shown =
      local &&
      segments?.some(({ start }: { start: string }) => isCalendarDate(start) && start <= local && local <= addDays(start, 6));
    if (shown) return detail("day", local, "当天记录", "排课中心 → 每周状态与其他运动");
    return {
      reason: `原档已有当天记录${local ? "（" + local + "）" : ""}。该日期不在原训练周内，网页周摘要无法查看。请保留原档，在原设备核对，不能移动首次开始日。`,
    };
  }
  if (course) return { reason: "原档有已归档或已被替换的课程，不能重设首次开始日。请保留原档。" };
  if (last("SELECT 1 FROM agent_pending_confirmations WHERE profile_id=? AND status IN ('pending','processing')"))
    return { reason: "养夏助手中还有待确认或处理中的操作，请先核对相关对话，再回来重新检查。" };
  return null;
}

// 一条同名但日期过晚、成品不符或校验有误的记录不能当作“已完成”，也不能当作空档。
function validEntry(db: DatabaseSync, meta: ProfileRowMeta, t: TemplatesSnapshot, now: Date) {
  const { bundle } = loadProfileState(db, meta.id);
  const items = bundle.assessments.filter((a) => a.raw?.kind === "入门");
  const first = bundle.profile.segments?.[0];
  if (!first || !items.length || (items.length !== 1 && items.some((a) => a.raw.entryEvidence))) return false;
  const ctx = buildAssessContext(bundle, t, { now });
  return items.some(
    (a) =>
      isCalendarDate(a.raw.date) &&
      a.raw.date <= first.start &&
      a.raw.date <= dateInZone(now, meta.timezone) &&
      (!a.raw.product || a.raw.product === first.product) &&
      !validateAssessment(a.raw).some((i) => i.level === "error") &&
      !checkRecord(ctx, a, first.product, true).some((i) => i.level === "error"),
  );
}

export function inspectRepair(
  db: DatabaseSync,
  meta: ProfileRowMeta,
  t: TemplatesSnapshot,
  now: Date,
  operator: string,
): RepairDecision {
  const p = JSON.parse(meta.profile_json),
    today = dateInZone(now, meta.timezone);
  const state: RepairDecision = { eligible: false, complete: false, annual: false, repair: p.startDate !== today };
  const block = (blockedReason: Block, reason: string): RepairDecision => ({ ...state, blockedReason, reason });
  if (isCalendarDate(p.screening?.date)) state.annual = !!annualFrom(p, t.manifest, t.rules, today);
  const first = db.prepare("SELECT 1 FROM assessments WHERE profile_id=? AND kind='入门'").get(meta.id);
  if (first) {
    state.existingEntry = true;
    state.historyTarget = "assessments";
    const receipt = repairReceipt(db, meta.id);
    if (receipt?.incomplete) return block("assessment", "未核实到本次补办的两份完整记录。请保留原档，查看原评估，不要重复提交。");
    if (validEntry(db, meta, t, now)) return { ...state, annual: false, complete: true };
    return block(
      "assessment",
      "已有入门记录，但日期、成品或依据与首周不符。请在“评估与复盘 → 评估 → 做过的评估”核对原记录，不能重复补办。",
    );
  }
  const ar = assessRules(t.rules),
    info = productInfo(t.manifest, p.product);
  const days = screeningValidityDays(t, p.product),
    sc = p.screening;
  if (
    !ar ||
    !info ||
    !days ||
    !t.rules ||
    !t.plans ||
    !isCalendarDate(sc?.date) ||
    sc.date > today ||
    (sc.annualFrom !== undefined && (!isCalendarDate(sc.annualFrom) || sc.annualFrom > sc.date))
  )
    return block("other", "无法核实原筛查日期或配套计划，不能自行推算年度复评日期。请保留原档和原始资料。");
  const due = annualFrom(p, t.manifest, t.rules, today);
  state.annual = !!due;
  state.annualFrom = due;
  if (
    !["a18", "a40"].includes(p.age) ||
    meta.age !== p.age ||
    info.age !== p.age ||
    !p.birth ||
    ageAt(p, today, ar.assess).age !== p.age
  )
    return block("age", "当前年龄或成品不符合成人首次补办要求。请核对出生年月和适用阶段，不能补做原年龄段的测试。");
  if (p.startDate > today) return block("notStarted", "档案的第 1 周从 " + p.startDate + " 开始，请到档案当地开始日再核对。");
  try {
    assertRepairable(db, meta, "inspect");
  } catch (err) {
    if (!(err instanceof AppError && err.code === "ENTRY_REPAIR_BLOCKED")) throw err;
    const kind = (err.details as { blockedReason: Block }).blockedReason;
    const history = kind === "history" ? historyInfo(db, meta) : null;
    return { ...block(history?.historyTarget === "assessments" ? "assessment" : kind, err.message), ...history };
  }
  state.expiresOn = addDays(sc.date, days);
  state.missingScreening = missingScreening(t.manifest, p).length > 0;
  state.needsScreening = state.missingScreening || state.expiresOn < today;
  if (state.needsScreening)
    return block(
      "screening",
      state.missingScreening
        ? "请先到“家庭与档案 → 请补齐安全筛查 → 打开筛查”逐项核对并保存，再回来办理首次入门。"
        : "筛查已过期，请到“家庭与档案 → 重新核对安全筛查 → 重新筛查”按实际日期保存，回来一起补办入门和年度复评。",
    );
  if (ageAt(p, sc.date, ar.assess).age !== p.age || info.phase !== "起始" || meta.product !== p.product)
    return block("age", "原筛查和当前年龄段或成品不一致，请保留原档核对。不能改写原筛查日。");
  const screening = Object.fromEntries(sc.answers.map((x: { item: string; answer: string }) => [x.item, x.answer]));
  if (notCoveredItems(t.manifest, p.age).some((q) => screening[q.item] === "是"))
    return block("other", "这份计划不适用。请停止测试和训练，核对原筛查。");
  // 对原成品可保留到的最后一天。筛查是否过期仍单独根据原有效期判定。
  const nextAge = birthdayMonth(p.birth, p.age === "a18" ? 40 : 65);
  if (nextAge && nextAge + "-01" <= state.expiresOn) state.expiresOn = addDays(nextAge + "-01", -1);
  const progress = readRepairProgress(db, meta, t.templateHash, today, operator);
  // 没有已存评估或体重记录，按本次原题决定是否需要重新核对这个条件。
  const annualCondition =
    state.annual && !progress?.annualCondition && ["home", "bw"].includes(info.venue)
      ? intakeConditions(t.rules, info.code, { screening, conditions: p.conditions }).find((c) => c.name === "重度肥胖")
      : undefined;
  return {
    ...state,
    eligible: true,
    hasProgress: !!progress && !progress.needsReview,
    needsProgressReview: !!progress?.needsReview,
    annualCondition,
    progress,
  };
}

export function repairReceipt(db: DatabaseSync, id: string) {
  const r = db
    .prepare(
      `SELECT new_start AS date,original_start AS previousStart,entry_id AS entryId,annual_id AS annualId
    FROM entry_start_changes WHERE profile_id=?`,
    )
    .get(id) as { date: string; previousStart: string; entryId: string | null; annualId: string | null } | undefined;
  if (!r) return;
  if (!r.annualId) return { ...r, annual: false, incomplete: false };
  const read = (key: unknown, kind: string) => {
    if (typeof key !== "string" || typeof r.date !== "string") return;
    const row = db
      .prepare("SELECT assessment_json FROM assessments WHERE profile_id=? AND id=? AND kind=? AND assess_date=?")
      .get(id, key, kind, r.date);
    if (!row) return;
    const raw = JSON.parse(String(row.assessment_json));
    if (raw.kind !== kind || raw.date !== r.date || validateAssessment(raw).some((i) => i.level === "error")) return;
    return raw;
  };
  const entry = read(r.entryId, "入门"),
    annual = read(r.annualId, "触发");
  const valid =
    entry?.entryEvidence?.activatedOn === r.date &&
    annual?.reasons?.length === 1 &&
    annual.reasons[0] === "满一年" &&
    !annual.tests &&
    !annual.body &&
    !annual.prereqs &&
    !annual.entryEvidence &&
    annual.base === undefined;
  return { ...r, annual: !!valid, incomplete: !valid };
}
