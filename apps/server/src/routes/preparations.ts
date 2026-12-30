// 网页首次建档。预核、开表、保存和启用使用同一份服务端规则；准备记录永远不作正式档案读。
import type { Hono } from "hono";
import { z } from "zod";
import {
  addDays,
  ageAt,
  dateInZone,
  assessmentForm,
  assessRules,
  auditProfileBundle,
  pauseForScreening,
  choiceGroups,
  conclusionLines,
  buildAssessContext,
  goalGate,
  entryGate,
  evaluateAssessment,
  intakeForm,
  presentAssessmentForm,
  profileFromIntake,
  sameJson,
  screeningValidityDays,
  entryDayNotice,
  PREPARATION_NOTICE,
  PREPARATION_NOTICE_VERSION,
  ASSESS_FORMAT,
  type EntryMatter,
  type IntakeAnswers,
  type ProfileBundle,
} from "@yangxia/course-core";
import type { ServerContext } from "../context.ts";
import type { EntryReviewResponse } from "../api/contracts.ts";
import { requireLiveSession } from "../auth/middleware.ts";
import { assertProfileAccess, isTeenMemberAccount, type AuthActor } from "../auth/permissions.ts";
import { AppError } from "../db/lock.ts";
import { withRevocationReceipt } from "../domain/ownership-ledger.ts";
import { writeAuditLog } from "../db/audit.ts";
import { newId, sha256Hex } from "../crypto/tokens.ts";
import { inspectRepair, repairReceipt, type RepairDecision } from "../domain/entry-repair.ts";
import { loadProfileState } from "../db/bundle.ts";
import { assertConsent, consentRecords } from "../domain/consent-ops.ts";
import { assertLinkableMember, assertSubjectAvailable } from "../domain/membership.ts";
import {
  auditProfileForMutation,
  retainConditionHistory,
  createProfileOp,
  checkEquipmentChoices,
  invalidateAffectedCoursesInTx,
} from "../domain/profile-ops.ts";
import {
  issueProof,
  readProof,
  checkedReceipt,
  currentNotice,
  intakeClock,
  localDay,
  issueReceipt,
  type Attestation,
  type Subject,
} from "../domain/entry-receipts.ts";
import {
  annualNotice,
  jointVersion,
  loadPreparation,
  readEntryCandidate,
  assertPreparationCodeAvailable,
  listPreparations,
  savePreparation,
  deletePreparation,
  preparationReceipt,
  assertRepairable,
  storeRepairProgressInTx,
  changePreparationZone,
  claimLateRecheck,
  purgeExpiredPreparations,
  type PreparationRow,
} from "../domain/prepare-store.ts";
import { CreateFromIntakeSchema, ConsentInputSchema } from "./intake-schema.ts";
export { preparationNotice } from "../domain/entry-receipts.ts";

type Obj = Record<string, any>;
type Dates = Partial<Record<EntryMatter, string>>;
const answers = z.object({ checkup: z.boolean().optional(), bpOk: z.boolean().optional() }).strict();
const gateSchema = z.object({
  prereqs: answers.optional(),
  checkupReady: z.boolean().optional(),
  neverChecked: z.boolean().optional(),
  bpMeasured: z.boolean().optional(),
  dayChecked: z.boolean().optional(),
  noticeAccepted: z.boolean().optional(),
  opinions: z.partialRecord(z.enum(["screening", "bone", "neverChecked", "bp"]), z.iso.date()).optional(),
  activationBase: z.union([z.literal(0), z.literal(1), z.literal(2)]).optional(),
});
const schema = CreateFromIntakeSchema.extend({
  action: z.enum(["check", "open", "save", "review", "start"]),
  gate: gateSchema,
  id: z.uuid().optional(),
  version: z.number().int().positive().optional(),
  repairId: z.uuid().optional(),
  repairVersion: z.number().int().positive().optional(),
  keepGoal: z.boolean().optional(),
  repairConfirmed: z.boolean().optional(),
  annual: z.boolean().optional(),
  neverStarted: z.boolean().optional(),
  annualReviewed: z.boolean().optional(),
  annualConfirmed: z.boolean().optional(),
  reviewTicket: z.string().max(200).optional(),
  asOf: z.iso.date(),
  unchanged: z.boolean().optional(),
  receipts: z.object({ health: z.string().optional(), risk: z.string().optional() }).optional(),
  ticket: z.string().max(200).optional(),
});
type Request = z.infer<typeof schema>;
const receiptSchema = z.object({
  code: z.string().trim().min(1).max(20),
  age: z.enum(["a18", "a40"]),
  timezone: z.string(),
  isManaged: z.boolean().default(false),
  memberUserId: z.uuid().nullable().optional(),
  consent: ConsentInputSchema,
  health: z.string().optional(),
  product: z.string().optional(),
});
const versionSchema = z.object({ version: z.number().int().positive(), partial: z.boolean().optional() });

function stop(message: string, code = "ENTRY_BLOCKED"): never {
  throw new AppError(422, code, message);
}

function requireWeb(ctx: ServerContext, actor: AuthActor) {
  if (actor.sessionKind !== "web" || isTeenMemberAccount(ctx.getDb(), actor))
    throw new AppError(403, "FORBIDDEN", "请由有权建档的成年人在网页办理");
}

function sources(ctx: ServerContext) {
  const t = ctx.templates.current();
  if (!t.plans || !t.rules) return stop("缺少配套训练单和规则，请检查模板");
  return { ...t, plans: t.plans, rules: t.rules };
}

export function checkPreviewHealth(ctx: ServerContext, actor: AuthActor, a: IntakeAnswers, raw: Obj) {
  const zone = raw.timezone === undefined ? "Asia/Shanghai" : z.string().parse(raw.timezone);
  const clock = intakeClock(ctx, zone);
  const age = ctx.templates.current().manifest.intake.stages.find((s) => s.stage === a.stage)?.age;
  if (
    age &&
    ["a18", "a40"].includes(age) &&
    (raw.birth || Object.keys(a.screening ?? {}).length || Object.keys(a.conditions ?? {}).length)
  ) {
    requireWeb(ctx, actor);
    if (raw.repairId) {
      const meta = assertProfileAccess(ctx.getDb(), actor, z.uuid().parse(raw.repairId), "manage");
      if (meta.age !== age) stop("请按原档案核对年龄");
      assertConsent(ctx.getDb(), ctx.templates.current(), meta, "收筛查");
    } else {
      const subject = {
        age,
        code: z.string().trim().min(1).max(20).parse(raw.code),
        isManaged: raw.isManaged === true,
        memberUserId: raw.memberUserId ?? null,
      };
      checkedReceipt(ctx, actor, raw.healthReceipt, "健康信息", age, subject, undefined, undefined, true);
    }
    if (
      raw.birth &&
      (typeof raw.birth !== "string" ||
        !/^\d{4}-(0[1-9]|1[0-2])$/.test(raw.birth) ||
        ageAt({ birth: raw.birth }, clock.today, assessRules(sources(ctx).rules)!.assess).age !== age)
    )
      stop("出生年月与所选阶段不符，请返回核对出生年月或年龄段。");
  }
  return clock;
}

