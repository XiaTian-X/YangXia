// 只验证凭据、原件与归属，隔离的合成 SQLite 不代表通过整档训练资格核对。
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gzipSync } from "node:zlib";
import { afterEach, expect, it, vi } from "vitest";
import { ASSESS_FORMAT, DECLARATION, auditProfileBundle } from "@yangxia/course-core";
import { atomicStageRestoreSqliteFile, decryptAndVerifyBackup, exportEncryptedBackup } from "../src/backup/backup.ts";
import { writeAuditLog } from "../src/db/audit.ts";
import { loadProfileState } from "../src/db/bundle.ts";
import { openDatabase, runMigrations } from "../src/db/database.ts";
import { withTransaction } from "../src/db/lock.ts";
import { openServerDatabase } from "../src/db/open.ts";
import { previewResumeEvidence, readResumeReceipt, recordResumeEvidence, validResumeHistory } from "../src/db/resume-evidence.ts";
import { MIGRATIONS } from "../src/db/schema.ts";
import { resumeInTx, revokeInTx, withdrawProfile, withdrawalsPath } from "../src/domain/withdraw.ts";
import { createTestServer, extractSessionCookie, FAST_SCRYPT, makeA18HomeProfile, passTrainingWeek, TEST_SETUP_CODE } from "./helpers.ts";

vi.mock("node:zlib", async importOriginal => {
  const real = await importOriginal<typeof import("node:zlib")>();
  return { ...real, gzipSync: vi.fn(real.gzipSync) };
});
const phrase = "temporary-test-only";
const pack = (db: DatabaseSync) => exportEncryptedBackup(db, phrase, { scrypt: FAST_SCRYPT });
const resources: { db: DatabaseSync; dataDir: string }[] = [];
afterEach(() => {
  vi.mocked(gzipSync).mockClear();
  for (const f of resources.splice(0)) {
    if (f.db.isOpen) f.db.close();
    rmSync(f.dataDir, { recursive: true, force: true });
  }
});

// 019 和待拒绝的损坏库在正式导出前会被拒绝。与段末迁移测试相同，仅替换压缩输入。
async function restoreBytes(bytes: Buffer) {
  const db = openDatabase(":memory:");
  try {
    const real = await vi.importActual<typeof import("node:zlib")>("node:zlib");
    vi.mocked(gzipSync).mockReturnValueOnce(real.gzipSync(bytes));
    return await decryptAndVerifyBackup((await pack(db)).buffer, phrase);
  } finally { db.close(); }
}

const start = "2026-11-02", today = "2026-12-07";
const now = new Date(today + "T03:00:00.000Z");
const original = new Date(start + "T03:00:00.000Z");
const late = new Date("2026-11-16T03:00:00.000Z");
const first = { n: 1, week: 1, start, product: "18-39岁-居家版", type: "标准", training: true };
const next = { n: 1, week: 2, start: today, product: first.product, type: first.type };
const receipt = { confirmation: "confirm", start: today, week: 2, gapRecorded: true, assessmentId: "gap" };

