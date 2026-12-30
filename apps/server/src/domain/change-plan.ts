// 换版时新角色、筛查、触发评估和新段相互依赖。预览与写入共用计算，任何一步失败都不改档案。
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  addDays, ageAt, annualFrom, assessRules, assessmentForm, bedtimeFor, bedtimeNote, buildAssessmentRecord, buildAssessContext, checkProfileWithTemplates, doctorNeed, profileDayState,
  dateInZone, entryDayNotice, entryTestBlock, evaluateAssessment, missingFields, nextSegmentOptions, openNextSegment, productInfo,
  bodyChangeIssue, reviewedChanges, choiceGroups, screeningFor, type AssessmentForm, type ProfileBundle,
} from "@yangxia/course-core";
import { assertGuardianIfMinor, minorAge, type AuthActor } from "../auth/permissions.ts";
import type { ServerContext } from "../context.ts";
import { issueProof, readProof } from "./entry-receipts.ts";
import { assertExistingMember, assertSubjectAvailable } from "./membership.ts";
import type { TemplatesSnapshot } from "../templates/manager.ts";
import { AppError, withProfileLock, type ProfileRowMeta } from "../db/lock.ts";
import { loadProfileState } from "../db/bundle.ts";
import { writeAuditLog } from "../db/audit.ts";
import { newId } from "../crypto/tokens.ts";
import { assertConsent, assertNotWithdrawn, insertConsentInTx, mobileConsent, type ConfirmInput } from "./consent-ops.ts";
import { addedHealthCondition, checkEquipmentChoices, auditProfileForMutation, checkBeforeAdvance, invalidateAffectedCoursesInTx, retainConditionHistory, uniqueAssessmentPath } from "./profile-ops.ts";
import { retainAssessmentFlags } from "../db/end-history.ts";

type Obj = Record<string, any>;
function invalid(message: string): never { throw new AppError(422, "CHANGE_PLAN", message); }

function targets(t: TemplatesSnapshot, meta: ProfileRowMeta, now: Date) {
  assertNotWithdrawn(meta);
  const before = JSON.parse(meta.profile_json) as Obj;
  const today = dateInZone(now, meta.timezone);
  const ar = assessRules(t.rules);
  const current = productInfo(t.manifest, meta.product ?? "");
  if (!ar || !current) return invalid("先核对原成品和模板");
  const at = ageAt(before, today, ar.assess);
  // 高中毕业时可能还没有出生月。先看目标角色告知，补记年月后再核实是否满 18 岁。
  const needsBirth = meta.age === "a13" && !before.birth && at.graduated === true;
  const age = needsBirth ? "a18" : at.age;
  if (meta.adult_pending && age !== "a18") return invalid("请核对成年换版日期");
  if (!age) return invalid(at.problem ?? "无法推算年龄段");
  if (meta.age === "a13" && age === "a18" && !meta.adult_pending) {
    return invalid("请先在家庭与档案完成成年交接，由本人接收后再换版。原记录和限制会保留。");
  }
  const products = t.manifest.products.filter(p => {
    const info = productInfo(t.manifest, p.name);
    return info?.age === age && info.phase === "起始" && info.code !== current.code;
  }).map(p => p.name);
  return { before, today, age, needsBirth, products, ar };
}

function target(t: TemplatesSnapshot, meta: ProfileRowMeta, now: Date, product: string) {
  const base = targets(t, meta, now);
  if (!base.products.includes(product)) return invalid("请选择今天适用的另一份起始期成品");
  // 只用于告知版本和角色推算，不修改当前档案，更不能用未来的确认解开撤回。
  const nextMeta = { ...meta, age: base.age, product, profile_json: JSON.stringify({ product }) };
  return { ...base, nextMeta, crossing: base.age !== meta.age };
}