function subjectFor(row: PreparationRow): Subject {
  return { code: row.code, age: row.age, isManaged: row.isManaged, memberUserId: row.memberUserId };
}

function preview(row: PreparationRow) {
  const p = row.payload;
  if (p.deleteOnly) return { id: row.id, version: row.version, code: row.code, expiresOn: row.expiresOn, deleteOnly: true };
  return {
    id: row.id,
    version: row.version,
    ...subjectFor(row),
    timezone: row.timezone,
    screeningDate: p.screeningDate,
    expiresOn: row.expiresOn,
    product: p.product,
    hasEntry: !!p.initialAssessment,
    reviewRequired: !!p.reviewRequired,
    agedOut: !!p.agedOut,
  };
}

function readyForm(ctx: ServerContext, profile: Obj, now: Date) {
  const bundle = emptyBundle(profile);
  const form = assessmentForm(bundle, sources(ctx), "入门", { now, onboarding: true, entryTestMethods: true });
  if ("error" in form) return stop(form.error);
  const { lines: _lines, ...result } = presentAssessmentForm(form);
  return result;
}

function emptyBundle(profile: Obj): ProfileBundle {
  return { profile, timeZone: profile.timezone, sessions: [], reviewData: {}, courses: [], assessments: [], docs: [] };
}

function restore(ctx: ServerContext, actor: AuthActor, row: PreparationRow) {
  const p = row.payload;
  const today = localDay(ctx, row.timezone);
  if (p.agedOut) return { ...preview(row), today };
  const t = sources(ctx);
  const { age, stage } = ageAt(p.input, today, assessRules(t.rules)!.assess);
  if (!age || !["a18", "a40"].includes(age)) stop("请核对出生年月和当前适用的计划");
  const health = p.health as Attestation,
    risk = p.risk as Attestation | undefined;
  const current = currentNotice(ctx, row.age, "健康信息").version;
  const staleHealth =
    age !== row.age ||
    current.split("-")[0] !== health.consent.seenVersion.split("-")[0] ||
    p.noticeVersion !== PREPARATION_NOTICE_VERSION;
  const staleRisk =
    staleHealth ||
    !risk ||
    t.templateHash !== p.templateHash ||
    currentNotice(ctx, row.age, "风险告知", p.product).version !== risk.consent.seenVersion;
  const subject = subjectFor(row);
  const status = {
    ...preview(row),
    today,
    staleHealth,
    staleRisk,
    reviewRequired: p.reviewRequired || staleHealth || t.templateHash !== p.templateHash,
  };
  if (staleHealth) {
    const { venue, product, direct } = p.input.answers;
    return {
      ...status,
      ...(age !== row.age ? { newAge: age } : {}),
      input: {
        code: row.code,
        timezone: row.timezone,
        birth: p.input.birth,
        startDate: today,
        answers: { stage, venue, ...(age === row.age ? { product, direct } : {}) },
      },
      gate: {},
      consents: [],
      receipts: {},
    };
  }
  const receipts = {
    health: issueReceipt(ctx, actor, subject, health.consent, undefined, health.confirmedAt),
    risk: !staleRisk && risk ? issueReceipt(ctx, actor, subject, risk.consent, p.product, risk.confirmedAt) : undefined,
  };
  const input = { ...p.input, startDate: today };
  if (status.reviewRequired) {
    input.answers = {
      stage: input.answers.stage,
      venue: input.answers.venue,
      product: input.answers.product,
      direct: input.answers.direct,
    };
  }
  const stored = !status.reviewRequired && !staleRisk && !p.editing && p.initialAssessment;

  return {
    ...status,
    input,
    receipts,
    consents: [health.consent, ...(!staleRisk && risk ? [risk.consent] : [])],
    gate: status.reviewRequired ? {} : { ...p.gate, ...(stored ? { activationBase: p.activationBase } : {}) },
    frequencyDate: stored ? p.frequencyDate : undefined,
    memberVerified: !!row.memberUserId,
    pendingPrereqs: !!p.editing && !status.reviewRequired,
    pendingOpinions:
      !status.reviewRequired && !p.editing
        ? (Object.keys(p.facts ?? {}) as EntryMatter[]).filter((id) => !p.gate?.opinions?.[id])
        : undefined,
    ...(stored ? { initialAssessment: stored, weightDate: p.weightDate, keepGoal: p.keepGoal } : {}),
  };
}

function oldInput(profile: Obj) {
  const { code, stage, product, venue, conditions, birth, timezone, body, wake, choices } = profile;
  const screening = Object.fromEntries(profile.screening.answers.map((a: Obj) => [a.item, a.answer]));
  return {
    code,
    birth,
    body: body === "记" ? "记" : "不记",
    wake,
    choices,
    timezone,
    answers: { stage, product, venue, conditions, screening },
  };
}

const changeScope = (id: string, grant: string | undefined, version: number) => ({ id, grant, version });

/** 只用于报告变化、暂停资格，沿用补办页的本人会话、档案与授权版本绑定。 */
export function recheckTicket(ctx: ServerContext, actor: AuthActor, id: string, grant: string | undefined, version: number) {
  return actor.sessionKind === "web" ? issueProof(ctx, actor, "repair-change", changeScope(id, grant, version)) : undefined;
}

function repairInfo(ctx: ServerContext, actor: AuthActor, id: string) {
  const db = ctx.getDb(),
    now = ctx.now(),
    meta = assertProfileAccess(db, actor, id, "manage");
  requireLiveSession(db, actor, now);
  const p = JSON.parse(meta.profile_json),
    t = sources(ctx),
    today = localDay(ctx, meta.timezone, now);
  assertConsent(db, t, meta, "出课");
  const state = inspectRepair(db, meta, t, now, actor.userId);
  const base: RepairDecision & {
    version: number;
    today: string;
    original?: Obj;
    input?: ReturnType<typeof oldInput>;
    isManaged?: boolean;
    memberUserId?: string | null;
    screeningDate?: string;
  } = { ...state, version: meta.version, today };
  if (state.complete) return { ...base, receipt: repairReceipt(db, id) };
  if (!state.eligible && !state.needsScreening) return base;
  const recheckTicket = issueProof(ctx, actor, "repair-change", changeScope(id, meta.grant_id, meta.version));
  if (!state.eligible) return { ...base, recheckTicket };
  return {
    ...base,
    recheckTicket,
    needDeviceCheck: state.annual,
    screeningDate: p.screening.date,
    input: { ...oldInput(p), startDate: p.startDate, timezone: meta.timezone },
    isManaged: !!meta.is_managed,
    memberUserId: meta.member_user_id,
    preparationNotice: state.annual ? annualNotice : PREPARATION_NOTICE,
    previousDoctorDate: p.screening.doctorDate,
    gate: state.progress?.gate ?? {},
    original: p,
  };
}
function publicRepair(ctx: ServerContext, actor: AuthActor, id: string) {
  const info = repairInfo(ctx, actor, id);
  const { progress: _progress, original: _original, ...result } = info;
  return result;
}

