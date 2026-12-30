// 仅供隔离试验。由测试直接给定虚构的安排与核对项，不建档、不生成确认或处方。
// 不提供发布、续练或修改原件入口。模拟记录不代表有资格收件、练习或完成任一真实课。
import type { DatabaseSync } from "node:sqlite";
import { ACTIVITY_FORMAT, addDays, dateInZone, isCalendarDate, isValidTimeZone, preExportErrors } from "@yangxia/course-core";
import { z } from "zod";
import { requireLiveSession } from "../../src/auth/middleware.ts";
import { assertProfileAccess, type AuthActor } from "../../src/auth/permissions.ts";
import type { ServerContext } from "../../src/context.ts";
import { sha256Hex } from "../../src/crypto/tokens.ts";
import { loadProfileState } from "../../src/db/bundle.ts";
import { actualAssignments, intents } from "../../src/db/calendar.ts";
import { withProfileLock } from "../../src/db/lock.ts";
import { activityOwner } from "../../src/domain/activity-device.ts";
import { assertConsent, assertNotWithdrawn } from "../../src/domain/consent-ops.ts";
import { currentDay } from "../../src/domain/day-ops.ts";
import { mobileIdentity } from "../../src/domain/identity.ts";

const mark = z.enum(["done", "partial", "none", "unknown"]);
// 合成练习只核结构，不推断剂量。按实际拉伸部位记录，held 不等于已回位。
const side = z.enum(["back", "held", "partial", "none", "unknown"]);
const pair = z.strictObject({ left: side.optional(), right: side.optional() });
// 按原五项的顺序核对，移动端序列化时字段的先后不属于动作事实。
const sides = z.strictObject({ quad: pair, hamstring: pair, glute: pair, hipFlexor: pair, calf: pair }).partial();
export const sideKeys = sides.keyof().options;
// v2 调整椅坐四字的手位。两版均只核对既有合成记录，动作顺序相同也不能共用原开练或剂量。
export const seatedVersion = "wall-first-seated-v2";
const seatedRoutes = z.enum(["wall-first-seated-v1", seatedVersion]);
// 原地面版和步行原件没有 route。未知版本不能按缺省值接收。
const routeFor = (course: unknown) => course === "flexibility" || course === "steady-walk" ? undefined : course;
const seatedKeys = ["quad", "calf", "hipFlexor", "glute", "hamstring"] as const;
// confirmed 只指本人确认整节完成。提前结束不用回答步行连续性，保留原件里的矛盾供核对。
const common = { preparation: mark, ending: mark, confirmed: z.boolean(), evidence: z.enum(["matched", "missing", "conflict"]) };
// 记结案性质，不记退出原因。失去支撑或必须停止都用 stop，旧件缺项仍能收。
const flexibility = z.strictObject({ course: z.literal("flexibility"), ...common, sides,
  transfers: z.array(mark).max(4), exit: z.enum(["finished", "early", "stop"]).optional() });
const facts = z.discriminatedUnion("course", [
  flexibility, flexibility.extend({ course: seatedRoutes }),
  z.strictObject({ course: z.literal("steady-walk"), ...common, steady: mark, continuous: z.boolean().nullable() }),
]);

