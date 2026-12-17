import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, unlinkSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fixtureTemplateDir } from "./fixture-templates.ts";
import { exportProfileCourse, type Course, fallRiskConclusion, fallRiskRules, MENU_PRODUCT, safetySection, ASSESS_FORMAT, courseIdFor, DECLARATION, REVIEW_FORMAT, SESSION_FORMAT } from "@yangxia/course-core";
import { atomicStageRestoreSqliteFile, decryptAndVerifyBackup, exportEncryptedBackup, recoverInterruptedRestore, RESTORE_NOTICE_KEY, runAutoBackup } from "../src/backup/backup.ts";
import { DatabaseSync } from "node:sqlite";
import { MIGRATIONS } from "../src/db/schema.ts";
import { openDatabase, runMigrations } from "../src/db/database.ts";
import { openServerDatabase } from "../src/db/open.ts";
import { TemplatesManager } from "../src/templates/manager.ts";
import { createZipBuffer } from "../src/migrate/zip.ts";
import { confirmAll,
  createTestServer,
  extractSessionCookie,
  FAST_SCRYPT,
  makeA18HomeProfile,
  makeA65Profile,
  type TestServerHandle,
  TEST_SETUP_CODE,
} from "./helpers.ts";

let servers: TestServerHandle[] = [];
afterEach(() => {
  for (const s of servers) s.cleanup();
  servers = [];
});

async function initAdmin(s: TestServerHandle) {
  const res = await s.req("/api/setup/init", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "AdminPassword123", setupCode: TEST_SETUP_CODE }),
  });
  expect(res.status).toBe(201);
  return extractSessionCookie(res);
}

describe("离线恢复保留原库和交接凭据", () => {
  it("交接前的备份被拒后，原库仅在 WAL 中的已提交记录仍可打开", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "yangxia-wal-"));
    const dbPath = join(dataDir, "original.sqlite");
    const source = join(dataDir, "source.sqlite");
    const backup = join(dataDir, "before.yxbackup");
    const mark = "a".repeat(64);
    const passphrase = "OnlyForFixture123";
    try {
      const db = openDatabase(source);
      try {
        writeFileSync(backup, (await exportEncryptedBackup(db, passphrase, { scrypt: FAST_SCRYPT })).buffer);
        db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
        // 删档后仍保留摘要。复制尚未关闭的主文件和日志，模拟非正常停服。
        db.prepare("INSERT INTO ownership_receipts VALUES (?,NULL,NULL,NULL)").run(mark);
        mkdirSync(join(dataDir, "ownership"));
        writeFileSync(join(dataDir, "ownership", mark), "");
        copyFileSync(source, dbPath);
        copyFileSync(source + "-wal", dbPath + "-wal");
      } finally { db.close(); }
      const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
      const result = spawnSync(process.execPath, [cli, "backup-restore", backup, passphrase], {
        env: { YANGXIA_DATA_DIR: dataDir, YANGXIA_DB_PATH: dbPath }, encoding: "utf8",
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("交接");
      const restored = openServerDatabase({ dataDir, dbPath });
      try {
        expect(restored.prepare("SELECT id FROM ownership_receipts").get()?.id).toBe(mark);
      } finally { restored.close(); }
    } finally { rmSync(dataDir, { recursive: true, force: true }); }
  });

  it("有活动连接或主文件缺失且日志归属不明时停止恢复，不清除原日志", () => {
    const dir = mkdtempSync(join(tmpdir(), "yangxia-busy-"));
    const path = join(dir, "live.sqlite");
    try {
      const db = openDatabase(path);
      try {
        db.exec("BEGIN IMMEDIATE");
        expect(() => atomicStageRestoreSqliteFile(path, Buffer.from("candidate"))).toThrow(/停服/);
        expect(existsSync(path + "-wal")).toBe(true);
        db.exec("ROLLBACK");
      } finally { db.close(); }
      const missing = join(dir, "missing.sqlite");
      writeFileSync(missing + ".pre-restore-old.bak", "old");
      writeFileSync(missing + "-wal", "unmatched");
      expect(() => recoverInterruptedRestore(missing)).toThrow(/日志/);
      expect(readFileSync(missing + "-wal", "utf8")).toBe("unmatched");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("只忽略 Finder 写入的普通 .DS_Store 文件，未知凭据仍阻止打开", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "yangxia-marks-"));
    const dir = join(dataDir, "ownership");
    const open = () => openServerDatabase({ dataDir, dbPath: join(dataDir, "test.sqlite") }).close();
    try {
      mkdirSync(dir);
      writeFileSync(join(dir, ".DS_Store"), "metadata");
      open();
      writeFileSync(join(dir, ".unknown"), "");
      expect(open).toThrow(/交接/);
    } finally { rmSync(dataDir, { recursive: true, force: true }); }
  });
});