function repairInTx(ctx: ServerContext, actor: AuthActor, r: Request) {
  const db = ctx.getDb(),
    now = ctx.now();
  requireWeb(ctx, actor);
  requireLiveSession(db, actor, now);
  const meta = assertProfileAccess(db, actor, r.repairId!, "manage");
  if (meta.version !== r.repairVersion || dateInZone(now, meta.timezone) !== r.asOf)
    throw new AppError(409, "VERSION_CONFLICT", "档案或当地日期已更新，请重新核对首次开始日");
  assertRepairable(db, meta, r.annual ? "annual" : "ordinary");
  assertConsent(db, ctx.templates.current(), meta, "出课");
  return meta;
}

// 同一请求的回执可在次日重读。先验证当前权限，不会因更换登录把另一人带入旧的确认。
function jointDigest(actor: AuthActor, grant: string | undefined, r: Request) {
  return sha256Hex(JSON.stringify([actor.userId, grant, r]));
}

function reviewDigest(actor: AuthActor, grant: string | undefined, id: string, ticket: string) {
  return sha256Hex(JSON.stringify([actor.userId, grant, id, ticket]));
}

function submitRepair(ctx: ServerContext, actor: AuthActor, r: Request) {
  const db = ctx.getDb(),
    id = r.repairId!;
  requireWeb(ctx, actor);
  requireLiveSession(db, actor, ctx.now());
  const meta = assertProfileAccess(db, actor, id, "manage");
  if (r.annual && r.reviewTicket) {
    const receipt = db.prepare("SELECT request_digest FROM entry_start_changes WHERE profile_id=?").get(id);
    if (receipt?.request_digest === jointDigest(actor, meta.grant_id, r)) {
      assertConsent(db, ctx.templates.current(), meta, "出课");
      const status = inspectRepair(db, meta, sources(ctx), ctx.now(), actor.userId);
      if (!status.complete || !repairReceipt(db, id)?.annual)
        throw new AppError(409, "VERSION_CONFLICT", "原补办记录不完整，请保留档案并核对两份记录。");
      return { id, version: meta.version, receipt: repairReceipt(db, id) };
    }
  }
  // 把候选重算和两条写入放在同一把写锁内，另一台设备不能在核对后抢先绑定或补传。
  return withRevocationReceipt(db, ctx.config.dataDir, () => candidate(ctx, actor, r));
}

function finishRepair(ctx: ServerContext, actor: AuthActor, req: Request, profile: Obj, assessment: Obj, now: Date, annual?: Obj) {
  const db = ctx.getDb(),
    id = req.repairId!;
  const meta = repairInTx(ctx, actor, req);
  const previous = JSON.parse(meta.profile_json);
  if (!req.repairConfirmed && previous.startDate !== profile.startDate) stop("请先核对新旧日期和本次影响");
  const at = now.toISOString(),
    entryId = newId(),
    annualId = annual ? newId() : null;
  const insert = db.prepare(
    "INSERT INTO assessments(id,profile_id,kind,assess_date,logical_path,assessment_json,created_at) VALUES (?,?,?,?,?,?,?)",
  );
  for (const [key, data] of [
    [entryId, assessment],
    [annualId, annual],
  ] as const) {
    if (key && data)
      insert.run(key, id, data.kind, data.date, "评估/" + data.date + "-" + data.kind + ".json", JSON.stringify(data), at);
  }
  const notice = annual ? jointVersion : PREPARATION_NOTICE_VERSION;
  db.prepare(
    `INSERT INTO entry_start_changes(profile_id,original_start,new_start,notice_version,confirmed_at,entry_id,annual_id,request_digest,review_digest)
    VALUES (?,?,?,?,?,?,?,?,?)`,
  ).run(
    id,
    previous.startDate,
    profile.startDate,
    notice,
    at,
    entryId,
    annualId,
    annual ? jointDigest(actor, meta.grant_id, req) : null,
    annual ? reviewDigest(actor, meta.grant_id, id, req.reviewTicket!) : null,
  );
  db.prepare(
    "UPDATE profiles SET profile_json=?,version=version+1,entry_bp_pending=0,entry_checkup_pending=0,updated_at=? WHERE id=?",
  ).run(JSON.stringify(profile), at, id);
  db.prepare("DELETE FROM entry_repair_progress WHERE profile_id=?").run(id);
  writeAuditLog(db, {
    actorUserId: actor.userId,
    actorSessionId: actor.sessionId,
    profileId: id,
    action: "profile.entry_start",
    fields: [
      "startDate",
      "segments",
      "trainingSince",
      "assessment",
      notice,
      ...(annual ? ["annual", meta.is_managed ? "in_person" : "self"] : []),
    ],
    ruleOrReason: annual ? "initial_and_annual" : "initial_start",
    now,
  });
  return { id, version: meta.version + 1, previousStart: previous.startDate, receipt: repairReceipt(db, id) };
}

function getAttestation(
  ctx: ServerContext,
  actor: AuthActor,
  r: Request,
  subject: Subject,
  product: string,
  kind: "健康信息" | "风险告知",
  prior?: Attestation,
): Attestation {
  const consent = r.consents?.find((c) => c.kind === kind);
  const proof = kind === "健康信息" ? r.receipts?.health : r.receipts?.risk;
  if (!consent || !proof || consent.by !== "本人" || !!consent.inPerson !== subject.isManaged || consent.scope === "菜单")
    return stop("请先由本人阅读并确认" + kind, "CONSENT_REQUIRED");
  const current = currentNotice(ctx, subject.age, kind, product);
  let existing: Attestation | undefined;
  if (consent.seenVersion !== current.version) {
    if (
      kind === "风险告知" ||
      !prior ||
      prior.consent.seenVersion !== consent.seenVersion ||
      !consent.seenVersion.endsWith("/" + PREPARATION_NOTICE_VERSION) ||
      consent.seenVersion.split("-")[0] !== current.version.split("-")[0]
    )
      return stop("请本人重新核对最新的" + kind, "CONSENT_CHANGED");
    existing = prior;
  }
  const confirmedAt = checkedReceipt(ctx, actor, proof, kind, subject.age, subject, product, existing);
  const confirmedOn =
    prior?.confirmedAt === confirmedAt && prior.consent.seenVersion === consent.seenVersion
      ? prior.confirmedOn
      : dateInZone(new Date(confirmedAt), r.input.timezone);
  return { consent, confirmedAt, confirmedOn };
}

function validateIdentity(ctx: ServerContext, actor: AuthActor, s: Subject, id?: string) {
  const db = ctx.getDb();
  if (!s.isManaged) {
    if (s.memberUserId) stop("独立档案不能绑定其他账号");
    assertSubjectAvailable(db, actor.userId, id);
  } else {
    if (actor.role !== "admin") throw new AppError(403, "FORBIDDEN", "请由有权管理档案的人办理");
    if (s.memberUserId) assertLinkableMember(db, actor, actor.userId, s.age, s.memberUserId, id);
  }
}

