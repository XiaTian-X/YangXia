// 私人录音必须由当前有效课程反查。不能使用公共动图的批量取件路径。
import { open } from "node:fs/promises";
import { constants } from "node:fs";
import type { Context, Hono } from "hono";
import { requireIdentityClient } from "../auth/client-version.ts";
import { requireLiveSession } from "../auth/middleware.ts";
import { assertProfileAccess, type AuthActor } from "../auth/permissions.ts";
import type { ServerContext } from "../context.ts";
import { sha256Hex } from "../crypto/tokens.ts";
import type { CourseDbRow } from "../db/bundle.ts";
import { AppError } from "../db/lock.ts";
import { assertConsent } from "../domain/consent-ops.ts";
import { courseRowToEnvelope } from "../domain/profile-ops.ts";
import { VOICE_BYTES } from "../domain/voice-format.ts";
import { matchVoiceWindow } from "../domain/voice-match.ts";
import { allowedVoicePermissions, resolveVoice } from "../domain/voice-store.ts";

function unavailable(): never {
  throw new AppError(404, "VOICE_UNAVAILABLE", "暂无可用的自录讲解，请按原课跟练。");
}

function courseWindow(ctx: ServerContext, row: CourseDbRow) {
  const t = ctx.templates.current();
  if (row.status !== "active" || !row.batch_id || row.part !== 1 || row.parts !== 1 ||
      row.week !== 1 || row.day !== "A" || row.variant || row.half ||
      row.template_hash !== t.templateHash || row.template_version !== t.version) return null;
  const { envelope } = courseRowToEnvelope(row);
  if (sha256Hex(JSON.stringify(envelope)) !== row.snapshot_hash || envelope.course.id !== row.course_id) return null;
  const window = matchVoiceWindow(envelope.course);
  return window && { courseRecordId: row.id, batchId: row.batch_id, snapshotHash: row.snapshot_hash, ...window };
}

type Mobile = { Variables: { actor: AuthActor } };
export function registerMobileVoices(app: Hono<Mobile>, ctx: ServerContext,
  activeIds: (c: Context, actor: AuthActor, profileId: string) => string[]) {
  // 所有失败均不回显隐藏对象的身份或是否存在。旧补传协议不能用于领取私人录音。
  function checkClient(c: Context<Mobile>) {
    c.header("Cache-Control", "private, no-store");
    requireIdentityClient(c);
    if (c.get("actor").sessionKind === "web" || c.req.header("x-yangxia-voice") !== "1" ||
        !c.req.header("x-yangxia-grant")) unavailable();
  }

  function access(c: Context<Mobile>, id: string) {
    const actor = c.get("actor");
    if (actor.sessionKind === "mobile_bound" && id !== actor.boundProfileId) unavailable();
    const db = ctx.getDb();
    requireLiveSession(db, actor, ctx.now());
    try {
      const meta = assertProfileAccess(db, actor, id, "read_basic");
      if (!meta.grant_id || c.req.header("x-yangxia-grant") !== meta.grant_id ||
          meta.identity_state !== "active" || meta.withdraw_requested_at || meta.has_conflict) unavailable();
      assertConsent(db, ctx.templates.current(), meta, "出课");
    } catch (e) {
      if (e instanceof AppError) unavailable();
      throw e;
    }
    const permissions = allowedVoicePermissions(ctx, actor, id);
    const voice = resolveVoice(ctx, actor, id);
    if (!voice && !permissions.length) return { voice: null, permissions, rows: [] };
    ctx.templates.recheckProfile(db, id, ctx.now());
    const ids = new Set(activeIds(c, actor, id));
    const rows = (db.prepare("SELECT * FROM courses WHERE profile_id=? AND status='active' AND week=1 AND day='A' AND half=0 AND variant=''")
      .all(id) as unknown as CourseDbRow[]).filter(r => ids.has(r.id));
    return { voice, permissions, rows };
  }

  app.get("/api/mobile/profiles/:id/voices", c => {
    checkClient(c);
    const { voice, permissions, rows } = access(c, c.req.param("id"));
    const windows = rows.flatMap(row => courseWindow(ctx, row) ?? []);
    const serverNow = ctx.now().getTime();
    const voices = voice && voice.until > serverNow && permissions.includes(voice.permission)
      ? windows.map(w => ({ ...w, revision: voice.revision, digest: voice.digest, permission: voice.permission, until: voice.until }))
      : [];
    // 已停止默认的许可仅供已开练的同一次继续，不能据此续期或下载。
    return c.json({ serverNow, voices, allowedPermissions: windows.length ? permissions : [] });
  });

  app.get("/api/mobile/courses/:id/voice", async c => {
    checkClient(c);
    const id = c.req.param("id");
    const verify = () => {
      const profile = ctx.getDb().prepare("SELECT profile_id FROM courses WHERE id=?").get(id);
      if (!profile) unavailable();
      const { voice, permissions, rows } = access(c, String(profile.profile_id));
      const row = rows.find(r => r.id === id);
      if (!voice || !row || !permissions.includes(voice.permission) || voice.until <= ctx.now().getTime() ||
          voice.revision !== c.req.header("x-yangxia-voice-revision") ||
          voice.permission !== c.req.header("x-yangxia-voice-permission") ||
          row.snapshot_hash !== c.req.header("x-yangxia-voice-snapshot") || !courseWindow(ctx, row)) unavailable();
      return voice;
    };
    const voice = verify();
    const file = await open(voice.path, constants.O_RDONLY | constants.O_NOFOLLOW).catch(unavailable);
    const wav = new Uint8Array(VOICE_BYTES);
    try {
      const st = await file.stat();
      if (!st.isFile() || st.size !== VOICE_BYTES) unavailable();
      let pos = 0;
      while (pos < wav.length) {
        const { bytesRead } = await file.read(wav, pos, wav.length - pos, pos);
        if (!bytesRead) unavailable();
        pos += bytesRead;
      }
    } finally {
      await file.close();
    }
    // 文件 IO 期间可能发生撤回、退出、改课、重新发布或恢复站点。
    if (sha256Hex(Buffer.from(wav.buffer)) !== verify().digest) unavailable();
    return c.body(wav, 200, { "Content-Type": "audio/wav", "Content-Length": String(wav.byteLength) });
  });
}
