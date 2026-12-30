// 只读核对合成原件，不是收件、开练或计课接口。结构齐全也不能证明动作、剂量或独练条件获准。
import { isDeepStrictEqual } from "node:util";
import { dateInZone, foldDay, isCalendarDate, isValidTimeZone, type DayEvent } from "@yangxia/course-core";

const moves = ["quad", "calf", "hipFlexor", "glute", "hamstring"] as const;
type Move = typeof moves[number];
type Mark = "done" | "partial" | "none" | "unknown";
type Side = {
  leg: "left" | "right"; // 受拉侧，顺序按实际，不按扶墙手。
  state: "back" | "held" | "partial" | "none" | "unknown";
  // 椅坐四字需另核手位与未压膝。back 表示已经完成该侧对应的回位，含解腿或收脚。
  hands?: "ankle-knee-free" | "v1" | "unknown";
};

export type FridayTrace = {
  preparation: Mark;
  sides: Record<Move, [Side, Side]>;
  // 四次转位。绕椅的三个对照点不是三个操作要求。
  transfers: [Mark, Mark, { behind: Mark; inFront: Mark; seated: Mark }, Mark];
  ending: Mark;
  interrupted: boolean;
};

type Origin = {
  profileId: string; grantId: string; assignmentId: string; startId: string; snapshot: string;
  date: string; zone: string; route: "wall-first-seated-v2";
};
export type FridayReport = {
  origin: Origin;
  id: string;
  replaces: string | null;
  endedAt: number | null;
  facts: FridayTrace;
  exit: "finished" | "early" | "unpracticed" | "stop" | "unknown";
  confirmed: boolean; // 本人对整节的确认，不表示对单侧或对提前退出的确认。
};
export type FridayCase = {
  origin: Origin;
  registeredAt: number | null;
  observed: FridayTrace | null; // 独立合成对照，计时、播放或离页不能填入。
  atOpen: DayEvent[]; // 仅放核对范围内的原活动、相邻与限制事实。
};

function classify(sample: FridayCase, row: FridayReport, now: number) {
  const { origin, registeredAt, observed } = sample;
  const { zone } = origin;
  const { endedAt, facts, exit, confirmed } = row;
  const onDate = (at: number) => Number.isFinite(new Date(at).getTime()) && dateInZone(new Date(at), zone) === origin.date;
  if (typeof facts?.interrupted !== "boolean" || typeof row.confirmed !== "boolean" ||
      !isValidTimeZone(zone) || !isCalendarDate(origin.date) || new Date(origin.date).getUTCDay() !== 5 ||
      registeredAt === null || endedAt === null ||
      !onDate(registeredAt) || !onDate(endedAt) || !Number.isFinite(new Date(now).getTime()) ||
      endedAt < registeredAt || endedAt > now || !isDeepStrictEqual(observed, facts)) return "pending";

  const { preparation, sides, transfers, ending } = facts;
  // 两份相同的残缺记录仍需核对。缺字段既不等于没做，也不能推断为中途结束。
  if (!sides || !Array.isArray(transfers) || transfers.length !== 4 || !transfers[2]) return "pending";
  const { behind, inFront, seated } = transfers[2];
  const stageEnds: Mark[][] = [[transfers[0]], [transfers[1]], [behind, inFront, seated], [transfers[3]], [ending]];
  const stages: Mark[] = [preparation];
  let skippedSide = false;
  for (const [index, key] of moves.entries()) {
    const pair = sides[key];
    if (!Array.isArray(pair) || pair.length !== 2 ||
        !pair.some(s => s?.leg === "left") || !pair.some(s => s?.leg === "right"))
      return "pending";
    // 漏做一侧与已进入却没有回稳分开。前者可如实核对后续实做，后者不能据此推定可继续。
    let returned = 0, unfinished = false;
    for (const side of pair) {
      if (side.hands !== undefined && (key !== "glute" || side.state === "none")) return "pending";
      if (side.state === "none") continue;
      if (!["back", "held", "partial"].includes(side.state) || unfinished || (key === "glute" && side.hands !== "ankle-knee-free"))
        return "pending";
      if (side.state === "back") returned++;
      else unfinished = true;
    }
    if (returned === 1) skippedSide = true;
    stages.push(unfinished ? "partial" : returned ? "done" : "none");
    stages.push(...stageEnds[index]);
  }
  const firstGap = stages.findIndex(mark => mark !== "done");
  if (stages.some(mark => !["done", "partial", "none"].includes(mark)) ||
      (firstGap !== -1 && stages.slice(firstGap + 1).some(mark => mark !== "none")))
    return "pending";
  if (preparation === "none") return exit === "unpracticed" && !confirmed ? "unpracticed" : "pending";
  if (endedAt === registeredAt) return "pending";
  if (firstGap !== -1 || skippedSide || facts.interrupted)
    return exit === "early" && !confirmed ? "partial" : "pending";
  return exit === "finished" && confirmed ? "reported" : "pending";
}