// 仅接收本次表单允许的字段。不把任意记录（含备注、结论和凭据）写入准备存储。
const adultRecord = z
  .object({
    schema: z.literal(ASSESS_FORMAT).optional(),
    kind: z.literal("入门"),
    date: z.iso.date(),
    prereqs: answers.optional(),
    base: z.union([z.literal(0), z.literal(1), z.literal(2)]),
    tests: z
      .array(
        z
          .object({
            id: z.enum(["pushup-test", "wallsit-test"]),
            value: z.number().nonnegative(),
            level: z.number().int().positive().optional(),
            depth: z.string().max(30).optional(),
          })
          .strict(),
      )
      .max(2)
      .optional(),
    body: z.object({ height: z.number(), weight: z.number(), waist: z.number() }).strict().optional(),
    goal: z.enum(["保持", "增肌", "减脂"]).optional(),
    eatingCheck: z.enum(["问过", "只能保持"]).optional(),
    goalConsent: z.object({ date: z.iso.date() }).strict().optional(),
  })
  .strict();

function safeGate(g: Request["gate"]) {
  const { dayChecked: _day, activationBase: _base, noticeAccepted: _accepted, ...saved } = g;
  return saved;
}

function deriveFacts(profile: Obj, g: Request["gate"], date: string, prior: Obj | undefined, original?: Obj) {
  const facts: Dates = {};
  const past = prior?.facts ?? {};
  const day = profile.screening.date;
  if (profile.screening.answers.some((item: Obj) => item.answer === "是")) facts.screening = day;
  if (profile.age === "a40") {
    if (profile.conditions?.骨质疏松 === true) {
      facts.bone = past.bone ?? (original?.conditions?.骨质疏松 === true ? (original.boneKnownSince ?? day) : date);
      if (facts.bone! < day) facts.bone = day;
    }
    if (g.neverChecked || past.neverChecked) facts.neverChecked = past.neverChecked ?? date;
    if (g.prereqs?.bpOk === false && g.bpMeasured === true) facts.bp = past.bp ?? date;
  }
  return facts;
}

