// 网页 e2e 共用：起一个真服务端（临时数据目录、文件初始化口令、模拟模型），返回地址和口令。
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { serve } from "@hono/node-server";
import { fixtureTemplateDir } from "../../server/test/fixture-templates.ts";
import { DECLARATION } from "@yangxia/course-core";
import { templatesDir } from "@yangxia/course-core/node";
import type { AgentEvent, AgentRuntime } from "../../server/src/agent/runtime/interface.ts";
import { createApp } from "../../server/src/app.ts";
import { fileSetupCode } from "../../server/src/auth/setup-code.ts";
import { createTrustedProxyMatcher, type ServerConfig } from "../../server/src/config.ts";
import { createServerContext } from "../../server/src/context.ts";
import { putEntry } from "../../server/src/db/calendar.ts";
import { openServerDatabase } from "../../server/src/db/open.ts";
import { TemplatesManager } from "../../server/src/templates/manager.ts";

const REPO_ROOT = resolve(new URL("../../../", import.meta.url).pathname);
const WEB_DIST = resolve(REPO_ROOT, "apps", "web", "dist");

export async function startLiveTestServer() {
  let clock = new Date("2026-11-02T03:00:00.000Z");
  const tempDir = mkdtempSync(join(tmpdir(), "yangxia-web-e2e-"));
  const dbPath = join(tempDir, "yangxia.sqlite");
  const db = openServerDatabase({ dbPath, dataDir: tempDir });
  const templates = await TemplatesManager.create((await templatesDir()) ?? fixtureTemplateDir(tempDir));

  const mockRuntime: AgentRuntime = {
    id: "mock-e2e",
    async *streamTurn(req): AsyncIterable<AgentEvent> {
      const upScreen = req.tools.find((t) => t.name === "update_screening_and_doctor");
      if (upScreen) {
        await upScreen.execute({ cardioClear: [{ date: "2026-11-02" }] });
      }
      yield { type: "text_delta", text: "未经专业审核，不是医学建议，不能替代医生的判断\n" };
      yield { type: "text_delta", text: "已为您生成有氧医生同意确认卡，请核对后点击确认。" };
      yield { type: "done", finishReason: "stop", text: "已为您生成有氧医生同意确认卡，请核对后点击确认。" };
    },
  };

  process.env.YANGXIA_WEB_DIST = WEB_DIST;
  const config: ServerConfig = {
    host: "127.0.0.1",
    port: 0,
    dataDir: tempDir,
    dbPath,
    masterKeyPath: join(tempDir, "master.key"),
    backupDir: join(tempDir, "backups"),
    trustedProxies: createTrustedProxyMatcher(),
    backupPassphrase: "e2e-auto-backup-pass",
    defaultTimezone: "Asia/Shanghai",
  };
  // 首次初始化口令照生产入口：写在数据目录的 setup-code.txt（权限 600）
  const setup = fileSetupCode(tempDir, false);
  const ctx = createServerContext({
    db,
    config,
    templates,
    setupCode: setup.store,
    masterKey: randomBytes(32),
    scrypt: { N: 1024, r: 8, p: 1, keylen: 64 },
    now: () => clock,
    agentRuntimeFactory: () => mockRuntime,
  });

  const app = createApp(ctx);
  const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
  await new Promise<void>((resolveReady) => {
    if (server.listening) resolveReady();
    else server.once("listening", () => resolveReady());
  });
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    setupCode: setup.code!,
    /** 拨服务端的时钟（周复盘要在这一周结束以后做）。 */
    setNow(d: Date) {
      clock = d;
    },
    // 旧版可能在尚未办理入门时写下空草稿、空白发布或暂停。只在本例的一次性数据库还原。
    priorEmptyCalendar(id: string, action: "save" | "publish" | "pause", date: string) {
      const db = ctx.getDb();
      const profile = JSON.parse(String(db.prepare("SELECT profile_json FROM profiles WHERE id=?").get(id)?.profile_json));
      const { product, start } = profile.segments.at(-1);
      if (action === "pause") {
        db.prepare("INSERT INTO plan_pauses(id,profile_id,local_day,started_at,week_start) VALUES(?,?,?,?,?)")
          .run("pre-entry", id, date, clock.toISOString(), start);
      } else {
        putEntry(db, id, { date, kind: "empty" }, product, templates.current().templateHash, action === "publish" ? start : undefined);
      }
      db.prepare("UPDATE profiles SET version=version+1 WHERE id=?").run(id);
    },
    // 旧模板发布后换版，旧日期仍然可以明确撤回，不允许借机发出新安排。
    staleActivity(id: string, date: string) {
      const db = ctx.getDb();
      const profile = JSON.parse(String(db.prepare("SELECT profile_json FROM profiles WHERE id=?").get(id)?.profile_json));
      putEntry(db, id, { date, kind: "recovery", relaxId: "lunch", start: "12:15", end: "12:45" },
        profile.segments.at(-1).product, "previous", date);
      db.prepare("UPDATE profiles SET version=version+1 WHERE id=?").run(id);
    },
    // 模拟已核对后只读的旧档。服务端迁移另有整库测试，这里只验证查看入口。
    retainHistory(id: string) {
      const db = ctx.getDb();
      db.prepare("UPDATE profiles SET identity_state='history' WHERE id=?").run(id);
      for (const kind of ["menu", "monthly_summary"]) {
        db.prepare(`INSERT INTO documents(id,profile_id,doc_type,title,legacy_path,content_md,created_at,updated_at)
          VALUES (?,?,?,?,?,?,?,?)`).run(kind, id, kind, "旧资料", kind, DECLARATION + "\n\n旧稿 " + kind, clock.toISOString(), clock.toISOString());
      }
    },
    // 只供测试构造升级前缺少新增筛查题的合成档案。
    beforeScreeningUpgrade(id: string) {
      const db = ctx.getDb();
      const row = db.prepare("SELECT profile_json FROM profiles WHERE id=?").get(id);
      const profile = JSON.parse(String(row?.profile_json));
      profile.screening.answers.pop();
      db.prepare("UPDATE profiles SET profile_json=?,version=version+1 WHERE id=?").run(JSON.stringify(profile), id);
    },
    // 用例独占的内存模板，模拟已有发布和草稿后切到缺练前题的旧版。
    earlierTeenReadiness() {
      const snapshot = templates.current();
      const spec = snapshot.rules!.readiness!.byProduct["13-17岁-纯徒手版"];
      spec.questions = spec.questions.filter(q => q.id !== "hit-head");
      snapshot.templateHash = "old-teen";
    },
    // 仅在合成服务的内存训练单模拟原条件下允许的初始次数。
    earlierStartingReps() {
      const products = templates.current().plans!.products;
      const name = "18-39岁-居家版";
      const plan = products[name] = structuredClone(products[name]);
      for (const r of plan.rows) {
        if (r.condition?.name !== "高血压" || r.condition.value || !r.reps) continue;
        if (r.moves[0] === "wall-sit") r.reps.min = 46;
        if (r.moves[0] === "plank") r.reps.min = 31;
      }
    },
    setupPath: setup.path,
    async close() {
      await new Promise<void>((res) => {
        server.close(() => res());
        // 用例已结束，浏览器仍可能持有预连接或在途请求。关闭本用例的监听连接再清理临时库。
        if ("closeAllConnections" in server) server.closeAllConnections();
      });
      ctx.close();
      rmSync(tempDir, { recursive: true, force: true });
    },
  };
}