function classify(f: z.infer<typeof facts>) {
  if (f.course !== "steady-walk") {
    const keys = f.course === "flexibility" ? sideKeys : seatedKeys;
    // 准备、逐项两侧及下一次转位、收尾。仅核对结案的事实，不保存操作轨迹。
    const stages = [[f.preparation], ...keys.flatMap((key, i) => [
      [f.sides[key]?.left, f.sides[key]?.right], [i === keys.length - 1 ? f.ending : f.transfers[i]],
    ])];
    if (f.evidence !== "matched" || !f.exit) return "pending";
    let ended = false;
    for (const stage of stages) {
      if (stage.some(p => !p || p === "unknown")) return "pending";
      if (ended && stage.some(p => p !== "none")) return "pending";
      // 不假定先左或先右。两侧都没回位就不能拼成已核的部分。
      if (stage.length === 2 && stage.every(p => p === "held" || p === "partial")) return "pending";
      if (!stage.every(p => p === "done" || p === "back")) ended = true;
    }
    if (!ended) return f.course === "flexibility" && f.exit === "finished" && f.confirmed ? "complete" : "pending";
    if (f.exit === "finished" || f.confirmed) return "pending";
    return f.preparation === "none" ? "unpracticed" : "partial";
  }
  const parts = [f.preparation, f.steady, f.ending];
  if (f.evidence !== "matched" || parts.some(p => !p || p === "unknown")) return "pending";
  if (parts.every(p => p === "none"))
    return f.confirmed || f.continuous !== null ? "pending" : "unpracticed";
  if (parts.some((p, i) => i > 0 && p !== "none" && parts[i - 1] !== "done"))
    return "pending";
  if (parts.some(p => p !== "done"))
    return f.confirmed || f.continuous !== null ? "pending" : "partial";
  if (f.continuous !== true)
    return f.continuous === false && !f.confirmed ? "partial" : "pending";
  return f.confirmed ? "complete" : "pending";
}

// 只用于剔除合成时钟上不可能成立的记录。每个独立正区间至少占一格（毫秒），
// 不是练习时限。已做整侧才核保持量，部分、未回位只证明发生过，不补足时长。
function requiredTicks(f: Extract<z.infer<typeof facts>, { course: "flexibility" }>, preparation: number, hold: number) {
  const occurred = (p?: string) => p && p !== "none" && p !== "unknown" ? 1 : 0;
  let ticks = f.preparation === "done" ? preparation * 1000 : occurred(f.preparation);
  for (const key of sideKeys) {
    const { left, right } = f.sides[key] ?? {};
    if (occurred(left) && occurred(right)) ticks++; // 换侧
    for (const leg of [left, right])
      ticks += leg === "back" ? hold * 1000 + 2 : occurred(leg); // 进入、保持、回位
  }
  return ticks + f.transfers.reduce((sum, p) => sum + occurred(p), 0) + occurred(f.ending);
}

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/);
const request = z.strictObject({
  instanceId: id, profileId: id, grantId: id, assignmentId: id, snapshot: id,
  date: z.string().refine(isCalendarDate), eventId: id, route: seatedRoutes.optional(),
  action: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("start") }),
    z.strictObject({ kind: z.literal("skip") }),
    z.strictObject({ kind: z.literal("close"), startId: id, endedAt: z.iso.datetime().nullable(), facts }),
  ]),
}).refine(r => r.action.kind !== "close" || r.route === routeFor(r.action.facts.course));

// 临时库中仅容纳单一试项。跳过和开练互斥，同一安排最多结案一次。
export const fixtureSchema = `
  CREATE TABLE pilot_slots (
    id TEXT PRIMARY KEY, profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    grant_id TEXT NOT NULL, local_day TEXT NOT NULL, zone TEXT NOT NULL, week_start TEXT NOT NULL,
    course TEXT NOT NULL, snapshot TEXT NOT NULL, template_hash TEXT NOT NULL, enabled INTEGER NOT NULL,
    reserved_until TEXT, preparation_seconds INTEGER, hold_seconds INTEGER,
    UNIQUE(profile_id, local_day)
  ) STRICT;
  CREATE TABLE pilot_events (
    id TEXT PRIMARY KEY, slot TEXT NOT NULL REFERENCES pilot_slots(id) ON DELETE CASCADE,
    phase TEXT NOT NULL, owner TEXT NOT NULL, body TEXT NOT NULL, received_at TEXT NOT NULL,
    result TEXT NOT NULL, restricted INTEGER NOT NULL, clock_conflict INTEGER NOT NULL, UNIQUE(slot, phase)
  ) STRICT;
  -- 仅供首个合成周。引用晨间核过的原午间和主课版本，不为个人档案增设新表。
  CREATE TABLE pilot_context (
    slot TEXT PRIMARY KEY REFERENCES pilot_slots(id) ON DELETE CASCADE,
    lunch TEXT NOT NULL, originals TEXT NOT NULL, window_start TEXT NOT NULL,
    owner_session TEXT NOT NULL, subtotal_seconds INTEGER NOT NULL CHECK (subtotal_seconds > 0),
    lunch_at_open TEXT, narration_seconds INTEGER
  ) STRICT;
`;

