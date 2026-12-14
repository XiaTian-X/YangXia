// 本人位置和管理权限分开。身份校验在写入所用的同一事务中执行。
import type { DatabaseSync } from "node:sqlite";
import { type AuthActor, minorAge, manages } from "../auth/permissions.ts";
import { withRevocationReceipt } from "./ownership-ledger.ts";
import { AppError, withTransaction, type ProfileRowMeta } from "../db/lock.ts";
import { assertLinkableMember, assertSubjectAvailable } from "./subject.ts";
import { consumePreparation, purgeExpiredPreparations } from "./prepare-store.ts";
export { assertLinkableMember, assertExistingMember, assertSubjectAvailable } from "./subject.ts";

// 新关联不自动交给该账号早先登录的设备。由此账号为其他家人签发的单档扫码会话不受影响。
export function revokeAccountLogins(db: DatabaseSync, userId: string, now: Date) {
  db.prepare("UPDATE auth_sessions SET revoked_at=? WHERE user_id=? AND kind<>'mobile_bound' AND revoked_at IS NULL")
    .run(now.toISOString(), userId);
}

// 新增青少年关联也会收紧账号权限。和换绑一样留库外凭据，不能恢复到限制生效之前。
export function withInitialMembership<T>(db: DatabaseSync, dataDir: string, actor: AuthActor, age: string, input: {
  isManaged?: boolean; memberUserId?: string | null; memberVerified?: boolean;
  profile?: Record<string, unknown>; preparation?: { id: string; expectedVersion: number };
}, now: Date, create: () => T): T {
  purgeExpiredPreparations(db, dataDir, now);
  const change = () => {
    if (input.preparation) consumePreparation(db, actor, age, input, now);
    if (!input.isManaged && !minorAge(age)) assertSubjectAvailable(db, actor.userId);
    if (input.memberUserId) {
      assertLinkableMember(db, actor, actor.userId, age, input.memberUserId);
      if (actor.sessionKind !== "web" || !input.memberVerified)
        throw new AppError(400, "VERIFY_MEMBER", "请在网页核对并确认关联的是本人账号");
      revokeAccountLogins(db, input.memberUserId, now);
    }
    return create();
  };
  return input.preparation || (age === "a13" && input.memberUserId)
    ? withRevocationReceipt(db, dataDir, change)
    : withTransaction(db, change);
}

export function canChangeMember(actor: AuthActor, p: ProfileRowMeta) {
  return actor.sessionKind === "web" && manages(actor, p) && p.is_managed === 1 && !p.adult_pending &&
    (!minorAge(p.age) || p.owner_user_id === actor.userId) && (p.age !== "a06" || !!p.member_user_id) &&
    (p.identity_state === "active" || p.identity_state === "relink");
}

export function identitySummary(db: DatabaseSync, actor: AuthActor, p: ProfileRowMeta) {
  const name = (id: string | null) => id ? db.prepare("SELECT username FROM users WHERE id=?").get(id)?.username as string : null;
  return {
    identityState: p.identity_state ?? "active", grantId: p.grant_id!,
    ownerUsername: name(p.owner_user_id)!, memberUsername: name(p.member_user_id),
    canChangeMember: canChangeMember(actor, p),
  };
}
