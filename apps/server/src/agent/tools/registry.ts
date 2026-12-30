// 受控业务工具注册表（零 Agent SDK 依赖）：
// - 严禁任何 shell / 任意文件 / 外网请求工具；
// - ToolContext 由鉴权中间件注入，模型无法跨档案传参（工具入参中不含 profileId/userId）；
// - 含只读工具 + 8 大校验型写入域（档案更新拆为 5 个扁平强类型子工具）；
// - 高危写入（含医生同意建档、筛查/医生同意、安全条件放松、提交评估、推周/换段、65+ 确认无摔倒发课、段归档）
//   在对话轮次中强制走两阶段确认卡，绑定 expectedVersion 乐观锁并返回结构化 preview 杜绝盲签与 TOCTOU。
import { z } from "zod";
import {
  ASSESS_FORMAT,
  assessRules,
  auditProfileBundle,
  bedtimeFor, bedtimeNote, queryExternalMoves,
  currentSegment,
  dateInZone,
  DECLARATION,
  evaluateAssessment,
  inspectEndSummary,
  isValidTimeZone,
  mealGuidance,
  PROFILE_FORMAT,
  screeningFor, weekDaySummary,
  type Issue,
} from "@yangxia/course-core";
import { lessonDay, recordedTitle } from "@yangxia/course-core";
import { assertProfileAccess, canPerformOnProfile } from "../../auth/permissions.ts";
import { assertConsent } from "../../domain/consent-ops.ts";
import { reviewWorkspace } from "../../domain/review-history.ts";
import { loadProfileState } from "../../db/bundle.ts";
import { AppError } from "../../db/lock.ts";
import {
  appendProgressLogOp, assertNonEntryRoute,
  archiveSegmentOp,
  checkArchiveWindow,
  auditProfileForMutation,
  retainConditionHistory,
  forMutation,
  uniqueAssessmentPath,
  generatePlanSheetOp,
  nextSegmentOptionsOp,
  openNextSegmentOp,
  publishCourseOp,
  saveDocumentOp,
  submitAssessmentOp,
  submitReviewOp,
  updateProfileOp,
} from "../../domain/profile-ops.ts";
import type { BusinessToolDef, ToolContext, ToolExecutionResult } from "./types.ts";
import { isSharedMenu } from "./shared-menu.ts";

type Obj = Record<string, any>;

const DATE_STR = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

function requireBoundProfileId(tctx: ToolContext): string {
  if (!tctx.profileId) {
    throw new AppError(400, "NO_PROFILE_BOUND", "当前对话尚未绑定档案：请在网页的建档向导里建档，或者切换到目标档案再开对话");
  }
  return tctx.profileId;
}

function wrapToolError(err: unknown): ToolExecutionResult {
  if (err instanceof AppError) {
    const details = err.details as { issues?: unknown[] } | undefined;
    return {
      ok: false,
      code: err.code,
      message: err.message,
      ...(details?.issues ? { issues: details.issues } : {}),
    };
  }
  return {
    ok: false,
    code: "TOOL_ERROR",
    message: "工具执行未通过校验，请核对后重试或改用网页可视表单",
  };
}

interface StagePrecheckResult {
  expectedVersion?: number | null;
  summary?: string;
  preview: Record<string, unknown>;
  warnings?: Issue[];
}

/** 将高危写入在对话轮次中转为两阶段确认卡（先预校验并捕获 expectedVersion 与防盲签 preview，不落库）。 */
function stageOrCommit(
  tctx: ToolContext,
  toolName: string,
  profileId: string | null,
  defaultSummary: string,
  payload: unknown,
  validateOnly: () => StagePrecheckResult,
  commit: () => ToolExecutionResult,
): ToolExecutionResult {
  if (tctx.enforceTwoPhaseConfirm && tctx.confirmHook) {
    const checked = validateOnly();
    const finalSummary = checked.summary ?? defaultSummary;
    const { confirmationId } = tctx.confirmHook.stageConfirmation({
      toolName,
      profileId,
      expectedVersion: checked.expectedVersion ?? null,
      summary: finalSummary,
      preview: checked.preview,
      payload,
      warnings: checked.warnings?.map((w) => ({ path: w.path, message: w.message })),
    });
    return {
      ok: true,
      pendingConfirmation: true,
      confirmationId,
      summary: finalSummary,
      preview: checked.preview,
      message: "已通过规则预校验并生成确认卡，请向用户逐项展示确认卡明细，待用户在界面点击「确认并保存」后正式写入。",
      ...(checked.warnings?.length ? { issues: checked.warnings } : {}),
    };
  }
  return commit();
}

/** 通用档案补丁只读预检（不写库）：返回乐观锁 version 与 warnings。 */
function precheckProfilePatch(
  tctx: ToolContext,
  profileId: string,
  patch: Obj,
  nextTz?: string,
): { version: number; before: Obj; candidate: Obj; warnings: Issue[] } {
  const db = tctx.ctx.getDb();
  const snap = tctx.ctx.templates.current();
  const now = tctx.ctx.now();
  const meta = assertProfileAccess(db, tctx.actor, profileId, "manage");
  const before = JSON.parse(meta.profile_json) as Obj;
  const candidate: Obj = { ...before, ...patch, schema: PROFILE_FORMAT };
  if (nextTz) {
    if (!isValidTimeZone(nextTz)) throw new AppError(422, "INVALID_TIMEZONE", `非法 IANA 时区：${nextTz}`);
    candidate.timezone = nextTz;
  }
  const state = loadProfileState(db, profileId, { profile: candidate });
  if (nextTz) state.bundle.timeZone = nextTz;
  retainConditionHistory(state.bundle, before, snap, now);
  const issues = auditProfileForMutation(state.bundle, snap, now);
  const errs = issues.filter((i) => i.level === "error");
  if (errs.length) {
    throw new AppError(422, "PROFILE_VALIDATION_FAILED", "档案修改预校验未通过，请先按提示补充或修正", { issues });
  }
  return { version: meta.version, before, candidate, warnings: issues.filter((i) => i.level === "warning") };
}

function summarizeScreening(sc: Obj | undefined) {
  const answers = Array.isArray(sc?.answers) ? sc.answers : [];
  const yesItems = answers.filter((a: Obj) => a?.answer === "是").map((a: Obj) => String(a.item ?? ""));
  return {
    date: sc?.date ?? null,
    doctorCleared: sc?.doctorCleared === true,
    doctorDate: sc?.doctorDate ?? null,
    yesCount: yesItems.length,
    yesItems,
  };
}

// ---------- 只读工具（3 个对所有可读成员开放；inspect_assessment 需 manage 权限） ----------