function candidate(ctx: ServerContext, actor: AuthActor, r: Request) {
  const t = sources(ctx),
    db = ctx.getDb(),
    dir = ctx.config.dataDir,
    now = ctx.now();
  requireWeb(ctx, actor);
  requireLiveSession(db, actor, now);
  const today = localDay(ctx, r.input.timezone, now);
  if (r.asOf !== today || r.input.startDate !== today)
    return stop("日期已变化，请在当前档案时区重新核对今天的安排。", "DAY_CHANGED");
  if (r.repairId && r.id) stop("请分别办理旧档和新建档案");
  if (r.id && r.version && r.action === "start" && preparationReceipt(db, actor, r.id, r.version) === "activated") {
    const existing = assertProfileAccess(db, actor, r.id, "manage");
    assertConsent(db, t, existing, "出课");
    return { id: r.id, version: existing.version };
  }
  const row = r.id ? readEntryCandidate(db, actor, r.id, now) : undefined;
  if (row && row.version !== r.version) throw new AppError(409, "VERSION_CONFLICT", "记录已更新，请重新打开准备页");
  const prior = row?.payload;
  const identity = r.repairId ? repairInfo(ctx, actor, r.repairId) : undefined;
  if (identity && !identity.eligible) stop(identity.reason ?? "请先在原档案核对入门条件。", "ENTRY_REPAIR_BLOCKED");
  if (identity && identity.version !== r.repairVersion)
    throw new AppError(409, "VERSION_CONFLICT", "档案或补办进度已更新，请重新打开原档案。");
  if (identity && (!identity.input || !r.gate.noticeAccepted)) stop("请在原档案核对身份、补充说明和最新日期。");
  if (!!identity?.annual !== !!r.annual) stop("补办要求已变化，请从原档案重新打开，核对入门和年度复评。", "ENTRY_REPAIR_BLOCKED");
  if (identity?.annual && (!r.neverStarted || !r.annualReviewed || !identity.annualFrom || identity.annualCondition))
    stop("请先由本人核实从未开始、无待传记录，完成年度筛查和适用的条件核对。");
  const original = identity?.original;
  if (
    original &&
    r.action === "save" &&
    ((original.age !== "a40" && !(r.annual && original.age === "a18" && r.gate.opinions?.screening)) ||
      r.initialAssessment ||
      r.weightDate)
  )
    stop("仅能保存本档适用的前提和已核实意见的日期，不能暂存实测或评估。");
  const { input, gate: g } = r;
  const f = intakeForm(t, input.answers);
  const age = f.age;
  if (!age || !["a18", "a40"].includes(age) || !f.screeningOutcome || !f.screening || f.blocked)
    return stop(f.blocked ?? "请按当前年龄段逐项核对全部筛查题。");
  if (!input.birth || !/^\d{4}-(0[1-9]|1[0-2])$/.test(input.birth) || ageAt(input, today, assessRules(t.rules)!.assess).age !== age)
    return stop("出生年月与阶段不符，请重新选择当前阶段并完成核对。");
  const s: Subject = {
    code: input.code,
    age,
    isManaged: r.isManaged ?? identity?.isManaged ?? false,
    memberUserId: r.memberUserId === undefined ? (identity?.memberUserId ?? null) : r.memberUserId,
  };
  if (!original) validateIdentity(ctx, actor, s, row?.id);
  if (
    row &&
    (s.code !== row.code ||
      row.isManaged !== s.isManaged ||
      (row.memberUserId ?? null) !== s.memberUserId ||
      row.timezone !== input.timezone ||
      input.birth !== prior?.input.birth)
  )
    stop("请按已保存的对象、出生年月和时区继续准备。");
  if (input.answers.direct && !f.direct) stop("这份计划不能直接进入稳定期，请本人重新选择");
  const product = (input.answers.direct ? f.direct?.product : input.answers.product)!;
  const rescreen =
    !!row &&
    (prior!.reviewRequired ||
      prior!.templateHash !== t.templateHash ||
      prior!.noticeVersion !== PREPARATION_NOTICE_VERSION ||
      row.age !== age ||
      prior!.health.consent.seenVersion.split("-")[0] !== currentNotice(ctx, age, "健康信息").version.split("-")[0]);
  if (row && (rescreen ? r.unchanged !== false : !r.unchanged)) stop("请先确认上次核对后是否有变化");
  const screeningDate = identity?.screeningDate ?? (rescreen ? today : (prior?.screeningDate ?? today));
  const old = original ? oldInput(original) : prior?.input;
  if (
    old &&
    !rescreen &&
    (old.code !== s.code ||
      old.birth !== input.birth ||
      old.answers.product !== input.answers.product ||
      !!old.answers.direct !== !!input.answers.direct ||
      !sameJson(old.answers.screening, input.answers.screening))
  )
    stop("筛查或成品已变化，请先重新核对，不要沿用原意见。");
  if (
    original &&
    (original.age !== age ||
      original.stage !== input.answers.stage ||
      identity?.isManaged !== s.isManaged ||
      identity.memberUserId !== s.memberUserId ||
      input.timezone !== identity?.input?.timezone ||
      old.body !== input.body ||
      !sameJson(original.conditions ?? {}, input.answers.conditions ?? {}) ||
      !sameJson(original.choices ?? [], input.choices ?? []))
  )
    stop("请先在原档案核对条件，再办理首次开始。");
  const days = screeningValidityDays(t, product);
  if (!days) return stop("没有配套的筛查有效期规则，请先核对模板。");
  const expiresOn = identity?.expiresOn ?? addDays(screeningDate, days);
  if (expiresOn < today || screeningDate > today) stop("请先按真实日期重新完成筛查");
  const health = original ? null : getAttestation(ctx, actor, r, s, product, "健康信息", prior?.health);
  const risk =
    original || (!r.receipts?.risk && s.isManaged) ? null : getAttestation(ctx, actor, r, s, product, "风险告知", prior?.risk);
  if (risk && health && risk.confirmedAt < health.confirmedAt) stop("请先确认健康信息，再确认安全须知。");
  // 不准额外题干、任意条件、客户端同意标记或自由文本混入待办。
  if (Object.keys(input.answers.screening ?? {}).length !== f.screening.items.length) stop("题目已经更新，请核对当前筛查");
  const supplied = input.choices ?? [],
    options = f.choiceGroups.flatMap((c) => c.options.map((o) => o.value));
  if (supplied.some((v) => !options.includes(v))) stop("请核对所选器材");
  if (input.wake && !/^([01]\d|2[0-3]):[0-5]\d$/.test(input.wake)) stop("请核对起床时间");
  if (
    age === "a18" &&
    (g.prereqs?.bpOk !== undefined ||
      g.prereqs?.checkup !== undefined ||
      g.bpMeasured !== undefined ||
      g.neverChecked !== undefined ||
      g.checkupReady !== undefined)
  )
    stop("不适用于当前年龄段的入门项目");
  const clean = {
    ...input,
    school: undefined,
    household: undefined,
    doctorDate: undefined,
    doctorCleared: undefined,
    walkBase: undefined,
    answers: {
      ...input.answers,
      venue: f.products.find((x) => x.name === input.answers.product)!.venue,
      conditions: Object.fromEntries(
        Object.entries(input.answers.conditions ?? {}).filter(([key]) => f.conditions.some((c) => c.name === key)),
      ),
    },
  };
  const stored = prior && !rescreen && !prior.editing ? prior.initialAssessment : undefined;
  if (
    row &&
    !rescreen &&
    prior?.initialAssessment &&
    prior.risk &&
    currentNotice(ctx, age, "风险告知", product).version !== prior.risk.consent.seenVersion
  )
    stop("安全须知已经更新，请先选择有变化并重新核对。");
  if (stored && prior?.activationBase !== undefined && g.activationBase === undefined) stop("请核对上次保存的训练频率，再继续。");
  const gate = safeGate(g);
  if (identity?.progress?.facts.bp && !(gate.prereqs?.bpOk === false && gate.bpMeasured))
    stop("原先已量血压，仍需核对本次医生意见。请保留原题的否和已量的事实，再核对覆盖范围和实际日期。");
  if (old && prior && !rescreen && !prior.editing) {
    if (
      !sameJson(old.answers.conditions?.骨质疏松, clean.answers.conditions?.骨质疏松) ||
      (stored &&
        (!sameJson(old.answers.conditions, clean.answers.conditions) ||
          old.body !== input.body ||
          !sameJson(old.choices, clean.choices) ||
          !sameJson(prior.gate, gate))) ||
      (prior.gate?.prereqs?.bpOk === false && prior.gate?.bpMeasured && !(g.prereqs?.bpOk === false && g.bpMeasured))
    )
      stop("请先点重新核对，再更改已保存的安全条件。");
  }
  const record = r.initialAssessment ? adultRecord.parse(r.initialAssessment) : stored;
  if (stored && !sameJson(stored, record)) stop("评估已保存，请核对变化后重新评估。");
  const draft = profileFromIntake(t, { ...clean, screeningDate, entryBase: record?.base, activationBase: g.activationBase });
  if ("error" in draft) return stop(draft.error);
  const profile: Obj = draft.profile;
  if (original) {
    Object.assign(profile, {
      ...original,
      body: original.body,
      screening: { ...original.screening },
      startDate: today,
      segments: profile.segments,
      trainingSince: today,
    });
  }
  const facts = deriveFacts(profile, g, today, rescreen ? undefined : (identity?.progress ?? prior), original);
  if (rescreen && prior?.facts?.neverChecked && age === "a40") facts.neverChecked = today;
  const result = entryGate(profile, t, {
    ...g,
    facts,
    today,
    assessmentDate: record?.date,
    dayChecked: !!stored || g.dayChecked,
  });
  if (prior?.facts?.bone && clean.answers.conditions?.骨质疏松 === undefined && age === "a40") {
    result.blockers.unshift("原先已确认骨量事项，请在开工前提上方重新核对，不能以没确认解除原限制。");
    result.ready = result.canTest = false;
  }
  if (!original && !risk) {
    result.blockers.unshift("请本人在场阅读并确认安全须知后继续");
    result.ready = result.canTest = false;
  }
  const dayNotice = result.needsTest ? entryDayNotice(t, product) : "";
  if (result.needsTest && !dayNotice) {
    result.blockers.push("未取得本成品安全须知，请先核对模板");
    result.ready = result.canTest = false;
  }
  const { evidence, ...status } = result;
  const bound = {
    today,
    version: r.version,
    id: r.id,
    repairId: r.repairId,
    repairVersion: r.repairVersion,
    ...(r.annual && r.repairId
      ? {
          annualFrom: identity!.annualFrom,
          originalStart: original?.startDate,
          notice: jointVersion,
          consent: consentRecords(db, r.repairId),
          grant: assertProfileAccess(db, actor, r.repairId, "manage").grant_id,
        }
      : {}),
    templateHash: t.templateHash,
    screeningDate,
    facts,
    subject: s,
    product,
    birth: input.birth,
    zone: input.timezone,
    answers: clean.answers,
    gate,
    keepGoal: r.keepGoal,
    activationBase: g.activationBase,
    health: health?.confirmedAt,
    risk: risk?.confirmedAt,
  };
  const openBound = { ...bound, body: input.body, choices: input.choices, focus: input.focus, dayChecked: !!g.dayChecked };
  // 已存评估保留原始目标和测量。周期开始日变化后，在启用前给本人可操作的选择。
  let goalChange: string[] | undefined;
  if (stored && (stored.goal === "增肌" || stored.goal === "减脂")) {
    const b = emptyBundle({
      ...profile,
      bodyLog: [{ date: stored.date, body: "记" }],
      ...(prior?.weightDate ? { weightClear: [{ date: prior.weightDate }] } : {}),
    });
    b.assessments = [{ name: "评估/" + stored.date + "-入门.json", raw: { ...stored, entryEvidence: evidence } }];
    const goals = goalGate(buildAssessContext(b, t, { now }), 0);
    if (!goals.allowed.includes(stored.goal)) goalChange = goals.why;
    if (prior?.keepGoal && r.keepGoal !== true) stop("请保留上次选择的保持目标。");
  } else if (r.keepGoal) stop("这份评估无需调整稳定期目标。");
  const response = { today, gate: status, screeningDate, expiresOn, dayNotice, goalChange };
  if (r.action === "check") return { ...response, ticket: issueProof(ctx, actor, "check", bound) };
  if (goalChange && !r.keepGoal) stop("原目标当前不可选。" + goalChange.join("。") + "。请核对后本人选择保持或退出。");
  const opening = r.action === "open";
  if (opening && stored) stop("已有完整入门评估，请先核对变化，不能在原评估上重复测试。");
  const full = r.action !== "save" || !!record;
  if (full) {
    if (!result.ready || !evidence) stop(result.blockers.join("。") || "请先核对入门前提");
    if (!input.body) stop("请先选择是否记录身体数据");
    checkEquipmentChoices(choiceGroups(t.plans, t.manifest, product), input.choices ?? []);
  }
  const validCheck = readProof(ctx, actor, r.ticket, "check", bound);
  const validOpen = readProof(ctx, actor, r.ticket, "open", openBound);
  if (!(validOpen || (validCheck && (opening || !record || stored))))
    stop("本次条件或日期已经变化，请返回核对后再继续。", "ENTRY_STALE");
  if (opening) return { ...response, ticket: issueProof(ctx, actor, "open", openBound), form: readyForm(ctx, profile, now) };
  if (record && !stored && record.date !== today) stop("只能登记在本次核对后实际完成的入门评估，不能改填日期。");
  if (r.action !== "save" && !record) stop("请先完成入门评估");
  const weightDate = r.weightDate ?? (stored ? prior?.weightDate : undefined);
  if (stored && weightDate !== prior?.weightDate) stop("不能用新的减重意见改写已存的评估");
  if (record) {
    if (!stored && g.activationBase !== undefined && g.activationBase !== record.base) stop("请核对本次入门训练频率");
    if (record.prereqs && !sameJson(record.prereqs, g.prereqs)) stop("开工前提已变化，请返回重新核对。");
    const approved = result.matters
      .map((m) => m.date!)
      .sort()
      .at(-1);
    profile.screening.doctorCleared = !!approved;
    if (approved) profile.screening.doctorDate = approved;
    if (original?.screening.doctorDate && approved && approved < original.screening.doctorDate)
      stop("请核对原档案较晚的历史意见日期，不得以较早的日期覆盖。");
    if (input.body === "记" && !original) profile.bodyLog = [{ date: record.date, body: "记" }];
    if (record.goal === "减脂" || record.goal === "增肌") {
      if (!input.answers.direct || input.body !== "记") stop("请核对本人选择的计划与目标");
      profile.segments[0].goal = r.keepGoal ? "保持" : record.goal;
    }
    if (weightDate) {
      if (record.goal !== "减脂" || weightDate > today) stop("请核对本次减重同意日期");
      profile.weightClear = [{ date: weightDate }];
    }
  }
  const raw = record ? { ...record, schema: ASSESS_FORMAT, prereqs: g.prereqs, entryEvidence: evidence } : undefined;
  const annual: Obj | undefined =
    identity?.annual && raw ? { schema: ASSESS_FORMAT, kind: "触发", date: today, reasons: ["满一年"] } : undefined;
  if (raw) {
    const b = r.repairId ? loadProfileState(db, r.repairId, { profile }).bundle : emptyBundle(profile);
    if (annual) {
      const trigger = { name: "评估/" + today + "-触发.json", raw: annual };
      const ev = evaluateAssessment(b, t, "触发", trigger, { now });
      if (ev.error || ev.issues.some((i) => i.level === "error"))
        throw new AppError(422, "ENTRY_INVALID", ev.error ?? "请核对年度复评。", { issues: ev.issues });
      annual.conclusion = ev.conclusion ?? {};
      b.assessments.push(trigger);
    }
    const file = { name: "评估/" + raw.date + "-入门.json", raw };
    const evaluation = evaluateAssessment(b, t, "入门", file, { now, allowEntryEvidence: true });
    if (evaluation.error)
      throw new AppError(422, "ENTRY_BLOCKED", evaluation.error, {
        issues: [{ level: "error", path: "入门评估", message: evaluation.error }],
      });
    raw.conclusion = evaluation.conclusion;
    b.assessments.push(file);
    const errors = [...evaluation.issues, ...auditProfileBundle(b, t, { now })].filter((e) => e.level === "error");
    if (errors.length) throw new AppError(422, "ENTRY_INVALID", "请核对入门评估和开始条件", { issues: errors });
  }
  if ((r.action === "review" || r.action === "start") && !original) {
    assertPreparationCodeAvailable(db, s.code, row?.id);
    if (s.memberUserId && !r.memberVerified) throw new AppError(400, "VERIFY_MEMBER", "请在网页核对并确认关联的是本人账号");
  }
  // 仅联办需要一次性预览证明。开表凭据不能代替它；预览不写进度或代答本人确认。
  const joint = annual ? { openBound, profile, entry: raw, annual, opened: r.ticket, input: r.input } : undefined;
  if (joint && r.action === "start") {
    if (!r.annualConfirmed || (identity?.isManaged && !r.repairConfirmed)) stop("请本人核对两份结果，并确认本次首周安排。");
    if (!readProof(ctx, actor, r.reviewTicket, "annual-review", joint))
      stop("本次预览已变化，请重新核对年度复评和入门结果。", "ENTRY_STALE");
  }
  if (r.action === "review") {
    const first = profile.segments[0];
    const conclusionText =
      first.phase === "稳定"
        ? ["本次评估符合直接进入稳定期的条件。"]
        : [first.training ? "起始期第 1 周包含新手培训。" : "起始期第 1 周不含新手培训。"];
    // 空结论在历史页会显示“已记下”，这里还未提交。
    if (raw?.conclusion && Object.keys(raw.conclusion).length) conclusionText.push(...conclusionLines(raw.conclusion));
    return {
      ok: true,
      conclusionText,
      ...(joint ? { reviewTicket: issueProof(ctx, actor, "annual-review", joint) } : {}),
    } satisfies EntryReviewResponse;
  }
  if (r.action === "save") {
    if (
      result.matters.some((m) => m.date && (m.date < m.since || m.date > today)) ||
      Object.keys(gate.opinions ?? {}).some((key) => !result.matters.some((m) => m.id === key))
    )
      stop("请核对本次事项和实际意见日期，不能保存无关或未生效的意见。");
    if (original)
      return withRevocationReceipt(db, dir, () => {
        const meta = repairInTx(ctx, actor, r);
        return storeRepairProgressInTx(
          db,
          actor,
          meta,
          t.templateHash,
          expiresOn,
          { gate, facts, annualCondition: identity?.progress?.annualCondition },
          now,
        );
      });
    if (!health) stop("请先由本人确认健康信息");
    if (prior?.facts?.bone && clean.answers.conditions?.骨质疏松 === undefined && age === "a40")
      stop("请先核对已知骨量情况，不能用没确认覆盖原有情况。");
    const payload = {
      input: { ...clean, startDate: undefined },
      gate,
      screeningDate,
      facts,
      health,
      risk,
      product,
      templateHash: t.templateHash,
      noticeVersion: PREPARATION_NOTICE_VERSION,
      ...(record ? { initialAssessment: record, weightDate, keepGoal: r.keepGoal } : {}),
      ...(record && g.activationBase !== undefined
        ? {
            activationBase: g.activationBase,
            frequencyDate: stored && g.activationBase === prior?.activationBase ? prior?.frequencyDate : today,
          }
        : {}),
    };
    const saved = savePreparation(
      db,
      dir,
      actor,
      {
        id: row?.id,
        expectedVersion: row?.version,
        ...s,
        memberVerified: r.memberVerified,
        timezone: input.timezone,
        expiresOn,
        payload,
      },
      now,
    );
    return preview(saved);
  }
  if (original) return finishRepair(ctx, actor, r, profile, raw!, now, annual);
  if (!risk || !health || !raw) return stop("请先核对本次两项确认和入门评估");
  const res = createProfileOp(
    db,
    t,
    actor,
    {
      profile,
      timezone: input.timezone,
      isManaged: s.isManaged,
      memberUserId: s.memberUserId,
      memberVerified: r.memberVerified,
      initialAssessment: raw,
      consents: [{ ...health.consent, seenVersion: health.consent.seenVersion.split("/")[0] }, risk.consent],
      preparedEntry: {
        times: { 健康信息: health.confirmedAt, 风险告知: risk.confirmedAt },
        dates: { 健康信息: health.confirmedOn, 风险告知: risk.confirmedOn },
        noticeVersion: PREPARATION_NOTICE_VERSION,
      },
      preparation: row ? { id: row.id, expectedVersion: row.version } : undefined,
    },
    dir,
    now,
  );
  return { id: res.id, version: res.version };
}