/** 只更正明确漏做的一侧，保留其余真实经过。撤掉整节确认，不推断其后也没有实做。 */
export function missedSide(row: FridayReport, id: string, move: Move, leg: Side["leg"]): FridayReport {
  const facts = structuredClone(row.facts);
  const pair = facts.sides?.[move];
  const side = Array.isArray(pair) && pair.find(s => s?.leg === leg);
  if (!side) throw Error("原侧别待核");
  side.state = "none";
  delete side.hands;
  return { ...row, id, replaces: row.id, facts, confirmed: false, exit: row.exit === "stop" ? "stop" : "early" };
}

// 原件在前，每次更正另给新号且指向直接前件。回读可以乱序、重复，不能按到达顺序覆盖。
function checkReceipts(origin: Origin, history: readonly FridayReport[], received: readonly FridayReport[]) {
  const expected = new Map<string, FridayReport>();
  const required: (keyof Origin)[] = ["profileId", "grantId", "assignmentId", "startId", "snapshot", "date", "zone", "route"];
  if (origin.route !== "wall-first-seated-v2" ||
      required.some(k => typeof origin[k] !== "string" || !origin[k].trim())) return "conflict";
  for (const [index, row] of history.entries()) {
    if (typeof row.id !== "string" || !row.id.trim() || row.id === origin.startId || expected.has(row.id) || !isDeepStrictEqual(origin, row.origin) ||
        row.replaces !== (index ? history[index - 1].id : null) || row.endedAt !== history[0].endedAt) return "conflict";
    expected.set(row.id, row);
  }
  const seen = new Set<string>();
  for (const row of received) {
    if (!expected.has(row.id) && (row.origin.profileId !== origin.profileId ||
        (row.origin.assignmentId !== origin.assignmentId && row.origin.startId !== origin.startId))) continue;
    if (!isDeepStrictEqual(expected.get(row.id), row)) return "conflict";
    seen.add(row.id);
  }
  return expected.size > 0 && seen.size === expected.size ? "matched" : "missing";
}

function restrictedOn(date: string, events: DayEvent[], originalDay: string) {
  if (!isCalendarDate(date)) return false; // 缺原日由回执冲突分支拦住，不能推定为今天。
  const day = foldDay(date, events);
  // 周五若另有主课开练，不沿用原来的单独选修日假设。周六的主课不能反向锁掉周五原件。
  if (date === originalDay && (day.starts.length || (day.allowedVariants && !day.allowedVariants.includes("")))) return true;
  return day.blocked || day.decision !== "照常" || !!day.conflict || day.pendingIds.length > 0 ||
    day.medicalIds.length > 0 || day.fallIds.length > 0 || day.recoveries.length > 0;
}

/** 当日事实与核对去向分开。保留所有原件，只对本次有对应回执的最后一份做结构核对。 */
export function checkFriday(sample: FridayCase, history: readonly FridayReport[],
  received: readonly FridayReport[], now: number, events = sample.atOpen) {
  const { origin, atOpen } = sample;
  const { date } = origin;
  const receipt = checkReceipts(origin, history, received);
  const today = isValidTimeZone(origin.zone) && Number.isFinite(new Date(now).getTime())
    ? dateInZone(new Date(now), origin.zone) : date;
  const restricted = restrictedOn(date, atOpen, date) || restrictedOn(date, events, date) ||
    (today !== date && restrictedOn(today, events, date)) ||
    [...history, ...received].some(row => row.exit === "stop" && isDeepStrictEqual(row.origin, origin));
  // 迟到的午晚散步或相邻事实不能用预排时段排除重叠，重复收件则不改变上下文。
  const covers = (a: DayEvent[], b: DayEvent[]) => b.every(row => a.some(e => isDeepStrictEqual(e, row)));
  const changed = !covers(atOpen, events) || !covers(events, atOpen);
  const latest = history.at(-1);
  const result = restricted ? "stop" : !latest || receipt !== "matched" ? "pending"
    : classify(sample, latest, now);
  // 周六新增的实做要求重核组合，不能抹去已核实的周五部分。
  const outcome = changed && result === "reported" ? "pending" : result;
  return { date, receipt, outcome, recheck: history.length > 1 || restricted || changed || outcome === "pending" };
}