export function originalKeys(rows: ReturnType<typeof actualAssignments>) {
  return JSON.stringify(rows.map(a => [a.id, a.batchId, a.date, a.kind, a.day, a.relaxId, a.start, a.end]));
}

function reference(r: z.infer<typeof request>) {
  return {
    // 原开练的首次回执也会迟到，所有收件凭据均无启动和续练权限。
    receiptOnly: true, canStart: false, canResume: false,
    kind: "elective", profileId: r.profileId, assignmentId: r.assignmentId, date: r.date, requestId: r.eventId,
    startId: r.action.kind === "close" ? r.action.startId : r.action.kind === "start" ? r.eventId : null,
    digest: sha256Hex(JSON.stringify(r)),
  };
}

// lookup 只查原件。不返回任何可以启动或续练的指令。backfill 只收原开练的结案。
export function rehearse(ctx: ServerContext, actor: AuthActor, raw: unknown, mode: "live" | "backfill" | "lookup") {
  const r = request.parse(raw);
  const db = ctx.getDb();
  const now = ctx.now();
  const { action, profileId, assignmentId, date } = r;
  return withProfileLock(db, profileId, undefined, meta => {
    requireLiveSession(db, actor, now);
    assertProfileAccess(db, actor, profileId, "submit_session");
    assertNotWithdrawn(meta);
    if (actor.sessionKind !== "mobile_account" || meta.is_managed || meta.owner_user_id !== actor.userId ||
        meta.grant_id !== r.grantId || mobileIdentity(db, actor.userId).instanceId !== r.instanceId)
      throw Error("仅限原授权本人");
    const slot = db.prepare(`SELECT * FROM pilot_slots WHERE id=? AND profile_id=? AND grant_id=?
      AND local_day=? AND snapshot=?`).get(assignmentId, profileId, r.grantId, date, r.snapshot);
    if (!slot || !isValidTimeZone(slot.zone) || r.route !== routeFor(slot.course) ||
        (action.kind === "close" && slot.course !== action.facts.course)) throw Error("无法核对原安排");
    const originalDay = db.prepare("SELECT * FROM pilot_context WHERE slot=?").get(assignmentId);
    if (originalDay) {
      if (originalDay.owner_session !== actor.sessionId) throw Error("请回原登录核对试选");
      assertConsent(db, ctx.templates.current(), meta, "收记录");
    }
    const owner = activityOwner(assignmentId, actor);
    const body = JSON.stringify(r);
    // 超窗仅表示需另核预留与后续安排，不剥夺安全退出的时间。补传只看实际结束时刻。
    const overrun = action.kind === "close" && action.endedAt && slot.reserved_until
      ? Date.parse(action.endedAt) > Date.parse(String(slot.reserved_until)) : null;
    const previous = db.prepare("SELECT * FROM pilot_events WHERE id=?").get(r.eventId);
    if (previous && (previous.owner !== owner || previous.body !== body)) throw Error("记录编号冲突");
    if (!previous && mode === "lookup") return null;

    const { bundle } = loadProfileState(db, profileId);
    const t = ctx.templates.current();
    const day = currentDay(db, profileId, bundle, t, date);
    const week = bundle.profile.segments?.at(-1);
    const published = intents(db, profileId, "published", date, date);
    // 数据库中另有一份不可由请求传入的晨间对照。没有对照的旧合成样例不得借用同日豁免。
    let outsideSample = published.length !== 0 || !!bundle.calendar;
    let lunchAtOpen: string | null = null;
    if (originalDay && slot.course === "flexibility" && week?.start === slot.week_start) {
      if (!previous && action.kind !== "close") assertConsent(db, t, meta, "出课");
      const rows = actualAssignments(db, profileId, bundle, t.templateHash, week.start, addDays(week.start, 6));
      const noon = rows.find(a => a.id === originalDay.lunch);
      // 同号也可能新增实做。只核开练时已经见到的状态和原件号，不从收件时间推断活动时段。
      lunchAtOpen = JSON.stringify([noon?.activityState, noon?.completed, (bundle.dayEvents ?? [])
        .filter(e => e.schema !== ACTIVITY_FORMAT && e.date === date && e.recoveryAssignmentId === originalDay.lunch)
        .map(e => e.id).sort()]);
      const extras = bundle.dayEvents?.some(e => {
        if (e.date < addDays(date, -1) || e.date > addDays(date, 1)) return false;
        if (e.schema === ACTIVITY_FORMAT || e.relaxIds?.length || e.relax?.length) return true;
        if (e.date === date && e.guide) return true;
        return e.recoveryAssignmentId && (e.date !== date || e.recoveryAssignmentId !== originalDay.lunch);
      });
      // 只计已知独占窗口的时长。未知时仅能比较已知小计，不能断定可完成。
      const remaining = Date.parse(String(slot.reserved_until)) - now.getTime();
      const speech = Number(originalDay.narration_seconds ?? 0);
      const minimum = (Number(originalDay.subtotal_seconds) + speech) * 1000;
      outsideSample = !noon || noon.date !== date || noon.kind !== "recovery" || noon.relaxId !== "lunch" ||
        noon.start !== "12:40" || noon.end !== "12:55" || noon.activityState === "skipped" ||
        (noon.activityState === "started" && !noon.completed) || published.length !== 1 || published[0].id !== noon.id ||
        originalKeys(rows) !== originalDay.originals || !!intents(db, profileId, "draft", date, date).length ||
        !!extras || !(now.getTime() >= Date.parse(String(originalDay.window_start))) ||
        ((action.kind === "close" || (previous && action.kind === "start")) && originalDay.lunch_at_open !== lunchAtOpen) ||
        (!previous && action.kind === "start" && (!Number.isSafeInteger(minimum) || speech < 0 ||
          !(remaining > minimum) || preExportErrors(bundle, t, { now }).length > 0));
    }
    let restricted = slot.enabled !== 1 || slot.template_hash !== t.templateHash || slot.zone !== meta.timezone ||
      week?.start !== slot.week_start || week?.week !== 2 || meta.has_conflict === 1 || !!bundle.calendar?.paused ||
      day.decision !== "照常" || day.blocked || !!day.conflict || !!day.medicalIds.length || !!day.pendingIds.length ||
      !!day.fallIds.length || !!day.recoveries.length || !!day.starts.length ||
      (slot.course !== "flexibility" && slot.course !== "steady-walk") || outsideSample;
    // 原收件不可改。晚到的午间实做或不适须在重查时立即反映，不能因事件号相同延续旧结论。
    if (previous) {
      const closed = action.kind === "start" &&
        !!db.prepare("SELECT 1 FROM pilot_events WHERE slot=? AND phase='close'").get(assignmentId);
      restricted ||= closed || !!previous.restricted;
      const held = restricted && previous.result === "complete";
      return { ...reference(r), status: "duplicate", result: held ? "pending" : previous.result, restricted,
        ...(held ? { receivedResult: previous.result } : {}), ...(closed ? { closed: true } : {}),
        clockConflict: !!previous.clock_conflict, overrun };
    }
    const today = dateInZone(now, slot.zone);
    const first = db.prepare("SELECT * FROM pilot_events WHERE slot=? AND phase='first'").get(assignmentId);
    let result: string;
    let clockConflict = false;
    if (action.kind === "close") {
      const original = { ...r, eventId: action.startId, action: { kind: "start" } };
      if (first?.id !== action.startId || first.owner !== owner || first.result !== "started" ||
          first.body !== JSON.stringify(original)) throw Error("原开练不符");
      if (db.prepare("SELECT 1 FROM pilot_events WHERE slot=? AND phase='close'").get(assignmentId))
        throw Error("已经结案");
      const end = action.endedAt && new Date(action.endedAt);
      if (today < date || (end && (end > now || end < new Date(String(first.received_at)))))
        throw Error("请核对结束时间");
      // 如实保存部分和未知。跨日结案或缺少原日结束证据不核为整节，迟传本身不改变日期。
      restricted ||= !end || dateInZone(end, slot.zone) !== date;
      result = classify(action.facts);
      if (r.route !== undefined) {
        // 没有获准用量。只核已做部分有正的经过时间，不能用旧版秒数判定。
        if (result === "partial" && (!end || !(end.getTime() > Date.parse(String(first.received_at))))) {
          clockConflict = true;
          result = "pending";
        }
      } else if (action.facts.course === "flexibility") {
        restricted ||= action.facts.exit === "stop";
        // 原开练只能在线收件。只核到实际结束，不能靠迟传补齐时间。
        if (result === "complete" || result === "partial") {
          clockConflict = !end || !slot.preparation_seconds || !slot.hold_seconds ||
            end.getTime() - Date.parse(String(first.received_at)) <
              requiredTicks(action.facts, Number(slot.preparation_seconds), Number(slot.hold_seconds));
          if (clockConflict) {
            restricted = true;
            result = "pending";
          }
        }
      }
      if (restricted && result === "complete") result = "pending";
    } else {
      if (mode !== "live" || date !== today || restricted || first) throw Error("不能开始或跳过");
      if (action.kind === "start" && originalDay)
        db.prepare("UPDATE pilot_context SET lunch_at_open=? WHERE slot=?").run(lunchAtOpen, assignmentId);
      result = action.kind === "start" ? "started" : "skipped";
    }
    db.prepare("INSERT INTO pilot_events VALUES (?,?,?,?,?,?,?,?,?)").run(
      r.eventId, assignmentId, action.kind === "close" ? "close" : "first", owner, body, now.toISOString(),
      result, Number(restricted), Number(clockConflict));
    return { ...reference(r), status: "accepted", result, restricted, clockConflict, overrun };
  });
}

