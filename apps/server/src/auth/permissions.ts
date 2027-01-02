// 四类角色严格白名单权限矩阵（对应需求 A3 与架构 3.3）：
// 1. 独立成年人（is_managed=0）：仅 owner_user_id 本人可读写（管理员在 Web/API 层同样禁止查看）
// 2. 管理员代管子档案（is_managed=1）：管理员/owner 完整管理；
// 3. 13-17 岁可登录账号（member 绑定到 is_managed=1 & age='a13'）：严格白名单（只读本人课程/计划单/模板、交练习记录、改允许范围的 playback）
// 4. 扫码绑定设备（kind='mobile_bound'）：严格路由白名单 + 锁定 bound_profile_id
import type { DatabaseSync } from "node:sqlite";
import { AppError, type ProfileRowMeta } from "../db/lock.ts";

export type SessionKind = "web" | "mobile_account" | "mobile_bound";

export interface AuthActor {
  userId: string;
  username: string;
  role: "admin" | "member";
  sessionId: string;
  sessionKind: SessionKind;
  boundProfileId: string | null;
  viaCookie: boolean;
}

export type ProfileAction =
  | "read_basic"       // 查看档案摘要、课程、计划单
  | "read_detail"      // 查看复盘、评估、审计、完整档案（代管未成年人仅限基本视图与课程/计划单）
  | "manage"           // 建/改档案主体、排课、发布、复盘、评估、菜单、归档、发扫码码
  | "submit_session"   // 提交练习记录
  | "edit_playback";   // 改档案级播放偏好（受安全下限约束）

/** 扫码绑定设备（mobile_bound）严格放行的 (HTTP Method, Path) 白名单。 */
const MOBILE_BOUND_WHITELIST: { method: string; pattern: RegExp }[] = [
  { method: "GET", pattern: /^\/api\/auth\/me$/ },
  { method: "POST", pattern: /^\/api\/auth\/refresh$/ },
  { method: "POST", pattern: /^\/api\/auth\/logout$/ },
  { method: "GET", pattern: /^\/api\/mobile\/profiles$/ },
  { method: "GET", pattern: /^\/api\/mobile\/today$/ },
  { method: "GET", pattern: /^\/api\/mobile\/profiles\/[^/]+\/version$/ },
  { method: "GET", pattern: /^\/api\/mobile\/courses\/[^/]+$/ },
  { method: "GET", pattern: /^\/api\/mobile\/profiles\/[^/]+\/voices$/ },
  { method: "GET", pattern: /^\/api\/mobile\/profiles\/[^/]+\/voice-packs$/ },
  { method: "GET", pattern: /^\/api\/mobile\/courses\/[^/]+\/voice-pack$/ },
  { method: "POST", pattern: /^\/api\/mobile\/profiles\/[^/]+\/voice-plan$/ },
  { method: "GET", pattern: /^\/api\/mobile\/courses\/[^/]+\/voice$/ },
  { method: "POST", pattern: /^\/api\/mobile\/motions\/batch$/ },
  { method: "POST", pattern: /^\/api\/mobile\/sessions$/ },
  { method: "POST", pattern: /^\/api\/mobile\/day-events$/ },
  { method: "PATCH", pattern: /^\/api\/mobile\/playback$/ },
  // 有记录的确认、撤回（S1b）：只能是本人那一份，由 consentActor 按会话认
  { method: "GET", pattern: /^\/api\/mobile\/change-notice$/ },
  { method: "POST", pattern: /^\/api\/mobile\/change-notice$/ },
  { method: "GET", pattern: /^\/api\/mobile\/consents$/ },
  { method: "POST", pattern: /^\/api\/mobile\/consents$/ },
  { method: "POST", pattern: /^\/api\/mobile\/withdraw$/ },
];

export function isAllowedForMobileBound(method: string, path: string): boolean {
  const m = method.toUpperCase();
  return MOBILE_BOUND_WHITELIST.some((r) => r.method === m && r.pattern.test(path));
}

