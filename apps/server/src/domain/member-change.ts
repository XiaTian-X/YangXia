import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { dateInZone, profileDayState } from "@yangxia/course-core";
import { hasActiveProfileTurn } from "../agent/service.ts";
import { type AuthActor, assertProfileAccess } from "../auth/permissions.ts";
import type { ServerContext } from "../context.ts";
import { writeAuditLog } from "../db/audit.ts";
import { loadProfileState } from "../db/bundle.ts";
import { AppError, type ProfileRowMeta } from "../db/lock.ts";
import { rotateGrant } from "./identity.ts";
import { assertLinkableMember, canChangeMember, revokeAccountLogins } from "./membership.ts";
import { withRevocationReceipt } from "./ownership-ledger.ts";
import { purgeExpiredPreparations } from "./prepare-store.ts";

export const ChangeMember = z.object({
  expectedVersion: z.number().int().positive(), code: z.string().min(1).max(40),
  username: z.string().trim().min(1).max(100).nullable(),
  samePerson: z.literal(true), synced: z.literal(true), understood: z.literal(true),
}).strict();

/** 同一份历史仍归原来的人。监护人未变，不撤销其仍有效的确认。 */
export function resetSubjectAccess(db: DatabaseSync, id: string, now: Date) {
  rotateGrant(db, id, now);
  const at = now.toISOString();
  const subject = db.prepare("SELECT subject FROM profile_subjects WHERE id=?").get(id)?.subject;
  if (typeof subject === "string") revokeAccountLogins(db, subject, now);
  db.prepare("UPDATE consents SET withdrawn_at=? WHERE profile_id=? AND by_whom='本人' AND withdrawn_at IS NULL").run(at, id);
  db.prepare("UPDATE courses SET status='invalidated',invalidated_reason='本人关系变更，请重新核对并发布',updated_at=? WHERE profile_id=? AND status='active'").run(at, id);
  db.prepare("UPDATE agent_threads SET sealed=1 WHERE profile_id=?").run(id);
  db.prepare(`UPDATE agent_pending_confirmations SET status='cancelled' WHERE status IN ('pending','processing')
    AND (profile_id=? OR thread_id IN (SELECT id FROM agent_threads WHERE profile_id=?))`).run(id, id);
}

export function changeMember(ctx: ServerContext, actor: AuthActor, id: string, input: z.infer<typeof ChangeMember>) {
  const db = ctx.getDb();
  purgeExpiredPreparations(db, ctx.config.dataDir, ctx.now());
  return withRevocationReceipt(db, ctx.config.dataDir, () => {
    const now = ctx.now(), at = now.toISOString();
    const p: ProfileRowMeta = assertProfileAccess(db, actor, id, "read_detail");
    if (!canChangeMember(actor, p) || !db.prepare(`SELECT 1 FROM auth_sessions s JOIN users u ON u.id=s.user_id
        WHERE s.id=? AND u.id=? AND u.role=? AND u.disabled_at IS NULL AND s.kind='web'
          AND s.revoked_at IS NULL AND s.expires_at>? AND s.absolute_expires_at>?`).get(actor.sessionId, actor.userId, actor.role, at, at))
      throw new AppError(403, "FORBIDDEN", "请使用有权办理的网页账号");
    if (p.version !== input.expectedVersion || p.code !== input.code)
      throw new AppError(409, "VERSION_CONFLICT", "档案或代号已变，请刷新后重新核对");
    let member: string | null = null;
    if (input.username) {
      const found = db.prepare("SELECT id FROM users WHERE username=? COLLATE NOCASE").get(input.username)?.id;
      if (typeof found !== "string") throw new AppError(404, "MEMBER_NOT_FOUND", "无法关联这个账号");
      assertLinkableMember(db, actor, p.owner_user_id, p.age, found, id);
      member = found;
    }
    if (p.member_user_id === member && p.identity_state !== "relink")
      throw new AppError(409, "MEMBER_UNCHANGED", "关联没有变化");
    if (hasActiveProfileTurn(db, id)) throw new AppError(409, "AGENT_BUSY", "请等档案对话结束后再办理");
    const day = profileDayState(loadProfileState(db, id).bundle, ctx.templates.current(), dateInZone(now, p.timezone));
    // 仅升级冻结的旧关联已无设备可补答。保留原档、待答编号和全部限制，
    // 核实同一人后才能重新配对补答。普通换绑仍须先在原设备补齐。
    if (p.identity_state !== "relink" && day.pendingIds.length)
      throw new AppError(409, "MEMBER_PENDING", "请本人先在原设备补完待答并同步。无法核实时保持暂停。");
    resetSubjectAccess(db, id, now);
    if (member && member !== p.member_user_id) revokeAccountLogins(db, member, now);
    db.prepare("UPDATE profiles SET member_user_id=?,identity_state='active',version=version+1,updated_at=? WHERE id=?").run(member, at, id);
    writeAuditLog(db, {
      actorUserId: actor.userId, actorSessionId: actor.sessionId, profileId: id, action: "profile.member",
      fields: ["member_user_id", "grant_id", "consents", "courses"], ruleOrReason: member ? "verified" : "unlinked", now,
    });
    return { ok: true, version: p.version + 1 };
  });
}