const getProfileStateTool: BusinessToolDef<{ reviewStart?: string }> = {
  name: "get_profile_state",
  description: "读取当前对话绑定档案的摘要与当前段周次；具管理权限者额外返回条件、偏好、进度与规则核对提示。",
  readOnly: true,
  parameters: z.object({ reviewStart: DATE_STR.optional() }),
  async execute(args, tctx) {
    try {
      const pid = requireBoundProfileId(tctx);
      const db = tctx.ctx.getDb();
      const meta = assertProfileAccess(db, tctx.actor, pid, "read_basic");
      const canManage = canPerformOnProfile(tctx.actor, meta, "manage");
      const state = loadProfileState(db, pid);
      const profile = state.bundle.profile;
      const curSeg = currentSegment(profile);

      // 13–17 岁青少年及其他仅具 read_basic 权限的成员：严格裁剪至与 GET /api/profiles/:id 一致的安全基础视图
      if (!canManage) {
        return {
          ok: true,
          data: {
            declaration: DECLARATION,
            readOnlyView: true,
            profileId: meta.id,
            code: meta.code,
            stage: profile.stage,
            age: profile.age,
            venue: profile.venue,
            product: profile.product,
            timezone: meta.timezone,
            currentSegment: curSeg,
            activeCourseCount: state.activeCourseRows.length,
          },
        };
      }

      const snap = tctx.ctx.templates.current();
      const issues = auditProfileBundle(state.bundle, snap, { now: tctx.ctx.now() });
      let review;
      if (args.reviewStart) {
        assertProfileAccess(db, tctx.actor, pid, "manage");
        const r = reviewWorkspace(db, state, snap, tctx.ctx.now(), { startDate: args.reviewStart });
        review = { saved: r.saved, historical: r.historical, evidence: r.evidence, issues: r.issues };
      }
      return {
        ok: true,
        data: {
          declaration: DECLARATION,
          readOnlyView: false,
          profileId: meta.id,
          code: meta.code,
          version: meta.version,
          stage: profile.stage,
          age: profile.age,
          venue: profile.venue,
          product: profile.product,
          timezone: meta.timezone,
          currentSegment: curSeg,
          hasConflict: meta.has_conflict === 1 || !!state.bundle.dayConflict,
          conflict: meta.conflict_json ? JSON.parse(meta.conflict_json) : null,
          conditions: profile.conditions ?? {},
          choices: profile.choices ?? [],
          household: profile.household ?? null,
          householdNeedsReview: !!profile.householdNeedsReview,
          mealSharedOnly: mealGuidance(profile, dateInZone(tctx.ctx.now(), meta.timezone)).sharedOnly,
          playback: profile.playback ?? {},
          progress: profile.progress ?? {},
          screeningSummary: summarizeScreening(profile.screening),
          dayConflict: !!state.bundle.dayConflict,
          ...(review ? { review } : {}),
          weeklyActivity: profile.segments?.length ? weekDaySummary(state.bundle, profile.segments.at(-1).start) : null,
          activeCourseCount: state.activeCourseRows.length,
          recentSessionsCount: state.bundle.sessions.filter((s) => !s.archived).length,
          auditIssues: issues,
        },
      };
    } catch (err) {
      return wrapToolError(err);
    }
  },
};

const getIntakeAndBedtimeTool: BusinessToolDef<{ age?: string; stage?: string; wake?: string }> = {
  name: "get_intake_and_bedtime",
  description: "查询养夏入口问卷、成品列表、指定年龄段的安全筛查项原文，以及按公式精确计算上床时间（严禁心算）。",
  readOnly: true,
  parameters: z.object({
    age: z.enum(["a06", "a13", "a18", "a40", "a65"]).optional().describe("按年龄段筛选筛查项和成品"),
    stage: z.string().optional().describe("阶段名，如 18–39 岁、初中、65 岁以上，配合 wake 算上床时间"),
    wake: z.string().regex(/^\d{1,2}:\d{2}$/).optional().describe("起床时间 HH:MM"),
  }),
  async execute(args, tctx) {
    try {
      const snap = tctx.ctx.templates.current();
      const bedtime = args.stage && args.wake ? bedtimeFor(snap.manifest, args.stage, args.wake) : null;
      return {
        ok: true,
        data: {
          declaration: DECLARATION,
          bedtimeNote: args.stage ? bedtimeNote(snap.manifest, args.stage) : "",
          stages: snap.manifest.intake.stages,
          notCovered: (snap.manifest.intake as Obj).not_covered ?? [],
          products: args.age ? snap.manifest.products.filter((p) => p.age === args.age) : snap.manifest.products,
          screening: args.age ? screeningFor(snap.manifest, args.age) : snap.manifest.intake.screening,
          conditions: snap.rules?.conditions ?? [],
          ...(args.stage && args.wake ? { bedtime } : {}),
        },
      };
    } catch (err) {
      return wrapToolError(err);
    }
  },
};

const inspectAssessmentTool: BusinessToolDef<{ kind: "入门" | "段末" | "周期末" | "触发" | "培训" }> = {
  name: "inspect_assessment",
  description: "列出当前档案做指定评估（入门/段末/周期末/触发/培训）时需要问和测的原文项目；段末/周期末同时返回后端汇总的训练次数与达标情况；培训是培训期那一周周末的掌握评估（需档案管理权限）。",
  readOnly: false,
  parameters: z.object({
    kind: z.enum(["入门", "段末", "周期末", "触发", "培训"]),
  }),
  async execute(args, tctx) {
    try {
      const pid = requireBoundProfileId(tctx);
      const db = tctx.ctx.getDb();
      assertProfileAccess(db, tctx.actor, pid, "manage");
      const state = loadProfileState(db, pid);
      const snap = tctx.ctx.templates.current();
      assertNonEntryRoute(state.meta.age,args);
      const ar = snap.rules ? assessRules(snap.rules) : null;
      // 此工具没有面向本人的实测确认，不能借其他种类把整套入门测试项目发给模型。
      const rules = ar && ["a18","a40"].includes(String(state.meta.age)) ? {
        ...ar,assess:{...ar.assess,tests:ar.assess.tests.filter(t=>!t.timing.includes("入门"))}
      } : ar;
      const summary =
        args.kind === "段末" || args.kind === "周期末"
          ? inspectEndSummary(state.bundle, snap, args.kind, { now: tctx.ctx.now() })
          : null;
      return {
        ok: true,
        data: {
          kind: args.kind,
          product: state.bundle.profile.product,
          assessRules: rules,
          endSummary: summary,
        },
      };
    } catch (err) {
      return wrapToolError(err);
    }
  },
};

