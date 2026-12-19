// 准备记录和正式档案分别存放，只有转正事务才可将同一身份与代号移交给首段。
// 业务层验证、挑选允许保存的字段；这里不接受客户端指定的持有人或未授权的本人。
import type { DatabaseSync } from "node:sqlite";
import {
  dateInZone,
  isCalendarDate,
  isProfileCode,
  isValidTimeZone,
  PREPARATION_NOTICE_VERSION,
  type EntryGateInput,
} from "@yangxia/course-core";
import { requireLiveSession } from "../auth/middleware.ts";
import { isTeenMemberAccount, type AuthActor } from "../auth/permissions.ts";
import { newId, sha256Hex } from "../crypto/tokens.ts";
import { writeAuditLog } from "../db/audit.ts";
import { hasCalendarHistory } from "../db/calendar.ts";
import { scrub } from "../db/database.ts";
import { AppError, withTransaction, type ProfileRowMeta } from "../db/lock.ts";
import { withRevocationReceipt } from "./ownership-ledger.ts";
import { assertLinkableMember, assertSubjectAvailable } from "./subject.ts";

export type PreparationRow = {
  id: string;
  version: number;
  ownerUserId: string;
  code: string;
  isManaged: boolean;
  memberUserId: string | null;
  timezone: string;
  age: string;
  expiresOn: string;
  payload: Record<string, any>;
  createdAt: string;
  updatedAt: string;
};

type PreparationInput = Pick<PreparationRow, "code" | "isManaged" | "timezone" | "age" | "expiresOn" | "payload"> & {
  id?: string;
  expectedVersion?: number;
  memberUserId?: string | null;
  memberVerified?: boolean;
};

type DbRow = Omit<PreparationRow, "isManaged" | "payload"> & { isManaged: number; payload: string };
type Receipt = "activated" | "deleted" | "expired";

const metadata = `id,version,owner_user_id AS ownerUserId,code,is_managed AS isManaged,member_user_id AS memberUserId,
  timezone,age,expires_on AS expiresOn,created_at AS createdAt,updated_at AS updatedAt`;
const fromRow = (r: DbRow): PreparationRow => ({ ...r, isManaged: !!r.isManaged, payload: JSON.parse(r.payload) });

export function birthdayMonth(birth: unknown, years: 40 | 65) {
  return typeof birth === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(birth)
    ? String(Number(birth.slice(0, 4)) + years) + birth.slice(4)
    : null;
}

function requireWeb(db: DatabaseSync, actor: AuthActor, now: Date) {
  if (actor.sessionKind !== "web" || isTeenMemberAccount(db, actor))
    throw new AppError(403, "FORBIDDEN", "请使用有权办理的成年人网页账号。");
  requireLiveSession(db, actor, now);
}

function getOwned(db: DatabaseSync, actor: AuthActor, id: string): PreparationRow {
  const row = db
    .prepare(`SELECT ${metadata},payload_json AS payload FROM intake_preparations WHERE id=? AND owner_user_id=?`)
    .get(id, actor.userId) as DbRow | undefined;
  if (!row || (row.isManaged && actor.role !== "admin"))
    throw new AppError(404, "PREPARATION_NOT_FOUND", "找不到该准备记录，请刷新待开始列表。");
  return fromRow(row);
}

function assertVersion(row: Pick<PreparationRow, "version">, version: number | undefined) {
  if (row.version !== version) throw new AppError(409, "VERSION_CONFLICT", "准备进度已变化，请重新打开这份记录核对。");
}

const digest = (owner: string, id: string, version: number) => sha256Hex(JSON.stringify([owner, id, version]));

export function preparationReceipt(db: DatabaseSync, actor: AuthActor, id: string, expectedVersion: number): Receipt | null {
  if (actor.sessionKind !== "web") return null;
  const row = db.prepare("SELECT result FROM preparation_receipts WHERE digest=?").get(digest(actor.userId, id, expectedVersion));
  return (row?.result as Receipt | undefined) ?? null;
}

