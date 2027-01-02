// 换机可用加密备份（.yxbackup）与定期自动备份轮转（对应需求 S8 与架构 3.5）：
// 1. 在 0o700 私有临时目录内用 VACUUM INTO 生成热一致 SQLite 快照；
// 2. 开启 PRAGMA secure_delete = ON 物理擦除 is_secret=1 项并再执行 VACUUM 清空空闲页；
// 3. 用用户独立备份口令（scrypt + AES-256-GCM，16B 强校验 Tag + AAD 认证头部）加密打包，换机 100% 无损恢复。
import { createCipheriv, createDecipheriv, randomBytes, scrypt } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync, gzipSync } from "node:zlib";
import { DEFAULT_SCRYPT, type ScryptOptions } from "../crypto/password.ts";
import { discardVoiceIndex, revokeRestoredSessions } from "../domain/identity.ts";
import type { AssessmentDbRow } from "../db/bundle.ts";
import { runMigrations } from "../db/database.ts";
import { completeOperations, endHistories } from "../db/end-history.ts";
import { validResumeHistory } from "../db/resume-evidence.ts";
import { REVISION_TRIGGERS } from "../db/schema.ts";
import { AppError, withTransaction } from "../db/lock.ts";

import { backupLimits, checkSize, tooLarge } from "./limits.ts";

const MAGIC = Buffer.from("YXBK0001", "ascii");
const REQUIRED_TABLES = [
  "users",
  "auth_sessions",
  "pairing_codes",
  "profiles",
  "courses",
  "workout_sessions",
  "reviews",
  "assessments",
  "documents",
  "agent_threads",
  "agent_messages",
  "audit_logs",
  "app_settings",
  "agent_pending_confirmations",
  "consents",
  "withdrawals",
  "day_events",
  "day_clearances",
  "day_conflicts",
  "calendar_entries",
  "plan_pauses",
  "ownership_receipts",
  "instance_identity",
  "teen_accounts",
  "review_versions",
  "assessment_revisions",
  "end_review_receipts",
  "resume_evidence",
  "entry_start_changes",
  "entry_repair_progress",
  "intake_preparations",
  "preparation_receipts",
  "voice_epochs",
  "voice_releases",
  "voice_grants",
  "voice_pack_series",
  "voice_pack_releases",
  "voice_pack_grants",
  "voice_pack_receipts",
  "voice_pairings",
  "voice_pack_blocks",
  "voice_pack_recipients",
] as const;

function checkTables(db: DatabaseSync) {
  const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map(r => r.name));
  for (const req of REQUIRED_TABLES) {
    if (!tables.has(req)) throw new AppError(400, "BACKUP_MISSING_TABLES", "备份数据库缺少核心表：" + req);
  }
  if (!validAssessmentHistory(db)) {
    throw new AppError(400, "BACKUP_CORRUPTED", "备份数据库的段末修订记录或保护机制不完整。");
  }
  if (!validResumeHistory(db)) {
    throw new AppError(400, "BACKUP_CORRUPTED", "备份数据库的接续记录、原件或保护机制不完整。");
  }
}

// integrity_check 不检查外键，也不能发现跨原件串链或摘要失配。仅核对有修订的原件，
// 不给旧评估补依据，不把有待办的完整档案当作损坏。
function validAssessmentHistory(db: DatabaseSync) {
  const triggers = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='trigger'").all().map(row => row.name));
  if (REVISION_TRIGGERS.some(name => !triggers.has(name)) ||
      db.prepare("PRAGMA foreign_key_check(assessment_revisions)").get() ||
      db.prepare("PRAGMA foreign_key_check(end_review_receipts)").get()) return false;
  const originals = db.prepare(`SELECT * FROM assessments WHERE profile_id=?
    AND EXISTS (SELECT 1 FROM assessment_revisions WHERE assessment_id=assessments.id)`);
  // 两侧取并集。只剩回执、同一办理编号少了一份修订也必须拒绝。
  const profiles = db.prepare(`SELECT profile_id FROM assessment_revisions
    UNION SELECT profile_id FROM end_review_receipts`).all();
  for (const row of profiles) {
    const id = String(row.profile_id);
    const records = originals.all(id) as unknown as AssessmentDbRow[];
    if (records.some(r => r.kind !== "段末")) return false;
    try {
      // 有原件时 endHistories 已连同每次操作核验。没有原件时也不能漏查孤立回执。
      if (!records.length && !completeOperations(db, id)) return false;
      for (const h of endHistories(db, id, records).values()) if (h.broken) return false;
    } catch {
      // 原件无法解析，不向备份调用方暴露原文。
      return false;
    }
  }
  return true;
}