const readTemplateSectionTool: BusinessToolDef<{ docName: string; query?: string }> = {
  name: "read_template_section",
  description: "只读检索养夏模板成品、全家餐饮模板、三餐菜谱手册或附册正文（可按关键词或标题定位片段）。",
  readOnly: true,
  parameters: z.object({
    docName: z.string().min(1).max(80).describe("文档名（不含 .md），如 全家餐饮模板、18-39岁-居家版"),
    query: z.string().max(60).optional().describe("可选检索关键词或章节标题"),
  }),
  async execute(args, tctx) {
    try {
      const snap = tctx.ctx.templates.current();
      const content = snap.readDoc(args.docName);
      if (!content) {
        return {
          ok: false,
          code: "DOC_NOT_FOUND",
          message: `找不到模板文档「${args.docName}」，可用文档：${snap.listDocs().slice(0, 20).join("、")}`,
        };
      }
      if (!args.query?.trim()) {
        return {
          ok: true,
          data: {
            docName: args.docName,
            version: snap.version,
            truncated: content.length > 6000,
            excerpt: content.slice(0, 6000),
          },
        };
      }
      const q = args.query.trim();
      const idx = content.indexOf(q);
      if (idx < 0) {
        return {
          ok: true,
          data: {
            docName: args.docName,
            version: snap.version,
            matched: false,
            excerpt: content.slice(0, 3000),
          },
        };
      }
      const start = Math.max(0, idx - 400);
      const end = Math.min(content.length, idx + 3600);
      return {
        ok: true,
        data: {
          docName: args.docName,
          version: snap.version,
          matched: true,
          excerpt: content.slice(start, end),
        },
      };
    } catch (err) {
      return wrapToolError(err);
    }
  },
};

// 助手不建档（S1 决定 10）：筛查不在确认之前发给服务商，建档走网页向导

// ---------- 写入域 2a–2e：受控档案更新（拆为 5 个扁平强类型子工具） ----------

const updateScreeningAndDoctorTool: BusinessToolDef<{
  screening?: Record<string, unknown>;
  weightClear?: { date: string }[];
  cardioClear?: { date: string }[];
  addClear?: { date: string; items: string[] }[];
  addOnLog?: { date: string; item: string; action: "加" | "减"; why: string }[];
  dietByPro?: { date: string; pro: boolean }[];
}> = {
  name: "update_screening_and_doctor",
  highRisk: true,
  description: "更新安全筛查、医生同意日期（weightClear/cardioClear 为 [{date}]，addClear 为 [{date,items}]，addOnLog 为 [{date,item,action,why}]，dietByPro 为 [{date,pro}]）。高危操作：对话中先校验并生成带明细的确认卡。",
  parameters: z.object({
    screening: z.record(z.string(), z.unknown()).optional(),
    weightClear: z.array(z.object({ date: DATE_STR })).optional(),
    cardioClear: z.array(z.object({ date: DATE_STR })).optional(),
    addClear: z.array(z.object({ date: DATE_STR, items: z.array(z.string().min(1)).min(1) })).optional(),
    addOnLog: z
      .array(
        z.object({
          date: DATE_STR,
          item: z.string().min(1),
          action: z.enum(["加", "减"]),
          why: z.string().min(1),
        }),
      )
      .optional(),
    dietByPro: z.array(z.object({ date: DATE_STR, pro: z.boolean() })).optional(),
  }),
  async execute(args, tctx) {
    try {
      const pid = requireBoundProfileId(tctx);
      const patch: Obj = {};
      if (args.screening !== undefined) patch.screening = args.screening;
      if (args.weightClear !== undefined) patch.weightClear = args.weightClear;
      if (args.cardioClear !== undefined) patch.cardioClear = args.cardioClear;
      if (args.addClear !== undefined) patch.addClear = args.addClear;
      if (args.addOnLog !== undefined) patch.addOnLog = args.addOnLog;
      if (args.dietByPro !== undefined) patch.dietByPro = args.dietByPro;
      if (!Object.keys(patch).length) {
        return { ok: false, code: "EMPTY_PATCH", message: "未提供任何要更新的安全筛查或医生同意字段" };
      }

      return stageOrCommit(
        tctx,
        this.name,
        pid,
        `确认更新安全筛查/医生同意字段：${Object.keys(patch).join("、")}`,
        args,
        () => {
          const checked = precheckProfilePatch(tctx, pid, patch);
          const parts: string[] = [];
          const preview: Record<string, unknown> = { action: "update_screening_and_doctor", fields: Object.keys(patch) };
          if (args.screening) {
            const sc = summarizeScreening(args.screening);
            preview.screening = sc;
            parts.push(`筛查「是」${sc.yesCount} 项、医生同意=${sc.doctorCleared ? `是（${String(sc.doctorDate ?? "未填日期")}）` : "否"}`);
          }
          if (args.weightClear) {
            preview.weightClear = args.weightClear;
            parts.push(`减重医生同意：${args.weightClear.map((x) => x.date).join("、")}`);
          }
          if (args.cardioClear) {
            preview.cardioClear = args.cardioClear;
            parts.push(`有氧加量医生同意：${args.cardioClear.map((x) => x.date).join("、")}`);
          }
          if (args.addClear) {
            preview.addClear = args.addClear;
            parts.push(`65+ 加项医生同意：${args.addClear.map((x) => `${x.date}(${x.items.join("/")})`).join("；")}`);
          }
          if (args.addOnLog) {
            preview.addOnLog = args.addOnLog;
            parts.push(`65+ 加减项记录：${args.addOnLog.map((x) => `${x.date} ${x.action}${x.item}`).join("；")}`);
          }
          if (args.dietByPro) {
            preview.dietByPro = args.dietByPro;
            parts.push(`专业减重方案标记：${args.dietByPro.map((x) => `${x.date}=${x.pro ? "照专业方案" : "取消"}`).join("；")}`);
          }
          return {
            expectedVersion: checked.version,
            summary: `确认更新：${parts.join("；")}`,
            preview,
            warnings: checked.warnings,
          };
        },
        () => {
          const db = tctx.ctx.getDb();
          assertProfileAccess(db, tctx.actor, pid, "manage");
          const res = updateProfileOp(
            db,
            tctx.ctx.templates.current(),
            tctx.actor,
            pid,
            { expectedVersion: tctx.expectedVersion, patch },
            tctx.ctx.now(),
          );
          return { ok: true, data: { version: res.version, invalidatedCourses: res.invalidatedCourses, warnings: res.warnings } };
        },
      );
    } catch (err) {
      return wrapToolError(err);
    }
  },
};

const updateProgressLogTool: BusinessToolDef<{
  entries: { date: string; move: string; field: "level" | "reps" | "weight"; to: number; rule: string; evidence?: string }[];
}> = {
  name: "update_progress_log",
  description: "按成品规则向 progressLog 追加进度调整记录并自动重放更新 progress；经完整规则核对 0 错误后落库，下调进度时自动作废过重旧课。",
  parameters: z.object({
    entries: z
      .array(
        z.object({
          date: DATE_STR,
          move: z.string().min(1),
          field: z.enum(["level", "reps", "weight"]),
          to: z.number(),
          rule: z.string().min(1),
          evidence: z.string().optional(),
        }),
      )
      .min(1)
      .max(20),
  }),
  async execute(args, tctx) {
    try {
      const pid = requireBoundProfileId(tctx);
      const db = tctx.ctx.getDb();
      const meta = assertProfileAccess(db, tctx.actor, pid, "manage");
      // 和网页的个人进度入口共用同一个写入操作（规则同源）
      const res = appendProgressLogOp(db, tctx.ctx.templates.current(), tctx.actor, pid, { expectedVersion: meta.version, entries: args.entries }, tctx.ctx.now());
      return { ok: true, data: { version: res.version, progress: res.progress, invalidatedCourses: res.invalidatedCourses } };
    } catch (err) {
      return wrapToolError(err);
    }
  },
};