// 防止把删除前的短期确认拿掉 id 重新提交。没有身份快照或答卷写入撤销记录。
export function retireIntakeReceipts(db: DatabaseSync, owner: string) {
  db.prepare("UPDATE auth_sessions SET intake_epoch=intake_epoch+1 WHERE user_id=? AND kind='web' AND revoked_at IS NULL").run(
    owner,
  );
}

// 同一请求掉线后可重试。另一版本或删除意向是新事件，不能被较早的改答消耗。
export function claimLateRecheck(db: DatabaseSync, actor: AuthActor, id: string, version: number, removing: boolean) {
  const key = sha256Hex(JSON.stringify(["late", actor.userId, id, version, removing]));
  return db.prepare("INSERT OR IGNORE INTO preparation_receipts(digest,result) VALUES (?,'handled')").run(key).changes === 1;
}

type Reservation = Pick<PreparationRow, "ownerUserId" | "memberUserId" | "id" | "version">;

function finish(db: DatabaseSync, row: Reservation, result: Receipt) {
  if (db.prepare("DELETE FROM intake_preparations WHERE id=? AND version=?").run(row.id, row.version).changes !== 1)
    throw new AppError(409, "VERSION_CONFLICT", "准备进度已变化，请刷新。");
  retireIntakeReceipts(db, row.ownerUserId);
  const receipt = db.prepare("INSERT INTO preparation_receipts (digest,result) VALUES (?,?)");
  receipt.run(digest(row.ownerUserId, row.id, row.version), result);
  // 版本 0 仅供收到迟到的收紧请求时识别同一持有人的已启用记录，不能作为启用回执。
  if (result === "activated") {
    receipt.run(digest(row.ownerUserId, row.id, 0), result);
    if (row.memberUserId) receipt.run(digest(row.memberUserId, row.id, 0), result);
  }
  if (row.memberUserId && result !== "activated") receipt.run(digest(row.memberUserId, row.id, row.version), result);
  if (result !== "activated") db.prepare("DELETE FROM audit_logs WHERE profile_id=?").run(row.id);
}

// 过期日当天仍有效。满 65 岁先清除候选测量等成人资料，只保留原占位和退回长者流程的提示。
export function purgeExpiredPreparations(db: DatabaseSync, dataDir: string, now: Date) {
  const scan = () => {
    const rows = db
      .prepare(
        `SELECT id, owner_user_id AS ownerUserId, member_user_id AS memberUserId, code, version, timezone,
      expires_on AS expiresOn, CASE WHEN age<>'a65' THEN senior_month END AS seniorMonth,
      EXISTS(SELECT 1 FROM withdrawals WHERE profile_id=intake_preparations.id) AS withdrawn
      FROM intake_preparations`,
      )
      .all() as (Reservation & {
      code: string;
      timezone: string;
      expiresOn: string;
      seniorMonth: string | null;
      withdrawn: number;
    })[];
    return rows.flatMap((row) => {
      const day = dateInZone(now, row.timezone);
      const expired = !!row.withdrawn || day > row.expiresOn;
      return expired || (row.seniorMonth && day.slice(0, 7) >= row.seniorMonth) ? [{ row, expired }] : [];
    });
  };
  const expiredRepairs = () =>
    db
      .prepare(
        `SELECT r.profile_id, r.expires_on, r.senior_month, r.timezone, p.timezone AS current_zone,
        p.withdraw_requested_at, json_extract(p.profile_json,'$.birth') AS birth
        FROM entry_repair_progress r JOIN profiles p ON p.id=r.profile_id`,
      )
      .all()
      .filter((r) => {
        const current = dateInZone(now, String(r.current_zone));
        const original = dateInZone(now, String(r.timezone));
        return (
          r.withdraw_requested_at ||
          original > String(r.expires_on) ||
          current > String(r.expires_on) ||
          original.slice(0, 7) >= String(r.senior_month) ||
          current.slice(0, 7) >= (birthdayMonth(r.birth, 65) ?? "")
        );
      });
  if (!scan().length && !expiredRepairs().length) return;
  withRevocationReceipt(db, dataDir, () => {
    for (const r of expiredRepairs()) db.prepare("DELETE FROM entry_repair_progress WHERE profile_id=?").run(r.profile_id);
    for (const { row, expired } of scan()) {
      if (expired) {
        finish(db, row, "expired");
      } else {
        const input = { code: row.code, timezone: row.timezone };
        db.prepare(
          `UPDATE intake_preparations SET age='a65',payload_json=?,version=version+1,updated_at=?
          WHERE id=?`,
        ).run(JSON.stringify({ agedOut: true, input }), now.toISOString(), row.id);
      }
    }
  });
  scrub(db);
}