/** 青少年专属账号在解绑或删档后仍受限。待核对的旧关联也按受限处理。 */
export function isTeenMemberAccount(db: DatabaseSync, actor: AuthActor): boolean {
  if (actor.role === "admin") return false;
  const row = db
    .prepare(`SELECT 1 AS ok FROM teen_accounts WHERE user_id=?
      UNION ALL SELECT 1 FROM profiles WHERE is_managed=1 AND member_user_id=? AND age='a13' LIMIT 1`)
    .get(actor.userId,actor.userId) as { ok: number } | undefined;
  return !!row;
}

export const minorAge = (age: string | null) => age === "a06" || age === "a13";
export const pausedIdentity = (p: ProfileRowMeta) => !!p.identity_state && p.identity_state !== "active";
export const manages = (actor: AuthActor, p: ProfileRowMeta) => actor.sessionKind !== "mobile_bound" &&
  (actor.userId === p.owner_user_id || (p.is_managed === 1 && actor.role === "admin"));

/** 监护人的身份只来自未成年档案的持有人。发码、换版、当面办理和最终删除单独检查。 */
export function assertGuardianIfMinor(actor: AuthActor, p: ProfileRowMeta) {
  if (minorAge(p.age) && (actor.userId !== p.owner_user_id || actor.sessionKind === "mobile_bound")) {
    throw new AppError(403, "GUARDIAN_ONLY", "未成年档案的这项操作须由登记监护人办理");
  }
}

export function canPerformOnProfile(actor: AuthActor, profile: ProfileRowMeta, action: ProfileAction): boolean {
  if (pausedIdentity(profile)) return actor.sessionKind === "web" && manages(actor, profile) &&
    (action === "read_basic" || action === "read_detail");
  if (manages(actor, profile)) return true;
  const linked = actor.sessionKind === "mobile_bound" ? actor.boundProfileId === profile.id :
    profile.is_managed === 1 && profile.member_user_id === actor.userId;
  return linked && (action === "read_basic" || action === "submit_session" || action === "edit_playback");
}

export function assertProfileAccess(
  db: DatabaseSync,
  actor: AuthActor,
  profileId: string,
  action: ProfileAction,
  duringHandover = false,
): ProfileRowMeta {
  const row = db.prepare("SELECT * FROM profiles WHERE id = ?").get(profileId) as ProfileRowMeta | undefined;
  if (!row || !canPerformOnProfile(actor, row, action)) {
    // 对无权访问的独立档案不泄露存在性（统一 403/404，这里对越权返回 403 便于明确区分权限）
    if (!row) throw new AppError(404, "PROFILE_NOT_FOUND", "找不到对应档案");
    throw new AppError(403, "FORBIDDEN", "没有权限对该档案执行此操作");
  }
  if (row.adult_pending && actor.sessionKind!=="web") throw new AppError(409,"ADULT_CHANGE_REQUIRED","请先在网页完成成年换版或撤回");
  if (row.adult_pending && !duringHandover && action !== "read_basic" && action !== "read_detail") {
    throw new AppError(409,"ADULT_CHANGE_REQUIRED","交接已完成。请先在评估与复盘中由本人完成成人换版。");
  }
  return row;
}

/** 列出当前登录者有权看到的档案列表（严格遵循四类角色边界）。 */
export function listAccessibleProfiles(db: DatabaseSync, actor: AuthActor): ProfileRowMeta[] {
  if (actor.sessionKind === "mobile_bound") {
    if (!actor.boundProfileId) return [];
    const row = db.prepare("SELECT * FROM profiles WHERE id = ?").get(actor.boundProfileId) as ProfileRowMeta | undefined;
    return row && canPerformOnProfile(actor, row, "read_basic") ? [row] : [];
  }
  if (actor.role === "admin") {
    // 管理员可见：自己拥有的档案 + 所有代管档案；严禁列出其他独立成年人档案
    return (db.prepare("SELECT * FROM profiles WHERE owner_user_id = ? OR is_managed = 1 ORDER BY created_at ASC")
      .all(actor.userId) as unknown as ProfileRowMeta[]).filter(p => canPerformOnProfile(actor, p, "read_basic"));
  }
  return (db
    .prepare("SELECT * FROM profiles WHERE owner_user_id = ? OR member_user_id = ? ORDER BY created_at ASC")
    .all(actor.userId, actor.userId) as unknown as ProfileRowMeta[]).filter(p => canPerformOnProfile(actor, p, "read_basic"));
}
