// 打开服务端用的数据库：迁移以后，按撤回记录把撤回过的档案再删一遍（恢复旧备份、换机都不会复活）。
import type { DatabaseSync } from "node:sqlite";
import type { ServerConfig } from "../config.ts";
import { verifyOwnership } from "../domain/ownership-ledger.ts";
import { applyWithdrawals, withdrawalsPath } from "../domain/withdraw.ts";
import { recoverInterruptedRestore } from "../backup/backup.ts";
import { openDatabase } from "./database.ts";

export function openServerDatabase(config: Pick<ServerConfig, "dbPath" | "dataDir">, rememberOwnership=true): DatabaseSync {
  if (recoverInterruptedRestore(config.dbPath)) console.warn("[yangxia-server] 上次恢复备份中断了，已经换回原来的数据库");
  const db = openDatabase(config.dbPath);
  try {
    verifyOwnership(db, config.dataDir, false);
    const n = applyWithdrawals(db, withdrawalsPath(config.dataDir));
    if (rememberOwnership) verifyOwnership(db,config.dataDir);
    if (n) console.log(`[yangxia-server] 按撤回记录又删了 ${n} 份已经撤回的档案`);
  } catch (err) {
    db.close();
    throw err;
  }
  return db;
}