function fixture(opts: { old?: boolean; end?: boolean; product?: string } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "yangxia-resume-evidence-"));
  const dbPath = join(dataDir, "live.sqlite");
  const db = opts.old ? new DatabaseSync(dbPath) : openDatabase(dbPath);
  const f = { db, dataDir, dbPath };
  resources.push(f);
  if (opts.old) {
    db.function("yangxia_assessment_revisions", () => 1);
    db.exec("CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, name TEXT, applied_at TEXT)");
    for (const m of MIGRATIONS.filter(m => m.version <= 19)) {
      db.exec(m.sql);
      db.prepare("INSERT INTO schema_migrations VALUES(?,?,'old')").run(m.version, m.name);
    }
  }
  db.exec("INSERT INTO users(id,username,password_hash,role,created_at) VALUES('u','owner','unused','admin','old')");
  const week = opts.end ? 4 : 1;
  const product = opts.product ?? first.product;
  const profile = { age: "a18", product, segments: [{ ...first, week, product }], resumeWeekStarts: ["1999-01-01"] };
  db.prepare(`INSERT INTO profiles(id,code,owner_user_id,is_managed,profile_json,created_at,updated_at)
    VALUES('p','甲','u',0,?,?,?),('q','乙','u',1,'{}','old','old')`)
    .run(JSON.stringify(profile), original.toISOString(), now.toISOString());
  writeAuditLog(db, { profileId: "p", actorUserId: "u", action: "profile.create", now: original });
  db.prepare(`INSERT INTO reviews(id,profile_id,segment,week,start_date,review_json,review_md,created_at,updated_at)
    VALUES('review','p',1,?,?,'{"trainings":2,"symptoms":false}',?,'old','old')`).run(week, start, DECLARATION);
  const insert = db.prepare(`INSERT INTO assessments(id,profile_id,kind,assess_date,logical_path,assessment_json,created_at)
    VALUES(?,'p',?,?,?,?,?)`);
  if (!opts.end) {
    for (const [id, suffix] of [["one", ""], ["two", "-2"]]) {
      const raw = { kind: "培训", segment: 1, date: "2026-11-16", start, beforeResume: true,
        conclusion: { result: id === "one" ? "没掌握" : "掌握", attempt: 1 } };
      insert.run(id, raw.kind, raw.date, "评估/" + raw.date + "-培训" + suffix + ".json", JSON.stringify(raw), late.toISOString());
      writeAuditLog(db, { profileId: "p", actorUserId: "u", action: "assessment.submit", ruleOrReason: "assess:培训", now: late });
    }
  }
  insert.run("gap", "触发", today, "评估/触发.json", JSON.stringify({ kind: "触发", date: today, reasons: ["中断"] }), now.toISOString());
  return f;
}

const saved = (db: DatabaseSync) => db.prepare("SELECT * FROM resume_evidence ORDER BY profile_version").all();
const originals = (db: DatabaseSync) => db.prepare("SELECT id,assessment_json,created_at FROM assessments ORDER BY id").all();

function append(db: DatabaseSync, opts: { next?: typeof next; fail?: boolean; operation?: string } = {}) {
  return withTransaction(db, () => {
    const state = loadProfileState(db, "p", { now });
    const entry = opts.next ?? next;
    const profile = structuredClone(state.bundle.profile);
    profile.segments.push(entry);
    const version = state.meta.version + 1;
    recordResumeEvidence(db, state, { profile, now, version, actorId: "u", operationId: opts.operation ?? "op",
      templateHash: "template", requestHash: "binding", receipt: { ...receipt, week: entry.week, start: entry.start } });
    if (opts.fail) throw new Error("后续开周失败");
    db.prepare("UPDATE profiles SET profile_json=?,version=? WHERE id='p'").run(JSON.stringify(profile), version);
    return loadProfileState(db, "p");
  });
}

it.each(["18-39岁-居家版", "18-39岁-纯徒手版", "40-64岁-居家版", "40-64岁-纯徒手版"])(
  "%s 的原周按注入的当地日分开第八天起的间隔，历史日期不补证", product => {
    const { db } = fixture({ product });
    const starts = (now?: Date) => loadProfileState(db, "p", { now }).bundle.resumeWeekStarts;
    expect(starts()).toEqual([]);
    expect(starts(new Date("2026-11-15T15:59:59Z"))).toEqual([]);
    expect(starts(new Date("2026-11-15T16:00:00Z"))).toEqual([start]);
    const state = loadProfileState(db, "p", { now });
    expect(state.bundle.assessments.some(a => a.beforeResume)).toBe(false);
    const preview = previewResumeEvidence(db, state, now);
    expect(preview.assessments.filter(a => a.beforeResume)).toHaveLength(2);
    expect(saved(db)).toHaveLength(0);
    db.prepare("UPDATE profiles SET profile_json=json_insert(profile_json,'$.segments[#]',json(?)) WHERE id='p'")
      .run(JSON.stringify({ ...next, product }));
    const after = loadProfileState(db, "p", { now });
    expect(after.bundle.resumeWeekStarts).toEqual([]);
    expect(previewResumeEvidence(db, after, now).assessments.some(a => a.beforeResume)).toBe(false);
    expect(previewResumeEvidence(db, state, now).extraIssues?.[0].code).toBe("RESUME_EVIDENCE");
    const later = new Date("2026-12-21T03:00:00.000Z");
    const future = previewResumeEvidence(db, loadProfileState(db, "p", { now: later }), later);
    expect(future.resumeWeekStarts).toEqual([today]);
    expect(future.assessments.some(a => a.beforeResume)).toBe(false);
  },
);

