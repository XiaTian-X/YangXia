// 撤回（安全与适配 S1b，细化方案 4.3）。四种事件：
// - 撤回请求：本人在手机上撤回，立即停课、停助手，等网页上删；恢复：本人重新确认了健康信息，接着用；
// - 删除：网页上撤回并删除；取消：上一条写进了文件、数据库那一步却没做成，这一条不算。
// 事件写在数据目录的 withdrawals.jsonl（数据库之外，恢复旧备份盖不掉），数据库里也有一张表（跟着备份走，换机时带过去）。
// 先写文件（fsync）再动数据库；每次打开数据库两边合并、照着重做一遍——恢复旧备份、换机都不会让删掉的档案复活，
// 也不会让撤回过的同意悄悄生效。删完重排数据库、截断 WAL，被删的内容不留在空闲页里。
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { newId } from "../crypto/tokens.ts";
import { scrub } from "../db/database.ts";
import { writeAuditLog } from "../db/audit.ts";
import { withTransaction } from "../db/lock.ts";

export type WithdrawalKind = "删除" | "撤回请求" | "恢复";

export interface WithdrawalEntry {
  id: string;
  kind: WithdrawalKind;
  profileId: string;
  at: string;
  actorUserId: string | null;
  /** 跟着一起删的成员账号（只关联这一份档案、名下没有别的、不是管理员的才记）。 */
  memberUserId: string | null;
}

const KINDS: readonly string[] = ["删除", "撤回请求", "恢复"];

export const withdrawalsPath = (dataDir: string) => join(dataDir, "withdrawals.jsonl");

/** 删档案以后，审计里这份档案只留这几类（别的里面有交练习记录时的不适这类字段名）。 */
const KEPT_ACTIONS = ["consent.confirm", "consent.withdraw_request", "profile.withdraw"];

export const newWithdrawal = (kind: WithdrawalKind, profileId: string, now: Date, actorUserId: string | null, memberUserId: string | null = null): WithdrawalEntry =>
  ({ id: newId(), kind, profileId, at: now.toISOString(), actorUserId, memberUserId });

/** 文件里算数的事件（被取消的、断电写了半行的不算）。 */
export function readLedger(path: string): WithdrawalEntry[] {
  if (!existsSync(path)) return [];
  const out: WithdrawalEntry[] = [];
  const cancelled = new Set<string>();
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const o = JSON.parse(line) as Partial<WithdrawalEntry> & { cancel?: string };
      if (typeof o.cancel === "string") cancelled.add(o.cancel);
      else if (typeof o.id === "string" && typeof o.profileId === "string" && typeof o.at === "string" && KINDS.includes(String(o.kind))) {
        out.push({ id: o.id, kind: o.kind as WithdrawalKind, profileId: o.profileId, at: o.at, actorUserId: o.actorUserId ?? null, memberUserId: o.memberUserId ?? null });
      }
    } catch {
      /* 断电写了半行的：跳过 */
    }
  }
  return out.filter((e) => !cancelled.has(e.id));
}

