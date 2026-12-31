// 只在当前网页管理会话中解释训练限制。不给客户端发核准凭据，写操作仍在各自的锁内重算。
import type { DatabaseSync } from "node:sqlite";
import {
  addDays,
  ageAt,
  assessRules,
  blockingGaps,
  buildAssessContext,
  cardioDecision,
  cardioDoctor,
  choiceGroups,
  consentIssues,
  currentSegment,
  cutCardio,
  dateInZone,
  dayRows,
  doctorNeed,
  exportProfileCourse,
  gap,
  generateProfileSheet,
  maxWeek,
  nextSegmentOptions,
  planDays,
  planType,
  preExportErrors,
  productInfo,
  profileDayState,
  severeObese,
  uncoveredChoiceGroups,
  type AssessContext,
  type Issue,
  type NextSegmentOptions,
  type SegmentEntry,
} from "@yangxia/course-core";
import type { ScheduleCheckItem as Item, ScheduleCheckResponse } from "../api/contracts.ts";
import { assertProfileAccess, minorAge, type AuthActor } from "../auth/permissions.ts";
import { loadProfileState } from "../db/bundle.ts";
import { AppError } from "../db/lock.ts";
import type { TemplatesSnapshot } from "../templates/manager.ts";
import { trainingReadiness } from "../templates/readiness.ts";
import { entryRequiredForCalendar } from "./calendar.ts";
import { assertNotWithdrawn, consentActor, consentContext, consentRecords } from "./consent-ops.ts";
import { dayConflicts } from "./day-ops.ts";
import { management } from "./management.ts";
import { inspectRepair } from "./entry-repair.ts";
import { auditProfileForMutation, isPreEntryOnboarding, type PublishCourseInput } from "./profile-ops.ts";
import { conflictStart, currentReview, pendingEndRepair } from "./review-history.ts";
import { crossSegmentReview } from "./cross-review.ts";

type Input = Partial<PublishCourseInput> & { expectedVersion: number; templateHash?: string; date?: string };
const both: Item["affects"] = ["plan", "publish"];
const manager = "档案管理人";
const verify = "核对未完成，请点排课中心的“刷新”重试。仍有问题，请部署者检查档案、配套模板和服务。";

function gapText(interruption: NonNullable<ReturnType<typeof gap>>) {
  // 起算日可能来自首段开始日期，也可能只有周复盘，不能将它当成一次真实练习的日期。
  return !interruption.fromStart
    ? `按练习或复盘记录，从 ${interruption.last} 起算已间隔 ${interruption.days} 天。`
    : `从 ${interruption.last} 开始至今已有 ${interruption.days} 天没有训练记录。`;
}

/** 有氧的保守安排与减脂台阶分开处理。提醒不挡普通计划和课程。 */
function cardioNotices(ctx: AssessContext, date: string, items: Item[]) {
  const p = ctx.profile;
  const weeks: SegmentEntry[] = p.segments;
  const current = weeks.at(-1)!;
  const info = productInfo(ctx.manifest, current.product)!;
  const rules = assessRules(ctx.rules);
  if (!rules || !["a18", "a40"].includes(info.age) || ageAt(p, date, rules.assess).age !== info.age) return;
  const notice = { level: "notice" as const, affects: [], role: manager };
  const step = cutCardio(ctx, weeks.length - 1);
  if (step?.doctor && !cardioDoctor(ctx, date, info.code).valid) {
    const weight = !!p.weightClear?.length;
    items.push({
      ...notice,
      code: weight ? "WEIGHT_CLEAR" : "CARDIO_CLEAR",
      target: "clearance",
      message: `减脂有氧本周照保持的量。只有医生明确同意${weight ? "按本计划减重" : "有氧加量"}后才登记对应的实际日期。`,
    });
  }
  const choice = cardioDecision(ctx.rules, p, info, current.n, current.week, ctx.reviewData, {
    severe: severeObese(ctx, current.start, info.code),
  });
  if (choice?.condition === "steady" && choice.reviewStart) {
    items.push({
      ...notice,
      code: "STEADY_CHECK",
      target: "review",
      start: choice.reviewStart,
      message: `本轮第 2 周（${choice.reviewStart} 起）的复盘缺稳态自查。核对前仍按稳态安排。`,
    });
  } else if (choice?.condition === "hypertension" || choice?.condition === "severe") {
    items.push({
      ...notice,
      code: "CARDIO_CONDITION",
      target: "conditions",
      message: choice.arrangement.why + "。如已核实，请在训练条件核对有氧原题。",
    });
  }
}