it.each(["18-39岁-健身房版", "18-39岁-居家版-稳定期", "13-17岁-纯徒手版", "65岁及以上-椅子版"])(
  "%s 不开放直接接续", product => {
    const { db } = fixture({ product });
    const state = loadProfileState(db, "p", { now });
    expect(state.bundle.resumeWeekStarts).toEqual([]);
    expect(previewResumeEvidence(db, state, now).assessments.some(a => a.beforeResume)).toBe(false);
    expect(() => append(db)).toThrow(/核实原周/);
  },
);

it("先评后暂停，暂停时刻仍按原证据，未启动的接续不签发凭据", () => {
  const { db } = fixture();
  db.prepare("INSERT INTO plan_pauses(id,profile_id,local_day,started_at,week_start) VALUES('paused','p','2026-11-17','2026-11-17T01:00:00.000Z',?)").run(start);
  const { bundle } = append(db);
  expect(bundle.pausedWeekStarts).toEqual([start]);
  expect(bundle.pausedWithinWeek).toEqual([]);
  expect(bundle.assessments.some(a => a.pausedBeforeResume)).toBe(false);
  expect(bundle.assessments.filter(a => a.beforeResume)).toHaveLength(2);
});

it.each([
  "UPDATE audit_logs SET action='profile.import_v1' WHERE action='profile.create'",
  "DELETE FROM audit_logs WHERE rowid=(SELECT min(rowid) FROM audit_logs WHERE action='assessment.submit')",
  "UPDATE assessments SET assessment_json=json_set(assessment_json,'$.conclusion.attempt',2) WHERE id='two'",
  "UPDATE assessments SET created_at='2026-12-08T00:00:00.000Z' WHERE id='two'",
  "INSERT INTO audit_logs(id,profile_id,action,created_at) VALUES('undone','p','segment.undo_next','2026-11-21')",
])("迟评来源、同日数量、遍次或先后不明时拒绝 %s", sql => {
  const { db } = fixture();
  db.exec(sql);
  const preview = previewResumeEvidence(db, loadProfileState(db, "p"), now);
  expect(preview.extraIssues?.[0].code).toBe("RESUME_EVIDENCE");
  expect(preview.assessments.some(a => a.beforeResume)).toBe(false);
  expect(() => append(db)).toThrow(/核实原周/);
  expect(saved(db)).toHaveLength(0);
});

it("开周失败全部回滚，成功只给同档、本人、同授权回执。不可改写、删除或日期回填培训原件", () => {
  const { db } = fixture();
  const before = originals(db);
  expect(() => append(db, { fail: true })).toThrow(/开周失败/);
  expect(saved(db)).toEqual([]);
  expect(loadProfileState(db, "p").meta.resume_head).toBeNull();
  const { meta, bundle } = append(db);
  expect(bundle.assessments.filter(a => a.beforeResume)).toHaveLength(2);
  expect(bundle.resumeWeekStarts).toEqual([start]);
  expect(bundle.pausedWithinWeek).toEqual([]);
  expect(bundle.pausedWeekStarts).toEqual([]);
  expect(originals(db)).toEqual(before);
  expect(readResumeReceipt(db, meta, "u", "op")).toEqual({ version: 2, requestHash: "binding", receipt });
  expect(readResumeReceipt(db, meta, "other", "op")).toBeNull();
  expect(readResumeReceipt(db, meta, "u", "not-op")).toBeNull();
  expect(readResumeReceipt(db, loadProfileState(db, "q").meta, "u", "op")).toBeNull();
  for (const sql of [
    "UPDATE assessments SET assessment_json='{}' WHERE id='one'", "DELETE FROM assessments WHERE id='two'",
    "INSERT OR REPLACE INTO assessments SELECT * FROM assessments WHERE id='two'",
    "INSERT INTO assessments(id,profile_id,kind,assess_date,logical_path,assessment_json,created_at) SELECT 'new','p','培训','2026-11-08','新',assessment_json,'2026-12-09' FROM assessments WHERE id='two'",
    "UPDATE resume_evidence SET receipt_json='{}'", "DELETE FROM resume_evidence", "UPDATE resume_evidence SET undone_by=3",
    "INSERT OR REPLACE INTO resume_evidence SELECT * FROM resume_evidence",
  ]) expect(() => db.exec(sql)).toThrow();
  db.exec("UPDATE assessments SET archived_segment=1,logical_path='历史/第1段/'||logical_path WHERE kind='培训'");
  expect(validResumeHistory(db)).toBe(true);
  db.exec("UPDATE profiles SET grant_id='replacement' WHERE id='p'");
  expect(readResumeReceipt(db, meta, "u", "op")).toBeNull();
  expect(readResumeReceipt(db, loadProfileState(db, "p").meta, "u", "op")).toBeNull();
});

