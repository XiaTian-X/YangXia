// 原青少年档案已删除且无法交接时，停服核实后只解除账号限制。无需也不应重建旧档。
import type { DatabaseSync } from "node:sqlite";
import { hashPassword, validatePassword, verifyPassword } from "../crypto/password.ts";
import { writeAuditLog } from "../db/audit.ts";
import { resetCredentials } from "./identity.ts";
import { withRevocationReceipt } from "./ownership-ledger.ts";

export function teenReleaseCandidate(db: DatabaseSync, username: string) {
  const user = db.prepare(`SELECT u.id, u.username, u.password_hash FROM users u
    JOIN teen_accounts t ON t.user_id=u.id
    WHERE u.username=? COLLATE NOCASE AND u.disabled_at IS NULL AND u.role='member'`)
    .get(username) as { id: string; username: string; password_hash: string } | undefined;
  if (!user) throw Error("只能办理仍受青少年限制且已启用的普通账号。");
  if (db.prepare("SELECT 1 FROM profiles WHERE owner_user_id=? OR member_user_id=?").get(user.id, user.id))
    throw Error("账号仍有关联档案。请核对并按成年交接流程办理。");
  return user;
}

export async function releaseTeen(db: DatabaseSync, dataDir: string, seen: ReturnType<typeof teenReleaseCandidate>, password: string) {
  const issue = validatePassword(password);
  if (issue) throw Error(issue);
  if (await verifyPassword(password, seen.password_hash)) throw Error("本人须设置新密码，不能沿用原密码。");
  const hash = await hashPassword(password);
  withRevocationReceipt(db, dataDir, () => {
    const current = teenReleaseCandidate(db, seen.username);
    if (current.id !== seen.id || current.password_hash !== seen.password_hash)
      throw Error("核对期间账号或凭据发生变化。请重新办理。");
    const now = new Date();
    resetCredentials(db, current.id, hash, now);
    db.prepare("DELETE FROM teen_accounts WHERE user_id=?").run(current.id);
    writeAuditLog(db, {
      actorUserId: current.id, action: "cli.teen_release",
      fields: ["teen_accounts", "users.password_hash", "auth_sessions.revoked_at", "pairing_codes"],
      ruleOrReason: "adult_verified_in_person", now,
    });
  });
}