const SAFETY_TRUE_IS_CAUTIOUS = ["高血压", "骨质疏松", "重度肥胖", "家里没有别人"] as const;

function isRelaxingSafetyConditions(beforeCond: Obj, incoming: Record<string, boolean> | undefined): string[] {
  if (!incoming) return [];
  const relaxed: string[] = [];
  if (incoming["有氧问过医生"] === true && beforeCond?.["有氧问过医生"] !== true) {
    relaxed.push("有氧问过医生=是");
  }
  for (const k of SAFETY_TRUE_IS_CAUTIOUS) {
    if (incoming[k] === false && beforeCond?.[k] !== false) {
      relaxed.push(`${k}=否（取消保守限制）`);
    }
  }
  return relaxed;
}

const updateConditionsAndChoicesTool: BusinessToolDef<{
  conditions?: Record<string, boolean>;
  choices?: string[];
  household?: ("a06" | "a13" | "a18" | "a40" | "a65")[];
}> = {
  name: "update_conditions_and_choices",
  description: "更新训练单条件（conditions，每项仅 true/false）、器材优先列表（choices）或全家成员年龄段（household，先问清人数，含本人，每人一项，同龄重复）；若放松健康安全限制须走确认卡。",
  parameters: z.object({
    conditions: z.record(z.string(), z.boolean()).optional(),
    choices: z.array(z.string()).optional(),
    household: z.array(z.enum(["a06", "a13", "a18", "a40", "a65"])).optional(),
  }),
  async execute(args, tctx) {
    try {
      const pid = requireBoundProfileId(tctx);
      const db = tctx.ctx.getDb();
      const meta = assertProfileAccess(db, tctx.actor, pid, "manage");
      const before = JSON.parse(meta.profile_json) as Obj;
      const patch: Obj = {};
      if (args.conditions !== undefined) patch.conditions = { ...(before.conditions ?? {}), ...args.conditions };
      if (args.choices !== undefined) patch.choices = args.choices;
      if (args.household !== undefined) patch.household = args.household;
      if (!Object.keys(patch).length) return { ok: false, code: "EMPTY_PATCH", message: "未提供需要更新的条件、器材或家庭成员" };

      const relaxed = isRelaxingSafetyConditions(before.conditions ?? {}, args.conditions);
      const commit = (): ToolExecutionResult => {
        const curDb = tctx.ctx.getDb();
        assertProfileAccess(curDb, tctx.actor, pid, "manage");
        const curMeta = assertProfileAccess(curDb, tctx.actor, pid, "manage");
        const curBefore = JSON.parse(curMeta.profile_json) as Obj;
        const finalPatch: Obj = {};
        if (args.conditions !== undefined) finalPatch.conditions = { ...(curBefore.conditions ?? {}), ...args.conditions };
        if (args.choices !== undefined) finalPatch.choices = args.choices;
        if (args.household !== undefined) finalPatch.household = args.household;
        const res = updateProfileOp(
          curDb,
          tctx.ctx.templates.current(),
          tctx.actor,
          pid,
          { expectedVersion: tctx.expectedVersion ?? curMeta.version, patch: finalPatch },
          tctx.ctx.now(),
        );
        return { ok: true, data: { version: res.version, invalidatedCourses: res.invalidatedCourses, warnings: res.warnings } };
      };

      if (!relaxed.length) return commit();

      return stageOrCommit(
        tctx,
        this.name,
        pid,
        `确认放宽健康条件限制：${relaxed.join("、")}`,
        args,
        () => {
          const checked = precheckProfilePatch(tctx, pid, patch);
          return {
            expectedVersion: checked.version,
            summary: `确认更新健康条件（涉及放宽安全保守项：${relaxed.join("、")}）`,
            preview: { action: "update_conditions_and_choices", conditions: args.conditions, relaxed },
            warnings: checked.warnings,
          };
        },
        commit,
      );
    } catch (err) {
      return wrapToolError(err);
    }
  },
};

const updateScheduleAndSegmentTool: BusinessToolDef<{
  segments?: Record<string, unknown>[];
  product?: string;
  stage?: string;
  age?: string;
  venue?: string;
  wake?: string;
  bedtime?: string;
  timezone?: string;
}> = {
  name: "update_schedule_and_segment",
  highRisk: true,
  description: "更新段周次推进（segments）、跨段/升学/换场地（product/stage/age/venue）、作息时间（wake/bedtime）或时区（timezone）。高危操作：对话中先校验并生成带明细的确认卡。",
  parameters: z.object({
    segments: z.array(z.record(z.string(), z.unknown())).optional(),
    product: z.string().optional(),
    stage: z.string().optional(),
    age: z.string().optional(),
    venue: z.string().optional(),
    wake: z.string().optional(),
    bedtime: z.string().optional(),
    timezone: z.string().optional(),
  }),
  async execute(args, tctx) {
    try {
      const pid = requireBoundProfileId(tctx);
      const patch: Obj = {};
      for (const k of ["segments", "product", "stage", "age", "venue", "wake", "bedtime"] as const) {
        if (args[k] !== undefined) patch[k] = args[k];
      }
      if (!Object.keys(patch).length && !args.timezone) {
        return { ok: false, code: "EMPTY_PATCH", message: "未提供需要更新的段周次、成品、作息或时区字段" };
      }
      return stageOrCommit(
        tctx,
        this.name,
        pid,
        `确认更新训练段/作息配置`,
        args,
        () => {
          const checked = precheckProfilePatch(tctx, pid, patch, args.timezone);
          const lastSeg = Array.isArray(checked.candidate.segments)
            ? checked.candidate.segments[checked.candidate.segments.length - 1]
            : null;
          const parts: string[] = [];
          if (args.product) parts.push(`成品→${args.product}`);
          if (args.segments && lastSeg) {
            parts.push(`当前段→第 ${String(lastSeg.n)} 段第 ${String(lastSeg.week)} 周（${String(lastSeg.phase ?? "起始")}期，${String(lastSeg.start)} 起）`);
          }
          if (args.wake || args.bedtime) parts.push(`作息→起床 ${String(checked.candidate.wake ?? "-")} / 上床 ${String(checked.candidate.bedtime ?? "-")}`);
          if (args.timezone) parts.push(`时区→${args.timezone}`);
          return {
            expectedVersion: checked.version,
            summary: `确认更新训练段/作息：${parts.join("；") || Object.keys(patch).join("、")}`,
            preview: {
              action: "update_schedule_and_segment",
              product: checked.candidate.product,
              latestSegment: lastSeg,
              wake: checked.candidate.wake ?? null,
              bedtime: checked.candidate.bedtime ?? null,
              timezone: args.timezone ?? checked.candidate.timezone,
            },
            warnings: checked.warnings,
          };
        },
        () => {
          const db = tctx.ctx.getDb();
          assertProfileAccess(db, tctx.actor, pid, "manage");
          const res = updateProfileOp(
            db,
            tctx.ctx.templates.current(),
            tctx.actor,
            pid,
            { expectedVersion: tctx.expectedVersion, patch, timezone: args.timezone },
            tctx.ctx.now(),
          );
          return { ok: true, data: { version: res.version, invalidatedCourses: res.invalidatedCourses, warnings: res.warnings } };
        },
      );
    } catch (err) {
      return wrapToolError(err);
    }
  },
};

