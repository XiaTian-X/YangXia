// 移动端同步专用端点（同时支持账号登录态与扫码绑定 mobile_bound 严格白名单）。
import { registerMobileVoices } from "./mobile-voices.ts";
import { trainingHistory, preExportErrors } from "@yangxia/course-core";
import { Hono, type Context } from "hono";
import { z } from "zod";
import { addDays, courseLabel, recordedTitle, type Course, type ReadinessEvent, buildAssessContext, offlineTiming, currentSegment, dateInZone, DECLARATION, gymSlotSwap, missingScreening, revertibleItems, scheduleWindow } from "@yangxia/course-core";
import { buildPlayerPlan } from "@yangxia/course-core/player";
import { assertProfileAccess, listAccessibleProfiles, manages, type AuthActor } from "../auth/permissions.ts";
import { requireClientVersion, requireIdentityClient, requireTeenSafety, speechUpgrade, supportsGymSwaps, supportsSpeech, supportsTeenSafety } from "../auth/client-version.ts";
import { trainingReadiness } from "../templates/readiness.ts";
import { abortTurnsForProfile } from "../agent/service.ts";
import type { ServerContext } from "../context.ts";
import { ActivityAction, recordActivityAction } from "../domain/activity-window.ts";
import { eligibleRecovery, normalRecoveryDay } from "../domain/friday-recovery.ts";
import { originalDeviceActive, sameActivityDevice } from "../domain/activity-device.ts";
import { actualAssignments, intents, performed, pilotProduct, planState, stretchRecordsOn } from "../db/calendar.ts";
import { loadProfileState, type CourseDbRow, type LoadedProfileState } from "../db/bundle.ts";
import { currentDay, mobileWeekStart, productOf, submitDayEvent } from "../domain/day-ops.ts";
import { mobileReviewGuide, previousReviewNotice } from "../domain/mobile-review.ts";
import { conflictStart, pendingEndRepair } from "../domain/review-history.ts";
import { pilotEnd } from "../domain/end-revision.ts";
import { AppError, type ProfileRowMeta } from "../db/lock.ts";
import { ChangeTarget, changeNotice, confirmChange } from "../domain/change-plan.ts";
import { assertConsent, assertNotWithdrawn, confirmConsentOp, mobileConsent, requestWithdrawOp } from "../domain/consent-ops.ts";
import { withdrawalsPath } from "../domain/withdraw.ts";
import { courseRowToEnvelope, submitMobileSessionOp, trainingWeekNow, updatePlaybackOp } from "../domain/profile-ops.ts";

// 作废列表不下发原信封。半量与分段由手机按独立字段标注，其他调整要随标题保留。
function invalidatedTitle(snapshot: string): string | undefined {
  const course = JSON.parse(snapshot) as Course;
  const label = courseLabel(course);
  if (!label) return;
  return course.source.variant ? recordedTitle({ ...course, coaching: undefined }) : label.title;
}

const MotionsBatchSchema = z.object({
  ids: z.array(z.string().min(1).max(80)).max(60),
  knownHashes: z.record(z.string(), z.string()).optional(),
});

const SubmitSessionSchema = z.object({
  profileId: z.string().uuid().optional(),
  session: z.record(z.string(), z.unknown()),
  idempotencyKey: z.string().min(1).max(120).optional(),
  courseRecordId: z.string().uuid().optional(),
  courseSnapshotHash: z.string().min(1).max(128).optional(),
  startEventId: z.string().min(1).max(120).optional(),
  completed: z.boolean().optional(),
  replace: z.boolean().optional(),
});

const UpdatePlaybackSchema = z.object({
  profileId: z.string().uuid().optional(),
  expectedVersion: z.number().int().positive().optional(),
  playback: z.object({
    breathLead: z.union([z.number().int().min(0).max(10), z.literal("all")]).optional(),
    breathAfter: z.enum(["quiet", "pluck"]).optional(),
    countTiming: z.enum(["on-up", "on-rep"]).optional(),
  }),
});

/** 手机只确认本人那一份，旧客户端默认训练。健康信息只有一份。 */
const MobileConsentSchema = z.object({
  profileId: z.string().uuid().optional(),
  kind: z.enum(["风险告知", "健康信息"]),
  scope: z.enum(["训练", "菜单"]).default("训练"),
  seenVersion: z.string().min(1).max(80),
}).refine((b) => b.scope !== "菜单" || b.kind === "风险告知", "菜单只单独确认风险告知");
const MobileWithdrawSchema = z.object({ profileId: z.string().uuid().optional(), requestId: z.string().uuid().optional() });

function resolveTargetProfileId(actor: AuthActor, requested?: string | null): string {
  if (actor.sessionKind === "mobile_bound") {
    if (!actor.boundProfileId) throw new AppError(403, "BOUND_DEVICE_FORBIDDEN", "设备未绑定档案");
    if (requested && requested !== actor.boundProfileId) {
      throw new AppError(403, "BOUND_DEVICE_FORBIDDEN", "扫码绑定设备只能访问已绑定的单个档案");
    }
    return actor.boundProfileId;
  }
  if (!requested) throw new AppError(400, "PROFILE_ID_REQUIRED", "请提供 profileId");
  return requested;
}

