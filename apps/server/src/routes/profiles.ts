// 档案管理、评估、复盘、计划单、饮食文档、段归档、扫码绑定码生成与排课发布端点。
import { recordedTitle } from "@yangxia/course-core";
import { intakeClock } from "../domain/entry-receipts.ts";
import { Hono } from "hono";
import { z } from "zod";
import { ConsentInputSchema, IntakeAnswersSchema, IntakeProfileSchema, CreateFromIntakeSchema } from "./intake-schema.ts";
import { registerPreparationRoutes, preparationNotice, checkPreviewHealth, recheckTicket } from "./preparations.ts";
import { assertPreparationCodeAvailable, loadPreparation, purgeExpiredPreparations } from "../domain/prepare-store.ts";
import {
  assessmentForm, ageAt, bodyChangeIssue, buildAssessContext,
  presentAssessmentForm,
  assessRules,
  auditProfileBundle,
  bedtimeFor, bedtimeNote, missingScreening, dateInZone, queryExternalMoves, readinessFor, weekDaySummary,
  choiceGroups,
  currentSegment,
  dayRows, planDays,
  DECLARATION,
  conclusionLines,
  inspectEndSummary,
  generateProfileSheet,
  mealGuidance,
  intakeConditions,
  intakeForm,
  isProfileCode,
  productCode,
  profileFromIntake,
  progressForm,
  screeningFor,notCoveredItems,
} from "@yangxia/course-core";
import {
  assertProfileAccess, assertGuardianIfMinor, manages, isTeenMemberAccount,
  canPerformOnProfile,
  listAccessibleProfiles,
  type AuthActor,
} from "../auth/permissions.ts";
import { assertLinkableMember, assertSubjectAvailable, identitySummary } from "../domain/membership.ts";
import { requireTeenSafety } from "../auth/client-version.ts";
import { changeMember, ChangeMember } from "../domain/member-change.ts";
import type {
  AssessmentFormResponse,
  AssessmentListItem,
  IntakeFormResponse,
  NextSegmentResponse,
  OpenNextSegmentResponse,
  ProfilesResponse,
  ProgressFormResponse,
  ProgressLogResponse,
  ReviewFormResponse,
  ScheduleResponse,
  WithdrawPreview,
} from "../api/contracts.ts";
import type { ServerContext } from "../context.ts";
import { generatePairingCode, newId, sha256Hex } from "../crypto/tokens.ts";
import { writeAuditLog } from "../db/audit.ts";
import { loadProfileState, storedLessonTitle, type CourseDbRow, type DocumentDbRow, type AssessmentDbRow } from "../db/bundle.ts";
import { endHistories } from "../db/end-history.ts";
import { AppError } from "../db/lock.ts";
import { backupSettings } from "../db/settings.ts";
import { removeRestoreLeftovers } from "../backup/backup.ts";
import { ChangeDraft, ChangeSubmit, ChangeTarget, changeQuestions, changeNotice, confirmChange, changeForm, changePlan } from "../domain/change-plan.ts";
import {
  ReturnClock, ReturnReceipt, ReturnRequest, checkReturnStarts, returnCalendar, returnReceipt, returnTraining,
} from "../domain/return-training.ts";
import { reviewWorkspace } from "../domain/review-history.ts";
import { CalendarSchema, changeCalendar, scheduleCalendar, verifiedStretchGuides } from "../domain/calendar.ts";
import { checkSchedule } from "../domain/schedule-check.ts";
import { management, managementPatch, ManagementChange } from "../domain/management.ts";
import { dayConflicts, productOf, resolveDayConflict, pendingMedical, recordMedicalDate } from "../domain/day-ops.ts";
import { assertHandoverReview, assertConsent, assertNotWithdrawn, confirmConsentOp, consentNotice, consentStatus, mobileConsent } from "../domain/consent-ops.ts";
import { withdrawalsPath, withdrawProfile } from "../domain/withdraw.ts";
import { abortTurnsForProfile } from "../agent/service.ts";
import {
  appendProgressLogOp, outstandingReports, linkExistingAssessment,
  archiveSegmentOp,
  courseRowToEnvelope,
  createProfileOp,
  generatePlanSheetOp,
  invalidateCourseOp,
  nextSegmentOptionsOp,
  openNextSegmentOp,
  undoNextSegmentOp,
  publishCourseOp,
  saveDocumentOp,
  schedulePreview,
  assertNonEntryRoute, submitAssessmentOp,
  submitReviewOp,
  updateProfileOp,
} from "../domain/profile-ops.ts";

const WithdrawSchema = z.object({ code: z.string().min(1).max(40), scopeHash: z.string().optional() });

function withdrawalPreview(ctx: ServerContext, actor: AuthActor, id: string, now: Date): WithdrawPreview {
  const db = ctx.getDb();
  const meta = assertProfileAccess(db, actor, id, "read_detail", true);
  assertGuardianIfMinor(actor, meta);
  const member = meta.member_user_id
    ? db.prepare("SELECT username FROM users WHERE id = ?").get(meta.member_user_id) as { username: string } | undefined
    : undefined;
  const devices = db.prepare("SELECT id FROM auth_sessions WHERE bound_profile_id = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY id").all(id, now.toISOString());
  const b = backupSettings(db);
  const hours = b.intervalHours * b.keepCount;
  const visible = {
    dayRecords: Number(db.prepare("SELECT COUNT(*) AS n FROM day_events WHERE profile_id=?").get(id)?.n),
    devices: devices.length, memberUsername: member?.username ?? null,
    memberDeleted: false, // 保留旧客户端的预览字段。
    backupKeep: hours % 24 === 0 ? `最多 ${hours / 24} 天` : `最多 ${hours} 小时`,
  };
  // 同名成员或同样台数也可能已经换人、换设备。
  const scopeHash = sha256Hex(JSON.stringify([id, meta.code, meta.owner_user_id, meta.is_managed, meta.member_user_id, devices, visible, meta.version]));
  return { ...visible, scopeHash };
}

// 已实际升入青少年后，原独立档案只能靠本人绑定的设备补确认。换版前仍不能取课。
function canPairForChange(ctx: ServerContext, profile: Record<string,any>, timezone: string) {
  const rules = assessRules(ctx.templates.current().rules);
  return !!rules && ageAt(profile,dateInZone(ctx.now(),timezone),rules.assess).age === "a13";
}

const CreateProfileSchema = z.object({
  profile: z.record(z.string(), z.unknown()),
  timezone: z.string().min(1).max(64).optional(),
  isManaged: z.boolean().optional(),
  memberVerified: z.boolean().optional(),
  memberUserId: z.string().uuid().nullable().optional(),
  initialAssessment: z.record(z.string(), z.unknown()).optional(),
  consents: z.array(ConsentInputSchema).max(8).optional(),
});

const UpdateProfileSchema = z.object({
  conditionChange: z.enum(["changed", "correction"]).optional(),
  screeningReviewed:z.boolean().optional(),
  expectedVersion: z.number().int().positive().optional(),
  patch: z.record(z.string(), z.unknown()).optional(),
  replaceProfile: z.record(z.string(), z.unknown()).optional(),
  timezone: z.string().min(1).max(64).optional(),
  memberUserId: z.string().uuid().nullable().optional(),
});

const SubmitAssessmentSchema = z.object({
  templateHash: z.string().optional(),
  expectedVersion: z.number().int().positive().optional(),
  record: z.record(z.string(), z.unknown()),
  logicalPath: z.string().max(120).optional(),
});

const SubmitReviewSchema = z.object({
  templateHash: z.string().min(1).optional(),
  expectedDate: z.iso.date().optional(),
  undoNextSegment: z.boolean().optional(),
  repeatInstead: z.boolean().optional(),
  preview: z.boolean().optional(),
  confirmation: z.string().length(64).optional(),
  expectedVersion: z.number().int().positive().optional(),
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  week: z.number().int().min(1).max(12),
  reviewJson: z.record(z.string(), z.unknown()),
  reviewMd: z.string().min(1).max(200_000),
  /** 下一周怎么走：服务端照规则拼下一周（网页不自己拼 segments）。 */
  next: z.enum(["advance", "repeat", "end"]).optional(),
  profilePatch: z.record(z.string(), z.unknown()).optional(),
});

const ReviewFormSchema = z.object({ symptoms: z.boolean().optional(), startDate: z.iso.date().optional(), focusConflict: z.boolean().optional(), receiptOperationId:z.string().regex(/^[a-f0-9]{64}$/).optional() });

