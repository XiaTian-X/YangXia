import type { DatabaseSync } from "node:sqlite";
import type { AuthActor } from "../auth/permissions.ts";
import { AppError } from "../db/lock.ts";

export function assertSubjectAvailable(db: DatabaseSync, account: string, exceptId = "") {
  if (db.prepare("SELECT 1 FROM intake_preparations WHERE subject=? AND id<>?").get(account, exceptId)) {
    throw new AppError(409, "SUBJECT_IN_USE", "该账号的本人位置已有待开始记录，请在“家庭与档案”继续准备；代管的请联系建档人核对。");
  }
  if (db.prepare("SELECT 1 FROM profile_subjects WHERE subject=? AND id<>? AND identity_state<>'history'").get(account, exceptId)) {
    throw new AppError(409, "SUBJECT_IN_USE", "该账号已有本人档案或待核对的本人关系，请先核对。不能借另一份档案继续训练。");
  }
}

export function assertLinkableMember(
  db: DatabaseSync,
  actor: AuthActor,
  owner: string,
  age: string | null,
  member: string,
  exceptId = "",
) {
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
  if (
    age === "a13" &&
    (account.role !== "member" ||
      db.prepare("SELECT 1 FROM profiles WHERE owner_user_id=?").get(member) ||
      db.prepare("SELECT 1 FROM intake_preparations WHERE owner_user_id=?").get(member))
  ) {
    throw new AppError(409, "TEEN_ACCOUNT_REQUIRED", "青少年须使用专属普通账号，不能兼任管理或监护");
  }
  assertSubjectAvailable(db, member, exceptId);
}