// 仅原版本已经签发、且档案从未变更授权的会话可不带编号补传。
function checkUploadGrant(c: Context, ctx: ServerContext, actor: AuthActor, meta: { grant_id?: string; grant_changed?: number }) {
  const grant = c.req.header("x-yangxia-grant");
  if (grant && grant === meta.grant_id) return;
  if (grant === undefined && !meta.grant_changed && ctx.getDb().prepare(
    "SELECT 1 FROM auth_sessions WHERE id=? AND identity_protocol=0 AND kind<>'web'"
  ).get(actor.sessionId)) return;
  throw new AppError(409, "GRANT_CHANGED", "档案授权已变化，请保留本机待传记录并核对身份。");
}

function mobileScheduleWindow(actor: AuthActor, meta: ProfileRowMeta, pilot: boolean, now: Date) {
  if (!pilot || actor.sessionKind !== "mobile_account" || !manages(actor, meta) || meta.adult_pending) return;
  const { through, nextStart } = scheduleWindow(now, meta.timezone);
  return { through, nextStart };
}

function daySnapshot(c: Context, ctx: ServerContext, actor: AuthActor, source: string | LoadedProfileState,
  purpose: "read" | "receipt" | "verified" = "read", request?: "today" | { courseId: string }) {
  const db = ctx.getDb();
  const t = ctx.templates.current();
  const { meta, bundle, activeCourseRows } = typeof source === "string" ? loadProfileState(db, source, { now:ctx.now() }) : source;
  const id = meta.id;
  const now = ctx.now();
  const screeningRequired = missingScreening(t.manifest, bundle.profile).length > 0;
  const consent = !screeningRequired && meta.age !== "a06" ? mobileConsent(db, t, actor, meta) : null;
  const allowed = consent && !consent.blocked;
  const plan = planState(db, id);
  const teenReceipt = purpose !== "read" && meta.age === "a13";
  const locksOnly = teenReceipt && (!supportsTeenSafety(c) || (plan.managed && c.req.header("x-yangxia-calendar") !== "1"));
  const readiness = allowed && !locksOnly ? trainingReadiness(t, productOf(bundle)) : null;
  if (purpose === "read" && allowed) requireReadable(c, readiness, meta.age);
  // 升级时风险告知可能已过期。只在补传回执中按“收记录”核对健康确认，不向取课入口放行。
  const canCollectDayEvents = !!readiness || ((teenReceipt || purpose === "verified") && !!consent &&
    !meta.withdraw_requested_at && !consent.status.items.some(item => item.needsHealthUpdate));
  const today=dateInZone(now,bundle.timeZone);
  // 旧端不能预取未来的选修当普通活动，选修当天照常给出原有升级与补传入口。
  const assignments=plan.paused || !readiness ? [] : actualAssignments(db,id,bundle,t.templateHash,today,"9999-12-31")
    .filter(a => !a.elective || a.date === today || supportsRecovery(c));
  const pilot=pilotProduct(readiness);
  const window=mobileScheduleWindow(actor,meta,pilot,now);
  const canManage=!!window;
  const weekStart=readiness && mobileWeekStart(bundle);
  const weekEnd=weekStart ? addDays(weekStart,6) : undefined;
  const inWeek=!!weekStart && !!weekEnd && today>=weekStart && today<=weekEnd;
  // 按日期发布可预取，只有当天对应批次可开练。无日期课没有这个约束，起日前不下发正文、声音或可用编号。
  const held=!plan.managed && (!weekStart || today<weekStart);
  const available=activeCourseRows.filter(r=>r.batch_id && !plan.paused && !bundle.extraIssues?.length && (!plan.managed ||
    assignments.some(a=>a.id===r.assignment_id && a.batchId===r.batch_id)));
  const facts=readiness ? performed(db,id,bundle) : null;
  const noToday=!plan.paused && !assignments.some(a=>a.date===today);
  const old=noToday && (canManage || purpose==="read" && plan.managed && readiness)
    ? intents(db,id,"published",today,today) : [];
  // 当日已无有效时段时，网页除实练和完成外，还会锁住原来进行中或已跳过的活动（activityLocks）。
  const locked=facts?.locked.has(today) || old.some(row=>row.activityState);
  // 不把草稿内容下发给跟练账号，也不根据空列表推断本人选择了休息。
  let todayHint:string|undefined;
  if (canManage && noToday) {
    // 跨周后原日只能查阅或撤回，不能提示重新发布旧课或发布草稿。
    if (old.some(a=>a.entry.kind==="empty")) todayHint="rest";
    else if (inWeek) todayHint=old.length ? (locked ? "locked" : "expired") :
      intents(db,id,"draft",today,today).length ? "draft" : undefined;
  }
  // 能管理代管档案不等于本人。仅返回本档今天的入口资格，不返回身份原因或任何试听记录。
  const seg = currentSegment(bundle.profile);
  const listeningOn = readiness && inWeek && pilot && canManage && !plan.paused && !meta.has_conflict && !meta.review_incomplete &&
      !meta.adult_pending && actor.sessionKind === "mobile_account" && actor.boundProfileId === null &&
      meta.owner_user_id === actor.userId && meta.is_managed === 0 && meta.member_user_id === null && meta.identity_state === "active" &&
      seg?.product === "18-39岁-居家版" && seg.phase === "起始" ? today : undefined;
  // 仅限本人已通过培训的居家起始标准第二周。只读辨认不改变 readiness、开练资格或原训练单。
  let stretchReadingOn: string | undefined;
  if (listeningOn && plan.managed && seg?.type === "标准" && seg.week === 2 &&
      !assignments.some(a => a.date === today && a.kind === "formal") &&
      !intents(db,id,"published",today,today).some(a=>a.entry.kind === "formal")) {
    try {
      if (trainingHistory(buildAssessContext(bundle, t, { now })).some(h => h.n === seg.n && h.outcome === "mastered") &&
          !preExportErrors(bundle, t, { now }).length) stretchReadingOn = today;
    } catch { /* 阅读证据不全不影响原课和补传。 */ }
  }
  const day = canCollectDayEvents ? currentDay(db, id, bundle, t, today) : null;
  const recovery = assignments.find(a => a.elective && a.date === today);
  // 当天限制收紧后仍可在原机结束。持有原件不能推出当天还能开始或确认完成。
  const ownStart = recovery?.activityState !== "started" || sameActivityDevice(db, id, today, recovery.id, actor);
  const fridayRecoveryOwnerOn = supportsRecovery(c) && !meta.has_conflict && !bundle.dayConflict &&
    recovery && !recovery.completed &&
    recovery.activityState !== "skipped" && actor.sessionKind === "mobile_account" && actor.boundProfileId === null &&
    meta.owner_user_id === actor.userId && meta.is_managed === 0 && meta.member_user_id === null &&
    (ownStart || !originalDeviceActive(db, id, today, recovery.id, actor, now)) ? today : undefined;
  const fridayRecoveryOn = fridayRecoveryOwnerOn && ownStart && day && normalRecoveryDay(day) &&
    eligibleRecovery(db, { meta, bundle }, t, actor, now)?.date === today ? today : undefined;
  const calendar={...plan,templateHash:t.templateHash,assignments,
    stretched:readiness ? stretchRecordsOn(bundle, today) : [],
    ...(readiness ? { stretchedOn: today } : {}),
    ...(fridayRecoveryOwnerOn ? { fridayRecoveryOwnerOn } : {}),
    ...(fridayRecoveryOn ? { fridayRecoveryOn } : {}),
    ...(listeningOn ? { listeningOn } : {}),
    ...(stretchReadingOn ? { stretchReadingOn } : {}),
    ...(weekStart ? {weekStart,weekEnd} : {}),
    ...(pilot ? {pilot,canManage,todayHint,hintDate:today,...window} : {}),
    ...(canManage && weekStart && held && available.length ? {awaitingStart:true} : {})};
  const dayState = day ? {
    ...day, calendar,
    ...(!readiness || meta.has_conflict ? { recheckOn: today, halfReminder: false }
      : offlineTiming(buildAssessContext(bundle, t, { now }))),
  } : null;
  // 同批各版本和拆分部分一起交付。只筛正文和允许保留的行号，隐藏正式课时段会把餐后活动误判成非训练日。
  const eligible = readiness && !held ? available : [];
  const withheld = new Set(supportsSpeech(c) ? [] : eligible
    .filter(row => (JSON.parse(row.course_json) as Course).coaching?.speech !== undefined)
    .map(row => row.batch_id));
  const readable = eligible.filter(row => !withheld.has(row.batch_id));
  let speechBlocksToday = false;
  if (withheld.size) {
    const slots = assignments.filter(a => a.date === today);
    // 旧端的 426 是整屏提示。独立活动、旧课和待处理的不适仍需原有入口。
    speechBlocksToday = !!dayState && !dayState.blocked && !dayState.conflict && !dayState.pendingIds.length &&
      !dayState.fallIds.length && !dayState.medicalIds.length && !meta.has_conflict &&
      (!plan.managed ? !readable.length : slots.some(a => a.batchId && withheld.has(a.batchId) && !a.completed) &&
        !slots.some(a => a.kind === "recovery" && !a.completed && a.activityState !== "skipped"));
    if (request && (request === "today" ? speechBlocksToday :
        eligible.some(row => row.id === request.courseId && withheld.has(row.batch_id))))
      throw new AppError(426, "UPGRADE_REQUIRED", speechUpgrade);
  }
  // 只向完整的「今天」提供本日提示，不传出草稿、失效时段或锁定原因。旧端不能将锁定误读为请重发。
  const scheduleNotice = purpose === "read" && dayState && readiness && !meta.adult_pending && !meta.has_conflict &&
    !bundle.extraIssues?.length && !dayState.blocked && !dayState.conflict && !dayState.starts.length &&
    !dayState.pendingIds.length && !dayState.medicalIds.length && !dayState.fallIds.length && !dayState.recoveries.length &&
    (!dayState.recheckOn || dayState.recheckOn > today) && noToday && calendar.managed &&
    inWeek &&
    old.some(row => row.entry.kind !== "empty" && row.weekStart === calendar.weekStart &&
      row.product === currentSegment(bundle.profile)?.product)
      ? (locked ? { date: today, locked: true } : { date: today, expired: true }) : undefined;
  return {
    serverNow: now.toISOString(),
    profileVersion: meta.version,
    timezone: meta.timezone,
    screeningRequired,
    canCollectDayEvents,
    // 旧端重登后没有当天缓存。若「今天」只能提示升级，已核实的补传沿用受限收件，不能凭回执建可练缓存。
    readiness: readiness && !(purpose === "verified" && speechBlocksToday) ? { ...readiness, version: 1 } : null,
    dayState, scheduleNotice,
    ...(withheld.size && request === "today" ? { message: speechUpgrade } : {}),
    activeCourseRecordIds: readable.map(r=>r.id).sort(),
  };
}

