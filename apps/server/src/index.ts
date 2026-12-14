// 养夏自托管后端主入口（Node 24 + Hono + 内置 node:sqlite）。
import { serve } from "@hono/node-server";
import { createApp } from "./app.ts";
import { autoBackupTick } from "./backup/auto.ts";
import { removeRestoreLeftovers, removeStaleTempDirs } from "./backup/backup.ts";
import { loadConfig } from "./config.ts";
import { createServerContext } from "./context.ts";
import { fileSetupCode } from "./auth/setup-code.ts";
import { loadOrCreateMasterKey } from "./crypto/master-key.ts";
import { openServerDatabase } from "./db/open.ts";
import { purgeExpiredPreparations } from "./domain/prepare-store.ts";
import { TemplatesManager } from "./templates/manager.ts";

async function main() {
  const config = loadConfig();
  const db = openServerDatabase(config);
  removeRestoreLeftovers(config.dbPath, db);
  removeStaleTempDirs();
  const masterKey = loadOrCreateMasterKey(config.masterKeyPath);
  const templates = await TemplatesManager.create(config.templatesDir);
  const users = (db.prepare("SELECT COUNT(*) AS n FROM users").get() as { n: number }).n;
  const setup = fileSetupCode(config.dataDir, users > 0);
  const ctx = createServerContext({ db, config, templates, masterKey, setupCode: setup.store });
  const app = createApp(ctx);

  // 定期自动加密备份：每 15 分钟看一次到没到间隔，再按时间清过期的（网页上能开关；关掉了也清）
  const backupTimer = setInterval(async () => {
    try {
      purgeExpiredPreparations(ctx.getDb(), config.dataDir, ctx.now());
      const res = await autoBackupTick({ getDb: () => ctx.getDb(), backupDir: config.backupDir, passphrase: config.backupPassphrase });
      if (res.filePath) console.log(`[yangxia-server] 自动加密备份完成：${res.filePath}`);
    } catch (err) {
      console.error("[yangxia-server] 自动备份失败：", err);
    }
  }, 15 * 60_000);
  backupTimer.unref();

  const server = serve({
    fetch: app.fetch,
    hostname: config.host,
    port: config.port,
  });

  console.log(
    `养夏自托管服务已启动：http://${config.host}:${config.port}（模板 ${templates.current().version}，数据库 ${config.dbPath}）`,
  );
  if (setup.code) {
    console.log(`[yangxia-server] 还没有管理员：首次初始化口令 ${setup.code}（也写在 ${setup.path}，只有本机能读；初始化完成后自动删除）`);
  }

  const shutdown = () => {
    clearInterval(backupTimer);
    server.close(() => {
      ctx.close();
      process.exit(0);
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error("[yangxia-server] 启动失败：", err);
  process.exit(1);
});