// 触发记录只是开段依据之一。末周仍可能先欠复盘、段末或周期末评估。
function nextTask(next: NextSegmentOptions, start: string): Pick<Item, "target" | "message" | "kind" | "reason" | "start"> {
  const pending = next.pendingAssessment;
  if (pending) {
    const name = pending.kind === "触发" ? `“${pending.reason}”触发` : pending.kind;
    return { ...pending, target: "assess", message: (next.status === "doctor" ? "先问医生，" : "") + `还需核对${name}评估。` };
  }
  if (next.status === "needReview") return { target: "review", start, message: `请先完成 ${start} 起的周复盘。` };
  if (next.status === "ready") return { target: "nextSegment", message: "请核对下一段选项。" };
  if (next.status === "wait" && next.waitUntil) return { target: null, message: `${addDays(next.waitUntil, -1)} 可回到“评估与复盘”核对，下一段最早 ${next.waitUntil} 开始。` };
  return { target: null, message: "请先处理其他限制，再重新核对下一段。" };
}

/** 只提示与当前训练周有关的后续步骤，不据此改变本周的放行。 */
function reviewNotices(ctx: AssessContext, date: string, items: Item[], getNext: () => NextSegmentOptions) {
  const review = currentReview(ctx, date);
  if (!review) return;
  const { current, saved, due, mastery } = review;
  const { start } = current;
  const notice = { level: "notice" as const, affects: [], role: manager, start };
  if (mastery?.mastery === "没做" && !mastery.symptoms && due) {
    items.push({
      ...notice,
      code: "MASTERY",
      target: "assess",
      kind: "培训",
      message: `${start} 起的培训周未见掌握评估。请据实核对，未做按未掌握处理。`,
    });
  }
  const next = saved && (current.week === maxWeek(current.phase, ctx.rules) || ctx.profile.age === "a06") ? getNext() : null;
  if (!next || next.status === "notFinished") {
    items.push({
      ...notice,
      code: saved ? "REVIEW_SAVED" : "REVIEW_DUE",
      target: "review",
      message: `${start} 起的第 ${current.week} 周${saved ? "复盘已保存，尚未安排下一周。" : "还没复盘。先同步所有设备，核对这一周的记录。"}`,
    });
    return;
  }
  const task = nextTask(next, start);
  items.push({
    ...notice,
    ...task,
    code: next.pendingAssessment ? "END_ASSESSMENT" : "NEXT_SEGMENT",
    ...(next.status === "doctor" ? { level: "stop" } : {}),
    message: `${start} 起的复盘已保存。${task.message}`,
  });
}

