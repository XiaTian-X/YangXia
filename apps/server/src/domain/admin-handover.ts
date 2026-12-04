import type { DatabaseSync } from "node:sqlite";
import { writeAuditLog } from "../db/audit.ts";
import { withTransaction } from "../db/lock.ts";

/** 宿主机停服维护。只撤管理权限，档案归属须另走双方交接。 */
export function stepDownAdmin(db: DatabaseSync, leaving: string, remaining: string, now = new Date()) {
  const at = now.toISOString();
  withTransaction(db, () => {
    const admin = (name: string) => db.prepare(
      "SELECT id FROM users WHERE username=? COLLATE NOCASE AND role='admin' AND disabled_at IS NULL"
    ).get(name) as { id: string } | undefined;
    const from = admin(leaving);
    const to = admin(remaining);
    if (!from || !to || from.id === to.id) throw Error("请指定两位不同且仍启用的管理员");
    if (db.prepare("SELECT 1 FROM profiles WHERE member_user_id=? AND age IN ('a06','a13')").get(to.id))
      throw Error("不能由未成年成员账号接任");
    if (!db.prepare(`SELECT 1 FROM auth_sessions WHERE user_id=? AND kind='web'
        AND revoked_at IS NULL AND expires_at>? AND absolute_expires_at>?`).get(to.id,at,at))
      throw Error("请接任管理员先登录网页，核对可管理系统并保持登录，再停服操作");
    db.prepare("UPDATE users SET role='member' WHERE id=?").run(from.id);
    db.prepare("UPDATE auth_sessions SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL").run(at,from.id);
    db.prepare("DELETE FROM pairing_codes WHERE created_by=? AND used_at IS NULL").run(from.id);
    writeAuditLog(db, {
      actorUserId: from.id, action: "cli.admin_step_down",
      fields: ["users.role","auth_sessions.revoked_at","pairing_codes"], ruleOrReason: "host_cli_step_down", now,
    });
  });
}