describe("SVG 沙箱安全头、v1.0.0 全目录迁移（含 历史/第N段/）与换机可用加密备份", () => {
  it("即使有真实模板也单独核对离线训练和菜单的告知、稳定期正文及重新加载", async () => {
    const srv = await createTestServer();
    servers.push(srv);
    await initAdmin(srv);
    const manager = await TemplatesManager.create(fixtureTemplateDir(join(srv.tempDir, "离线")));
    const { id } = srv.ctx.getDb().prepare("SELECT id FROM users LIMIT 1").get() as { id: string };
    await manager.reload(srv.ctx.getDb, { userId: id, sessionId: "fixture" });
    const snap = manager.current();
    const stable = "18-39岁-居家版（稳定期）";
    expect(snap.plans?.products[stable]).toBeTruthy();
    for (const name of [stable, "6-12岁-户外与游戏版（家长版）", MENU_PRODUCT]) {
      expect(snap.listDocs()).toContain(name);
      const md = snap.readDoc(name + ".md");
      expect(snap.readProduct(name)).toEqual(md);
      expect(safetySection(md!)).toEqual(safetySection(srv.ctx.templates.current().readProduct(name)!));
      expect(safetySection(md!)).not.toBeNull();
    }
  });

  it("重载候选缺正文时保留原快照，旧告知和训练单不会混读", async () => {
    const srv = await createTestServer();
    servers.push(srv);
    const root = join(srv.tempDir, "候选");
    const dir = join(root, "dist");
    mkdirSync(join(dir, "data"), { recursive: true });
    const src = srv.ctx.templates.current();
    const product = src.manifest.products[0];
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({ ...src.manifest, products: [product] }));
    writeFileSync(join(dir, "data", "plans.json"), JSON.stringify(src.plans));
    writeFileSync(join(dir, "data", "rules.json"), JSON.stringify(src.rules));
    const file = join(dir, product.name + ".md");
    writeFileSync(file, "当前正文");
    const manager = await TemplatesManager.create(root);
    unlinkSync(file);
    await expect(manager.reload(srv.ctx.getDb, { userId: "test", sessionId: "test" })).rejects.toThrow(/缺少成品正文/);
    expect(manager.current().readProduct(product.name)).toBe("当前正文");
    expect(manager.current().readDoc(product.name + ".md")).toBe("当前正文");
  });

  it("模板 SVG 返回 CSP sandbox + nosniff，拦截路径穿越", async () => {
    const srv = await createTestServer();
    servers.push(srv);
    const cookie = await initAdmin(srv);

    const imgDir = join(srv.ctx.templates.current().dir, "dist", "img");
    if (existsSync(imgDir)) {
      const svg = readdirSync(imgDir).find((f) => f.endsWith(".svg"));
      if (svg) {
        const res = await srv.req(`/api/templates/img/${encodeURIComponent(svg)}`, { cookie });
        expect(res.status).toBe(200);
        expect(res.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
        expect(res.headers.get("x-content-type-options")).toBe("nosniff");
        expect(res.headers.get("content-type")).toContain("image/svg+xml");
      }
    }

    // 路径穿越尝试必返 404
    const trav = await srv.req("/api/templates/img/..%2Fmanifest.json", { cookie });
    expect(trav.status).toBe(404);
  });

  it("长者仅兼容旧公式吻合的作息，迁入保留原值，核对保存前不能发课", async () => {
    const date = "2026-11-02";
    const srv = await createTestServer({ now: new Date(date + "T04:00:00Z") });
    servers.push(srv);
    const cookie = await initAdmin(srv);
    const t = srv.ctx.templates.current();
    const risk = { askedOn: date, general: { fell: false, unsteady: false, fear: false },
      needsSupport: false, hardToStand: false, dizzy: false,
      walk4m: { seconds: 3.5, cane: false, siteOk: true, testedOn: date },
      tug: { seconds: 9, cane: false, siteOk: true, chairOk: true, testedOn: date } };
    const assessment = { schema: ASSESS_FORMAT, kind: "入门", date, companion: true, doctorCleared: true, doctorDate: date,
      fallRisk: risk, tests: [{ id: "chair-stand-30s", value: 10, hands: "扶椅子", done: true }],
      conclusion: { fallRisk: fallRiskConclusion(risk, fallRiskRules(t.rules)!, {}) } };
    const req = (path: string, body: unknown, method = "POST") => srv.req(path, {
      method, cookie, csrf: true, origin: "http://localhost", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    const migrate = (bedtime: string) => req("/api/profiles/import-v1", { zipBase64: createZipBuffer([
      { path: "档案.json", data: JSON.stringify(makeA65Profile(t.manifest, "长者旧档", { wake: "07:00", bedtime })) },
      { path: "评估/2026-11-02-入门.json", data: JSON.stringify(assessment) },
    ]).toString("base64") });
    expect((await migrate("23:41")).status).toBe(422);
    const r = await migrate("23:40");
    const body = await r.json();
    expect(r.status, JSON.stringify(body)).toBe(201);
    expect(body.report.warnings).toContainEqual(expect.objectContaining({ code: "BEDTIME_MISMATCH" }));
    const id = body.report.profileId;
    const profile = JSON.parse(String(srv.ctx.getDb().prepare("SELECT profile_json FROM profiles WHERE id=?").get(id)!.profile_json));
    expect(profile).toMatchObject({ wake: "07:00", bedtime: "23:40" });
    const path = "/api/profiles/" + id;
    const publish = () => req(path + "/courses/publish", { week: 1, day: "A", confirmedNoFall: true });
    expect((await publish()).status).toBe(422);
    expect((await req(path, { patch: { bedtime: "22:40" } }, "PATCH")).status).toBe(200);
    expect((await publish()).ok).toBe(true);
  });

  it("迁入实际拆课按课号核对每一部分，不能借同版号绕过当前处方核对", async () => {
    const now = new Date("2026-11-02T04:00:00Z");
    const srv = await createTestServer({ now });
    servers.push(srv);
    const cookie = await initAdmin(srv);
    const t = srv.ctx.templates.current();
    const product = "18-39岁-健身房版", start = "2026-11-02";
    const profile = makeA18HomeProfile(t.manifest, "迁移拆课", {
      product, venue: "gym", trainingSince: start, segments: [{ n: 1, type: "标准", week: 1, start, product, training: true }],
    });
    const entry = { name: "评估/" + start + "-入门.json",
      raw: { schema: ASSESS_FORMAT, kind: "入门", date: start, base: 0, tests: [], conclusion: {} } };
    const result = exportProfileCourse({ profile, assessments: [entry], sessions: [], reviewData: {}, docs: [], courses: [] },
      t, { week: 1, day: "A", offline: true, now });
    expect(result.envelopes, JSON.stringify(result.issues)).toHaveLength(2);
    const parts = result.envelopes!.map(({ course }, i) => ({
      ...course, source: { ...course.source, offlineId: String(i + 1).repeat(32) },
    }));
    const migrate = (courses: Course[]) => {
      const zip = createZipBuffer([
        { path: "档案.json", data: JSON.stringify(profile) },
        { path: entry.name, data: JSON.stringify(entry.raw) },
        ...courses.map((c, i) => ({ path: "课程/第" + (i + 1) + "部分.json", data: JSON.stringify(c) })),
      ]);
      return srv.req("/api/profiles/import-v1", { method: "POST", cookie, csrf: true, origin: "http://localhost",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify({ zipBase64: zip.toString("base64") }) });
    };
    const c = parts[0];
    for (const bad of [
      { ...c, id: "c_unknown" },
      { ...c, id: courseIdFor(product, 1, "标准", 1, "A", false) },
      ...[undefined, { n: 2, of: 2 }, { n: 1, of: 3 }, { n: 1, of: 2, extra: true }]
        .map(part => ({ ...c, coaching: { ...c.coaching, part } })),
    ]) {
      const r = await migrate([bad, parts[1]]);
      expect(r.status).toBe(422);
      expect(JSON.stringify(await r.json())).toContain("课程编号和拆分标记不符");
    }
    const changed = structuredClone(c);
    changed.source.templates = "v1.0.0";
    changed.blocks[0].items[0].sets = 9;
    expect((await migrate([changed, parts[1]])).status).toBe(422);
    const r = await migrate(parts);
    const body = await r.json();
    expect(r.status, JSON.stringify(body)).toBe(201);
    const rows = srv.ctx.getDb().prepare("SELECT course_id,part,parts,status FROM courses WHERE profile_id=? ORDER BY part")
      .all(body.report.profileId);
    expect(rows).toEqual(parts.map((x, i) => ({ course_id: x.id, part: i + 1, parts: 2, status: "superseded" })));
  });

  it("真实 v1 题和课程只作历史，原回答不变，补筛前仍锁课，其余错误不能借迁移通过", async () => {
    // 来自主仓 v1.0.0 的 ok-a18-home 档案，课程由同版 exportCourse 读取模板 v1.0.0 发布物导出。
    const { profile, course } = JSON.parse(readFileSync(new URL("../../../contracts/fixtures/legacy/v1-home.json", import.meta.url), "utf8"));
    const srv = await createTestServer({ now: new Date("2026-11-09T04:00:00Z") });
    servers.push(srv);
    const cookie = await initAdmin(srv);
    const req = (path: string, body: unknown, method = "POST") => srv.req(path, {
      method, cookie, csrf: true, origin: "http://localhost", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    for (const [path, data] of [["复盘/未配对.md", "旧正文"], ["复盘/未配对.json", JSON.stringify({ schema: REVIEW_FORMAT })]]) {
      const zip = createZipBuffer([{ path: "档案.json", data: JSON.stringify(profile) }, { path, data }]);
      const r = await req("/api/profiles/import-v1", { zipBase64: zip.toString("base64") });
      expect(r.status).toBe(422);
      expect(JSON.stringify(await r.json())).toContain(path);
    }
    const migrate = (p: unknown, c: unknown) => req("/api/profiles/import-v1", { zipBase64: createZipBuffer([
      { path: "档案.json", data: JSON.stringify(p) },
      { path: "课程/第1段-第1周-A日.json", data: JSON.stringify(c) },
      { path: "离线导出/本机凭据.json", data: "{}" },
      { path: "评估/2026-11-09-入门.json", data: JSON.stringify({ schema: ASSESS_FORMAT, date: "2026-11-09", kind: "入门", base: 0,
        tests: [{ id: "pushup-test", level: 2, value: 8 }], conclusion: {} }) },
    ]).toString("base64") });
    const answers = profile.screening.answers;
    for (const p of [
      { ...profile, screening: { ...profile.screening, answers: answers.slice(1) } },
      { ...profile, screening: { ...profile.screening, answers: [...answers, answers[0]] } },
      { ...profile, screening: { ...profile.screening, answers: answers.map((a: any) => a.item.includes("怀孕") ? { ...a, answer: "是" } : a) } },
    ]) expect((await migrate(p, course)).status).toBe(422);
    expect((await migrate(profile, { ...course, blocks: [] })).status).toBe(422);
    expect((await migrate(profile, { ...course, id: "c_wrong123" })).status).toBe(422);
    const res = await migrate(profile, course);
    const body = await res.json();
    expect(res.status, JSON.stringify(body)).toBe(201);
    const id = body.report.profileId;
    expect(body.report.warnings).toContainEqual(expect.objectContaining({ code: "screening_missing", message: expect.stringContaining("重新逐题核对") }));
    expect(body.report.skipped[0].reason).toContain("离线导出凭据");
    const db = srv.ctx.getDb();
    expect(JSON.parse(String(db.prepare("SELECT profile_json FROM profiles WHERE id=?").get(id)!.profile_json)).screening).toEqual(profile.screening);
    const row = db.prepare("SELECT status,course_json FROM courses WHERE profile_id=?").get(id)!;
    expect(row.status).toBe("superseded");
    expect(JSON.parse(String(row.course_json))).toEqual(course);
    const path = "/api/profiles/" + id;
    const publish = () => req(path + "/courses/publish", { week: 1, day: "A" });
    const blocked = await publish();
    expect(blocked.status).toBe(422);
    expect(JSON.stringify(await blocked.json())).toContain("筛查");
    const current = makeA18HomeProfile(srv.ctx.templates.current().manifest);
    const fixed = await req(path, { patch: { screening: { ...current.screening, date: "2026-11-09" } } }, "PATCH");
    expect(fixed.status, JSON.stringify(await fixed.clone().json())).toBe(200);
    const fresh = await publish();
    expect(fresh.ok, JSON.stringify(await fresh.json())).toBe(true);
  });

  it("v1.0.0 ZIP 迁移（含 历史/第1段/ 与旧计划单 readonly_legacy）、Zip Slip/符号链接拦截与白名单目录导入", async () => {
    const srv = await createTestServer({ now: new Date("2026-12-01T03:00:00.000Z") });
    servers.push(srv);
    const cookie = await initAdmin(srv);
    const manifest = srv.ctx.templates.current().manifest;

    // 构造多段 v1.0.0 档案（第 1 段已完成并归档进 历史/第1段/，当前在第 2 段第 1 周）
    const profile = makeA18HomeProfile(manifest, "老用户甲", {
      startDate: "2026-11-02",
      household: ["a18"],
      segments: [
        { n: 1, type: "标准", week: 1, start: "2026-11-02", product: "18-39岁-居家版" },
        { n: 1, type: "标准", week: 2, start: "2026-11-09", product: "18-39岁-居家版" },
        { n: 1, type: "标准", week: 3, start: "2026-11-16", product: "18-39岁-居家版" },
        { n: 1, type: "标准", week: 4, start: "2026-11-23", product: "18-39岁-居家版" },
        { n: 2, type: "减量", week: 1, start: "2026-11-30", product: "18-39岁-居家版" },
      ],
    });

    const cid1 = courseIdFor("18-39岁-居家版", 1, "标准", 1, "A", false);
    const s1 = {
      schema: SESSION_FORMAT,
      course: {
        id: cid1,
        name: "第 1 周 A 日",
        source: { plan: "yangxia.plans/1", product: "18-39岁-居家版", templates: "v1.0.0", segment: 1, type: "标准", week: 1, day: "A" },
      },
      startedAt: "2026-11-03T02:00:00.000Z",
      endedAt: "2026-11-03T02:20:00.000Z",
      items: [{ exercise: "squat", setsPlanned: 2, setsDone: 2 }],
      feeling: "正好",
      symptoms: { pain: false, dizzy: false, chest: false },
    };

    const mkRev = (start: string, week: number, trainings: number) => ({
      json: {
        schema: REVIEW_FORMAT,
        start,
        week,
        trainings,
        symptoms: false,
        habits: { 散步: 5, 冥想: 5 },
        moves: [],
      },
      md: `${DECLARATION}\n\n第 ${week} 周复盘：完成 ${trainings} 练，状态稳定。`,
    });
    const r1 = mkRev("2026-11-02", 1, 2);
    const r2 = mkRev("2026-11-09", 2, 2);
    const r3 = mkRev("2026-11-16", 3, 2);
    const r4 = mkRev("2026-11-23", 4, 2);

    const aEntry = {
      schema: ASSESS_FORMAT,
      date: "2026-11-02",
      kind: "入门",
      base: 0,
      tests: [{ id: "pushup-test", level: 2, value: 8 }],
      conclusion: {},
    };
    const aEnd1 = {
      schema: ASSESS_FORMAT,
      date: "2026-11-29",
      kind: "段末",
      segment: 1,
      tests: [
        { id: "pushup-test", level: 2, value: 10 },
        { id: "bike-test", value: 20 },
      ],
      conclusion: {
        result: "减量",
        next: "减量",
      },
    };

    const validZip = createZipBuffer([
      { path: "老用户甲/档案.json", data: JSON.stringify(profile, null, 2) },
      { path: "老用户甲/评估/2026-11-02-入门.json", data: JSON.stringify(aEntry) },
      { path: "老用户甲/历史/第1段/评估/2026-11-29-段末.json", data: JSON.stringify(aEnd1) },
      { path: "老用户甲/历史/第1段/打卡/养夏_练习记录_2026-11-03_1000.json", data: JSON.stringify(s1) },
      { path: "老用户甲/历史/第1段/复盘/2026-11-02-第1周.json", data: JSON.stringify(r1.json) },
      { path: "老用户甲/历史/第1段/复盘/2026-11-02-第1周.md", data: r1.md },
      { path: "老用户甲/历史/第1段/复盘/2026-11-09-第2周.json", data: JSON.stringify(r2.json) },
      { path: "老用户甲/历史/第1段/复盘/2026-11-09-第2周.md", data: r2.md },
      { path: "老用户甲/历史/第1段/复盘/2026-11-16-第3周.json", data: JSON.stringify(r3.json) },
      { path: "老用户甲/历史/第1段/复盘/2026-11-16-第3周.md", data: r3.md },
      { path: "老用户甲/历史/第1段/复盘/2026-11-23-第4周.json", data: JSON.stringify(r4.json) },
      { path: "老用户甲/历史/第1段/复盘/2026-11-23-第4周.md", data: r4.md },
      // 无生成标记的旧版计划单：迁入标 readonly_legacy=1，不因模板升级报 checkSheet 错
      { path: "老用户甲/计划/第2段-第1周.md", data: `${DECLARATION}\n\n旧版 v1 计划单归档内容` },
      { path: "老用户甲/菜单/第1周.md", data: `${DECLARATION}\n\n周一：杂粮饭 + 清蒸鱼 + 绿叶菜` },
      { path: "老用户甲/复盘/月度总结-十一月.md", data: "旧总结原文" },
      // 课程包 .html 和日历 .ics 应被跳过并在报告中列出
      { path: "老用户甲/课程/老用户甲_第1周_A日.html", data: "<html></html>" },
      { path: "老用户甲/训练安排.ics", data: "BEGIN:VCALENDAR\nEND:VCALENDAR\n" },
    ]);

    // 代管导入也不能把自己关联成本人（安全与适配 S1b）
    const meId = (srv.ctx.getDb().prepare("SELECT id FROM users LIMIT 1").get() as { id: string }).id;
    const selfLink = await srv.req("/api/profiles/import-v1", {
      method: "POST", cookie, csrf: true, origin: "http://localhost", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ zipBase64: validZip.toString("base64"), isManaged: true, memberUserId: meId }),
    });
    expect((await selfLink.json()).code).toBe("MEMBER_IS_MANAGER");

    const impRes = await srv.req("/api/profiles/import-v1", {
      method: "POST",
      cookie,
      csrf: true,
      origin: "http://localhost",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ zipBase64: validZip.toString("base64") }),
      rawConsent: true,
    });
    expect(impRes.status).toBe(201);
    // 导入不带确认：要补了才能发课
    const imported = ((await impRes.clone().json()) as { report: { profileId: string } }).report.profileId;
    expect((srv.ctx.getDb().prepare("SELECT COUNT(*) AS n FROM consents").get() as { n: number }).n).toBe(0);
    const pub = await srv.req(`/api/profiles/${imported}/courses/publish`, { method: "POST", cookie, csrf: true, origin: "http://localhost", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ week: 1, day: "A" }) });
    expect((await pub.json()).code).toBe("CONSENT_REQUIRED");
    confirmAll(srv, imported);
    const impBody = await impRes.json();
    expect(impBody.report.counts.sessions).toBe(1);
    expect(impBody.report.counts.reviews).toBe(4);
    expect(impBody.report.counts.assessments).toBe(2);
    expect(impBody.report.counts.documents).toBe(3);
    const db = srv.ctx.getDb();
    expect(db.prepare("SELECT COUNT(*) AS n FROM documents WHERE profile_id=? AND readonly_legacy=1").get(imported)?.n).toBe(3);
    expect(db.prepare("SELECT content_md FROM documents WHERE profile_id=? AND doc_type='monthly_summary'").get(imported)?.content_md).toBe("旧总结原文");
    expect(db.prepare("SELECT COUNT(*) AS n FROM reviews WHERE profile_id=? AND readonly_legacy=1").get(imported)?.n).toBe(4);
    expect(JSON.parse(String(db.prepare("SELECT profile_json FROM profiles WHERE id=?").get(imported)!.profile_json)).householdNeedsReview).toBe(true);
    expect(impBody.report.skipped.map((x: any) => x.path)).toEqual(
      expect.arrayContaining(["课程/老用户甲_第1周_A日.html", "训练安排.ics"]),
    );

    // 导入后跑完整 audit 必须 0 error
    const audit = await (await srv.req(`/api/profiles/${impBody.report.profileId}/audit`, { cookie })).json();
    expect(audit.issues.filter((i: any) => i.level === "error")).toEqual([]);

    // Zip Slip 与符号链接拦截
    const slipZip = createZipBuffer([{ path: "../escape.json", data: "{}" }]);
    expect(
      (
        await srv.req("/api/profiles/import-v1", {
          method: "POST",
          cookie,
          csrf: true,
          origin: "http://localhost",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ zipBase64: slipZip.toString("base64") }),
        })
      ).status,
    ).toBe(400);

    const symlinkZip = createZipBuffer([{ path: "档案.json", data: "/etc/passwd", unixMode: 0o120777 }]);
    const symRes = await srv.req("/api/profiles/import-v1", {
      method: "POST",
      cookie,
      csrf: true,
      origin: "http://localhost",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ zipBase64: symlinkZip.toString("base64") }),
    });
    expect(symRes.status).toBe(400);
    expect((await symRes.json()).code).toBe("ZIP_SYMLINK_FORBIDDEN");

    // YANGXIA_MIGRATE_DIR 白名单目录校验
    const migRoot = join(srv.tempDir, "allowed-migrate");
    const subDir = join(migRoot, "old-profile");
    mkdirSync(join(subDir, "评估"), { recursive: true });
    writeFileSync(join(subDir, "档案.json"), JSON.stringify(makeA18HomeProfile(manifest, "目录导入甲", { startDate: "2026-11-30", segments: [{ n: 1, type: "标准", week: 1, start: "2026-11-30", product: "18-39岁-居家版" }] })));
    writeFileSync(join(subDir, "评估", "2026-11-30-入门.json"), JSON.stringify({ ...aEntry, date: "2026-11-30" }));
    srv.ctx.config.migrateDir = migRoot;

    // 越出白名单目录 → 403
    const escRes = await srv.req("/api/profiles/import-v1", {
      method: "POST",
      cookie,
      csrf: true,
      origin: "http://localhost",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ directoryPath: ".." }),
    });
    expect(escRes.status).toBe(403);

    // 只有入门实测的孤立首段无法证明已按旧流程开始。补回旧练习后仍能迁入。
    const fromDir = () => srv.req("/api/profiles/import-v1", {
      method: "POST",
      cookie,
      csrf: true,
      origin: "http://localhost",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ directoryPath: "old-profile", isManaged: true }),
    });
    const bare = await fromDir();
    expect(bare.status).toBe(422);
    expect((await bare.json()).code).toBe("MIGRATE_ENTRY_HISTORY");
    mkdirSync(join(subDir, "打卡"));
    writeFileSync(join(subDir, "打卡", "练习记录.json"), JSON.stringify({...s1,
      startedAt:"2026-11-30T02:00:00.000Z",endedAt:"2026-11-30T02:20:00.000Z"}));
    const dirRes=await fromDir();
    expect(dirRes.status,await dirRes.clone().text()).toBe(201);
  });

  it("换机可用加密备份：剥离原机 master.key 加密 API Key，在全新 master.key 宿主机 100% 恢复并验证自动轮转", async () => {
    // 宿主机 A（文件库 + 独立 masterKey A）
    const hostA = await createTestServer({ fileBackedDb: true });
    servers.push(hostA);
    const cookieA = await initAdmin(hostA);
    const manifest = hostA.ctx.templates.current().manifest;

    // 存入外部模型 API Key（包含带下划线键名且未显式标 isSecret，亦自动识别加密）与普通配置
    const dummyApiKey = ["fake", "api", "key", "do", "not", "leak", "123456"].join("-");
    const setRes = await hostA.req("/api/admin/settings", {
      method: "PATCH",
      cookie: cookieA,
      csrf: true,
      origin: "http://localhost",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        items: [
          { key: "agent.provider", value: "deepseek", isSecret: false },
          { key: "agent.apiKey", value: dummyApiKey, isSecret: true },
          { key: "agent.extra_api_key", value: `${dummyApiKey}-2` },
        ],
      }),
    });
    expect(setRes.status).toBe(200);

    // GET /api/admin/settings 永不明文回显 secret
    const gotSet = await (await hostA.req("/api/admin/settings", { cookie: cookieA })).json();
    expect(JSON.stringify(gotSet)).not.toContain(dummyApiKey);
    expect(gotSet.settings.find((x: any) => x.key === "agent.apiKey")).toMatchObject({ isSecret: true, configured: true });
    expect(gotSet.settings.find((x: any) => x.key === "agent.extra_api_key")).toMatchObject({ isSecret: true, configured: true });

    // 创建档案并导出加密备份
    const profRes = await hostA.req("/api/profiles", {
      method: "POST",
      cookie: cookieA,
      csrf: true,
      origin: "http://localhost",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ profile: makeA18HomeProfile(manifest, "灾备档案甲") }),
    });
    expect(profRes.status).toBe(201);
    const profId = (await profRes.json()).id as string;

    const expRes = await hostA.req("/api/admin/backup/export", {
      method: "POST",
      cookie: cookieA,
      csrf: true,
      origin: "http://localhost",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ passphrase: "MyStrongBackupPassword!2026" }),
    });
    expect(expRes.status).toBe(200);
    expect(expRes.headers.get("x-yangxia-stripped-secrets")).toBe("2");
    const backupBytes = Buffer.from(await expRes.arrayBuffer());

    // 篡改备份头 AAD（修改 strippedSecretCount 字段）必被 AES-GCM 拒收
    const hLen = backupBytes.readUInt32BE(8);
    const tamperedHeader = JSON.parse(backupBytes.subarray(12, 12 + hLen).toString("utf8"));
    tamperedHeader.strippedSecretCount = 0;
    const tamperedHdrBuf = Buffer.from(JSON.stringify(tamperedHeader), "utf8");
    const tamperedLen = Buffer.alloc(4);
    tamperedLen.writeUInt32BE(tamperedHdrBuf.length, 0);
    const tamperedBackup = Buffer.concat([backupBytes.subarray(0, 8), tamperedLen, tamperedHdrBuf, backupBytes.subarray(12 + hLen)]);

    // 全新宿主机 B（全新数据库 + 全新 masterKey B）
    const hostB = await createTestServer({ fileBackedDb: true });
    servers.push(hostB);
    const cookieB = await initAdmin(hostB);

    const tamperRes = await hostB.req("/api/admin/backup/restore", {
      method: "POST",
      cookie: cookieB,
      csrf: true,
      origin: "http://localhost",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ passphrase: "MyStrongBackupPassword!2026", backupBase64: tamperedBackup.toString("base64") }),
    });
    expect(tamperRes.status).toBe(400);
    expect((await tamperRes.json()).code).toBe("BACKUP_DECRYPT_FAILED");

    // 错误口令必被 400 BACKUP_DECRYPT_FAILED 拒收
    const badPass = await hostB.req("/api/admin/backup/restore", {
      method: "POST",
      cookie: cookieB,
      csrf: true,
      origin: "http://localhost",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ passphrase: "WrongPassword123", backupBase64: backupBytes.toString("base64") }),
    });
    expect(badPass.status).toBe(400);
    expect((await badPass.json()).code).toBe("BACKUP_DECRYPT_FAILED");

    // 正确口令恢复到全新宿主机 B
    const okRestore = await hostB.req("/api/admin/backup/restore", {
      method: "POST",
      cookie: cookieB,
      csrf: true,
      origin: "http://localhost",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ passphrase: "MyStrongBackupPassword!2026", backupBase64: backupBytes.toString("base64") }),
    });
    expect(okRestore.status).toBe(200);
    const restBody = await okRestore.json();
    expect(restBody.strippedSecretCount).toBe(2);

    // 用原宿主机 A 的管理员账密登录宿主机 B，确认档案与普通设置完整恢复、原机加密 API Key 已剥离且带恢复提示
    const loginB = await hostB.req("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "AdminPassword123", kind: "mobile_account" }),
    });
    expect(loginB.status).toBe(200);
    const tokenB = (await loginB.json()).token as string;

    const profOnB = await (await hostB.req(`/api/profiles/${profId}`, { token: tokenB })).json();
    expect(profOnB.code).toBe("灾备档案甲");

    const setOnB = await (await hostB.req("/api/admin/settings", { token: tokenB })).json();
    expect(setOnB.settings.find((x: any) => x.key === "agent.provider")?.value).toBe("deepseek");
    expect(setOnB.settings.find((x: any) => x.key === "agent.apiKey")).toBeUndefined();
    expect(setOnB.settings.find((x: any) => x.key === RESTORE_NOTICE_KEY)?.value).toContain("重新填写");

    // 定期自动备份轮转（keepCount=2，连续跑 3 次仅留最新 2 份）
    for (let i = 0; i < 3; i++) {
      await runAutoBackup(hostB.ctx.getDb(), hostB.ctx.config.backupDir, "AutoBackupPass123", 2, {
        scrypt: FAST_SCRYPT,
        now: new Date(Date.parse("2026-11-10T00:00:00Z") + i * 3600_000),
      });
    }
    const kept = readdirSync(hostB.ctx.config.backupDir).filter((f) => f.endsWith(".yxbackup"));
    expect(kept).toHaveLength(2);
  });
});