export const RESTORE_NOTICE_KEY = "system.restore_notice";
export const RESTORE_NOTICE_TEXT =
  "已从加密备份恢复：为保证换机安全，备份不包含原宿主机加密保存的外部模型 API Key，请在系统设置页重新填写。备份不含跟练录音，请由录音者重新授权发布。";

interface BackupHeader {
  schema: "yangxia.backup/1";
  createdAt: string;
  kdf: "scrypt";
  N: number;
  r: number;
  p: number;
  saltHex: string;
  ivHex: string;
  tagHex: string;
  strippedSecretCount: number;
}

/** 认证头 AAD（排除 tagHex 自身，保护 schema / createdAt / kdf 参数 / salt / iv / strippedSecretCount 防篡改）。 */
function aadFromHeader(h: Omit<BackupHeader, "tagHex">): Buffer {
  return Buffer.from(
    JSON.stringify({
      schema: h.schema,
      createdAt: h.createdAt,
      kdf: h.kdf,
      N: h.N,
      r: h.r,
      p: h.p,
      saltHex: h.saltHex,
      ivHex: h.ivHex,
      strippedSecretCount: h.strippedSecretCount,
    }),
    "utf8",
  );
}

function isPowerOfTwo(n: number): boolean {
  return Number.isInteger(n) && n > 0 && (n & (n - 1)) === 0;
}

function deriveKey(passphrase: string, salt: Buffer, opts: { N: number; r: number; p: number }): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(passphrase, salt, 32, { N: opts.N, r: opts.r, p: opts.p, maxmem: 128 * 1024 * 1024 }, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
}

function validatePassphrase(passphrase: string): void {
  if (typeof passphrase !== "string" || passphrase.length < 8) {
    throw new AppError(400, "WEAK_BACKUP_PASSPHRASE", "备份口令至少需要 8 位字符");
  }
}

function sqlString(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

function makePrivateTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try {
    chmodSync(dir, 0o700);
  } catch {
    /* ignore */
  }
  return dir;
}