// 另一窗口刚报告的变化必须立即生效。准备记录的删除意向不等于授权删除正式档案。
// 先暂停并作废活跃课，保留补传和正式撤回路径，重复请求不能再次锁住已补答的档案。
function handleLateChange(ctx: ServerContext, actor: AuthActor, id: string, version: number, removing: boolean) {
  const db = ctx.getDb(),
    now = ctx.now();
  if (preparationReceipt(db, actor, id, 0) !== "activated") return;
  const prompt = withRevocationReceipt(db, ctx.config.dataDir, () => {
    const meta = assertProfileAccess(db, actor, id, removing ? "read_basic" : "manage");
    if (meta.owner_user_id !== actor.userId && (!removing || meta.member_user_id !== actor.userId))
      throw new AppError(403, "FORBIDDEN", "请核对档案归属。");
    if (!meta.withdraw_requested_at && claimLateRecheck(db, actor, id, version, removing)) {
      const profile = JSON.parse(meta.profile_json);
      pauseForScreening(profile);
      db.prepare("UPDATE profiles SET profile_json=?,version=version+1,updated_at=? WHERE id=?").run(
        JSON.stringify(profile),
        now.toISOString(),
        id,
      );
      invalidateAffectedCoursesInTx(db, id, ctx.templates.current(), now);
      writeAuditLog(db, {
        actorUserId: actor.userId,
        actorSessionId: actor.sessionId,
        profileId: id,
        action: "profile.screening_pending",
        fields: ["screening"],
        ruleOrReason: "entry_changed",
        now,
      });
    }
    if (!removing) return "请到“家庭与档案 → 请补齐安全筛查 → 打开筛查”保存本次筛查。核对完成前暂停训练。";
    return meta.member_user_id === actor.userId
      ? "未删除正式档案。请在手机设置撤回，或请管理者在网页“家庭与档案”撤回并删除。"
      : "未删除正式档案。请到“家庭与档案 → 本档案的设置 → 撤回并删除”核对。";
  });
  throw new AppError(409, "PREPARATION_ACTIVATED", "已在另一页开始。" + prompt, { id });
}

