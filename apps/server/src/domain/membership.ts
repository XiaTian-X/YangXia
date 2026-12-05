// 本人位置和管理权限分开。身份校验在写入所用的同一事务中执行。
import type { DatabaseSync } from "node:sqlite";
import { type AuthActor, minorAge, manages } from "../auth/permissions.ts";
import { withRevocationReceipt } from "./ownership-ledger.ts";
import { AppError, withTransaction, type ProfileRowMeta } from "../db/lock.ts";

export function assertSubjectAvailable(db: DatabaseSync, account: string, exceptId = "") {
  if (db.prepare("SELECT 1 FROM profile_subjects WHERE subject=? AND id<>? AND identity_state<>'history'")
    .get(account, exceptId)) {
    throw new AppError(409, "SUBJECT_IN_USE", "该账号已有本人档案或待核对的本人关系，请先核对。不能借另一份档案继续训练。");
  }
}

export function assertLinkableMember(db: DatabaseSync, actor: AuthActor, owner: string, age: string | null, member: string, exceptId = "") {
  if (member === owner || member === actor.userId)
    throw new AppError(400, "MEMBER_IS_MANAGER", "不能把持有人或操作人关联为代管本人");
  assertExistingMember(db, age, member, exceptId);
}

export function assertExistingMember(db: DatabaseSync, age: string | null, member: string, exceptId: string) {
  const account = db.prepare("SELECT role FROM users WHERE id=? AND disabled_at IS NULL").get(member);
  if (!account) throw new AppError(404, "MEMBER_NOT_FOUND", "关联的成员账号不存在或已停用");
  if (age !== "a13" && db.prepare("SELECT 1 FROM teen_accounts WHERE user_id=?").get(member))
    throw new AppError(409, "TEEN_ACCOUNT_RESTRICTED", "这是青少年专属账号。请先核对是否应办理成年交接。");
  if (age === "a06") throw new AppError(400, "CHILD_NO_LOGIN", "6–12 岁不关联本人登录账号");
  if (age === "a13" && (account.role !== "member" ||
      db.prepare("SELECT 1 FROM profiles WHERE owner_user_id=?").get(member))) {
    throw new AppError(409, "TEEN_ACCOUNT_REQUIRED", "青少年须使用专属普通账号，不能兼任管理或监护");
  }
  assertSubjectAvailable(db, member, exceptId);
}

// 新关联不自动交给该账号早先登录的设备。由此账号为其他家人签发的单档扫码会话不受影响。
export function revokeAccountLogins(db: DatabaseSync, userId: string, now: Date) {
  db.prepare("UPDATE auth_sessions SET revoked_at=? WHERE user_id=? AND kind<>'mobile_bound' AND revoked_at IS NULL")
    .run(now.toISOString(), userId);
}

// 新增青少年关联也会收紧账号权限。和换绑一样留库外凭据，不能恢复到限制生效之前。
export function withInitialMembership<T>(db: DatabaseSync, dataDir: string, actor: AuthActor, age: string, input: {
  isManaged?: boolean; memberUserId?: string | null; memberVerified?: boolean;
}, now: Date, create: () => T): T {
  const change = () => {
    if (!input.isManaged && !minorAge(age)) assertSubjectAvailable(db, actor.userId);
    if (input.memberUserId) {
      assertLinkableMember(db, actor, actor.userId, age, input.memberUserId);
      if (actor.sessionKind !== "web" || !input.memberVerified)
        throw new AppError(400, "VERIFY_MEMBER", "请在网页核对并确认关联的是本人账号");
      revokeAccountLogins(db, input.memberUserId, now);
    }
    return create();
  };
  return age === "a13" && input.memberUserId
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