it("历史更正后仍能验证原复盘和同一后周改为重练的依据", () => {
  const { db } = fixture();
  append(db);
  db.prepare(`INSERT INTO review_versions SELECT id,2,review_json,review_md,'later',? FROM reviews`).run(JSON.stringify(next));
  db.exec(`UPDATE reviews SET review_json=json_set(review_json,'$.symptoms',1);
    UPDATE profiles SET version=3,profile_json=json_set(profile_json,'$.segments[1].week',1) WHERE id='p'`);
  expect(validResumeHistory(db)).toBe(true);
  expect(loadProfileState(db, "p").bundle.assessments.filter(a => a.beforeResume)).toHaveLength(2);
  db.exec("DELETE FROM review_versions");
  expect(validResumeHistory(db)).toBe(false);
});

it("同起日的另一成品、另一段或追加前的模拟末项，均不能领用历史证明", () => {
  const { db } = fixture();
  const { profile } = append(db).bundle;
  for (const patch of [{ product: "18-39岁-纯徒手版" }, { n: 2 }, { week: 2 }]) {
    const candidate = { ...profile, segments: [{ ...first, ...patch }, next] };
    const { bundle } = loadProfileState(db, "p", { now, profile: candidate });
    expect(bundle.resumeWeekStarts).toEqual([]);
    expect(bundle.assessments.some(a => a.beforeResume)).toBe(false);
  }
  const originalOnly = { ...profile, segments: [first] };
  expect(loadProfileState(db, "p", { now, profile: originalOnly }).bundle.resumeWeekStarts).toEqual([]);
});

it("同档多次接续逐条核对，丢失早期凭据不能只认最近一次", () => {
  const { db } = fixture();
  append(db);
  const later = new Date("2026-12-21T03:00:00.000Z");
  const entry = { ...next, start: "2026-12-21" };
  withTransaction(db, () => {
    db.prepare(`INSERT INTO reviews(id,profile_id,segment,week,start_date,review_json,review_md,created_at,updated_at)
      VALUES('second','p',1,2,?,'{"trainings":1,"symptoms":false}',?,'later','later')`).run(today, DECLARATION);
    const state = loadProfileState(db, "p", { now: later });
    const profile = { ...state.bundle.profile, segments: [...state.bundle.profile.segments, entry] };
    recordResumeEvidence(db, state, { profile, now: later, version: 3, actorId: "u", operationId: "again",
      templateHash: "template", requestHash: "binding", receipt: { start: entry.start, week: 2, gapRecorded: false } });
    db.prepare("UPDATE profiles SET profile_json=?,version=3 WHERE id='p'").run(JSON.stringify(profile));
  });
  expect(loadProfileState(db, "p").bundle.resumeWeekStarts).toEqual([start, today]);
  const restore = db.prepare("SELECT sql FROM sqlite_master WHERE name='delete_resume_with_profile'").get()!.sql;
  db.exec("DROP TRIGGER delete_resume_with_profile; DELETE FROM resume_evidence WHERE operation_id='op'");
  db.exec(String(restore));
  expect(validResumeHistory(db)).toBe(false);
  expect(loadProfileState(db, "p").bundle.resumeWeekStarts).toEqual([]);
});

it("末周跨段的间隔固定到新起日，撤回保留旧凭据，重新开段另发新凭据", () => {
  const { db } = fixture({ end: true });
  const entry = { ...next, start: "2026-12-08", n: 2, week: 1 };
  const { bundle } = append(db, { next: entry });
  expect(bundle.resumeWeekStarts).toEqual([start]);
  const projected = { ...bundle.profile, segments: bundle.profile.segments.slice(0, -1) };
  expect(loadProfileState(db, "p", { now, profile: projected }).bundle.resumeWeekStarts).toEqual([start]);
  db.exec("UPDATE profiles SET profile_json=json_remove(profile_json,'$.segments[#-1]'),version=version+1 WHERE id='p'");
  const undo = loadProfileState(db, "p");
  expect(undo.bundle.resumeWeekStarts).toEqual([]);
  expect(readResumeReceipt(db, undo.meta, "u", "op")).toBeNull();
  expect(saved(db)[0].undone_by).toBe(3);
  expect(append(db, { next: entry, operation: "op2" }).bundle.resumeWeekStarts).toEqual([start]);
  expect(saved(db)).toHaveLength(2);
  expect(validResumeHistory(db)).toBe(true);
});

