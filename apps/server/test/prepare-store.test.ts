import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import { createSession } from "../src/auth/middleware.ts";
import type { AuthActor } from "../src/auth/permissions.ts";
import { decryptAndVerifyBackup, exportEncryptedBackup } from "../src/backup/backup.ts";
import { newId } from "../src/crypto/tokens.ts";
import { openDatabase } from "../src/db/database.ts";
import { withProfileLock, type ProfileRowMeta } from "../src/db/lock.ts";
import { assertLinkableMember, assertSubjectAvailable, withInitialMembership } from "../src/domain/membership.ts";
import { verifyOwnership } from "../src/domain/ownership-ledger.ts";
import {
  assertRepairable,
  deletePreparation,
  isRepairable,
  listPreparations,
  loadPreparation,
  preparationReceipt,
  savePreparation,
} from "../src/domain/prepare-store.ts";
import { createTestServer, FAST_SCRYPT } from "./helpers.ts";

const now = new Date("2026-12-31T14:00:00Z");
const zone = "Asia/Shanghai";
const input = {
  code: "合成甲",
  isManaged: false,
  timezone: zone,
  age: "a18",
  expiresOn: "2027-02-16",
  payload: { input: { birth: "1999-01" }, ready: true },
};
let db: DatabaseSync;
let dataDir: string;
let self: AuthActor, admin: AuthActor;

function user(role: AuthActor["role"], target = db): AuthActor {
  const userId = newId();
  target.prepare("INSERT INTO users VALUES (?,?,?, ?, ?,NULL)").run(userId, userId, "test", role, now.toISOString());
  return {
    userId,
    role,
    username: userId,
    sessionKind: "web",
    boundProfileId: null,
    viaCookie: true,
    sessionId: createSession(target, { userId, kind: "web", now }).sessionId,
  };
}

function create(id: string, code: string, owner = self.userId, age = "a18") {
  const profile = {
    age,
    product: "样例",
    startDate: "2026-12-30",
    segments: [{ n: 1, week: 1, start: "2026-12-30", type: "标准", product: "样例" }],
  };
  db.prepare(
    `INSERT INTO profiles(id, code, owner_user_id, profile_json, created_at, updated_at)
    VALUES (?,?,?,?,?,?)`,
  ).run(id, code, owner, JSON.stringify(profile), now.toISOString(), now.toISOString());
  return db.prepare("SELECT * FROM profiles WHERE id=?").get(id) as unknown as ProfileRowMeta;
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "yangxia-prepare-store-"));
  db = openDatabase(":memory:");
  self = user("member");
  admin = user("admin");
});

afterEach(() => {
  db.close();
  rmSync(dataDir, { recursive: true, force: true });
});

