// 家里两人当面交接。待接收邀请只在这次服务进程内有效，不随备份恢复。
// 新账号凭本人登录和当面取得的交接编号接收，接收前不能用编号读取任何档案内容。
import type { DatabaseSync } from "node:sqlite";
import type { Hono } from "hono";
import { z } from "zod";
import { addDays, ageAt, assessRules, dateInZone, profileDayState } from "@yangxia/course-core";
import type { ServerContext } from "../context.ts";
import { assertProfileAccess, type AuthActor } from "../auth/permissions.ts";
import { AppError, type ProfileRowMeta } from "../db/lock.ts";
import { loadProfileState } from "../db/bundle.ts";
import { writeAuditLog } from "../db/audit.ts";
import { assertNotWithdrawn } from "../domain/consent-ops.ts";
import { hasActiveProfileTurn } from "../agent/service.ts";
import { newId, sha256Hex } from "../crypto/tokens.ts";
import { hashPassword, validatePassword, verifyPassword } from "../crypto/password.ts";
import { assertSubjectAvailable } from "../domain/membership.ts";
import { rotateGrant } from "../domain/identity.ts";
import { withOwnershipReceipt } from "../domain/ownership-ledger.ts";

type Invitation = {
  id: string; profile: string; code: string; owner: string; recipient: string; version: number;
  credentials: string; today: string; expires: number; withdrawal: unknown;
};
type Account = { id: string; username: string; role: string; password_hash: string };
const stop = (message: string): never => { throw new AppError(409, "HANDOVER_NOT_READY", message); };
const changed = (): never => stop("交接未完成。请当面核对账号和代号，刷新后由原持有人重新发起。");
const verified = { code: z.string().min(1).max(40), adult: z.literal(true), devices: z.literal(true), access: z.literal(true) };
const Offer = z.object({ ...verified, recipient: z.string().min(1).max(100), expectedVersion: z.number().int().positive() }).strict();
const Accept = z.object({ ...verified, id: z.string().uuid(), password: z.string().min(8).max(128) }).strict();

function web(db: DatabaseSync, actor: AuthActor, now: Date) {
  const session = db.prepare("SELECT * FROM auth_sessions WHERE id=? AND user_id=? AND kind='web' AND revoked_at IS NULL AND expires_at>? AND absolute_expires_at>?")
    .get(actor.sessionId, actor.userId, now.toISOString(), now.toISOString());
  if (actor.sessionKind !== "web" || !session) throw new AppError(403, "HANDOVER_WEB_ONLY", "请使用各自的网页账号当面办理");
}

// 发起后可以退出再由接收人登录。任一方重置密码都会使原邀请失效，包括停服命令重置。
function credentials(db: DatabaseSync, owner: string, recipient: string) {
  const rows = db.prepare("SELECT id,password_hash FROM users WHERE id IN (?,?) AND disabled_at IS NULL ORDER BY id").all(owner, recipient);
  return sha256Hex(JSON.stringify(rows));
}

function lastWithdrawal(db: DatabaseSync, id: string) {
  return db.prepare("SELECT id FROM withdrawals WHERE profile_id=? ORDER BY rowid DESC LIMIT 1").get(id)?.id;
}

function ready(ctx: ServerContext, meta: ProfileRowMeta, recipient: string, now: Date) {
  const db = ctx.getDb(), t = ctx.templates.current(), ar = assessRules(t.rules);
  assertNotWithdrawn(meta);
  if (meta.identity_state !== "active" || meta.age !== "a13" || meta.adult_pending || !ar) return changed();
  const owner = db.prepare("SELECT role FROM users WHERE id=? AND disabled_at IS NULL").get(meta.owner_user_id);
  if (owner?.role === "admin") return stop("原持有人仍有管理员权限。先建立并核实可信的接任管理员，移交主机、密钥和备份权限，按维护说明停服交出管理员身份，再重新登录。");
  if (!owner || recipient === meta.owner_user_id || (meta.member_user_id && meta.member_user_id !== recipient)) return changed();
  if (meta.member_user_id !== recipient && db.prepare("SELECT 1 FROM teen_accounts WHERE user_id=?").get(recipient))
    return stop("这个青少年账号没有关联本档案，不能借其他档案的交接解除限制。请先核对归属。");
  const to = db.prepare("SELECT * FROM users WHERE id=? AND role='member' AND disabled_at IS NULL").get(recipient) as Account | undefined;
  if (!to || db.prepare("SELECT 1 FROM profiles WHERE id<>? AND (owner_user_id=? OR member_user_id=?)").get(meta.id, recipient, recipient))
    return stop("请指定本人单独使用的普通账号。已有本人关联账号时使用该账号，接收账号不能关联其他档案。");
  assertSubjectAvailable(db, recipient, meta.id);
  const { bundle } = loadProfileState(db, meta.id);
  const p = bundle.profile, today = dateInZone(now, meta.timezone);
  const at = ageAt(p, today, ar.assess);
  // 仍只有学段的旧档先由双方确认确已成年，换版时在本人告知后按出生年月再查。
  const graduated = !p.birth && at.graduated;
  if (at.age !== "a18" && !graduated) return stop("请在已毕业且本人已满十八岁时办理");
  const last = p.segments.at(-1);
  if (last.week % 4 || addDays(last.start, 7) > today) return stop("请在这一段或这一轮的四周边界办理");
  // 这些追问只能由本人在原手机补答。交接会注销设备，须先补完并同步。
  if (profileDayState(bundle, t, today).pendingIds.length) return stop("请本人先在原手机补完待答的安全问题并同步，再办理交接。停练、医生要求和其他限制仍随档案保留。");
  // 交接只转移归属。既有停练、就医、复盘和评估要求仍由本人接收后处理。
  if (hasActiveProfileTurn(db, meta.id)) return stop("请等关联对话结束后再交接");
  return { today, to };
}

