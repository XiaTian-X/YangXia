// 私人录音必须由当前有效课程反查。不能使用公共动图的批量取件路径，也不能跨稿本借用授权。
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
import { matchVoiceWindows } from "../domain/voice-match.ts";
import { DEFAULT_SCRIPT_ID, isValidTimbreId } from "../domain/voice-scripts.ts";
import { allowedVoicePermissions, resolveVoiceForScript, type ResolvedVoice } from "../domain/voice-store.ts";

function unavailable(): never {
  throw new AppError(404, "VOICE_UNAVAILABLE", "暂无可用的自录讲解，请按原课跟练。");
}

function courseWindows(ctx: ServerContext, row: CourseDbRow, proto: 1 | 2) {
  const t = ctx.templates.current();
  if (
    row.status !== "active" ||
    !row.batch_id ||
    row.part !== 1 ||
    row.parts !== 1 ||
    row.variant ||
    row.half ||
    row.template_hash !== t.templateHash ||
    row.template_version !== t.version
  ) {
    return [];
  }
  // v1 客户端仅识别第 1 周 A 日单段 T022-r1，严禁向 v1 下发多段或非 T022-r1 条目导致旧端缓存抛错。
  if (proto === 1 && (row.week !== 1 || row.day !== "A")) return [];
  const { envelope } = courseRowToEnvelope(row);
  if (sha256Hex(JSON.stringify(envelope)) !== row.snapshot_hash || envelope.course.id !== row.course_id) return [];
  const matched = matchVoiceWindows(envelope.course).map((w) => ({
    courseRecordId: row.id,
    batchId: row.batch_id!,
    snapshotHash: row.snapshot_hash,
    ...w,
  }));
  return proto === 1 ? matched.filter((w) => w.scriptId === DEFAULT_SCRIPT_ID).slice(0, 1) : matched;
}