describe("待开始记录独立于正式档案", () => {
  it("同一代号和本人位置不能重复申请、关联、迁入或改名占用；管理员不读取别人的准备内容", () => {
    const p = savePreparation(db, dataDir, self, input, now);
    expect(db.prepare("SELECT id FROM profiles").get()).toBeUndefined();
    expect(listPreparations(db, dataDir, admin, now)).toEqual([]);
    expect(() => loadPreparation(db, dataDir, admin, p.id, now)).toThrow(/找不到/);
    expect(() => deletePreparation(db, dataDir, admin, p.id, 1, now)).toThrow(/找不到/);
    expect(() => savePreparation(db, dataDir, self, { ...input, code: "第二份" }, now)).toThrow(/本人/);
    expect(() => savePreparation(db, dataDir, admin, input, now)).toThrow(/代号/);
    expect(() => assertLinkableMember(db, admin, admin.userId, "a18", self.userId)).toThrow(/本人/);
    expect(() => withInitialMembership(db, dataDir, self, "a18", {}, now, () => create("dup", "别名"))).toThrow(/本人/);
    expect(() => create("raw", "别名")).toThrow(/reservation/);
    const other = create("other", "另一个人", admin.userId);
    expect(() =>
      withProfileLock(db, other.id, 1, () => db.prepare("UPDATE profiles SET code=? WHERE id=?").run(input.code, other.id)),
    ).toThrow(/代号/);
    expect(() => savePreparation(db, dataDir, admin, { ...input, code: "第三份" }, now)).toThrow(/本人/);
    expect(() =>
      savePreparation(
        db,
        dataDir,
        self,
        {
          ...input,
          code: "代管",
          id: p.id,
          expectedVersion: 1,
          isManaged: true,
        },
        now,
      ),
    ).toThrow(/另一人/);
  });

  it("代管本人关联与无账号分别保留，身份和权限失效不能复用旧页面", () => {
    const managed = { ...input, isManaged: true, memberUserId: self.userId };
    expect(() => savePreparation(db, dataDir, admin, managed, now)).toThrow(/先核对/);
    const first = savePreparation(db, dataDir, admin, { ...managed, memberVerified: true }, now);
    expect(() => assertSubjectAvailable(db, self.userId)).toThrow(/本人/);
    savePreparation(db, dataDir, admin, { ...input, code: "乙", isManaged: true }, now);
    savePreparation(db, dataDir, admin, { ...input, code: "丙", isManaged: true }, now);
    expect(listPreparations(db, dataDir, admin, now)).toHaveLength(3);
    expect(() => listPreparations(db, dataDir, self, now)).toThrow(/失效/);
    self.sessionId = createSession(db, { userId: self.userId, kind: "web", now }).sessionId;
    expect(listPreparations(db, dataDir, self, now).map((p) => p.payload)).toEqual([{ deleteOnly: true }]);
    expect(() => loadPreparation(db, dataDir, self, first.id, now)).toThrow(/找不到/);
    expect(() => loadPreparation(db, dataDir, { ...admin, sessionKind: "mobile_account" }, first.id, now)).toThrow();
    db.prepare("UPDATE auth_sessions SET revoked_at=? WHERE id=?").run(now.toISOString(), admin.sessionId);
    expect(() => loadPreparation(db, dataDir, admin, first.id, now)).toThrow(/失效/);
    db.prepare("UPDATE users SET role='member' WHERE id=?").run(admin.userId);
    admin.role = "member";
    admin.sessionId = createSession(db, { userId: admin.userId, kind: "web", now }).sessionId;
    expect(listPreparations(db, dataDir, admin, now).every((p) => p.payload.deleteOnly)).toBe(true);
    expect(() => loadPreparation(db, dataDir, admin, first.id, now)).toThrow(/找不到/);
    deletePreparation(db, dataDir, self, first.id, 1, now);
    deletePreparation(db, dataDir, self, first.id, 1, now);
    expect(preparationReceipt(db, admin, first.id, 1)).toBe("deleted");
    expect(() => assertSubjectAvailable(db, self.userId)).not.toThrow();
  });

  it("版本冲突与启用失败均不丢进度，成功时只移交一次且旧快照缺凭据", () => {
    const first = savePreparation(db, dataDir, self, input, now);
    const next = { ...input, id: first.id, expectedVersion: 1, payload: { input: input.payload.input, locked: true } };
    const row = savePreparation(db, dataDir, self, next, now);
    expect(row.version).toBe(2);
    expect(() => savePreparation(db, dataDir, self, next, now)).toThrow(/进度已变化/);
    const activate = (version: number, fail = false) =>
      withInitialMembership(
        db,
        dataDir,
        self,
        "a18",
        {
          profile: { code: row.code, timezone: zone, birth: "1999-01" },
          preparation: { id: first.id, expectedVersion: version },
        },
        now,
        () => {
          const created = create(first.id, row.code);
          if (fail) throw Error("模拟后续写入失败");
          return created;
        },
      );
    expect(() => activate(1)).toThrow(/进度已变化/);
    expect(() => activate(2, true)).toThrow(/写入失败/);
    expect(loadPreparation(db, dataDir, self, row.id, now).payload).toEqual(next.payload);
    expect(preparationReceipt(db, self, first.id, 2)).toBeNull();
    expect(activate(2).id).toBe(first.id);
    expect(preparationReceipt(db, self, first.id, 2)).toBe("activated");
    expect(preparationReceipt(db, admin, first.id, 2)).toBeNull();
    expect(() => activate(2)).toThrow(/找不到/);
    expect(listPreparations(db, dataDir, self, now)).toHaveLength(0);
    verifyOwnership(db, dataDir);
    db.exec("DELETE FROM ownership_receipts WHERE rowid=(SELECT max(rowid) FROM ownership_receipts)");
    expect(() => verifyOwnership(db, dataDir)).toThrow(/这份数据库缺少/);
  });

  it("保存到期日仍可办理；档案当地次日释放占位，再删幂等，旧备份不可覆盖", () => {
    const p = savePreparation(db, dataDir, self, { ...input, expiresOn: "2026-12-31" }, now);
    expect(loadPreparation(db, dataDir, self, p.id, new Date("2026-12-31T15:59:59Z")).id).toBe(p.id);
    const day2 = new Date("2026-12-31T16:00:00Z");
    expect(listPreparations(db, dataDir, self, day2)).toEqual([]);
    expect(preparationReceipt(db, self, p.id, 1)).toBe("expired");
    const q = savePreparation(db, dataDir, self, input, day2);
    deletePreparation(db, dataDir, self, p.id, 1, day2);
    expect(listPreparations(db, dataDir, self, day2)).toHaveLength(1);
    deletePreparation(db, dataDir, self, q.id, 1, day2);
    deletePreparation(db, dataDir, self, q.id, 1, day2);
    expect(preparationReceipt(db, self, q.id, 1)).toBe("deleted");
    expect(db.prepare("SELECT 1 FROM audit_logs WHERE profile_id=?").get(q.id)).toBeUndefined();
    expect(() => assertSubjectAvailable(db, self.userId)).not.toThrow();
    db.exec("DELETE FROM ownership_receipts");
    expect(() => verifyOwnership(db, dataDir)).toThrow(/这份数据库缺少/);
  });

  it("满 65 岁当月销毁候选内容，旧页面不能再按成人启用", () => {
    const p = savePreparation(
      db,
      dataDir,
      self,
      { ...input, age: "a40", payload: { input: { birth: "1962-01" }, ready: true } },
      now,
    );
    const day2 = new Date("2026-12-31T16:00:00Z");
    const row = loadPreparation(db, dataDir, self, p.id, day2);
    expect(row.version).toBe(2);
    expect(row.age).toBe("a65");
    expect(row.payload).toEqual({ agedOut: true, input: { code: input.code, timezone: zone } });
    expect(() => assertSubjectAvailable(db, self.userId)).toThrow();
    expect(() => savePreparation(db, dataDir, self, { ...input, id: row.id, expectedVersion: row.version }, day2)).toThrow(/年龄/);
    deletePreparation(db, dataDir, self, p.id, 2, day2);
    expect(() => assertSubjectAvailable(db, self.userId)).not.toThrow();
  });

  it("跨到 40 岁可重筛更新原占位，不能退回旧年龄", () => {
    const payload = { input: { birth: "1987-01" } };
    const p = savePreparation(db, dataDir, self, { ...input, payload }, now);
    const next = { ...input, payload, id: p.id, expectedVersion: p.version };
    const day2 = new Date("2026-12-31T16:00:00Z");
    const updated = savePreparation(db, dataDir, self, { ...next, age: "a40" }, day2);
    expect(updated).toMatchObject({ id: p.id, version: 2, age: "a40" });
    expect(() => savePreparation(db, dataDir, self, { ...next, expectedVersion: 2 }, day2)).toThrow(/年龄/);
    expect(listPreparations(db, dataDir, self, day2)).toHaveLength(1);
  });

  it("跨到 40 岁当月重筛后可直接启用，不需先保存第二次", () => {
    const birth = "1987-01";
    const p = savePreparation(db, dataDir, self, { ...input, payload: { input: { birth } } }, now);
    const activate = (date: Date, age: string, month = birth) =>
      withInitialMembership(
        db,
        dataDir,
        self,
        age,
        {
          profile: { code: p.code, birth: month, timezone: zone },
          preparation: { id: p.id, expectedVersion: 1 },
        },
        date,
        () => create(p.id, p.code, self.userId, age),
      );
    const day2 = new Date("2026-12-31T16:00:00Z");
    expect(() => activate(now, "a40")).toThrow(/不一致/);
    expect(() => activate(day2, "a40", "1986-12")).toThrow(/出生年月/);
    expect(() => activate(day2, "a18")).toThrow(/不一致/);
    expect(activate(day2, "a40")).toMatchObject({ id: p.id, age: "a40" });
    expect(listPreparations(db, dataDir, self, day2)).toEqual([]);
  });

  it("满 65 岁后仅同一人长者流程可接管原占位，退回、改名、改出生月及旧页尝试均失败", () => {
    const p = savePreparation(db, dataDir, self, { ...input, age: "a40", payload: { input: { birth: "1962-01" } } }, now);
    const day2 = new Date("2026-12-31T16:00:00Z");
    const activate = (age: string, version = 2, birth = "1962-01", code = p.code) =>
      withInitialMembership(
        db,
        dataDir,
        self,
        age,
        {
          profile: { code, birth, timezone: zone },
          preparation: { id: p.id, expectedVersion: version },
        },
        day2,
        () => create(p.id, code, self.userId, age),
      );
    expect(() => activate("a40", 1)).toThrow(/进度已变化/);
    expect(() => activate("a40")).toThrow(/不一致/);
    expect(() => activate("a65", 2, "1961-12")).toThrow(/出生年月/);
    expect(() => activate("a65", 2, "1962-01", "另一位")).toThrow(/不一致/);
    expect(activate("a65")).toMatchObject({ id: p.id, code: input.code, age: "a65" });
    expect(preparationReceipt(db, self, p.id, 2)).toBe("activated");
    expect(listPreparations(db, dataDir, self, day2)).toEqual([]);
  });

  it("实际加密备份恢复拒绝已收紧前的快照，最新备份跨过期日恢复时先擦除待开始记录", async () => {
    const s = await createTestServer({ now, fileBackedDb: true });
    try {
      const ctx = s.ctx,
        actor = user("member", ctx.getDb());
      const backup = async () => {
        const key = "sample-password";
        const snapshot = await exportEncryptedBackup(ctx.getDb(), key, { scrypt: FAST_SCRYPT, now });
        return (await decryptAndVerifyBackup(snapshot.buffer, key)).sqliteBytes;
      };
      const p = savePreparation(ctx.getDb(), s.tempDir, actor, input, now);
      const stale = await backup();
      const latest = savePreparation(
        ctx.getDb(),
        s.tempDir,
        actor,
        {
          ...input,
          id: p.id,
          expectedVersion: 1,
          payload: { ...input.payload, ready: false },
        },
        now,
      );
      expect(() => ctx.restoreSqliteBytes(stale)).toThrow(/缺少/);
      expect(loadPreparation(ctx.getDb(), s.tempDir, actor, p.id, now)).toEqual(latest);
      const current = await backup();
      s.setNow(new Date("2027-02-17T01:00:00Z"));
      ctx.restoreSqliteBytes(current);
      expect(ctx.getDb().prepare("SELECT 1 FROM intake_preparations").get()).toBeUndefined();
      expect(preparationReceipt(ctx.getDb(), actor, p.id, latest.version)).toBe("expired");
      expect(() => ctx.restoreSqliteBytes(current)).toThrow(/缺少/);
    } finally {
      s.cleanup();
    }
  });
});

