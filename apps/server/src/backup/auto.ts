// 定期自动备份（网页上能开关）：到间隔就备一份，上次的时间存进数据库（重启不提前）；按时间清过期的自动备份，关掉了也清。
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { ScryptOptions } from "../crypto/password.ts";
import { backupSettings, writeSetting } from "../db/settings.ts";
import { AppError } from "../db/lock.ts";
import { runAutoBackup } from "./backup.ts";

const AUTO_FILE = /^yangxia-auto-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})\.yxbackup$/;

/** 目录里的自动备份，旧的在前。 */
export function autoBackupFiles(backupDir: string): { name: string; at: number }[] {
  if (!existsSync(backupDir)) return [];
  return readdirSync(backupDir)
    .flatMap((name) => {
      const m = AUTO_FILE.exec(name);
      return m ? [{ name, at: Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`) }] : [];
    })
    .sort((a, b) => a.at - b.at);
}

/** 超过"份数 × 间隔"的删掉。还开着的至少留最新一份（备份一直没成功，也别把最后一份删了）。 */
export function pruneExpired(backupDir: string, s: { autoEnabled: boolean; intervalHours: number; keepCount: number }, now: Date): string[] {
  const files = autoBackupFiles(backupDir);
  const newest = files.at(-1)?.name;
  const before = now.getTime() - s.intervalHours * s.keepCount * 3_600_000;
  const out = files.filter((f) => f.at < before && !(s.autoEnabled && f.name === newest)).map((f) => f.name);
  for (const name of out) rmSync(join(backupDir, name), { force: true });
  return out;
}

export interface AutoBackupDeps {
  getDb: () => DatabaseSync;
  backupDir: string;
  passphrase?: string;
  scrypt?: ScryptOptions;
}

/** 定时检查一次（每 15 分钟调）：该备份就备份，再清过期的。 */
export async function autoBackupTick(d: AutoBackupDeps, now = new Date()): Promise<{ filePath: string | null; pruned: string[] }> {
  const s = backupSettings(d.getDb());
  let filePath: string | null = null;
  const pruned: string[] = [];
  const last = s.lastAutoAt ? Date.parse(s.lastAutoAt) : 0;
  try {
    if (d.passphrase && s.autoEnabled && now.getTime() - last >= s.intervalHours * 3_600_000) {
      const res = await runAutoBackup(d.getDb(), d.backupDir, d.passphrase, s.keepCount, { scrypt: d.scrypt, now });
      filePath = res.filePath;
      pruned.push(...res.pruned);
      writeSetting(d.getDb(), "backup.lastAutoAt", now.toISOString(), now.toISOString());
      writeSetting(d.getDb(), "backup.lastFailure", null, now.toISOString());
    }
  } catch (e) {
    // 系统错误可能包含本机路径，不写入对外可见的提示。
    writeSetting(d.getDb(), "backup.lastFailure", e instanceof AppError ? e.message : "定期备份失败，请检查存储空间和服务器日志", now.toISOString());
    throw e;
  } finally {
    pruned.push(...pruneExpired(d.backupDir, s, now)); // 备份没做成的也照样清过期的（告知里写了到期清掉）
  }
  return { filePath, pruned };
}
