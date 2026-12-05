// 外部凭据只存归属摘要。旧备份缺任一摘要即不开放。
// 删档后继续保留摘要，否则恢复旧备份可能把管理员和旧访问权限一起恢复。
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { AppError, withTransaction } from "../db/lock.ts";
import { newId, sha256Hex } from "../crypto/tokens.ts";

function sync(path: string, create = false) {
  const fd = openSync(path, create ? "wx" : "r", 0o600);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function mark(dataDir: string, id: string) {
  const dir = join(dataDir, "ownership");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  sync(dataDir);
  sync(join(dir, id), true);
  sync(dir);
}

const receipt = (profile: string, former: string, owner: string) => sha256Hex(JSON.stringify([profile, former, owner]));

export function verifyOwnership(db: DatabaseSync, dataDir: string, remember = true) {
  const dir = join(dataDir, "ownership");
  // Finder 浏览目录会写入 .DS_Store。仅忽略这个普通文件，其他未知记录仍阻止恢复。
  const marks = new Set(existsSync(dir) ? readdirSync(dir, { withFileTypes: true })
    .filter(entry => entry.name !== ".DS_Store" || !entry.isFile())
    .map(entry => entry.name) : []);
  const rows = db.prepare("SELECT * FROM ownership_receipts").all() as { id: string; profile_id: string; former: string; owner: string }[];
  const ids = new Set(rows.map(x => x.id));
  const inconsistent = rows.some(r => {
    if (!/^[a-f0-9]{64}$/.test(r.id)) return true;
    if (r.profile_id === null) return r.former !== null || r.owner !== null; // 已删除，仅留摘要
    if (r.id !== receipt(r.profile_id, r.former, r.owner)) return true;
    const p = db.prepare("SELECT * FROM profiles WHERE id=?").get(r.profile_id);
    if (!p) return !db.prepare("SELECT 1 FROM withdrawals WHERE profile_id=? AND kind='删除'").get(r.profile_id);
    return p.owner_user_id !== r.owner || p.is_managed !== 0 || p.member_user_id !== null ||
      !!db.prepare("SELECT 1 FROM users WHERE id=? AND role='admin' AND disabled_at IS NULL").get(r.former);
  });
  if (inconsistent || [...marks].some(id => !ids.has(id))) {
    throw new AppError(409, "OWNERSHIP_HISTORY_MISSING", "这份数据库缺少身份升级、成年交接或权限变更记录。请使用升级和变更后的备份，核对随数据目录保存的归属凭据。");
  }
  if (remember) for (const id of ids) if (!marks.has(id)) mark(dataDir, id);
}

export function withOwnershipReceipt<T>(db: DatabaseSync, dataDir: string, profile: string, former: string, owner: string, change: () => T): T {
  return recordChange(db, dataDir, receipt(profile, former, owner), profile, former, owner, change);
}

// 每次撤权单独留随机摘要，换回同一账号也不能用早期快照恢复。摘要不含账号或档案。
export function withRevocationReceipt<T>(db: DatabaseSync, dataDir: string, change: () => T): T {
  return recordChange(db, dataDir, sha256Hex(newId()), null, null, null, change);
}

function recordChange<T>(db: DatabaseSync, dataDir: string, id: string, profile: string | null, former: string | null, owner: string | null, change: () => T): T {
  let written = false;
  try {
    return withTransaction(db, () => {
      verifyOwnership(db, dataDir);
      const result = change();
      db.prepare("INSERT INTO ownership_receipts VALUES (?,?,?,?)").run(id, profile, former, owner);
      mark(dataDir, id);
      written = true;
      return result;
    });
  } catch (error) {
    // 若断电或落盘失败，宁可阻断恢复，不能推测旧归属仍然有效。
    if (written && !db.prepare("SELECT 1 FROM ownership_receipts WHERE id=?").get(id)) unlinkSync(join(dataDir, "ownership", id));
    throw error;
  }
}
