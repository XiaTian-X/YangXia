import type { Hono } from "hono";
import { z } from "zod";
import type { AuthActor } from "../auth/permissions.ts";
import type { ServerContext } from "../context.ts";
import { newId } from "../crypto/tokens.ts";
import { writeAuditLog } from "../db/audit.ts";
import { AppError, withTransaction } from "../db/lock.ts";
import { requireVoiceAdmin, voiceAdminVisible } from "../domain/voice-store.ts";

const schema = z.object({
  longId: z.string().uuid(), longVersion: z.string().length(64),
  shortRevision: z.string().min(1).max(128),
  action: z.enum(["pair", "remove"]), approved: z.literal(true),
  evidence: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/).optional(),
}).strict();

function changed(): never {
  throw new AppError(409, "PAIR_CHANGED", "可用声音或关联有变化。请刷新后核对两份声音。");
}

// 关联只证明同一已核来源，不新增收听对象，也不允许把合成音当成本人录音。
export function registerVoicePairings(app: Hono<{ Variables: { actor: AuthActor } }>, ctx: ServerContext) {
  const path = "/api/admin/voice-pairings";
  app.get(path, (c) => {
    const actor = c.get("actor");
    requireVoiceAdmin(ctx, actor);
    c.header("Cache-Control", "private, no-store");
    const pairs = ctx.getDb().prepare("SELECT release_id AS longId,short_revision AS shortRevision FROM voice_pairings WHERE author_id=?")
      .all(actor.userId);
    return c.json({ pairs });
  });
  app.post(path, async (c) => {
    const input = schema.parse(await c.req.json());
    const actor = c.get("actor");
    const db = ctx.getDb();
    withTransaction(db, () => {
      const { rows, version } = voiceAdminVisible(ctx, actor);
      const long = rows.find((r) => r.id === input.longId && r.author_id === actor.userId);
      if (!long || version !== input.longVersion) changed();
      const args = [actor.userId, long.id, input.shortRevision];
      if (input.action === "remove") {
        if (!db.prepare("DELETE FROM voice_pairings WHERE author_id=? AND release_id=? AND short_revision=?").run(...args).changes) changed();
      } else {
        const short = db.prepare(`SELECT content_id,compat_id FROM voice_pack_releases WHERE author_id=? AND revision=?
          AND status='active' AND scope=? AND source_kind='recorded' AND (valid_until='until-revoked' OR valid_until>?)`)
          .get(actor.userId, input.shortRevision, long.scope, ctx.now().toISOString());
        if (!short || long.status !== "active" || !input.evidence ||
            db.prepare("SELECT id FROM voice_pairings WHERE author_id=? AND release_id=? AND short_revision=?").get(...args)) changed();
        db.prepare(`INSERT INTO voice_pairings
          (id,author_id,release_id,revision,digest,short_content,short_compat,short_revision,evidence,updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?)`).run(newId(),actor.userId,long.id,long.revision,long.digest,
            short.content_id!,short.compat_id!,input.shortRevision,input.evidence,ctx.now().toISOString());
      }
      db.prepare("UPDATE voice_releases SET edit=? WHERE id=?").run(newId(),long.id);
      writeAuditLog(db, {actorUserId:actor.userId, actorSessionId:actor.sessionId, action:"voice."+input.action, now:ctx.now()});
    });
    return c.json({ok:true});
  });
}