export async function exportEncryptedBackup(
  db: DatabaseSync,
  passphrase: string,
  opts: { scrypt?: ScryptOptions; now?: Date } = {},
): Promise<{ buffer: Buffer; strippedSecretCount: number; createdAt: string }> {
  validatePassphrase(passphrase);
  const now = opts.now ?? new Date();
  const scryptOpts = opts.scrypt ?? DEFAULT_SCRYPT;
  const workDir = makePrivateTempDir("yangxia-bkp-");
  const tempFile = join(workDir, "snapshot.sqlite");

  try {
    // 1. 一致性热快照写入 0o700 私有目录，避免 /tmp 共享权限泄露
    db.exec(`VACUUM INTO ${sqlString(tempFile)};`);
    try {
      chmodSync(tempFile, 0o600);
    } catch {
      /* ignore */
    }

    // 2. 在临时快照库中启用 secure_delete 物理覆写并剥离 is_secret=1 项，再 VACUUM 清空空闲页
    const snap = new DatabaseSync(tempFile);
    let strippedSecretCount = 0;
    try {
      checkTables(snap);
      snap.exec("PRAGMA secure_delete = ON;");
      const cnt = snap.prepare("SELECT COUNT(*) AS n FROM app_settings WHERE is_secret = 1").get() as { n: number };
      strippedSecretCount = cnt.n;
      snap.prepare("DELETE FROM app_settings WHERE is_secret = 1").run();
      discardVoiceIndex(snap);
      snap.exec("DELETE FROM voice_pack_recipients; DELETE FROM voice_pack_blocks;");
      snap
        .prepare(
          `INSERT INTO app_settings (key, value_enc, iv, tag, is_secret, updated_at)
           VALUES (?, ?, '', '', 0, ?)
           ON CONFLICT(key) DO UPDATE SET value_enc = excluded.value_enc, iv = '', tag = '', is_secret = 0, updated_at = excluded.updated_at`,
        )
        .run(RESTORE_NOTICE_KEY, RESTORE_NOTICE_TEXT, now.toISOString());
      snap.exec("VACUUM;");
      snap.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } finally {
      snap.close();
    }

    checkSize("databaseBytes", statSync(tempFile).size);
    const rawDb = readFileSync(tempFile);
    const gz = gzipSync(rawDb, { level: 6 });

    // 3. 使用独立备份口令派生 AES-256-GCM 密钥（强制 16B Tag + AAD 认证头）
    const salt = randomBytes(16);
    const iv = randomBytes(12);
    const key = await deriveKey(passphrase, salt, scryptOpts);

    const headerBase: Omit<BackupHeader, "tagHex"> = {
      schema: "yangxia.backup/1",
      createdAt: now.toISOString(),
      kdf: "scrypt",
      N: scryptOpts.N,
      r: scryptOpts.r,
      p: scryptOpts.p,
      saltHex: salt.toString("hex"),
      ivHex: iv.toString("hex"),
      strippedSecretCount,
    };

    const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
    cipher.setAAD(aadFromHeader(headerBase));
    const enc = Buffer.concat([cipher.update(gz), cipher.final()]);
    const tag = cipher.getAuthTag();

    const header: BackupHeader = { ...headerBase, tagHex: tag.toString("hex") };
    const headerBuf = Buffer.from(JSON.stringify(header), "utf8");
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(headerBuf.length, 0);

    checkSize("fileBytes", MAGIC.length + lenBuf.length + headerBuf.length + enc.length);
    return {
      buffer: Buffer.concat([MAGIC, lenBuf, headerBuf, enc]),
      strippedSecretCount,
      createdAt: header.createdAt,
    };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

export async function decryptAndVerifyBackup(
  backupBuf: Buffer,
  passphrase: string,
): Promise<{ sqliteBytes: Buffer; header: BackupHeader }> {
  checkSize("fileBytes", backupBuf.length);
  if (backupBuf.length < 16 || !backupBuf.subarray(0, 8).equals(MAGIC)) {
    throw new AppError(400, "BACKUP_INVALID_FORMAT", "不是有效的养夏加密备份文件（.yxbackup）");
  }
  const headerLen = backupBuf.readUInt32BE(8);
  if (headerLen <= 0 || headerLen > 64 * 1024 || 12 + headerLen >= backupBuf.length) {
    throw new AppError(400, "BACKUP_INVALID_FORMAT", "备份文件头损坏");
  }

  let header: BackupHeader;
  try {
    header = JSON.parse(backupBuf.subarray(12, 12 + headerLen).toString("utf8")) as BackupHeader;
  } catch {
    throw new AppError(400, "BACKUP_INVALID_FORMAT", "备份元数据无法解析");
  }
  if (header.schema !== "yangxia.backup/1" || header.kdf !== "scrypt") {
    throw new AppError(400, "BACKUP_UNSUPPORTED_VERSION", "不支持的备份文件版本");
  }

  // 严格校验 KDF 参数范围与 IV / Tag / Salt 精确长度（防 GCM 短 Tag 截断与 DoS）
  if (
    !isPowerOfTwo(header.N) ||
    header.N < 1024 ||
    header.N > 131072 ||
    !Number.isInteger(header.r) ||
    header.r < 1 ||
    header.r > 16 ||
    !Number.isInteger(header.p) ||
    header.p < 1 ||
    header.p > 4
  ) {
    throw new AppError(400, "BACKUP_INVALID_FORMAT", "备份密钥派生参数超出安全范围");
  }

  const salt = Buffer.from(header.saltHex ?? "", "hex");
  const iv = Buffer.from(header.ivHex ?? "", "hex");
  const tag = Buffer.from(header.tagHex ?? "", "hex");
  if (salt.length < 16 || iv.length !== 12 || tag.length !== 16) {
    throw new AppError(400, "BACKUP_INVALID_FORMAT", "备份加密参数长度异常");
  }

  const ciphertext = backupBuf.subarray(12 + headerLen);
  let plainGz: Buffer;
  try {
    const key = await deriveKey(passphrase, salt, { N: header.N, r: header.r, p: header.p });
    const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
    decipher.setAAD(
      aadFromHeader({
        schema: header.schema,
        createdAt: header.createdAt,
        kdf: header.kdf,
        N: header.N,
        r: header.r,
        p: header.p,
        saltHex: header.saltHex,
        ivHex: header.ivHex,
        strippedSecretCount: header.strippedSecretCount,
      }),
    );
    decipher.setAuthTag(tag);
    plainGz = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new AppError(400, "BACKUP_DECRYPT_FAILED", "备份解密失败：请检查备份口令是否正确或文件是否损坏");
  }

  let sqliteBytes: Buffer;
  try {
    sqliteBytes = gunzipSync(plainGz, { maxOutputLength: backupLimits.databaseBytes });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") throw tooLarge("databaseBytes");
    throw new AppError(400, "BACKUP_CORRUPTED", "备份压缩数据损坏");
  }

  // 在 0o700 私有临时目录校验 SQLite 完整性。旧库先在副本上升级，再按当前版本核对表
  const workDir = makePrivateTempDir("yangxia-restore-");
  const tempCheck = join(workDir, "check.sqlite");
  try {
    writeFileSync(tempCheck, sqliteBytes, { mode: 0o600 });
    const checkDb = new DatabaseSync(tempCheck);
    try {
      const integ = checkDb.prepare("PRAGMA integrity_check;").get() as { integrity_check: string };
      if (integ.integrity_check !== "ok") {
        throw new AppError(400, "BACKUP_CORRUPTED", `备份数据库完整性校验失败：${integ.integrity_check}`);
      }
      runMigrations(checkDb);
      checkTables(checkDb);
      checkDb.exec("PRAGMA secure_delete = ON;");
      checkDb.prepare("DELETE FROM app_settings WHERE is_secret = 1").run();
      // 在候选库改名之前撤销，避免切库后断电又开放备份中的旧凭据。
      revokeRestoredSessions(checkDb, new Date());
      checkDb.exec("DELETE FROM voice_pack_recipients; DELETE FROM voice_pack_blocks;");
      checkDb.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } finally {
      checkDb.close();
    }
    return { sqliteBytes: readFileSync(tempCheck), header };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

// 恢复失败或断电后换回原库，也不再沿用换库前的声音许可。仅处理已启用该功能的原库。
// 回滚前先在独占的原库副本中停用，保留已撤回条目，让作者可以清理服务器上的旧录音。
function rollbackOriginal(source: string, target: string) {
  const fd = openSync(source, "r");
  const header = Buffer.alloc(16);
  try { readSync(fd, header); } finally { closeSync(fd); }
  if (header.toString("ascii") === "SQLite format 3\0") {
    const db = new DatabaseSync(source);
    try {
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='voice_releases'").get()) {
        db.exec("PRAGMA secure_delete=ON;");
        withTransaction(db, () => {
          // 旧库可能尚未启用短包。原地换回时保留最高版次与已撤回目录，绝不延续原授权。
          if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='voice_pack_releases'").get()) {
            db.exec(`
              DELETE FROM voice_pairings;
              DELETE FROM voice_pack_receipts;
              DELETE FROM voice_pack_grants;
              UPDATE voice_pack_releases SET status='revoked', edit=lower(hex(randomblob(16)));
              DELETE FROM voice_epochs WHERE key='pack-default';
            `);
          }
          db.exec(`
            DELETE FROM voice_grants;
            UPDATE voice_releases SET status='revoked', edit=lower(hex(randomblob(16)));
            DELETE FROM voice_epochs WHERE key='default_timbre';
            -- 旧库可能一份都没发布，仅有未完成的授权。每次回滚都作废原确认，保留 site 供清理旧副本。
            INSERT OR REPLACE INTO voice_epochs VALUES ('restored','1'),('rollback',lower(hex(randomblob(16))));
          `);
        });
      }
    } finally { db.close(); }
  }
  renameSync(source, target);
}

// 断电后主文件可能还缺 WAL 中已提交的记录。先由 SQLite 独占恢复并写回，
// 确认主文件可单独回滚后才允许改名。不能直接删除原库的日志文件。
function prepareOriginalForRestore(path: string) {
  recoverInterruptedRestore(path);
  const sidecars = ["-wal", "-shm", "-journal"].map(s => path + s);
  if (!sidecars.some(f => existsSync(f))) return;
  const stop = () => new AppError(409, "RESTORE_PENDING_LOG", "原数据库仍在使用或有未处理的日志。请先停服，保留原库和日志，核对后重试恢复。");
  if (!existsSync(path)) throw stop();
  try {
    const db = new DatabaseSync(path);
    try {
      db.exec("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT;");
      if (db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()?.busy !== 0) throw stop();
    } finally {
      db.close();
    }
  } catch {
    throw stop();
  }
  if (sidecars.some(f => existsSync(f))) throw stop();
}

// 只在同机恢复同一站点时，从当前安装复制已生效的收紧记录。备份不能带入声音或授权。
// 在更名之前完成并核对落盘，失败就保留原库。回滚到原文件时原停用记录本来就还在。
function retainLocalVoiceBlocks(source: string, stage: string) {
  const header = Buffer.alloc(16);
  const fd = openSync(source, "r");
  try { readSync(fd, header); } finally { closeSync(fd); }
  if (header.toString("ascii") !== "SQLite format 3\0") return;
  const db = new DatabaseSync(source);
  try {
    db.exec("PRAGMA query_only=ON");
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='voice_pack_blocks'").get() ||
        !db.prepare("SELECT 1 FROM voice_pack_blocks").get()) return;
    const site = "SELECT id FROM instance_identity WHERE singleton=1";
    const target = new DatabaseSync(stage);
    try {
      const instance = db.prepare(site).get()?.id;
      if (!instance || instance !== target.prepare(site).get()?.id) return;
      withTransaction(target, () => {
        const block = target.prepare(`INSERT INTO voice_pack_blocks
          (domain,content_id,release_id,actor_id,reason,evidence,created_at) VALUES (?,?,?,?,?,?,?)`);
        for (const b of db.prepare("SELECT * FROM voice_pack_blocks").iterate())
          block.run(b.domain,b.content_id,b.release_id,b.actor_id,b.reason,b.evidence,b.created_at);
        // 仅告知同档同授权代次的原接收账号。所有扫码会话已撤销，不能把旧范围带入重新绑定的设备。
        const mark = target.prepare(`INSERT INTO voice_pack_recipients
          SELECT ?,?,?,p.id,p.grant_id,'' FROM profiles p WHERE p.id=? AND p.grant_id=?
            AND p.withdraw_requested_at IS NULL AND (CASE WHEN p.is_managed=1 THEN p.member_user_id ELSE p.owner_user_id END)=?`);
        for (const a of db.prepare(`SELECT a.* FROM voice_pack_recipients a JOIN voice_pack_blocks b
          ON b.domain=a.domain AND b.content_id=a.content_id WHERE a.bound_id=''`).iterate())
          mark.run(a.domain,a.content_id,a.user_id,a.profile_id,a.grant_id,a.user_id);
      });
      if (target.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()?.busy !== 0)
        throw new AppError(409, "RESTORE_VOICE_BLOCK", "短口令停用记录尚未写入，请保留原库并稍后重试。");
    } finally { target.close(); }
  } finally { db.close(); }
}

/**
 * 原子替换目标 SQLite 文件（同目录随机临时文件 + 原库 .bak 保护 + 原子 renameSync）。
 * 返回清理/回滚句柄，供调用方在重开数据库失败时回滚原库。
 */
export function atomicStageRestoreSqliteFile(targetDbPath: string, sqliteBytes: Buffer): {
  commit: () => void;
  rollback: () => void;
} {
  const dir = dirname(targetDbPath);
  mkdirSync(dir, { recursive: true });
  prepareOriginalForRestore(targetDbPath);
  const rand = randomBytes(8).toString("hex");
  const tempStage = `${targetDbPath}.restore-${rand}.tmp`;
  const backupOld = `${targetDbPath}.pre-restore-${rand}.bak`;

  // 先落盘再改名：断电时正式库不会是一个空文件
  const fd = openSync(tempStage, "w", 0o600);
  try {
    writeFileSync(fd, sqliteBytes);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  const hadOriginal = existsSync(targetDbPath);
  try {
    if (hadOriginal) {
      retainLocalVoiceBlocks(targetDbPath, tempStage);
      renameSync(targetDbPath, backupOld);
    }
    renameSync(tempStage, targetDbPath);
    fsyncDir(dir);
    try {
      chmodSync(targetDbPath, 0o600);
    } catch {
      /* ignore */
    }
  } catch (err) {
    rmSync(tempStage, { force: true });
    if (hadOriginal && existsSync(backupOld) && !existsSync(targetDbPath)) {
      try {
        rollbackOriginal(backupOld, targetDbPath);
      } catch {
        /* ignore */
      }
    }
    throw err;
  }

  return {
    commit() {
      rmSync(backupOld, { force: true });
    },
    rollback() {
      for (const suffix of ["-wal", "-shm", "-journal", ""]) {
        if (existsSync(targetDbPath + suffix)) rmSync(targetDbPath + suffix, { force: true });
      }
      if (hadOriginal && existsSync(backupOld)) {
        rollbackOriginal(backupOld, targetDbPath);
      }
      fsyncDir(dir);
    },
  };
}

const leftovers = (dbPath: string, mark: string) =>
  dbPath === ":memory:" || !existsSync(dirname(dbPath)) ? [] : readdirSync(dirname(dbPath)).filter((f) => f.startsWith(`${basename(dbPath)}.${mark}-`)).map((f) => join(dirname(dbPath), f));

/** 改名落盘（有的文件系统不支持对目录 fsync：不支持就算了）。 */
function fsyncDir(dir: string): void {
  try {
    const fd = openSync(dir, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    /* ignore */
  }
}

/** 恢复到一半断电：正式库已经挪成 .bak、新库还没放上去（或者是个空文件）的，把 .bak 放回来，不然会开出一个空库。 */
export function recoverInterruptedRestore(dbPath: string): boolean {
  if (dbPath === ":memory:" || (existsSync(dbPath) && statSync(dbPath).size > 0)) return false;
  // 旧版可能在挪走主文件后、删除原日志前中断。此时无法判定日志属于哪份库。
  if (["-wal", "-journal"].some(s => existsSync(dbPath + s) && statSync(dbPath + s).size > 0))
    throw new AppError(409, "RESTORE_ORPHAN_LOG", "主数据库缺失或为空，但还有数据库日志。请保留原文件和日志，先核对中断的恢复。");
  const bak = leftovers(dbPath, "pre-restore").filter((f) => f.endsWith(".bak") && statSync(f).size > 0).sort((a, b) => statSync(a).mtimeMs - statSync(b).mtimeMs).at(-1);
  if (!bak) return false;
  for (const suffix of ["", "-wal", "-shm"]) rmSync(dbPath + suffix, { force: true });
  rollbackOriginal(bak, dbPath);
  fsyncDir(dirname(dbPath));
  return true;
}

/** 删得掉的删，删不掉的只说一声（返回没删掉的）。 */
function removeQuietly(paths: string[]): string[] {
  return paths.filter((f) => {
    try {
      rmSync(f, { recursive: true, force: true });
      return false;
    } catch (err) {
      console.warn(`[yangxia-server] 清不掉 ${f}：`, err instanceof Error ? err.message : err);
      return true;
    }
  });
}

/**
 * 恢复中断时留在数据库旁边的旧库、临时库里有完整的旧内容：清掉。
 * 正式库要像样（有账号、完整性查得过）才清——不然那个 .bak 可能是唯一的一份。返回没清掉的。
 */
export function removeRestoreLeftovers(dbPath: string, db: DatabaseSync): string[] {
  if (dbPath === ":memory:" || !existsSync(dbPath)) return [];
  const found = [...leftovers(dbPath, "pre-restore"), ...leftovers(dbPath, "restore")];
  if (!found.length) return [];
  const users = (db.prepare("SELECT COUNT(*) AS n FROM users").get() as { n: number }).n;
  const ok = (db.prepare("PRAGMA quick_check;").get() as { quick_check?: string } | undefined)?.quick_check === "ok";
  if (users === 0 || !ok) {
    console.warn(`[yangxia-server] 数据库旁边有上次恢复备份留下的文件，现在的库${users === 0 ? "没有账号" : "完整性有问题"}，先不清：${found.map((f) => basename(f)).join("、")}`);
    return found;
  }
  return removeQuietly(found);
}

/** 备份、恢复用的临时目录，正常做完就删；断电留下的（超过一小时）启动时清掉。 */
export function removeStaleTempDirs(now = Date.now(), root = tmpdir()): string[] {
  try {
    const old = readdirSync(root)
      .filter((f) => f.startsWith("yangxia-bkp-") || f.startsWith("yangxia-restore-"))
      .map((f) => join(root, f))
      .filter((f) => {
        try {
          return now - statSync(f).mtimeMs > 3_600_000;
        } catch {
          return false;
        }
      });
    return removeQuietly(old);
  } catch {
    return [];
  }
}

/** 离线 CLI 使用的简单原子落盘接口。 */
export function writeRestoredSqliteFile(targetDbPath: string, sqliteBytes: Buffer): void {
  const tx = atomicStageRestoreSqliteFile(targetDbPath, sqliteBytes);
  tx.commit();
}

/** 定期自动备份并按保留份数轮转清理旧自动备份文件。 */
export async function runAutoBackup(
  db: DatabaseSync,
  backupDir: string,
  passphrase: string,
  keepCount = 7,
  opts: { scrypt?: ScryptOptions; now?: Date } = {},
): Promise<{ filePath: string; pruned: string[] }> {
  mkdirSync(backupDir, { recursive: true });
  const now = opts.now ?? new Date();
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\..*$/, "").replace("T", "-");
  const fileName = `yangxia-auto-${stamp}.yxbackup`;
  const filePath = join(backupDir, fileName);
  const { buffer } = await exportEncryptedBackup(db, passphrase, { scrypt: opts.scrypt, now });
  // 写完才让轮换看见新文件。并发或同秒重试不能截断已存在的有效副本。
  const temp = join(backupDir, "." + randomBytes(16).toString("hex") + ".tmp");
  try {
    writeFileSync(temp, buffer, { mode: 0o600, flag: "wx", flush: true });
    linkSync(temp, filePath);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") {
      throw new AppError(409, "BACKUP_EXISTS", "同一秒已有备份，原件已保留，请稍后重试");
    }
    throw e;
  } finally {
    rmSync(temp, { force: true });
  }

  const autoFiles = readdirSync(backupDir)
    .filter((f) => /^yangxia-auto-.*\.yxbackup$/.test(f))
    .sort();
  const pruned: string[] = [];
  const limit = Math.max(1, keepCount);
  while (autoFiles.length > limit) {
    const oldest = autoFiles.shift()!;
    rmSync(join(backupDir, oldest), { force: true });
    pruned.push(oldest);
  }
  return { filePath, pruned };
}