// ---------- 开下一段（阶段 9-0）：选项由命令照段末 / 周期末结论算，写进档案前整档核对 ----------

const inspectNextSegmentTool: BusinessToolDef<Record<string, never>> = {
  name: "inspect_next_segment",
  description:
    "段末、周期末评估之后：列出下一段能怎么开（依据的评估和结论原话、开始日期范围、每个选项的新一项、培训期判定和原因、要照实告诉的话、被拒的原因和下一步）。" +
    "先看医生、第一版不支持（换成品、中途重来、回起始期的触发、学段变化）、档案有错、要等几天的，返回原因。需档案管理权限。",
  readOnly: false,
  parameters: z.object({}),
  async execute(_args, tctx) {
    try {
      const pid = requireBoundProfileId(tctx);
      const db = tctx.ctx.getDb();
      assertProfileAccess(db, tctx.actor, pid, "manage");
      return { ok: true, data: nextSegmentOptionsOp(db, tctx.ctx.templates.current(), pid, tctx.ctx.now()) };
    } catch (err) {
      return wrapToolError(err);
    }
  },
};

const openNextSegmentTool: BusinessToolDef<{ optionId: string; start: string; trainingChoice?: boolean; outsideExamWeek?: boolean }> = {
  name: "open_next_segment",
  highRisk: true,
  description:
    "照 inspect_next_segment 列出的选项开下一段（写进档案 segments，换成品的连顶层 product 一起改）。选项和日期由使用者选；" +
    "选项的培训期是\"本人选\"（choose）的，trainingChoice 必须是本人亲口答的要（true）/ 不要（false），不能代答、不能默认；" +
    "被拒、不支持的选项写不进去（不支持的情形照旧用 update_schedule_and_segment，由整档核对兜底）。高危操作：对话中先校验并生成确认卡。",
  parameters: z.object({
    optionId: z.string().min(1).max(40),
    outsideExamWeek: z.boolean().optional().describe("青少年须本人核对开始日期避开考试周，不能代答"),
    start: DATE_STR,
    trainingChoice: z.boolean().optional(),
  }),
  async execute(args, tctx) {
    try {
      const pid = requireBoundProfileId(tctx);
      return stageOrCommit(
        tctx,
        this.name,
        pid,
        "确认开下一段",
        args,
        () => {
          const db = tctx.ctx.getDb();
          if (loadProfileState(db, pid).meta.age === "a13" && args.outsideExamWeek !== true) throw new AppError(422, "EXAM_WEEK", "先请本人核对开始日期避开考试周");
          const r = nextSegmentOptionsOp(db, tctx.ctx.templates.current(), pid, tctx.ctx.now());
          assertProfileAccess(db, tctx.actor, pid, "manage");
          if (r.status !== "ready" || !r.start) throw new AppError(422, "NEXT_SEGMENT_NOT_READY", r.message || "现在开不了下一段", { issues: r.blocked?.issues ?? [] });
          if (args.start < r.start.earliest || args.start > r.start.latest) throw new AppError(422, "NEXT_SEGMENT_BAD_START", `开始日期要在 ${r.start.earliest} 到 ${r.start.latest} 之间`);
          // 改过日期的按那天重算（年龄段、学段可能跟着变）
          const again = args.start === r.start.suggested ? r : nextSegmentOptionsOp(db, tctx.ctx.templates.current(), pid, tctx.ctx.now(), args.start);
          const opt = again.options.find((o) => o.id === args.optionId);
          if (!opt) throw new AppError(422, "NEXT_SEGMENT_NO_OPTION", `没有"${args.optionId}"这个选项（现在能选：${again.options.map((o) => o.id).join("、") || "无"}）`);
          if (opt.rejected) throw new AppError(422, "NEXT_SEGMENT_REJECTED", `这一项拼进档案核对不过：${opt.rejected.next}`, { issues: opt.rejected.issues });
          if (opt.training === "choose" && typeof args.trainingChoice !== "boolean") {
            throw new AppError(422, "NEXT_SEGMENT_TRAINING_CHOICE", "这一段第 1 周要不要培训期，要本人答（要 / 不要）：先问本人，不能代答");
          }
          const training = opt.training === "choose" ? args.trainingChoice === true : opt.training === "required";
          const entry = { ...opt.entry, start: args.start, training };
          return {
            expectedVersion: r.version,
            // 本人选的培训期写明本人答的（要 / 不要）；规则定的照规则写
            summary: `${loadProfileState(db, pid).meta.age === "a13" ? "请先核对已避开考试周，符合再确认。" : ""}确认开第 ${String(entry.n)} 段：${opt.label}，${args.start} 起，${opt.training === "choose" ? `第 1 周的培训期本人答"${training ? "要" : "不要"}"` : training ? "第 1 周是培训期" : "第 1 周不做培训期"}`,
            preview: {
              action: "open_next_segment",
              basis: r.basis,
              option: opt.id,
              label: opt.label,
              newEntry: entry,
              productChange: opt.productChange,
              training: { result: opt.training, rule: opt.trainingRule, why: opt.trainingWhy, ...(opt.training === "choose" ? { answeredByPerson: args.trainingChoice } : {}) },
              tell: opt.tell,
            },
            warnings: opt.warnings,
          };
        },
        () => {
          const db = tctx.ctx.getDb();
          assertProfileAccess(db, tctx.actor, pid, "manage");
          const res = openNextSegmentOp(
            db,
            tctx.ctx.templates.current(),
            tctx.actor,
            pid,
            { optionId: args.optionId, start: args.start, outsideExamWeek: args.outsideExamWeek, trainingChoice: args.trainingChoice, expectedVersion: tctx.expectedVersion },
            tctx.ctx.now(),
          );
          return { ok: true, data: { version: res.version, newEntry: res.option.entry, productChange: res.option.productChange, tell: res.option.tell, invalidatedCourses: res.invalidatedCourses } };
        },
      );
    } catch (err) {
      return wrapToolError(err);
    }
  },
};