// 协议 3 会拒绝包含陌生版本的整份当天规则，包括还没有发布替代课的档案。
function needsGymUpgrade(c: Context, spec: ReturnType<typeof trainingReadiness>) {
  return !supportsGymSwaps(c) && !!spec?.variants.some(v => gymSlotSwap(v.id));
}

function requireReadable(c: Context, spec: ReturnType<typeof trainingReadiness>, age: string | null) {
  requireTeenSafety(c, age);
  if (age === "a13" && spec?.age !== "a13")
    throw new AppError(409, "READINESS_UNAVAILABLE", "青少年练前规则不完整，请先更新配套模板，再联网刷新。");
  if (needsGymUpgrade(c, spec)) {
    throw new AppError(426, "UPGRADE_REQUIRED", "请安装支持健身房逐项器材核对的新版养夏，再联网取课。待传记录仍可同步。");
  }
}

function requireCurrentRules(c: Context, ctx: ServerContext, meta: ProfileRowMeta) {
  const product = currentSegment(JSON.parse(meta.profile_json))?.product ?? meta.product ?? "";
  requireReadable(c, trainingReadiness(ctx.templates.current(), product), meta.age);
}

function requireCalendar(c:Context,managed?:boolean) {
  if(managed && c.req.header("x-yangxia-calendar")!=="1")
    throw new AppError(426,"UPGRADE_REQUIRED","请升级至支持周课表和计划暂停的养夏。未传记录仍能补传。");
}

