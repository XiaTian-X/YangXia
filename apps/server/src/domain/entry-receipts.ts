// 首次准备只下发短期、限当前会话的凭据。原始筛查、测量与身份都不编码在客户端凭据内。
import { createHmac, timingSafeEqual } from "node:crypto";
import { PREPARATION_NOTICE, PREPARATION_NOTICE_VERSION, dateInZone, isValidTimeZone } from "@yangxia/course-core";
import type { ConsentNotice } from "../api/contracts.ts";
import type { AuthActor } from "../auth/permissions.ts";
import type { ServerContext } from "../context.ts";
import { AppError } from "../db/lock.ts";
import { consentNotice, type ConfirmInput } from "./consent-ops.ts";

export type Subject = {
  code: string;
  age: string;
  isManaged: boolean;
  memberUserId?: string | null;
};
export type Attestation = { consent: ConfirmInput; confirmedAt: string; confirmedOn: string };
export function preparationNotice(notice: ConsentNotice, age: string) {
  if (notice.kind !== "健康信息" || !["a18", "a40"].includes(age)) return notice;
  return { ...notice, text: notice.text + "\n\n" + PREPARATION_NOTICE, version: notice.version + "/" + PREPARATION_NOTICE_VERSION };
}

export function localDay(ctx: ServerContext, zone: string, now = ctx.now()) {
  if (!isValidTimeZone(zone)) throw new AppError(400, "INVALID_TIMEZONE", "请核对档案时区");
  return dateInZone(now, zone);
}

// 与年龄和筛查核对共用同一时刻。夏令时切换可能跳过或重复一小时，不能按固定 24 小时倒推。
export function intakeClock(ctx: ServerContext, zone: string, now = ctx.now()) {
  const today = localDay(ctx, zone, now);
  let sameDay = 0,
    nextDay = 48 * 60 * 60 * 1000;
  while (nextDay - sameDay > 1) {
    const delta = Math.floor((sameDay + nextDay) / 2);
    if (dateInZone(new Date(now.getTime() + delta), zone) === today) sameDay = delta;
    else nextDay = delta;
  }
  return { today, millisecondsUntilDayChange: nextDay };
}

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (!value || typeof value !== "object") return value;
  const o = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(o)
      .sort()
      .map((k) => [k, stable(o[k])]),
  );
}

function mac(ctx: ServerContext, actor: AuthActor, purpose: string, data: unknown) {
  return createHmac("sha256", ctx.masterKey)
    .update(JSON.stringify(["entry/1", purpose, actor.sessionId, actor.userId, stable(data)]))
    .digest("base64url");
}

// issued 是本次签发时间，confirmed 是本人确认时间。恢复时后者按原记录保留。
export function issueProof(ctx: ServerContext, actor: AuthActor, purpose: string, data: unknown, confirmed?: string) {
  const now = ctx.now().getTime();
  const head = [now, confirmed ? Date.parse(confirmed) : now].join(".");
  return head + "." + mac(ctx, actor, purpose, [head, data]);
}

export function readProof(ctx: ServerContext, actor: AuthActor, proof: string | undefined, purpose: string, data: unknown) {
  if (typeof proof !== "string" || !/^\d+\.\d+\.[\w-]{43}$/.test(proof)) return null;
  const [issued, original, sig] = proof.split(".");
  const elapsed = ctx.now().getTime() - Number(issued);
  // 只会收紧的变化报告可在原会话和原授权仍有效时迟到，其他用途仍限两小时。
  if (elapsed < 0 || (purpose !== "repair-change" && elapsed > 2 * 3600_000) || Number(original) > Number(issued)) return null;
  const expect = mac(ctx, actor, purpose, [issued + "." + original, data]);
  return timingSafeEqual(Buffer.from(sig), Buffer.from(expect)) ? new Date(Number(original)).toISOString() : null;
}

function identity(ctx: ServerContext, actor: AuthActor, subject: Subject) {
  const session = ctx
    .getDb()
    .prepare("SELECT intake_epoch FROM auth_sessions WHERE id=? AND user_id=? AND revoked_at IS NULL")
    .get(actor.sessionId, actor.userId);
  if (!session) throw new AppError(401, "SESSION_REVOKED", "请重新登录后继续核对");
  return mac(ctx, actor, "person", [
    session.intake_epoch,
    subject.code,
    subject.age,
    subject.isManaged,
    subject.memberUserId ?? null,
  ]);
}

export function currentNotice(ctx: ServerContext, age: string, kind: ConfirmInput["kind"], product?: string) {
  return preparationNotice(consentNotice(ctx.getDb(), ctx.templates.current(), { kind, audience: "本人", age, product }), age);
}

export function issueReceipt(
  ctx: ServerContext,
  actor: AuthActor,
  subject: Subject,
  consent: ConfirmInput,
  product?: string,
  at?: string,
) {
  const id = identity(ctx, actor, subject);
  if (consent.by !== "本人" || subject.isManaged !== !!consent.inPerson || consent.scope === "菜单")
    throw new AppError(403, "CONSENT_NOT_SELF", "请本人亲自查看并确认。代管时请本人在场。");
  const version = currentNotice(ctx, subject.age, consent.kind, product).version;
  if (version !== consent.seenVersion && !at) throw new AppError(409, "CONSENT_CHANGED", "告知已更新，请重新阅读并确认");
  // 基本范围和模型渠道分开签。变更模型不妨碍继续核对，也不能据此声称已确认新渠道。
  const scope =
    consent.kind === "健康信息"
      ? issueProof(ctx, actor, "preview", [id, subject.age, version.split("-")[0], PREPARATION_NOTICE_VERSION], at)
      : "";
  return (
    id +
    "." +
    issueProof(ctx, actor, consent.kind, [id, subject.age, consent.seenVersion, productForRisk(consent.kind, product)], at) +
    "/" +
    scope
  );
}

function productForRisk(kind: ConfirmInput["kind"], product?: string) {
  return kind === "风险告知" ? product : null;
}

export function checkedReceipt(
  ctx: ServerContext,
  actor: AuthActor,
  proof: string | undefined,
  kind: ConfirmInput["kind"],
  age: string,
  subject?: Subject,
  product?: string,
  stored?: Attestation,
  previewOnly = false,
) {
  const [receipt, scope] = typeof proof === "string" ? proof.split("/") : ["", ""];
  const id = receipt.slice(0, 43);
  const notice = currentNotice(ctx, age, kind, product);
  const version = stored?.consent.seenVersion ?? notice.version;
  const confirmedAt =
    previewOnly && kind === "健康信息"
      ? readProof(ctx, actor, scope, "preview", [id, age, notice.version.split("-")[0], PREPARATION_NOTICE_VERSION])
      : readProof(ctx, actor, receipt.slice(44), kind, [id, age, version, productForRisk(kind, product)]);
  if (!confirmedAt || (subject && identity(ctx, actor, subject) !== id) || (stored && confirmedAt !== stored.confirmedAt))
    throw new AppError(409, "CONSENT_CHANGED", "请返回相应步骤，由本人重新核对告知和身份。", { kind });
  return confirmedAt;
}