const updateBodyAndPlaybackTool: BusinessToolDef<{
  body?: "记" | "不记" | "停记";
  bodyLog?: { date: string; body: "记" | "不记" | "停记" }[];
  bodyStopDate?: string;
  playback?: { breathLead?: number | "all"; breathAfter?: "quiet" | "pluck"; countTiming?: "on-up" | "on-rep" };
}> = {
  name: "update_body_and_playback",
  description: "更新 18–64 岁体重腰围记录开关（body/bodyLog/bodyStopDate）或播放偏好（playback）。",
  parameters: z.object({
    body: z.enum(["记", "不记", "停记"]).optional(),
    bodyLog: z.array(z.object({ date: DATE_STR, body: z.enum(["记", "不记", "停记"]) })).optional(),
    bodyStopDate: DATE_STR.optional(),
    playback: z
      .object({
        breathLead: z.union([z.number().int().min(0).max(10), z.literal("all")]).optional(),
        breathAfter: z.enum(["quiet", "pluck"]).optional(),
        countTiming: z.enum(["on-up", "on-rep"]).optional(),
      })
      .optional(),
  }),
  async execute(args, tctx) {
    try {
      const pid = requireBoundProfileId(tctx);
      const db = tctx.ctx.getDb();
      const meta = assertProfileAccess(db, tctx.actor, pid, "manage");
      const before = JSON.parse(meta.profile_json) as Obj;
      const patch: Obj = {};
      if (args.body !== undefined) patch.body = args.body;
      if (args.bodyLog !== undefined) patch.bodyLog = args.bodyLog;
      if (args.bodyStopDate !== undefined) patch.bodyStopDate = args.bodyStopDate;
      if (args.playback !== undefined) patch.playback = { ...(before.playback ?? {}), ...args.playback };
      if (!Object.keys(patch).length) return { ok: false, code: "EMPTY_PATCH", message: "未提供需要更新的身体记录开关或播放偏好" };
      const res = updateProfileOp(
        db,
        tctx.ctx.templates.current(),
        tctx.actor,
        pid,
        { expectedVersion: meta.version, patch },
        tctx.ctx.now(),
      );
      return { ok: true, data: { version: res.version, warnings: res.warnings } };
    } catch (err) {
      return wrapToolError(err);
    }
  },
};

// ---------- 写入域 3：提交评估（服务端强制重算 conclusion + 防盲签高危确认卡） ----------

const submitAssessmentTool: BusinessToolDef<{ record: Record<string, unknown>; logicalPath?: string }> = {
  name: "submit_assessment",
  highRisk: true,
  description: "提交入门/段末/周期末/触发评估记录；后端强制按规则重算 conclusion 覆盖模型输入。高危操作：对话中先重算并生成含权威结论的确认卡。",
  parameters: z.object({
    record: z.record(z.string(), z.unknown()).describe("评估记录 JSON（无需手填 conclusion，后端权威重算）"),
    logicalPath: z.string().optional(),
  }),
  async execute(args, tctx) {
    try {
      const pid = requireBoundProfileId(tctx);
      if ("dayEventIds" in args.record) throw new AppError(422, "TRIGGER_LINK", "请本人在网页核对报告编号，助手不能代关联");
      const rawRecord: Obj = { ...args.record, schema: ASSESS_FORMAT };
      delete rawRecord.conclusion;
      const kind = String(rawRecord.kind ?? "");
      const date = String(rawRecord.date ?? "");
      return stageOrCommit(
        tctx,
        this.name,
        pid,
        `确认提交「${kind}」评估（${date}）`,
        args,
        () => {
          const db = tctx.ctx.getDb();
          const meta = assertProfileAccess(db, tctx.actor, pid, "manage");
          const state = loadProfileState(db, pid);
          const snap = tctx.ctx.templates.current();
          const now = tctx.ctx.now();
          assertNonEntryRoute(meta.age,rawRecord);
          const previewPath = uniqueAssessmentPath(db, pid, date, kind, args.logicalPath);
          const ev = evaluateAssessment(state.bundle, snap, kind, { name: previewPath, raw: rawRecord }, { now });
          if (ev.error) throw new AppError(422, "ASSESSMENT_VALIDATION_FAILED", ev.error);
          const errs = ev.issues.filter((i) => i.level === "error");
          if (errs.length) throw new AppError(422, "ASSESSMENT_VALIDATION_FAILED", "评估记录未通过校验", { issues: ev.issues });
          const computedConclusion = ev.conclusion ?? {};
          const finalRecord = { ...rawRecord, conclusion: computedConclusion };
          const nextState = loadProfileState(db, pid, { extraAssessments: [{ name: previewPath, raw: finalRecord }] });
          const fullAudit = auditProfileBundle(
            forMutation(nextState.bundle, snap, now),
            snap,
            { now },
          );
          // 身体变化本身必须能先登记，下一步重筛的限制仍由提交事务和出课检查执行。
          const reportsChange = kind === "触发" && Array.isArray(rawRecord.reasons) && rawRecord.reasons.includes("身体变化");
          const fullErrs = fullAudit.filter((i) => i.level === "error" && !(reportsChange && i.requirement === "changeScreen"));
          if (fullErrs.length) {
            throw new AppError(422, "ASSESSMENT_VALIDATION_FAILED", "评估记录与档案整体规则冲突", { issues: fullAudit });
          }
          return {
            expectedVersion: meta.version,
            summary: `确认提交「${kind}」评估（${date}），服务端重算结论：${JSON.stringify(computedConclusion)}` +
              (reportsChange ? "。本次变化未重筛时将暂停训练，旧课失效，请本人完整重筛并核对医生意见。" : ""),
            preview: {
              action: "submit_assessment",
              kind,
              date,
              logicalPath: previewPath,
              computedConclusion,
              tests: rawRecord.tests ?? null,
              reasons: rawRecord.reasons ?? null,
            },
            warnings: [...ev.issues, ...fullAudit].filter((i) => i.level === "warning"),
          };
        },
        () => {
          const db = tctx.ctx.getDb();
          assertProfileAccess(db, tctx.actor, pid, "manage");
          const res = submitAssessmentOp(
            db,
            tctx.ctx.templates.current(),
            tctx.actor,
            pid,
            { ...args, expectedVersion: tctx.expectedVersion },
            tctx.ctx.now(),
          );
          return {
            ok: true,
            data: {
              id: res.id,
              logicalPath: res.logicalPath,
              conclusion: res.assessment.conclusion,
              version: res.version,
              invalidatedCourses: res.invalidatedCourses,
            },
          };
        },
      );
    } catch (err) {
      return wrapToolError(err);
    }
  },
};

// ---------- 写入域 4：提交周复盘 / 保存月度总结 ----------