it("从 008 原库升级保留人数和旧稿，重复启动不重新归档新稿", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, name TEXT, applied_at TEXT)");
    for (const m of MIGRATIONS.filter(x => x.version <= 8)) {
      db.exec(m.sql);
      db.prepare("INSERT INTO schema_migrations VALUES (?, ?, 'old')").run(m.version, m.name);
    }
    db.exec(`
      INSERT INTO users(id,username,password_hash,role,created_at) VALUES ('u','owner','unused','admin','old');
      INSERT INTO profiles(id,code,owner_user_id,profile_json,created_at,updated_at)
        VALUES ('p','甲','u','{"age":"a18","household":["a18","a13"]}','old','old');
      INSERT INTO documents(id,profile_id,doc_type,title,legacy_path,content_md,created_at,updated_at)
        VALUES ('d','p','menu','周一','菜单/周一.md','旧菜单','old','old');
      INSERT INTO reviews(id,profile_id,segment,week,start_date,review_json,review_md,created_at,updated_at)
        VALUES ('r','p',1,1,'2026-11-02','{}','旧复盘','old','old');
    `);
    runMigrations(db);
    expect(JSON.parse(String(db.prepare("SELECT profile_json FROM profiles").get()!.profile_json)))
      .toMatchObject({ household: ["a18","a13"], householdNeedsReview: true });
    expect(db.prepare("SELECT * FROM documents").get()).toMatchObject({ readonly_legacy: 1, content_md: "旧菜单" });
    expect(db.prepare("SELECT * FROM reviews").get()).toMatchObject({ readonly_legacy: 1, review_md: "旧复盘" });
    db.exec("UPDATE reviews SET readonly_legacy=0, review_md='新版'");
    runMigrations(db);
    expect(db.prepare("SELECT * FROM reviews").get()).toMatchObject({ readonly_legacy: 0, review_md: "新版" });
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally { db.close(); }
});

