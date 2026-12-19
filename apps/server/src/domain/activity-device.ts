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