export function checkSchedule(
  db: DatabaseSync,
  t: TemplatesSnapshot,
  actor: AuthActor,
  id: string,
  input: Input,
  now: Date,
): ScheduleCheckResponse {
  if (actor.sessionKind !== "web") throw new AppError(403, "FORBIDDEN", "请在有管理权限的网页账号核对排课");
  const meta = assertProfileAccess(db, actor, id, "manage");
  assertNotWithdrawn(meta);
  const date = dateInZone(now, meta.timezone);
  if (
    meta.version !== input.expectedVersion ||
    (input.templateHash && input.templateHash !== t.templateHash) ||
    (input.date && input.date !== date)
  )
    throw new AppError(409, "VERSION_CONFLICT", "档案、模板或日期已变，请刷新后重新核对排课选项。");
  const items: Item[] = [];
  const result: ScheduleCheckResponse = {
    profileId: id,
    version: meta.version,
    templateHash: t.templateHash,
    date,
    plan: "unchecked",
    publish: "unchecked",
    items,
  };
  const block = (code: string, target: Item["target"], message: string, details: Partial<Item> = {}) => {
    const item: Item = { code, target, message, affects: both, level: "block", role: manager, ...details };
    items.push(item);
    for (const op of item.affects) result[op] = "blocked";
  };
  const unverified = (affects: Item["affects"]) =>
    items.push({
      code: "UNVERIFIED",
      affects,
      level: "notice",
      role: manager,
      target: null,
      message: verify,
    });

  // 训练告知按同一收集范围和角色核对，不要求菜单告知或仅模型渠道更新。
  const context = consentContext(db, t, meta);
  const records = consentRecords(db, id);
  const gaps = blockingGaps(records, context, "出课");
  for (const { by, kind, status } of gaps.sort((a, b) => Number(a.kind === "风险告知") - Number(b.kind === "风险告知"))) {
    const action = consentActor(actor, meta, by, true);
    const label = kind === "健康信息" ? kind : "训练安全须知";
    const together = !("error" in action) && action.via === "网页·当面";
    block(
      "CONSENT_REQUIRED",
      "error" in action ? null : "consent",
      `请${by}亲自阅读并${status === "缺" ? "确认" : "重新确认"}《${label}》。${together ? "当面办理须本人在场。" : ""}`,
      { kind, by, role: by },
    );
  }
  if (consentIssues(records, context, "出课").some((i) => i.code === "CONSENT_NO_SECTION"))
    block("CONSENT_NO_SECTION", null, "成品缺少训练安全须知，请部署者核对配套模板。", { role: "部署者" });

  const state = loadProfileState(db, id, { now });
  const { bundle } = state;
  const unverifiedReturn = bundle.extraIssues?.find(i => i.code === "RESUME_EVIDENCE");
  if (unverifiedReturn) {
    block("RESUME_EVIDENCE","review",unverifiedReturn.message + " 请核对原评估和复盘历史，仍有问题请提供问题编号 RESUME_EVIDENCE 给维护人。");
    return result;
  }
  const endRepair = pendingEndRepair(db, state, t, now);
  if (endRepair) block("PROFILE_CONFLICT", "review", endRepair.start + " 起的复盘已保存。" +
      (endRepair.canRepair ? "请核对段末结论，无需重填。" : endRepair.message), { start:endRepair.start });
  if (bundle.calendar?.paused && !entryRequiredForCalendar(db, state)) {
    block("PLAN_PAUSED",null,"计划已暂停，请先到周课表核对恢复条件。");
    return result;
  }
  const p = bundle.profile;
  const seg = currentSegment(p);
  const info = seg && productInfo(t.manifest, seg.product);
  const child = meta.age === "a06";
  const product = seg && t.plans?.products[seg.product];
  if (!seg || !info || !t.plans || !t.rules || !assessRules(t.rules) || (!child && !product)) {
    unverified(both);
    return result;
  }

  const ctx = buildAssessContext(bundle, t, { now });
  const pre = preExportErrors(bundle, t, { now });
  const has = (code: string) => pre.some((x) => x.code === code);
  const requires = (key: Issue["requirement"]) => pre.some((x) => x.requirement === key);
  const pendingFirst = has("ENTRY_ASSESSMENT_MISSING");
  const repair =
    (pendingFirst || requires("annual") || requires("rescreen")) && ["a18", "a40"].includes(meta.age ?? "")
      ? inspectRepair(db, meta, t, now, actor.userId)
      : undefined;
  const missingEntry = pendingFirst || !!(repair?.existingEntry && !repair.complete);
  const preEntry = missingEntry && isPreEntryOnboarding(bundle);
  const weekStart = p.segments.at(-1).start;
  let next: NextSegmentOptions | undefined;
  const getNext = () => (next ??= nextSegmentOptions(bundle, t, { now, audit: (b) => auditProfileForMutation(b, t, now) }));
  const day = profileDayState(bundle, t, date);
  const doctor = doctorNeed(ctx);
  const interruption = !child && gap(ctx, info.code, date);
  const senior = meta.age === "a65";
  const self = child ? "监护人" : "本人";
  const stop = { level: "stop" as const };
  const publish: Item["affects"] = ["publish"];

  if (day.blocked) {
    items.unshift({
      ...stop,
      code: "DAY_STOP",
      role: self,
      affects: [],
      target: null,
      message: "今天仍有开练限制，请按手机上的当天要求处理。发课或登记日期都不会解除当天限制。",
    });
  }
  if (has("NOT_COVERED")) {
    items.unshift({
      ...stop,
      code: "NOT_COVERED",
      role: self,
      affects: both,
      target: null,
      message: "当前情况不在这份计划的适用范围内。不要按本计划练习或测试，医生同意也不能解除这项限制。",
    });
    result.plan = result.publish = "blocked";
    return result;
  }

  // 只有核清原档的联办才能共同解决年度和入门，两份独立的普通评估页都不能单交。
  if (missingEntry && repair?.annual && (repair.eligible || repair.needsScreening)) {
    if (items.some((i) => i.affects.length)) return result;
    if (repair.needsScreening) {
      block(
        "SCREENING_REQUIRED",
        "screening",
        repair.missingScreening
          ? "原筛查还有题目需要核对，保存后回原档一起补办入门和年度复评。"
          : "原筛查已到期，请先重新核对。保存后回原档一起补办两项，不用另交年度复评。",
        { role: self, reason: repair.missingScreening ? "补题" : "重筛" },
      );
    } else {
      const label = repair.hasProgress ? "继续补办" : "补办入门和年度复评";
      block(
        "ENTRY_ASSESSMENT_MISSING",
        "entry",
        "原档没有入门记录，年度复评也还没完成。有效资料会保留，年度复评不用另做运动测试。请先在网页办理，再登录或绑定手机。" +
          (!doctor.ok ? "本次仍需核对医生意见，暂不测试或训练。" : ""),
        { role: self, kind: "入门", reason: label, ...(!doctor.ok ? stop : {}) },
      );
    }
    return result;
  }

  if (has("DAY_PENDING")) block("DAY_PENDING", "phone", "请本人同步手机，补完之前的安全核对后再同步。", { role: self, ...stop });
  if (has("DAY_CONFLICT")) {
    for (const { date: start } of dayConflicts(db, id, meta.version, meta.timezone)) {
      const repeated = (bundle.dayEvents ?? []).filter(e => e.date === start && "courseRecordId" in e && e.courseRecordId).length > 1;
      block("DAY_CONFLICT", "day", `${start} ${repeated ? "有多份开练记录" : "有练习记录待核对"}。请先同步所有设备，再和本人核对当天记录。`, { start });
    }
  }
  if (has("DAY_MEDICAL"))
    block(
      "DAY_MEDICAL",
      "day",
      "先停练并问医生。同步所有设备后，仅在明确同意恢复且涵盖这次全部待办时，才核对和登记实际日期。",
      stop,
    );
  const fallScreen = has("DAY_FALL_RESCREEN") || has("FALL_SCREENING_REQUIRED");
  if (fallScreen)
    block(
      has("DAY_FALL_RESCREEN") ? "DAY_FALL" : "FALL_SCREENING_REQUIRED",
      "screening",
      "先停练并问医生，核对摔倒情况和原筛查题。发生摔倒后须按要求做正式跌倒风险评估。" +
        (has("DAY_FALL_RESCREEN") ? "保存筛查后，再核对摔倒触发评估与手机报告。" : ""),
      { ...stop, reason: has("screening_missing") ? "补题" : "重筛" },
    );
  else if (has("DAY_FALL"))
    block(
      "DAY_FALL",
      "assess",
      "摔倒后先停练并问医生，按实际发生日核对筛查和摔倒触发评估。已有对应评估时直接核对并关联手机报告，无需重做。",
      { ...stop, kind: "触发", reason: "摔倒" },
    );
  if (has("DAY_SENIOR_RECOVERY")) {
    if (fallScreen || has("DAY_FALL") || has("DAY_MEDICAL") || has("DAY_PENDING") || has("DAY_CONFLICT")) {
      block("DAY_SENIOR_RECOVERY", null, "病后先停练并问医生。完成前面的核对后，再核实病后恢复要求和回起始期的安排。", stop);
    } else {
      const { target, message, ...fields } = nextTask(getNext(), weekStart);
      block(
        "DAY_SENIOR_RECOVERY",
        target,
        "病后先停练，按要求回起始期第 1 周。" + message + (fields.reason === "生病住院" ? "请逐条核对并关联手机报告。" : ""),
        { ...stop, ...fields },
      );
    }
  }

  if (!(missingEntry && repair?.annual) && (requires("age") || requires("agePrereqs"))) {
    const guardian = minorAge(meta.age);
    block(
      "CHANGE_PLAN",
      guardian && actor.userId !== meta.owner_user_id ? null : "changePlan",
      requires("age")
        ? "已满 65 岁，请停用原课程，核对已做内容和周复盘，按现年龄段换版并重新筛查、先问医生。"
        : "已满 40 岁，请先从换版入口核对体检和血压前提，再按轮次边界换版。",
      { ...stop, role: guardian ? "登记监护人" : manager },
    );
  }
  if (!(missingEntry && repair?.annual) && !fallScreen && (has("screening_missing") || requires("rescreen")))
    block(
      "SCREENING_REQUIRED",
      "screening",
      requires("changeScreen")
        ? "身体情况有变化，请暂停训练，按本人成品重新核对全部筛查题和本次所需医生意见。"
        : requires("rescreen")
        ? "筛查已到期。请重新核对全部原题，保存后再核对满一年触发评估。"
        : "筛查还有待核对的原题。请本人逐项核对并保存本次筛查。",
      { role: self, reason: has("screening_missing") ? "补题" : "重筛" },
    );
  if (requires("gapScreen") && !requires("rescreen") && !has("screening_missing")) {
    block("SCREENING_REQUIRED", "screening", pre.find(i => i.requirement === "gapScreen")!.message,
      { role: meta.age === "a13" ? "本人和家长" : self, reason: "重筛" });
  }
  if (requires("changeScreen") && !has("screening_missing") && !requires("rescreen") && !fallScreen)
    block("SCREENING_REQUIRED", "screening", pre.find(i => i.requirement === "changeScreen")!.message,
      { ...stop, role: meta.age === "a13" ? "本人和家长" : self, reason: "重筛" });
  if (requires("changeAssessment"))
    block("BODY_CHANGE_REQUIRED", "assess", pre.find(i => i.requirement === "changeAssessment")!.message,
      { ...stop, kind: "触发", reason: "身体变化" });
  if (has("FALL_FORMAL_REQUIRED"))
    block("FALL_FORMAL_REQUIRED", null, "先到医院或社区卫生服务中心做摔倒后的正式跌倒风险评估，并核对医生意见。", {
      ...stop,
      role: self,
    });
  if (!(missingEntry && repair?.annual) && (!doctor.ok || has("DOCTOR_SYNC")))
    block(
      "DOCTOR_REQUIRED",
      "doctor",
      (doctor.stale ? "原医生意见早于本次需要核对的情况。" : "尚未核实医生同意按这份计划练习。") +
        "先不要练习或做运动测试。只有明确同意且涵盖本次情况时，才登记实际日期。",
      stop,
    );

  // 加项意见只能按时间追加。新取得的意见不能追认历史，其他前提未核清也不引导补登。
  if (has("ADD_CLEAR_REQUIRED")) {
    const editable =
      senior &&
      ageAt(p, date, assessRules(t.rules)!.assess).age === "a65" &&
      !items.length &&
      !meta.has_conflict &&
      pre.length === 1;
    const panel = editable ? management(db, t, meta, now) : null;
    for (const issue of pre.filter((x) => x.code === "ADD_CLEAR_REQUIRED")) {
      const change = issue.addOnIndex === undefined ? null : p.addOnLog?.[issue.addOnIndex];
      const item = panel?.items.find((x) => x.id === change?.item);
      const latest = panel?.latest.addClear?.date;
      const canAppend = item && change.date <= date && (!latest || latest <= change.date);
      block(
        "ADD_CLEAR",
        canAppend ? "clearance" : null,
        `${change?.date ?? "原记录"} 的加项${item ? "“" + item.label + "”" : ""}缺少当时有效的专项医生意见。请暂停并核对原记录。` +
          (canAppend
            ? "仅在加项前确已获准且可以按时间顺序追加时，登记实际日期和获准项目。"
            : "目前不能从这里补登，请保留原记录并由档案管理人核对。") +
          "后来取得的意见不能追认过去的加项。",
        stop,
      );
    }
  }

  if (missingEntry) {
    const adult = meta.age === "a18" || meta.age === "a40";
    const reason = repair?.reason;
    const deviceHelp = repair?.blockedReason === "devices" && !items.some((i) => i.target === "consent");
    const viewHistory = repair?.historyTarget && !items.some((i) => i.target === "consent");
    const prior = items.some((i) => i.level === "stop" || i.affects.length);
    const unavailable = repair?.annual && (!doctor.ok || has("DOCTOR_SYNC") || requires("age") || requires("agePrereqs"));
    const action = p.startDate !== date ? "重新确定首次开始日" : "继续入门评估";
    block(
      "ENTRY_ASSESSMENT_MISSING",
      deviceHelp || viewHistory ? "entry" : prior || reason ? null : adult ? "entry" : "assess",
      (unavailable ? "先暂停训练和测试。" + (!doctor.ok || has("DOCTOR_SYNC") ? "还需核实本次适用的医生意见。" : "") : "") +
        (repair?.existingEntry ? "" : "还没有符合首次开始日期的入门评估。") +
        (reason ||
          (prior
            ? "请先处理前置事项，暂不做运动测试。"
            : adult
              ? `请在档案设置选择“${action}”，先核对测试前提。`
              : "请先核对前提，再按适用要求填写入门评估。")),
      {
        kind: "入门",
        role: self,
        ...(unavailable ? stop : {}),
        ...(viewHistory
          ? { reason: "查看原记录", historyTarget: repair.historyTarget }
          : deviceHelp
            ? { reason: "查看如何核对设备" }
            : adult && !prior && !reason
              ? { reason: action }
              : {}),
      },
    );
  }
  if (has("ENTRY_NOT_STARTED") && !has("ENTRY_ASSESSMENT_MISSING"))
    block("ENTRY_NOT_STARTED", null, "请到档案当地开始日再核对首次开始日期。");
  if (requires("annual") && !missingEntry)
    block("ANNUAL_REVIEW", "assess", "重筛后还需完成满一年触发评估。", { kind: "触发", reason: "满一年" });
  if (requires("fallReview"))
    block("FALL_REVIEW", "assess", "跌倒风险自查到期。请先核对医生意见和家人陪同要求。", {
      ...stop,
      kind: "触发",
      reason: "跌倒自查到期",
    });
  if (interruption && !preEntry && (requires("gap") || requires("restart"))) {
    if (missingEntry || fallScreen) {
      block("INTERRUPTION", null, gapText(interruption) + "中断限制仍有效，请先处理入门或筛查前提，再核对后续安排。");
    } else if (requires("restart")) {
      const status = getNext();
      const { target, message, ...fields } = nextTask(status, weekStart);
      block("INTERRUPTION", target, gapText(interruption) + "按规定回起始期。" + message, {
        ...fields,
        ...(status.status === "doctor" ? stop : {}),
      });
    } else {
      block("INTERRUPTION", "assess", gapText(interruption) + "先做中断触发评估，半量也不能替代。", {
        kind: "触发",
        reason: "中断",
      });
    }
  }
  if (meta.has_conflict && !endRepair) {
    const start = conflictStart(db, state, now);
    const original = (p.segments as SegmentEntry[]).find(s=>s.start===start);
    const cross = original && crossSegmentReview(db,meta,bundle,t,now,original,start);
    block(
      "PROFILE_CONFLICT",
      "review",
      cross && original ? `第 ${original.n} 段第 ${original.week} 周（${start} 起）` +
        (cross.corrected ? "复盘更正已保存，段末结论仍需核对。" :
          (cross.reportDate ? `${cross.reportDate} 的不适记录已收到。` : "")+"请先同步所有手机，再核对原周复盘。") +
        (cross.blocked ? cross.message : "请预览对下一段的影响。") :
        `练习记录与复盘或进度有冲突，请先同步所有设备，再核对${start ? start + " 起的" : ""}复盘和进度依据。`,
      { start, affects: publish },
    );
  }
  const weeks = new Set<string>();
  for (const issue of pre) {
    const start = issue.reviewStart;
    if (!start || weeks.has(start) || !p.segments.some((s: SegmentEntry) => s.start === start)) continue;
    weeks.add(start);
    if (issue.code === "PROGRESS_GAP_EVIDENCE") {
      block(issue.code,"review",issue.message + " 在「周复盘与个人进度」核对相应日期。请勿改写实练日期或原周次数。",{start});
      continue;
    }
    const missing = issue.code === "REVIEW_MISSING";
    block(
      missing ? "REVIEW_MISSING" : "REVIEW_CONFLICT",
      "review",
      `${start} 起的训练周${missing ? "缺周复盘，请按该周实际记录补齐。" : "记录与复盘或进度依据不符，请同步后核对。"}`,
      { start },
    );
  }
  if (pre.length) {
    const known = new Set([
      ...(endRepair ? ["CONCLUSION_MISMATCH"] : []),
      "DAY_PENDING",
      "DAY_CONFLICT",
      "DAY_MEDICAL",
      "DAY_FALL",
      "DAY_FALL_RESCREEN",
      "FALL_SCREENING_REQUIRED",
      "DAY_SENIOR_RECOVERY",
      "screening_missing",
      "FALL_FORMAL_REQUIRED",
      "ADD_CLEAR_REQUIRED",
      "DOCTOR_STALE",
      "DOCTOR_SYNC",
      "ENTRY_ASSESSMENT_MISSING",
      "ENTRY_NOT_STARTED",
    ]);
    if (
      pre.some((x) => !x.requirement && !known.has(x.code ?? "") && !weeks.has(x.reviewStart ?? "")) ||
      !items.some((x) => x.affects.includes("plan"))
    ) {
      block("OTHER_RESTRICTION", null, "档案还有未核实的限制。请先核对原始资料，刷新后仍有问题请部署者协助核对。");
    }
  }

  if (child) block("PARENT_GUIDE", null, "这份家长版按成品原文阅读，没有跟练课程。", { role: "监护人", affects: publish });
  else if (!trainingReadiness(t, seg.product))
    block("READINESS_UNAVAILABLE", null, "缺少配套练前规则，请部署者更新模板。", { role: "部署者", affects: publish });
  else if (senior && !input.confirmedNoFall)
    block(
      "CONFIRM_NO_FALL_REQUIRED",
      "noFall",
      "请本人或家人先核对近期有无摔倒、差点摔倒或头晕。有这些情况先按成品处理，不能靠勾选继续。",
      { role: "本人或家人", affects: publish },
    );
  if (missingEntry) {
    // 未完成入门时，其他评估提交会被整档核对拒绝。已有历史的旧档也不能通过普通设置或补复盘绕过。
    for (const item of items) {
      if (
        repair?.annual &&
        !repair.eligible &&
        ["screening", "changePlan", "doctor", "assess", "review"].includes(item.target ?? "")
      )
        item.target = null;
      if (
        (item.target === "assess" && item.kind !== "入门") ||
        item.target === "nextSegment" ||
        item.code === "REVIEW_MISSING" ||
        (!preEntry && (item.target === "doctor" || item.target === "screening"))
      )
        item.target = null;
    }
  }
  if (result.plan === "blocked") return result;

  const finish = () => {
    reviewNotices(ctx, date, items, getNext);
    cardioNotices(ctx, date, items);
    return result;
  };
  const plans = t.plans;
  const rules = t.rules;
  const equipment = (op: "plan" | "publish", issues: Issue[]) => {
    if (!product || !issues.some((i) => i.path.endsWith("profile.choices"))) return false;
    // 只列实际用到的器材组。计划单检查整周，发布只看选中日，条件按当周训练单取一侧。
    const week = op === "plan" ? seg.week : (input.week ?? seg.week);
    const days = op === "plan" ? planDays(product, planType(seg), week) : [input.day!];
    const rows = days.flatMap((d) => dayRows(product, rules, p, planType(seg), week, d));
    const groups = choiceGroups({ ...plans, products: { [seg.product]: { ...product, rows } } }, t.manifest, seg.product);
    const missing = uncoveredChoiceGroups(groups, p.choices ?? []);
    if (!missing.length) return false;
    const names = missing.map((g) => g.options.map((o) => o.name).join("、")).join("；");
    block("EQUIPMENT_CHOICES_REQUIRED", "choices", `请核对能用的器材，按实际情况从每组选择。待核对的选项有${names}。`, {
      affects: [op],
    });
    return true;
  };
  try {
    const sheet = generateProfileSheet(bundle, t, { now });
    if (sheet.text && sheet.file && !sheet.issues.some((i) => i.level === "error")) result.plan = "checked";
    else if (!equipment("plan", sheet.issues))
      block("PLAN_FAILED", null, "尚未核实计划单生成失败的具体原因，请刷新后重试或请部署者核对。", { affects: ["plan"] });
  } catch {
    unverified(["plan"]);
  }
  if (result.publish === "blocked" || !product) return finish();

  const { day: chosen, week = seg.week, picks, half } = input;
  if (chosen && bundle.resumeWeekStarts?.includes(weekStart)) {
    block("RETURN_TRAINING_REQUIRED",null,seg.week === 4 ? "原周已结束，请先核对段末和下一段。" :
      "原周已过期，请在排课中心选择“恢复训练”，接续后再发布。",{start:weekStart,affects:publish});
    return finish();
  }
  const available = planDays(product, planType(seg), week);
  if (!chosen || !available.includes(chosen)) {
    if (!available.length) block("NO_DAY", null, "这一周没有安排可发布的训练日。", { affects: publish });
    else
      items.push({
        code: "SELECT_DAY",
        role: manager,
        target: null,
        level: "notice",
        affects: publish,
        message: "请先核对训练日。",
      });
    return finish();
  }
  try {
    const selection = { week, day: chosen, half, picks, now };
    const afterGap = interruption && interruption.days > interruption.remindDays;
    const mandatory = day.recoveries.length > 0 || (afterGap && interruption.long);
    // 只有同一选项按半量完整导出通过，才提示可选半量。这里不改选择，也不写入结果。
    const trial = exportProfileCourse(bundle, t, !half && mandatory ? { ...selection, half: true } : selection);
    if (trial.issues.some((i) => i.level === "error")) {
      if (!equipment("publish", trial.issues))
        block("COURSE_FAILED", null, "本次课程未通过完整核对，请刷新后核对训练日及轮换选项。仍有问题请部署者协助核对。", {
          affects: publish,
        });
    } else if (!trial.course || !trial.envelope) {
      block("TEXT_ONLY", null, "所选训练日只有原文安排，没有可发布的跟练动作。", { affects: publish });
    } else if (!half && mandatory) {
      const why = day.recoveries.length ? "病后首次练习请先按原文核对恢复条件。" : interruption ? gapText(interruption) : "";
      block("HALF_REQUIRED", "half", why + "本次只能发布半量课，仍须遵守手机上的所有开练限制。", { affects: publish });
    } else {
      result.publish = "checked";
      if (!half && afterGap && interruption)
        items.push({
          code: "HALF_REMINDER",
          level: "notice",
          affects: publish,
          target: "half",
          role: manager,
          message: gapText(interruption) + "照成品，回来第一次只做一半的量。请核对半量课选项。",
        });
    }
  } catch {
    unverified(publish);
  }
  return finish();
}