const ProgressLogSchema = z.object({
  expectedVersion: z.number().int().positive().optional(),
  entries: z
    .array(
      z.object({
        date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        move: z.string().min(1).max(60),
        field: z.enum(["level", "reps", "weight"]),
        to: z.number().positive(),
        rule: z.string().min(1).max(20),
        evidence: z.string().max(200).optional(),
      }),
    )
    .min(1)
    .max(20),
});

const SaveDocSchema = z.object({
  expectedVersion: z.number().int().positive().optional(),
  docType: z.enum(["menu", "monthly_summary"]),
  title: z.string().min(1).max(80),
  contentMd: z.string().min(1).max(300_000),
});

const PublishCourseSchema = z.object({
  templateHash: z.string().min(1).optional(),
  date: z.iso.date().optional(),
  expectedVersion: z.number().int().positive().optional(),
  week: z.number().int().min(1).max(12),
  day: z.string().min(1).max(20),
  picks: z.record(z.string(), z.string()).optional(),
  half: z.boolean().optional(),
  confirmedNoFall: z.boolean().optional(),
});

const ScheduleCheckSchema = PublishCourseSchema.partial({ week: true, day: true })
  .required({ expectedVersion: true }).strict();

const InvalidateCourseSchema = z.object({
  expectedVersion: z.number().int().positive().optional(),
  reason: z.string().min(1).max(200),
});

const OpenNextSegmentSchema = z.object({
  expectedDate: z.string().optional(),
  templateHash: z.string().optional(),
  outsideExamWeek: z.boolean().optional(),
  expectedVersion: z.number().int().positive().optional(),
  optionId: z.string().min(1).max(40),
  start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  trainingChoice: z.boolean().optional(),
});

const UndoNextSegmentSchema = z.object({
  expectedVersion: z.number().int().positive().optional(),
});

const ArchiveSegmentSchema = z.object({
  expectedVersion: z.number().int().positive().optional(),
  segment: z.number().int().min(1),
});

// 当面确认和发码都依据页面打开时的本人关系。管理者本人未换号也须重新核对。
function requireDisplayedGrant(sent: string | undefined, current: string | undefined) {
  if (!sent || sent !== current)
    throw new AppError(409, "GRANT_CHANGED", "档案关联已变化，请刷新页面并重新核对本人身份。");
}

// 只随可预览的本周网页管理页下发示意依据。换选或半量重算也须重核，不继承旧页的资格。
function canShowDayFigures(ctx: ServerContext, actor: AuthActor, meta: ReturnType<typeof assertProfileAccess>,
  calendar: ScheduleResponse["calendar"]) {
  return actor.sessionKind === "web" && meta.age === "a18" && !meta.withdraw_requested_at && !meta.adult_pending &&
    !meta.has_conflict && !!calendar?.pilot && !calendar.paused && !calendar.entryRequired && !!calendar.policy &&
    ["18-39岁-居家版", "18-39岁-纯徒手版"].includes(calendar.policy.product ?? "") &&
    !mobileConsent(ctx.getDb(), ctx.templates.current(), actor, meta).blocked;
}