function supportsRecovery(c: Context) {
  return c.req.header("x-yangxia-recovery") === "1" && c.req.header("x-yangxia-activities") === "1";
}

function unsupportedActivities(c: Context, snapshot: ReturnType<typeof daySnapshot>) {
  const entries = snapshot.dayState?.calendar.assignments;
  return !supportsRecovery(c) && entries?.some(a => a.elective) ||
    c.req.header("x-yangxia-activities") !== "1" && entries?.some(a => a.activityState);
}
function requireActivitySupport(c:Context,snapshot:ReturnType<typeof daySnapshot>) {
  if (!supportsRecovery(c) && snapshot.dayState?.calendar.assignments.some(a => a.elective))
    throw new AppError(426,"UPGRADE_REQUIRED","今天有全身拉伸选修，请更新养夏后刷新。待传记录仍可补传。");
  if (unsupportedActivities(c,snapshot))
    throw new AppError(426,"UPGRADE_REQUIRED","本次安排含单次活动状态，请更新养夏后刷新。待传记录仍可补传。");
}

type Receipt = { receiptKind: "day"; receiptRequestId: string }
  | { receiptKind: "session"; receiptRequestId: string; receiptStartEventId: string };

// 迟到的不适可能在入库时撤掉新版课。旧端取缓存发生在补传前，不能只看撤课后的可读状态。
function needsReceiptLock(c: Context, ctx: ServerContext, actor: AuthActor, id: string) {
  return !supportsSpeech(c) && c.req.header("x-yangxia-receipt") === "1" &&
    !daySnapshot(c, ctx, actor, id, "verified").readiness;
}

function uploadReceipt(c: Context, ctx: ServerContext, actor: AuthActor, id: string, proof?: Receipt, lockBefore = false) {
  const verified = proof && c.req.header("x-yangxia-receipt") === "1";
  const snapshot = daySnapshot(c, ctx, actor, id, verified ? "verified" : "receipt");
  if (verified && snapshot.dayState) {
    const receipt = { ...proof, receiptProfileId: id };
    const { calendar, date } = snapshot.dayState;
    if (!lockBefore && snapshot.readiness && !unsupportedActivities(c, snapshot) && !needsGymUpgrade(c, snapshot.readiness) &&
        (!calendar.managed || c.req.header("x-yangxia-calendar") === "1")) return { ...snapshot, ...receipt };
    // 仅在原事实已收且本次请求可核实时出具。不能据此续期或沿用原来的任何可练时段。
    return { ...snapshot, ...receipt, receiptOnly: true, readiness: null, activeCourseRecordIds: [],
      dayState: { ...snapshot.dayState, recheckOn: date, halfReminder: false, calendar: {
        managed: calendar.managed, paused: calendar.paused, templateHash: calendar.templateHash,
        pauseId: calendar.pauseId, pauseDate: calendar.pauseDate, resumedPauseIds: calendar.resumedPauseIds,
        assignments: [], stretched: [],
      } } };
  }
  // 旧端仍需当天限制和版本才能确认补传并出队。不给新规则，也不保留旧缓存的开练资格。
  if (unsupportedActivities(c, snapshot) && snapshot.dayState) return {
    ...snapshot, readiness: null, activeCourseRecordIds: [],
    dayState: { ...snapshot.dayState, recheckOn: snapshot.dayState.date },
  };
  return needsGymUpgrade(c, snapshot.readiness) || (snapshot.dayState?.calendar.managed && c.req.header("x-yangxia-calendar")!=="1") ? { ...snapshot, readiness: null, activeCourseRecordIds: [] } : snapshot;
}