it("016 原库隔离升级，旧课不猜日期，重启和加密恢复保留暂停、活动及停练事实", async()=>{
  const dir=mkdtempSync(join(tmpdir(),"yangxia-calendar-upgrade-"));
  const old=join(dir,"before.sqlite"),candidate=join(dir,"candidate.sqlite"),restored=join(dir,"restore.sqlite");
  const phrase="OnlyForFixture123";
  try {
    const db=new DatabaseSync(old);
    try {
      db.exec("CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, name TEXT, applied_at TEXT)");
      for(const m of MIGRATIONS.filter(m=>m.version<=16)) {
        db.exec(m.sql);
        db.prepare("INSERT INTO schema_migrations VALUES(?,?,'old')").run(m.version,m.name);
      }
      db.exec(`
        INSERT INTO users(id,username,password_hash,role,created_at) VALUES('u','owner','unused','admin','old');
        INSERT INTO profiles(id,code,owner_user_id,profile_json,created_at,updated_at)
          VALUES('p','甲','u','{"age":"a18"}','old','old');
        INSERT INTO courses(id,profile_id,course_id,segment,week,day,status,course_json,snapshot_hash,created_at,updated_at)
          VALUES('c','p','lesson',1,1,'A','active','{}','old','old','old');
      `);
    } finally {db.close();}
    const original=readFileSync(old);
    copyFileSync(old,candidate);
    const upgrade=openDatabase(candidate);
    try {
      expect(upgrade.prepare("SELECT assignment_id,status FROM courses").get()).toMatchObject({assignment_id:"",status:"active"});
      upgrade.exec(`
        INSERT INTO plan_pauses(id,profile_id,local_day,started_at) VALUES('pause','p','2026-11-02','test');
        INSERT INTO calendar_entries(id,profile_id,local_day,slot,revision,intent,template_hash,product,status)
          VALUES('a','p','2026-11-02','lunch',1,'{"kind":"recovery","relaxId":"lunch"}','t','product','draft');
        INSERT INTO day_events(profile_id,id,local_day,event_json) VALUES('p','stop','2026-11-02','{"decision":"今天不练"}');
      `);
      runMigrations(upgrade);
      const {buffer}=await exportEncryptedBackup(upgrade,phrase,{scrypt:FAST_SCRYPT});
      const data=await decryptAndVerifyBackup(buffer,phrase);
      writeFileSync(restored,data.sqliteBytes);
    } finally {upgrade.close();}
    const restoredDb=openDatabase(restored);
    try {
      expect(restoredDb.prepare("SELECT id FROM plan_pauses WHERE resumed_at IS NULL").get()?.id).toBe("pause");
      expect(restoredDb.prepare("SELECT slot FROM calendar_entries").get()?.slot).toBe("lunch");
      expect(restoredDb.prepare("SELECT event_json FROM day_events").get()?.event_json).toContain("今天不练");
      expect(restoredDb.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      expect(readFileSync(old).equals(original)).toBe(true);
    } finally {restoredDb.close();}
  } finally {rmSync(dir,{recursive:true,force:true});}
});
