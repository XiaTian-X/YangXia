// 宿主机运维命令行（npm run server:cli -- <子命令>）：
// - identity-review <用户名>  停服后由各方核对旧关联和重复本人档案
// - teen-release <用户名>  已成年且原档已删除，停服后双方当面核实，解除账号限制
// - admin-step-down <原管理员> <接任管理员>  核对接任账号后交出管理权限（请先停服务）
// - reset-password <username> <new-password>  管理员/成员离线重置密码并吊销全部会话
// - backup-export <输出.yxbackup> <备份口令>   导出换机可用加密备份
// - backup-restore <输入.yxbackup> <备份口令>  离线校验并恢复加密备份（请先停服务）
import { checkSize } from "./backup/limits.ts";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { Writable } from "node:stream";
import { decryptAndVerifyBackup, exportEncryptedBackup, atomicStageRestoreSqliteFile } from "./backup/backup.ts";
import { createInterface } from "node:readline/promises";
import { reviewCandidates, resolveDuplicate } from "./domain/identity-review.ts";
import { TemplatesManager } from "./templates/manager.ts";
import { stepDownAdmin } from "./domain/admin-handover.ts";
import { releaseTeen, teenReleaseCandidate } from "./domain/release-teen.ts";
import { loadConfig } from "./config.ts";
import { hashPassword, validatePassword } from "./crypto/password.ts";
import { writeAuditLog } from "./db/audit.ts";
import { openServerDatabase } from "./db/open.ts";
import { verifyOwnership, withRevocationReceipt } from "./domain/ownership-ledger.ts";
import { purgeExpiredPreparations } from "./domain/prepare-store.ts";
import { resetCredentials, revokeRestoredSessions } from "./domain/identity.ts";

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  const config = loadConfig();

  if (cmd === "teen-release") {
    if (args.length !== 1 || !process.stdin.isTTY || !process.stdout.isTTY)
      throw Error("请停服后在交互终端运行 npm run server:cli -- teen-release <用户名>。密码由本人在终端输入。");
    if (!existsSync(config.dbPath)) throw Error("找不到现有数据库，请核对部署的数据目录。");
    const db = new DatabaseSync(config.dbPath);
    try {
      // 从资格查询直到所有输入完成都保持独占；不在仍运行的旧服务上做迁移或改权限。
      try { db.exec("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT;"); }
      catch { throw Error("无法独占数据库。请先停服并关闭使用该数据库的其他程序，再重新办理。"); }
      db.exec("PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON;");
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='teen_accounts'").get())
        throw Error("数据库尚未完成青少年账号限制升级。请先按升级说明核对。");
      verifyOwnership(db, config.dataDir, false);
      const seen = teenReleaseCandidate(db, args[0]);
      // readline 负责原始模式、退格及关闭时的终端恢复；禁用历史和输入回显。
      const silent = new Writable({ write(_chunk, _encoding, done) { done(); } });
      const rl = createInterface({ input: process.stdin, output: silent, terminal: true, historySize: 0 });
      const cancel = new AbortController();
      rl.on("SIGINT", () => rl.close());
      rl.once("close", () => cancel.abort());
      const ask = async (prompt: string) => {
        process.stdout.write(prompt + "\n");
        try { return await rl.question("", { signal: cancel.signal }); }
        catch { throw Error("已取消。"); }
      };
      try {
        console.log(`正在办理账号「${seen.username}」。双方须当面参加，输入不会回显。此操作保留未关联对话，不转移或恢复档案。旧会话和未使用的配对码将失效。`);
        console.log("请分别核实本人已满十八岁、原档案确已删除而无法交接，以及旧设备、待答、待传与训练限制均已核对，解除账号限制不会跳过任何遗留要求。无法核实请按 Ctrl+C。");
        if (await ask("请原监护人核实以上各项后亲自输入该账号用户名。") !== seen.username) throw Error("已取消。");
        if (await ask("请本人核实以上各项，愿意解除账号限制时亲自输入该账号用户名。") !== seen.username) throw Error("已取消。");
        const password = await ask("请让本人单独操作，输入新密码（至少八位，不可沿用原密码）。");
        if (password !== await ask("请本人再次输入新密码。")) throw Error("两次密码不同，未办理。");
        await releaseTeen(db, config.dataDir, seen, password);
      } finally { rl.close(); silent.destroy(); }
    } finally { db.close(); }
    console.log("已解除青少年账号限制。请重新备份，保管库外归属凭据。启动服务后由本人用新密码登录。");
    return;
  }

  if (cmd === "identity-review") {
    if (args.length !== 1 || !process.stdin.isTTY)
      throw Error("请停服后在终端运行 npm run server:cli -- identity-review <用户名>");
    const db = openServerDatabase(config);
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const seen = reviewCandidates(db, args[0]);
      console.log("请持有人（未成年人须登记监护人）和本人逐档当面核对。无法判断请取消。原设备、本人确认、课程和档案对话失效。");
      console.log("错绑的代管档只解除关联。同人的只保留一份当前，其余只读。当前档只保留合格的本人关联，不合格的继续暂停，须由管理者在网页换绑或解除。");
      const mistaken: string[] = [];
      for (const p of seen) {
        console.log(JSON.stringify(p.code));
        if (!p.is_managed) continue;
        const answer = await rl.question("请确认此档案与该账号的关系，输入「同人」或「错绑」：");
        if (answer === "错绑") mistaken.push(p.code);
        else if (answer !== "同人") throw Error("已取消");
      }
      const code = mistaken.length === seen.length ? null : await rl.question("请本人输入同人档案中唯一保留使用的代号：");
      if (await rl.question("已核实归属、同步旧设备并逐档核对限制，保留档完整承接限制，遗留待答须由本人补答。属实请输入用户名确认：") !== args[0])
        throw Error("已取消");
      const templates = await TemplatesManager.create(config.templatesDir);
      resolveDuplicate(db, config.dataDir, templates.current(), args[0], seen, code, new Date(), mistaken);
      console.log("核对完成。请保管最新备份和库外凭据，重新启动服务，由本人重新阅读并确认告知。");
    } finally {
      rl.close();
      db.close();
    }
    return;
  }

  if (cmd === "admin-step-down") {
    if (args.length !== 2 || !process.stdin.isTTY)
      throw Error("请停服后在终端运行 npm run server:cli -- admin-step-down <原管理员> <接任管理员>");
    const [from,to] = args;
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      console.log(`请核对已停服，${to} 已登录并能管理系统。${from} 将变为普通成员，退出全部设备，未用配对码失效。档案归属保持不变。`);
      if (await rl.question("输入原管理员的用户名确认，其他输入取消：") !== from) throw Error("已取消");
    } finally {
      rl.close();
    }
    const db = openServerDatabase(config);
    try { stepDownAdmin(db,from,to,new Date(),config.dataDir) } finally { db.close() }
    console.log("已撤销管理员权限。请重新启动服务，档案交接由双方分别完成。");
    return;
  }

  if (cmd === "reset-password") {
    const [username, password] = args;
    if (!username || !password) {
      console.error("用法：npm run server:cli -- reset-password <用户名> <新密码（至少 8 位）>");
      process.exit(2);
    }
    const err = validatePassword(password);
    if (err) {
      console.error(`错误：${err}`);
      process.exit(2);
    }
    const db = openServerDatabase(config);
    try {
      const user = db.prepare("SELECT id, username FROM users WHERE username = ? COLLATE NOCASE").get(username) as
        | { id: string; username: string }
        | undefined;
      if (!user) {
        console.error(`找不到用户：${username}`);
        process.exit(1);
      }
      const hash = await hashPassword(password);
      const now = new Date();
      withRevocationReceipt(db, config.dataDir, () => {
        resetCredentials(db, user.id, hash, now);
        writeAuditLog(db, {
          actorUserId: user.id,
          action: "cli.password_reset",
          fields: ["users.password_hash", "auth_sessions.revoked_at", "pairing_codes"],
          ruleOrReason: "host_cli_reset",
          now,
        });
      });
      console.log(`已重置「${user.username}」的密码，并吊销全部既有登录会话和未用配对码。`);
    } finally {
      db.close();
    }
    return;
  }

  if (cmd === "backup-export") {
    const [outFile, passphrase] = args;
    if (!outFile || !passphrase) {
      console.error("用法：npm run server:cli -- backup-export <输出.yxbackup> <备份口令>");
      process.exit(2);
    }
    const db = openServerDatabase(config);
    try {
      purgeExpiredPreparations(db, config.dataDir, new Date());
      const { buffer, strippedSecretCount } = await exportEncryptedBackup(db, passphrase);
      writeFileSync(outFile, buffer, { mode: 0o600 });
      console.log(`已导出加密备份：${outFile}（${buffer.length} 字节；已剥离 ${strippedSecretCount} 条本机加密密钥项）`);
    } finally {
      db.close();
    }
    return;
  }

  if (cmd === "backup-restore") {
    const [inFile, passphrase] = args;
    if (!inFile || !passphrase) {
      console.error("用法：npm run server:cli -- backup-restore <输入.yxbackup> <备份口令>");
      process.exit(2);
    }
    checkSize("fileBytes", statSync(inFile).size);
    const buf = readFileSync(inFile);
    const { sqliteBytes, header } = await decryptAndVerifyBackup(buf, passphrase);
    // 兼顾原归属和撤回。校验未通过时仍保留原库。
    const staged = atomicStageRestoreSqliteFile(config.dbPath, sqliteBytes);
    try {
      const db = openServerDatabase(config, false);
      try {
        revokeRestoredSessions(db, new Date());
        verifyOwnership(db, config.dataDir);
        purgeExpiredPreparations(db, config.dataDir, new Date());
      } finally { db.close(); }
      staged.commit();
    } catch (error) {
      staged.rollback();
      throw error;
    }
    console.log(`已从 ${header.createdAt} 的加密备份恢复至 ${config.dbPath}（外部模型 API Key 需在系统设置页重新填写）。备份不含自录讲解，请由录音者重新授权发布。`);
    return;
  }

  console.error("可用命令：identity-review | teen-release | admin-step-down | reset-password | backup-export | backup-restore");
  process.exit(2);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