export function registerMobileRoutes(
  app: Hono<{ Variables: { actor: AuthActor } }>,
  ctx: ServerContext,
): void {
  registerMobileVoices(app, ctx, (c, actor, id) => {
    const daily = daySnapshot(c, ctx, actor, resolveTargetProfileId(actor, id));
    requireCalendar(c, daily.dayState?.calendar.managed);
    requireActivitySupport(c, daily);
    return daily.activeCourseRecordIds;
  });

  app.get("/api/mobile/profiles/:id/version",c=>{
    requireIdentityClient(c);
    const actor=c.get("actor");
    const id=resolveTargetProfileId(actor,c.req.param("id"));
    const meta=assertProfileAccess(ctx.getDb(),actor,id,"read_basic");
    checkUploadGrant(c,ctx,actor,meta);
    assertNotWithdrawn(meta);
    // 手机以此判断旧缓存能否继续使用。即使版本号没变，也要复核青少年规则和客户端。
    if (meta.age === "a13") requireCurrentRules(c, ctx, meta);
    // 周六预排开放或档案所在地跨日时，档案版本本身可能不变。
    const now=ctx.now();
    const product=currentSegment(JSON.parse(meta.profile_json))?.product ?? meta.product ?? "";
    const window=mobileScheduleWindow(actor,meta,pilotProduct(trainingReadiness(ctx.templates.current(),product)),now);
    return c.json({version:meta.version,templateHash:ctx.templates.current().templateHash,
      date:dateInZone(now,meta.timezone),nextStart:window?.nextStart});
  });

  app.get("/api/mobile/profiles", (c) => {
    requireIdentityClient(c);
    const actor = c.get("actor");
    const db = ctx.getDb();
    const rows = listAccessibleProfiles(db, actor).filter(p=>!p.adult_pending && p.identity_state==="active");
    return c.json({
      profiles: rows.map((r) => {
        const parsed = JSON.parse(r.profile_json) as Record<string, unknown>;
        return {
          id: r.id,
          grantId: r.grant_id, grantChanged: !!r.grant_changed,
          code: r.code,
          age: r.age,
          stage: r.stage,
          product: r.product,
          timezone: r.timezone,
          version: r.version,
          isManaged: r.is_managed === 1,
          hasWorkoutCourses: r.age !== "a06",
          hasConflict: r.has_conflict === 1,
          playback: parsed.playback ?? {},
        };
      }),
    });
  });

  // 换版前读取目标成品的告知。手机只能写本人这一条，管理者账号不能在手机代填。
  app.get("/api/mobile/change-notice", c => {
    const actor = c.get("actor"), db = ctx.getDb();
    const meta = assertProfileAccess(db,actor,resolveTargetProfileId(actor,c.req.query("profileId")),"read_basic");
    return c.json(changeNotice(db,ctx.templates.current(),actor,meta,ctx.now(),c.req.query("product")));
  });
  app.post("/api/mobile/change-notice", async c => {
    const data = ChangeTarget.extend({profileId:z.string().uuid(),kind:z.enum(["健康信息","风险告知"]),seenVersion:z.string().min(1).max(80)}).strict().parse(await c.req.json());
    const actor = c.get("actor"), db = ctx.getDb(), id = resolveTargetProfileId(actor,data.profileId);
    assertProfileAccess(db,actor,id,"read_basic");
    return c.json(confirmChange(db,ctx.templates.current(),actor,id,ctx.now(),data.expectedVersion,data.product,
      {kind:data.kind,by:"本人",seenVersion:data.seenVersion}));
  });

  // 有记录的确认（S1b）：要哪几条、告知全文；在手机上确认本人那一份
  app.get("/api/mobile/consents", (c) => {
    const actor = c.get("actor");
    const db = ctx.getDb();
    const meta = assertProfileAccess(db, actor, resolveTargetProfileId(actor, c.req.query("profileId")), "read_basic");
    return c.json({ declaration: DECLARATION, ...mobileConsent(db, ctx.templates.current(), actor, meta, { allNotices: true, includeMenu: c.req.query("includeMenu") === "1" }) });
  });

  app.post("/api/mobile/consents", async (c) => {
    const actor = c.get("actor");
    const body = MobileConsentSchema.parse(await c.req.json());
    const db = ctx.getDb();
    const profileId = resolveTargetProfileId(actor, body.profileId);
    const before = assertProfileAccess(db, actor, profileId, "read_basic");
    if (body.scope === "菜单") assertNotWithdrawn(before);
    confirmConsentOp(db, withdrawalsPath(ctx.config.dataDir), ctx.templates.current(), actor, profileId, { kind: body.kind, by: "本人", scope: body.scope, seenVersion: body.seenVersion }, ctx.now());
    const meta = assertProfileAccess(db, actor, profileId, "read_basic");
    return c.json({ ok: true, ...mobileConsent(db, ctx.templates.current(), actor, meta, { allNotices: true, includeMenu: body.scope === "菜单" }) }, 201);
  });

  // 本人在手机上撤回（决定 5）：立即停课、停助手；删档案在网页上做
  app.post("/api/mobile/withdraw", async (c) => {
    const actor = c.get("actor");
    // 兼容旧绑定端不带正文或发 {}。损坏的非空正文不能降级成“撤回绑定档”。
    const raw = await c.req.text();
    let parsed: unknown;
    try { parsed = raw === "" ? {} : JSON.parse(raw); }
    catch { throw new AppError(400, "INVALID_JSON", "撤回请求不完整，请先核对当前状态。"); }
    const body = MobileWithdrawSchema.parse(parsed);
    const db = ctx.getDb();
    const profileId = resolveTargetProfileId(actor, body.profileId);
    assertProfileAccess(db, actor, profileId, "read_basic");
    const now = ctx.now();
    const res = requestWithdrawOp(db, withdrawalsPath(ctx.config.dataDir), actor, profileId, now);
    abortTurnsForProfile(db, profileId);
    // 只在事务提交后回显本次请求。旧端仍读取原有两个字段。
    return c.json({ ok: true, ...res, ...(body.requestId ? {
      requestId: body.requestId, profileId, withdrawRequestedAt: now.toISOString(),
    } : {}) });
  });

  app.get("/api/mobile/today", (c) => {
    requireIdentityClient(c);
    const actor = c.get("actor");
    const db = ctx.getDb();
    const profileId = resolveTargetProfileId(actor, c.req.query("profileId"));
    if (assertProfileAccess(db, actor, profileId, "read_basic").identity_state !== "active")
      throw new AppError(409, "IDENTITY_PAUSED", "请先在网页核对档案归属。");
    ctx.templates.recheckProfile(db, profileId, ctx.now());
    const meta = assertProfileAccess(db, actor, profileId, "read_basic");
    const profile = JSON.parse(meta.profile_json) as Record<string, unknown>;
    const serverNow = ctx.now().toISOString();

    if (meta.age === "a06") {
      return c.json({
        profile: {
          id: meta.id,
          grantId: meta.grant_id, grantChanged: !!meta.grant_changed,
          code: meta.code,
          age: meta.age,
          stage: meta.stage,
          product: meta.product,
          timezone: meta.timezone,
          version: meta.version,
          hasConflict: meta.has_conflict === 1,
        },
        supported: false,
        message: "6–12 岁家长版不导出跟练课程，请前往网页端查看计划正文。",
        declaration: DECLARATION,
        playback: {},
        activeCourses: [],
        invalidatedCourses: [],
        serverNow,
      });
    }

    // 缺确认（或者本人撤回了）：不给课，手机先显示确认页；换了服务商的不停课，只提示可以重新确认
    const consent = mobileConsent(db, ctx.templates.current(), actor, meta);
    // 只给通用指路。绑定、只读账号没有档案管理权限，不返回具体欠项、评估或回执。
    let entryAction: "review_on_web" | "history_locked" | undefined;
    if (!consent.blocked && ["a18", "a40"].includes(meta.age ?? "")) {
      if (actor.sessionKind === "mobile_bound" || (actor.sessionKind === "mobile_account" && !manages(actor, meta))) {
        // 只读客户端始终使用相同的帮助入口，不通过字段是否存在泄露评估状态。
        entryAction = "review_on_web";
      } else if (actor.sessionKind === "mobile_account" &&
        !db.prepare("SELECT 1 FROM assessments WHERE profile_id=? AND kind='入门'").get(profileId)) {
        entryAction = "history_locked";
      }
    }
    const state = loadProfileState(db, profileId, { now:ctx.now() });
    const daily = daySnapshot(c, ctx, actor, state, "read", "today");
    const conflict = manages(actor, meta) && meta.conflict_json ? JSON.parse(meta.conflict_json) : null;
    const previous = conflict && !consent.blocked && daily.dayState?.calendar.canManage
      ? previousReviewNotice(db, state, ctx.templates.current(), new Date(daily.serverNow)) : undefined;
    if (previous) conflict.message = previous;
    else if (conflict && !consent.blocked && pilotEnd(state.bundle, ctx.templates.current())) {
      const focus = conflictStart(db, state, new Date(daily.serverNow));
      const repair = pendingEndRepair(db,state,ctx.templates.current(),new Date(daily.serverNow));
      if (focus) conflict.message = (repair?.message ?? conflict.message ?? "请先同步所有设备，再核对原周。") +
        ` 用浏览器打开原站点，在「更多」核对账号，右上角核对档案代号。到手机网页「评估复盘 → 周复盘与个人进度」选 ${focus} 开始的训练周，核对后回「今天」刷新。`;
    }
    requireCalendar(c,daily.dayState?.calendar.managed);
    requireActivitySupport(c,daily);
    const reviewGuide = !entryAction && !consent.blocked && daily.dayState?.calendar.canManage
      ? mobileReviewGuide(db, actor, state, ctx.templates.current(), new Date(daily.serverNow), daily.dayState)
      : undefined;
    const activeRows = consent.blocked || !daily.readiness
      ? []
      : (db
        .prepare("SELECT * FROM courses WHERE profile_id = ? AND status = 'active' AND batch_id <> '' ORDER BY segment DESC, week DESC, day, half, variant, part")
          .all(profileId) as unknown as CourseDbRow[]).filter(r=>daily.activeCourseRecordIds.includes(r.id));
    const invalidatedRows = db
      .prepare(
        "SELECT id, course_id, segment, week, day, half, part, parts, invalidated_reason, snapshot_hash, updated_at, course_json FROM courses WHERE profile_id = ? AND status = 'invalidated' ORDER BY updated_at DESC LIMIT 30",
      )
      .all(profileId) as Record<string, unknown>[];

    return c.json({
      profile: {
        id: meta.id,
        grantId: meta.grant_id, grantChanged: !!meta.grant_changed,
        code: meta.code,
        age: meta.age,
        stage: meta.stage,
        product: meta.product,
        timezone: meta.timezone,
        version: meta.version,
        hasConflict: state.meta.has_conflict === 1,
        conflict,
        week: currentSegment(profile)?.week,
        // 阶段 9：现在这一周是培训期第几遍、或者用完次数以后保留提示的周（今天页标"培训期 · 第 N 遍"）
        training: (() => {
          try {
            return trainingWeekNow(db, ctx.templates.current(), profileId, ctx.now());
          } catch {
            return null;
          }
        })(),
      },
      supported: true,
      entryAction,
      reviewGuide,
      declaration: DECLARATION,
      consentRequired: consent.blocked ? consent.status : null,
      consentSuggested: !consent.blocked && consent.status.items.some((i) => i.status !== "齐") ? consent.status : null,
      playback: profile.playback ?? {},
      // 每节课带上约几分钟（照本人的播放偏好排出的时间轴总长，向上取整），手机"今天"页显示
      activeCourses: activeRows.map((r) => {
        const entry = courseRowToEnvelope(r);
        let minutes: number | null = null;
        try {
          const plan = buildPlayerPlan(entry.envelope.course, undefined, profile.playback as Parameters<typeof buildPlayerPlan>[2]);
          minutes = plan.timeline.totalDuration > 0 ? Math.ceil(plan.timeline.totalDuration / 60) : null;
        } catch {
          minutes = null;
        }
        // 练完页哪几个动作能标"当场退回"（在难度阶梯上、现在不是最低一级）；课程里不写难度级，按训练单和档案算
        const plans = ctx.templates.current().plans;
        const revertible = plans ? revertibleItems(plans, profile, entry.envelope.course) : null;
        return { ...entry, envelope: { ...entry.envelope, minutes, revertible } };
      }),
      invalidatedCourses: invalidatedRows.map((r) => ({
        displayTitle: consent.blocked || !daily.readiness ? undefined : invalidatedTitle(String(r.course_json)),
        id: r.id,
        courseId: r.course_id,
        segment: r.segment,
        week: r.week,
        day: r.day,
        half: r.half === 1,
        // 阶段 9：一天拆成几部分的，作废的是第几部分（手机上不写成几条同名的"第 N 周 X 日"）
        part: (r.part as number | null) ?? 1,
        parts: (r.parts as number | null) ?? 1,
        invalidatedReason: r.invalidated_reason,
        snapshotHash: r.snapshot_hash,
        updatedAt: r.updated_at,
      })),
      ...daily,
    });
  });

  app.get("/api/mobile/courses/:id", (c) => {
    requireIdentityClient(c);
    const actor = c.get("actor");
    const db = ctx.getDb();
    const id = c.req.param("id");
    const row = db.prepare("SELECT * FROM courses WHERE id = ?").get(id) as CourseDbRow | undefined;
    if (!row) throw new AppError(404, "COURSE_NOT_FOUND", "找不到对应课程");

    // 校验对该课程所属档案的访问权限（mobile_bound 必锁定 bound_profile_id）
    resolveTargetProfileId(actor, row.profile_id);
    const meta = assertProfileAccess(db, actor, row.profile_id, "read_basic");
    assertConsent(db, ctx.templates.current(), meta, "出课");
    ctx.templates.recheckProfile(db, row.profile_id, ctx.now());
    const current = loadProfileState(db, row.profile_id);
    const daily = daySnapshot(c, ctx, actor, current, "read", { courseId: id });
    requireCalendar(c,daily.dayState?.calendar.managed);
    requireActivitySupport(c,daily);
    if (!row.batch_id || !daily.activeCourseRecordIds.includes(id)) {
      const day = daily.dayState;
      if (day && !day.calendar.managed && !day.calendar.paused && day.calendar.weekStart &&
          day.date < day.calendar.weekStart && row.batch_id && current.activeCourseRows.some(r => r.id === id))
        throw new AppError(409, "COURSE_NOT_STARTED", `训练周从 ${day.calendar.weekStart} 开始，请到当天在「今天」点「刷新」。`);
      throw new AppError(409, "COURSE_INVALIDATED", "这节课已作废，请刷新今天的课");
    }
    const payload = courseRowToEnvelope(row);

    const withTimeline = c.req.query("withTimeline") === "1";
    if (!withTimeline) {
      return c.json({ ...payload, profileCode: meta.code });
    }
    const profile = JSON.parse(meta.profile_json) as Record<string, any>;
    const precomputedPlan = buildPlayerPlan(payload.envelope.course, undefined, profile.playback);
    return c.json({
      ...payload,
      profileCode: meta.code,
      precomputedPlan,
    });
  });

  app.post("/api/mobile/motions/batch", async (c) => {
    const body = MotionsBatchSchema.parse(await c.req.json());
    const snap = ctx.templates.current();
    const known = body.knownHashes ?? {};
    const clips: Record<string, { hash: string; clip: unknown }> = {};
    const unchanged: string[] = [];
    const missing: string[] = [];

    for (const id of new Set(body.ids)) {
      const entry = Object.hasOwn(snap.motionIndex, id) ? snap.motionIndex[id] : undefined;
      const hash = entry?.hash ?? (Object.hasOwn(snap.motionHashes, id) ? snap.motionHashes[id] : undefined);
      if (!entry || !hash) {
        missing.push(id);
        continue;
      }
      if (known[id] === hash) {
        unchanged.push(id);
        continue;
      }
      clips[id] = { hash, clip: entry.clip };
    }

    return c.json({
      templateVersion: snap.version,
      clips,
      unchanged,
      missing,
    });
  });

  app.post("/api/mobile/day-events", async (c) => {
    const actor = c.get("actor");
    const raw=await c.req.json();
    if (raw && typeof raw==="object" && "activityAction" in raw) {
      const request=z.object({profileId:z.string().uuid(),activityAction:ActivityAction}).strict().parse(raw);
      requireIdentityClient(c);
      requireCalendar(c,true);
      if(c.req.header("x-yangxia-activities")!=="1") throw new AppError(426,"UPGRADE_REQUIRED","请更新手机后重试。");
      const id=resolveTargetProfileId(actor,request.profileId);
      const db=ctx.getDb();
      const meta=assertProfileAccess(db,actor,id,"submit_session");
      checkUploadGrant(c,ctx,actor,meta);
      if (request.activityAction.action === "start" && meta.age === "a13") requireCurrentRules(c, ctx, meta);
      ctx.templates.recheckProfile(db,id,ctx.now());
      recordActivityAction(db,ctx.templates.current(),actor,id,request.activityAction,ctx.now(),supportsRecovery(c));
      return c.json({ok:true,status:"accepted",...uploadReceipt(c,ctx,actor,id)});
    }
    const body = z.object({ profileId: z.string().uuid().optional(), event: z.unknown(), offline: z.boolean().default(false) }).strict().parse(raw);
    requireClientVersion(c, body.offline);
    const id = resolveTargetProfileId(actor, body.profileId);
    const db = ctx.getDb();
    const meta = assertProfileAccess(db, actor, id, "submit_session");
    checkUploadGrant(c, ctx, actor, meta);
    const submitted = body.event as Partial<ReadinessEvent> | null;
    if (!body.offline && (submitted?.courseRecordId || submitted?.guide || submitted?.recoveryAssignmentId ||
        (meta.age === "a13" && (submitted?.relaxIds?.length || submitted?.relax?.length)))) {
      requireCalendar(c,planState(db,id).managed);
      requireCurrentRules(c, ctx, meta);
      if (c.req.header("x-yangxia-activities")!=="1") requireActivitySupport(c,daySnapshot(c,ctx,actor,id));
    }
    ctx.templates.recheckProfile(db, id, ctx.now());
    const lockBefore = body.offline && needsReceiptLock(c, ctx, actor, id);
    const result = submitDayEvent(db, ctx.templates.current(), actor, id, body.event, body.offline, ctx.now(), {
      singleActivity: c.req.header("x-yangxia-activities") === "1", teenSafety: supportsTeenSafety(c), speech: supportsSpeech(c), recovery: supportsRecovery(c),
    });
    const proof = body.offline && submitted?.id ? { receiptKind: "day" as const, receiptRequestId: submitted.id } : undefined;
    return c.json({ ok: true, ...result, ...uploadReceipt(c, ctx, actor, id, proof, lockBefore) }, result.status === "accepted" ? 201 : 200);
  });

  app.post("/api/mobile/sessions", async (c) => {
    const actor = c.get("actor");
    const body = SubmitSessionSchema.parse(await c.req.json());
    const profileId = resolveTargetProfileId(actor, body.profileId);
    const db = ctx.getDb();
    checkUploadGrant(c, ctx, actor, assertProfileAccess(db, actor, profileId, "submit_session"));
    const lockBefore = !!body.startEventId && !!body.idempotencyKey && !body.replace && needsReceiptLock(c, ctx, actor, profileId);

    const res = submitMobileSessionOp(
      db,
      ctx.templates.current(),
      actor,
      profileId,
      {
        session: body.session,
        idempotencyKey: body.idempotencyKey,
        courseRecordId: body.courseRecordId,
        courseSnapshotHash: body.courseSnapshotHash,
        startEventId: body.startEventId,
        completed: body.completed,
        replace: body.replace,
      },
      ctx.now(),
    );

    if (res.status === "clock_skew_future") {
      return c.json(
        {
          ok: false,
          code: "CLOCK_SKEW_FUTURE",
          message: res.reason,
          serverNow: res.serverNow,
        },
        422,
      );
    }

    // 补传和幂等重试都要带回此刻可保留的课程行。原记录的 staleCourse 只代表首次入库时的状态。
    // 正常写入已在事务内复核。重复请求也要按今天的规则检查一次。
    if (res.status === "duplicate") ctx.templates.recheckProfile(db, profileId, ctx.now());
    const proof = res.id && body.startEventId && body.idempotencyKey && !body.replace &&
        (res.status === "accepted" || res.status === "duplicate")
      ? { receiptKind: "session" as const, receiptRequestId: body.idempotencyKey, receiptStartEventId: body.startEventId }
      : undefined;
    return c.json({ ok: true, ...res, ...uploadReceipt(c, ctx, actor, profileId, proof, lockBefore) }, res.status === "accepted" ? 201 : 200);
  });

  app.patch("/api/mobile/playback", async (c) => {
    const actor = c.get("actor");
    const body = UpdatePlaybackSchema.parse(await c.req.json());
    const profileId = resolveTargetProfileId(actor, body.profileId);
    const db = ctx.getDb();
    assertProfileAccess(db, actor, profileId, "edit_playback");

    const res = updatePlaybackOp(
      db,
      actor,
      profileId,
      {
        expectedVersion: body.expectedVersion,
        playback: body.playback,
      },
      ctx.now(),
    );
    return c.json({ ok: true, ...res });
  });
}
