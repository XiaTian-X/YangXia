import type { DatabaseSync } from "node:sqlite";
import { newId } from "../crypto/tokens.ts";
import { AppError } from "../db/lock.ts";

export function mobileIdentity(db: DatabaseSync, principalId: string) {
  const instanceId = db.prepare("SELECT id FROM instance_identity WHERE singleton=1").get()?.id;
  if (typeof instanceId !== "string" || !/^[0-9a-f]{32}$/.test(instanceId)) throw new AppError(503, "INSTANCE_MISSING", "无法核实服务身份，请检查数据库。");
  return { instanceId, principalId };
}

// 仅在改变关系的事务内、写新关系之前调用。原账号即便稍后重新获得权限，也不能续用旧设备。
export function rotateGrant(db: DatabaseSync, profileId: string, now: Date) {
  db.prepare(`UPDATE auth_sessions SET revoked_at=? WHERE revoked_at IS NULL AND
    (bound_profile_id=? OR (kind='mobile_account' AND user_id IN (
      SELECT u.id FROM users u JOIN profiles p ON p.id=?
       WHERE u.id=p.owner_user_id OR u.id=p.member_user_id OR (p.is_managed=1 AND u.role='admin')
    )))`).run(now.toISOString(), profileId, profileId);
  db.prepare("DELETE FROM pairing_codes WHERE profile_id=?").run(profileId);
  db.prepare("UPDATE profiles SET grant_id=?,grant_changed=1 WHERE id=?").run(newId(), profileId);
}

export function resetCredentials(db: DatabaseSync, userId: string, hash: string, now: Date) {
  if (!db.prepare("UPDATE users SET password_hash=? WHERE id=?").run(hash, userId).changes)
    throw new AppError(404, "USER_NOT_FOUND", "找不到对应账号");
  db.prepare("UPDATE auth_sessions SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL").run(now.toISOString(), userId);
  db.prepare("DELETE FROM pairing_codes WHERE created_by=? AND used_at IS NULL").run(userId);
}

export function revokeRestoredSessions(db: DatabaseSync, now: Date) {
  db.prepare("UPDATE auth_sessions SET revoked_at=? WHERE revoked_at IS NULL").run(now.toISOString());
  db.prepare("DELETE FROM pairing_codes WHERE used_at IS NULL").run();
}