export function changeNotice(db: DatabaseSync, t: TemplatesSnapshot, actor: AuthActor, meta: ProfileRowMeta, now: Date, product?: string) {
  const { products, today } = targets(t, meta, now);
  const base = { profileId: meta.id, version: meta.version, products, today };
  if (!product) return base;
  const { nextMeta } = target(t, meta, now, product);
  const { status } = mobileConsent(db, t, actor, nextMeta, { allNotices: true });
  // 按健康、风险顺序逐条展示。手机等监护人完成前不请求本人代答。
  const missing = (kind: string) => status.items.find(i => i.kind === kind &&
    (i.status !== "齐" || (kind === "健康信息" && i.needsHealthUpdate)));
  const need = missing("健康信息") ?? missing("风险告知");
  const notice = need && status.notices.find(n => n.kind === need.kind && n.audience === need.by);
  if (need && !notice) return invalid("找不到新成品的告知全文，请核对模板");
  return {
    ...base, product, age: nextMeta.age, need: need && {
      kind: need.kind, by: need.by, canConfirm: need.canConfirm, inPerson: need.needInPerson === true, why: need.why ?? need.message, notice: need.canConfirm ? notice : undefined,
    }
  };
}

export function confirmChange(db: DatabaseSync, t: TemplatesSnapshot, actor: AuthActor, id: string, now: Date,
  version: number, product: string, input: ConfirmInput) {
  return withProfileLock(db, id, version, meta => {
    const shown = changeNotice(db, t, actor, meta, now, product);
    const need = "need" in shown ? shown.need : null;
    if (!need || need.by !== input.by || need.kind !== input.kind || input.scope === "菜单")
      throw new AppError(409, "CONSENT_CHANGED", "待确认事项已变化，请重新查看");
    const { nextMeta } = target(t, meta, now, product);
    insertConsentInTx(db, t, actor, nextMeta, { ...input, scope: "训练" }, now);
    return changeNotice(db, t, actor, meta, now, product);
  });
}

const targetKeys = { product: z.string().min(1), expectedVersion: z.number().int().positive() };
export const ChangeTarget = z.object(targetKeys);
export const ChangeDraft = z.object({
  ...targetKeys, asOf: z.iso.date(), birth: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional(),
  wake: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(), walk: z.number().int().positive().optional(),
  answers: z.record(z.string(), z.enum(["是", "否"])), screenDate: z.iso.date().optional(), doctorDate: z.iso.date().optional(),
  choices: z.array(z.string().max(60)).max(20).optional(),
  conditions: z.record(z.string(), z.boolean()), prereqs: z.record(z.string(), z.boolean()).optional(),
  ticket: z.string().max(200).optional(), dayChecked: z.boolean().optional(),
}).strict();
export const ChangeSubmit = ChangeDraft.extend({
  values: z.record(z.string(), z.unknown()), commit: z.boolean(), trainingChoice: z.boolean().optional(), outsideExamWeek: z.boolean().optional(),
});

export function changeQuestions(db: DatabaseSync, t: TemplatesSnapshot, meta: ProfileRowMeta, now: Date, product: string) {
  const { nextMeta, crossing, age, needsBirth, today, before, ar } = target(t, meta, now, product);
  if (!meta.adult_pending) assertConsent(db, t, meta, "出课");
  assertConsent(db, t, nextMeta, "出课");
  const code = productInfo(t.manifest, product)!.code;
  const conditions = Object.entries(t.rules?.conditions ?? {}).filter(([, c]) => c.products.includes(code))
    .map(([name, c]) => ({ name, ask: c.ask, note: c.note }));
  const last = before.segments.at(-1);
  const preliminary = age === "a40" && crossing && last.phase === "稳定" && (last.week % 4 !== 0 || today < addDays(last.start, 7));
  const prereqs = ar.assess.prereqs.filter(x => x.products.includes(code));
  const due = crossing && !preliminary && annualFrom(before, t.manifest, t.rules, today);
  const annual = !!due && !loadProfileState(db, meta.id).bundle.assessments.some(a => a.raw.kind === "触发" && a.raw.reasons?.includes("满一年") && a.raw.date >= due && a.raw.date <= today);
  if (!t.plans?.products[product]) return invalid("缺少新成品训练单，请先核对模板");
  const groups = preliminary ? [] : choiceGroups(t.plans, t.manifest, product);
  return { today, age, crossing, annual, preliminary, prereqs, needsBirth, conditions, groups, items: crossing && !preliminary ? screeningFor(t.manifest, age)?.items ?? [] : [] };
}

