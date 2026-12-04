import { readFileSync, readdirSync } from "node:fs";
import { expect, it } from "vitest";
import { autoBackupTick } from "../src/backup/auto.ts";
import { decryptAndVerifyBackup, exportEncryptedBackup, runAutoBackup } from "../src/backup/backup.ts";
import { backupLimits, checkSize } from "../src/backup/limits.ts";
import { readSetting, writeSetting } from "../src/db/settings.ts";
import { createTestServer, extractSessionCookie, FAST_SCRYPT, TEST_SETUP_CODE } from "./helpers.ts";

// 用真实小快照确定边界，不创建数百 MiB 的临时数据库。
it("生成、恢复和上传共用两道容量边界。超限时明确告警，保留有效副本", async () => {
  const srv = await createTestServer();
  const original = { ...backupLimits };
  const db = srv.ctx.getDb();
  const now = new Date("2026-11-12T00:00:00Z");
  const opts = { now, scrypt: FAST_SCRYPT };
  const pass = "test-only-backup";
  const dir = srv.ctx.config.backupDir;
  try {
    const init = await srv.req("/api/setup/init", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "AdminPassword123", setupCode: TEST_SETUP_CODE }) });
    const cookie = extractSessionCookie(init);
    writeSetting(db, "backup.autoEnabled", "true", now.toISOString());
    const first = await runAutoBackup(db, dir, pass, 1, opts);
    const bytes = readFileSync(first.filePath);
    const rawSize = (await decryptAndVerifyBackup(bytes, pass)).sqliteBytes.length;
    Object.assign(backupLimits, { fileBytes: bytes.length, databaseBytes: rawSize });
    expect(() => checkSize("fileBytes", bytes.length)).not.toThrow();
    expect((await decryptAndVerifyBackup(bytes, pass)).sqliteBytes.length).toBe(rawSize);
    await expect(runAutoBackup(db, dir, pass, 1, opts)).rejects.toMatchObject({ code: "BACKUP_EXISTS" });

    Object.assign(backupLimits, { fileBytes: original.fileBytes, databaseBytes: rawSize - 1 });
    await expect(exportEncryptedBackup(db, pass, opts)).rejects.toMatchObject({ code: "BACKUP_TOO_LARGE" });
    await expect(decryptAndVerifyBackup(bytes, pass)).rejects.toMatchObject({ code: "BACKUP_TOO_LARGE" });
    Object.assign(backupLimits, { fileBytes: bytes.length - 1, databaseBytes: original.databaseBytes });
    await expect(decryptAndVerifyBackup(bytes, pass)).rejects.toMatchObject({ code: "BACKUP_TOO_LARGE" });
    const route = "/api/admin/backup/restore";
    const headers = { method: "POST", cookie, csrf: true, origin: "http://localhost" };
    const fd = new FormData();
    fd.append("passphrase", pass);
    fd.append("file", new Blob([new Uint8Array(bytes)]), "test.yxbackup");
    expect((await srv.req(route, { ...headers, body: fd })).status).toBe(413);
    expect((await srv.req(route, { ...headers, headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ passphrase: pass, backupBase64: bytes.toString("base64") }) })).status).toBe(413);

    Object.assign(backupLimits, { fileBytes: 128 });
    const deps = { getDb: () => db, backupDir: dir, passphrase: pass, scrypt: FAST_SCRYPT };
    const later = new Date(now.getTime() + 3600000);
    await expect(autoBackupTick(deps, later)).rejects.toMatchObject({ code: "BACKUP_TOO_LARGE" });
    expect(readSetting(db, "backup.lastFailure")).toContain("超过");
    expect(readSetting(db, "backup.lastAutoAt")).toBeNull();
    expect(readdirSync(dir)).toHaveLength(1);
    expect(readFileSync(first.filePath).equals(bytes)).toBe(true);
    Object.assign(backupLimits, original);
    await autoBackupTick(deps, later);
    expect(readSetting(db, "backup.lastFailure")).toBeNull();
    db.exec("DROP TABLE review_versions");
    await expect(exportEncryptedBackup(db, pass, opts)).rejects.toMatchObject({ code: "BACKUP_MISSING_TABLES" });
  } finally {
    Object.assign(backupLimits, original);
    srv.cleanup();
  }
});
