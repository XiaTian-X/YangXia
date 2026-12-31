// SQLite 连接管理与顺序迁移执行器（Node 24 内置 node:sqlite）。
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MIGRATIONS } from "./schema.ts";

export function openDatabase(dbPath: string): DatabaseSync {
  if (dbPath !== ":memory:") {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  try {
    if (dbPath !== ":memory:") {
      db.exec("PRAGMA journal_mode = WAL;");
    }
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec("PRAGMA busy_timeout = 5000;");
    // 删掉的内容用 0 覆盖（S1b 撤回并删除要擦掉）；只对当前连接有效，每次打开都要设，用 ON 不用 FAST（FAST 会留在空闲页里）
    db.exec("PRAGMA secure_delete = ON;");
    const before = appliedVersions(db);
    runMigrations(db);
    if (dbPath !== ":memory:") scrubOnce(db, before.size === 0);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/** 擦过一次的标记：在它之前（没开 secure_delete 的版本）删的东西会留在空闲页里。 */
const SCRUBBED_KEY = "system.secureDeleteSince";

/**
 * 第一次升到带 secure_delete 的这一版：重排一次，清掉以前删的东西留在空闲页里的内容（新库什么都没有，只记标记）。
 * 没擦成的（磁盘不够、被占用）不记标记，下次打开再擦。
 */
function scrubOnce(db: DatabaseSync, fresh: boolean): void {
  if (db.prepare("SELECT 1 FROM app_settings WHERE key = ?").get(SCRUBBED_KEY)) return;
  if (!fresh && !scrub(db)) {
    console.warn("[yangxia-server] 清理以前删过的内容没做成（磁盘空间不够，或者数据库被占用）：下次启动再做");
    return;
  }
  db.prepare("INSERT INTO app_settings (key, value_enc, iv, tag, is_secret, updated_at) VALUES (?, '5', '', '', 0, ?) ON CONFLICT(key) DO NOTHING").run(SCRUBBED_KEY, new Date().toISOString());
}

function appliedVersions(db: DatabaseSync): Set<number> {
  const has = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!has) return new Set();
  return new Set((db.prepare("SELECT version FROM schema_migrations").all() as { version: number }[]).map((r) => r.version));
}

/**
 * 擦掉删过的内容：重排整个库（VACUUM），再把 WAL 并进主文件、截断。
 * 返回擦干净没有：磁盘空间不够（重排要和库差不多大的空间）、别的连接占着的是没有——不抛错，删除本身已经做完了。
 * 文件系统层面（SSD、写时复制、快照）做不到物理擦除，告知里照实写。
 */
export function scrub(db: DatabaseSync): boolean {
  try {
    db.exec("VACUUM;");
    const r = db.prepare("PRAGMA wal_checkpoint(TRUNCATE);").get() as { busy?: number } | undefined;
    return (r?.busy ?? 0) === 0;
  } catch (err) {
    console.warn("[yangxia-server] 擦除没做成：", err instanceof Error ? err.message : err);
    return false;
  }
}

export function runMigrations(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);
  const applied = new Set(
    (db.prepare("SELECT version FROM schema_migrations").all() as { version: number }[]).map((r) => r.version),
  );
  if ([...applied].some(version => !MIGRATIONS.some(m => m.version === version))) {
    throw new Error("数据库来自不支持的版本。请使用配套的服务端。");
  }
  // 连接能力只对本次打开有效，旧程序不能在已升级的库上忽略段末修订继续写。
  db.function("yangxia_assessment_revisions", () => 1);
  // 防止升级前已打开的 019 连接在不识别接续凭据的情况下推周或发布。
  db.function("yangxia_assessment_revisions_020", () => 1);
  for (const m of MIGRATIONS) {
    if (applied.has(m.version)) continue;
    // 按 SQLite 官方 12-step 规范：涉及重建表的迁移须在事务外部临时关闭 foreign_keys，防止 DROP TABLE 级联删历史子表
    if (m.disableForeignKeys) {
      db.exec("PRAGMA foreign_keys = OFF;");
    }
    try {
      db.exec("BEGIN IMMEDIATE;");
      try {
        db.exec(m.sql);
        db.prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)").run(
          m.version,
          m.name,
          new Date().toISOString(),
        );
        db.exec("COMMIT;");
      } catch (err) {
        try {
          db.exec("ROLLBACK;");
        } catch {
          /* ignore rollback failure */
        }
        throw err;
      }
      if (m.disableForeignKeys) {
        const violations = db.prepare("PRAGMA foreign_key_check;").all();
        if (violations.length > 0) {
          throw new Error(`数据库迁移 ${m.name} 后存在外键完整性错误`);
        }
      }
    } finally {
      if (m.disableForeignKeys) {
        db.exec("PRAGMA foreign_keys = ON;");
      }
    }
  }
}
