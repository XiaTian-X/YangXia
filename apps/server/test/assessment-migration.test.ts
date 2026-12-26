// 只用隔离的合成数据库，覆盖 018 → 019、旧服务写入、加密恢复和撤回重放。
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gzipSync } from "node:zlib";
import { afterEach, expect, it, vi } from "vitest";
import { atomicStageRestoreSqliteFile, decryptAndVerifyBackup, exportEncryptedBackup } from "../src/backup/backup.ts";
import type { AssessmentDbRow } from "../src/db/bundle.ts";
import { appendEndRevision, endHistories, operationMembers } from "../src/db/end-history.ts";
import { openDatabase, runMigrations } from "../src/db/database.ts";
import { withTransaction } from "../src/db/lock.ts";
import { openServerDatabase } from "../src/db/open.ts";
import { MIGRATIONS } from "../src/db/schema.ts";
import { resumeInTx, revokeInTx, withdrawProfile, withdrawalsPath } from "../src/domain/withdraw.ts";
import { FAST_SCRYPT } from "./helpers.ts";

// 构造旧版和损坏的输入时，只替换压缩器收到的合成库。加密、解密、迁移和检查均用正式入口。
vi.mock("node:zlib", async importOriginal => {
  const real = await importOriginal<typeof import("node:zlib")>();
  return { ...real, gzipSync: vi.fn(real.gzipSync) };
});

const phrase = "test-only-backup";
const pack = (db: DatabaseSync) => exportEncryptedBackup(db, phrase, { scrypt: FAST_SCRYPT });
async function restoreCandidate(bytes: Buffer) {
  const db = openDatabase(":memory:");
  try {
    const real = await vi.importActual<typeof import("node:zlib")>("node:zlib");
    vi.mocked(gzipSync).mockReturnValueOnce(real.gzipSync(bytes));
    return await decryptAndVerifyBackup((await pack(db)).buffer, phrase);
  } finally { db.close(); }
}