const submitWeeklyReviewTool: BusinessToolDef<{
  startDate: string;
  week: number;
  reviewJson: Record<string, unknown>;
  reviewMd: string;
  confirmation?: string;
  sourceVersion?: number;
  nextSegmentEntry?: Record<string, unknown>;
}> = {
  name: "submit_weekly_review",
  highRisk: true,
  description: "成对提交本周复盘数据（.json）与带免责声明的复盘正文（.md），可选附带 nextSegmentEntry 同事务推进下一周。高危操作：对话中先校验并生成带明细的确认卡。",
  parameters: z.object({
    startDate: DATE_STR,
    week: z.number().int().min(1).max(12),
    reviewJson: z.record(z.string(), z.unknown()),
    reviewMd: z.string().min(1),
    confirmation: z.string().length(64).optional(),
    sourceVersion: z.number().int().positive().optional(),
    nextSegmentEntry: z.record(z.string(), z.unknown()).optional(),
  }),
  async execute(args, tctx) {
    try {
      const pid = requireBoundProfileId(tctx);
      return stageOrCommit(
        tctx,
        this.name,
        pid,
        `确认提交第 ${args.week} 周复盘（${args.startDate}）`,
        args,
        () => {
          const db = tctx.ctx.getDb();
          const meta = assertProfileAccess(db, tctx.actor, pid, "manage");
          const result = submitReviewOp(db, tctx.ctx.templates.current(), tctx.actor, pid,
            { ...args, expectedVersion: args.sourceVersion }, tctx.ctx.now(), true);
          const rj = result.reviewJson;
          // 只有用户核对并批准本次确认卡后，绑定的档案版本与预览摘要才随这份请求提交。
          args.confirmation = result.preview.confirmation;
          const symLabel = rj.symptoms ? "有不适" : "无不适";
          const nextLabel = args.nextSegmentEntry
            ? `，并推进至第 ${String(args.nextSegmentEntry.n ?? "")} 段第 ${String(args.nextSegmentEntry.week ?? "")} 周（${String(args.nextSegmentEntry.start ?? "")} 起）`
            : "";
          return {
            expectedVersion: meta.version,
            summary: `确认提交第 ${args.week} 周复盘（${args.startDate}，训练 ${String(rj.trainings ?? "-")} 次，${symLabel}）${nextLabel}` +
              (result.preview.endRevision ? "。" + result.preview.endRevision.message : ""),
            preview: {
              action: "submit_weekly_review",
              endRevision: result.preview.endRevision,
              startDate: args.startDate,
              week: args.week,
              trainings: rj.trainings ?? null,
              symptoms: !!rj.symptoms,
              nextSegmentEntry: args.nextSegmentEntry ?? null,
              changes: result.preview.changes,
              unresolved: result.preview.unresolved,
              retired: result.preview.retired,
              review: rj,
              text: args.reviewMd,
            },
            warnings: result.warnings,
          };
        },
        () => {
          const db = tctx.ctx.getDb();
          assertProfileAccess(db, tctx.actor, pid, "manage");
          const res = submitReviewOp(
            db,
            tctx.ctx.templates.current(),
            tctx.actor,
            pid,
            { ...args, expectedVersion: tctx.expectedVersion },
            tctx.ctx.now(),
          );
          return { ok: true, data: { id: res.id, version: res.version, invalidatedCourses: res.invalidatedCourses, unresolved: res.preview.unresolved } };
        },
      );
    } catch (err) {
      return wrapToolError(err);
    }
  },
};

const saveMonthlySummaryTool: BusinessToolDef<{ contentMd: string }> = {
  name: "save_monthly_summary",
  description: "保存起始期第 4 周结束时的月度总结（必须开头带免责声明并通过红线校验）。",
  parameters: z.object({ contentMd: z.string().min(1) }),
  async execute(args, tctx) {
    try {
      const pid = requireBoundProfileId(tctx);
      const db = tctx.ctx.getDb();
      assertProfileAccess(db, tctx.actor, pid, "manage");
      const res = saveDocumentOp(
        db,
        tctx.ctx.templates.current(),
        tctx.actor,
        pid,
        { docType: "monthly_summary", title: "月度总结", contentMd: args.contentMd },
        tctx.ctx.now(),
      );
      return { ok: true, data: res };
    } catch (err) {
      return wrapToolError(err);
    }
  },
};

// ---------- 写入域 5：确定性生成个人计划单 ----------

const generatePlanSheetTool: BusinessToolDef<Record<string, never>> = {
  name: "generate_plan_sheet",
  description: "调用规则引擎确定性生成当前周个人计划单（含每日训练、有氧稳态/间歇、习惯达标线、下次评估与免责声明），严禁手写计划单。",
  parameters: z.object({}),
  async execute(_args, tctx) {
    try {
      const pid = requireBoundProfileId(tctx);
      const db = tctx.ctx.getDb();
      assertProfileAccess(db, tctx.actor, pid, "manage");
      const res = generatePlanSheetOp(db, tctx.ctx.templates.current(), tctx.actor, pid, undefined, tctx.ctx.now());
      return { ok: true, data: { id: res.id, file: res.file, version: res.version, excerpt: res.contentMd.slice(0, 1800) } };
    } catch (err) {
      return wrapToolError(err);
    }
  },
};

// ---------- 写入域 6：发布跟练课程（65+ 确认无摔倒时强制两阶段确认卡防模型代确认） ----------

const publishCourseTool: BusinessToolDef<{
  week: number;
  day: string;
  picks?: Record<string, string>;
  half?: boolean;
  confirmedNoFall?: boolean;
}> = {
  name: "publish_course",
  description: "按当前档案与训练单发布指定周次的跟练课程交付信封供手机端拉取。成人居家和纯徒手的 day 可传本周中文课名。65 岁以上传 confirmedNoFall: true 时必须走确认卡由本人/家人确认。",
  parameters: z.object({
    week: z.number().int().min(1).max(12),
    day: z.string().min(1).max(20),
    picks: z.record(z.string(), z.string()).optional(),
    half: z.boolean().optional(),
    confirmedNoFall: z.boolean().optional(),
  }),
  async execute(args, tctx) {
    try {
      const pid = requireBoundProfileId(tctx);
      const db = tctx.ctx.getDb();
      const meta = assertProfileAccess(db, tctx.actor, pid, "manage");
      const profile = JSON.parse(meta.profile_json) as Obj;
      const day = lessonDay(currentSegment(profile)?.product ?? profile.product, args.day);
      const isSeniorNoFall = profile.age === "a65" && args.confirmedNoFall === true;

      const commit = (): ToolExecutionResult => {
        const curDb = tctx.ctx.getDb();
        assertProfileAccess(curDb, tctx.actor, pid, "manage");
        const res = publishCourseOp(
          curDb,
          tctx.ctx.templates.current(),
          tctx.actor,
          pid,
          { ...args, day, expectedVersion: tctx.expectedVersion },
          tctx.ctx.now(),
        );
        return {
          ok: true,
          data: {
            courseRecordId: res.id,
            courseName: recordedTitle(res.envelope.course),
            declaration: res.envelope.declaration,
            follow: res.envelope.follow,
            notes: res.envelope.notes,
            checks: res.envelope.checks,
            warnings: res.warnings,
            // 阶段 9：一天拆成几部分的，每一部分的名称、照成品做的项（拆成几部分、要当天练完，照这个转告）
            ...(res.parts.length > 1
              ? { parts: res.parts.map((p) => ({ courseRecordId: p.id, courseName: recordedTitle(p.envelope.course), follow: p.envelope.follow, notes: p.envelope.notes })), partsNote: `这一天拆成 ${res.parts.length} 部分，要当天按顺序练完，算一次训练` }
              : {}),
          },
        };
      };

      if (!isSeniorNoFall) return commit();

      return stageOrCommit(
        tctx,
        this.name,
        pid,
        `确认 65 岁以上近期无摔倒/差点摔倒/头晕，并发布第 ${args.week} 周 ${args.day} 日课程`,
        args,
        () => ({
          expectedVersion: meta.version,
          summary: `请本人或家人确认近期未发生摔倒、差点摔倒或头晕，确认后发布第 ${args.week} 周 ${args.day} 日${args.half ? "（半量）" : ""}课程`,
          preview: {
            action: "publish_course_senior_no_fall",
            week: args.week,
            day: args.day,
            half: !!args.half,
            confirmedNoFall: true,
          },
        }),
        commit,
      );
    } catch (err) {
      return wrapToolError(err);
    }
  },
};