export function listPreparations(db: DatabaseSync, dataDir: string, actor: AuthActor, now: Date): PreparationRow[] {
  requireWeb(db, actor, now);
  purgeExpiredPreparations(db, dataDir, now);
  // 代管本人和已交出管理权限的原办理人可撤回并删除，不返回准备内容。
  const rows = db
    .prepare(
      `SELECT ${metadata},CASE WHEN owner_user_id=? AND (is_managed=0 OR ?=1)
      THEN payload_json ELSE '{"deleteOnly":true}' END AS payload
    FROM intake_preparations WHERE owner_user_id=? OR member_user_id=? ORDER BY updated_at DESC`,
    )
    .all(actor.userId, Number(actor.role === "admin"), actor.userId, actor.userId) as DbRow[];
  return rows.map(fromRow);
}

export function loadPreparation(db: DatabaseSync, dataDir: string, actor: AuthActor, id: string, now: Date): PreparationRow {
  requireWeb(db, actor, now);
  purgeExpiredPreparations(db, dataDir, now);
  return getOwned(db, actor, id);
}

// 预判不能触发清理，也不能因未清理而沿用已终止的资格。
export function readEntryCandidate(db: DatabaseSync, actor: AuthActor, id: string, now: Date): PreparationRow {
  requireWeb(db, actor, now);
  const row = getOwned(db, actor, id);
  const day = dateInZone(now, row.timezone);
  if (day > row.expiresOn || db.prepare("SELECT 1 FROM withdrawals WHERE profile_id=?").get(id))
    throw new AppError(404, "PREPARATION_NOT_FOUND", "准备记录已失效，请刷新待开始列表。");
  if (row.age === "a65" || day.slice(0, 7) >= (birthdayMonth(row.payload.input?.birth, 65) ?? ""))
    throw new AppError(422, "PREPARATION_AGE", "已经满 65 岁，请按长者流程办理。");
  return row;
}

export function assertPreparationCodeAvailable(db: DatabaseSync, code: string, exceptId = "") {
  if (
    db
      .prepare(
        `SELECT 1 FROM profiles WHERE code=? UNION ALL
    SELECT 1 FROM intake_preparations WHERE code=? AND id<>?`,
      )
      .get(code, code, exceptId)
  )
    throw new AppError(409, "PROFILE_CODE_CONFLICT", "该档案代号不可用，请先核对已有档案和准备记录。");
}

/** 跨区只改变以后的当地日界。所有已核实的日期仍按记录读取，不能挪到未来或延长有效期。 */
export function changePreparationZone(
  db: DatabaseSync,
  dataDir: string,
  actor: AuthActor,
  id: string,
  expectedVersion: number,
  timezone: string,
  now: Date,
) {
  requireWeb(db, actor, now);
  purgeExpiredPreparations(db, dataDir, now);
  if (!isValidTimeZone(timezone)) throw new AppError(422, "INVALID_TIMEZONE", "请核对档案时区。");
  const today = dateInZone(now, timezone);
  const result = withRevocationReceipt(db, dataDir, () => {
    requireWeb(db, actor, now);
    const row = getOwned(db, actor, id);
    assertVersion(row, expectedVersion);
    const p = row.payload;
    if (p.agedOut) throw new AppError(409, "PREPARATION_AGE", "已经到龄，请按长者要求重新核对。");
    const dates = [
      p.health?.confirmedOn,
      p.risk?.confirmedOn,
      p.screeningDate,
      p.initialAssessment?.date,
      p.weightDate,
      p.frequencyDate,
      ...Object.values(p.facts ?? {}),
      ...Object.values(p.gate?.opinions ?? {}),
    ];
    if (dates.some((d) => d && (!isCalendarDate(d) || d > today)))
      throw new AppError(422, "DAY_CHANGED", "新时区的今天早于已核实的日期，请等当地到达该日再变更。原记录未改动。");
    if (today > row.expiresOn)
      throw new AppError(422, "SCREEN_AGAIN", "新时区的今天已超过原筛查有效期，请删除准备记录后在新时区重新筛查。");
    const month = birthdayMonth(p.input.birth, 65);
    if (!month) throw new AppError(422, "PREPARATION_AGE", "请核对原档案的出生年月。");
    const agedOut = month <= today.slice(0, 7);
    const changed = agedOut ? { agedOut, input: { code: row.code, timezone } } : { ...p, input: { ...p.input, timezone } };
    db.prepare("UPDATE intake_preparations SET timezone=?,age=?,payload_json=?,version=version+1,updated_at=? WHERE id=?").run(
      timezone,
      agedOut ? "a65" : row.age,
      JSON.stringify(changed),
      now.toISOString(),
      id,
    );
    writeAuditLog(db, {
      actorUserId: actor.userId,
      actorSessionId: actor.sessionId,
      profileId: id,
      action: "preparation.timezone",
      fields: ["timezone"],
      now,
    });
    return { version: row.version + 1, today, agedOut };
  });
  if (result.agedOut) scrub(db);
  return result;
}

