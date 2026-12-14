// 有记录的确认（安全与适配 S1b，`docs/安全与适配 S1 细化方案（有记录的确认、撤回和删除）.md` 第四节）：
// 记录单独存一张表；日期、版本、谁、在哪都由服务端按会话和档案推，客户端只说"看过了"（代管成年人另说"本人在场"）。
// 写确认不碰档案：不升档案版本、不清冲突标记、不过整档核对。
import type { DatabaseSync } from "node:sqlite";
import {
  blockingGaps,
  consentGaps,
  consentIssues,
  currentSegment,
  dateInZone,
  gapMessage,
  healthNoticeText,
  healthVersion,
  MENU_PRODUCT,
  requiredConsents,
  riskNoticeText,
  riskVersion,
  safetySection,
  type ConsentBy,
  type ConsentContext,
  type ConsentGap,
  type ConsentGate,
  type ConsentKind,
  type ConsentRecord,
  type ConsentScope,
  type ConsentVia,
} from "@yangxia/course-core";
import { minorAge as isMinor, pausedIdentity, type AuthActor } from "../auth/permissions.ts";
import type { ConsentItem, ConsentNotice, ConsentStatus } from "../api/contracts.ts";
import { newId, sha256Hex } from "../crypto/tokens.ts";
import { writeAuditLog } from "../db/audit.ts";
import { AppError, withProfileLock, type ProfileRowMeta } from "../db/lock.ts";
import { consentChannel } from "../db/settings.ts";
import type { TemplatesSnapshot } from "../templates/manager.ts";
import { appendLedger, lastWithdrawalRequest, newWithdrawal, recordWithdrawalInTx, resumeInTx, revokeInTx, withLedger, type WithdrawalEntry } from "./withdraw.ts";

type Obj = Record<string, any>;

/** 现在要看哪份成品的《安全须知》：训练是档案最后一段的成品，菜单是全家餐饮模板。 */
function productFor(meta: Pick<ProfileRowMeta, "profile_json" | "product">, scope: ConsentScope): string {
  if (scope === "菜单") return MENU_PRODUCT;
  const profile = JSON.parse(meta.profile_json) as Obj;
  return String(currentSegment(profile)?.product ?? meta.product ?? "");
}

function sectionOf(templates: TemplatesSnapshot, product: string): string | null {
  const md = templates.readProduct(product);
  return md ? safetySection(md) : null;
}

/** 这份档案没撤回的确认记录。 */
export function consentRecords(db: DatabaseSync, profileId: string): ConsentRecord[] {
  const rows = db
    .prepare("SELECT kind, version, by_whom, via, product, template_version, consent_date, scope FROM consents WHERE profile_id = ? AND withdrawn_at IS NULL ORDER BY created_at ASC, rowid ASC")
    .all(profileId) as { kind: ConsentKind; version: string; by_whom: ConsentBy; via: ConsentVia; product: string | null; template_version: string | null; consent_date: string; scope: ConsentScope }[];
  return rows.map((r) => ({
    kind: r.kind, version: r.version, by: r.by_whom, via: r.via, date: r.consent_date,
    ...(r.scope === "菜单" ? { product: MENU_PRODUCT } : r.product ? { product: r.product } : {}),
    ...(r.template_version ? { templateVersion: r.template_version } : {}),
  }));
}

export function consentContext(db: DatabaseSync, templates: TemplatesSnapshot, meta: ProfileRowMeta, scope: ConsentScope = "训练"): ConsentContext {
  const section = sectionOf(templates, productFor(meta, scope));
  return { age: String(meta.age ?? ""), managed: meta.is_managed === 1, scope, riskVersion: section ? riskVersion(section) : null, healthVersion: healthVersion(consentChannel(db)) };
}

/** 本人在手机上撤回了、还没删的：不出课、不收新的健康信息。 */
export function assertNotWithdrawn(meta: Pick<ProfileRowMeta, "withdraw_requested_at">): void {
  if (meta.withdraw_requested_at) {
    throw new AppError(409, "CONSENT_WITHDRAWN", "本人已经撤回同意：不再出课，助手也不再读这份档案。要继续用，请本人重新确认健康信息；不用了，请在网页上删除档案");
  }
}