export function registerHandoverRoutes(app: Hono<{ Variables: { actor: AuthActor } }>, ctx: ServerContext) {
  // 用数据库连接隔离恢复前后的邀请，同一档案重新发起会取消旧邀请。
  const pending = new WeakMap<DatabaseSync, Map<string, Invitation>>();
  const invites = (db: DatabaseSync) => {
    let map = pending.get(db);
    if (!map) { map = new Map(); pending.set(db, map); }
    for (const [id, inv] of map) if (inv.expires <= ctx.now().getTime()) map.delete(id);
    return map;
  };
  app.post("/api/profiles/:id/handover", async c => {
    const body = Offer.parse(await c.req.json());
    const actor = c.get("actor"), db = ctx.getDb(), now = ctx.now();
    web(db, actor, now);
    const meta = assertProfileAccess(db, actor, c.req.param("id"), "manage");
    if (meta.owner_user_id !== actor.userId || meta.version !== body.expectedVersion || meta.code !== body.code) return changed();
    const recipient = db.prepare("SELECT id FROM users WHERE username=? COLLATE NOCASE").get(body.recipient)?.id;
    if (typeof recipient !== "string") return changed();
    const { today } = ready(ctx, meta, recipient, now);
    const id = newId(), expires = now.getTime() + 10 * 60_000;
    invites(db).set(meta.id, { id, profile: meta.id, code: meta.code, owner: actor.userId, recipient, version: meta.version, today, expires, credentials: credentials(db, actor.userId, recipient), withdrawal: lastWithdrawal(db, meta.id) });
    return c.json({ id, expires: new Date(expires).toISOString() });
  });
  app.delete("/api/profiles/:id/handover", c => {
    const db = ctx.getDb(), actor = c.get("actor");
    web(db, actor, ctx.now());
    const meta = assertProfileAccess(db, actor, c.req.param("id"), "manage");
    if (meta.owner_user_id !== actor.userId) return changed();
    invites(db).delete(meta.id);
    return c.json({ ok: true });
  });
  app.post("/api/handover/accept", async c => {
    const body = Accept.parse(await c.req.json());
    const db = ctx.getDb(), actor = c.get("actor");
    web(db, actor, ctx.now());
    const inv = [...invites(db).values()].find(x => x.id === body.id && x.recipient === actor.userId && x.code === body.code);
    if (!inv) return changed();
    const old = db.prepare("SELECT password_hash FROM users WHERE id=?").get(actor.userId)?.password_hash;
    if (typeof old !== "string" || validatePassword(body.password) || await verifyPassword(body.password, old))
      return stop("请本人单独设置新的密码，不能沿用原密码");
    const hash = await hashPassword(body.password, ctx.scrypt);
    if (ctx.getDb() !== db) return changed();
    withOwnershipReceipt(db, ctx.config.dataDir, inv.profile, inv.owner, actor.userId, () => {
      const now = ctx.now(), iso = now.toISOString();
      web(db, actor, now);
      const meta = db.prepare("SELECT * FROM profiles WHERE id=?").get(inv.profile) as ProfileRowMeta | undefined;
      if (!meta || invites(db).get(inv.profile) !== inv || meta.owner_user_id !== inv.owner ||
        meta.version !== inv.version || meta.code !== inv.code || lastWithdrawal(db, meta.id) !== inv.withdrawal) return changed();
      const { today, to } = ready(ctx, meta, actor.userId, now);
      if (today !== inv.today || to.password_hash !== old || inv.credentials !== credentials(db, inv.owner, inv.recipient)) return changed();
      const id = inv.profile;
      rotateGrant(db, id, now);
      db.prepare("DELETE FROM teen_accounts WHERE user_id=?").run(actor.userId);
      db.prepare("UPDATE users SET password_hash=? WHERE id=?").run(hash, actor.userId);
      db.prepare("UPDATE auth_sessions SET revoked_at=? WHERE revoked_at IS NULL AND (bound_profile_id=? OR user_id IN (?,?))").run(iso, id, inv.owner, actor.userId);
      db.prepare("UPDATE agent_threads SET sealed=1 WHERE profile_id=?").run(id);
      db.prepare("UPDATE agent_pending_confirmations SET status='cancelled' WHERE (profile_id=? OR thread_id IN (SELECT id FROM agent_threads WHERE profile_id=?)) AND status IN ('pending','processing')").run(id, id);
      db.prepare("UPDATE consents SET withdrawn_at=? WHERE profile_id=? AND withdrawn_at IS NULL").run(iso, id);
      db.prepare("UPDATE courses SET status='invalidated',invalidated_reason='成年交接后重新核对并发布',updated_at=? WHERE profile_id=? AND status='active'").run(iso, id);
      db.prepare("UPDATE profiles SET owner_user_id=?,is_managed=0,member_user_id=NULL,adult_pending=1,version=version+1,updated_at=? WHERE id=?")
        .run(actor.userId, iso, id);
      for (const user of [inv.owner, actor.userId]) writeAuditLog(db, {
        actorUserId: user, profileId: id, action: "profile.handover",
        fields: ["owner_user_id", "is_managed", "member_user_id", "consents", "courses"], ruleOrReason: user === inv.owner ? "offered" : "accepted", now
      });
    });
    invites(db).delete(inv.profile);
    return c.json({ ok: true });
  });
}