const dirs: string[] = [];
afterEach(() => {
  vi.mocked(gzipSync).mockClear();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const dataDir = mkdtempSync(join(tmpdir(), "yangxia-assessment-"));
  dirs.push(dataDir);
  const old = join(dataDir, "old.sqlite"), dbPath = join(dataDir, "live.sqlite");
  const db = new DatabaseSync(old);
  try {
    db.exec("CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, name TEXT, applied_at TEXT)");
    for (const m of MIGRATIONS.filter(m => m.version <= 18)) {
      db.exec(m.sql);
      db.prepare("INSERT INTO schema_migrations VALUES(?,?,'old')").run(m.version, m.name);
    }
    db.exec(`
      INSERT INTO users(id,username,password_hash,role,created_at) VALUES('u','owner','unused','admin','old');
      INSERT INTO profiles(id,code,owner_user_id,is_managed,profile_json,created_at,updated_at)
        VALUES('p','甲','u',0,'{"age":"a18"}','old','old'),('q','乙','u',1,'{"age":"a40"}','old','old');
      INSERT INTO assessments(id,profile_id,kind,assess_date,logical_path,assessment_json,created_at)
        VALUES('a','p','段末','2026-11-30','a','{ "kind":"段末", "tests":[], "conclusion":{"result":"进阶"} }','old'),
              ('b','p','段末','2026-11-30','b','{"kind":"段末","bodyBeforeStop":true,"conclusion":{"result":"进阶"}}','old'),
              ('c','q','段末','2026-11-30','c','{"kind":"段末"}','old');
    `);
  } finally { db.close(); }
  copyFileSync(old, dbPath);
  return { old, dbPath, dataDir };
}

const originals = (db: DatabaseSync) => db.prepare(
  "SELECT id,profile_id,kind,assess_date,assessment_json,created_at FROM assessments ORDER BY id").all();
const history = (db: DatabaseSync) => ({
  originals: originals(db),
  revisions: db.prepare("SELECT * FROM assessment_revisions ORDER BY assessment_id,ordinal").all(),
  receipts: db.prepare("SELECT * FROM end_review_receipts ORDER BY profile_version").all(),
});

function append(db: DatabaseSync) {
  const rows = db.prepare("SELECT * FROM assessments WHERE profile_id='p' ORDER BY id").all() as unknown as AssessmentDbRow[];
  const base = { actorId: "u", at: "now", templateHash: "template", operationId: "same-operation" };
  const latest = rows.map(row => {
    const first = appendEndRevision(db, row, undefined, { ...base, version: 1, source: [], conclusion: { result: "进阶" } });
    return appendEndRevision(db, row, first, { ...base, version: 2, source: [], conclusion: { result: "原样" } });
  });
  const members = operationMembers(latest);
  const grant = db.prepare("SELECT grant_id FROM profiles WHERE id='p'").get()!.grant_id;
  db.prepare(`INSERT INTO end_review_receipts
    (profile_id,profile_version,week_start,operation_id,state,message,actor_id,grant_id,members_json) VALUES
    ('p',2,'2026-11-23','same-operation','update','已更新','u',?,?),
    ('p',3,'2026-11-16','wait','hold','待核对','u',?,'[]')`).run(grant, members, grant);
  return { rows, latest };
}

it("旧库及旧密备不回填，旧连接不能继续更正、开段或发课，新程序拒绝未知版本", async () => {
  const { old, dbPath } = fixture();
  const source = new DatabaseSync(old, { readOnly: true });
  const before = originals(source);
  source.close();
  const bytes = readFileSync(old);
  const db = openDatabase(dbPath);
  try {
    runMigrations(db);
    expect(history(db)).toEqual({ originals: before, revisions: [], receipts: [] });
    expect(db.prepare("SELECT DISTINCT prior_body,prior_wall FROM assessments").all()).toEqual([{ prior_body: 0, prior_wall: 0 }]);
    append(db);
  } finally { db.close(); }

  // 旧程序只查询已执行的版本，没有本版的连接函数。
  const legacy = new DatabaseSync(dbPath);
  try {
    expect(legacy.prepare("SELECT max(version) AS v FROM schema_migrations").get()?.v).toBeGreaterThanOrEqual(19);
    for (const sql of [
      "UPDATE profiles SET profile_json='{}'",
      "UPDATE reviews SET review_json='{}'",
      "UPDATE assessments SET assessment_json='{}'",
      "INSERT INTO assessments SELECT * FROM assessments WHERE 0",
      "INSERT INTO courses SELECT * FROM courses WHERE 0",
      "UPDATE calendar_entries SET status='published'",
    ]) expect(() => legacy.exec(sql)).toThrow(/yangxia_assessment_revisions/);
    legacy.exec("INSERT INTO schema_migrations VALUES(9999,'future','now')");
  } finally { legacy.close(); }
  expect(() => openDatabase(dbPath)).toThrow(/不支持的版本/);

  const oldBackup = await restoreCandidate(bytes);
  atomicStageRestoreSqliteFile(dbPath, oldBackup.sqliteBytes).commit();
  const restored = openDatabase(dbPath);
  try {
    expect(history(restored)).toEqual({ originals: before, revisions: [], receipts: [] });
    expect(readFileSync(old).equals(bytes)).toBe(true);
  } finally { restored.close(); }
});

it("同号可关联同日多份原件，拒绝串档、跳号、跨原件和覆盖，事务失败不留半条链", () => {
  const db = openDatabase(fixture().dbPath);
  try {
    const { rows, latest: [a, b] } = append(db);
    const before = history(db);
    expect(before.revisions).toHaveLength(4);
    const data = { actorId: "u", at: "later", templateHash: "template", operationId: "new", version: 3,
      source: [], conclusion: { result: "原样" } };
    const next = (prev = a) => appendEndRevision(db, rows[0], prev, data);
    expect(() => appendEndRevision(db, { ...rows[0], id: "c" }, undefined, data)).toThrow(/FOREIGN KEY/);
    expect(() => next(b)).toThrow();
    expect(() => appendEndRevision(db, { ...rows[0], assessment_json: "{}" }, a, data)).toThrow();
    expect(() => next({ ...a, ordinal: 2 })).toThrow();
    expect(() => withTransaction(db, () => {
      next();
      next(b);
    })).toThrow();
    for (const sql of [
      "UPDATE assessments SET assessment_json='{}' WHERE id='a'",
      "DELETE FROM assessments WHERE id='a'",
      "INSERT OR REPLACE INTO assessments SELECT * FROM assessments WHERE id='a'",
      "DELETE FROM assessment_revisions WHERE assessment_id='b' AND ordinal=1",
      "UPDATE assessment_revisions SET conclusion_json='{}'",
      "INSERT OR REPLACE INTO assessment_revisions SELECT * FROM assessment_revisions",
      "UPDATE end_review_receipts SET message='ok'",
      "DELETE FROM end_review_receipts",
      "INSERT OR REPLACE INTO end_review_receipts SELECT * FROM end_review_receipts",
    ]) expect(() => db.exec(sql)).toThrow();
    db.exec("UPDATE assessments SET prior_body=1,prior_wall=1,logical_path='历史/'||logical_path,archived_segment=1");
    expect(history(db)).toEqual(before);
  } finally { db.close(); }
});

it("恢复和回滚保留原件、各版及待核回执，撤回停用保留，整档删除和恢复重放只清本档", async () => {
  const f = fixture();
  let db = openDatabase(f.dbPath);
  try {
    append(db);
    const before = history(db);
    revokeInTx(db, "p", "now");
    expect(history(db)).toEqual(before);
    resumeInTx(db, "p", "now");
    const { sqliteBytes } = await decryptAndVerifyBackup((await pack(db)).buffer, phrase);
    db.close();
    atomicStageRestoreSqliteFile(f.dbPath, readFileSync(f.old)).rollback();
    db = openServerDatabase(f);
    expect(history(db)).toEqual(before);
    db.close();
    atomicStageRestoreSqliteFile(f.dbPath, sqliteBytes).commit();
    db = openServerDatabase(f);
    expect(history(db)).toEqual(before);
    const rows = db.prepare("SELECT * FROM assessments WHERE profile_id='p'").all() as unknown as AssessmentDbRow[];
    for (const h of endHistories(db, "p", rows).values()) {
      expect(h.original.conclusion.result).toBe("进阶");
      expect(h.record.conclusion.result).toBe("原样");
    }
    withdrawProfile(db, withdrawalsPath(f.dataDir), {
      profileId: "p", actorUserId: "u", actorSessionId: "session", now: new Date(), checkAndAbort() {},
    });
    const deleted = { originals: before.originals.filter(r => r.profile_id === "q"), revisions: [], receipts: [] };
    expect(history(db)).toEqual(deleted);
    db.close();
    atomicStageRestoreSqliteFile(f.dbPath, sqliteBytes).commit();
    db = openServerDatabase(f);
    expect(history(db)).toEqual(deleted);
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally { if (db.isOpen) db.close(); }
});

it("快照缺少只追加保护、前一版指向另一份评估时，备份和恢复都不放行", async () => {
  const { dbPath } = fixture();
  const db = openDatabase(dbPath);
  try {
    append(db);
    const trigger = db.prepare("SELECT sql FROM sqlite_master WHERE name='keep_assessment_revisions'").get()!.sql;
    db.exec("DROP TRIGGER keep_assessment_revisions");
    await expect(pack(db)).rejects.toMatchObject({ code: "BACKUP_CORRUPTED" });
    db.exec(`UPDATE assessment_revisions SET previous_id=(SELECT id FROM assessment_revisions WHERE assessment_id='b' AND ordinal=0)
      WHERE assessment_id='a' AND ordinal=1`);
    db.exec(String(trigger));
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    await expect(pack(db)).rejects.toMatchObject({ code: "BACKUP_CORRUPTED" });
  } finally { db.close(); }
  await expect(restoreCandidate(readFileSync(dbPath))).rejects.toMatchObject({ code: "BACKUP_CORRUPTED" });
});

it.each([
  { missing: "所有原件认证与修订", table: "assessment_revisions", condition: "profile_id='p'", count: 4 },
  { missing: "全部修订", table: "assessment_revisions", condition: "profile_version=2", count: 2 },
  { missing: "同号两份中的一份修订", table: "assessment_revisions", condition: "profile_version=2 AND assessment_id='a'", count: 1 },
  { missing: "办理回执", table: "end_review_receipts", condition: "profile_version=2", count: 1 },
])("备份和恢复拒绝缺少$missing 的更新操作，不能退回原结论", async ({ table, condition, count }) => {
  const { dbPath } = fixture();
  const db = openDatabase(dbPath);
  try {
    append(db);
    const name = "delete_" + table + "_with_profile";
    const trigger = db.prepare("SELECT sql FROM sqlite_master WHERE name=?").get(name)!.sql;
    db.exec("DROP TRIGGER " + name);
    const deleted = db.prepare("DELETE FROM " + table + " WHERE " + condition).run();
    expect(deleted.changes).toBe(count);
    db.exec(String(trigger));
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    await expect(pack(db)).rejects.toMatchObject({ code: "BACKUP_CORRUPTED" });
  } finally { db.close(); }
  await expect(restoreCandidate(readFileSync(dbPath))).rejects.toMatchObject({ code: "BACKUP_CORRUPTED" });
});