export function savePreparation(
  db: DatabaseSync,
  dataDir: string,
  actor: AuthActor,
  input: PreparationInput,
  now: Date,
): PreparationRow {
  purgeExpiredPreparations(db, dataDir, now);
  const write = () => {
    requireWeb(db, actor, now);
    const { code, timezone, age, expiresOn, isManaged, payload } = input;
    const current = input.id ? getOwned(db, actor, input.id) : null;
    const member = input.memberUserId ?? null;
    const id = current?.id ?? newId();
    const at = now.toISOString();
    if (current) {
      assertVersion(current, input.expectedVersion);
      if (current.code !== code || current.isManaged !== isManaged || current.memberUserId !== member)
        throw new AppError(409, "PREPARATION_IDENTITY", "准备记录不能改成另一人，请核对身份和代号。");
      if (current.age === "a65" || (current.age === "a40" && age !== "a40"))
        throw new AppError(409, "PREPARATION_AGE", "不能退回较早的年龄段，请重新核对。");
    } else if (input.expectedVersion !== undefined || input.id !== undefined) {
      throw new AppError(409, "VERSION_CONFLICT", "找不到要更新的准备记录。");
    }
    if (
      !isProfileCode(code) ||
      !["a18", "a40"].includes(age) ||
      !isValidTimeZone(timezone) ||
      !isCalendarDate(expiresOn) ||
      expiresOn < dateInZone(now, timezone)
    )
      throw new AppError(422, "INVALID_PREPARATION", "请核对代号、年龄段、时区和筛查有效期。");

    if (isManaged) {
      if (actor.role !== "admin") throw new AppError(403, "FORBIDDEN", "只有管理员可以建立代管档案。");
      if (member) {
        assertLinkableMember(db, actor, actor.userId, age, member, id);
        if (!input.memberVerified) throw new AppError(400, "VERIFY_MEMBER", "请先核对关联的本人账号。");
      }
    } else {
      if (member) throw new AppError(400, "INVALID_INPUT", "独立档案不能关联代管成员账号。");
      assertSubjectAvailable(db, actor.userId, id);
    }
    assertPreparationCodeAvailable(db, code, id);

    const month = birthdayMonth(payload.input?.birth, 65);
    if (!month || (current && (current.timezone !== timezone || current.payload.input?.birth !== payload.input?.birth)))
      throw new AppError(409, "PREPARATION_IDENTITY", "请核对已保存的出生年月和时区。");
    if (month <= dateInZone(now, timezone).slice(0, 7))
      throw new AppError(422, "PREPARATION_AGE", "已满 65 岁，须按长者要求重新准备。");
    if (current) {
      db.prepare(
        `UPDATE intake_preparations SET age=?, expires_on=?,
        payload_json=?, version=version+1, updated_at=? WHERE id=?`,
      ).run(age, expiresOn, JSON.stringify(payload), at, id);
    } else {
      // 新关联的本人可删除，须重新登录后才能看到该入口。手机不参与准备流程。
      if (member)
        db.prepare("UPDATE auth_sessions SET revoked_at=? WHERE user_id=? AND kind='web' AND revoked_at IS NULL").run(at, member);
      db.prepare(
        `INSERT INTO intake_preparations
        (id, code, owner_user_id, is_managed, member_user_id, age, timezone, expires_on, senior_month, payload_json, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(id, code, actor.userId, Number(isManaged), member, age, timezone, expiresOn, month, JSON.stringify(payload), at, at);
    }
    writeAuditLog(db, {
      actorUserId: actor.userId,
      actorSessionId: actor.sessionId,
      profileId: id,
      action: current ? "preparation.update" : "preparation.create",
      now,
    });
    return getOwned(db, actor, id);
  };
  // 修改后旧快照不得恢复旧资格。新建前的备份本来就没有此记录。
  return input.id || input.memberUserId ? withRevocationReceipt(db, dataDir, write) : withTransaction(db, write);
}

export function deletePreparation(
  db: DatabaseSync,
  dataDir: string,
  actor: AuthActor,
  id: string,
  expectedVersion: number,
  now: Date,
) {
  requireWeb(db, actor, now);
  purgeExpiredPreparations(db, dataDir, now);
  const result = preparationReceipt(db, actor, id, expectedVersion);
  if (result === "deleted" || result === "expired") return;
  withRevocationReceipt(db, dataDir, () => {
    requireWeb(db, actor, now);
    const current = db
      .prepare(
        `SELECT id,version,owner_user_id AS ownerUserId,member_user_id AS memberUserId
      FROM intake_preparations WHERE id=? AND (owner_user_id=? OR member_user_id=?)`,
      )
      .get(id, actor.userId, actor.userId) as Reservation | undefined;
    if (!current) throw new AppError(404, "PREPARATION_NOT_FOUND", "找不到该准备记录，请刷新待开始列表。");
    // 修改内容不改变这份记录的身份。先保存、随后才到达的删除仍须收回最新资格。
    if (expectedVersion > current.version || expectedVersion < 1) assertVersion(current, expectedVersion);
    finish(db, current, "deleted");
    if (expectedVersion !== current.version)
      db.prepare("INSERT INTO preparation_receipts (digest,result) VALUES (?,'deleted')").run(
        digest(actor.userId, id, expectedVersion),
      );
  });
  scrub(db);
}

// 仅在 withInitialMembership 的同一事务中消费；后续插入、确认或终审失败均回滚。
export function consumePreparation(
  db: DatabaseSync,
  actor: AuthActor,
  age: string,
  input: {
    profile?: Record<string, unknown>;
    isManaged?: boolean;
    memberUserId?: string | null;
    preparation?: { id: string; expectedVersion: number };
  },
  now: Date,
) {
  requireWeb(db, actor, now);
  if (!input.preparation) throw new AppError(400, "INVALID_PREPARATION", "缺少准备记录。");
  const current = getOwned(db, actor, input.preparation.id);
  assertVersion(current, input.preparation.expectedVersion);
  const senior = birthdayMonth(input.profile?.birth, 65);
  const forty = birthdayMonth(input.profile?.birth, 40);
  if (!senior || !forty || !db.prepare("SELECT 1 FROM intake_preparations WHERE id=? AND senior_month=?").get(current.id, senior))
    throw new AppError(409, "PREPARATION_IDENTITY", "请按原代号核对本人的出生年月。");
  // 跨到 40 岁后，完成当前阶段重筛即可直接启用，不再要求重复保存一次。
  const day = dateInZone(now, current.timezone);
  const month = day.slice(0, 7);
  const actualAge = month >= senior ? "a65" : month >= forty ? "a40" : "a18";
  const sameStage = current.age === age || (current.age === "a18" && age === "a40");
  if (
    !sameStage ||
    actualAge !== age ||
    (age === "a65" && !current.payload.agedOut) ||
    current.code !== input.profile?.code ||
    current.timezone !== input.profile?.timezone ||
    current.isManaged !== !!input.isManaged ||
    current.memberUserId !== (input.memberUserId ?? null) ||
    current.expiresOn < day
  )
    throw new AppError(409, "PREPARATION_CHANGED", "准备记录与当前档案不一致，请重新核对。");
  finish(db, current, "activated");
}

type RepairGate = Pick<EntryGateInput, "prereqs" | "checkupReady" | "neverChecked" | "bpMeasured" | "opinions">;
export type RepairProgress = {
  needsReview?: boolean;
  annualCondition?: boolean;
  gate: RepairGate;
  facts: NonNullable<EntryGateInput["facts"]>;
};

// 暂存、最终预览和回执使用本人所见的同一版补充说明。
export const annualNotice = [
  "本次在原档分别记录年度复评和入门评估，保留真实筛查日、原首日、新首日及本次确认范围和时间。不会补写过去的练习。",
  "等待时可保留已核实的适用事项和意见日期。只记是否满足和实际日期，不填报告、血压数值或意见内容。未完成的实测不保存。",
  "40–64 岁的体检或血压仍有待核事项时，暂存到期会清除答案和日期，原档只保留这些事项需要重新核对的标记。",
  "准备资料由家里的服务保管，不发给模型。请用原账号继续，代管时由本人当面核对。暂存最晚保留到筛查过期，随原档备份和删除。",
].join("\n");
export const jointVersion = PREPARATION_NOTICE_VERSION + "-A" + sha256Hex(annualNotice).slice(0, 10);

// 不另存原档的筛查、出生年月及本人身份。任何整档变更均须重新核对，不复用旧许可。
function repairContext(meta: ProfileRowMeta, templateHash: string) {
  const p = JSON.parse(meta.profile_json);
  return sha256Hex(
    JSON.stringify([
      meta.id,
      meta.owner_user_id,
      meta.is_managed,
      meta.member_user_id,
      meta.grant_id,
      meta.age,
      meta.product,
      meta.timezone,
      p.birth,
      p.screening.date,
      p.screening.answers,
      ...(p.screening.annualFrom ? [p.screening.annualFrom] : []),
      p.conditions?.骨质疏松,
      templateHash,
      p.screening.annualFrom ? jointVersion : PREPARATION_NOTICE_VERSION,
    ]),
  );
}

// 只在管理权限、两份确认及空档资格检查后调用。过期由统一清理入口处理。
export function readRepairProgress(
  db: DatabaseSync,
  meta: ProfileRowMeta,
  templateHash: string,
  today: string,
  operatorId: string,
): RepairProgress | undefined {
  const row = db.prepare("SELECT * FROM entry_repair_progress WHERE profile_id=?").get(meta.id);
  if (!row || today > String(row.expires_on) || today.slice(0, 7) >= String(row.senior_month)) {
    if (meta.age !== "a40") return;
    const hold = db.prepare("SELECT entry_bp_pending,entry_checkup_pending FROM profiles WHERE id=?").get(meta.id);
    if (!hold?.entry_bp_pending && !hold?.entry_checkup_pending) return;
    const since = JSON.parse(meta.profile_json).screening.date;
    return {
      needsReview: true,
      gate: hold.entry_bp_pending ? { prereqs: { bpOk: false }, bpMeasured: true } : {},
      facts: { ...(hold.entry_bp_pending ? { bp: since } : {}), ...(hold.entry_checkup_pending ? { neverChecked: since } : {}) },
    };
  }
  const facts: RepairProgress["facts"] = JSON.parse(String(row.facts_json));
  const sameContext = row.context_hash === repairContext(meta, templateHash);
  // 早期没有记办理账号的独立档案仅持有人可读。代管人变动时不沿用上次的确认。
  const operator = row.operator_id ?? (!meta.is_managed ? meta.owner_user_id : null);
  if (operator === operatorId && row.profile_version === meta.version && sameContext)
    return { gate: JSON.parse(String(row.gate_json)), facts, annualCondition: !!row.annual_condition };
  // 失效的意见和已通过的答案不回填。既有待办不能通过普通更新或整档替换消除。
  const screened = JSON.parse(meta.profile_json).screening.date;
  const since = (day: string) => (sameContext || day >= screened ? day : screened);
  return {
    needsReview: true,
    gate: facts.bp ? { prereqs: { bpOk: false }, bpMeasured: true } : {},
    facts: {
      ...(facts.bp ? { bp: since(facts.bp) } : {}),
      ...(facts.neverChecked ? { neverChecked: since(facts.neverChecked) } : {}),
    },
  };
}

// 与原档共用乐观锁。只推进版本，不调整首段日期、培训、确认、筛查和意见。
export function storeRepairProgressInTx(
  db: DatabaseSync,
  actor: AuthActor,
  meta: ProfileRowMeta,
  templateHash: string,
  expiresOn: string,
  progress: RepairProgress,
  now: Date,
) {
  const original = JSON.parse(meta.profile_json);
  const seniorMonth = birthdayMonth(original.birth, 65);
  const today = dateInZone(now, meta.timezone);
  const younger =
    meta.age === "a18" &&
    original.screening?.annualFrom &&
    Object.keys(progress.gate).every((key) => key === "opinions") &&
    Object.keys(progress.gate.opinions ?? {}).every((key) => key === "screening") &&
    Object.keys(progress.facts).every((key) => key === "screening");
  if ((!younger && meta.age !== "a40") || !seniorMonth || today.slice(0, 7) >= seniorMonth || today > expiresOn)
    throw new AppError(422, "ENTRY_REPAIR_BLOCKED", "请重新核对年龄和本次筛查有效期。");
  const version = meta.version + 1;
  db.prepare(
    `UPDATE profiles SET version=?,updated_at=?,
    entry_bp_pending=MAX(entry_bp_pending,?),entry_checkup_pending=MAX(entry_checkup_pending,?) WHERE id=?`,
  ).run(version, now.toISOString(), progress.facts.bp ? 1 : 0, progress.facts.neverChecked ? 1 : 0, meta.id);
  db.prepare(
    `INSERT INTO entry_repair_progress
    (profile_id,profile_version,context_hash,timezone,expires_on,senior_month,gate_json,facts_json,operator_id,annual_condition)
    VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(profile_id) DO UPDATE SET
    profile_version=excluded.profile_version,context_hash=excluded.context_hash,timezone=excluded.timezone,
    expires_on=excluded.expires_on,senior_month=excluded.senior_month,
    gate_json=excluded.gate_json,facts_json=excluded.facts_json,operator_id=excluded.operator_id,annual_condition=excluded.annual_condition`,
  ).run(
    meta.id,
    version,
    repairContext(meta, templateHash),
    meta.timezone,
    expiresOn,
    seniorMonth,
    JSON.stringify(progress.gate),
    JSON.stringify(progress.facts),
    actor.userId,
    progress.annualCondition ? 1 : 0,
  );
  writeAuditLog(db, {
    actorUserId: actor.userId,
    actorSessionId: actor.sessionId,
    profileId: meta.id,
    action: "profile.entry_prepare",
    fields: [original.screening.annualFrom ? jointVersion : PREPARATION_NOTICE_VERSION],
    now,
  });
  return { id: meta.id, version, expiresOn, hasProgress: true };
}

// 预览与首次开始日修复的提交事务共用此判定。不能从“没有入门评估”推出“没有历史”。
// 此处只判定能否进入专用修复，最终仍须按真实筛查、前提与候选日期核对完整档案。
export function assertRepairable(
  db: DatabaseSync,
  meta: ProfileRowMeta,
  mode: "ordinary" | "inspect" | "annual" = "ordinary",
): void {
  const fail = (message: string, blockedReason = "history"): never => {
    throw new AppError(409, "ENTRY_REPAIR_BLOCKED", message, { blockedReason });
  };
  if (
    meta.identity_state !== "active" ||
    meta.has_conflict ||
    meta.withdraw_requested_at ||
    meta.adult_pending ||
    meta.review_incomplete ||
    meta.grant_changed ||
    (meta.age !== "a18" && meta.age !== "a40")
  )
    fail("请先核对档案归属、年龄、待同步事项和现有限制。暂时不能重新确定首次开始日。", "identity");

  const p = JSON.parse(meta.profile_json);
  if (mode !== "inspect" && (mode === "annual") !== !!p.screening?.annualFrom)
    fail("年度要求已变化，请回到原档案，重新核对入门和年度复评。", "screening");
  if (mode !== "inspect" && p.screening?.recheckPending)
    fail("原档案还需重新核对安全筛查。请在“家庭与档案”逐项核对并保存本次筛查。", "screening");
  const first = p.segments?.[0];
  if (
    !Array.isArray(p.segments) ||
    p.segments.length !== 1 ||
    first?.n !== 1 ||
    first.week !== 1 ||
    first.type !== "标准" ||
    (first.phase && first.phase !== "起始") ||
    first.product !== p.product ||
    !isCalendarDate(first.start) ||
    first.start !== p.startDate ||
    first.restart ||
    first.habitTargets ||
    (p.trainingSince && p.trainingSince !== first.start)
  )
    fail("只能为从未开始的起始期首段首周核对首次开始日，不能移动已有训练周或稳定期。");

  if (
    ["progress", "progressLog", "addOnLog"].some((k) => Object.keys(p[k] ?? {}).length) ||
    [
      "assessments",
      "entry_start_changes",
      "workout_sessions",
      "reviews",
      "courses",
      "documents",
      "day_events",
      "day_conflicts",
      "day_clearances",
    ].some((table) => db.prepare(`SELECT 1 FROM ${table} WHERE profile_id=? LIMIT 1`).get(meta.id)) ||
    hasCalendarHistory(db, meta.id) ||
    // 只允许原始首周上未恢复的空暂停。补办不改暂停、更不会自动启用旧安排。
    db.prepare(`SELECT 1 FROM plan_pauses WHERE profile_id=? AND
      (week_start IS NOT ? OR resumed_at IS NOT NULL OR resumed_on IS NOT NULL)`).get(meta.id, first.start) ||
    db.prepare("SELECT 1 FROM agent_pending_confirmations WHERE profile_id=? AND status IN ('pending','processing')").get(meta.id)
  )
    fail("档案已有课程、记录、文档、进度或待确认操作，不能移动首次开始日。请核对原档案。");

  // 撤掉手机授权不能证明没有待传记录。包括曾经可读取该代管档案的管理员手机。
  const authorized = db
    .prepare(
      `SELECT 1 FROM auth_sessions s JOIN users u ON u.id=s.user_id
      WHERE s.bound_profile_id=? OR (s.kind='mobile_account' AND min(s.expires_at,s.absolute_expires_at)>=?
        AND (s.revoked_at IS NULL OR s.revoked_at>=?)
        AND (s.user_id=? OR s.user_id=? OR (?=1 AND (u.role='admin' OR EXISTS
          (SELECT 1 FROM audit_logs a WHERE a.actor_user_id=s.user_id AND a.action='cli.admin_step_down' AND a.created_at>=?)))))
      LIMIT 1`,
    )
    .get(meta.id, meta.created_at, meta.created_at, meta.owner_user_id, meta.member_user_id, meta.is_managed, meta.created_at);
  const paired =
    db.prepare("SELECT 1 FROM pairing_codes WHERE profile_id=? AND used_at IS NOT NULL").get(meta.id) ||
    db.prepare("SELECT 1 FROM audit_logs WHERE profile_id=? AND action='auth.pair_redeem'").get(meta.id);
  const imported = db.prepare("SELECT 1 FROM audit_logs WHERE profile_id=? AND action='profile.import_v1'").get(meta.id);
  if (paired || authorized || imported) {
    const reason = paired ? "这份档案用过手机配对码" : authorized ? "手机曾获准访问这份档案" : "这份档案从旧资料迁入";
    fail(
      reason + "，无法排除离线包或手机待传记录。请保留原档，本次不能自行调整首次开始日。同步、解绑或重新登录都不能清除已有历史。",
      "devices",
    );
  }
}

export function isRepairable(db: DatabaseSync, meta: ProfileRowMeta): boolean {
  try {
    assertRepairable(db, meta);
    return true;
  } catch (error) {
    if (error instanceof AppError && error.code === "ENTRY_REPAIR_BLOCKED") return false;
    throw error;
  }
}