const reportSchema = z.object({ expectedVersion: z.number().int().positive(), recheckTicket: z.string().max(200) }).strict();
const annualConditionSchema = z
  .object({
    expectedVersion: z.number().int().positive(),
    asOf: z.iso.date(),
    answer: z.enum(["是", "否", "没确认"]),
    annualReviewed: z.literal(true),
    neverStarted: z.literal(true),
    noticeAccepted: z.literal(true),
  })
  .strict();

// 变化报告只允许将当前授权的原档收紧。不能用旧版本恢复原来的许可或写入半份问卷。
function reportRepairChange(ctx: ServerContext, actor: AuthActor, id: string, r: z.infer<typeof reportSchema>) {
  const db = ctx.getDb();
  return withRevocationReceipt(db, ctx.config.dataDir, () => {
    const now = ctx.now(),
      t = sources(ctx);
    requireWeb(ctx, actor);
    requireLiveSession(db, actor, now);
    const meta = assertProfileAccess(db, actor, id, "manage");
    assertConsent(db, t, meta, "收筛查");
    if (!readProof(ctx, actor, r.recheckTicket, "repair-change", changeScope(id, meta.grant_id, r.expectedVersion)))
      throw new AppError(409, "VERSION_CONFLICT", "这份核对页面已失效。请先暂停练习，重新打开原档案核对安全筛查。");
    const digest = sha256Hex(JSON.stringify(["repair-change", id, actor.userId, r.recheckTicket]));
    const claim = db.prepare("INSERT OR IGNORE INTO preparation_receipts(digest,result) VALUES (?,'handled')").run(digest);
    const profile = JSON.parse(meta.profile_json);
    // 仅同一回执重送可沿用结果。暂停期间的新报告也要使旧筛查表和此前的长者自查失效。
    if (!claim.changes) return { ok: true, version: meta.version };
    pauseForScreening(profile, profile.age === "a65"
      ? { date: dateInZone(now, meta.timezone), assessments: loadProfileState(db, id).bundle.assessments }
      : undefined);
    db.prepare("UPDATE profiles SET profile_json=?,version=version+1,updated_at=? WHERE id=?").run(
      JSON.stringify(profile),
      now.toISOString(),
      id,
    );
    invalidateAffectedCoursesInTx(db, id, t, now);
    writeAuditLog(db, {
      actorUserId: actor.userId,
      actorSessionId: actor.sessionId,
      profileId: id,
      action: "profile.screening_pending",
      fields: ["screening"],
      ruleOrReason: "repair_change",
      now,
    });
    return { ok: true, version: meta.version + 1 };
  });
}

// 只收当前原题的三种选择，临时计算用的身体数字永不进入请求。条件改动先独立生效。
function reviewAnnualCondition(ctx: ServerContext, actor: AuthActor, id: string, r: z.infer<typeof annualConditionSchema>) {
  const db = ctx.getDb();
  withRevocationReceipt(db, ctx.config.dataDir, () => {
    const now = ctx.now(),
      t = sources(ctx);
    requireWeb(ctx, actor);
    const meta = assertProfileAccess(db, actor, id, "manage");
    if (meta.version !== r.expectedVersion) throw new AppError(409, "VERSION_CONFLICT", "档案已变化，请重新打开补办入口。");
    if (dateInZone(now, meta.timezone) !== r.asOf)
      throw new AppError(409, "DAY_CHANGED", "档案所在地已换日，请按今天的情况重新核对。");
    const info = repairInfo(ctx, actor, id);
    if (!info.eligible || !info.annual || !info.annualCondition || !info.expiresOn || !info.original)
      return stop("这份档案当前没有可核对的年度条件。", "ENTRY_REPAIR_BLOCKED");
    const original = info.original,
      conditions = { ...original.conditions };
    if (r.answer === "没确认") delete conditions.重度肥胖;
    else conditions.重度肥胖 = r.answer === "是";
    if (original.conditions?.重度肥胖 !== conditions.重度肥胖 || conditions.重度肥胖 !== false) delete conditions.有氧问过医生;
    const bundle = loadProfileState(db, id, { profile: { ...original, conditions } }).bundle;
    retainConditionHistory(bundle, original, t, now);
    const issues = auditProfileForMutation(bundle, t, now).filter(
      (i) => i.level === "error" && i.code !== "REASSESS_REQUIRED" && i.code !== "TRANSITION_REQUIRED",
    );
    if (issues.length) throw new AppError(422, "ENTRY_REPAIR_BLOCKED", "请先核对原档的筛查与条件。", { issues });
    const profile_json = JSON.stringify(bundle.profile);
    db.prepare("UPDATE profiles SET profile_json=? WHERE id=?").run(profile_json, id);
    const gate = info.progress?.gate ?? {},
      facts = info.progress?.facts ?? {};
    storeRepairProgressInTx(
      db,
      actor,
      { ...meta, profile_json },
      t.templateHash,
      info.expiresOn,
      { gate, facts, annualCondition: true },
      now,
    );
  });
  return publicRepair(ctx, actor, id);
}