// 模拟手机独立持久队列。原件的摘要还包括版本、授权和实际各项。只清除这条结案，不碰不适队列。
export function dequeue(phone: DatabaseSync, actor: AuthActor, raw: unknown, receipt: unknown) {
  const r = request.parse(raw);
  if (r.action.kind !== "close" || !receipt || typeof receipt !== "object") return false;
  const got = receipt as Record<string, unknown>;
  const outcome = classify(r.action.facts);
  const clockEligible = r.action.facts.course !== "steady-walk" && (outcome === "complete" || outcome === "partial");
  if ((got.status !== "accepted" && got.status !== "duplicate") || got.safetyOnly ||
      typeof got.clockConflict !== "boolean" || (got.clockConflict && (!got.restricted || !clockEligible)) ||
      (clockEligible && !r.action.endedAt && !got.clockConflict) ||
      typeof got.restricted !== "boolean" ||
      ((!r.action.endedAt || r.route !== undefined ||
        (r.action.facts.course === "flexibility" && r.action.facts.exit === "stop")) && !got.restricted) ||
      (got.receivedResult !== undefined && (got.status !== "duplicate" || got.receivedResult !== "complete" ||
        outcome !== "complete" || !got.restricted || got.clockConflict)) ||
      got.result !== (got.clockConflict || (got.restricted && outcome === "complete") ? "pending" : outcome) ||
      !Object.entries(reference(r)).every(([k, v]) => got[k] === v)) return false;
  return phone.prepare("DELETE FROM pending WHERE owner=? AND body=?")
    .run(activityOwner(r.assignmentId, actor), JSON.stringify(r)).changes === 1;
}

export function enqueue(phone: DatabaseSync, actor: AuthActor, raw: unknown) {
  const r = request.parse(raw);
  if (r.action.kind !== "close") throw Error("仅保存结案");
  const owner = activityOwner(r.assignmentId, actor);
  const body = JSON.stringify(r);
  phone.prepare("INSERT INTO pending VALUES (?,?,?) ON CONFLICT(id) DO NOTHING").run(r.eventId, owner, body);
  if (!phone.prepare("SELECT 1 FROM pending WHERE id=? AND owner=? AND body=?").get(r.eventId, owner, body))
    throw Error("原件已在队列，不替换");
}