/** 缺确认就拦（409，带缺哪几条）；本人撤回了同意、还没删的一律拦。 */
export function assertConsent(db: DatabaseSync, templates: TemplatesSnapshot, meta: ProfileRowMeta, gate: ConsentGate, scope: ConsentScope = "训练"): void {
  assertNotWithdrawn(meta);
  const ctx = consentContext(db, templates, meta, scope);
  const records = consentRecords(db, meta.id);
  const issues = consentIssues(records, ctx, gate);
  if (!issues.length) return;
  const gaps = blockingGaps(records, ctx, gate);
  const said = [
    ...issues.filter((i) => i.code === "CONSENT_NO_SECTION").map((i) => i.message),
    ...gaps.map((g) => `${g.by}${g.status === "缺" ? "还没确认" : "要重新确认"}「${noticeName(g.kind, g.scope)}」`),
  ];
  throw new AppError(409, "CONSENT_REQUIRED", `${said.join("；")}。请看完告知、自己确认`, { gaps, issues });
}

/** 交接后按本人刚确认的成人版核对补录。原青少年课保持停用。 */
export function assertHandoverReview(db:DatabaseSync,t:TemplatesSnapshot,meta:ProfileRowMeta) {
  if (!meta.adult_pending) return;
  const row=db.prepare("SELECT product FROM consents WHERE profile_id=? AND kind='风险告知' AND scope='训练' AND by_whom='本人' AND withdrawn_at IS NULL ORDER BY rowid DESC LIMIT 1").get(meta.id);
  const product=t.manifest.products.find(p=>p.age==="a18" && p.name===row?.product)?.name;
  if (!product) throw new AppError(409,"ADULT_CHANGE_REQUIRED","请先从换版入口阅读并确认成人告知，再核对旧段记录。");
  assertConsent(db,t,{...meta,age:"a18",product,profile_json:JSON.stringify({product})},"出课");
}

/** 界面上的名字（网页、手机、报错同一个）。 */
const noticeName = (kind: ConsentKind, scope: ConsentScope) => (kind === "健康信息" ? "健康信息" : scope === "菜单" ? "菜单的安全须知" : "安全须知");

// ---------- 谁能确认 ----------

/**
 * 这个会话能把这一条记成谁、在哪确认的（S1 细化方案 3.4）。不能确认的返回原因。
 * - 扫码设备绑的就是这份档案、成员账号是这份代管档案的成员（不是 owner 自己）：本人；
 *   扫码设备认的是"绑了这份档案的手机"，认不出拿手机的是谁（数据约定三之三节写明）；
 * - 独立成年人档案的 owner：本人；
 * - 未成年人档案的 owner，在网页上：监护人；代管的 13–17 岁本人在场的，也可以在网页上当面确认本人那一份；
 * - 代管成年人的管理员或 owner，在网页上、本人在场：本人·当面；
 * - 管理员自己的手机看代管档案：不能。
 */
export function consentActor(actor: AuthActor, meta: ProfileRowMeta, by: ConsentBy, inPerson: boolean): { by: ConsentBy; via: ConsentVia } | { error: string; code: string } {
  if (pausedIdentity(meta)) return { error: "这份档案只供查阅，请先核对身份归属", code: "IDENTITY_PAUSED" };
  const managed = meta.is_managed === 1;
  const minor = isMinor(meta.age);
  const own: ConsentVia = actor.sessionKind === "web" ? "网页" : "手机";
  const self =
    (actor.sessionKind === "mobile_bound" && actor.boundProfileId === meta.id) ||
    (actor.sessionKind !== "mobile_bound" && managed && meta.member_user_id === actor.userId && meta.owner_user_id !== actor.userId) ||
    (actor.sessionKind !== "mobile_bound" && !managed && !minor && meta.owner_user_id === actor.userId);
  if (by === "本人") {
    if (self) return { by, via: own };
    const steward = actor.sessionKind !== "mobile_bound" && managed && (meta.owner_user_id === actor.userId || (!minor && actor.role === "admin"));
    if (!steward) return { error: "这一条要本人自己确认：用本人的账号，或者绑定这份档案的手机", code: "CONSENT_NOT_SELF" };
    if (actor.sessionKind !== "web") return { error: "这一条要本人确认：请本人用自己的手机，或者在网页上当面确认", code: "CONSENT_ON_WEB" };
    if (!inPerson) return { error: "这一条要本人确认：本人在场、自己看完告知，才能在网页上当面确认", code: "CONSENT_IN_PERSON" };
    return { by, via: "网页·当面" };
  }
  const guardian = minor && actor.sessionKind !== "mobile_bound" && meta.owner_user_id === actor.userId;
  if (!guardian || (meta.member_user_id === actor.userId && meta.owner_user_id !== actor.userId)) return { error: "这一条要监护人在网页上确认", code: "CONSENT_NOT_GUARDIAN" };
  if (actor.sessionKind !== "web") return { error: "监护人的确认在网页上做", code: "CONSENT_ON_WEB" };
  return { by, via: "网页" };
}

