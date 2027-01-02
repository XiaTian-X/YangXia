// 短口令的预览只收已核定的站点声明，不收个人采用单或核听件。受众与声明冻结后才接收媒体。
import type { Context, Hono } from "hono";
import { z } from "zod";
import { sourceStatements, referenceCode } from "../../../../scripts/voice-pack-cli-schema.ts";
import type { AuthActor } from "../auth/permissions.ts";
import { RateLimiter } from "../auth/rate-limit.ts";
import type { ServerContext } from "../context.ts";
import { newId, sha256Hex } from "../crypto/tokens.ts";
import { AppError } from "../db/lock.ts";
import { VOICE_PACK_MAX_BYTES } from "../domain/voice-pack-files.ts";
import {
  blockVoiceContent, changeVoicePack, previewVoicePack, publishVoicePack, voicePackAdminState, voicePackReceipt,
} from "../domain/voice-pack-store.ts";
import { requireVoiceAdmin } from "../domain/voice-store.ts";

const base = "/api/admin/voice-packs";
export const VOICE_PACK_UPLOAD_PATH = base + "/publish";
export { VOICE_PACK_MAX_BYTES };
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const ids = z.array(z.string().min(1).max(160)).max(128).refine(v => new Set(v).size === v.length);
const selection = {
  version: digest,
  approved: z.literal(true),
  scope: z.enum(["self", "family"]),
  targets: ids,
  renew: ids.optional(),
};
const previewSchema = z.union([
  z.object({ ...selection, releaseId: z.string().uuid() }).strict(),
  z.object({
    ...selection,
    schema: z.literal("yangxia.site-short/1"),
    attestationVersion: z.literal("short-site-1"),
    sourceKind: z.enum(["recorded", "synthetic"]),
    sourceStatement: z.string().max(256),
    allRolesReviewed: z.literal(true),
    sourceRef: z.string().regex(referenceCode),
    permittedUse: z.enum(["site-self", "site-family"]),
    validUntil: z.string().max(24).refine(v => v === "until-revoked" ||
      (Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v)),
    timbre: z.enum(["male", "female"]),
    contentId: digest,
    compatId: digest,
    manifestSha256: digest,
    gzipSha256: digest,
    pcmSha256: digest,
    seriesId: z.string().uuid().optional(),
    prior: z.enum(["keep", "stop", "revoke"]).optional(),
    supersedes: digest.optional(),
    rollbackOf: z.string().uuid().optional(),
  }).strict().refine(v => v.sourceStatement === sourceStatements[v.sourceKind]),
]);
const operation = z.object({ previewId: z.string().uuid() }).strict();
const block = z.object({
  version: digest, id: z.string().uuid(), approved: z.literal(true),
  reason: z.enum(["pronunciation", "rights"]), evidence: z.string().regex(referenceCode),
}).strict();
const edit = z.object({
  version: digest, id: z.string().uuid(), action: z.enum(["default", "stop", "revoke", "delete"]),
}).strict();

async function readPack(c: Context) {
  if (c.req.header("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/octet-stream")
    throw new AppError(415, "PACK_TYPE", "请选择完整的站点短口令包。");
  const invalid = () => new AppError(400, "PACK_SIZE", "短口令过大或未收齐，请重新选择完整包。");
  const length = c.req.header("content-length");
  if (!c.req.raw.body || (length !== undefined && (!/^\d+$/.test(length) || Number(length) > VOICE_PACK_MAX_BYTES)))
    throw invalid();
  const reader = c.req.raw.body.getReader();
  const data = Buffer.alloc(length ? Number(length) : VOICE_PACK_MAX_BYTES);
  let offset = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      if (offset + part.value.length > data.length) {
        await reader.cancel();
        throw invalid();
      }
      data.set(part.value, offset);
      offset += part.value.length;
    }
  } finally {
    reader.releaseLock();
  }
  if (offset <= 4 || (length !== undefined && offset !== data.length)) throw invalid();
  return data.subarray(0, offset);
}

