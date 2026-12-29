// 仅在测试中核对合成的步行自述与观察。没有处方、课号、发布、补算分钟或完成接口。
import { isDeepStrictEqual } from "node:util";
import { dateInZone, foldDay, isValidTimeZone, type DayEvent } from "@yangxia/course-core";

const stages = ["preparation", "steady", "ending", "finished"] as const;
type Stage = typeof stages[number];
type Answer = {
  reached: Stage | "none" | "unknown";
  continuous: boolean | null;
  confirmed: boolean;
};

// 只改未提交的选择。换回“走完”也不可沿用之前的连续性与完成确认。
export function changeStage(draft: Answer, reached: Answer["reached"]): Answer {
  return draft.reached === reached ? draft : { reached, continuous: null, confirmed: false };
}

type Origin = {
  profileId: string;
  assignmentId: string;
  date: string;
  startId: string;
  snapshot: string;
};
export type WalkReport = Readonly<{ origin: Origin; id: string; answer: Answer; endedAt: number | null }>;
export type Observation = {
  kind: Stage | "not-started" | "stopped" | "left-route" | "audio-lost" | "screen-off" | "timer-ended";
  at: number;
};
export type WalkCase = {
  origin: Origin;
  zone: string;
  startedAt: number; // 指登记开始，并非已经起步。
  observed: readonly Observation[] | null; // 独立对照，缺证与确知没走分开。
  atOpen: DayEvent[]; // 样例只传核对范围内的原活动及相邻日事实。
};

function classify(walk: WalkCase, report: WalkReport, now: number) {
  const { startedAt, zone, observed } = walk;
  const { endedAt, answer: { reached, continuous, confirmed } } = report;
  const originalDay = (at: number) => Number.isFinite(new Date(at).getTime()) &&
    dateInZone(new Date(at), zone) === walk.origin.date;
  if (!isValidTimeZone(zone) || !observed || reached === "unknown" || endedAt === null ||
      !originalDay(startedAt) || !originalDay(endedAt) || !Number.isFinite(now) ||
      endedAt < startedAt || endedAt > now) return "pending";

  let count = 0, interrupted = false, noStart = false;
  let previous = -Infinity;
  for (const { kind, at } of observed) {
    // 媒体到点、断音和锁屏都不能证明脚步、转段或退出。
    if (kind === "audio-lost" || kind === "screen-off" || kind === "timer-ended") continue;
    if (!Number.isFinite(at) || at < startedAt || at > endedAt || at <= previous) return "pending";
    previous = at;
    if (noStart) return "pending";
    if (kind === "not-started") {
      if (count) return "pending";
      noStart = true;
    } else if (kind === "stopped" || kind === "left-route") {
      if (!count || count === stages.length) return "pending";
      interrupted = true;
    } else {
      // 每个实走段都须在结案前进入。只有实际结束边界可以与结案同刻。
      if (kind !== stages[count] || (kind !== "finished" && at === endedAt)) return "pending";
      count++;
    }
  }

  if (reached !== (noStart ? "none" : stages[count - 1])) return "pending";
  if (reached !== "finished") {
    if (continuous !== null || confirmed) return "pending";
    return reached === "none" ? "not-started" : "partial";
  }
  if (continuous === null || (interrupted && continuous)) return "pending";
  if (!continuous) return confirmed ? "pending" : "partial";
  // 仅表示本人所述的三段均有对照，不能据此判断用量、强度或是否可计课。
  return confirmed ? "reported" : "pending";
}

/** 回执丢失只回读。重发不能覆盖当时的原件，原日限制和迟到的不适按当前已知事实重核。 */
export function checkWalk(walk: WalkCase, original: WalkReport, received: readonly WalkReport[],
  now: number, events = walk.atOpen) {
  // 一次开练和一份原安排都只能有一个结案。改了结案号和版本也不能绕开原件核对。
  const { profileId, startId, assignmentId } = walk.origin;
  const same = received.filter(row => row.id === original.id ||
    (row.origin.profileId === profileId && (row.origin.startId === startId || row.origin.assignmentId === assignmentId)));
  const receipt = !isDeepStrictEqual(walk.origin, original.origin) ? "conflict"
    : !same.length ? "missing" : same.every(row => isDeepStrictEqual(row, original)) ? "matched" : "conflict";
  const restricted = [walk.atOpen, events].some(history => {
    const day = foldDay(walk.origin.date, history);
    return day.blocked || day.decision !== "照常" || !!day.conflict || day.pendingIds.length > 0 ||
      day.medicalIds.length > 0 || day.fallIds.length > 0 || day.recoveries.length > 0;
  });
  // 重复收同一份不改变上下文。迟到的原活动没有实做起止，不用预留时段推断二者没重叠。
  const covers = (a: DayEvent[], b: DayEvent[]) => b.every(row => a.some(e => isDeepStrictEqual(e, row)));
  const changed = !covers(walk.atOpen, events) || !covers(events, walk.atOpen);
  return {
    receipt, date: walk.origin.date, restricted,
    outcome: restricted ? "stop" : receipt !== "matched" || changed ? "pending" : classify(walk, original, now),
  };
}