// ---------- 写入域 7：保存全家菜单（隔离本档案 household + 声明 + 红线） ----------

const saveMealPlanTool: BusinessToolDef<{ title: string; contentMd: string }> = {
  name: "save_meal_plan",
  description: "保存全家菜单。先看 get_profile_state 的 mealSharedOnly，为真时仅存共用菜名。核对 household、声明和各年龄段红线。",
  parameters: z.object({
    title: z.string().min(1).max(80).describe("菜单标题，如 第1周"),
    contentMd: z.string().min(1).describe("以养夏免责声明开头的完整 Markdown 菜单"),
  }),
  async execute(args, tctx) {
    try {
      const pid = requireBoundProfileId(tctx);
      const db = tctx.ctx.getDb();
      const meta = assertProfileAccess(db, tctx.actor, pid, "manage");
      const now = tctx.ctx.now();
      const templates = tctx.ctx.templates.current();
      // 先告知缺少的确认，避免提示改用同样无法保存的手写入口。真正落库时仍在锁内重核。
      assertConsent(db, templates, meta, "出课", "菜单");
      // 以写入时的本地条件为准。版本不一致不保存，不能沿用旧会话中可调整份量的结论。
      if (mealGuidance(JSON.parse(meta.profile_json), dateInZone(now, meta.timezone)).sharedOnly &&
          !isSharedMenu(args.title, args.contentMd, templates.readDoc("全家餐饮模板"))) {
        return { ok: false, code: "SHARED_MENU_ONLY",
          message: "个人份量暂不适用或依据不全，未保存。助手只能保存第四章示例中的共用菜名。要写其他内容，请在网页「饮食与模板 → 写菜单」核对后手动保存。" };
      }
      const res = saveDocumentOp(
        db, templates, tctx.actor, pid,
        { docType: "menu", title: args.title, contentMd: args.contentMd, expectedVersion: meta.version },
        now,
      );
      return { ok: true, data: res };
    } catch (err) {
      return wrapToolError(err);
    }
  },
};

// ---------- 写入域 8：归档已完成历史段（高危确认卡） ----------

const archiveSegmentTool: BusinessToolDef<{ segment: number }> = {
  name: "archive_segment",
  highRisk: true,
  description: "将已结束的历史段（段号必须小于当前段）归档。高危操作：对话中先校验并生成确认卡。",
  parameters: z.object({ segment: z.number().int().min(1) }),
  async execute(args, tctx) {
    try {
      const pid = requireBoundProfileId(tctx);
      return stageOrCommit(
        tctx,
        this.name,
        pid,
        `确认将第 ${args.segment} 段的课程、记录、复盘和评估归档至历史`,
        args,
        () => {
          const db = tctx.ctx.getDb();
          const meta = assertProfileAccess(db, tctx.actor, pid, "manage");
          const profile = JSON.parse(meta.profile_json) as Obj;
          const curSeg = currentSegment(profile)?.n ?? 1;
          if (args.segment < 1 || args.segment >= curSeg) {
            throw new AppError(422, "INVALID_ARCHIVE_SEGMENT", `只能归档小于当前第 ${curSeg} 段的历史段`);
          }
          checkArchiveWindow(db, meta, args.segment, tctx.ctx.now());
          return {
            expectedVersion: meta.version,
            summary: `确认将第 ${args.segment} 段（当前已进入第 ${curSeg} 段）的所有课程、记录、复盘与评估归档至历史`,
            preview: { action: "archive_segment", segment: args.segment, currentSegment: curSeg },
            warnings: [],
          };
        },
        () => {
          const db = tctx.ctx.getDb();
          assertProfileAccess(db, tctx.actor, pid, "manage");
          const res = archiveSegmentOp(
            db,
            tctx.ctx.templates.current(),
            tctx.actor,
            pid,
            args.segment,
            tctx.expectedVersion,
            tctx.ctx.now(),
          );
          return { ok: true, data: res };
        },
      );
    } catch (err) {
      return wrapToolError(err);
    }
  },
};

const searchMoves: BusinessToolDef<{ query: string }> = {
  name: "search_moves",
  description: "按当前成品查询动作名称、别名、位置和收录状态。只供查阅，不能据此替换动作、排课或加量。",
  readOnly: true,
  parameters: z.object({ query: z.string().trim().min(1).max(60) }),
  async execute(args, tctx) {
    try {
      const id = requireBoundProfileId(tctx);
      const db = tctx.ctx.getDb();
      assertProfileAccess(db, tctx.actor, id, "read_basic");
      const { bundle } = loadProfileState(db, id);
      const product = String(currentSegment(bundle.profile)?.product ?? bundle.profile.product ?? "");
      return { ok: true, data: { matches: queryExternalMoves(tctx.ctx.templates.current(), product, args.query) } };
    } catch (err) { return wrapToolError(err); }
  },
};

export const ALL_BUSINESS_TOOLS: BusinessToolDef<any>[] = [
  searchMoves,
  getProfileStateTool,
  getIntakeAndBedtimeTool,
  inspectAssessmentTool,
  readTemplateSectionTool,
  updateScreeningAndDoctorTool,
  updateProgressLogTool,
  updateConditionsAndChoicesTool,
  updateScheduleAndSegmentTool,
  inspectNextSegmentTool,
  openNextSegmentTool,
  updateBodyAndPlaybackTool,
  submitAssessmentTool,
  submitWeeklyReviewTool,
  saveMonthlySummaryTool,
  generatePlanSheetTool,
  publishCourseTool,
  saveMealPlanTool,
  archiveSegmentTool,
];

export const BUSINESS_TOOL_MAP = new Map<string, BusinessToolDef<any>>(
  ALL_BUSINESS_TOOLS.map((t) => [t.name, t]),
);