function prepare(db: DatabaseSync, t: TemplatesSnapshot, meta: ProfileRowMeta, now: Date, d: z.infer<typeof ChangeDraft>) {
  const { before, ar } = target(t, meta, now, d.product);
  const q = changeQuestions(db, t, meta, now, d.product);
  // 成年交接后只有本人可办理新年龄段的完整筛查，不再有旧档案的监护人补筛入口。
  const adultScreen = meta.adult_pending && q.crossing && !q.preliminary && q.age === "a18" && d.screenDate === q.today;
  if (before.screening?.recheckPending && !adultScreen)
    return invalid("已报告身体变化，请先完整重筛。成年交接后请本人在换版时按今天的日期重新核对全部筛查题。");
  if (!q.crossing && addedHealthCondition(before, d.conditions))
    return invalid("请先在家庭与档案核对新增的训练条件和身体变化，再返回换场地。");
  if (d.asOf !== q.today) return invalid("已跨日，请重新核对今天的筛查、告知和开段条件");
  let p: Obj = { ...before, age: q.age, wake: d.wake, venue: t.manifest.products.find(x => x.name === d.product)!.venue };
  if (q.crossing && p.household?.length) p.householdNeedsReview = true;
  if (q.needsBirth) p.birth = d.birth;
  else if (d.birth) return invalid("本次无需补出生年月");
  const at = ageAt(p, q.today, ar.assess);
  if (at.age !== q.age || !at.stage) return invalid("今天还不能换到该年龄段，请核对入学年份和出生年月");
  const last = before.segments.at(-1);
  if (!q.preliminary && q.crossing && q.age !== "a65" && last.week % 4 !== 0) return invalid("请在这一段或这一轮满四周后跨年龄换版");
  p.stage = at.stage;
  p.bedtime = d.wake && bedtimeFor(t.manifest, p.stage, d.wake);
  if (!q.preliminary && !p.bedtime) return invalid("请核对起床时间");
  const prereqs = d.prereqs ?? {};
  if (Object.keys(prereqs).length !== q.prereqs.length || q.prereqs.some(x => typeof prereqs[x.id] !== "boolean")) return invalid("请逐项核对开工前提");
  if (Object.keys(d.conditions).some(name => !q.conditions.some(x => x.name === name))) return invalid("请按新成品核对条件");
  p.conditions = { ...d.conditions };
  // 不能把已知的风险条件通过留空消除。其他未知条件由发布物选择保守版本。
  for (const name of ["高血压", "骨质疏松", "重度肥胖"]) {
    if (before.conditions?.[name] === true && p.conditions[name] === undefined && q.conditions.some(x => x.name === name)) p.conditions[name] = true;
  }
  const choices = d.choices ?? [];
  checkEquipmentChoices(q.groups, choices);
  if (choices.length) p.choices = choices;
  else delete p.choices;
  if (q.preliminary) {
    p = { ...before };
  } else if (q.crossing) {
    if (!d.screenDate || d.screenDate > q.today || ageAt(p, d.screenDate, ar.assess).age !== q.age ||
      (d.doctorDate && (d.doctorDate < d.screenDate || d.doctorDate > q.today))) return invalid("请填进入新年龄段后的实际筛查日期。需要医生同意的，日期应在筛查当天或之后，且不能晚于今天");
    if (!q.items.length || Object.keys(d.answers).length !== q.items.length || q.items.some(k => !d.answers[k])) return invalid("请逐项重新回答新年龄段的筛查");
    p.screening = { date: d.screenDate, answers: q.items.map(item => ({ item, answer: d.answers[item] })), doctorCleared: !!d.doctorDate, ...(d.doctorDate ? { doctorDate: d.doctorDate } : {}) };
    if ((q.age === "a65" || Object.values(d.answers).includes("是") || p.conditions.骨质疏松 === true) && !d.doctorDate)
      return invalid("先问医生，取得同意后再做评估");
    if (q.age === "a65") {
      if (!d.walk) return invalid("按成品填本人已定的散步分钟");
      p.habitBase = { 散步: d.walk };
      if (p.body === "记") {
        p.bodyLog = [...(p.bodyLog ?? [{ date: p.startDate, body: "记" }]), { date: q.today, body: "不记" }];
        p.body = "不记";
      }
      if (before.segments[0]?.phase !== "稳定") delete p.focus;
      delete p.boneKnownSince;
    }
  }
  const issues = checkProfileWithTemplates(q.preliminary ? p : { ...p, product: d.product }, t.manifest).filter(i => i.level === "error");
  if (issues.length) return invalid(issues[0].message);
  const bundle = loadProfileState(db, meta.id, { profile: p }).bundle;
  const change = bodyChangeIssue(buildAssessContext({ ...bundle, profile: before }, t, { now }));
  if (change && !(adultScreen && change.requirement === "changeScreen")) return invalid(change.message);
  if (q.crossing && !q.preliminary) p.screening.reviewedChanges = reviewedChanges(bundle.assessments, p.screening.date);
  if (q.crossing) for (const doc of bundle.docs) if (doc.kind === "menu") doc.legacyReadonly = true;
  if (q.age === "a40" && p.conditions?.骨质疏松 && !before.conditions?.骨质疏松) {
    // 新增骨量条件会使之前的无关意见失效。先按正式写入的规则在副本上核对，再决定能否展示测试。
    const candidate = { ...bundle, profile: structuredClone(p), assessments: structuredClone(bundle.assessments) };
    retainConditionHistory(candidate, before, t, now);
    if (!doctorNeed(buildAssessContext(candidate, t, { now })).ok)
      return invalid("新增的骨量情况要单独核对。请在家庭与档案的设置中更新训练条件并核实本次意见，再返回换版。");
  }
  const state = profileDayState(bundle, t, q.today);
  if (state.blocked || state.medicalIds.length || state.fallIds.length || state.pendingIds.length || state.conflict)
    return invalid("先核对当天停练、补传和医生要求，再做换版评估");
  const ctx = buildAssessContext(bundle, t, { now });
  const proof = doctorNeed({ ...ctx, profile: { ...p, product: q.preliminary ? p.product : d.product } });
  if (!proof.ok || (Object.values(prereqs).includes(false) && (!p.screening.doctorCleared || p.screening.doctorDate !== q.today)))
    return invalid("先请医生核对能否继续。开工前提有未确认项时，请在本次问医生后同日记录和评估");
  const form = assessmentForm(bundle, t, "触发", { product: d.product, now, entryPrereqsOnly: q.preliminary });
  if ("error" in form) return invalid(form.error);
  // 原因由目标和当前成品推算。只返回这次需要本人填的字段，不带出历史测量或旧进度。
  const sections = q.preliminary ? [] : form.sections.map(s => ({
    ...s, fields: s.fields.filter(f =>
      !f.key.startsWith("prereqs.") && !["reasons", "eventDates", "eventDate", "doctorRestart", "fallAssessDone", "doctorCleared", "doctorDate"].includes(f.key) && !f.readonly
    )
  })).filter(s => s.fields.length);
  if (q.annual && q.age === "a65") {
    const annualField = form.sections.flatMap(s => s.fields).find(f => f.key === "fallAssessDone");
    if (!annualField) return invalid("缺少满一年复评项，请核对模板");
    sections.unshift({ id: "annual", title: "满一年复评", notes: [], fields: [{ ...annualField, showIf: undefined }] });
  }
  const test = ["a18", "a40"].includes(q.age) && sections.some(s => s.id === "tests");
  let dayNotice = "";
  if (test) {
    const block = entryTestBlock(bundle, t, d.product, now);
    if (block) return invalid(block);
    dayNotice = entryDayNotice(t, d.product);
    if (!dayNotice) return invalid("缺少新成品的当天停止和恢复要求，请核对模板");
  }
  return { bundle, p, before, q, dayNotice, form: { ...form, sections, summary: [], lines: [], switchProducts: [] } satisfies AssessmentForm };
}

