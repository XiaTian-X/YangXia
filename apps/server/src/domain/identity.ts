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

// 备份、迁机只恢复档案业务。声音副本不入库，索引和授权也不能带往新站点。
// 与 instance_identity 分开轮换，恢复到原机器也不能重新找到旧文件。
export function discardVoiceIndex(db: DatabaseSync) {
  db.exec(`
    DELETE FROM voice_pairings;
    DELETE FROM voice_pack_receipts;
    DELETE FROM voice_pack_grants;
    DELETE FROM voice_pack_releases;
    DELETE FROM voice_pack_series;
    DELETE FROM voice_grants;
    DELETE FROM voice_releases;
    DELETE FROM voice_epochs;
  `);
}

export function revokeRestoredSessions(db: DatabaseSync, now: Date) {
  discardVoiceIndex(db);
  // 只在恢复时分配新代次。导出快照不携带站点许可，重复备份也不因随机代次改变压缩长度。
  db.exec("INSERT INTO voice_epochs VALUES ('site',lower(hex(randomblob(16)))),('restored','1')");
  db.prepare("UPDATE auth_sessions SET revoked_at=? WHERE revoked_at IS NULL").run(now.toISOString());
  db.prepare("DELETE FROM pairing_codes WHERE used_at IS NULL").run();
}