function appendLine(path: string, line: string): void {
  mkdirSync(dirname(path), { recursive: true });
  // 上一次可能断在半行：先补一个换行再写
  const prev = existsSync(path) ? readFileSync(path, "utf8") : "";
  const fd = openSync(path, "a", 0o600);
  try {
    writeSync(fd, `${prev && !prev.endsWith("\n") ? "\n" : ""}${line}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export const appendLedger = (path: string, e: WithdrawalEntry): void => appendLine(path, JSON.stringify(e));

/**
 * 先写文件、再做数据库那一步；没做成的补一行取消（不然下次打开会照文件再做一遍，这之后记的东西跟着没了）。
 * 写完文件、数据库做之前断电的：下次打开照文件做——本人要撤回，宁可做了。
 */
export function withLedger<T>(path: string, fn: (record: (e: WithdrawalEntry) => void) => T): T {
  let written: WithdrawalEntry | null = null;
  try {
    return fn((e) => {
      written = e; // 整行写进去、fsync 才失败的也要取消
      appendLedger(path, e);
    });
  } catch (err) {
    if (written) {
      try {
        appendLine(path, JSON.stringify({ cancel: (written as WithdrawalEntry).id }));
      } catch (e) {
        console.error("[yangxia-server] 撤回记录没法标成取消（下次启动会照记录再做一遍）：", e);
      }
    }
    throw err;
  }
}

/** 在事务里把事件记进表（跟着备份走）。 */
export function recordWithdrawalInTx(db: DatabaseSync, e: WithdrawalEntry): void {
  db.prepare("INSERT INTO withdrawals (id, kind, profile_id, at, actor_user_id, member_user_id) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING").run(
    e.id, e.kind, e.profileId, e.at, e.actorUserId, e.memberUserId,
  );
}

/** 成员账号能不能跟着删：普通成员、名下没有档案、没有关联别的档案。 */
function memberDeletable(db: DatabaseSync, userId: string, exceptProfileId: string): boolean {
  const u = db.prepare("SELECT role FROM users WHERE id = ?").get(userId) as { role: string } | undefined;
  if (!u || u.role === "admin") return false;
  const n = db
    .prepare("SELECT COUNT(*) AS n FROM profiles WHERE id <> ? AND (owner_user_id = ? OR member_user_id = ?)")
    .get(exceptProfileId, userId, userId) as { n: number };
  const owns = db.prepare("SELECT COUNT(*) AS n FROM profiles WHERE owner_user_id = ?").get(userId) as { n: number };
  return n.n === 0 && owns.n === 0;
}

/** 这份档案要跟着一起删的成员账号（删之前算，写进撤回记录）。 */
export function memberToDelete(db: DatabaseSync, profileId: string): string | null {
  const row = db.prepare("SELECT member_user_id, is_managed FROM profiles WHERE id = ? AND identity_state='active'").get(profileId) as { member_user_id: string | null; is_managed: number } | undefined;
  return row?.is_managed === 1 && row.member_user_id && memberDeletable(db, row.member_user_id, profileId) ? row.member_user_id : null;
}

/**
 * 在事务里删一份档案：课程、记录、复盘、评估、文档、确认、绑档案的助手对话和待确认卡片、扫码码、绑定设备的会话级联删；
 * 该一起删的成员账号一起删；审计只留确认和撤回几类。返回这份档案还在不在（在就删了）。
 */
function removeProfileInTx(db: DatabaseSync, e: WithdrawalEntry): boolean {
  const had = Number(db.prepare("DELETE FROM profiles WHERE id = ?").run(e.profileId).changes ?? 0) > 0;
  db.prepare(`DELETE FROM audit_logs WHERE profile_id = ? AND action NOT IN (${KEPT_ACTIONS.map(() => "?").join(",")})`).run(e.profileId, ...KEPT_ACTIONS);
  if (e.memberUserId && memberDeletable(db, e.memberUserId, e.profileId)) {
    db.prepare("DELETE FROM pairing_codes WHERE created_by = ?").run(e.memberUserId);
    db.prepare("DELETE FROM users WHERE id = ?").run(e.memberUserId);
  }
  return had;
}

const REVOKED_REASON = "本人撤回了同意：这节课不能再练";

/** 在事务里让撤回请求生效：没撤回的确认全部作废、能练的课全部作废、停着。不看时间（时钟会回拨）。返回作废的课程数。 */
export function revokeInTx(db: DatabaseSync, profileId: string, at: string): number {
  db.prepare("UPDATE profiles SET withdraw_requested_at = ?, updated_at = ? WHERE id = ?").run(at, at, profileId);
  db.prepare("UPDATE consents SET withdrawn_at = ? WHERE profile_id = ? AND withdrawn_at IS NULL").run(at, profileId);
  const r = db.prepare("UPDATE courses SET status = 'invalidated', invalidated_reason = ?, updated_at = ? WHERE profile_id = ? AND status = 'active'").run(REVOKED_REASON, at, profileId);
  return Number(r.changes ?? 0);
}

/** 在事务里恢复：只清停用标记，作废过的确认不回来（要本人重新确认）。 */
export function resumeInTx(db: DatabaseSync, profileId: string, at: string): void {
  db.prepare("UPDATE profiles SET withdraw_requested_at = NULL, updated_at = ? WHERE id = ?").run(at, profileId);
}

export interface WithdrawResult {
  deletedMemberUserId: string | null;
  /** 库里删过的内容擦干净没有（磁盘不够、别的连接占着的没有；下次启动会再做）。 */
  scrubbed: boolean;
}

/** 撤回并删除一份档案。在写事务内核对删除范围，提交失败仍由 withLedger 记取消。 */
export function withdrawProfile(db: DatabaseSync, ledgerPath: string, o: { profileId: string; actorUserId: string; actorSessionId: string; now: Date; checkAndAbort: () => void }): WithdrawResult {
  const entry = withLedger(ledgerPath, (record) =>
    withTransaction(db, () => {
      o.checkAndAbort();
      const entry = newWithdrawal("删除", o.profileId, o.now, o.actorUserId, memberToDelete(db, o.profileId));
      record(entry);
      removeProfileInTx(db, entry);
      recordWithdrawalInTx(db, entry);
      writeAuditLog(db, { actorUserId: o.actorUserId, actorSessionId: o.actorSessionId, profileId: o.profileId, action: "profile.withdraw", fields: ["profiles"], ruleOrReason: "withdraw_and_delete", now: o.now });
      return entry;
    }));
  return { deletedMemberUserId: entry.memberUserId, scrubbed: scrubAndMark(db, o.now) };
}

/** 擦除，擦成了才在撤回记录上记下；没擦成的（崩溃、磁盘不够、别的连接占着）下次打开数据库再擦。 */
function scrubAndMark(db: DatabaseSync, now: Date): boolean {
  if (!scrub(db)) return false;
  db.prepare("UPDATE withdrawals SET scrubbed_at = ? WHERE kind = '删除' AND scrubbed_at IS NULL").run(now.toISOString());
  return true;
}

/**
 * 打开数据库以后做一遍（启动、网页恢复、离线恢复以后）：文件和表两边合并。
 * 表里已经有的事件当时就在这个库里做过了，不再碰（平常重启不动任何确认和课）；
 * 表里没有的（恢复了旧备份）照文件里的先后重做：删除、撤回请求、恢复。不看时间，时钟回拨不影响。
 * 删除的每次都再做一遍（没有就什么也不发生）；上一次没擦成的这里补擦。可以重复执行。返回这次真删了几份。
 */
export function applyWithdrawals(db: DatabaseSync, ledgerPath: string, now = new Date()): number {
  const file = readLedger(ledgerPath);
  const table = (db.prepare("SELECT id, kind, profile_id, at, actor_user_id, member_user_id FROM withdrawals").all() as { id: string; kind: WithdrawalKind; profile_id: string; at: string; actor_user_id: string | null; member_user_id: string | null }[]).map(
    (r) => ({ id: r.id, kind: r.kind, profileId: r.profile_id, at: r.at, actorUserId: r.actor_user_id, memberUserId: r.member_user_id }),
  );
  const inFile = new Set(file.map((e) => e.id));
  const inTable = new Set(table.map((e) => e.id));
  for (const e of table) if (!inFile.has(e.id)) appendLedger(ledgerPath, e);
  const all = [...table.filter((e) => !inFile.has(e.id)), ...file];
  if (!all.length) return 0;
  let removed = 0;
  withTransaction(db, () => {
    for (const e of all) {
      recordWithdrawalInTx(db, e);
      if (e.kind === "删除") {
        if (!removeProfileInTx(db, e)) continue;
        removed++;
        writeAuditLog(db, { actorUserId: e.actorUserId, profileId: e.profileId, action: "profile.withdraw", fields: ["profiles"], ruleOrReason: "withdraw_reapplied", now });
      } else if (!inTable.has(e.id)) {
        if (e.kind === "撤回请求") revokeInTx(db, e.profileId, e.at);
        else resumeInTx(db, e.profileId, e.at);
      }
    }
  });
  if (removed || db.prepare("SELECT 1 FROM withdrawals WHERE kind = '删除' AND scrubbed_at IS NULL LIMIT 1").get()) {
    if (!scrubAndMark(db, now)) console.warn("[yangxia-server] 撤回删除以后的擦除没做成（磁盘空间不够，或者数据库被占用）：下次启动再做");
  }
  return removed;
}