// 限定本次换版的对象、版本和已经核实的条件。运动测试结果只在随后办理预览或保存时提供。
function changeBinding(meta: ProfileRowMeta, t: TemplatesSnapshot, d: z.infer<typeof ChangeDraft>) {
  const facts = ChangeDraft.omit({ ticket: true, dayChecked: true }).strip().parse(d);
  return [meta.id, meta.owner_user_id, meta.member_user_id, meta.timezone, t.templateHash, facts];
}

export function changeForm(db: DatabaseSync, t: TemplatesSnapshot, id: string, now: Date, d: z.infer<typeof ChangeDraft>, ctx: ServerContext, actor: AuthActor) {
  return withProfileLock(db, id, d.expectedVersion, meta => {
    const { form, p, dayNotice } = prepare(db, t, meta, now, d);
    const bound = changeBinding(meta, t, d);
    if (dayNotice) {
      if (!d.dayChecked) return { dayNotice, ticket: issueProof(ctx, actor, "change-check", bound) };
      if (!readProof(ctx, actor, d.ticket, "change-check", bound)) return invalid("当天核对或换版条件已变化，请返回重新核对");
    }
    return { form, stage: p.stage, bedtime: p.bedtime, note: bedtimeNote(t.manifest, p.stage),
      ...(dayNotice ? { ticket: issueProof(ctx, actor, "change-test", bound) } : {}) };
  });
}

