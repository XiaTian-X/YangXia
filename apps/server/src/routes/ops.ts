// v1.0.0 迁移导入、换机可用加密备份/恢复与系统加密设置端点。
import { VOICE_PACK_UPLOAD_PATH } from "./voice-packs.ts";
import { VOICE_UPLOAD_PATH } from "./voices.ts";
import { requireLiveSession } from "../auth/middleware.ts";
import { Hono } from "hono";
import type { BackupStatusResponse } from "../api/contracts.ts";
import { autoBackupFiles } from "../backup/auto.ts";
import { backupLimits, checkSize, tooLarge } from "../backup/limits.ts";
import { readSetting, backupSettings, checkSettingsPatch, consentChannel } from "../db/settings.ts";
import { z } from "zod";
import { isTeenMemberAccount, type AuthActor } from "../auth/permissions.ts";
import { decryptAndVerifyBackup, exportEncryptedBackup, RESTORE_NOTICE_TEXT, runAutoBackup } from "../backup/backup.ts";
import type { ServerContext } from "../context.ts";
import { encryptSecret } from "../crypto/master-key.ts";
import { writeAuditLog } from "../db/audit.ts";
import { AppError, withTransaction } from "../db/lock.ts";
import { purgeExpiredPreparations } from "../domain/prepare-store.ts";
import { importV1Directory, importV1Zip } from "../migrate/v1-importer.ts";

const IMPORT_PATH = "/api/profiles/import-v1";
const RESTORE_PATH = "/api/admin/backup/restore";

// 文件入口自行限制正文并复核会话。声音上传由专用入口判断类型，不能先按文本读取。
export function isFileUpload(method: string, path: string, contentType?: string) {
  if (method === "POST" && (path === VOICE_UPLOAD_PATH || path === VOICE_PACK_UPLOAD_PATH)) return true;
  return method === "POST" && (path === IMPORT_PATH || path === RESTORE_PATH)
    && contentType?.split(";", 1)[0].trim().toLowerCase() === "multipart/form-data";
}

const MAX_UPLOAD_ZIP_BYTES = 55 * 1024 * 1024;
const MAX_ZIP_B64_LEN = Math.ceil((MAX_UPLOAD_ZIP_BYTES * 4) / 3) + 16;
const MAX_BACKUP_B64_LEN = 4 * Math.ceil(backupLimits.fileBytes / 3);

const SECRET_KEY_RE = /api[_-]?key|secret|token|password|credential|private[_-]?key/i;

const BackupExportSchema = z.object({
  passphrase: z.string().min(8).max(128),
});

const BackupRestoreJsonSchema = z.object({
  passphrase: z.string().min(8).max(128),
  backupBase64: z.string().min(16),
});

const ImportV1JsonSchema = z.object({
  zipBase64: z.string().min(16).max(MAX_ZIP_B64_LEN).optional(),
  directoryPath: z.string().min(1).max(300).optional(),
  timezone: z.string().min(1).max(64).optional(),
  isManaged: z.boolean().optional(),
  memberUserId: z.string().uuid().nullable().optional(),
  memberVerified: z.boolean().optional(),
  codeOverride: z.string().min(1).max(40).optional(),
});

const PatchSettingsSchema = z.object({
  items: z
    .array(
      z.object({
        key: z.string().min(1).max(80).regex(/^[a-z0-9._-]+$/i),
        value: z.string().max(4096).nullable(),
        isSecret: z.boolean().optional(),
      }),
    )
    .min(1)
    .max(30),
});