export function registerPreparationRoutes(app: Hono<{ Variables: { actor: AuthActor } }>, ctx: ServerContext) {
  const dir = ctx.config.dataDir;
  app.post("/api/intake/receipt", async (c) => {
    const actor = c.get("actor");
    requireWeb(ctx, actor);
    const r = receiptSchema.parse(await c.req.json());
    if ((r.isManaged || r.memberUserId) && actor.role !== "admin") throw new AppError(403, "FORBIDDEN", "无权办理代管确认");
    if (r.consent.kind === "风险告知") checkedReceipt(ctx, actor, r.health, "健康信息", r.age, r, undefined, undefined, true);
    const receipt = issueReceipt(ctx, actor, r, r.consent, r.product);
    return c.json({ receipt, today: localDay(ctx, r.timezone) });
  });
  app.get("/api/intake/prepare", (c) => {
    const actor = c.get("actor");
    requireWeb(ctx, actor);
    return c.json({ items: listPreparations(ctx.getDb(), dir, actor, ctx.now()).map(preview) });
  });
  app.get("/api/intake/prepare/:id", (c) => {
    const actor = c.get("actor");
    requireWeb(ctx, actor);
    return c.json(restore(ctx, actor, loadPreparation(ctx.getDb(), dir, actor, c.req.param("id"), ctx.now())));
  });
  app.post("/api/intake/prepare/:id/timezone", async (c) => {
    const actor = c.get("actor");
    const { version, timezone } = versionSchema.extend({ timezone: z.string().min(1).max(64) }).parse(await c.req.json());
    return c.json(changePreparationZone(ctx.getDb(), dir, actor, c.req.param("id"), version, timezone, ctx.now()));
  });
  app.delete("/api/intake/prepare/:id", async (c) => {
    const actor = c.get("actor");
    requireWeb(ctx, actor);
    const { version } = versionSchema.parse(await c.req.json());
    handleLateChange(ctx, actor, c.req.param("id"), version, true);
    deletePreparation(ctx.getDb(), dir, actor, c.req.param("id"), version, ctx.now());
    return c.json({ ok: true });
  });
  app.post("/api/intake/prepare/:id/recheck", async (c) => {
    const actor = c.get("actor");
    requireWeb(ctx, actor);
    const { version, partial: onlyPrereqs } = versionSchema.parse(await c.req.json());
    const db = ctx.getDb(),
      now = ctx.now(),
      id = c.req.param("id");
    handleLateChange(ctx, actor, id, version, false);
    const row = loadPreparation(db, dir, actor, id, now);
    const p = row.payload;
    if (p.agedOut) stop("已满 65 岁，请按长者流程办理");
    // 较晚的收紧不能被另一个标签页刚刚保存的新版本挡住。旧页面不获新答案，须重开办理。
    const stale = version !== row.version;
    const partial = !stale && onlyPrereqs && !p.reviewRequired;
    const saved = savePreparation(
      db,
      dir,
      actor,
      {
        id: row.id,
        expectedVersion: row.version,
        ...subjectFor(row),
        memberVerified: !!row.memberUserId,
        timezone: row.timezone,
        expiresOn: row.expiresOn,
        payload: {
          ...p,
          editing: true,
          reviewRequired: p.reviewRequired || !partial,
          initialAssessment: undefined,
          weightDate: undefined,
          frequencyDate: undefined,
          activationBase: undefined,
          keepGoal: undefined,
          gate: {},
          input: {
            ...p.input,
            training: undefined,
            answers: { ...p.input.answers, conditions: undefined, screening: partial ? p.input.answers.screening : undefined },
          },
        },
      },
      now,
    );
    if (stale) throw new AppError(409, "VERSION_CONFLICT", "另一页已更改进度，已暂停原资格。请返回“家庭与档案 → 待开始”重新核对。");
    return c.json({ version: saved.version });
  });
  app.post("/api/intake/prepare", async (c) => {
    const request = schema.parse(await c.req.json());
    if (request.action !== "review") purgeExpiredPreparations(ctx.getDb(), dir, ctx.now());
    if (request.action === "start" && request.repairId) return c.json(submitRepair(ctx, c.get("actor"), request));
    const created = request.action === "start" && !request.repairId && !request.id;
    return c.json(candidate(ctx, c.get("actor"), request), created ? 201 : 200);
  });
  app.post("/api/profiles/:id/entry-preparation/result", async (c) => {
    const { reviewTicket } = z
      .object({ reviewTicket: z.string().min(1).max(200) })
      .strict()
      .parse(await c.req.json());
    const actor = c.get("actor"),
      id = c.req.param("id"),
      db = ctx.getDb();
    requireWeb(ctx, actor);
    requireLiveSession(db, actor, ctx.now());
    const meta = assertProfileAccess(db, actor, id, "manage");
    assertConsent(db, sources(ctx), meta, "出课");
    const row = db.prepare("SELECT review_digest FROM entry_start_changes WHERE profile_id=?").get(id);
    const info = inspectRepair(db, meta, sources(ctx), ctx.now(), actor.userId);
    if (!row) return c.json({ status: info.existingEntry ? "other" : "pending" });
    const receipt = repairReceipt(db, id);
    if (!info.complete || !receipt?.annual) return c.json({ status: "incomplete" });
    return c.json({
      status: row.review_digest === reviewDigest(actor, meta.grant_id, id, reviewTicket) ? "matched" : "other",
      date: receipt.date,
    });
  });
  app.post("/api/profiles/:id/entry-preparation/recheck", async (c) => {
    return c.json(reportRepairChange(ctx, c.get("actor"), c.req.param("id"), reportSchema.parse(await c.req.json())));
  });
  app.post("/api/profiles/:id/entry-preparation/condition", async (c) => {
    return c.json(reviewAnnualCondition(ctx, c.get("actor"), c.req.param("id"), annualConditionSchema.parse(await c.req.json())));
  });
  app.get("/api/profiles/:id/entry-preparation", (c) => {
    const actor = c.get("actor");
    requireWeb(ctx, actor);
    purgeExpiredPreparations(ctx.getDb(), dir, ctx.now());
    return c.json(publicRepair(ctx, actor, c.req.param("id")));
  });
}
