import type { DatabaseSync } from "node:sqlite";
import type { AuthActor } from "../auth/permissions.ts";
import { sha256Hex } from "../crypto/tokens.ts";

// 仅在原服务内校验该次启动的登录归属。既不记录设备名称，也不把凭证送入日历。
export function activityOwner(assignment:string, actor:AuthActor) {
  return sha256Hex(JSON.stringify([assignment,actor.sessionId]));
}

export function sameActivityDevice(db:DatabaseSync,id:string,day:string,assignment:string,actor:AuthActor) {
  return !!db.prepare(`SELECT 1 FROM calendar_entries WHERE profile_id=? AND local_day=? AND id=? AND
    status='published' AND json_extract(intent,'$._activityOwner')=?`)
    .get(id,day,assignment,activityOwner(assignment,actor));
}

// 原登录已失效时只释放「结束、不记完成」。不能据此把继续或完成的资格交给新登录。
export function originalDeviceActive(db: DatabaseSync, id: string, day: string, assignment: string, actor: AuthActor, now: Date) {
  const live = db.prepare("SELECT id FROM auth_sessions WHERE kind<>'web' AND revoked_at IS NULL AND expires_at>? AND absolute_expires_at>?")
    .all(now.toISOString(), now.toISOString());
  return live.some(row => sameActivityDevice(db, id, day, assignment, { ...actor, sessionId: String(row.id) }));
}