export function registerProfileRoutes(
  app: Hono<{ Variables: { actor: AuthActor } }>,
  ctx: ServerContext,
): void {
  registerPreparationRoutes(app, ctx);
  const seniorTransfer = { supersedeId: z.uuid().optional(), supersedeVersion:z.number().int().positive().optional() };
  // 在询问健康信息前只查所属关系和代号，不返回冲突记录的类型、归属或内容。最终写入仍在事务内复核。
  app.post("/api/intake/identity", async c => {
    const input = z.object({
      who: z.enum(["self", "managed", "minor"]), memberUserId: z.string().uuid().optional(),
      code: z.string().optional(), ...seniorTransfer,
    }).strict().parse(await c.req.json());
    const actor = c.get("actor"), db = ctx.getDb();
    if (actor.sessionKind !== "web" || isTeenMemberAccount(db, actor) ||
        (actor.role !== "admin" && (input.who === "managed" || input.memberUserId)))
      throw new AppError(403, "FORBIDDEN", "当前账号不能建立这项关联");
    purgeExpiredPreparations(db,ctx.config.dataDir,ctx.now());
    if(input.supersedeId) {
      const prior = loadPreparation(db,ctx.config.dataDir,actor,input.supersedeId,ctx.now());
      if(!prior.payload.agedOut || prior.version!==input.supersedeVersion || input.who==="minor" ||
          (input.code!==undefined && prior.code!==input.code) ||
          prior.isManaged!==(input.who==="managed") || prior.memberUserId!==(input.memberUserId??null))
        throw new AppError(409,"PREPARATION_CHANGED","请重新打开待开始入口核对归属");
    }
    if (input.who === "self") {
      if (input.memberUserId) throw new AppError(400, "INVALID_INPUT", "本人档案不能另选关联账号");
      assertSubjectAvailable(db, actor.userId, input.supersedeId);
    } else if (input.memberUserId) {
      // 这里只区分青少年专属账号和成人账号。确定学段后另查儿童不得关联。
      assertLinkableMember(db, actor, actor.userId, input.who === "minor" ? "a13" : "a18", input.memberUserId, input.supersedeId);
    }
    if (input.code !== undefined) {
      if (!isProfileCode(input.code)) throw new AppError(400, "INVALID_PROFILE_CODE", "代号限 1–20 个字，不能有空格、斜杠或反斜杠。");
      assertPreparationCodeAvailable(db, input.code, input.supersedeId);
    }
    return c.json({ ok: true });
  });

  // 入口问卷与上床时间只读查询（供网页端建档向导使用，无需大模型）
  app.get("/api/intake", (c) => {
    const snap = ctx.templates.current();
    const age = c.req.query("age");
    return c.json({
      declaration: DECLARATION,
      templateVersion: snap.version,
      intake: snap.manifest.intake,
      products: snap.manifest.products,
      screening: age ? screeningFor(snap.manifest, age) : snap.manifest.intake.screening,
    });
  });

  // 这份成品要"按器材选一个"的组（训练单 trim.kind = choose），建档向导照它问，不替使用者选
  app.get("/api/choices", (c) => {
    const snap = ctx.templates.current();
    const product = c.req.query("product") || "";
    if (!snap.manifest.products.some((p) => p.name === product)) {
      throw new AppError(400, "UNKNOWN_PRODUCT", "没有这份成品");
    }
    return c.json({ product, groups: snap.plans ? choiceGroups(snap.plans, snap.manifest, product) : [] });
  });

  // 档案设置里的训练条件：这份成品要问的条件（规则层原话）和档案记的值；没记的是"没确认"，按保守版本导出
  app.get("/api/profiles/:id/conditions", (c) => {
    const actor = c.get("actor");
    const db = ctx.getDb();
    const id = c.req.param("id");
    const meta = assertProfileAccess(db, actor, id, "manage");
    const profile = JSON.parse(meta.profile_json) as Record<string, any>;
    const snap = ctx.templates.current();
    const product = currentSegment(profile)?.product ?? profile.product;
    const mp = snap.manifest.products.find((p) => p.name === product);
    if (!snap.rules || !mp) return c.json({ conditions: [] });
    const recorded = (profile.conditions ?? {}) as Record<string, unknown>;
    const screening = Object.fromEntries(
      (Array.isArray(profile.screening?.answers) ? profile.screening.answers : []).map((a: { item: string; answer: "是" | "否" }) => [a.item, a.answer]),
    );
    const booleans = Object.fromEntries(Object.entries(recorded).filter(([, v]) => typeof v === "boolean")) as Record<string, boolean>;
    const list = intakeConditions(snap.rules, productCode(mp), { conditions: booleans, screening });
    const ar=assessRules(snap.rules);
    if(meta.age==="a18" && ar && ageAt(profile,dateInZone(ctx.now(),meta.timezone),ar.assess).age==="a40") {
      // 这轮仍用原版，但骨量条件已按实际年龄生效。
      const source=snap.manifest.products.find(p=>p.age==="a40" && p.venue===mp.venue);
      const bone=source && intakeConditions(snap.rules,productCode(source),{conditions:booleans,screening}).find(x=>x.name==="骨质疏松");
      if (bone && !list.some(x=>x.name===bone.name)) list.push(bone);
    }
    const groups = snap.plans ? choiceGroups(snap.plans, snap.manifest, mp.name) : [];
    return c.json({ groups, conditions: list.map((x) => ({ ...x, recorded: typeof recorded[x.name] === "boolean" ? (recorded[x.name] as boolean) : null })) });
  });

  // 建档向导：带上已答的，照入口问卷、规则层、训练单算下一步要问什么（筛查答案走请求体，不进网址）
  app.post("/api/intake/form", async (c) => {
    const raw = await c.req.json();
    const answers = IntakeAnswersSchema.parse(raw);
    const clock = checkPreviewHealth(ctx, c.get("actor"), answers, raw);
    const snap = ctx.templates.current();
    if (!snap.plans || !snap.rules) throw new AppError(500, "TEMPLATE_INVALID", "模板缺训练单或规则层");
    return c.json({ declaration: DECLARATION, ...clock, form: intakeForm({ manifest: snap.manifest, plans: snap.plans, rules: snap.rules }, answers) } satisfies IntakeFormResponse);
  });

  // 建档向导最后一步的入门评估：按草稿档案（还没建）算要问、要测什么
  app.post("/api/intake/entry-form", async (c) => {
    const { input } = z.object({ input: IntakeProfileSchema }).parse(await c.req.json());
    const snap = ctx.templates.current();
    if (!snap.plans || !snap.rules) throw new AppError(500, "TEMPLATE_INVALID", "模板缺训练单或规则层");
    const draft = profileFromIntake({ manifest: snap.manifest, plans: snap.plans, rules: snap.rules }, input);
    if ("error" in draft) throw new AppError(422, "INTAKE_INCOMPLETE", draft.error);
    assertNonEntryRoute(String(draft.profile.age), {kind: "入门"});
    const bundle = { profile: draft.profile, timeZone: input.timezone, sessions: [], reviewData: {}, courses: [], assessments: [], docs: [] };
    const form = assessmentForm(bundle, snap, "入门", { now: ctx.now(), onboarding: true });
    if ("error" in form) throw new AppError(422, "ASSESSMENT_FORM_UNAVAILABLE", form.error);
    // 汇总、说明换成界面说法（测试编号、年龄段代号、英文字段名、原始 JSON）；命令行打印的 lines 不给网页
    const { lines: _lines, ...rest } = presentAssessmentForm(form);
    return c.json({ declaration: DECLARATION, form: rest } satisfies AssessmentFormResponse);
  });

  app.post("/api/bedtime", async (c) => {
    const { stage, wake } = z.object({ stage: z.string().max(40), wake: z.string().max(5) }).parse(await c.req.json());
    const bedtime = bedtimeFor(ctx.templates.current().manifest, stage, wake);
    if (!bedtime) throw new AppError(400, "INVALID_BEDTIME_INPUT", "无法计算上床时间，请检查阶段名称和起床时间（HH:MM）");
    return c.json({ ok: true, stage, wake, bedtime, note: bedtimeNote(ctx.templates.current().manifest, stage) });
  });

  app.get("/api/profiles", (c) => {
    const actor = c.get("actor");
    const db = ctx.getDb();
    const rows = listAccessibleProfiles(db, actor);
    return c.json({
      declaration: DECLARATION,
      profiles: rows.map((r) => {
        const parsed = JSON.parse(r.profile_json) as Record<string, any>;
        const canManage = manages(actor, r);
        const consent = mobileConsent(db, ctx.templates.current(), actor, r);
        const healthBlocked = !!r.withdraw_requested_at || consent.status.items.some(
          i => i.kind === "健康信息" && i.scope === "训练" && (i.status === "缺" || i.needsHealthUpdate)
        );
        const ar=assessRules(ctx.templates.current().rules);
        const graduate=canManage && !r.adult_pending && !r.withdraw_requested_at && r.age==="a13" && !parsed.birth && ar &&
          ageAt(parsed,dateInZone(ctx.now(),r.timezone),ar.assess).graduated && !consent.status.items.some(i=>i.kind==="健康信息" && i.needsHealthUpdate);
        return {
          id: r.id,
          code: r.code,
          ...identitySummary(db, actor, r),
          ownerUserId: r.owner_user_id,
          isManaged: r.is_managed === 1,
          memberUserId: r.member_user_id,
          timezone: r.timezone,
          age: r.age,
          stage: r.stage,
          product: r.product,
          version: r.version,
          hasConflict: r.has_conflict === 1,
          conflict: !healthBlocked && canManage && r.conflict_json ? JSON.parse(r.conflict_json) : null,
          canManage,
          ...(graduate ? {graduateWithoutBirth:true} : {}),
          ...(r.adult_pending ? { adultPending:true } : {}),
          ...(r.age === "a06" && canManage ? {canPairForChange:canPairForChange(ctx,parsed,r.timezone)} : {}),
          currentSegment: healthBlocked ? null : currentSegment(parsed),
          consentMissing: consent.status.items.filter((i) => i.status !== "齐").length,
          consentBlocked: consent.blocked,
          healthBlocked,
          withdrawRequestedAt: r.withdraw_requested_at,
          updatedAt: r.updated_at,
          createdAt: r.created_at,
        };
      }),
    } satisfies ProfilesResponse);
  });

  app.post("/api/profiles", async (c) => {
    const actor = c.get("actor");
    const body = CreateProfileSchema.parse(await c.req.json());
    const res = createProfileOp(ctx.getDb(), ctx.templates.current(), actor, body, ctx.config.dataDir, ctx.now());
    return c.json({ ok: true, declaration: DECLARATION, ...res }, 201);
  });

  // 照建档向导的回答建档：档案由服务端按规则组装（网页不拼档案），入门评估可以一起交
  app.post("/api/profiles/from-intake", async (c) => {
    const actor = c.get("actor");
    const body = CreateFromIntakeSchema.extend(seniorTransfer).parse(await c.req.json());
    const snap = ctx.templates.current();
    if (!snap.plans || !snap.rules) throw new AppError(500, "TEMPLATE_INVALID", "模板缺训练单或规则层");
    // 培训期按一起交的入门评估的 base 判（不信客户端自报的）
    const entryBase = typeof body.initialAssessment?.base === "number" ? (body.initialAssessment.base as number) : undefined;
    const draft = profileFromIntake({ manifest: snap.manifest, plans: snap.plans, rules: snap.rules }, { ...body.input, entryBase });
    if ("error" in draft) throw new AppError(422, "INTAKE_INCOMPLETE", draft.error);
    if ((body.supersedeId || body.supersedeVersion) && (!body.supersedeId || !body.supersedeVersion || draft.profile.age!=="a65"))
      throw new AppError(422,"PREPARATION_IDENTITY","移交只适用于到龄后的长者流程，请重新核对");
    const first = (draft.profile.segments as { phase?: string; goal?: string }[])[0];
    const goal = body.initialAssessment?.goal;
    if (goal === "减脂" || goal === "增肌") {
      if (first.phase !== "稳定" || draft.profile.body !== "记" || body.initialAssessment?.kind !== "入门")
        throw new AppError(422, "INVALID_GOAL", "仅直接进入稳定期且选择记录身体数据时可在入门评估中选减脂或增肌");
      first.goal = goal;
      const measured = body.initialAssessment.date;
      draft.profile.bodyLog = [{ date: typeof measured === "string" && measured < body.input.startDate ? measured : body.input.startDate, body: "记" }];
    }
    if (body.weightDate) {
      if (goal !== "减脂" || body.weightDate > body.input.startDate || body.weightDate > dateInZone(ctx.now(), body.input.timezone))
        throw new AppError(422, "INVALID_WEIGHT_DATE", "减重同意只用于减脂，请按档案时区填写实际日期，不能晚于今天或开始日期");
      draft.profile.weightClear = [{ date: body.weightDate }];
    }
    const res = createProfileOp(
      ctx.getDb(),
      snap,
      actor,
      {
        profile: draft.profile,
        ...(body.supersedeId ? {preparation:{id:body.supersedeId,expectedVersion:body.supersedeVersion!}} : {}),
        timezone: body.input.timezone,
        isManaged: body.isManaged,
        memberUserId: body.memberUserId,
        memberVerified: body.memberVerified,
        ...(body.initialAssessment ? { initialAssessment: body.initialAssessment } : {}),
        consents: body.consents,
      },
      ctx.config.dataDir,
      ctx.now(),
    );
    return c.json({ ok: true, declaration: DECLARATION, ...res }, 201);
  });

  app.get("/api/profiles/:id", (c) => {
    const actor = c.get("actor");
    const db = ctx.getDb();
    const id = c.req.param("id");
    const meta = assertProfileAccess(db, actor, id, "read_basic");
    const profile = JSON.parse(meta.profile_json) as Record<string, any>;
    const canManage = manages(actor, meta);

    if (!canManage) {
      // 13–17 岁与普通代管成员只读安全基础视图
      return c.json({
        declaration: DECLARATION,
        id: meta.id,
        code: meta.code,
        isManaged: meta.is_managed === 1,
        timezone: meta.timezone,
        version: meta.version,
        ...identitySummary(db, actor, meta),
        canManage: false,
        profile: {
          code: profile.code,
          stage: profile.stage,
          age: profile.age,
          product: profile.product,
          wake: profile.wake,
          bedtime: profile.bedtime,
          playback: profile.playback ?? {},
          currentSegment: currentSegment(profile),
        },
      });
    }

    return c.json({
      declaration: DECLARATION,
      id: meta.id,
      code: meta.code,
      ...identitySummary(db, actor, meta),
      ownerUserId: meta.owner_user_id,
      isManaged: meta.is_managed === 1,
      memberUserId: meta.member_user_id,
      timezone: meta.timezone,
      version: meta.version,
      hasConflict: meta.has_conflict === 1,
      conflict: meta.conflict_json ? JSON.parse(meta.conflict_json) : null,
      withdrawRequestedAt: meta.withdraw_requested_at,
      canManage: true,
      recheckTicket: recheckTicket(ctx, actor, id, meta.grant_id, meta.version),
      missingScreening: missingScreening(ctx.templates.current().manifest, profile).length,
      profile,
      updatedAt: meta.updated_at,
      createdAt: meta.created_at,
    });
  });

  // 有记录的确认（S1b）。告知全文：建档向导里档案还没建，也用这一个（只带年龄段、成品名，不带个人信息）
  app.get("/api/consents/notice", (c) => {
    const q = z
      .object({ kind: z.enum(["风险告知", "健康信息"]), audience: z.enum(["本人", "监护人"]), age: z.enum(["a06", "a13", "a18", "a40", "a65"]), product: z.string().max(60).optional(), scope: z.enum(["训练", "菜单"]).optional() })
      .parse({ kind: c.req.query("kind"), audience: c.req.query("audience"), age: c.req.query("age"), product: c.req.query("product"), scope: c.req.query("scope") });
    const notice = consentNotice(ctx.getDb(), ctx.templates.current(), q);
    return c.json({ declaration: DECLARATION, notice: c.req.query("preparation")==="1" ? preparationNotice(notice,q.age) : notice });
  });

  app.get("/api/profiles/:id/consents", (c) => {
    const actor = c.get("actor");
    const db = ctx.getDb();
    const meta = assertProfileAccess(db, actor, c.req.param("id"), "read_basic");
    return c.json({ declaration: DECLARATION, status: consentStatus(db, ctx.templates.current(), actor, meta, { allNotices: true }) });
  });

  app.post("/api/profiles/:id/consents", async (c) => {
    const actor = c.get("actor");
    const id = c.req.param("id");
    const body = ConsentInputSchema.parse(await c.req.json());
    const db = ctx.getDb();
    requireDisplayedGrant(c.req.header("X-YangXia-Grant"), assertProfileAccess(db, actor, id, "read_basic").grant_id);
    const done = confirmConsentOp(db, withdrawalsPath(ctx.config.dataDir), ctx.templates.current(), actor, id, body, ctx.now());
    const meta = assertProfileAccess(db, actor, id, "read_basic");
    return c.json({ ok: true, ...done, status: consentStatus(db, ctx.templates.current(), actor, meta) }, 201);
  });

  app.get("/api/profiles/:id/withdraw/preview", (c) => {
    return c.json({ preview: withdrawalPreview(ctx, c.get("actor"), c.req.param("id"), ctx.now()) });
  });

  // 撤回并删除：独立成年人本人；代管成人由管理者照本人要求，未成年仅登记监护人。只在网页上，要输代号
  app.post("/api/profiles/:id/withdraw", async (c) => {
    const actor = c.get("actor");
    const id = c.req.param("id");
    const body = WithdrawSchema.parse(await c.req.json());
    const db = ctx.getDb();
    const now = ctx.now();
    let aborted = 0;
    const res = withdrawProfile(db, withdrawalsPath(ctx.config.dataDir), {
      profileId: id, actorUserId: actor.userId, actorSessionId: actor.sessionId, now,
      checkAndAbort() {
        const meta = assertProfileAccess(db, actor, id, "read_detail", true);
        assertGuardianIfMinor(actor, meta);
        if (actor.sessionKind !== "web") throw new AppError(403, "WITHDRAW_ON_WEB", "删除档案要在网页上做。手机上可以先撤回同意、停用");
        if (body.code.trim() !== meta.code) throw new AppError(400, "WITHDRAW_CODE_MISMATCH", "输入的代号和档案的代号不一样，没有删除");
        if (body.scopeHash !== withdrawalPreview(ctx, actor, id, now).scopeHash) {
          throw new AppError(409, "WITHDRAW_PREVIEW_CHANGED", "没有删除。档案状态或删除范围已变化，请先核对是否已恢复使用，重新征询本人或监护人后再决定。");
        }
        aborted = abortTurnsForProfile(db, id);
      },
    });
    const left = removeRestoreLeftovers(ctx.config.dbPath, db);
    return c.json({ ok: true, deletedMember: false, abortedTurns: aborted, scrubbed: res.scrubbed && left.length === 0 });
  });

  // 补筛入口先检查收集范围。旧档仍可打开告知页和补答页，不能用旧题序推断。
  app.get("/api/profiles/:id/screening", (c) => {
    const db = ctx.getDb(), id = c.req.param("id"), t = ctx.templates.current();
    const meta = assertProfileAccess(db, c.get("actor"), id, "manage");
    assertConsent(db, t, meta, "收筛查");
    const profile = JSON.parse(meta.profile_json);
    const now = ctx.now();
    const items = screeningFor(t.manifest, profile.age)?.items ?? [];
    const stale = bodyChangeIssue(buildAssessContext(loadProfileState(db, meta.id).bundle, t, { now }))?.requirement === "changeScreen";
    return c.json({
      version: meta.version, date: dateInZone(now, meta.timezone),
      recheckTicket: recheckTicket(ctx, c.get("actor"), id, meta.grant_id, meta.version),
      items, missing: stale ? items : missingScreening(t.manifest, profile),
      notCovered: notCoveredItems(t.manifest, profile.age)
    });
  });

  app.get("/api/profiles/:id/day-overview", (c) => {
    const db = ctx.getDb(), id = c.req.param("id"), t = ctx.templates.current();
    const meta = assertProfileAccess(db, c.get("actor"), id, "read_detail", true);
    assertHandoverReview(db,t,meta);
    assertNotWithdrawn(meta);
    const { bundle } = loadProfileState(db, id, { now: ctx.now() });
    const spec = readinessFor(t, productOf(bundle));
    const weeks = [...new Set<string>((bundle.profile.segments ?? []).map((s: { start: string }) => s.start))].reverse();
    const { count, key } = pendingMedical(bundle, t, dateInZone(ctx.now(), meta.timezone));
    return c.json({
      version: meta.version, age: meta.age, moveDay: spec?.moveDay, school: spec?.school, medical: { count, key },
      weeks: weeks.map(start => ({ start, ...weekDaySummary(bundle, start) })),
      conflicts: dayConflicts(db, id, meta.version, meta.timezone)
    });
  });

  app.post("/api/profiles/:id/day-clearances", async c => {
    const body = z.object({
      expectedVersion: z.number().int().positive(), key: z.string(), doctorDate: z.string(),
      coversAll: z.literal(true)
    }).strict().parse(await c.req.json());
    return c.json(recordMedicalDate(ctx.getDb(), ctx.templates.current(), c.get("actor"), c.req.param("id"),
      body.expectedVersion, body.key, body.doctorDate, ctx.now()));
  });

  app.post("/api/profiles/:id/day-conflicts/resolve", async c => {
    const body = z.object({ expectedVersion: z.number().int().positive(), key: z.string(), keep: z.array(z.string()) }).strict().parse(await c.req.json());
    return c.json(resolveDayConflict(ctx.getDb(), ctx.templates.current(), c.get("actor"), c.req.param("id"),
      body.expectedVersion, body.key, body.keep, ctx.now()));
  });

  app.post("/api/profiles/:id/moves/search", async c => {
    const db = ctx.getDb(), id = c.req.param("id"), t = ctx.templates.current();
    const meta = assertProfileAccess(db, c.get("actor"), id, "read_basic");
    assertNotWithdrawn(meta);
    const { query } = z.object({ query: z.string().trim().min(1).max(60) }).strict().parse(await c.req.json());
    const { bundle } = loadProfileState(db, id, { now: ctx.now() });
    return c.json({ matches: queryExternalMoves(t, productOf(bundle), query) });
  });

  app.post("/api/profiles/:id/member", async c => {
    const input = ChangeMember.parse(await c.req.json());
    return c.json(changeMember(ctx, c.get("actor"), c.req.param("id"), input));
  });

  app.patch("/api/profiles/:id", async (c) => {
    const actor = c.get("actor");
    const id = c.req.param("id");
    const body = UpdateProfileSchema.parse(await c.req.json());
    const db = ctx.getDb();
    assertProfileAccess(db, actor, id, "manage");
    const res = updateProfileOp(db, ctx.templates.current(), actor, id, body, ctx.now());
    return c.json({ ok: true, ...res });
  });

  app.get("/api/profiles/:id/audit", (c) => {
    const actor = c.get("actor");
    const db = ctx.getDb();
    const id = c.req.param("id");
    assertProfileAccess(db, actor, id, "read_detail");
    const state = loadProfileState(db, id, { now: ctx.now() });
    const issues = auditProfileBundle(state.bundle, ctx.templates.current(), { now: ctx.now() });
    const logs = db
      .prepare(
        `SELECT id, actor_user_id, actor_session_id, action, fields_json, rule_or_reason, created_at
         FROM audit_logs WHERE profile_id = ? ORDER BY created_at DESC LIMIT 100`,
      )
      .all(id) as Record<string, unknown>[];
    return c.json({
      issues,
      auditLogs: logs.map((l) => ({
        id: l.id,
        actorUserId: l.actor_user_id,
        actorSessionId: l.actor_session_id,
        action: l.action,
        fields: JSON.parse(String(l.fields_json || "[]")),
        ruleOrReason: l.rule_or_reason,
        createdAt: l.created_at,
      })),
    });
  });

  app.post("/api/profiles/:id/pairing-code", (c) => {
    const actor = c.get("actor");
    const db = ctx.getDb();
    const id = c.req.param("id");
    const meta = assertProfileAccess(db, actor, id, "manage");
    assertGuardianIfMinor(actor, meta);
    requireDisplayedGrant(c.req.header("X-YangXia-Grant"), meta.grant_id);
    if (meta.age === "a06" && !canPairForChange(ctx,JSON.parse(meta.profile_json),meta.timezone)) {
      throw new AppError(400, "UNSUPPORTED_FOR_MOBILE", "6–12 岁家长版无手机跟练课程，无需生成手机绑定码");
    }
    assertNotWithdrawn(meta);
    const now = ctx.now();
    const code = generatePairingCode();
    const codeHash = sha256Hex(code);
    const expiresAt = new Date(now.getTime() + 5 * 60_000).toISOString();

    db.prepare(
      `INSERT INTO pairing_codes (id, code_hash, profile_id, created_by, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(newId(), codeHash, id, actor.userId, expiresAt, now.toISOString());

    writeAuditLog(db, {
      actorUserId: actor.userId,
      actorSessionId: actor.sessionId,
      profileId: id,
      action: "pairing_code.create",
      fields: ["pairing_codes"],
      ruleOrReason: "ttl_5m_128bit",
      now,
    });

    return c.json(
      {
        ok: true,
        code,
        profileId: id,
        profileCode: meta.code,
        expiresAt,
        qrPayload: JSON.stringify({ type: "yangxia_pair", code, profileCode: meta.code }),
      },
      201,
    );
  });

  // 评估表单：这一种评估要问、要测什么（和 course assess 同一份）
  app.get("/api/profiles/:id/assessments/form", (c) => {
    const actor = c.get("actor");
    const db = ctx.getDb();
    const id = c.req.param("id");
    assertHandoverReview(db,ctx.templates.current(),assertProfileAccess(db, actor, id, "manage", true));
    const now = ctx.now();
    const state = loadProfileState(db, id, { now });
    const grant = c.req.header("X-YangXia-Grant");
    if (grant !== undefined) requireDisplayedGrant(grant, state.meta.grant_id);
    assertNonEntryRoute(state.meta.age,{kind:c.req.query("kind")});
    const requested = c.req.query("product");
    if (requested && ctx.templates.current().manifest.products.find(p=>p.name===requested)?.age !== state.meta.age)
      throw new AppError(422,"USE_CHANGE_PLAN","跨年龄请从换场地或年龄段入口核对新角色告知");
    const form = assessmentForm(state.bundle, ctx.templates.current(), c.req.query("kind") ?? "", {
      product: c.req.query("product") || undefined,
      entryPrereqsOnly: true, handover: !!state.meta.adult_pending, now,
    });
    if ("error" in form) throw new AppError(422, "ASSESSMENT_FORM_UNAVAILABLE", form.error);
    // 汇总、说明换成界面说法（测试编号、年龄段代号、英文字段名、原始 JSON）；命令行打印的 lines 不给网页
    const { lines: _lines, ...rest } = presentAssessmentForm(form);
    return c.json({
      declaration: DECLARATION, form: rest, version: state.meta.version,
      today: dateInZone(now, state.meta.timezone), templateHash: ctx.templates.current().templateHash,
      reports: c.req.query("kind") === "触发" ? outstandingReports(state.bundle, ctx.templates.current(), ctx.now()) : [],
    } satisfies AssessmentFormResponse);
  });

  app.post("/api/profiles/:id/assessments/link", async c => {
    const id = c.req.param("id"), db = ctx.getDb(), actor = c.get("actor");
    assertProfileAccess(db, actor, id, "manage");
    const input = z.object({
      expectedVersion: z.number().int().positive(), assessmentId: z.string(),
      dayEventIds: z.array(z.string()).min(1)
    }).strict().parse(await c.req.json());
    return c.json(linkExistingAssessment(db, ctx.templates.current(), actor, id, input.expectedVersion, input.assessmentId, input.dayEventIds, ctx.now()));
  });

  app.get("/api/profiles/:id/assessments", (c) => {
    const actor = c.get("actor");
    const db = ctx.getDb();
    const id = c.req.param("id");
    assertHandoverReview(db,ctx.templates.current(),assertProfileAccess(db, actor, id, "read_detail", true));
    const state = loadProfileState(db, id, { now: ctx.now() });
    const grant = c.req.header("X-YangXia-Grant");
    if (grant !== undefined) requireDisplayedGrant(grant, state.meta.grant_id);
    const snap = ctx.templates.current();
    const rows = db
      .prepare("SELECT * FROM assessments WHERE profile_id = ? ORDER BY assess_date DESC, created_at DESC")
      .all(id) as unknown as AssessmentDbRow[];
    const histories = endHistories(db, id, rows);
    const starts = new Map(db.prepare("SELECT operation_id,week_start FROM end_review_receipts WHERE profile_id=?")
      .all(id).map(r => [String(r.operation_id), String(r.week_start)]));

    const kind = c.req.query("kind");
    const endSummary =
      kind === "段末" || kind === "周期末"
        ? inspectEndSummary(state.bundle, snap, kind, { now: ctx.now() })
        : null;

    return c.json({
      version: state.meta.version,
      assessments: rows.map((r) => {
        const history = histories.get(r.id);
        const record = history?.record ?? JSON.parse(r.assessment_json);
        return {
        id: r.id,
        kind: r.kind,
        date: r.assess_date,
        logicalPath: r.logical_path,
        archivedSegment: r.archived_segment,
        record,
        conclusionText: history?.broken ? ["修订记录待核对，暂不能使用这份结论。"] : conclusionLines(record.conclusion),
        ...(history && (history.broken || history.chain.length > 1) && {
          originalConclusionText: conclusionLines(history.original.conclusion),
          revisions: history.broken ? [] : history.chain.slice(1).map((entry, i) => ({
            at: entry.created_at, start:starts.get(entry.operation_id), from: JSON.parse(history.chain[i].conclusion_json).result,
            to: JSON.parse(entry.conclusion_json).result,
          })),
        }),
        createdAt: r.created_at,
        } satisfies AssessmentListItem;
      }),
      assessRules: snap.rules ? assessRules(snap.rules) : null,
      endSummary,
    });
  });

  app.post("/api/profiles/:id/assessments", async (c) => {
    const actor = c.get("actor");
    const id = c.req.param("id");
    const body = SubmitAssessmentSchema.parse(await c.req.json());
    const db = ctx.getDb();
    const meta = assertProfileAccess(db, actor, id, "manage", true);
    assertHandoverReview(db,ctx.templates.current(),meta);
    const grant = c.req.header("X-YangXia-Grant");
    if (grant !== undefined) requireDisplayedGrant(grant, meta.grant_id);
    const res = submitAssessmentOp(db, ctx.templates.current(), actor, id, body, ctx.now());
    return c.json({ ok: true, ...res }, 201);
  });

  app.get("/api/profiles/:id/reviews", (c) => {
    const actor = c.get("actor");
    const db = ctx.getDb();
    const id = c.req.param("id");
    assertHandoverReview(db,ctx.templates.current(),assertProfileAccess(db, actor, id, "read_detail", true));
    const rows = db
      .prepare("SELECT * FROM reviews WHERE profile_id = ? ORDER BY start_date DESC, week DESC")
      .all(id) as Record<string, unknown>[];
    const sessions = db
      .prepare(
        "SELECT id, course_id, started_at, ended_at, has_symptoms, edited, stale_course, legacy_path, session_json FROM workout_sessions WHERE profile_id = ? ORDER BY started_at DESC LIMIT 60",
      )
      .all(id) as Record<string, unknown>[];
    return c.json({
      reviews: rows.map((r) => ({
        id: r.id,
        segment: r.segment,
        week: r.week,
        startDate: r.start_date,
        archivedSegment: r.archived_segment,
        reviewJson: JSON.parse(String(r.review_json)),
        reviewMd: r.review_md,
        updatedAt: r.updated_at,
      })),
      sessions: sessions.map((s) => {
        const record = JSON.parse(String(s.session_json));
        return {
          id: s.id,
          courseId: s.course_id,
          startedAt: s.started_at,
          endedAt: s.ended_at,
          hasSymptoms: s.has_symptoms === 1,
          edited: s.edited === 1,
          staleCourse: s.stale_course === 1,
          legacyPath: s.legacy_path,
          displayTitle: storedLessonTitle(db, id, String(s.id), record),
          record,
        };
      }),
    });
  });

  // 周复盘表单：这一周的记录、要填的项、下一周可选怎么走（symptoms 走请求体，不进网址）
  app.post("/api/profiles/:id/reviews/form", async (c) => {
    const actor = c.get("actor");
    const db = ctx.getDb();
    const id = c.req.param("id");
    assertHandoverReview(db,ctx.templates.current(),assertProfileAccess(db, actor, id, "manage", true));
    const body = ReviewFormSchema.parse(await c.req.json().catch(() => ({})));
    const now = ctx.now();
    const state = loadProfileState(db, id, { now });
    const grant = c.req.header("X-YangXia-Grant");
    if (grant !== undefined) requireDisplayedGrant(grant, state.meta.grant_id);
    const t = ctx.templates.current();
    const result = reviewWorkspace(db, state, t, now, { ...body, actorId:actor.userId, webActivities:actor.sessionKind === "web" });
    return c.json({ declaration: DECLARATION, ...result,
      today: dateInZone(now, state.meta.timezone), templateHash: t.templateHash } satisfies ReviewFormResponse);
  });

  // 个人进度：能改哪些动作、哪条规则、依据可选哪几份记录
  app.get("/api/profiles/:id/progress/form", (c) => {
    const actor = c.get("actor");
    const db = ctx.getDb();
    const id = c.req.param("id");
    assertProfileAccess(db, actor, id, "manage");
    const state = loadProfileState(db, id, { now: ctx.now() });
    const form = progressForm(state.bundle, ctx.templates.current(), { now: ctx.now() });
    if ("error" in form) throw new AppError(422, "PROGRESS_FORM_UNAVAILABLE", form.error);
    if (state.bundle.calendar?.paused) {
      // 只给可办理的超限减量，不用手输动作编号。提交仍按当时版本在锁内重放。
      const issues = auditProfileBundle(state.bundle, ctx.templates.current(), { now: ctx.now() })
        .filter(i => i.code === "PROGRESS_RANGE" && i.level === "error");
      form.moves = form.moves.map(m => ({
        ...m, fields: m.fields.filter(f => issues.some(i => i.path.endsWith(`progress.${m.move}.${f}`))),
      })).filter(m => m.fields.length);
      form.rules = form.rules.filter(r => r.rule === "减量");
      form.evidence = { sessions: [], reviews: [], assessments: [] };
    }
    return c.json({ declaration: DECLARATION, form, version: state.meta?.version } satisfies ProgressFormResponse);
  });

  // 个人进度调整：和 Agent 工具同一个写入操作，重放核对不合规则的整批拒
  app.post("/api/profiles/:id/progress-log", async (c) => {
    const actor = c.get("actor");
    const id = c.req.param("id");
    const body = ProgressLogSchema.parse(await c.req.json());
    const db = ctx.getDb();
    assertProfileAccess(db, actor, id, "manage");
    const res = appendProgressLogOp(db, ctx.templates.current(), actor, id, body, ctx.now());
    return c.json({ ok: true, version: res.version, progress: res.progress, invalidatedCourses: res.invalidatedCourses, warnings: res.warnings } satisfies ProgressLogResponse);
  });

  app.post("/api/profiles/:id/reviews", async (c) => {
    const actor = c.get("actor");
    const id = c.req.param("id");
    const body = SubmitReviewSchema.parse(await c.req.json());
    const db = ctx.getDb();
    const meta = assertProfileAccess(db, actor, id, "manage", true);
    assertHandoverReview(db,ctx.templates.current(),meta);
    const grant = c.req.header("X-YangXia-Grant");
    if (grant !== undefined) requireDisplayedGrant(grant, meta.grant_id);
    const res = submitReviewOp(db, ctx.templates.current(), actor, id, body, ctx.now(), body.preview);
    if (body.preview) return c.json({ ok: true, preview: res.preview });
    return c.json({ ok: true, ...res }, 201);
  });

  app.post("/api/profiles/:id/plan-sheet", async (c) => {
    const actor = c.get("actor");
    const id = c.req.param("id");
    let expectedVersion: number | undefined;
    try {
      const raw = await c.req.json();
      if (typeof raw?.expectedVersion === "number") expectedVersion = raw.expectedVersion;
    } catch {
      /* 允许空 body */
    }
    const db = ctx.getDb();
    assertProfileAccess(db, actor, id, "manage");
    const res = generatePlanSheetOp(db, ctx.templates.current(), actor, id, expectedVersion, ctx.now());
    return c.json({ ok: true, ...res }, 201);
  });

  app.get("/api/profiles/:id/documents", (c) => {
    const actor = c.get("actor");
    const db = ctx.getDb();
    const id = c.req.param("id");
    const meta = assertProfileAccess(db, actor, id, "read_basic");
    const canManage = manages(actor, meta);
    const rows = canManage
      ? (db.prepare("SELECT * FROM documents WHERE profile_id = ? ORDER BY updated_at DESC").all(id) as unknown as DocumentDbRow[])
      : (db
          .prepare("SELECT * FROM documents WHERE profile_id = ? AND doc_type = 'plan' ORDER BY updated_at DESC")
          .all(id) as unknown as DocumentDbRow[]);
    // 日期、模板、补传记录也能使旧单失效。历史保留，只有当前仍可按原样生成的那张能当本周单。
    const now = ctx.now();
    const eligible = meta.identity_state === "active" && !meta.adult_pending && !meta.withdraw_requested_at &&
      !mobileConsent(db, ctx.templates.current(), actor, meta).blocked;
    const current = eligible && rows.some(d => d.doc_type === "plan" && !d.readonly_legacy && d.archived_segment == null)
      ? generateProfileSheet(loadProfileState(db, id).bundle, ctx.templates.current(), { now })
      : null;
    // 提示仅随当前管理视图返回，不写回历史文档、家庭菜单或只读成员视图。
    const dietNote = canManage && eligible && (meta.age === "a18" || meta.age === "a40")
      ? mealGuidance(JSON.parse(meta.profile_json), dateInZone(now, meta.timezone)).personalNote : null;
    return c.json({
      declaration: DECLARATION,
      version: meta.version,
      ...(dietNote ? { dietNote } : {}),
      ...(canManage ? {
        household: JSON.parse(meta.profile_json).household ?? [],
        householdNeedsReview: !!JSON.parse(meta.profile_json).householdNeedsReview,
      } : {}),
      documents: rows.map((d) => ({
        currentPlan: d.doc_type === "plan" && !meta.withdraw_requested_at && !d.readonly_legacy && d.archived_segment == null &&
          current?.file === d.legacy_path && current.text === d.content_md,
        id: d.id,
        docType: d.doc_type,
        title: d.title,
        segment: d.segment,
        week: d.week,
        weekStart: d.week_start,
        archivedSegment: d.archived_segment,
        legacyPath: d.legacy_path,
        readonlyLegacy: d.readonly_legacy === 1,
        contentMd: d.content_md,
        templateVersion: d.template_version,
        updatedAt: d.updated_at,
      })),
    });
  });

  app.post("/api/profiles/:id/documents", async (c) => {
    const actor = c.get("actor");
    const id = c.req.param("id");
    const body = SaveDocSchema.parse(await c.req.json());
    const db = ctx.getDb();
    assertProfileAccess(db, actor, id, "manage");
    const res = saveDocumentOp(db, ctx.templates.current(), actor, id, body, ctx.now());
    return c.json({ ok: true, ...res }, 201);
  });

  app.get("/api/profiles/:id/change-plan", c => {
    const actor = c.get("actor"), db = ctx.getDb(), t = ctx.templates.current(), now = ctx.now();
    const meta = assertProfileAccess(db, actor, c.req.param("id"), "manage", true);
    assertGuardianIfMinor(actor, meta);
    const product = c.req.query("product");
    const result = changeNotice(db,t,actor,meta,now,product);
    if (product && "need" in result && !result.need) return c.json({...result, questions:changeQuestions(db,t,meta,now,product)});
    return c.json(result);
  });

  app.post("/api/profiles/:id/change-plan/confirm", async c => {
    const data = ChangeTarget.extend({confirmation:ConsentInputSchema}).strict().parse(await c.req.json());
    const actor = c.get("actor"), db = ctx.getDb(), id = c.req.param("id");
    assertGuardianIfMinor(actor, assertProfileAccess(db,actor,id,"manage",true));
    return c.json(confirmChange(db,ctx.templates.current(),actor,id,ctx.now(),data.expectedVersion,data.product,data.confirmation));
  });

  app.post("/api/profiles/:id/change-plan/form", async c => {
    const data = ChangeDraft.parse(await c.req.json());
    const db = ctx.getDb(), id = c.req.param("id");
    assertGuardianIfMinor(c.get("actor"), assertProfileAccess(db,c.get("actor"),id,"manage",true));
    return c.json(changeForm(db,ctx.templates.current(),id,ctx.now(),data,ctx,c.get("actor")));
  });

  app.post("/api/profiles/:id/change-plan", async c => {
    const data = ChangeSubmit.parse(await c.req.json());
    const actor = c.get("actor"), db = ctx.getDb(), id = c.req.param("id");
    assertGuardianIfMinor(actor, assertProfileAccess(db,actor,id,"manage",true));
    return c.json(changePlan(db,ctx.templates.current(),actor,id,ctx.now(),data,ctx));
  });

  app.post("/api/profiles/:id/graduate",async c=>{
    const input=z.object({expectedVersion:z.number().int().positive(),birth:z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/)}).strict().parse(await c.req.json());
    const db=ctx.getDb(),t=ctx.templates.current(),now=ctx.now(),actor=c.get("actor"),id=c.req.param("id");
    assertGuardianIfMinor(actor, assertProfileAccess(db,actor,id,"manage"));
    const result=updateProfileOp(db,t,actor,id,{expectedVersion:input.expectedVersion},now,meta=>{
      assertConsent(db,t,meta,"收记录");
      const p=JSON.parse(meta.profile_json),ar=assessRules(t.rules),today=dateInZone(now,meta.timezone);
      if (!ar || p.birth || p.age!=="a13" || !ageAt(p,today,ar.assess).graduated ||
          ageAt({...p,birth:input.birth},today,ar.assess).age!=="a13" ||
          ageAt({birth:input.birth},today,ar.assess).age!=="a13")
        throw new AppError(422,"GRADUATION_AGE","只用于已毕业仍未满十八岁的档案。成年后先办理交接。");
      return {birth:input.birth};
    });
    return c.json({version:result.version});
  });

  app.get("/api/profiles/:id/management", c => {
    const db = ctx.getDb();
    const meta = assertProfileAccess(db, c.get("actor"), c.req.param("id"), "manage");
    return c.json(management(db, ctx.templates.current(), meta, ctx.now()));
  });

  app.post("/api/profiles/:id/management", async c => {
    const {expectedVersion, change} = z.object({
      expectedVersion: z.number().int().positive(), change: ManagementChange,
    }).strict().parse(await c.req.json());
    const db = ctx.getDb(), t = ctx.templates.current(), now = ctx.now();
    const actor = c.get("actor"), id = c.req.param("id");
    assertProfileAccess(db, actor, id, "manage");
    const r = updateProfileOp(db, t, actor, id, {expectedVersion}, now, meta => managementPatch(db, t, meta, now, change));
    return c.json({version: r.version, invalidatedCourses: r.invalidatedCourses});
  });

  // 开下一段（阶段 9-0）：段末、周期末评估之后照结论列选项；提交时在锁里重算，不信客户端拼的
  app.get("/api/profiles/:id/next-segment", (c) => {
    const actor = c.get("actor");
    const id = c.req.param("id");
    const db = ctx.getDb();
    const meta = assertProfileAccess(db, actor, id, "manage");
    const grant = c.req.header("X-YangXia-Grant");
    if (grant !== undefined) requireDisplayedGrant(grant, meta.grant_id);
    // 本人改了开始日期：按那一天重算（要照实告诉的话、被拒的原因可能跟着变）；不合格式的按建议的那天
    const start = c.req.query("start");
    const r = nextSegmentOptionsOp(db, ctx.templates.current(), id, ctx.now(), start && /^\d{4}-\d{2}-\d{2}$/.test(start) ? start : undefined);
    return c.json({ declaration: DECLARATION, ...r } satisfies NextSegmentResponse);
  });

  app.post("/api/profiles/:id/next-segment", async (c) => {
    const actor = c.get("actor");
    const id = c.req.param("id");
    const body = OpenNextSegmentSchema.parse(await c.req.json());
    const db = ctx.getDb();
    const meta = assertProfileAccess(db, actor, id, "manage");
    const grant = c.req.header("X-YangXia-Grant");
    if (grant !== undefined) requireDisplayedGrant(grant, meta.grant_id);
    const res = openNextSegmentOp(db, ctx.templates.current(), actor, id, body, ctx.now());
    return c.json({ ok: true, version: res.version, option: res.option, segments: res.profile.segments, invalidatedCourses: res.invalidatedCourses } satisfies OpenNextSegmentResponse, 201);
  });

  app.post("/api/profiles/:id/next-segment/undo", async (c) => {
    const actor = c.get("actor");
    const id = c.req.param("id");
    const body = UndoNextSegmentSchema.parse(await c.req.json().catch(() => ({})));
    const db = ctx.getDb();
    const meta = assertProfileAccess(db, actor, id, "manage");
    const grant = c.req.header("X-YangXia-Grant");
    if (grant !== undefined) requireDisplayedGrant(grant, meta.grant_id);
    const res = undoNextSegmentOp(db, ctx.templates.current(), actor, id, body, ctx.now());
    return c.json({ ok: true, version: res.version, segments: res.profile.segments });
  });

  app.post("/api/profiles/:id/archive-segment", async (c) => {
    const actor = c.get("actor");
    const id = c.req.param("id");
    const body = ArchiveSegmentSchema.parse(await c.req.json());
    const db = ctx.getDb();
    const meta = assertProfileAccess(db, actor, id, "manage");
    const grant = c.req.header("X-YangXia-Grant");
    if (grant !== undefined) requireDisplayedGrant(grant, meta.grant_id);
    const res = archiveSegmentOp(db, ctx.templates.current(), actor, id, body.segment, body.expectedVersion, ctx.now());
    return c.json({ ok: true, ...res });
  });

  app.get("/api/profiles/:id/schedule", (c) => {
    const actor = c.get("actor");
    const db = ctx.getDb();
    const id = c.req.param("id");
    const before = assertProfileAccess(db, actor, id, "read_basic");
    const grant = c.req.header("X-YangXia-Grant");
    if (grant !== undefined) requireDisplayedGrant(grant, before.grant_id);
    if (before.identity_state !== "active") throw new AppError(409, "IDENTITY_PAUSED", "档案已暂停，请先核对本人关系。");
    // 手机账号也能读未启用周课表的课程信封，按同一套能力要求取课。
    if (actor.sessionKind !== "web") requireTeenSafety(c, before.age);
    const now = ctx.now();
    ctx.templates.recheckProfile(db, id, now);
    const meta = assertProfileAccess(db, actor, id, "read_basic");
    const profile = JSON.parse(meta.profile_json) as Record<string, any>;
    const seg = currentSegment(profile);
    const snap = ctx.templates.current();
    const productPlan = snap.plans?.products?.[String(seg?.product ?? profile.product ?? "")];
    const segType = seg?.phase === "稳定" ? "稳定" : (seg?.type ?? "标准");
    const segWeek = seg?.week ?? 1;
    const days = productPlan ? planDays(productPlan, segType, segWeek) : [];
    const pickGroupsByDay = Object.fromEntries(
      days.map((d) => {
        const rows = productPlan && snap.rules ? dayRows(productPlan, snap.rules, profile, segType, segWeek, d) : [];
        const groups = new Map<string, string[]>();
        for (const r of rows) {
          if (r.trim.kind === "rotate") {
            const list = groups.get(r.trim.group) ?? [];
            for (const mv of r.moves) if (!list.includes(mv)) list.push(mv);
            groups.set(r.trim.group, list);
          }
        }
        return [d, Object.fromEntries(groups)];
      }),
    );

    const courseRows = db
      .prepare("SELECT * FROM courses WHERE profile_id = ? AND (status = 'active' OR id IN (SELECT id FROM courses WHERE profile_id = ? AND status='invalidated' ORDER BY updated_at DESC LIMIT 40)) ORDER BY updated_at DESC, variant, part")
      .all(id, id) as unknown as CourseDbRow[];
    const manager = actor.sessionKind === "web" && canPerformOnProfile(actor, meta, "manage")
      && !meta.withdraw_requested_at && !meta.adult_pending;
    // 带日期的课程只交给管理端或按日期核对的手机接口。
    const showCourses = manager || (!mobileConsent(db, snap, actor, meta).blocked && !courseRows.some(r=>r.status==="active" && r.assignment_id));
    const clock = manager ? intakeClock(ctx, meta.timezone, now) : undefined;
    const calendar = manager && meta.age !== "a06" ? scheduleCalendar(db, snap, id, now,
      c.req.header("X-YangXia-Recovery") === "1" ? actor : undefined) : undefined;
    if (calendar && grant) returnCalendar(db, snap, actor, meta, now, calendar);
    const allowFigures = manager && canShowDayFigures(ctx, actor, meta, calendar);
    const dayPreview = !manager || meta.age === "a06" ? {} : schedulePreview(db, snap, id, now, undefined, allowFigures);
    // 只随可预览的本周管理页下发成品原文，不加入模型候选、手机协议或保存请求。
    if (allowFigures && calendar?.policy?.product === "18-39岁-居家版" && seg?.phase === "起始" &&
        (seg.type === "标准" || seg.type === "减量") && calendar.policy.reduced === (seg.type === "减量") && dayPreview.A) {
      calendar.stretchGuides = verifiedStretchGuides(readinessFor(snap, calendar.policy.product)?.stretches,
        calendar.recoveryOptions.some(r => r.id === "stretch" && r.seconds === 720));
    }
    if (calendar && !calendar.stretchGuides?.rest) delete calendar.fridayRecovery;
    const recentSessions = db
      .prepare(
        "SELECT id, course_id, started_at, ended_at, has_symptoms, edited, stale_course, legacy_path, session_json FROM workout_sessions WHERE profile_id = ? ORDER BY started_at DESC LIMIT 30",
      )
      .all(id) as unknown as (ScheduleResponse["recentSessions"][number] & {session_json: string})[];

    return c.json({
      declaration: DECLARATION,
      profileId: id,
      code: meta.code,
      age: meta.age,
      version: meta.version,
      ...(clock ? { date:clock.today, millisecondsUntilDayChange:clock.millisecondsUntilDayChange, templateHash: snap.templateHash } : {}),
      calendar,
      coursesHidden: !showCourses,
      hasConflict: manager && meta.has_conflict === 1,
      conflict: manager && meta.conflict_json ? JSON.parse(meta.conflict_json) : null,
      currentSegment: seg,
      supportedForWorkout: meta.age !== "a06",
      days: manager ? days : [],
      pickGroupsByDay: manager ? pickGroupsByDay : {},
      dayPreview,
      // 排课页给管的人看，课照列；别的人、手机上，缺确认的和取课一样不给
      activeCourses: showCourses ? courseRows.filter((r) => r.status === "active").map(courseRowToEnvelope) : [],
      invalidatedCourses: manager ? courseRows
        .filter((r) => r.status === "invalidated")
        .map((r) => ({
          id: r.id,
          courseId: r.course_id,
          displayTitle: recordedTitle(JSON.parse(r.course_json)),
          segment: r.segment,
          week: r.week,
          day: r.day,
          half: r.half === 1,
          part: r.part ?? 1,
          parts: r.parts ?? 1,
          invalidatedReason: r.invalidated_reason,
          updatedAt: r.updated_at,
        })) : [],
      recentSessions: manager ? recentSessions.map(({ session_json, ...summary }) => {
        return { ...summary, displayTitle: storedLessonTitle(db, id, summary.id, JSON.parse(session_json)) };
      }) : [],
    } satisfies ScheduleResponse);
  });

  app.post("/api/profiles/:id/return-training", async (c) => {
    const input = ReturnRequest.parse(await c.req.json());
    return c.json(returnTraining(ctx.getDb(), ctx.templates.current(), c.get("actor"), c.req.param("id"),
      c.req.header("X-YangXia-Grant"), input, ctx.now()));
  });

  app.post("/api/profiles/:id/return-training/check-starts", async (c) => {
    const input = ReturnClock.parse(await c.req.json());
    return c.json(checkReturnStarts(ctx.getDb(), ctx.templates.current(), c.get("actor"), c.req.param("id"),
      c.req.header("X-YangXia-Grant"), input, ctx.now()));
  });

  app.post("/api/profiles/:id/return-training/receipt", async (c) => {
    const input = ReturnReceipt.parse(await c.req.json());
    return c.json(returnReceipt(ctx.getDb(), c.get("actor"), c.req.param("id"), c.req.header("X-YangXia-Grant"), input));
  });

  app.post("/api/profiles/:id/calendar/preview", async (c) => {
    const input = CalendarSchema.parse(await c.req.json());
    const db = ctx.getDb(), actor = c.get("actor"), id = c.req.param("id");
    requireDisplayedGrant(c.req.header("X-YangXia-Grant"), assertProfileAccess(db, actor, id, "manage").grant_id);
    return c.json(changeCalendar(db,ctx.templates.current(),actor,id,input,ctx.now(),
      c.req.header("X-YangXia-Recovery") === "1", true));
  });

  app.post("/api/profiles/:id/calendar", async (c) => {
    const input=CalendarSchema.parse(await c.req.json());
    const grant = c.req.header("X-YangXia-Grant");
    if (grant !== undefined) requireDisplayedGrant(grant,
      assertProfileAccess(ctx.getDb(), c.get("actor"), c.req.param("id"), "read_basic").grant_id);
    return c.json(changeCalendar(ctx.getDb(),ctx.templates.current(),c.get("actor"),c.req.param("id"),input,ctx.now(),
      c.req.header("X-YangXia-Recovery") === "1"));
  });

  app.post("/api/profiles/:id/schedule/check", async (c) => {
    const input = ScheduleCheckSchema.parse(await c.req.json());
    return c.json(checkSchedule(ctx.getDb(), ctx.templates.current(), c.get("actor"), c.req.param("id"), input, ctx.now()));
  });

  app.post("/api/profiles/:id/schedule/preview", async (c) => {
    const id = c.req.param("id");
    const choice = PublishCourseSchema.pick({ day: true, half: true, picks: true }).parse(await c.req.json());
    const db = ctx.getDb();
    const meta = assertProfileAccess(db, c.get("actor"), id, "manage");
    if (c.get("actor").sessionKind !== "web") requireTeenSafety(c, meta.age);
    const actor = c.get("actor"), snap = ctx.templates.current(), now = ctx.now();
    const allowFigures = actor.sessionKind === "web" && meta.age === "a18" && !meta.withdraw_requested_at &&
      canShowDayFigures(ctx, actor, meta, scheduleCalendar(db, snap, id, now));
    const preview = meta.withdraw_requested_at ? null : schedulePreview(db, snap, id, now, choice, allowFigures)[choice.day];
    return c.json({ preview: preview ?? null, version: meta.version });
  });

  app.post("/api/profiles/:id/courses/publish", async (c) => {
    const actor = c.get("actor");
    const id = c.req.param("id");
    const body = PublishCourseSchema.parse(await c.req.json());
    const db = ctx.getDb();
    const meta = assertProfileAccess(db, actor, id, "manage");
    const grant = c.req.header("X-YangXia-Grant");
    if (grant !== undefined) requireDisplayedGrant(grant, meta.grant_id);
    if (actor.sessionKind !== "web") requireTeenSafety(c, meta.age);
    const res = publishCourseOp(db, ctx.templates.current(), actor, id, body, ctx.now());
    return c.json({ ok: true, ...res }, 201);
  });

  app.post("/api/profiles/:id/courses/:courseRecordId/invalidate", async (c) => {
    const actor = c.get("actor");
    const id = c.req.param("id");
    const courseRecordId = c.req.param("courseRecordId");
    const body = InvalidateCourseSchema.parse(await c.req.json());
    const db = ctx.getDb();
    assertProfileAccess(db, actor, id, "manage");
    const res = invalidateCourseOp(db, actor, id, courseRecordId, body.reason, body.expectedVersion, ctx.now());
    return c.json({ ok: true, ...res });
  });
}