export interface ConfirmInput {
  kind: ConsentKind;
  by: ConsentBy;
  scope?: ConsentScope;
  /** 看的是哪一版告知（告知接口给的）：只用来核对看过以后有没有变，记的版本还是服务端推。 */
  seenVersion: string;
  /** 代管的人：本人在场、自己看完了告知。 */
  inPerson?: boolean;
}

// 恢复后仍沿用最近一次撤回编号。同一毫秒再次撤回、时钟回拨、恢复旧备份重放都按事件区分。
// 只变客户端看到并回传的版本。入库和判断是否缺确认仍用原文版本，未撤回的档案沿用原协议。
function displayedVersion(version: string, withdrawal: string | undefined): string {
  return withdrawal ? sha256Hex(JSON.stringify([withdrawal, version])) : version;
}

/** 在已有事务里写一条确认（建档、确认接口共用）。 */
export function insertConsentInTx(db: DatabaseSync, templates: TemplatesSnapshot, actor: AuthActor, meta: ProfileRowMeta, input: ConfirmInput, now: Date, recorded?: {confirmedAt: string; confirmedOn:string; preparationVersion?: string}): { version: string; by: ConsentBy; via: ConsentVia } {
  if (meta.adult_pending && meta.age !== "a18") throw new AppError(409,"ADULT_CHANGE_REQUIRED","已交接，请由本人从换版入口确认成人告知");
  const scope: ConsentScope = input.kind === "健康信息" ? "训练" : (input.scope ?? "训练");
  if (!requiredConsents(String(meta.age), { managed: meta.is_managed === 1 }).some((n) => n.kind === input.kind && n.by === input.by)) {
    throw new AppError(400, "CONSENT_NOT_NEEDED", `这份档案不需要${input.by}的「${input.kind}」确认`);
  }
  const who = consentActor(actor, meta, input.by, input.inPerson === true);
  if ("error" in who) throw new AppError(403, who.code, who.error);
  const ctx = consentContext(db, templates, meta, scope);
  const version = input.kind === "健康信息" ? ctx.healthVersion : ctx.riskVersion;
  if (!version) throw new AppError(422, "CONSENT_NO_SECTION", "成品里找不到《安全须知》一节，没法确认风险告知：先把模板更新好");
  const withdrawal = lastWithdrawalRequest(db, meta.id);
  // 准备期间仅发送渠道变化时，保留旧渠道的原始确认，不能当作已同意新渠道。
  const originalHealth = recorded && input.kind === "健康信息" && !withdrawal &&
    input.seenVersion.split("-")[0] === version.split("-")[0];
  if (!originalHealth && input.seenVersion !== displayedVersion(version, withdrawal)) {
    if (withdrawal) throw new AppError(409, "CONSENT_CHANGED", "这份档案有过撤回，原页面的确认已失效。请先核对当前状态，需要继续时重新阅读并确认。", { reviewWithdrawal: true });
    throw new AppError(409, "CONSENT_CHANGED", `「${noticeName(input.kind, scope)}」的告知在看过以后变了：请重新看一遍再确认`, { kind: input.kind, seen: input.seenVersion, version });
  }
  db.prepare(
    `INSERT INTO consents (id, profile_id, kind, scope, version, by_whom, via, actor_user_id, session_kind, product, template_version, consent_date, created_at, confirmed_at, preparation_version)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(newId(), meta.id, input.kind, scope, originalHealth ? input.seenVersion : version, who.by, who.via, actor.userId, actor.sessionKind, productFor(meta, scope), templates.version, recorded?.confirmedOn ?? dateInZone(now, meta.timezone), now.toISOString(), recorded?.confirmedAt ?? now.toISOString(), recorded?.preparationVersion ?? null);
  // 版本写在字段一栏：说明一栏会把像体重、血压的数字换掉，哈希里可能碰巧有
  writeAuditLog(db, { actorUserId: actor.userId, actorSessionId: actor.sessionId, profileId: meta.id, action: "consent.confirm", fields: [input.kind, scope, originalHealth ? input.seenVersion : version, who.by, actor.sessionKind], ruleOrReason: who.via === "网页·当面" ? "consent_in_person" : who.by === "监护人" ? "consent_guardian" : "consent_self", now });
  return { version, by: who.by, via: who.via };
}

/** 写一条确认。本人撤回过的，重新确认健康信息、齐了就恢复。 */
export function confirmConsentOp(db: DatabaseSync, ledgerPath: string, templates: TemplatesSnapshot, actor: AuthActor, profileId: string, input: ConfirmInput, now: Date) {
  let resumed: WithdrawalEntry | null = null;
  const done = withProfileLock(db, profileId, undefined, (meta) => {
    const rec = insertConsentInTx(db, templates, actor, meta, input, now);
    if (meta.withdraw_requested_at && input.kind === "健康信息") {
      const left = consentGaps(consentRecords(db, profileId), consentContext(db, templates, meta)).some((g) => g.kind === "健康信息");
      if (!left) {
        const request = lastWithdrawalRequest(db, profileId);
        if (!request) throw new AppError(409, "WITHDRAWAL_MISSING", "找不到对应撤回记录，请核对撤回账本后再恢复");
        resumed = { ...newWithdrawal("恢复", profileId, now, actor.userId), resumes: request };
        recordWithdrawalInTx(db, resumed);
        resumeInTx(db, profileId, resumed.at);
      }
    }
    return rec;
  });
  // 恢复是先动库、再写文件：没写成的，下次打开从表里补出来；反过来断电会清了停用标记、确认却没记上
  if (resumed) {
    try {
      appendLedger(ledgerPath, resumed);
    } catch (err) {
      console.error("[yangxia-server] 恢复的记录没写进撤回记录文件（下次启动从库里补）：", err);
    }
  }
  return done;
}

/**
 * 本人在手机上撤回（决定 5）：立即停课、停助手，确认作废；档案和记录等网页上删（防误点，管理员能先问一句）。
 * 返回作废的课程数。
 */
export function requestWithdrawOp(db: DatabaseSync, ledgerPath: string, actor: AuthActor, profileId: string, now: Date): { invalidatedCourses: number } {
  return withLedger(ledgerPath, (record) => withProfileLock(db, profileId, undefined, (meta) => {
    const who = consentActor(actor, meta, "本人", false);
    if ("error" in who) throw new AppError(403, who.code, who.error);
    const e = newWithdrawal("撤回请求", profileId, now, actor.userId);
    record(e);
    recordWithdrawalInTx(db, e);
    const invalidatedCourses = revokeInTx(db, profileId, e.at);
    writeAuditLog(db, { actorUserId: actor.userId, actorSessionId: actor.sessionId, profileId, action: "consent.withdraw_request", fields: ["consents", actor.sessionKind], ruleOrReason: "withdraw_by_self", now });
    return { invalidatedCourses };
  }));
}

// ---------- 给界面看的 ----------

/** 告知全文（建档向导里档案还没建，也用这一份）。 */
export function consentNotice(db: DatabaseSync, templates: TemplatesSnapshot, o: { kind: ConsentKind; audience: ConsentBy; age: string; product?: string; scope?: ConsentScope }): ConsentNotice {
  const base = { kind: o.kind, audience: o.audience, scope: o.scope ?? ("训练" as const) };
  if (o.kind === "健康信息") {
    const channel = consentChannel(db);
    return { ...base, version: healthVersion(channel), text: healthNoticeText({ audience: o.audience, age: o.age, channel }) };
  }
  const product = o.scope === "菜单" ? MENU_PRODUCT : (o.product ?? "");
  const section = sectionOf(templates, product);
  if (!section) throw new AppError(422, "CONSENT_NO_SECTION", `「${product}」里找不到《安全须知》一节：先把模板更新好`);
  return { ...base, version: riskVersion(section), text: riskNoticeText({ audience: o.audience, age: o.age, section, productName: product, scope: base.scope }) };
}

/** 这份档案的确认：每一条齐不齐、这个会话能不能确认，以及要看的告知全文。 */
export function consentStatus(db: DatabaseSync, templates: TemplatesSnapshot, actor: AuthActor, meta: ProfileRowMeta, opts: { allNotices?: boolean } = {}): ConsentStatus {
  const records = consentRecords(db, meta.id);
  const withdrawal = lastWithdrawalRequest(db, meta.id);
  const age = String(meta.age);
  const items: ConsentItem[] = [];
  const notices: ConsentNotice[] = [];
  for (const scope of ["训练", "菜单"] as const) {
    const ctx = consentContext(db, templates, meta, scope);
    const gaps = consentGaps(records, ctx);
    const collection = blockingGaps(records, ctx, "收记录");
    for (const need of requiredConsents(age, { managed: ctx.managed })) {
      if (scope === "菜单" && need.kind === "健康信息") continue; // 健康信息只有一份
      const gap: ConsentGap | undefined = gaps.find((g) => g.kind === need.kind && g.by === need.by);
      const last = records.filter((r) => r.kind === need.kind && r.by === need.by && (need.kind === "健康信息" || (r.product === MENU_PRODUCT) === (scope === "菜单"))).at(-1);
      const plain = consentActor(actor, meta, need.by, false);
      const inPerson = "error" in plain && plain.code === "CONSENT_IN_PERSON";
      const version = need.kind === "健康信息" ? ctx.healthVersion : ctx.riskVersion;
      items.push({
        kind: need.kind, by: need.by, scope,
        status: gap?.status ?? "齐",
        ...(need.kind === "健康信息" ? { needsHealthUpdate: collection.some(g => g.by === need.by) } : {}),
        version: version && displayedVersion(version, withdrawal),
        message: gap ? gapMessage(gap) : null,
        have: last ? { version: last.version, date: last.date, via: last.via } : null,
        canConfirm: !("error" in plain) || inPerson,
        needInPerson: inPerson,
        why: "error" in plain && !inPerson ? plain.error : null,
      });
      if ((gap || opts.allNotices) && !notices.some((n) => n.kind === need.kind && n.audience === need.by && n.scope === scope) && !(need.kind === "风险告知" && !ctx.riskVersion)) {
        const notice = consentNotice(db, templates, { kind: need.kind, audience: need.by, age, scope, product: productFor(meta, scope) });
        notices.push({ ...notice, version: displayedVersion(notice.version, withdrawal) });
      }
    }
  }
  return { profileId: meta.id, age, managed: meta.is_managed === 1, withdrawRequestedAt: meta.withdraw_requested_at, items, notices };
}

/** 手机取课用：拦着的几条（空的就不拦）和可以顺便重新确认的（换了服务商，不停课）。 */
export function mobileConsent(db: DatabaseSync, templates: TemplatesSnapshot, actor: AuthActor, meta: ProfileRowMeta, opts: { allNotices?: boolean; includeMenu?: boolean } = {}): { blocked: boolean; status: ConsentStatus } {
  const status = consentStatus(db, templates, actor, meta, opts);
  const ctx = consentContext(db, templates, meta);
  const blocked = !!meta.withdraw_requested_at || consentIssues(consentRecords(db, meta.id), ctx, "出课").length > 0;
  // 设置页可以单独看菜单。今天页和旧客户端仍只拿训练项，菜单缺项不参与 blocked。
  if (opts.includeMenu) return { blocked, status };
  return { blocked, status: { ...status, items: status.items.filter((i) => i.scope === "训练"), notices: status.notices.filter((n) => n.scope === "训练") } };
}