export function registerOpsRoutes(
  app: Hono<{ Variables: { actor: AuthActor } }>,
  ctx: ServerContext,
): void {
  const requireAdmin = (actor: AuthActor) => {
    if (actor.role !== "admin") throw new AppError(403, "ADMIN_ONLY", "仅管理员可执行此操作");
  };

  // v1.0.0 迁移：独立成年人可传 ZIP 导入本人名下；管理员可导入代管档案或读 YANGXIA_MIGRATE_DIR 白名单目录
  app.post(IMPORT_PATH, async (c) => {
    const actor = c.get("actor");
    // 在解压 ZIP 或读取大请求体之前前置做基础权限拦截
    if (actor.sessionKind === "mobile_bound" || isTeenMemberAccount(ctx.getDb(), actor)) {
      throw new AppError(403, "FORBIDDEN", "当前账号无权执行迁移导入");
    }

    const snap = ctx.templates.current();
    const now = ctx.now();

    if (isFileUpload(c.req.method, c.req.path, c.req.header("content-type"))) {
      const form = await c.req.formData();
      const file = form.get("file");
      if (!(file instanceof File)) {
        throw new AppError(400, "MISSING_FILE", "请上传包含 v1.0.0 档案的 ZIP 文件（字段名 file）");
      }
      if (file.size > MAX_UPLOAD_ZIP_BYTES) {
        throw new AppError(413, "FILE_TOO_LARGE", "上传压缩包超过 55 MB 上限");
      }
      const isManaged = String(form.get("isManaged") ?? "") === "true";
      if (isManaged && actor.role !== "admin") {
        throw new AppError(403, "FORBIDDEN", "只有管理员可以导入代管子档案");
      }
      const buf = Buffer.from(await file.arrayBuffer());
      requireLiveSession(ctx.getDb(), actor, ctx.now());
      const report = importV1Zip(ctx.getDb(), snap, actor, buf, {
        dataDir: ctx.config.dataDir,
        timezone: typeof form.get("timezone") === "string" ? String(form.get("timezone")) || undefined : undefined,
        isManaged,
        memberVerified: form.get("memberVerified") === "true",
        memberUserId: typeof form.get("memberUserId") === "string" ? String(form.get("memberUserId")) || undefined : undefined,
        codeOverride: typeof form.get("codeOverride") === "string" ? String(form.get("codeOverride")) || undefined : undefined,
        now,
      });
      return c.json({ ok: true, report }, 201);
    }

    const body = ImportV1JsonSchema.parse(await c.req.json());
    if (body.isManaged && actor.role !== "admin") {
      throw new AppError(403, "FORBIDDEN", "只有管理员可以导入代管子档案");
    }
    const opts = {
      dataDir: ctx.config.dataDir,
      timezone: body.timezone,
      isManaged: body.isManaged,
      memberUserId: body.memberUserId,
      memberVerified: body.memberVerified,
      codeOverride: body.codeOverride,
      now,
    };

    if (body.zipBase64) {
      const buf = Buffer.from(body.zipBase64, "base64");
      if (buf.length > MAX_UPLOAD_ZIP_BYTES) {
        throw new AppError(413, "FILE_TOO_LARGE", "上传压缩包超过 55 MB 上限");
      }
      const report = importV1Zip(ctx.getDb(), snap, actor, buf, opts);
      return c.json({ ok: true, report }, 201);
    }
    if (body.directoryPath) {
      const report = importV1Directory(ctx.getDb(), snap, actor, body.directoryPath, ctx.config.migrateDir, opts);
      return c.json({ ok: true, report }, 201);
    }
    throw new AppError(400, "INVALID_IMPORT_INPUT", "请上传 ZIP 文件，或提供白名单目录路径");
  });

  // 换机可用加密备份导出
  app.post("/api/admin/backup/export", async (c) => {
    const actor = c.get("actor");
    requireAdmin(actor);
    const body = BackupExportSchema.parse(await c.req.json());
    const now = ctx.now();
    purgeExpiredPreparations(ctx.getDb(), ctx.config.dataDir, now);
    const { buffer, strippedSecretCount } = await exportEncryptedBackup(ctx.getDb(), body.passphrase, {
      scrypt: ctx.scrypt,
      now,
    });

    requireLiveSession(ctx.getDb(), actor, ctx.now());
    writeAuditLog(ctx.getDb(), {
      actorUserId: actor.userId,
      actorSessionId: actor.sessionId,
      action: "backup.export",
      fields: ["yxbackup"],
      ruleOrReason: `stripped_secrets:${strippedSecretCount}`,
      now,
    });

    const stamp = now.toISOString().slice(0, 10);
    return new Response(new Uint8Array(buffer), {
      status: 200,
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Disposition": `attachment; filename="yangxia-backup-${stamp}.yxbackup"`,
        "X-YangXia-Stripped-Secrets": String(strippedSecretCount),
      },
    });
  });

  // 触发一次定期自动备份并轮转
  app.post("/api/admin/backup/run-auto", async (c) => {
    const actor = c.get("actor");
    requireAdmin(actor);
    const pass = ctx.config.backupPassphrase;
    if (!pass) {
      throw new AppError(400, "AUTO_BACKUP_PASSPHRASE_MISSING", "未配置环境变量 YANGXIA_BACKUP_PASSPHRASE 或口令文件");
    }
    const db = ctx.getDb();
    const keepRow = db.prepare("SELECT value_enc FROM app_settings WHERE key = 'backup.keepCount' AND is_secret = 0").get() as
      | { value_enc: string }
      | undefined;
    const keepCount = keepRow ? Math.max(1, Number(keepRow.value_enc) || 7) : 7;
    purgeExpiredPreparations(db, ctx.config.dataDir, ctx.now());
    const res = await runAutoBackup(db, ctx.config.backupDir, pass, keepCount, {
      scrypt: ctx.scrypt,
      now: ctx.now(),
    });
    return c.json({ ok: true, fileName: res.filePath.split("/").pop(), prunedCount: res.pruned.length });
  });

  // 定期备份的现状：配没配口令（不显示口令）、开没开、上次什么时候、目录里有几份
  app.get("/api/admin/backup/status", (c) => {
    requireAdmin(c.get("actor"));
    const files = autoBackupFiles(ctx.config.backupDir);
    return c.json({
      passphraseConfigured: !!ctx.config.backupPassphrase,
      ...backupSettings(ctx.getDb()),
      limits: backupLimits,
      lastFailure: readSetting(ctx.getDb(), "backup.lastFailure"),
      files: files.length,
      newest: files.at(-1) ? new Date(files.at(-1)!.at).toISOString() : null,
    } satisfies BackupStatusResponse);
  });

  // 换机可用加密备份恢复
  app.post(RESTORE_PATH, async (c) => {
    const actor = c.get("actor");
    requireAdmin(actor);
    let backupBuf: Buffer;
    let passphrase: string;

    if (isFileUpload(c.req.method, c.req.path, c.req.header("content-type"))) {
      const form = await c.req.formData();
      const file = form.get("file");
      const pass = form.get("passphrase");
      if (!(file instanceof File) || typeof pass !== "string") {
        throw new AppError(400, "INVALID_RESTORE_INPUT", "请上传 .yxbackup 文件并填写备份口令");
      }
      checkSize("fileBytes", file.size);
      backupBuf = Buffer.from(await file.arrayBuffer());
      passphrase = pass;
    } else {
      const body = BackupRestoreJsonSchema.parse(await c.req.json());
      if (body.backupBase64.length > MAX_BACKUP_B64_LEN) throw tooLarge("fileBytes");
      backupBuf = Buffer.from(body.backupBase64, "base64");
      passphrase = body.passphrase;
    }

    const { sqliteBytes, header } = await decryptAndVerifyBackup(backupBuf, passphrase);
    requireLiveSession(ctx.getDb(), actor, ctx.now());
    ctx.restoreSqliteBytes(sqliteBytes);
    writeAuditLog(ctx.getDb(), {
      actorUserId: actor.userId,
      actorSessionId: actor.sessionId,
      action: "backup.restore",
      fields: ["sqlite"],
      ruleOrReason: `restored_from:${header.createdAt.slice(0, 10)}`,
      now: ctx.now(),
    });

    return c.json({
      ok: true,
      restoredFrom: header.createdAt,
      strippedSecretCount: header.strippedSecretCount,
      notice: RESTORE_NOTICE_TEXT,
    });
  });

  // 系统设置读写（is_secret=1 项永不明文回显）
  app.get("/api/admin/settings", (c) => {
    requireAdmin(c.get("actor"));
    const db = ctx.getDb();
    const rows = db.prepare("SELECT key, value_enc, is_secret, updated_at FROM app_settings ORDER BY key ASC").all() as {
      key: string;
      value_enc: string;
      is_secret: number;
      updated_at: string;
    }[];
    return c.json({
      channel: consentChannel(db),
      // 换服务商之前提醒用：全家一共几份（只给数）
      profileTotal: (db.prepare("SELECT COUNT(*) AS n FROM profiles").get() as { n: number }).n,
      settings: rows.map((r) =>
        r.is_secret === 1
          ? { key: r.key, isSecret: true, configured: true, updatedAt: r.updated_at }
          : { key: r.key, isSecret: false, value: r.value_enc, updatedAt: r.updated_at },
      ),
    });
  });

  app.patch("/api/admin/settings", async (c) => {
    const actor = c.get("actor");
    requireAdmin(actor);
    const body = PatchSettingsSchema.parse(await c.req.json());
    const db = ctx.getDb();
    const now = ctx.now();
    const nowIso = now.toISOString();
    const updatedKeys: string[] = [];
    const cleared = checkSettingsPatch(db, body.items);

    withTransaction(db, () => {
      for (const key of cleared) {
        db.prepare("DELETE FROM app_settings WHERE key = ?").run(key);
        updatedKeys.push(key);
      }
      for (const item of body.items) {
        updatedKeys.push(item.key);
        if (item.value === null) {
          db.prepare("DELETE FROM app_settings WHERE key = ?").run(item.key);
          continue;
        }
        const isSecret = item.isSecret === true || SECRET_KEY_RE.test(item.key);
        if (isSecret) {
          const blob = encryptSecret(ctx.masterKey, item.value);
          db.prepare(
            `INSERT INTO app_settings (key, value_enc, iv, tag, is_secret, updated_at)
             VALUES (?, ?, ?, ?, 1, ?)
             ON CONFLICT(key) DO UPDATE SET value_enc = excluded.value_enc, iv = excluded.iv, tag = excluded.tag, is_secret = 1, updated_at = excluded.updated_at`,
          ).run(item.key, blob.valueEnc, blob.iv, blob.tag, nowIso);
        } else {
          db.prepare(
            `INSERT INTO app_settings (key, value_enc, iv, tag, is_secret, updated_at)
             VALUES (?, ?, '', '', 0, ?)
             ON CONFLICT(key) DO UPDATE SET value_enc = excluded.value_enc, iv = '', tag = '', is_secret = 0, updated_at = excluded.updated_at`,
          ).run(item.key, item.value, nowIso);
        }
      }

      writeAuditLog(db, {
        actorUserId: actor.userId,
        actorSessionId: actor.sessionId,
        action: "admin.settings_update",
        fields: updatedKeys,
        ruleOrReason: "settings_patch",
        now,
      });
    });

    return c.json({ ok: true, updatedKeys, channel: consentChannel(db) });
  });
}
