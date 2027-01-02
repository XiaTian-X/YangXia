// 私人录音必须由当前有效课程反查。不能使用公共动图的批量取件路径，也不能跨稿本借用授权。
import { z } from "zod";
import { packBinding, pairsForPack, shortCourse } from "../domain/voice-course.ts";
import { voicePackRights, readVoicePack } from "../domain/voice-pack-store.ts";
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

  function access(c: Context<Mobile>, id: string, includeShort=false) {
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
    if (!includeShort && !permissions.length) return { permissions, rows: [] as CourseDbRow[] };
    ctx.templates.recheckProfile(db, id, ctx.now());
    const ids = new Set(activeIds(c, actor, id));
    const rows = (
      db
        .prepare("SELECT * FROM courses WHERE profile_id=? AND status='active' AND half=0 AND variant='' AND part=1 AND parts=1")
        .all(id) as unknown as CourseDbRow[]
    ).filter((r) => ids.has(r.id));
    return { permissions, rows };
  }

  function requirePack(c:Context<Mobile>) {
    if (c.req.header("x-yangxia-voice-pack") !== "1") unavailable();
    c.header("X-YangXia-Voice-Pack","1");
    if (checkClient(c).proto !== 2) unavailable();
  }

  app.get("/api/mobile/profiles/:id/voice-packs",(c)=>{
    requirePack(c);
    const id = c.req.param("id");
    const {rows} = access(c,id,true);
    const eligible = rows.flatMap((r)=>shortCourse(ctx,r) ?? []);
    const {packs,allowedPermissions,blockedContentIds} = voicePackRights(ctx,c.get("actor"),id);
    const serverNow = ctx.now().getTime();
    const active = packs.filter(p=>p.canStart && p.until>serverNow).map(packBinding);
    // 停用信号与可新用清单分开。即使课程已被撤下，也须能停用已发到本档的同内容副本。
    const control = c.req.header("x-yangxia-voice-blocks") === "1";
    return c.json({serverNow, allowedPermissions:eligible.length?allowedPermissions:[],
      ...(control ? { contentControl: 1, blockedContentIds } : {}),
      packs:eligible.flatMap(row=>active.map(p=>({...row,...p})))});
  });

  app.get("/api/mobile/courses/:id/voice-pack",(c)=>{
    requirePack(c);
    const id = c.req.param("id");
    const verify = () => {
      const profile = ctx.getDb().prepare("SELECT profile_id FROM courses WHERE id=?").get(id);
      if (!profile) unavailable();
      const profileId = String(profile.profile_id);
      const row = access(c, profileId, true).rows.find(r=>r.id===id);
      if (!row || row.snapshot_hash!==c.req.header("x-yangxia-voice-snapshot") || !shortCourse(ctx,row)) unavailable();
      return voicePackRights(ctx,c.get("actor"),profileId).packs.find(p=>p.canStart && p.until>ctx.now().getTime() &&
        p.permission === c.req.header("x-yangxia-voice-permission") && p.revision === c.req.header("x-yangxia-voice-revision")) ?? unavailable();
    };
    const pack = verify();
    let data:Buffer;
    try { data=readVoicePack(ctx,pack); } catch { return unavailable(); }
    const current=verify();
    if(current.contentId!==pack.contentId || current.compatId!==pack.compatId || data.length!==current.bytes) unavailable();
    return c.body(new Uint8Array(data),200,{"Content-Type":"application/octet-stream","Content-Length":String(data.length)});
  });

  const choicesSchema = z.object({choices:z.array(z.object({
    courseRecordId:z.string().min(1).max(160), snapshotHash:z.string().regex(/^[0-9a-f]{64}$/),
    timbre:z.string().refine(isValidTimbreId).nullish(),shortRevision:z.string().uuid().nullish(),
  }).strict()).max(128)}).strict();
  app.post("/api/mobile/profiles/:id/voice-plan", async (c)=>{
    if (checkClient(c).proto!==2 || c.req.header("x-yangxia-voice-plan")!=="1") unavailable();
    const {choices} = choicesSchema.parse(await c.req.json());
    const desired = new Map(choices.map(x=>[x.courseRecordId,x]));
    if(desired.size!==choices.length) unavailable();
    const id = c.req.param("id");
    const actor=c.get("actor");
    const {permissions,rows}=access(c,id);
    const {packs}=voicePackRights(ctx,actor,id);
    const serverNow=ctx.now().getTime();
    const voices=rows.flatMap(row=>{
      const choice=desired.get(row.id);
      if(!choice || choice.snapshotHash!==row.snapshot_hash) return [];
      const pack=choice.shortRevision && shortCourse(ctx,row) ? packs.find(p=>p.revision===choice.shortRevision && p.timbre===choice.timbre) : undefined;
      const pairs=pairsForPack(ctx,pack);
      return courseWindows(ctx,row,2).flatMap(w=>{
        const voice=resolveVoiceForScript(ctx,actor,id,w.scriptId,choice.timbre,new Set(pairs.keys()));
        if(!voice || voice.until<=serverNow || !permissions.includes(voice.permission)) return [];
        const {revision,digest,permission,until,timbre,wavBytes}=voice;
        return [{...w,revision,digest,permission,until,timbre,wavBytes,requestedTimbre:choice.timbre,
          ...pairs.get(revision)}];
      });
    });
    // 清单只返回双方许可交集内的有效关联，用于撤销练中已冻结的同声声明。
    const allowedPairings = ctx.getDb().prepare(`SELECT p.id,g.permission,p.short_revision FROM voice_pairings p
      JOIN voice_grants g ON g.release_id=p.release_id JOIN voice_releases r ON r.id=p.release_id
      WHERE g.profile_id=? AND r.revision=p.revision AND r.digest=p.digest`).all(id)
      .filter(row=>permissions.includes(String(row.permission)) && packs.some(p=>p.revision===row.short_revision))
      .map(row=>String(row.id));
    c.header("X-YangXia-Voice-Plan","1");
    return c.json({serverNow,voices,allowedPairings,allowedPermissions:rows.some(row=>courseWindows(ctx,row,2).length)?permissions:[],supportsPlan:true});
  });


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
    return c.json({ serverNow, voices, allowedPermissions: windows.length ? permissions : [],
      ...(proto===2 && c.req.header("x-yangxia-voice-plan")==="1" ? {supportsPlan:true} : {}) });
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
      const shortRevision = proto===2 && c.req.header("x-yangxia-voice-plan")==="1" ? c.req.header("x-yangxia-short-revision") : undefined;
      const pairing = c.req.header("x-yangxia-voice-pairing");
      if (!!pairing !== !!shortRevision) unavailable();
      const pack = shortRevision && shortCourse(ctx,row) ? voicePackRights(ctx,actor,profileId).packs.find(p=>p.revision===shortRevision && p.timbre===requestedTimbre) : undefined;
      const pairs=pairsForPack(ctx,pack);
      for (const scriptId of distinctScripts) {
        if (scriptHeader && scriptId !== scriptHeader) continue;
        const voice = resolveVoiceForScript(ctx, actor, profileId, scriptId, requestedTimbre, new Set(pairs.keys()));
        if(shortRevision && (!voice || pairs.get(voice.revision)?.pairingId!==pairing)) continue;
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