describe("首段日期修复的无历史判定", () => {
  it("从未绑定的空档可核对，进度、当天事件或作废课任一存在都拒绝", () => {
    const row = create(newId(), input.code);
    expect(isRepairable(db, row)).toBe(true);
    expect(isRepairable(db, { ...row, profile_json: JSON.stringify({ ...JSON.parse(row.profile_json), progressLog: [{}] }) })).toBe(
      false,
    );
    db.prepare("INSERT INTO day_events VALUES (?, 'e', '2026-12-30', '{}')").run(row.id);
    expect(isRepairable(db, row)).toBe(false);
    db.exec("DELETE FROM day_events");
    db.prepare(
      `INSERT INTO courses(id,profile_id,course_id,segment,week,day,status,course_json,snapshot_hash,created_at,updated_at)
      VALUES ('c',?,'c',1,1,'A','invalidated','{}','h','t','t')`,
    ).run(row.id);
    expect(() => assertRepairable(db, row)).toThrow(/已有课程/);
  });

  it("已停用的设备可能还有未传内容，孤立的导入档案也不自动重定日期", () => {
    const row = create(newId(), input.code);
    db.prepare(`INSERT INTO audit_logs(id,profile_id,action,created_at) VALUES('x',?,'profile.import_v1','t')`).run(row.id);
    expect(isRepairable(db, row)).toBe(false);
    db.exec("DELETE FROM audit_logs");
    // 建档前已经过期的手机会话不可能用过该档案。
    createSession(db, { userId: self.userId, kind: "mobile_account", now: new Date("2026-11-01T00:00:00Z") });
    expect(isRepairable(db, row)).toBe(true);
    createSession(db, { userId: self.userId, kind: "mobile_account", now });
    db.prepare("UPDATE auth_sessions SET revoked_at=? WHERE kind='mobile_account'").run(now.toISOString());
    expect(() => assertRepairable(db, row)).toThrow(/待传记录/);
  });
});