export function changePlan(db: DatabaseSync, t: TemplatesSnapshot, actor: AuthActor, id: string, now: Date, d: z.infer<typeof ChangeSubmit>, ctx: ServerContext) {
  return withProfileLock(db, id, d.expectedVersion, meta => {
    assertGuardianIfMinor(actor, meta);
    const { bundle, p, before, q, form, dayNotice } = prepare(db, t, meta, now, d);
    if (dayNotice && !readProof(ctx, actor, d.ticket, "change-test", changeBinding(meta, t, d)))
      return invalid("缺少本次换版测试的有效核对，请返回修改条件并重新核对");
    if (q.preliminary && Object.keys(d.values).length) return invalid("本次只补开工前提，不进行运动测试或记录测量");
    if (meta.member_user_id) assertExistingMember(db, q.age, meta.member_user_id, id);
    if (!meta.is_managed && !minorAge(q.age)) assertSubjectAvailable(db, meta.owner_user_id, id);
    const missing = missingFields(form, d.values);
    if (missing.length) return invalid("请补上“" + missing[0].label + "”");
    const raw: Obj = buildAssessmentRecord(form, d.values, q.today, { switched: true });
    if (q.preliminary) raw.prereqsOnly = true;
    if (q.prereqs.length) raw.prereqs = d.prereqs;
    raw.reasons = [q.crossing ? "跨段" : "换场地", ...(q.annual ? ["满一年"] : [])];
    if (q.age === "a65") Object.assign(raw, { doctorCleared: true, doctorDate: d.doctorDate });
    const name = uniqueAssessmentPath(db, id, q.today, "触发");
    const ev = evaluateAssessment(bundle, t, "触发", { name, raw }, { now, product: d.product, allowPrereqsOnly: q.preliminary });
    if (ev.error || ev.issues.some(i => i.level === "error")) return invalid(ev.error ?? ev.issues.find(i => i.level === "error")!.message);
    raw.conclusion = ev.conclusion ?? {};
    retainConditionHistory(bundle, before, t, now, d.commit ? (path, old) => {
      retainAssessmentFlags(db, id, path, old);
    } : undefined);
    bundle.assessments.push({ name, raw });
    const audit = (b: ProfileBundle) => auditProfileForMutation(b, t, now);
    if (q.preliminary) {
      const problems = audit(bundle).filter(i => i.level === "error");
      if (problems.length) return invalid(problems[0].message);
      const summary = { product: d.product, start: q.today, type: "补开工前提", training: "none", tell: ["只保存跨段触发评估。先按原成品完成这一轮，轮末重新筛查并换版。"] };
      if (!d.commit) return { ...summary, saved: false };
      db.prepare("INSERT INTO assessments (id,profile_id,kind,assess_date,logical_path,assessment_json,created_at) VALUES (?,?,?,?,?,?,?)")
        .run(newId(), id, "触发", q.today, name, JSON.stringify(raw), now.toISOString());
      db.prepare("UPDATE profiles SET version=version+1,updated_at=? WHERE id=?").run(now.toISOString(), id);
      invalidateAffectedCoursesInTx(db, id, t, now);
      writeAuditLog(db, {
        actorUserId: actor.userId, actorSessionId: actor.sessionId, profileId: id, action: "assessment.submit",
        fields: ["assessments"], ruleOrReason: "turning_40", now
      });
      return { ...summary, saved: true };
    }
    const preview = nextSegmentOptions(bundle, t, { now, start: q.today, audit });
    const option = preview.options.find(o => o.id === "switch-product" && o.entry.product === d.product);
    if (!option || preview.start?.earliest !== q.today) return invalid(preview.message || "请先完成本周复盘，满七天后在实际换版日办理");
    if (option.rejected) {
      // 整档核对有时会引用旧测量及进度。换版页面只提示核对哪类旧记录。
      const reasons = option.rejected.issues.map(i => /BMI|身高|体重|腰围|公斤|厘米|静蹲|重量/.test(i.message)
        ? "请在原记录核对测量、进度和筛查依据" : i.message);
      return invalid([...new Set(reasons)].join("。"));
    }
    const summary = {
      product: d.product, stage: p.stage, bedtime: p.bedtime, start: q.today, type: option.entry.type,
      training: option.training, why: option.trainingWhy, tell: option.tell, version: meta.version
    };
    if (!d.commit) return { ...summary, saved: false };
    if (q.age === "a13" && !d.outsideExamWeek) return invalid("请先核对开始日期避开考试周");
    const opened = openNextSegment(bundle, t, { optionId: option.id, start: q.today, trainingChoice: d.trainingChoice, now, audit });
    if ("error" in opened) return invalid(opened.error);
    if (q.crossing) db.prepare("UPDATE documents SET readonly_legacy=1 WHERE profile_id=? AND doc_type='menu'").run(id);
    checkBeforeAdvance(db, id, before, opened.profile, t, now);
    db.prepare("INSERT INTO assessments (id,profile_id,kind,assess_date,logical_path,assessment_json,created_at) VALUES (?,?,?,?,?,?,?)")
      .run(newId(), id, "触发", q.today, name, JSON.stringify(raw), now.toISOString());
    db.prepare("UPDATE profiles SET adult_pending=0,profile_json=?,version=version+1,has_conflict=0,conflict_json=NULL,updated_at=? WHERE id=?")
      .run(JSON.stringify(opened.profile), now.toISOString(), id);
    const invalidated = invalidateAffectedCoursesInTx(db, id, t, now);
    writeAuditLog(db, {
      actorUserId: actor.userId, actorSessionId: actor.sessionId, profileId: id, action: "segment.open_next",
      fields: ["segments", "product", "stage", "conditions", "choices", "progress", "progressLog", "assessments", ...(q.crossing ? ["age", "screening"] : [])], ruleOrReason: "switch_product", now
    });
    return { ...summary, saved: true, version: meta.version + 1, invalidated: invalidated.length };
  });
}