type Mobile = { Variables: { actor: AuthActor } };
export function registerMobileVoices(
  app: Hono<Mobile>,
  ctx: ServerContext,
  activeIds: (c: Context, actor: AuthActor, profileId: string) => string[],
) {
  // 所有失败均不回显隐藏对象的身份或是否存在。旧补传协议不能用于领取私人录音。
  function checkClient(c: Context<Mobile>): { proto: 1 | 2; requestedTimbre: string | null } {
    c.header("Cache-Control", "private, no-store");
    const v = c.req.header("x-yangxia-voice");
    // 同样的 404 也可能来自只懂协议 1 的旧服务端，拒绝时仍须表明支持的协议。
    if (v === "2") c.header("X-YangXia-Voice", "2");
    requireIdentityClient(c);
    if (c.get("actor").sessionKind === "web" || (v !== "1" && v !== "2") || !c.req.header("x-yangxia-grant")) {
      unavailable();
    }
    const proto: 1 | 2 = v === "2" ? 2 : 1;
    const rawTimbre = proto === 2 ? c.req.header("x-yangxia-voice-timbre")?.trim() : undefined;
    const requestedTimbre = rawTimbre && isValidTimbreId(rawTimbre) ? rawTimbre : null;
    return { proto, requestedTimbre };
  }

  function access(c: Context<Mobile>, id: string) {
    const actor = c.get("actor");
    if (actor.sessionKind === "mobile_bound" && id !== actor.boundProfileId) unavailable();
    const db = ctx.getDb();
    requireLiveSession(db, actor, ctx.now());
    try {
      const meta = assertProfileAccess(db, actor, id, "read_basic");
      if (
        !meta.grant_id ||
        c.req.header("x-yangxia-grant") !== meta.grant_id ||
        meta.identity_state !== "active" ||
        meta.withdraw_requested_at ||
        meta.has_conflict
      ) {
        unavailable();
      }
      assertConsent(db, ctx.templates.current(), meta, "出课");
    } catch (e) {
      if (e instanceof AppError) unavailable();
      throw e;
    }
    const permissions = allowedVoicePermissions(ctx, actor, id);
    if (!permissions.length) return { permissions, rows: [] as CourseDbRow[] };
    ctx.templates.recheckProfile(db, id, ctx.now());
    const ids = new Set(activeIds(c, actor, id));
    const rows = (
      db
        .prepare("SELECT * FROM courses WHERE profile_id=? AND status='active' AND half=0 AND variant='' AND part=1 AND parts=1")
        .all(id) as unknown as CourseDbRow[]
    ).filter((r) => ids.has(r.id));
    return { permissions, rows };
  }

  app.get("/api/mobile/profiles/:id/voices", (c) => {
    const { proto, requestedTimbre } = checkClient(c);
    const id = c.req.param("id");
    const actor = c.get("actor");
    const { permissions, rows } = access(c, id);
    const windows = rows.flatMap((row) => courseWindows(ctx, row, proto));
    const serverNow = ctx.now().getTime();
    const resolvedByScript = new Map<string, ResolvedVoice | null>();
    const resolveScript = (scriptId: string) => {
      if (!resolvedByScript.has(scriptId)) {
        resolvedByScript.set(scriptId, resolveVoiceForScript(ctx, actor, id, scriptId, requestedTimbre));
      }
      return resolvedByScript.get(scriptId) ?? null;
    };

    const voices = windows.flatMap((w) => {
      const voice = resolveScript(w.scriptId);
      if (!voice || voice.until <= serverNow || !permissions.includes(voice.permission)) return [];
      const baseEntry = {
        courseRecordId: w.courseRecordId,
        batchId: w.batchId,
        snapshotHash: w.snapshotHash,
        itemIndex: w.itemIndex,
        phaseGroup: w.phaseGroup,
        narrationHash: w.narrationHash,
        revision: voice.revision,
        digest: voice.digest,
        permission: voice.permission,
        until: voice.until,
      };
      return [
        proto === 2
          ? { ...baseEntry, scriptId: voice.scriptId, timbre: voice.timbre, wavBytes: voice.wavBytes }
          : baseEntry,
      ];
    });
    // 已停止默认的许可仅供已开练的同一次继续，不能据此续期或下载。
    return c.json({ serverNow, voices, allowedPermissions: windows.length ? permissions : [] });
  });

  app.get("/api/mobile/courses/:id/voice", async (c) => {
    const { proto, requestedTimbre } = checkClient(c);
    const id = c.req.param("id");
    const actor = c.get("actor");
    const verify = (): ResolvedVoice => {
      const profile = ctx.getDb().prepare("SELECT profile_id FROM courses WHERE id=?").get(id);
      if (!profile) unavailable();
      const profileId = String(profile.profile_id);
      const { permissions, rows } = access(c, profileId);
      const row = rows.find((r) => r.id === id);
      if (!row || row.snapshot_hash !== c.req.header("x-yangxia-voice-snapshot")) unavailable();
      const windows = courseWindows(ctx, row, proto);
      if (!windows.length) unavailable();
      const revHeader = c.req.header("x-yangxia-voice-revision") ?? "";
      const permHeader = c.req.header("x-yangxia-voice-permission") ?? "";
      const scriptHeader = proto === 2 ? c.req.header("x-yangxia-voice-script")?.trim() : undefined;
      const nowMs = ctx.now().getTime();
      const distinctScripts = [...new Set(windows.map((w) => w.scriptId))];
      for (const scriptId of distinctScripts) {
        if (scriptHeader && scriptId !== scriptHeader) continue;
        const voice = resolveVoiceForScript(ctx, actor, profileId, scriptId, requestedTimbre);
        if (
          voice &&
          permissions.includes(voice.permission) &&
          voice.until > nowMs &&
          voice.revision === revHeader &&
          voice.permission === permHeader
        ) {
          return voice;
        }
      }
      unavailable();
    };

    const voice = verify();
    const file = await open(voice.path, constants.O_RDONLY | constants.O_NOFOLLOW).catch(unavailable);
    const wav = new Uint8Array(voice.wavBytes);
    try {
      const st = await file.stat();
      if (!st.isFile() || st.size !== voice.wavBytes) unavailable();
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
    const confirmed = verify();
    if (confirmed.wavBytes !== wav.byteLength || sha256Hex(Buffer.from(wav.buffer)) !== confirmed.digest) unavailable();
    return c.body(wav, 200, { "Content-Type": "audio/wav", "Content-Length": String(wav.byteLength) });
  });
}