it("019 旧库与旧备份升级不补发，已连接旧服务不能再写入", async () => {
  const { db, dbPath } = fixture({ old: true });
  const rows = originals(db);
  const old = readFileSync(dbPath);
  const current = openDatabase(dbPath);
  try {
    runMigrations(current);
    expect(saved(current)).toEqual([]);
    expect(originals(current)).toEqual(rows);
    expect(loadProfileState(current, "p").bundle.resumeWeekStarts).toEqual([]);
    expect(() => db.exec("UPDATE profiles SET profile_json=profile_json")).toThrow(/yangxia_assessment_revisions_020/);
  } finally { current.close(); db.close(); }
  const restored = await restoreBytes(old);
  atomicStageRestoreSqliteFile(dbPath, restored.sqliteBytes).commit();
  const recovered = openDatabase(dbPath);
  try {
    expect(originals(recovered)).toEqual(rows);
    expect(saved(recovered)).toEqual([]);
    expect(loadProfileState(recovered, "p").bundle.assessments.some(a => a.beforeResume)).toBe(false);
  } finally { recovered.close(); }
});

it("加密备份恢复与回滚保留凭据，撤回同意停用回执，整档删除及恢复重放只清本档", async () => {
  const f = fixture();
  const { meta } = append(f.db);
  const before = saved(f.db);
  revokeInTx(f.db, "p", now.toISOString());
  expect(readResumeReceipt(f.db, meta, "u", "op")).toBeNull();
  expect(saved(f.db)).toEqual(before);
  resumeInTx(f.db, "p", now.toISOString());
  const { sqliteBytes } = await decryptAndVerifyBackup((await pack(f.db)).buffer, phrase);
  f.db.close();
  atomicStageRestoreSqliteFile(f.dbPath, sqliteBytes).rollback();
  f.db = openServerDatabase(f);
  expect(saved(f.db)).toEqual(before);
  f.db.close();
  atomicStageRestoreSqliteFile(f.dbPath, sqliteBytes).commit();
  f.db = openServerDatabase(f);
  expect(saved(f.db)).toEqual(before);
  expect(loadProfileState(f.db, "p").bundle.assessments.filter(a => a.beforeResume)).toHaveLength(2);
  withdrawProfile(f.db, withdrawalsPath(f.dataDir), {
    profileId: "p", actorUserId: "u", actorSessionId: "s", now, checkAndAbort() {},
  });
  expect(saved(f.db)).toEqual([]);
  f.db.close();
  atomicStageRestoreSqliteFile(f.dbPath, sqliteBytes).commit();
  f.db = openServerDatabase(f);
  expect(saved(f.db)).toEqual([]);
  expect(f.db.prepare("SELECT id FROM profiles").all()).toEqual([{ id: "q" }]);
  expect(f.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
});

it("网页联办的真实签发记录经加密恢复后，原日期、同日两份迟评、复盘与中断原件仍可一起重放", async () => {
  const srv = await createTestServer();
  try {
    const headers = new Headers({ "Content-Type": "application/json", "X-YangXia-Calendar": "1" });
    const account = { username: "admin", password: "AdminPassword123" };
    const auth = async (path: string, body: object) => extractSessionCookie(await srv.req(path, {
      method: "POST", origin: "http://localhost", headers, body: JSON.stringify(body),
    }));
    let cookie = await auth("/api/setup/init", { ...account, setupCode: TEST_SETUP_CODE });
    const post = async (path: string, body: object, status = 200) => {
      const result = await srv.req(path, { prepareAdultFixture: true, method: "POST", headers, cookie, csrf: true,
        origin: "http://localhost", body: JSON.stringify(body) });
      const response = await result.json();
      expect(result.status, JSON.stringify(response).slice(0, 350)).toBe(status);
      return response;
    };
    const templates = srv.ctx.templates.current();
    const { id } = await post("/api/profiles", {
      profile: makeA18HomeProfile(templates.manifest),
      initialAssessment: { schema: ASSESS_FORMAT, date: start, kind: "入门", base: 0,
        tests: [{ id: "pushup-test", level: 2, value: 8 }], conclusion: {} },
    }, 201);
    srv.setNow(late);
    cookie = await auth("/api/auth/login", account);
    for (let i = 0; i < 2; i++) await passTrainingWeek(srv, cookie, id, start, 1, { date: "2026-11-16" });
    srv.setNow(now);
    cookie = await auth("/api/auth/login", account);
    const db = srv.ctx.getDb();
    const { meta } = loadProfileState(db, id, { now });
    headers.set("X-YangXia-Grant", meta.grant_id!);
    const path = "/api/profiles/" + id + "/return-training";
    const request = { operationId: "3db1c839-d2be-4606-9512-92c2c3e6c4cf", date: today, expectedVersion: meta.version,
      startDate: start, week: 1, next: "advance", templateHash: templates.templateHash, intervalChecked: true, gapClear: true,
      reviewJson: { trainings: 4, symptoms: false, habits: { 散步: 5, 冥想: 5 }, moves: [] }, reviewMd: DECLARATION };
    const { confirmation } = await post(path, { ...request, preview: true });
    expect(saved(db)).toEqual([]);
    await post(path, { ...request, confirmation, preview: false });
    const { sqliteBytes } = await decryptAndVerifyBackup((await pack(db)).buffer, phrase);
    const recovered = join(srv.tempDir, "recovered.sqlite");
    atomicStageRestoreSqliteFile(recovered, sqliteBytes).commit();
    const copy = openDatabase(recovered);
    try {
      const state = loadProfileState(copy, id);
      expect(originals(copy)).toEqual(originals(db));
      expect(state.bundle.assessments.filter(a => a.beforeResume)).toHaveLength(2);
      expect(readResumeReceipt(copy, state.meta, meta.owner_user_id, request.operationId)?.receipt)
        .toMatchObject({ confirmation, gapRecorded: true, start: today, week: 2 });
      expect(auditProfileBundle(state.bundle, templates, { now }).filter(i => i.level === "error")).toEqual([]);
    } finally { copy.close(); }
  } finally { srv.cleanup(); }
});

it.each([
  ["keep_resume", ""],
  ["delete_resume_with_profile", "DELETE FROM resume_evidence"],
  ["delete_resumed_assessment_with_profile", "DELETE FROM assessments WHERE id='one'"],
  ["keep_resumed_assessment", "UPDATE assessments SET profile_id='q' WHERE id='one'"],
  ["keep_resumed_assessment", "UPDATE assessments SET assessment_json=json_set(assessment_json,'$.conclusion.result','改写') WHERE id='one'"],
  ["freeze_resumed_assessment", "UPDATE assessments SET logical_path='评估/2026-11-16-培训-8.json' WHERE id='one'"],
  ["keep_resume", "UPDATE resume_evidence SET profile_version=4"],
  ["keep_resume", "UPDATE resume_evidence SET receipt_json='{}'"],
  ["keep_resume", "DELETE FROM assessments WHERE id='gap'"],
  ["keep_resume", "UPDATE assessments SET assessment_json=json_set(assessment_json,'$.reasons[1]','身体变化') WHERE id='gap'"],
])("备份和恢复都拒绝保护缺失、串档、原件缺失、改写或顺序错误 %s %s", async (name, sql) => {
  const { db, dbPath } = fixture();
  append(db);
  const trigger = db.prepare("SELECT sql FROM sqlite_master WHERE name=?").get(name)!.sql;
  db.exec("DROP TRIGGER " + name);
  if (sql) {
    db.exec(sql);
    db.exec(String(trigger));
    const loaded = loadProfileState(db, "p");
    expect(loaded.meta.has_conflict).toBe(1);
    expect(loaded.bundle.extraIssues?.[0].code).toBe("RESUME_EVIDENCE");
    expect(loaded.bundle.assessments.some(a => a.beforeResume)).toBe(false);
    expect(() => readResumeReceipt(db, loaded.meta, "u", "op")).toThrow(/核实原周/);
  }
  await expect(pack(db)).rejects.toMatchObject({ code: "BACKUP_CORRUPTED" });
  db.close();
  await expect(restoreBytes(readFileSync(dbPath))).rejects.toMatchObject({ code: "BACKUP_CORRUPTED" });
});
