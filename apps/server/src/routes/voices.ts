// 网页或管理员 CLI 校对完成后，先按选择固定接收范围。只有最终确认的一个播放副本会落盘。
import type { Context, Hono } from "hono";
import { z } from "zod";
import type { AuthActor } from "../auth/permissions.ts";
import { RateLimiter } from "../auth/rate-limit.ts";
import type { ServerContext } from "../context.ts";
import { newId, sha256Hex } from "../crypto/tokens.ts";
import { AppError } from "../db/lock.ts";
import { validateVoiceWav } from "../domain/voice-format.ts";
import type { VoiceScriptSpec } from "../domain/voice-scripts.ts";
import {
  changeVoice,
  previewVoice,
  publishVoice,
  requireVoiceAdmin,
  setVoiceDefaultTimbre,
  voiceAdminState,
} from "../domain/voice-store.ts";

const base = "/api/admin/voices";
export const VOICE_UPLOAD_PATH = base + "/publish";
const ids = z.array(z.string().min(1).max(160)).max(128);
const timbreField = z
  .string()
  .min(1)
  .max(32)
  .regex(/^[a-z0-9][a-z0-9_-]{0,31}$/);
const previewSchema = z
  .object({
    approved: z.literal(true),
    version: z.string().length(64),
    scope: z.enum(["self", "family"]),
    targets: ids,
    renew: ids.optional(),
    releaseId: z.string().uuid().optional(),
    scriptId: z.string().min(1).max(64).optional(),
    timbre: timbreField.optional(),
    setDefaultTimbre: z.boolean().optional(),
  })
  .strict();
const operation = z.object({ previewId: z.string().uuid() }).strict();
const edit = z
  .object({
    version: z.string().length(64),
    id: z.string().uuid(),
    action: z.enum(["stop", "revoke", "delete"]),
  })
  .strict();
const defaultTimbreSchema = z
  .object({
    version: z.string().length(64),
    timbre: timbreField,
  })
  .strict();

type Preview = {
  value: ReturnType<typeof previewVoice>;
  created: number;
  receipt?: { digest: string; result: ReturnType<typeof publishVoice> };
};

async function readWav(c: Context, spec: VoiceScriptSpec) {
  if (c.req.header("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "audio/wav")
    throw new AppError(415, "VOICE_TYPE", "请选择完整的 WAV 试听稿。");
  const size = c.req.header("content-length");
  const invalid = () => new AppError(400, "VOICE_SIZE", `请重新选择完整的 ${spec.totalSeconds} 秒试听稿。`);
  if ((size && Number(size) !== spec.wavBytes) || !c.req.raw.body) throw invalid();
  const reader = c.req.raw.body.getReader();
  const data = Buffer.alloc(spec.wavBytes);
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
  if (offset !== data.length) throw invalid();
  try {
    validateVoiceWav(data, spec.scriptId);
  } catch (e) {
    throw new AppError(400, "VOICE_INVALID", e instanceof Error ? e.message : "请重新核对完整录音。");
  }
  return data;
}

export function registerVoiceRoutes(app: Hono<{ Variables: { actor: AuthActor } }>, ctx: ServerContext) {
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
      throw new AppError(409, "VOICE_PREVIEW_EXPIRED", "本次确认已过期，请重新核对使用范围。");
    return p;
  }
  function commit(actor: AuthActor, id: string, data: Buffer | null) {
    const p = lookup(actor, id);
    const digest = data ? sha256Hex(data) : "scope";
    if (p.receipt) {
      if (p.receipt.digest !== digest) throw new AppError(409, "VOICE_DUPLICATE", "录音已变化，请重新核对再发布。");
      return p.receipt.result;
    }
    const result = publishVoice(ctx, actor, p.value, data);
    p.receipt = { digest, result };
    return result;
  }
  app.get(base, (c) => c.json(voiceAdminState(ctx, c.get("actor"))));
  app.post(base + "/preview", async (c) => {
    const input = previewSchema.parse(await c.req.json());
    const actor = c.get("actor");
    const value = previewVoice(ctx, actor, input);
    for (const [id, p] of previews) if (expired(p)) previews.delete(id);
    if (previews.size >= 128) throw new AppError(429, "VOICE_BUSY", "待确认的录音过多，请稍后再试。");
    const previewId = newId();
    previews.set(previewId, { value, created: ctx.now().getTime() });
    return c.json({ previewId });
  });
  app.post(VOICE_UPLOAD_PATH, async (c) => {
    const actor = c.get("actor");
    const id = c.req.header("x-yangxia-preview") ?? "";
    const preview = lookup(actor, id);
    const now = ctx.now().getTime();
    if (uploads.has(actor.userId) || uploads.size >= 4 || limit.check(actor.userId, now))
      throw new AppError(429, "VOICE_BUSY", "正在处理跟练声音，请稍后再试。");
    limit.hit(actor.userId, now);
    uploads.add(actor.userId);
    try {
      const data = await readWav(c, preview.value.spec);
      // 读取正文期间可能切换账号、恢复整库或被另一位管理员停用。
      return c.json({ ok: true, ...commit(actor, id, data) });
    } finally {
      uploads.delete(actor.userId);
    }
  });
  app.post(base + "/receipt", async (c) => {
    const { previewId } = operation.parse(await c.req.json());
    const { receipt } = lookup(c.get("actor"), previewId);
    if (!receipt || receipt.digest === "scope") {
      throw new AppError(409, "VOICE_RECEIPT_UNKNOWN", "未查到本次发布的回执，请核对当前讲解。");
    }
    // 返回首次写入的结果。期间可能发生撤回，使用前仍需对照当前讲解。
    return c.json({ ok: true, ...receipt.result });
  });
  app.post(base + "/scope", async (c) => {
    const { previewId } = operation.parse(await c.req.json());
    commit(c.get("actor"), previewId, null);
    return c.json({ ok: true });
  });
  app.post(base + "/change", async (c) => {
    const input = edit.parse(await c.req.json());
    changeVoice(ctx, c.get("actor"), input);
    return c.json({ ok: true });
  });
  app.post(base + "/default-timbre", async (c) => {
    const input = defaultTimbreSchema.parse(await c.req.json());
    setVoiceDefaultTimbre(ctx, c.get("actor"), input);
    return c.json({ ok: true });
  });
}