type Preview = { value: ReturnType<typeof previewVoicePack>; created: number };
export function registerVoicePackRoutes(app: Hono<{ Variables: { actor: AuthActor } }>, ctx: ServerContext) {
  const previews = new Map<string, Preview>();
  const uploads = new Set<string>();
  const limit = new RateLimiter({ windowMs: 60_000, maxAttempts: 20, baseBackoffMs: 1_000, maxBackoffMs: 60_000 });
  const expired = (p: Preview) => {
    const age = ctx.now().getTime() - p.created;
    return age < 0 || age >= 10 * 60_000;
  };
  function lookup(actor: AuthActor, id: string) {
    requireVoiceAdmin(ctx, actor);
    const p = previews.get(id);
    if (!p || expired(p) || p.value.session !== actor.sessionId)
      throw new AppError(409, "PACK_PREVIEW_EXPIRED", "本次确认已过期，请重新核对短口令及使用范围。");
    return p.value;
  }
  function commit(actor: AuthActor, id: string, data: Buffer | null) {
    const prior = voicePackReceipt(ctx, actor, id, data ? sha256Hex(data) : "scope");
    if (prior) return prior;
    const result = publishVoicePack(ctx, actor, id, lookup(actor, id), data);
    previews.delete(id);
    return result;
  }
  app.get(base, c => c.json(voicePackAdminState(ctx, c.get("actor"))));
  app.post(base + "/preview", async c => {
    const actor = c.get("actor");
    requireVoiceAdmin(ctx, actor);
    const value = previewVoicePack(ctx, actor, previewSchema.parse(await c.req.json()));
    if (value.action === "unchanged")
      return c.json({ action: value.action, releaseId: value.current!.id, version: value.input.version });
    for (const [id, p] of previews) if (expired(p)) previews.delete(id);
    if (previews.size >= 128) throw new AppError(429, "PACK_BUSY", "待确认的短口令过多，请稍后再试。");
    const previewId = newId();
    previews.set(previewId, { value, created: ctx.now().getTime() });
    return c.json({ action: value.action, previewId, releaseId: value.current?.id });
  });
  app.post(VOICE_PACK_UPLOAD_PATH, async c => {
    const actor = c.get("actor");
    const id = c.req.header("x-yangxia-preview") ?? "";
    // 异步收件前先验会话。收完后在写事务内重核目录、授权、对象、媒体和原请求摘要。
    if (!voicePackReceipt(ctx, actor, id) && lookup(actor, id).action !== "upload")
      throw new AppError(409, "PACK_PREVIEW", "本次只改范围，无需上传短口令。");
    const now = ctx.now().getTime();
    if (uploads.has(actor.userId) || uploads.size >= 4 || limit.check(actor.userId, now))
      throw new AppError(429, "PACK_BUSY", "正在处理短口令，请稍后再试。");
    limit.hit(actor.userId, now);
    uploads.add(actor.userId);
    try {
      const data = await readPack(c);
      return c.json({ ok: true, ...commit(actor, id, data) });
    } finally {
      uploads.delete(actor.userId);
    }
  });
  app.post(base + "/scope", async c => {
    const { previewId } = operation.parse(await c.req.json());
    return c.json({ ok: true, ...commit(c.get("actor"), previewId, null) });
  });
  app.post(base + "/receipt", async c => {
    const { previewId } = operation.parse(await c.req.json());
    const receipt = voicePackReceipt(ctx, c.get("actor"), previewId);
    if (!receipt) throw new AppError(409, "PACK_RECEIPT", "没有查到这次回执，请刷新短口令列表核对。");
    return c.json({ ok: true, ...receipt });
  });
  app.post(base + "/block", async c => {
    blockVoiceContent(ctx, c.get("actor"), block.parse(await c.req.json()));
    return c.json({ ok: true });
  });
  app.post(base + "/change", async c => {
    changeVoicePack(ctx, c.get("actor"), edit.parse(await c.req.json()));
    return c.json({ ok: true });
  });
}
